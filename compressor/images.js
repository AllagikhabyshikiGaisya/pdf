"use strict";

const crypto = require("crypto");
const os = require("os");
const {
  PDFArray,
  PDFDict,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} = require("pdf-lib");
const {
  getFilterNames,
  nameToString,
  numberFromPdf,
  refKey,
} = require("./utils");
const { workerPool } = require("./worker-pool");

let sharpLoader;
let xxhashFactory;
let xxhashInstance;
let xxhashReadyPromise;

function getSharp() {
  if (sharpLoader !== undefined) return sharpLoader;
  try {
    sharpLoader = require("sharp");
  } catch (error) {
    sharpLoader = null;
  }
  return sharpLoader;
}

function getXxhashFactory() {
  if (xxhashFactory !== undefined) return xxhashFactory;
  try {
    xxhashFactory = require("xxhash-wasm");
  } catch (error) {
    xxhashFactory = null;
  }
  return xxhashFactory;
}

async function getXxhash() {
  if (xxhashInstance) return Promise.resolve(xxhashInstance);
  if (xxhashReadyPromise) return xxhashReadyPromise;
  const factory = getXxhashFactory();
  if (!factory) {
    xxhashReadyPromise = Promise.resolve(null);
    return xxhashReadyPromise;
  }

  xxhashReadyPromise = factory()
    .then((instance) => {
      xxhashInstance = instance;
      return instance;
    })
    .catch(() => null);
  return xxhashReadyPromise;
}

// Warm up xxhash once at module load so image phase doesn't block on WASM init.
getXxhash().catch(() => null);

function resolveMaybeRef(context, value) {
  if (!value) return null;
  if (value instanceof PDFRef) {
    try {
      return context.lookup(value);
    } catch (error) {
      return null;
    }
  }
  return value;
}

function decodeStreamBytes(streamObject) {
  if (!streamObject) return null;

  if (streamObject instanceof PDFRawStream) {
    try {
      const decoded = decodePDFRawStream(streamObject);
      const bytes = decoded.getBytes();
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (error) {
      const raw = streamObject.getContents();
      return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    }
  }

  if (typeof streamObject.getUnencodedContents === "function") {
    const bytes = streamObject.getUnencodedContents();
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  return null;
}

function getColorSpaceDescriptor(rawStream, context) {
  const colorSpaceValue = resolveMaybeRef(
    context,
    rawStream.dict.get(PDFName.of("ColorSpace")),
  );
  const defaultDescriptor = {
    kind: "DeviceRGB",
    channels: 3,
    indexedLookup: null,
  };
  if (!colorSpaceValue) return defaultDescriptor;

  const normalizedName = nameToString(colorSpaceValue);
  if (normalizedName === "DeviceRGB") return { kind: "DeviceRGB", channels: 3 };
  if (normalizedName === "DeviceGray")
    return { kind: "DeviceGray", channels: 1 };
  if (normalizedName === "DeviceCMYK")
    return { kind: "DeviceCMYK", channels: 4 };

  if (colorSpaceValue instanceof PDFArray && colorSpaceValue.size() >= 4) {
    const kind = nameToString(resolveMaybeRef(context, colorSpaceValue.get(0)));
    if (kind === "Indexed") {
      const base = nameToString(
        resolveMaybeRef(context, colorSpaceValue.get(1)),
      );
      const baseChannels =
        base === "DeviceGray" ? 1 : base === "DeviceCMYK" ? 4 : 3;
      const lookupSource = resolveMaybeRef(context, colorSpaceValue.get(3));
      let lookupBytes = null;
      if (lookupSource instanceof PDFRawStream) {
        lookupBytes = decodeStreamBytes(lookupSource);
      } else if (lookupSource && typeof lookupSource.asBytes === "function") {
        const bytes = lookupSource.asBytes();
        lookupBytes = Buffer.from(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
      } else if (
        lookupSource &&
        typeof lookupSource.decodeText === "function"
      ) {
        lookupBytes = Buffer.from(lookupSource.decodeText(), "latin1");
      } else if (lookupSource && typeof lookupSource.value === "string") {
        lookupBytes = Buffer.from(lookupSource.value, "latin1");
      }

      return {
        kind: "Indexed",
        channels: baseChannels,
        baseColorSpace: base || "DeviceRGB",
        indexedLookup: lookupBytes,
      };
    }
  }

  return defaultDescriptor;
}

function downsampleTo8Bit(decodedSamples, bitsPerComponent) {
  if (bitsPerComponent === 8) return decodedSamples;
  if (bitsPerComponent === 16) {
    const out = Buffer.alloc(Math.floor(decodedSamples.length / 2));
    for (let i = 0, j = 0; i + 1 < decodedSamples.length; i += 2, j += 1) {
      out[j] = decodedSamples[i];
    }
    return out;
  }
  return null;
}

function unpackBilevelSamples(decodedSamples, width, height) {
  const pixelCount = Math.max(0, width * height);
  const out = Buffer.alloc(pixelCount);
  let outIndex = 0;

  for (let i = 0; i < decodedSamples.length && outIndex < pixelCount; i += 1) {
    const byte = decodedSamples[i];
    for (let bit = 7; bit >= 0 && outIndex < pixelCount; bit -= 1) {
      const sample = (byte >> bit) & 1;
      out[outIndex] = sample ? 255 : 0;
      outIndex += 1;
    }
  }

  return out;
}

function expandIndexedSamples(indexSamples, lookupBytes, channels) {
  if (!lookupBytes || lookupBytes.length === 0) return null;
  const safeChannels = Math.max(1, Number(channels) || 3);
  const out = Buffer.alloc(indexSamples.length * safeChannels);
  for (let i = 0; i < indexSamples.length; i += 1) {
    const idx = indexSamples[i] * safeChannels;
    const offset = i * safeChannels;
    for (let c = 0; c < safeChannels; c += 1) {
      out[offset + c] = lookupBytes[idx + c] ?? 0;
    }
  }
  return out;
}

async function buildSharpSourceFromStream(sharp, rawStream, context) {
  const filterNames = getFilterNames(
    rawStream.dict.get(PDFName.of("Filter")),
    context,
  );
  const sourceSize =
    typeof rawStream.getContentsSize === "function"
      ? rawStream.getContentsSize()
      : rawStream.getContents().length;

  if (filterNames.length !== 1) {
    return { skipped: true, reason: "unsupported-filter-chain", filterNames };
  }

  const encoding = filterNames[0];

  if (encoding === "DCTDecode" || encoding === "JPXDecode") {
    const sourceBuffer = Buffer.from(rawStream.getContents());
    // Validate JPEG SOI before passing downstream — some PDFs have CMYK or
    // malformed JPEG streams that will crash pdf-lib's embedJpg.
    if (encoding === "DCTDecode") {
      const ok =
        sourceBuffer.length >= 2 &&
        sourceBuffer[0] === 0xff &&
        sourceBuffer[1] === 0xd8;
      if (!ok) return { skipped: true, reason: "dct-invalid-soi", filterNames };
    }
    return {
      skipped: false,
      sourceType: encoding,
      sourceBuffer,
      sourceSize,
      filterNames,
      bitsPerComponent: numberFromPdf(
        rawStream.dict.get(PDFName.of("BitsPerComponent")),
        8,
      ),
    };
  }

  if (encoding !== "FlateDecode" && encoding !== "LZWDecode") {
    return {
      skipped: true,
      reason: `unsupported-filter:${encoding}`,
      filterNames,
    };
  }

  const width = numberFromPdf(rawStream.dict.get(PDFName.of("Width")), 0);
  const height = numberFromPdf(rawStream.dict.get(PDFName.of("Height")), 0);
  const bitsPerComponent = numberFromPdf(
    rawStream.dict.get(PDFName.of("BitsPerComponent")),
    8,
  );
  if (width <= 0 || height <= 0) {
    return { skipped: true, reason: "missing-dimensions", filterNames };
  }

  const decodedBytes = decodeStreamBytes(rawStream);
  if (!decodedBytes || decodedBytes.length === 0) {
    return { skipped: true, reason: "decode-failed", filterNames };
  }

  const colorSpace = getColorSpaceDescriptor(rawStream, context);

  let rgbReadySamples;
  let channels = colorSpace.channels || 3;

  if (bitsPerComponent === 1) {
    rgbReadySamples = unpackBilevelSamples(decodedBytes, width, height);
    channels = 1;
  } else if ([8, 16].includes(bitsPerComponent)) {
    const baseSamples = downsampleTo8Bit(decodedBytes, bitsPerComponent);
    if (!baseSamples) {
      return {
        skipped: true,
        reason: "bitdepth-conversion-failed",
        filterNames,
      };
    }

    if (colorSpace.kind === "Indexed") {
      const expanded = expandIndexedSamples(
        baseSamples,
        colorSpace.indexedLookup,
        channels,
      );
      if (!expanded) {
        return { skipped: true, reason: "indexed-lookup-failed", filterNames };
      }
      rgbReadySamples = expanded;
    } else if (
      ["DeviceRGB", "DeviceGray", "DeviceCMYK"].includes(colorSpace.kind)
    ) {
      rgbReadySamples = baseSamples;
    } else {
      return {
        skipped: true,
        reason: `unsupported-colorspace:${colorSpace.kind}`,
        filterNames,
      };
    }
  } else {
    return {
      skipped: true,
      reason: `unsupported-bpc:${bitsPerComponent}`,
      filterNames,
    };
  }

  const expectedLength = width * height * channels;
  if (rgbReadySamples.length < expectedLength) {
    return { skipped: true, reason: "pixel-buffer-too-small", filterNames };
  }

  // Raw pixel passthrough: send pixel buffer directly to the worker.
  // Previously this re-encoded as PNG(compressionLevel:9) which caused
  // 70s of serial prep time for 265 images. Workers accept raw buffers
  // via sharp({raw:{width,height,channels}}) so no intermediate file needed.
  let finalSamples = rgbReadySamples.subarray(0, expectedLength);
  let finalChannels = channels;

  if (colorSpace.kind === "DeviceCMYK") {
    // CMYK cannot pass as raw to libjpeg — must convert to sRGB first.
    const conv = await sharp(finalSamples, {
      raw: { width, height, channels: 4 },
      failOnError: false,
      limitInputPixels: false,
    })
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });
    finalSamples = conv.data;
    finalChannels = conv.info.channels;
  }

  return {
    skipped: false,
    sourceType: encoding,
    sourceBuffer: Buffer.from(finalSamples),
    rawPixels: true,
    rawWidth: width,
    rawHeight: height,
    rawChannels: finalChannels,
    sourceSize,
    filterNames,
    bitsPerComponent,
  };
}

function summarizeUsageGeometry(imageEntry, pixelWidth, pixelHeight) {
  const usages = Array.isArray(imageEntry?.usages) ? imageEntry.usages : [];
  const drawable = usages.filter((usage) => usage.fromContent !== false);
  const fallbackUsages = drawable.length > 0 ? drawable : usages;

  let maxRenderWidthIn = 0;
  let maxRenderHeightIn = 0;
  let maxEffectiveDpi = 0;

  for (const usage of fallbackUsages) {
    const renderedWidthPts = Math.max(
      0.01,
      Number(usage.renderedWidthPts) || 0.01,
    );
    const renderedHeightPts = Math.max(
      0.01,
      Number(usage.renderedHeightPts) || 0.01,
    );

    maxRenderWidthIn = Math.max(maxRenderWidthIn, renderedWidthPts / 72);
    maxRenderHeightIn = Math.max(maxRenderHeightIn, renderedHeightPts / 72);

    const usageDpi = Number(usage.effectiveDpi) || 0;
    if (usageDpi > maxEffectiveDpi) {
      maxEffectiveDpi = usageDpi;
    }
  }

  if (maxRenderWidthIn <= 0) maxRenderWidthIn = Math.max(0.1, pixelWidth / 150);
  if (maxRenderHeightIn <= 0)
    maxRenderHeightIn = Math.max(0.1, pixelHeight / 150);
  if (maxEffectiveDpi <= 0) {
    maxEffectiveDpi = Math.max(
      pixelWidth / maxRenderWidthIn,
      pixelHeight / maxRenderHeightIn,
    );
  }

  return {
    maxRenderWidthIn,
    maxRenderHeightIn,
    effectiveDpi: maxEffectiveDpi,
    usageCount: fallbackUsages.length,
  };
}

function hasSupportedSourceEncoding(filterNames) {
  if (!Array.isArray(filterNames) || filterNames.length !== 1) return false;
  return ["DCTDecode", "JPXDecode", "FlateDecode", "LZWDecode"].includes(
    filterNames[0],
  );
}

function cloneForTransfer(buffer) {
  const source = Buffer.isBuffer(buffer)
    ? buffer
    : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  // Always copy into a fresh Uint8Array so the backing buffer is guaranteed transferable.
  const bytes = Uint8Array.from(source);
  return {
    bytes,
    transferList: [bytes.buffer],
  };
}

function scoreImageEntryPixels(imageEntry) {
  return Math.max(
    1,
    (Number(imageEntry?.width) || 1) * (Number(imageEntry?.height) || 1),
  );
}

function recommendedImageConcurrency(poolSize) {
  const cores = Math.max(1, Number(os.cpus()?.length || 1));
  const hardwareTarget = Math.max(4, Math.min(12, cores - 1));
  return Math.max(1, Math.min(poolSize, hardwareTarget));
}

function normalizeImageFormat(format) {
  const value = String(format || "").toLowerCase();
  if (value === "dctdecode" || value === "jpeg" || value === "jpg")
    return "jpeg";
  if (value === "jpxdecode" || value === "jp2" || value === "jpx") return "jpx";
  if (value === "flatedecode") return "flate";
  if (value === "lzwdecode") return "lzw";
  return value;
}

function shouldRecompressImage(image = {}, options = {}) {
  return !buildImageSkipDecision(image, options).skip;
}

function buildImageSkipDecision(image = {}, options = {}) {
  const encodedSize = Math.max(0, Number(image?.encodedSize) || 0);
  const width = Math.max(0, Number(image?.width) || 0);
  const height = Math.max(0, Number(image?.height) || 0);
  const format = normalizeImageFormat(image?.format);
  const colorSpace = String(image?.colorSpace || "").toUpperCase();

  if (encodedSize <= 0 || width <= 0 || height <= 0) {
    return { skip: false };
  }

  const smallImageBytes = Math.max(
    0,
    Number(options.skipSmallImageBytes) || 10000,
  );
  if (encodedSize < smallImageBytes) {
    return {
      skip: true,
      reason: "already-small",
      details: { encodedSize, threshold: smallImageBytes },
    };
  }

  const ratioThreshold = Number.isFinite(
    Number(options.skipWellCompressedJpegRatio),
  )
    ? Math.max(0.01, Number(options.skipWellCompressedJpegRatio))
    : 0.15;
  if (format === "jpeg" || format === "jpg") {
    const channels = colorSpace === "CMYK" ? 4 : 3;
    const rawEstimate = Math.max(1, width * height * channels);
    const compressionRatio = encodedSize / rawEstimate;
    if (compressionRatio < ratioThreshold) {
      return {
        skip: true,
        reason: "already-well-compressed-jpeg",
        details: { encodedSize, rawEstimate, compressionRatio },
      };
    }
  }

  return { skip: false };
}

function shouldSkipImageRecompression(item, options = {}) {
  const image = {
    encodedSize: Number(item?.source?.sourceSize) || 0,
    width: Number(item?.inputMetadata?.width) || 0,
    height: Number(item?.inputMetadata?.height) || 0,
    format: item?.source?.sourceType,
    colorSpace: item?.imageEntry?.colorSpace || "",
  };
  if (shouldRecompressImage(image, options)) {
    return { skip: false };
  }
  return buildImageSkipDecision(image, options);
}

function shouldSkipImageByEntry(imageEntry, options = {}) {
  const filters = Array.isArray(imageEntry?.filterNames)
    ? imageEntry.filterNames
    : [];
  const image = {
    encodedSize: Number(imageEntry?.encodedSize) || 0,
    width: Number(imageEntry?.width) || 0,
    height: Number(imageEntry?.height) || 0,
    format: filters[0] || "",
    colorSpace: imageEntry?.colorSpace || "",
  };
  if (shouldRecompressImage(image, options)) {
    return { skip: false };
  }
  return buildImageSkipDecision(image, options);
}

function average(values) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  let total = 0;
  for (const value of values) {
    total += Number(value) || 0;
  }
  return total / values.length;
}

function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor((sorted.length - 1) * p)),
  );
  return Number(sorted[index]) || 0;
}

function summarizeWorkerProfiles(workerProfiles, topN = 8) {
  if (!Array.isArray(workerProfiles) || workerProfiles.length === 0)
    return null;

  const timingKeys = [
    "total",
    "inputDownscale",
    "metadata",
    "classify",
    "buildReference",
    "metricDownscale",
    "jpegEncode",
    "pngEncode",
    "metricEvaluate",
    "metricDecode",
    "metricMath",
  ];

  const callCountKeys = [
    "inputDownscale",
    "metadata",
    "classify",
    "buildReference",
    "metricDownscale",
    "jpegEncode",
    "pngEncode",
    "metricDecode",
  ];

  const totalsByTiming = {};
  const totalsByCallCount = {};
  for (const key of timingKeys) totalsByTiming[key] = 0;
  for (const key of callCountKeys) totalsByCallCount[key] = 0;

  const totalDurations = [];
  const inputPixels = [];
  const inputBytes = [];
  const classBreakdown = new Map();
  const formatBreakdown = new Map();
  let fastSkipCount = 0;

  for (const profile of workerProfiles) {
    const timings = profile?.timingsMs || {};
    const counts = profile?.sharpCallCounts || {};
    const totalMs = Number(timings.total) || 0;
    totalDurations.push(totalMs);
    inputPixels.push(Number(profile?.inputPixels) || 0);
    inputBytes.push(Number(profile?.inputBytes) || 0);
    fastSkipCount += Number(profile?.fastSkipCount) || 0;

    for (const key of timingKeys) {
      totalsByTiming[key] += Number(timings[key]) || 0;
    }
    for (const key of callCountKeys) {
      totalsByCallCount[key] += Number(counts[key]) || 0;
    }

    const className = String(profile?.className || "UNKNOWN");
    if (!classBreakdown.has(className)) {
      classBreakdown.set(className, { count: 0, totalMs: 0 });
    }
    const classStats = classBreakdown.get(className);
    classStats.count += 1;
    classStats.totalMs += totalMs;

    const formatName = String(profile?.selected?.format || "unknown");
    if (!formatBreakdown.has(formatName)) {
      formatBreakdown.set(formatName, { count: 0, totalMs: 0 });
    }
    const formatStats = formatBreakdown.get(formatName);
    formatStats.count += 1;
    formatStats.totalMs += totalMs;
  }

  const count = workerProfiles.length;
  const averageTimings = {};
  const averageSharpCalls = {};
  for (const key of timingKeys) {
    averageTimings[key] = Number((totalsByTiming[key] / count).toFixed(3));
  }
  for (const key of callCountKeys) {
    averageSharpCalls[key] = Number(
      (totalsByCallCount[key] / count).toFixed(3),
    );
  }

  const slowestTasks = [...workerProfiles]
    .sort(
      (a, b) =>
        (Number(b?.timingsMs?.total) || 0) - (Number(a?.timingsMs?.total) || 0),
    )
    .slice(0, Math.max(1, Number(topN) || 8))
    .map((profile) => ({
      imageRefKey: profile?.imageRefKey || null,
      totalMs: Number((Number(profile?.timingsMs?.total) || 0).toFixed(3)),
      inputWidth: Number(profile?.inputWidth) || 0,
      inputHeight: Number(profile?.inputHeight) || 0,
      inputPixels: Number(profile?.inputPixels) || 0,
      className: String(profile?.className || "UNKNOWN"),
      selectedFormat: profile?.selected?.format || null,
      selectedQuality: Number(profile?.selected?.quality) || null,
      selectedDpi: Number(profile?.selected?.dpi) || null,
      selectedSize: Number(profile?.selected?.size) || null,
      dpiStepCount: Number(profile?.dpiStepCount) || 0,
      qualityCandidateCount: Number(profile?.qualityCandidateCount) || 0,
      fastSkipCount: Number(profile?.fastSkipCount) || 0,
      timingsMs: {
        inputDownscale: Number(
          (Number(profile?.timingsMs?.inputDownscale) || 0).toFixed(3),
        ),
        metadata: Number(
          (Number(profile?.timingsMs?.metadata) || 0).toFixed(3),
        ),
        classify: Number(
          (Number(profile?.timingsMs?.classify) || 0).toFixed(3),
        ),
        buildReference: Number(
          (Number(profile?.timingsMs?.buildReference) || 0).toFixed(3),
        ),
        metricDownscale: Number(
          (Number(profile?.timingsMs?.metricDownscale) || 0).toFixed(3),
        ),
        jpegEncode: Number(
          (Number(profile?.timingsMs?.jpegEncode) || 0).toFixed(3),
        ),
        pngEncode: Number(
          (Number(profile?.timingsMs?.pngEncode) || 0).toFixed(3),
        ),
        metricEvaluate: Number(
          (Number(profile?.timingsMs?.metricEvaluate) || 0).toFixed(3),
        ),
      },
      sharpCallCounts: profile?.sharpCallCounts || {},
    }));

  const classSummary = {};
  for (const [name, stats] of classBreakdown.entries()) {
    classSummary[name] = {
      count: stats.count,
      avgMs: Number((stats.totalMs / Math.max(1, stats.count)).toFixed(3)),
    };
  }

  const formatSummary = {};
  for (const [name, stats] of formatBreakdown.entries()) {
    formatSummary[name] = {
      count: stats.count,
      avgMs: Number((stats.totalMs / Math.max(1, stats.count)).toFixed(3)),
    };
  }

  return {
    tasksProfiled: count,
    totalMs: Number(
      totalDurations.reduce((sum, value) => sum + value, 0).toFixed(3),
    ),
    totalFastSkips: fastSkipCount,
    avgInputPixels: Number(average(inputPixels).toFixed(1)),
    avgInputBytes: Number(average(inputBytes).toFixed(1)),
    totalMsStats: {
      min: Number(Math.min(...totalDurations).toFixed(3)),
      p50: Number(percentile(totalDurations, 0.5).toFixed(3)),
      p90: Number(percentile(totalDurations, 0.9).toFixed(3)),
      p95: Number(percentile(totalDurations, 0.95).toFixed(3)),
      max: Number(Math.max(...totalDurations).toFixed(3)),
      avg: Number(average(totalDurations).toFixed(3)),
    },
    avgTimingsMsPerTask: averageTimings,
    avgSharpCallsPerTask: averageSharpCalls,
    classSummary,
    formatSummary,
    slowestTasks,
  };
}

function colorSpaceSignatureKey(rawStream, context) {
  const colorSpace = resolveMaybeRef(
    context,
    rawStream?.dict?.get(PDFName.of("ColorSpace")),
  );
  if (!colorSpace) return "DeviceRGB";
  if (colorSpace instanceof PDFArray) {
    const head =
      nameToString(resolveMaybeRef(context, colorSpace.get(0))) || "Array";
    const base =
      colorSpace.size() > 1
        ? nameToString(resolveMaybeRef(context, colorSpace.get(1))) || ""
        : "";
    return `${head}:${base}`;
  }
  return nameToString(colorSpace) || "Unknown";
}

function buildSignatureHint(context, imageEntry) {
  if (!imageEntry?.ref) return null;

  let rawStream;
  try {
    rawStream = context.lookup(imageEntry.ref);
  } catch (error) {
    rawStream = null;
  }
  if (!(rawStream instanceof PDFRawStream)) return null;

  const usages = Array.isArray(imageEntry?.usages) ? imageEntry.usages : [];
  const drawableUsages = usages.filter((usage) => usage?.fromContent !== false);
  if (drawableUsages.length === 0) return null;

  const filters = getFilterNames(
    rawStream.dict.get(PDFName.of("Filter")),
    context,
  );
  const widthFromEntry = Number(imageEntry.width) || 0;
  const heightFromEntry = Number(imageEntry.height) || 0;
  const width =
    widthFromEntry > 0
      ? Math.max(1, Math.round(widthFromEntry))
      : Math.max(1, numberFromPdf(rawStream.dict.get(PDFName.of("Width")), 1));
  const height =
    heightFromEntry > 0
      ? Math.max(1, Math.round(heightFromEntry))
      : Math.max(1, numberFromPdf(rawStream.dict.get(PDFName.of("Height")), 1));
  const bpc = numberFromPdf(
    rawStream.dict.get(PDFName.of("BitsPerComponent")),
    8,
  );
  const encodedSize =
    typeof rawStream.getContentsSize === "function"
      ? rawStream.getContentsSize()
      : rawStream.getContents().length;
  const colorKey = colorSpaceSignatureKey(rawStream, context);

  return `${encodedSize}|${width}x${height}|${bpc}|${colorKey}|${filters.join("+")}`;
}

function rewriteRefsInValue(value, targetRefKey, replacementRef) {
  if (!value) return value;

  if (value instanceof PDFRef) {
    return refKey(value) === targetRefKey ? replacementRef : value;
  }

  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i += 1) {
      const current = value.get(i);
      const rewritten = rewriteRefsInValue(
        current,
        targetRefKey,
        replacementRef,
      );
      if (rewritten && rewritten !== current) {
        value.set(i, rewritten);
      }
    }
    return value;
  }

  if (value instanceof PDFDict) {
    for (const [key, dictValue] of value.entries()) {
      const rewritten = rewriteRefsInValue(
        dictValue,
        targetRefKey,
        replacementRef,
      );
      if (rewritten && rewritten !== dictValue) {
        value.set(key, rewritten);
      }
    }
    return value;
  }

  if (value instanceof PDFRawStream) {
    rewriteRefsInValue(value.dict, targetRefKey, replacementRef);
    return value;
  }

  return value;
}

function replaceImageReferenceEverywhere(context, oldRef, newRef) {
  const oldKey = refKey(oldRef);
  if (!oldKey || oldKey === refKey(newRef)) return;

  for (const [, object] of context.enumerateIndirectObjects()) {
    rewriteRefsInValue(object, oldKey, newRef);
  }
}

function isLossyForbiddenForImage(imageEntry) {
  if (!imageEntry) return true;
  if (imageEntry.smaskSource) return true;
  if (imageEntry.roleSensitive) return true;
  return false;
}

function hashSourceBytes(sourceBuffer, xxhashInstance) {
  if (xxhashInstance && typeof xxhashInstance.h64Raw === "function") {
    return xxhashInstance.h64Raw(sourceBuffer).toString();
  }
  return crypto.createHash("sha256").update(sourceBuffer).digest("hex");
}

async function hashDecodedPixels(
  sharp,
  sourceBuffer,
  xxhashInstance,
  width,
  height,
  channels,
  preferFastHash,
) {
  if (preferFastHash) {
    const safeWidth = Math.max(1, Number(width) || 1);
    const safeHeight = Math.max(1, Number(height) || 1);
    const safeChannels = Math.max(1, Number(channels) || 3);
    return `${safeWidth}x${safeHeight}x${safeChannels}:${hashSourceBytes(
      sourceBuffer,
      xxhashInstance,
    )}`;
  }

  const raw = await sharp(sourceBuffer, {
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixelPayload = raw.data;
  const dims = `${raw.info.width}x${raw.info.height}x${raw.info.channels}`;

  return `${dims}:${hashSourceBytes(pixelPayload, xxhashInstance)}`;
}

async function buildImageWorkItem({
  sharp,
  context,
  imageEntry,
  xxhashInstance,
  preferFastHash,
  skipDedupeHash,
  needsHash,
}) {
  let rawStream;
  try {
    rawStream = context.lookup(imageEntry.ref);
  } catch (error) {
    rawStream = null;
  }

  if (!(rawStream instanceof PDFRawStream)) {
    return { imageEntry, skipped: true, reason: "missing-stream" };
  }

  const filterNames = getFilterNames(
    rawStream.dict.get(PDFName.of("Filter")),
    context,
  );
  if (!hasSupportedSourceEncoding(filterNames)) {
    return {
      imageEntry,
      skipped: true,
      reason: `unsupported-filter:${filterNames.join(",") || "none"}`,
    };
  }

  const directUsages = (imageEntry.usages || []).filter(
    (usage) => usage.fromContent !== false,
  );
  if (directUsages.length === 0) {
    return {
      imageEntry,
      skipped: true,
      reason: "not-drawn-in-page-content",
    };
  }

  let source;
  try {
    source = await buildSharpSourceFromStream(sharp, rawStream, context);
  } catch (error) {
    return {
      imageEntry,
      skipped: true,
      reason: `source-build-failed:${error.message}`,
    };
  }

  if (!source || source.skipped) {
    return {
      imageEntry,
      skipped: true,
      reason: source?.reason || "source-skipped",
    };
  }

  let imageWidth = Math.max(0, Number(imageEntry.width) || 0);
  let imageHeight = Math.max(0, Number(imageEntry.height) || 0);

  if (imageWidth <= 0 || imageHeight <= 0) {
    const inputMetadata = await sharp(source.sourceBuffer, {
      failOnError: false,
      limitInputPixels: false,
      sequentialRead: true,
    }).metadata();

    imageWidth = Math.max(0, Number(inputMetadata?.width) || 0);
    imageHeight = Math.max(0, Number(inputMetadata?.height) || 0);
  }

  if (imageWidth <= 0 || imageHeight <= 0) {
    return {
      imageEntry,
      skipped: true,
      reason: "invalid-source-metadata",
    };
  }

  const geometry = summarizeUsageGeometry(imageEntry, imageWidth, imageHeight);
  const allowLossy = !isLossyForbiddenForImage(imageEntry);
  const pixelCount = Math.max(1, imageWidth * imageHeight);
  const dedupeHash = skipDedupeHash
    ? null
    : await hashDecodedPixels(
        sharp,
        source.sourceBuffer,
        xxhashInstance,
        imageWidth,
        imageHeight,
        3,
        preferFastHash,
      );

  return {
    imageEntry,
    skipped: false,
    source,
    inputMetadata: { width: imageWidth, height: imageHeight },
    geometry,
    allowLossy,
    pixelCount,
    dedupeHash,
    needsHash: needsHash === true,
  };
}

async function processImages(
  pdfDoc,
  inventory,
  options = {},
  progressCallback,
) {
  const sharp = getSharp();
  const stats = {
    attempted: 0,
    recompressed: 0,
    skipped: 0,
    skippedImages: 0,
    slowTasks: 0,
    skippedByTaskCap: 0,
    workerCount: 0,
    sharpConcurrency: 1,
    skippedByHeuristics: {
      alreadySmall: 0,
      alreadyWellCompressedJpeg: 0,
      workerTimeout: 0,
    },
    dedupedBeforeEncode: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    warnings: [],
    classCounts: {
      BILEVEL: 0,
      SCANNED_TEXT: 0,
      HALFTONE_PHOTO: 0,
      PHOTO: 0,
      SYNTHETIC: 0,
      UNKNOWN: 0,
    },
    timings: {
      xxhashInitMs: 0,
      prepAndHashMs: 0,
      firstDispatchLagMs: 0,
      workerDrainMs: 0,
      totalMs: 0,
      dispatchedTasks: 0,
      dispatchConcurrency: 0,
      prepBatchSize: 0,
      skippedPreEncodeDedupe: false,
      profiledTaskCount: 0,
    },
    limits: {
      maxDispatchTasks: 0,
      maxWorkerTaskMs: 0,
      maxImageDimension: 0,
      skipSmallImageBytes: 0,
      skipWellCompressedJpegRatio: 0,
    },
    workerProfileSummary: null,
  };

  if (!sharp) {
    stats.warnings.push("sharp not installed; image recompression skipped");
    return stats;
  }

  const context = pdfDoc.context;
  const imageEntries = Array.isArray(inventory.images) ? inventory.images : [];
  if (imageEntries.length === 0) return stats;
  const sortedEntries = [...imageEntries].sort(
    (a, b) => scoreImageEntryPixels(b) - scoreImageEntryPixels(a),
  );
  const maxDispatchTasks = Math.max(1, Number(options.maxDispatchTasks) || 500);
  const cappedEntries = sortedEntries.slice(0, maxDispatchTasks);
  if (sortedEntries.length > cappedEntries.length) {
    stats.skippedByTaskCap = sortedEntries.length - cappedEntries.length;
    stats.skipped += stats.skippedByTaskCap;
    stats.warnings.push(
      `max-dispatch-tasks-cap:${cappedEntries.length}/${sortedEntries.length}`,
    );
  }

  const startedNs = process.hrtime.bigint();
  await workerPool.ensureInitialized();
  const xxhashStartNs = process.hrtime.bigint();
  const xxhashInstance = await getXxhash();
  stats.timings.xxhashInitMs =
    Number(process.hrtime.bigint() - xxhashStartNs) / 1e6;

  stats.attempted = cappedEntries.length;
  const skipPreEncodeDedupe = options.skipImagePreDedupe === true;
  const preferFastHash = cappedEntries.length >= 30 || skipPreEncodeDedupe;
  stats.timings.skippedPreEncodeDedupe = skipPreEncodeDedupe;
  const maxWorkerTaskMs = Math.max(
    1000,
    Number(options.maxWorkerTaskMs) || 8000,
  );
  const maxImageDimension = Math.max(
    512,
    Number(options.maxImageDimension) || 4000,
  );
  // 1500 bytes: only skip truly tiny icons (was 10000, was skipping 109 real images).
  const skipSmallImageBytes = Math.max(
    0,
    Number(options.skipSmallImageBytes) ?? 1500,
  );
  // 0 = disabled: previously 0.15 was skipping most JPEG images unprocessed.
  const skipWellCompressedJpegRatio =
    Number(options.skipWellCompressedJpegRatio) || 0;
  stats.limits = {
    maxDispatchTasks,
    maxWorkerTaskMs,
    maxImageDimension,
    skipSmallImageBytes,
    skipWellCompressedJpegRatio,
  };

  const canonicalByHash = new Map();
  const duplicateGroups = new Map();
  const encoded = [];
  const workerProfiles = [];
  const activeTasks = new Set();

  let completed = 0;
  const totalForProgress = Math.max(1, cappedEntries.length);
  const poolSize = Math.max(1, Number(workerPool.getSize?.() || 1));
  stats.workerCount = poolSize;
  const requestedConcurrencyCap = Number(options.imageConcurrency);
  const hardwareConcurrency = recommendedImageConcurrency(poolSize);
  const targetConcurrency =
    Number.isFinite(requestedConcurrencyCap) && requestedConcurrencyCap > 0
      ? Math.max(
          1,
          Math.min(hardwareConcurrency, Math.floor(requestedConcurrencyCap)),
        )
      : hardwareConcurrency;
  const dispatchConcurrency = Math.max(
    1,
    Math.min(poolSize, targetConcurrency),
  );
  const prepBatchSize = Math.max(
    1,
    Math.min(
      cappedEntries.length,
      Math.max(8, Math.min(12, dispatchConcurrency * 3)),
    ),
  );
  stats.timings.dispatchConcurrency = dispatchConcurrency;
  stats.timings.prepBatchSize = prepBatchSize;
  let firstDispatchNs = null;
  let prepAndHashMs = 0;

  const reportProgress = () => {
    if (typeof progressCallback !== "function") return;
    progressCallback(
      completed / totalForProgress,
      `images ${completed}/${totalForProgress}`,
    );
  };

  const buildPayload = (item, bytes) => ({
    sourceBytes: bytes,
    imageRefKey: refKey(item.imageEntry?.ref) || null,
    width: Number(item.inputMetadata?.width) || 0,
    height: Number(item.inputMetadata?.height) || 0,
    encodedSize: Number(item.source?.sourceSize) || 0,
    format: normalizeImageFormat(item.source?.sourceType || ""),
    bitsPerComponent:
      Number(item.source.bitsPerComponent) ||
      Number(item.imageEntry.bitsPerComponent) ||
      8,
    // Raw pixel metadata: tells worker to use sharp({raw:...}) mode,
    // skipping Sharp format-detection and metadata() call for FlateDecode images.
    rawPixels: item.source.rawPixels === true,
    rawWidth: Number(item.source.rawWidth) || 0,
    rawHeight: Number(item.source.rawHeight) || 0,
    rawChannels: Number(item.source.rawChannels) || 3,
    effectiveDpi: item.geometry.effectiveDpi,
    maxRenderWidthIn: item.geometry.maxRenderWidthIn,
    maxRenderHeightIn: item.geometry.maxRenderHeightIn,
    // Quality ladder shifted +3 to compensate for mozjpeg being disabled.
    // Standard libjpeg at q=91 ≈ mozjpeg at q=88 in visual quality.
    qualityLadder: Array.isArray(options.jpegQualitySteps)
      ? options.jpegQualitySteps
      : [91, 88, 85, 81, 77, 73, 69],
    ssimThreshold: Number(options.ssimThreshold) || 0.85,
    targetDpi: Number(options.targetDpi) || 150,
    minAdaptiveDpi: Number(options.minAdaptiveDpi) || 60,
    maxImageDimension,
    allowLossy: item.allowLossy,
    forceClass: item.source.bitsPerComponent === 1 ? "BILEVEL" : null,
    maxWorkerTaskMs,
    profileTask: options.profileImageTasks === true,
  });

  const awaitSlotIfNeeded = async () => {
    while (activeTasks.size >= dispatchConcurrency) {
      await Promise.race(activeTasks);
    }
  };

  const signatureByRefKey = new Map();
  const signatureGroupCount = new Map();
  if (!skipPreEncodeDedupe) {
    for (const imageEntry of cappedEntries) {
      const key = refKey(imageEntry?.ref);
      if (!key) continue;
      const signature = buildSignatureHint(context, imageEntry);
      if (!signature) continue;
      signatureByRefKey.set(key, signature);
      signatureGroupCount.set(
        signature,
        (signatureGroupCount.get(signature) || 0) + 1,
      );
    }
  }

  for (
    let batchStart = 0;
    batchStart < cappedEntries.length;
    batchStart += prepBatchSize
  ) {
    const batchEntries = cappedEntries.slice(
      batchStart,
      batchStart + prepBatchSize,
    );
    const preparedBatch = await Promise.all(
      batchEntries.map(async (imageEntry) => {
        const prepStartNs = process.hrtime.bigint();
        const entrySkip = shouldSkipImageByEntry(imageEntry, {
          skipSmallImageBytes,
          skipWellCompressedJpegRatio,
        });
        if (entrySkip.skip) {
          return {
            item: {
              imageEntry,
              skipped: true,
              skippedByPolicy: true,
              policyReason: entrySkip.reason,
              reason: `policy-skip:${entrySkip.reason}`,
            },
            prepMs: Number(process.hrtime.bigint() - prepStartNs) / 1e6,
          };
        }

        const entryKey = refKey(imageEntry?.ref);
        const signature = entryKey ? signatureByRefKey.get(entryKey) : null;
        const needsHash =
          !skipPreEncodeDedupe &&
          Boolean(signature) &&
          (signatureGroupCount.get(signature) || 0) > 1;

        const item = await buildImageWorkItem({
          sharp,
          context,
          imageEntry,
          xxhashInstance,
          preferFastHash,
          skipDedupeHash: !needsHash,
          needsHash,
        });

        return {
          item,
          prepMs: Number(process.hrtime.bigint() - prepStartNs) / 1e6,
        };
      }),
    );

    for (const prepared of preparedBatch) {
      prepAndHashMs += prepared.prepMs;
      const item = prepared.item;

      if (item.skipped) {
        if (item.skippedByPolicy) {
          if (item.policyReason === "already-small") {
            stats.skippedByHeuristics.alreadySmall += 1;
            stats.skippedImages += 1;
          } else if (item.policyReason === "already-well-compressed-jpeg") {
            stats.skippedByHeuristics.alreadyWellCompressedJpeg += 1;
            stats.skippedImages += 1;
          }
        }
        stats.skipped += 1;
        completed += 1;
        reportProgress();
        continue;
      }

      if (!skipPreEncodeDedupe && item.needsHash) {
        const hashKey = item.dedupeHash;
        if (hashKey && canonicalByHash.has(hashKey)) {
          const canonicalRef = canonicalByHash.get(hashKey);
          const canonicalKey = refKey(canonicalRef);
          if (!duplicateGroups.has(canonicalKey))
            duplicateGroups.set(canonicalKey, []);
          duplicateGroups.get(canonicalKey).push(item.imageEntry.ref);
          stats.dedupedBeforeEncode += 1;
          completed += 1;
          reportProgress();
          continue;
        }
        if (hashKey) {
          canonicalByHash.set(hashKey, item.imageEntry.ref);
        }
      }

      const skipDecision = shouldSkipImageRecompression(item, {
        skipSmallImageBytes,
        skipWellCompressedJpegRatio,
      });
      if (skipDecision.skip) {
        if (skipDecision.reason === "already-small") {
          stats.skippedByHeuristics.alreadySmall += 1;
          stats.skippedImages += 1;
        } else if (skipDecision.reason === "already-well-compressed-jpeg") {
          stats.skippedByHeuristics.alreadyWellCompressedJpeg += 1;
          stats.skippedImages += 1;
        }
        stats.skipped += 1;
        completed += 1;
        reportProgress();
        continue;
      }

      await awaitSlotIfNeeded();

      if (!firstDispatchNs) {
        firstDispatchNs = process.hrtime.bigint();
        stats.timings.firstDispatchLagMs =
          Number(firstDispatchNs - startedNs) / 1e6;
      }

      const dispatchPromise = (async () => {
        const imageRef = item.imageEntry.ref;
        const sourceSize = Number(item.source.sourceSize) || 0;
        const { bytes, transferList } = cloneForTransfer(
          item.source.sourceBuffer,
        );
        const payload = buildPayload(item, bytes);
        item.source.sourceBuffer = null;

        try {
          const workerResult = await workerPool.dispatch(
            "image-encode",
            payload,
            transferList,
            0,
            maxWorkerTaskMs + 1000,
          );
          encoded.push({
            imageRef,
            sourceSize,
            workerResult,
          });
        } catch (error) {
          const message = String(error?.message || "unknown-worker-error");
          const timeoutMatch = message.startsWith("worker-task-timeout:");
          if (timeoutMatch) {
            stats.skippedByHeuristics.workerTimeout += 1;
          }
          encoded.push({
            imageRef,
            sourceSize,
            workerResult: {
              skipped: true,
              reason: timeoutMatch ? message : `worker-error:${message}`,
            },
          });
        } finally {
          completed += 1;
          reportProgress();
        }
      })();

      activeTasks.add(dispatchPromise);
      stats.timings.dispatchedTasks += 1;
      dispatchPromise.finally(() => {
        activeTasks.delete(dispatchPromise);
      });
    }
  }

  await Promise.all(activeTasks);
  if (!firstDispatchNs) {
    stats.timings.firstDispatchLagMs =
      Number(process.hrtime.bigint() - startedNs) / 1e6;
  } else {
    stats.timings.workerDrainMs =
      Number(process.hrtime.bigint() - firstDispatchNs) / 1e6;
  }
  stats.timings.prepAndHashMs = prepAndHashMs;

  for (const { imageRef, sourceSize, workerResult } of encoded) {
    if (
      workerResult?.workerProfile &&
      typeof workerResult.workerProfile === "object"
    ) {
      workerProfiles.push(workerResult.workerProfile);
    }
    if (workerResult?.slowTask === true) {
      stats.slowTasks += 1;
    }

    if (!workerResult || workerResult.skipped) {
      if (
        workerResult?.reason &&
        String(workerResult.reason).startsWith("worker-error:")
      ) {
        stats.warnings.push(workerResult.reason);
      }
      stats.skipped += 1;
      continue;
    }

    const outputBytes =
      workerResult.outputBuffer instanceof ArrayBuffer
        ? new Uint8Array(
            workerResult.outputBuffer,
            Number(workerResult.outputByteOffset) || 0,
            Number(workerResult.outputByteLength) ||
              workerResult.outputBuffer.byteLength,
          )
        : workerResult.outputBytes instanceof Uint8Array
          ? workerResult.outputBytes
          : new Uint8Array(workerResult.outputBytes || []);

    const outputSize =
      Number(workerResult.outputSize) || outputBytes.byteLength;
    if (workerResult?.reason === "worker-task-timeout") {
      stats.skippedByHeuristics.workerTimeout += 1;
    }
    if (outputBytes.byteLength <= 0 || outputSize >= sourceSize) {
      stats.skipped += 1;
      continue;
    }

    const outputBuffer = Buffer.from(
      outputBytes.buffer,
      outputBytes.byteOffset,
      outputBytes.byteLength,
    );

    // Validate magic bytes before embedding to prevent "SOI not found" crashes
    // when Sharp produces unexpected output or source bytes are malformed.
    let embeddedImage;
    try {
      if (workerResult.format === "png") {
        const isPng =
          outputBuffer.length >= 4 &&
          outputBuffer[0] === 0x89 &&
          outputBuffer[1] === 0x50;
        if (!isPng) {
          stats.skipped += 1;
          stats.warnings.push("embed-skip:bad-png");
          continue;
        }
        embeddedImage = await pdfDoc.embedPng(outputBuffer);
      } else {
        const isJpeg =
          outputBuffer.length >= 2 &&
          outputBuffer[0] === 0xff &&
          outputBuffer[1] === 0xd8;
        if (!isJpeg) {
          stats.skipped += 1;
          stats.warnings.push("embed-skip:bad-jpeg-soi");
          continue;
        }
        embeddedImage = await pdfDoc.embedJpg(outputBuffer);
      }
    } catch (embedErr) {
      stats.skipped += 1;
      stats.warnings.push("embed-error:" + (embedErr?.message || "unknown"));
      continue;
    }

    const canonicalRef = imageRef;
    replaceImageReferenceEverywhere(context, canonicalRef, embeddedImage.ref);
    context.delete(canonicalRef);

    const duplicates = duplicateGroups.get(refKey(canonicalRef)) || [];
    for (const duplicateRef of duplicates) {
      replaceImageReferenceEverywhere(context, duplicateRef, embeddedImage.ref);
      context.delete(duplicateRef);
    }

    stats.recompressed += 1;
    stats.bytesBefore += sourceSize;
    stats.bytesAfter += outputSize;

    const className = workerResult.className || "UNKNOWN";
    if (!(className in stats.classCounts)) {
      stats.classCounts.UNKNOWN += 1;
    } else {
      stats.classCounts[className] += 1;
    }
  }

  if (stats.skippedByHeuristics.workerTimeout > 0) {
    stats.warnings.push(
      `worker-timeouts:${stats.skippedByHeuristics.workerTimeout}`,
    );
  }

  console.log(
    `[compressor] skipped ${stats.skippedImages} images (already compressed)`,
  );

  stats.timings.totalMs = Number(process.hrtime.bigint() - startedNs) / 1e6;
  stats.timings.profiledTaskCount = workerProfiles.length;
  if (workerProfiles.length > 0) {
    const topN = Math.max(
      1,
      Math.min(20, Math.floor(Number(options.profileImageTaskTopN) || 8)),
    );
    const workerProfileSummary = summarizeWorkerProfiles(workerProfiles, topN);
    stats.workerProfileSummary = workerProfileSummary;
    console.log(
      "[compressor] image-worker-profile",
      JSON.stringify(workerProfileSummary),
    );
  }
  console.log(
    "[compressor] image-phase-policy",
    JSON.stringify({
      limits: stats.limits,
      workerCount: stats.workerCount,
      sharpConcurrency: stats.sharpConcurrency,
      skippedByTaskCap: stats.skippedByTaskCap,
      skippedImages: stats.skippedImages,
      slowTasks: stats.slowTasks,
      skippedByHeuristics: stats.skippedByHeuristics,
    }),
  );
  console.log("[compressor] image-phase-detail", JSON.stringify(stats.timings));
  return stats;
}

module.exports = {
  processImages,
};
