"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { execFile } = require("child_process");
const { promisify } = require("util");
const {
  PDFDocument,
  PDFName,
  PDFRawStream,
  decodePDFRawStream,
} = require("pdf-lib");
const { getFilterNames, nameToString } = require("./utils");

const execFileAsync = promisify(execFile);
let qpdfAvailabilityPromise = null;

async function isQpdfAvailable() {
  if (qpdfAvailabilityPromise) {
    return qpdfAvailabilityPromise;
  }
  qpdfAvailabilityPromise = execFileAsync("qpdf", ["--version"])
    .then(() => true)
    .catch(() => false);
  return qpdfAvailabilityPromise;
}

function decodeStreamBytes(streamObject) {
  if (!streamObject) return null;

  if (streamObject instanceof PDFRawStream) {
    try {
      const decoded = decodePDFRawStream(streamObject);
      const decodedBytes = decoded.getBytes();
      return Buffer.from(
        decodedBytes.buffer,
        decodedBytes.byteOffset,
        decodedBytes.byteLength
      );
    } catch (error) {
      const rawBytes = streamObject.getContents();
      return Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    }
  }

  if (typeof streamObject.getUnencodedContents === "function") {
    const bytes = streamObject.getUnencodedContents();
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  return null;
}

function cloneStreamDict(streamObject, context) {
  if (!streamObject?.dict || typeof streamObject.dict.clone !== "function") {
    return context.obj({});
  }
  const dict = streamObject.dict.clone(context);
  dict.delete(PDFName.of("Length"));
  dict.delete(PDFName.of("Filter"));
  dict.delete(PDFName.of("DecodeParms"));
  return dict;
}

function isImageStream(streamObject) {
  const subtype = nameToString(streamObject?.dict?.get(PDFName.of("Subtype")));
  return subtype === "Image";
}

function isFlateEncodedStream(streamObject, context) {
  const filters = getFilterNames(streamObject?.dict?.get(PDFName.of("Filter")), context);
  return filters.length === 1 && filters[0] === "FlateDecode";
}

function resolveZlibLevel(value, fallback = 6) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(0, Math.min(9, Math.floor(numeric)));
}

function createTempPdfPath(prefix) {
  const token = Math.random().toString(36).slice(2, 10);
  const fileName = `${prefix}_${process.pid}_${Date.now()}_${token}.pdf`;
  return path.join(os.tmpdir(), fileName);
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await fs.promises.unlink(filePath);
  } catch (error) {
    // Ignore temp cleanup failures.
  }
}

async function compressStreamsZlib(inputPath, outputPath, options = {}) {
  const zlibLevel = resolveZlibLevel(options.zlibLevel, 6);
  const stats = {
    method: "zlib-fallback",
    attempted: 0,
    recompressed: 0,
    skipped: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    warnings: [],
  };

  const sourceBuffer = await fs.promises.readFile(inputPath);
  const pdfDoc = await PDFDocument.load(sourceBuffer, {
    ignoreEncryption: true,
    updateMetadata: false,
    throwOnInvalidObject: false,
  });
  const context = pdfDoc.context;

  for (const [streamRef, streamObject] of context.enumerateIndirectObjects()) {
    if (!(streamObject instanceof PDFRawStream)) continue;
    if (isImageStream(streamObject)) continue;
    if (!isFlateEncodedStream(streamObject, context)) continue;

    const decodedBytes = decodeStreamBytes(streamObject);
    if (!decodedBytes || decodedBytes.length === 0) {
      stats.skipped += 1;
      continue;
    }

    stats.attempted += 1;
    const originalEncodedSize =
      typeof streamObject.getContentsSize === "function"
        ? streamObject.getContentsSize()
        : decodedBytes.length;

    let compressedBytes;
    try {
      compressedBytes = zlib.deflateSync(decodedBytes, { level: zlibLevel });
    } catch (error) {
      stats.skipped += 1;
      stats.warnings.push(`stream-zlib-failed:${error.message}`);
      continue;
    }

    if (!compressedBytes || compressedBytes.length >= originalEncodedSize) {
      stats.skipped += 1;
      continue;
    }

    const dict = cloneStreamDict(streamObject, context);
    dict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));
    const replacement = PDFRawStream.of(dict, Uint8Array.from(compressedBytes));
    context.assign(streamRef, replacement);

    stats.recompressed += 1;
    stats.bytesBefore += originalEncodedSize;
    stats.bytesAfter += compressedBytes.length;
  }

  const bytes = await pdfDoc.save({
    useObjectStreams: true,
    addDefaultPage: false,
    objectsPerTick: Math.max(80, Number(options.objectsPerTick) || 160),
    updateFieldAppearances: false,
  });
  await fs.promises.writeFile(
    outputPath,
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  );
  return stats;
}

async function compressStreams(inputPath, outputPath, options = {}) {
  const qpdfAvailable = await isQpdfAvailable();

  if (qpdfAvailable) {
    try {
      await execFileAsync("qpdf", [
        "--compress-streams=y",
        "--object-streams=generate",
        "--recompress-flate",
        "--compression-level=6",
        inputPath,
        outputPath,
      ]);
      return {
        method: "qpdf",
        attempted: 0,
        recompressed: 0,
        skipped: 0,
        bytesBefore: 0,
        bytesAfter: 0,
        warnings: [],
      };
    } catch (error) {
      const fallbackStats = await compressStreamsZlib(inputPath, outputPath, {
        ...options,
        zlibLevel: 6,
      });
      fallbackStats.warnings.push(`qpdf-failed:${error.message}`);
      return fallbackStats;
    }
  }

  return compressStreamsZlib(inputPath, outputPath, {
    ...options,
    zlibLevel: 6,
  });
}

async function recompressContentStreams(inputBuffer, inventory, options = {}) {
  const sourceBuffer = Buffer.isBuffer(inputBuffer)
    ? Buffer.from(inputBuffer)
    : Buffer.from(inputBuffer || []);

  const stats = {
    attempted: 0,
    recompressed: 0,
    skipped: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    method: "zlib-fallback",
    qpdfAvailable: false,
    warnings: [],
  };

  if (sourceBuffer.length === 0) {
    stats.skipped = 1;
    stats.warnings.push("stream-empty-input");
    return {
      buffer: sourceBuffer,
      stats,
    };
  }

  const inputPath = createTempPdfPath("pdf_stream_input");
  const outputPath = createTempPdfPath("pdf_stream_output");

  try {
    await fs.promises.writeFile(inputPath, sourceBuffer);
    stats.qpdfAvailable = await isQpdfAvailable();

    const runStats = await compressStreams(inputPath, outputPath, options);
    const outputBuffer = await fs.promises.readFile(outputPath);

    stats.method = runStats?.method || (stats.qpdfAvailable ? "qpdf" : "zlib-fallback");
    stats.attempted =
      Number(runStats?.attempted) ||
      Math.max(0, Number(inventory?.contentRefs?.length) || 0);
    stats.recompressed = Number(runStats?.recompressed) || 0;
    stats.skipped = Number(runStats?.skipped) || 0;
    stats.bytesBefore = Number(runStats?.bytesBefore) || sourceBuffer.length;
    stats.bytesAfter = Number(runStats?.bytesAfter) || outputBuffer.length;
    stats.warnings = Array.isArray(runStats?.warnings) ? runStats.warnings : [];

    if (outputBuffer.length > 0 && outputBuffer.length < sourceBuffer.length) {
      return {
        buffer: outputBuffer,
        stats,
      };
    }

    stats.warnings.push("stream-output-not-smaller");
    stats.bytesBefore = sourceBuffer.length;
    stats.bytesAfter = sourceBuffer.length;
    return {
      buffer: sourceBuffer,
      stats,
    };
  } catch (error) {
    stats.warnings.push(`stream-recompress-failed:${error.message}`);
    stats.bytesBefore = sourceBuffer.length;
    stats.bytesAfter = sourceBuffer.length;
    return {
      buffer: sourceBuffer,
      stats,
    };
  } finally {
    await Promise.all([safeUnlink(inputPath), safeUnlink(outputPath)]);
  }
}

module.exports = {
  recompressContentStreams,
  isQpdfAvailable,
  compressStreams,
};
