"use strict";

const path = require("path");
const { pathToFileURL } = require("url");
const { PDFDocument, PDFDict, PDFRef } = require("pdf-lib");
const {
  cleanPdfDocument,
  deduplicateSharedResources,
  deduplicateNearDuplicateImages,
} = require("./cleaner");
const { subsetFonts } = require("./fonts");
const { processImages } = require("./images");
const { parsePdfInventory } = require("./parser");
const { recompressContentStreams } = require("./streams");
const { toBuffer, toRef } = require("./utils");
const { writeCompressedPdf } = require("./writer");

const PHASE_ORDER = [
  "analysis",
  "normalize",
  "free-wins",
  "images",
  "fonts",
  "dedupe",
  "streams",
  "writer",
  "validate",
];

const PHASE_WEIGHTS = {
  analysis: 0.12,
  normalize: 0.04,
  "free-wins": 0.1,
  images: 0.44,
  fonts: 0.09,
  dedupe: 0.09,
  streams: 0.07,
  writer: 0.03,
  validate: 0.02,
};

const DEFAULT_OPTIONS = {
  targetDpi: 150,
  imageConcurrency: undefined,
  zlibLevel: 6,
  objectsPerTick: 160,
  jpegQualitySteps: [88, 85, 82, 78, 74, 70, 66],
  minAdaptiveDpi: 72,
  useZopfli: true,
  zopfliIterations: 5,
  zopfliMinBytes: 50000,
  ssimThreshold: 0.85,
  maxImageDimension: 4000,
  maxDispatchTasks: 500,
  maxWorkerTaskMs: 8000,
  skipSmallImageBytes: 1500,
  skipWellCompressedJpegRatio: 0.15,
  enableFontSubsetting: true,
  enableNearDuplicateImageDedupe: true,
  profileImageTasks: false,
  profileImageTaskTopN: 8,
};

function createPhaseTimer() {
  const startedNs = process.hrtime.bigint();
  const marks = new Map();
  const durations = {};

  return {
    markStart(phase) {
      marks.set(phase, process.hrtime.bigint());
    },
    markEnd(phase) {
      const startNs = marks.get(phase);
      if (!startNs) return;
      const endNs = process.hrtime.bigint();
      const durationMs = Number(endNs - startNs) / 1e6;
      durations[`${phase}Ms`] = durationMs;
    },
    totalMs() {
      return Number(process.hrtime.bigint() - startedNs) / 1e6;
    },
    report(label = "PDF Compression Timing") {
      const entries = Object.entries(durations)
        .map(([phase, ms]) => ({
          phase,
          ms: Number(ms.toFixed(2)),
        }))
        .sort((a, b) => b.ms - a.ms);
      const report = {
        label,
        totalMs: Number(this.totalMs().toFixed(2)),
        phases: entries,
      };
      console.log("[compressor] timing-report", JSON.stringify(report));
      return { ...durations };
    },
    snapshot() {
      return { ...durations };
    },
  };
}

function getPhaseOverallProgress(phase, phaseProgress) {
  const clampedPhase = Math.max(0, Math.min(1, Number(phaseProgress) || 0));
  let overall = 0;
  for (const phaseName of PHASE_ORDER) {
    if (phaseName === phase) {
      overall += (PHASE_WEIGHTS[phaseName] || 0) * clampedPhase;
      break;
    }
    overall += PHASE_WEIGHTS[phaseName] || 0;
  }
  return Math.max(0, Math.min(1, overall));
}

function emitProgress(onProgress, phase, phaseProgress, detail, extra = {}) {
  if (typeof onProgress !== "function") return;
  onProgress({
    phase,
    phaseProgress: Math.max(0, Math.min(1, Number(phaseProgress) || 0)),
    overallProgress: getPhaseOverallProgress(phase, phaseProgress),
    detail: detail || "",
    ...extra,
  });
}

function summarizeInventory(inventory) {
  return {
    pageCount: inventory.pageCount,
    objectCount: Array.isArray(inventory.objects)
      ? inventory.objects.length
      : 0,
    images: Array.isArray(inventory.images) ? inventory.images.length : 0,
    fonts: Array.isArray(inventory.fonts) ? inventory.fonts.length : 0,
    contentStreams: Array.isArray(inventory.contentRefs)
      ? inventory.contentRefs.length
      : 0,
    metadataRefs: Array.isArray(inventory.metadataRefs)
      ? inventory.metadataRefs.length
      : 0,
    thumbnailRefs: Array.isArray(inventory.thumbnailRefs)
      ? inventory.thumbnailRefs.length
      : 0,
    safetyFlags: inventory.safetyFlags || {},
    deadObjects: Array.isArray(inventory.objectGraph?.deadObjectKeys)
      ? inventory.objectGraph.deadObjectKeys.length
      : 0,
    totals: inventory.totals || {},
  };
}

function detectScannedFastPath(inventory) {
  const pageCount = Math.max(0, Number(inventory?.pageCount) || 0);
  if (pageCount <= 0) {
    return {
      enabled: false,
      singleImagePageRatio: 0,
      pagesWithImagesRatio: 0,
      pageCount,
      fontCount: 0,
    };
  }

  const fonts = Array.isArray(inventory?.fonts) ? inventory.fonts : [];
  const images = Array.isArray(inventory?.images) ? inventory.images : [];
  const pageImageMap = new Map();

  for (const image of images) {
    const usages = Array.isArray(image?.usages) ? image.usages : [];
    const imageId = image?.key || (image?.ref ? image.ref.toString() : "");
    if (!imageId) continue;
    for (const usage of usages) {
      if (usage?.fromContent === false) continue;
      const pageIndex = Number(usage?.pageIndex);
      if (
        !Number.isInteger(pageIndex) ||
        pageIndex < 0 ||
        pageIndex >= pageCount
      )
        continue;
      if (!pageImageMap.has(pageIndex)) pageImageMap.set(pageIndex, new Set());
      pageImageMap.get(pageIndex).add(imageId);
    }
  }

  let singleImagePages = 0;
  for (let i = 0; i < pageCount; i += 1) {
    const count = pageImageMap.get(i)?.size || 0;
    if (count === 1) singleImagePages += 1;
  }

  const singleImagePageRatio = singleImagePages / Math.max(1, pageCount);
  const pagesWithImagesRatio = pageImageMap.size / Math.max(1, pageCount);
  const fontCount = fonts.length;

  return {
    enabled:
      fontCount === 0 &&
      singleImagePageRatio >= 0.9 &&
      pagesWithImagesRatio >= 0.9,
    singleImagePageRatio,
    pagesWithImagesRatio,
    pageCount,
    fontCount,
  };
}

const shouldUseZopfli = (streamSize, pageCount, imageCount) => {
  if (pageCount > 80) return false;
  if (imageCount > 100) return false;
  if (streamSize < 50_000) return false;
  return true;
};

function applyStreamCompressionPolicy(inventory, options) {
  const pageCount = Math.max(0, Number(inventory?.pageCount) || 0);
  const imageCount = Array.isArray(inventory?.images)
    ? inventory.images.length
    : 0;
  const streamBytes = Math.max(
    0,
    Number(inventory?.totals?.["content-stream"]) || 0,
  );
  const zopfliEligible = shouldUseZopfli(streamBytes, pageCount, imageCount);
  options.useZopfli = false;
  options.zlibLevel = 6;

  return {
    useZopfli: false,
    zopfliMinBytes: null,
    zopfliIterations: null,
    reason: zopfliEligible ? "disabled-by-qpdf-strategy" : "guard-disabled",
    zopfliEligible,
    streamBytes,
    zlibLevel: 6,
    pageCount,
    imageCount,
  };
}

function hasEncryptMarker(sourceBuffer) {
  try {
    return sourceBuffer.includes(Buffer.from("/Encrypt", "ascii"));
  } catch (error) {
    return false;
  }
}

async function tryLoadPdf(sourceBuffer, options = {}) {
  return PDFDocument.load(sourceBuffer, {
    ignoreEncryption: false,
    updateMetadata: false,
    throwOnInvalidObject: false,
    ...options,
  });
}

async function runStructuralValidation(
  sourceBuffer,
  outputBuffer,
  expectedPageCount,
) {
  const checks = {
    pageCountMatch: true,
    imageRefsResolvable: true,
    fontRefsResolvable: true,
    trailerRootPresent: true,
    outputSmaller: outputBuffer.length < sourceBuffer.length,
  };
  const warnings = [];
  const criticalErrors = [];

  let inputDoc;
  let outputDoc;
  try {
    inputDoc = await PDFDocument.load(sourceBuffer, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
    });
    outputDoc = await PDFDocument.load(outputBuffer, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
    });
  } catch (error) {
    criticalErrors.push(`structural-load-failed:${error.message}`);
    return { checks, warnings, criticalErrors };
  }

  const inputPageCount = inputDoc.getPageCount();
  const outputPageCount = outputDoc.getPageCount();
  checks.pageCountMatch = inputPageCount === outputPageCount;
  if (!checks.pageCountMatch) {
    criticalErrors.push(
      `page-count-mismatch:${inputPageCount}->${outputPageCount}`,
    );
  }

  if (
    Number.isFinite(expectedPageCount) &&
    expectedPageCount > 0 &&
    outputPageCount !== expectedPageCount
  ) {
    criticalErrors.push(
      `expected-page-count-mismatch:${expectedPageCount}->${outputPageCount}`,
    );
  }

  checks.trailerRootPresent =
    outputDoc.context.trailerInfo?.Root instanceof PDFRef;
  if (!checks.trailerRootPresent) {
    criticalErrors.push("missing-trailer-root");
  }

  const context = outputDoc.context;
  const unresolvedImageRefs = [];
  const unresolvedFontRefs = [];

  for (const page of outputDoc.getPages()) {
    const entries = page.node.normalizedEntries();

    if (entries.XObject instanceof PDFDict) {
      for (const [, xObjectValue] of entries.XObject.entries()) {
        const ref = toRef(context, xObjectValue);
        if (!ref) continue;
        try {
          context.lookup(ref);
        } catch (error) {
          unresolvedImageRefs.push(ref.toString());
        }
      }
    }

    if (entries.Font instanceof PDFDict) {
      for (const [, fontValue] of entries.Font.entries()) {
        const ref = toRef(context, fontValue);
        if (!ref) continue;
        try {
          context.lookup(ref);
        } catch (error) {
          unresolvedFontRefs.push(ref.toString());
        }
      }
    }
  }

  if (unresolvedImageRefs.length > 0) {
    checks.imageRefsResolvable = false;
    criticalErrors.push(`unresolved-image-refs:${unresolvedImageRefs.length}`);
  }
  if (unresolvedFontRefs.length > 0) {
    checks.fontRefsResolvable = false;
    criticalErrors.push(`unresolved-font-refs:${unresolvedFontRefs.length}`);
  }

  return { checks, warnings, criticalErrors };
}

function computeQuickSsimFromRgba(reference, candidate, width, height) {
  if (!reference || !candidate || width <= 0 || height <= 0) return 0;

  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  const block = 8;
  let sum = 0;
  let count = 0;

  const toY = (data, index) =>
    0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];

  for (let by = 0; by < height; by += block) {
    const yMax = Math.min(height, by + block);
    for (let bx = 0; bx < width; bx += block) {
      const xMax = Math.min(width, bx + block);
      let n = 0;
      let sumX = 0;
      let sumY = 0;
      let sumXX = 0;
      let sumYY = 0;
      let sumXY = 0;

      for (let y = by; y < yMax; y += 1) {
        for (let x = bx; x < xMax; x += 1) {
          const idx = (y * width + x) * 4;
          const a = toY(reference, idx);
          const b = toY(candidate, idx);
          sumX += a;
          sumY += b;
          sumXX += a * a;
          sumYY += b * b;
          sumXY += a * b;
          n += 1;
        }
      }

      if (n <= 1) continue;
      const meanX = sumX / n;
      const meanY = sumY / n;
      const varianceX = sumXX / n - meanX * meanX;
      const varianceY = sumYY / n - meanY * meanY;
      const covariance = sumXY / n - meanX * meanY;
      const numerator = (2 * meanX * meanY + c1) * (2 * covariance + c2);
      const denominator =
        (meanX * meanX + meanY * meanY + c1) * (varianceX + varianceY + c2);
      const score = denominator > 1e-9 ? numerator / denominator : 0;
      sum += Math.max(0, Math.min(1, score));
      count += 1;
    }
  }

  if (count <= 0) return 0;
  return sum / count;
}

async function runDeepValidation(sourceBuffer, outputBuffer) {
  const warnings = [];
  const checks = {
    textExtractionRegressed: false,
    renderSpotCheckRan: false,
    renderSpotCheckPassed: null,
  };

  try {
    const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
    let standardFontDataUrl = pathToFileURL(
      path.join(process.cwd(), "node_modules/pdfjs-dist/standard_fonts"),
    ).href;
    if (!standardFontDataUrl.endsWith("/")) standardFontDataUrl += "/";
    const inputTask = pdfjsLib.getDocument({
      data: new Uint8Array(sourceBuffer),
      disableWorker: true,
      standardFontDataUrl,
      verbosity: 0,
    });
    const outputTask = pdfjsLib.getDocument({
      data: new Uint8Array(outputBuffer),
      disableWorker: true,
      standardFontDataUrl,
      verbosity: 0,
    });

    const [inputJsDoc, outputJsDoc] = await Promise.all([
      inputTask.promise,
      outputTask.promise,
    ]);

    const extractText = async (doc) => {
      const page = await doc.getPage(1);
      const content = await page.getTextContent();
      const text = (content.items || [])
        .map((item) => item.str || "")
        .join(" ")
        .trim();
      if (page.cleanup) page.cleanup();
      return text;
    };

    const [inputText, outputText] = await Promise.all([
      extractText(inputJsDoc),
      extractText(outputJsDoc),
    ]);

    if (inputText.length > 0 && outputText.length === 0) {
      checks.textExtractionRegressed = true;
      warnings.push("text-extraction-regression");
    }

    // Optional render validation in debug mode when node-canvas is available.
    try {
      const canvasLib = require("canvas");
      if (canvasLib?.createCanvas) {
        const renderPageRgba = async (doc, pageNumber) => {
          const page = await doc.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 1 });
          const width = Math.max(1, Math.floor(viewport.width));
          const height = Math.max(1, Math.floor(viewport.height));
          const canvas = canvasLib.createCanvas(width, height);
          const ctx = canvas.getContext("2d", { alpha: false });
          await page.render({ canvasContext: ctx, viewport }).promise;
          const imageData = ctx.getImageData(0, 0, width, height);
          if (page.cleanup) page.cleanup();
          return {
            data: imageData.data,
            width,
            height,
          };
        };

        const pageCount = Math.max(1, inputJsDoc.numPages || 1);
        const middlePage = Math.max(1, Math.floor(pageCount / 2));
        const pagesToCheck = [...new Set([1, middlePage])];
        checks.renderSpotCheckRan = true;

        let minSsim = 1;
        for (const pageNo of pagesToCheck) {
          const [inputRgba, outputRgba] = await Promise.all([
            renderPageRgba(inputJsDoc, pageNo),
            renderPageRgba(outputJsDoc, pageNo),
          ]);

          const width = Math.min(inputRgba.width, outputRgba.width);
          const height = Math.min(inputRgba.height, outputRgba.height);
          if (width <= 0 || height <= 0) continue;

          const ssim = computeQuickSsimFromRgba(
            inputRgba.data,
            outputRgba.data,
            width,
            height,
          );
          minSsim = Math.min(minSsim, ssim);
        }

        checks.renderSpotCheckPassed = minSsim >= 0.85;
        if (checks.renderSpotCheckPassed === false) {
          warnings.push(`render-ssim-low:${minSsim.toFixed(4)}`);
        }
      }
    } catch (error) {
      warnings.push(`render-check-skipped:${error.message}`);
    }

    await Promise.all([
      inputJsDoc.destroy?.() || Promise.resolve(),
      outputJsDoc.destroy?.() || Promise.resolve(),
    ]);
  } catch (error) {
    warnings.push(`text-check-skipped:${error.message}`);
  }

  return { checks, warnings };
}

async function compressPdfBuffer(inputBytes, userOptions = {}) {
  const startedAt = Date.now();
  const phaseTimer = createPhaseTimer();
  const sourceBuffer = toBuffer(inputBytes);
  const options = {
    ...DEFAULT_OPTIONS,
    ...(userOptions || {}),
  };
  const onProgress =
    typeof options.onProgress === "function" ? options.onProgress : null;
  const phaseTimes = {};

  emitProgress(onProgress, "analysis", 0.02, "Opening PDF");

  phaseTimer.markStart("analysis");

  let pdfDoc;
  try {
    pdfDoc = await tryLoadPdf(sourceBuffer);
  } catch (loadError) {
    const encryptedLikely = hasEncryptMarker(sourceBuffer);
    if (encryptedLikely) {
      phaseTimer.markEnd("analysis");
      Object.assign(phaseTimes, phaseTimer.snapshot());
      emitProgress(
        onProgress,
        "analysis",
        1,
        "Encrypted PDF detected; returning original",
      );
      return {
        buffer: Buffer.from(sourceBuffer),
        stats: {
          sourceSize: sourceBuffer.length,
          outputSize: sourceBuffer.length,
          reduction: 0,
          elapsedMs: Date.now() - startedAt,
          phaseTimes,
          inventory: null,
          phases: {},
          validation: {
            checks: {
              pageCountMatch: true,
              outputSmaller: false,
              textExtractionRegressed: false,
              renderSpotCheckRan: false,
              renderSpotCheckPassed: null,
            },
            warnings: ["encrypted-pdf-unsupported"],
          },
          aborted: true,
          reason: "encrypted-pdf-unsupported",
        },
      };
    }
    throw loadError;
  }

  emitProgress(
    onProgress,
    "analysis",
    0.25,
    "Safety analysis and object graph",
  );
  const inventory = await parsePdfInventory(pdfDoc, sourceBuffer);
  phaseTimer.markEnd("analysis");
  Object.assign(phaseTimes, phaseTimer.snapshot());

  if (inventory?.safetyFlags?.hasEncryption) {
    emitProgress(
      onProgress,
      "analysis",
      1,
      "Encrypted PDF detected; returning original",
    );
    return {
      buffer: Buffer.from(sourceBuffer),
      stats: {
        sourceSize: sourceBuffer.length,
        outputSize: sourceBuffer.length,
        reduction: 0,
        elapsedMs: Date.now() - startedAt,
        phaseTimes,
        inventory: summarizeInventory(inventory),
        phases: {},
        validation: {
          checks: {
            pageCountMatch: true,
            outputSmaller: false,
            textExtractionRegressed: false,
            renderSpotCheckRan: false,
            renderSpotCheckPassed: null,
          },
          warnings: ["encrypted-pdf-unsupported"],
        },
        aborted: true,
        reason: "encrypted-pdf-unsupported",
      },
    };
  }

  const compressionProfile = detectScannedFastPath(inventory);
  const streamPolicy = applyStreamCompressionPolicy(inventory, options);
  if (compressionProfile.enabled) {
    options.enableFontSubsetting = false;
    options.enableNearDuplicateImageDedupe = false;
    options.skipImagePreDedupe = true;
    options.skipDedupePhase = true;
    options.skipStreamsPhase = true;
  }
  console.log(
    "[compressor] path-decision",
    JSON.stringify({
      mode: compressionProfile.enabled ? "scanned-fast-path" : "full-pipeline",
      pageCount: compressionProfile.pageCount,
      imageCount: Array.isArray(inventory?.images)
        ? inventory.images.length
        : 0,
      fontCount: compressionProfile.fontCount,
      singleImagePageRatio: Number(
        (compressionProfile.singleImagePageRatio || 0).toFixed(4),
      ),
      pagesWithImagesRatio: Number(
        (compressionProfile.pagesWithImagesRatio || 0).toFixed(4),
      ),
      flags: {
        skipImagePreDedupe: options.skipImagePreDedupe === true,
        skipDedupePhase: options.skipDedupePhase === true,
        skipStreamsPhase: options.skipStreamsPhase === true,
        enableFontSubsetting: options.enableFontSubsetting !== false,
        useZopfli: options.useZopfli !== false,
        zopfliMinBytes: Number(options.zopfliMinBytes) || null,
        zopfliIterations: Number(options.zopfliIterations) || null,
        profileImageTasks: options.profileImageTasks === true,
        maxImageDimension: Number(options.maxImageDimension) || null,
        maxDispatchTasks: Number(options.maxDispatchTasks) || null,
        maxWorkerTaskMs: Number(options.maxWorkerTaskMs) || null,
      },
      streamPolicy,
    }),
  );

  emitProgress(onProgress, "analysis", 1, "Analysis complete", {
    safetyFlags: inventory.safetyFlags,
    profile: compressionProfile.enabled ? "scanned-fast-path" : "default",
  });

  phaseTimer.markStart("normalize");
  emitProgress(onProgress, "normalize", 0.3, "Normalizing object model");
  // pdf-lib writes a fresh single-revision file on save, effectively flattening incremental updates.
  phaseTimer.markEnd("normalize");
  Object.assign(phaseTimes, phaseTimer.snapshot());
  emitProgress(onProgress, "normalize", 1, "Normalization complete");

  phaseTimer.markStart("free-wins");
  emitProgress(
    onProgress,
    "free-wins",
    0.08,
    "Applying metadata/content cleanup",
  );
  const cleanerStats = await cleanPdfDocument(pdfDoc, inventory, {
    ...options,
    enableNearDuplicateImageDedupe: false,
  });
  phaseTimer.markEnd("free-wins");
  Object.assign(phaseTimes, phaseTimer.snapshot());
  emitProgress(onProgress, "free-wins", 1, "Free-win cleanup complete");

  let imageStats = null;
  let fontStats = null;
  emitProgress(onProgress, "images", 0.01, "Recompressing images");
  emitProgress(onProgress, "fonts", 0.05, "Subsetting fonts");
  phaseTimer.markStart("images");
  phaseTimer.markStart("fonts");

  await Promise.all([
    (async () => {
      imageStats = await processImages(
        pdfDoc,
        inventory,
        options,
        (phaseProgress, detail) =>
          emitProgress(onProgress, "images", phaseProgress, detail),
      );
      phaseTimer.markEnd("images");
      Object.assign(phaseTimes, phaseTimer.snapshot());
      emitProgress(onProgress, "images", 1, "Image phase complete");
    })(),
    (async () => {
      fontStats = await subsetFonts(pdfDoc, inventory, options);
      phaseTimer.markEnd("fonts");
      Object.assign(phaseTimes, phaseTimer.snapshot());
      emitProgress(onProgress, "fonts", 1, "Font phase complete");
    })(),
  ]);

  phaseTimer.markStart("dedupe");
  let dedupeStats;
  if (options.skipDedupePhase === true) {
    dedupeStats = { skippedByFastPath: true };
    emitProgress(
      onProgress,
      "dedupe",
      1,
      "Deduplication skipped (scanned fast-path)",
    );
  } else {
    emitProgress(
      onProgress,
      "dedupe",
      0.08,
      "Deduplicating objects and resources",
    );
    dedupeStats = await deduplicateSharedResources(pdfDoc, inventory);
    if (options.enableNearDuplicateImageDedupe !== false) {
      dedupeStats.nearDuplicates = await deduplicateNearDuplicateImages(pdfDoc);
    }
    emitProgress(onProgress, "dedupe", 1, "Deduplication complete");
  }
  phaseTimer.markEnd("dedupe");
  Object.assign(phaseTimes, phaseTimer.snapshot());

  phaseTimer.markStart("streams");
  let streamStats;
  let outputBuffer = null;
  if (options.skipStreamsPhase === true) {
    streamStats = { skippedByFastPath: true, method: "skipped" };
    emitProgress(
      onProgress,
      "streams",
      1,
      "Content stream phase skipped (scanned fast-path)",
    );
  } else {
    emitProgress(onProgress, "streams", 0.05, "Recompressing Flate streams");
    const streamInputBuffer = await writeCompressedPdf(pdfDoc, options);
    emitProgress(onProgress, "streams", 0.25, "Preparing stream compression");
    const streamResult = await recompressContentStreams(
      streamInputBuffer,
      inventory,
      options,
    );
    streamStats = streamResult?.stats || {
      method: "zlib-fallback",
      warnings: ["stream-result-missing"],
    };
    outputBuffer = Buffer.isBuffer(streamResult?.buffer)
      ? streamResult.buffer
      : Buffer.from(streamInputBuffer);
    emitProgress(onProgress, "streams", 1, "Content stream phase complete");
  }
  phaseTimer.markEnd("streams");
  Object.assign(phaseTimes, phaseTimer.snapshot());

  phaseTimer.markStart("writer");
  emitProgress(onProgress, "writer", 0.1, "Writing optimized PDF");
  if (!outputBuffer) {
    outputBuffer = await writeCompressedPdf(pdfDoc, options);
  }
  phaseTimer.markEnd("writer");
  Object.assign(phaseTimes, phaseTimer.snapshot());
  emitProgress(onProgress, "writer", 1, "PDF rebuild complete");

  phaseTimer.markStart("validate");
  emitProgress(onProgress, "validate", 0.2, "Validating output");
  const structuralValidation = await runStructuralValidation(
    sourceBuffer,
    outputBuffer,
    inventory.pageCount,
  );
  const deepValidation =
    options.enableDeepValidation === true
      ? await runDeepValidation(sourceBuffer, outputBuffer)
      : {
          checks: {
            textExtractionRegressed: false,
            renderSpotCheckRan: false,
            renderSpotCheckPassed: null,
          },
          warnings: ["deep-validation-disabled"],
        };

  const validation = {
    checks: {
      ...structuralValidation.checks,
      ...deepValidation.checks,
    },
    warnings: [
      ...(structuralValidation.warnings || []),
      ...(deepValidation.warnings || []),
      ...(structuralValidation.criticalErrors || []),
    ],
    structural: structuralValidation,
    deep: deepValidation,
  };
  phaseTimer.markEnd("validate");
  Object.assign(phaseTimes, phaseTimer.snapshot());
  emitProgress(onProgress, "validate", 1, "Validation complete");
  phaseTimer.report("PDF Compression Pipeline");

  let finalBuffer = outputBuffer;
  const sourceSize = sourceBuffer.length;
  const outputSize = outputBuffer.length;

  if ((structuralValidation.criticalErrors || []).length > 0) {
    console.error(
      "[compressor] structural-validation-failed",
      JSON.stringify(structuralValidation.criticalErrors),
    );
    finalBuffer = Buffer.from(sourceBuffer);
    validation.warnings.push("structural-validation-failed-returned-original");
  }

  if (outputSize >= sourceSize) {
    finalBuffer = Buffer.from(sourceBuffer);
    validation.warnings.push("output-not-smaller-returned-original");
  }

  const finalSize = finalBuffer.length;
  const reduction =
    sourceSize > 0
      ? Math.max(0, ((sourceSize - finalSize) / sourceSize) * 100)
      : 0;

  return {
    buffer: finalBuffer,
    stats: {
      sourceSize,
      outputSize: finalSize,
      reduction,
      elapsedMs: Date.now() - startedAt,
      phaseTimes,
      compressionProfile,
      streamPolicy,
      streamMethod: streamStats?.method || null,
      inventory: summarizeInventory(inventory),
      phases: {
        cleaner: cleanerStats,
        images: imageStats,
        fonts: fontStats,
        dedupe: dedupeStats,
        streams: streamStats,
      },
      validation,
    },
  };
}

module.exports = {
  compressPdfBuffer,
};
