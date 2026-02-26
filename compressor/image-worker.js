"use strict";

const sharp = require("sharp");
sharp.concurrency(1);
sharp.cache(false);
const { parentPort } = require("worker_threads");

function getSharp() {
  return sharp;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

function toBuffer(bytes) {
  if (Buffer.isBuffer(bytes)) return bytes;
  if (bytes instanceof Uint8Array) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (ArrayBuffer.isView(bytes)) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(bytes);
  }
  return Buffer.alloc(0);
}

function nsToMs(deltaNs) {
  return Number(deltaNs) / 1e6;
}

function nowNs() {
  return process.hrtime.bigint();
}

function createTaskProfile(payload, sourceBytesLength) {
  return {
    imageRefKey:
      typeof payload?.imageRefKey === "string" ? payload.imageRefKey : null,
    inputBytes: Number(sourceBytesLength) || 0,
    inputWidth: 0,
    inputHeight: 0,
    inputPixels: 0,
    className: null,
    allowLossy: payload?.allowLossy !== false,
    effectiveDpi: Number(payload?.effectiveDpi) || 0,
    targetDpi: Number(payload?.targetDpi) || 0,
    minAdaptiveDpi: Number(payload?.minAdaptiveDpi) || 0,
    maxImageDimension: Number(payload?.maxImageDimension) || 0,
    inputDownscaled: null,
    dpiStepCount: 0,
    qualityCandidateCount: 0,
    fastSkipCount: 0,
    selected: null,
    skipped: false,
    skippedReason: null,
    timingsMs: {
      total: 0,
      inputDownscale: 0,
      metadata: 0,
      classify: 0,
      buildReference: 0,
      metricDownscale: 0,
      jpegEncode: 0,
      pngEncode: 0,
      metricEvaluate: 0,
      metricDecode: 0,
      metricMath: 0,
    },
    sharpCallCounts: {
      inputDownscale: 0,
      metadata: 0,
      classify: 0,
      buildReference: 0,
      metricDownscale: 0,
      jpegEncode: 0,
      pngEncode: 0,
      metricDecode: 0,
    },
  };
}

function addProfileTiming(profile, key, deltaNs) {
  if (!profile || !profile.timingsMs || !key) return;
  profile.timingsMs[key] = (profile.timingsMs[key] || 0) + nsToMs(deltaNs);
}

function incrementProfileCount(profile, key) {
  if (!profile || !profile.sharpCallCounts || !key) return;
  profile.sharpCallCounts[key] = (profile.sharpCallCounts[key] || 0) + 1;
}

async function timedAsync(profile, timingKey, countKey, fn) {
  if (!profile) return fn();
  const startNs = nowNs();
  const result = await fn();
  addProfileTiming(profile, timingKey, nowNs() - startNs);
  if (countKey) incrementProfileCount(profile, countKey);
  return result;
}

function finalizeProfile(profile, taskStartedNs, extras = {}) {
  if (!profile) return null;
  profile.timingsMs.total = nsToMs(nowNs() - taskStartedNs);
  if (extras && typeof extras === "object") {
    Object.assign(profile, extras);
  }
  return profile;
}

function rgbToLuminance(raw, channels) {
  const stride = Math.max(1, channels || 3);
  const pixelCount = Math.floor(raw.length / stride);
  const y = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * stride;
    const r = raw[offset] || 0;
    const g = raw[offset + 1] || r;
    const b = raw[offset + 2] || r;
    y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return y;
}

function computeLaplacianVariance(gray, width, height) {
  if (!gray || gray.length === 0 || width < 3 || height < 3) return 0;

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const idx = y * width + x;
      const response =
        gray[idx - width] +
        gray[idx - 1] -
        4 * gray[idx] +
        gray[idx + 1] +
        gray[idx + width];
      sum += response;
      sumSq += response * response;
      count += 1;
    }
  }

  if (count <= 0) return 0;
  const mean = sum / count;
  const variance = sumSq / count - mean * mean;
  return Number.isFinite(variance) ? Math.max(0, variance) : 0;
}

function computeStdDev(values) {
  if (!values || values.length === 0) return 0;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    sum += v;
    sumSq += v * v;
  }
  const n = values.length;
  const mean = sum / n;
  const variance = sumSq / n - mean * mean;
  return Math.sqrt(Math.max(0, variance));
}

function computeUniqueColorRatio(raw, channels) {
  const stride = Math.max(1, channels || 3);
  const pixelCount = Math.floor(raw.length / stride);
  if (pixelCount <= 0) return 0;

  const sampleTarget = 180000;
  const step = Math.max(1, Math.floor(pixelCount / sampleTarget));
  const seen = new Set();
  let sampled = 0;

  for (let i = 0; i < pixelCount; i += step) {
    const offset = i * stride;
    const r = raw[offset] || 0;
    const g = raw[offset + 1] || r;
    const b = raw[offset + 2] || r;
    const key = (r << 16) | (g << 8) | b;
    seen.add(key);
    sampled += 1;
  }

  if (sampled <= 0) return 0;
  return seen.size / sampled;
}

function computePeriodicityScore(gray, width, height) {
  if (!gray || gray.length === 0 || width < 32 || height < 32) return 0;

  const rowStart = Math.floor(height * 0.2);
  const rowEnd = Math.floor(height * 0.8);
  const lagMin = 2;
  const lagMax = 20;

  let mean = 0;
  const count = width * Math.max(1, rowEnd - rowStart);
  if (count <= 0) return 0;
  for (let y = rowStart; y < rowEnd; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      mean += gray[rowOffset + x];
    }
  }
  mean /= count;

  let variance = 0;
  for (let y = rowStart; y < rowEnd; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      const d = gray[rowOffset + x] - mean;
      variance += d * d;
    }
  }
  if (variance <= 1e-6) return 0;

  let maxCorr = 0;
  for (let lag = lagMin; lag <= lagMax; lag += 1) {
    let cov = 0;
    for (let y = rowStart; y < rowEnd; y += 1) {
      const rowOffset = y * width;
      for (let x = lag; x < width; x += 1) {
        cov +=
          (gray[rowOffset + x] - mean) * (gray[rowOffset + x - lag] - mean);
      }
    }
    const corr = cov / variance;
    if (corr > maxCorr) maxCorr = corr;
  }

  return Math.max(0, maxCorr);
}

function computeSsim8x8(refY, cmpY, width, height) {
  if (!refY || !cmpY || width <= 0 || height <= 0) return 0;
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  const window = 8;

  let blockCount = 0;
  let ssimSum = 0;

  for (let by = 0; by < height; by += window) {
    const yMax = Math.min(height, by + window);
    for (let bx = 0; bx < width; bx += window) {
      const xMax = Math.min(width, bx + window);

      let n = 0;
      let sumX = 0;
      let sumY = 0;
      let sumXX = 0;
      let sumYY = 0;
      let sumXY = 0;

      for (let y = by; y < yMax; y += 1) {
        const row = y * width;
        for (let x = bx; x < xMax; x += 1) {
          const idx = row + x;
          const a = refY[idx];
          const b = cmpY[idx];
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
      const ssim = denominator > 1e-9 ? numerator / denominator : 0;

      ssimSum += clamp(ssim, 0, 1);
      blockCount += 1;
    }
  }

  if (blockCount <= 0) return 0;
  return clamp(ssimSum / blockCount, 0, 1);
}

async function classifyImage(sharp, sourceBuffer, bpc, rawInfo) {
  if (bpc === 1) {
    return {
      className: "BILEVEL",
      metrics: {
        laplacianVariance: 0,
        yStdDev: 0,
        uniqueColorRatio: 0,
        periodicity: 0,
      },
    };
  }

  // rawInfo present = raw pixel buffer; use sharp({raw:...}) instead of auto-detect.
  // 256×256 sample is sufficient for texture stats; nearest kernel is fast.
  const sharpInput = rawInfo
    ? sharp(sourceBuffer, {
        raw: { width: rawInfo.w, height: rawInfo.h, channels: rawInfo.c },
        failOnError: false,
        limitInputPixels: false,
      })
    : sharp(sourceBuffer, {
        failOnError: false,
        limitInputPixels: false,
        sequentialRead: true,
      });

  const sample = await sharpInput
    .resize({
      width: 256,
      height: 256,
      fit: "inside",
      withoutEnlargement: true,
      kernel: "nearest",
    })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  const gray = rgbToLuminance(sample.data, sample.info.channels);
  const laplacianVariance = computeLaplacianVariance(
    gray,
    sample.info.width,
    sample.info.height,
  );
  const yStdDev = computeStdDev(gray);
  const uniqueColorRatio = computeUniqueColorRatio(
    sample.data,
    sample.info.channels,
  );
  const periodicity = computePeriodicityScore(
    gray,
    sample.info.width,
    sample.info.height,
  );

  let className;
  if (laplacianVariance > 800) {
    className = "SCANNED_TEXT";
  } else if (laplacianVariance < 200) {
    className = yStdDev > 60 && uniqueColorRatio > 0.3 ? "PHOTO" : "SYNTHETIC";
  } else {
    className = yStdDev > 60 && uniqueColorRatio > 0.3 ? "PHOTO" : "SYNTHETIC";
  }

  if (className === "PHOTO" && periodicity > 0.17) {
    className = "HALFTONE_PHOTO";
  }

  return {
    className,
    metrics: {
      laplacianVariance,
      yStdDev,
      uniqueColorRatio,
      periodicity,
    },
  };
}

function buildDpiSteps(effectiveDpi, minDpi, maxSteps) {
  // Cap at maxSteps (default 2). Each step = one buildResizedReference Sharp call.
  // Log analysis showed avg 3.026 steps were costing 579ms/image. At 2 steps: ~386ms.
  // At 1 step (most cases): ~193ms. Extra steps give diminishing compression return.
  const safeEffective = Math.max(1, Number(effectiveDpi) || 72);
  const safeMinDpi = Math.max(1, Number(minDpi) || 72);
  const cap = Math.max(1, Number(maxSteps) || 2);

  const source = [safeEffective, 150, 120, 96, 72];
  const values = [];
  for (const candidate of source) {
    const dpi = Math.round(Number(candidate) || 0);
    if (dpi <= 0) continue;
    if (dpi > safeEffective + 1) continue;
    if (dpi < safeMinDpi) continue;
    if (!values.includes(dpi)) values.push(dpi);
    if (values.length >= cap) break;
  }

  if (values.length === 0)
    values.push(Math.max(safeMinDpi, Math.round(safeEffective)));
  values.sort((a, b) => b - a);
  return [...new Set(values)];
}

function normalizeQualityLadder(ladder, minQuality) {
  const source =
    Array.isArray(ladder) && ladder.length > 0
      ? ladder
      : [88, 85, 82, 78, 74, 70, 66];
  return [...new Set(source.map((q) => Math.round(Number(q) || 0)))]
    .filter((q) => q >= Math.max(1, Number(minQuality) || 1))
    .map((q) => clamp(q, 20, 95))
    .sort((a, b) => b - a);
}

async function buildResizedReference(
  sharp,
  sourceBuffer,
  targetWidth,
  targetHeight,
  useHalftoneBlur,
  rawInfo,
) {
  let pipeline = rawInfo
    ? sharp(sourceBuffer, {
        raw: { width: rawInfo.w, height: rawInfo.h, channels: rawInfo.c },
        failOnError: false,
        limitInputPixels: false,
      })
    : sharp(sourceBuffer, {
        failOnError: false,
        limitInputPixels: false,
        sequentialRead: true,
      }).rotate();

  if (useHalftoneBlur) pipeline = pipeline.blur(0.4);

  const raw = await pipeline
    .resize({
      width: targetWidth,
      height: targetHeight,
      fit: "inside",
      withoutEnlargement: true,
      kernel: "lanczos3",
    })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    data: raw.data,
    width: raw.info.width,
    height: raw.info.height,
    channels: raw.info.channels,
  };
}

async function downscaleRawForMetric(
  sharp,
  rawData,
  width,
  height,
  channels,
  maxDimension = 512,
) {
  const safeWidth = Math.max(1, Number(width) || 1);
  const safeHeight = Math.max(1, Number(height) || 1);
  const longest = Math.max(safeWidth, safeHeight);
  if (longest <= maxDimension) {
    return {
      data: rawData,
      width: safeWidth,
      height: safeHeight,
      channels: Math.max(1, channels || 3),
    };
  }

  const scale = maxDimension / longest;
  const targetWidth = Math.max(1, Math.round(safeWidth * scale));
  const targetHeight = Math.max(1, Math.round(safeHeight * scale));

  const resized = await sharp(rawData, {
    raw: {
      width: safeWidth,
      height: safeHeight,
      channels: Math.max(1, channels || 3),
    },
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  })
    .resize({
      width: targetWidth,
      height: targetHeight,
      fit: "fill",
      kernel: "lanczos3",
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  return {
    data: resized.data,
    width: resized.info.width,
    height: resized.info.height,
    channels: resized.info.channels,
  };
}

async function encodeAtQuality(
  sharp,
  sourceBuffer,
  targetWidth,
  targetHeight,
  quality,
  useHalftoneBlur,
) {
  let pipeline = sharp(sourceBuffer, {
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  }).rotate();

  if (useHalftoneBlur) pipeline = pipeline.blur(0.4);

  return pipeline
    .resize({
      width: targetWidth,
      height: targetHeight,
      fit: "inside",
      withoutEnlargement: true,
      kernel: "lanczos3",
    })
    .jpeg({
      // mozjpeg disabled: standard libjpeg is 3-5x faster at same quality.
      // We compensate by adding 3 quality points to the quality ladder.
      quality: clamp(quality, 20, 95),
      mozjpeg: false,
      progressive: false,
      chromaSubsampling: "4:2:0",
    })
    .toBuffer();
}

async function encodePreparedRawAtQuality(sharp, referenceRaw, quality) {
  return sharp(referenceRaw.data, {
    raw: {
      width: referenceRaw.width,
      height: referenceRaw.height,
      channels: referenceRaw.channels,
    },
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  })
    .jpeg({
      quality: clamp(quality, 20, 95),
      mozjpeg: false,
      progressive: false,
      chromaSubsampling: "4:2:0",
    })
    .toBuffer();
}

async function encodePngLossless(
  sharp,
  sourceBuffer,
  targetWidth,
  targetHeight,
  useHalftoneBlur,
) {
  let pipeline = sharp(sourceBuffer, {
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  }).rotate();

  if (useHalftoneBlur) pipeline = pipeline.blur(0.4);

  return pipeline
    .resize({
      width: targetWidth,
      height: targetHeight,
      fit: "inside",
      withoutEnlargement: true,
      kernel: "lanczos3",
    })
    .png({
      compressionLevel: 9,
      effort: 10,
      adaptiveFiltering: true,
      palette: true,
    })
    .toBuffer();
}

async function encodePreparedRawPngLossless(sharp, referenceRaw) {
  return sharp(referenceRaw.data, {
    raw: {
      width: referenceRaw.width,
      height: referenceRaw.height,
      channels: referenceRaw.channels,
    },
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  })
    .png({
      compressionLevel: 9,
      effort: 10,
      adaptiveFiltering: true,
      palette: true,
    })
    .toBuffer();
}

async function evaluateCandidateQuality(
  sharp,
  metricReference,
  metricReferenceY,
  metricReferenceLv,
  candidateBuffer,
  profile,
) {
  const evaluateStartedNs = profile ? nowNs() : null;
  const decodeStartedNs = profile ? nowNs() : null;
  const candidate = await sharp(candidateBuffer, {
    failOnError: false,
    limitInputPixels: false,
    sequentialRead: true,
  })
    .resize({
      width: metricReference.width,
      height: metricReference.height,
      fit: "fill",
      kernel: "lanczos3",
    })
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (profile && decodeStartedNs) {
    addProfileTiming(profile, "metricDecode", nowNs() - decodeStartedNs);
    incrementProfileCount(profile, "metricDecode");
  }

  const metricStartedNs = profile ? nowNs() : null;
  const candY = rgbToLuminance(candidate.data, candidate.info.channels);

  const ssim = computeSsim8x8(
    metricReferenceY,
    candY,
    metricReference.width,
    metricReference.height,
  );
  const lvCompressed = computeLaplacianVariance(
    candY,
    metricReference.width,
    metricReference.height,
  );

  const lvRatio =
    metricReferenceLv > 1e-6 ? lvCompressed / metricReferenceLv : 1;
  if (profile && metricStartedNs) {
    addProfileTiming(profile, "metricMath", nowNs() - metricStartedNs);
  }
  if (profile && evaluateStartedNs) {
    addProfileTiming(profile, "metricEvaluate", nowNs() - evaluateStartedNs);
  }
  return {
    ssim,
    lvRatio: clamp(lvRatio, 0, 2),
  };
}

function selectPareto(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  let bestSsim = 0;
  for (const candidate of candidates) {
    if (candidate.ssim > bestSsim) bestSsim = candidate.ssim;
  }
  const margin = 0.01;
  const paretoSet = candidates.filter((c) => c.ssim >= bestSsim - margin);
  paretoSet.sort((a, b) => a.size - b.size || b.ssim - a.ssim);
  return paretoSet[0] || null;
}

async function processImageTask(payload) {
  const sharp = getSharp();
  if (!sharp) {
    return { skipped: true, reason: "sharp-unavailable" };
  }

  const {
    sourceBytes,
    bitsPerComponent,
    effectiveDpi,
    maxRenderWidthIn,
    maxRenderHeightIn,
    qualityLadder,
    ssimThreshold,
    targetDpi,
    minAdaptiveDpi,
    maxImageDimension,
    allowLossy,
    forceClass,
  } = payload || {};

  const sourceBuffer = toBuffer(sourceBytes);
  const profile =
    payload?.profileTask === true
      ? createTaskProfile(payload, sourceBuffer.length)
      : null;
  const taskStartedNs = profile ? nowNs() : null;
  const skipped = (reason) => {
    if (profile && taskStartedNs) {
      return {
        skipped: true,
        reason,
        workerProfile: finalizeProfile(profile, taskStartedNs, {
          skipped: true,
          skippedReason: reason,
        }),
      };
    }
    return { skipped: true, reason };
  };

  if (sourceBuffer.length === 0) {
    return skipped("empty-source");
  }

  // rawPixels=true: prep phase sent raw pixel buffer (FlateDecode source).
  // We already know width/height/channels — skip the metadata() Sharp call (~100ms).
  const isRawPixels = payload?.rawPixels === true;
  const rawWidth = Number(payload?.rawWidth) || 0;
  const rawHeight = Number(payload?.rawHeight) || 0;
  const rawChannels = Number(payload?.rawChannels) || 3;

  let workingBuffer = sourceBuffer;
  let workingWidth, workingHeight;
  const maxInputDimension = Math.max(512, Number(maxImageDimension) || 4000);

  if (isRawPixels && rawWidth > 0 && rawHeight > 0) {
    // Fast path: dimensions known, no metadata() call needed.
    workingWidth = rawWidth;
    workingHeight = rawHeight;
    if (profile) {
      profile.inputWidth = rawWidth;
      profile.inputHeight = rawHeight;
      profile.inputPixels = Math.max(1, rawWidth * rawHeight);
    }
    // Pre-downscale oversized raw images (e.g. 6000×4000 stock photos).
    if (Math.max(workingWidth, workingHeight) > maxInputDimension) {
      const resized = await timedAsync(
        profile,
        "inputDownscale",
        "inputDownscale",
        () =>
          sharp(sourceBuffer, {
            raw: { width: rawWidth, height: rawHeight, channels: rawChannels },
            failOnError: false,
            limitInputPixels: false,
          })
            .resize({
              width: maxInputDimension,
              height: maxInputDimension,
              fit: "inside",
              withoutEnlargement: true,
              kernel: "lanczos3",
            })
            .raw()
            .toBuffer({ resolveWithObject: true }),
      );
      workingBuffer = resized.data;
      workingWidth = resized.info.width;
      workingHeight = resized.info.height;
      if (profile) {
        profile.inputDownscaled = {
          fromWidth: rawWidth,
          fromHeight: rawHeight,
          toWidth: workingWidth,
          toHeight: workingHeight,
        };
      }
    }
  } else {
    // Standard path: file-format buffer (JPEG, JPX) — need metadata().
    const metadata = await timedAsync(profile, "metadata", "metadata", () =>
      sharp(sourceBuffer, {
        failOnError: false,
        limitInputPixels: false,
        sequentialRead: true,
      }).metadata(),
    );
    if (!metadata?.width || !metadata?.height) {
      return skipped("invalid-metadata");
    }
    workingWidth = Number(metadata.width) || 0;
    workingHeight = Number(metadata.height) || 0;
    if (profile) {
      profile.inputWidth = workingWidth;
      profile.inputHeight = workingHeight;
      profile.inputPixels = Math.max(1, workingWidth * workingHeight);
    }
    if (Math.max(workingWidth, workingHeight) > maxInputDimension) {
      const resized = await timedAsync(
        profile,
        "inputDownscale",
        "inputDownscale",
        () =>
          sharp(sourceBuffer, {
            failOnError: false,
            limitInputPixels: false,
            sequentialRead: true,
          })
            .rotate()
            .resize({
              width: maxInputDimension,
              height: maxInputDimension,
              fit: "inside",
              withoutEnlargement: true,
              kernel: "lanczos3",
            })
            .toBuffer({ resolveWithObject: true }),
      );
      workingBuffer = resized.data;
      workingWidth = Number(resized.info?.width) || workingWidth;
      workingHeight = Number(resized.info?.height) || workingHeight;
      if (profile) {
        profile.inputDownscaled = {
          fromWidth: Number(metadata.width) || 0,
          fromHeight: Number(metadata.height) || 0,
          toWidth: workingWidth,
          toHeight: workingHeight,
        };
      }
    }
  }

  // Build rawInfo for helpers if working buffer is still raw pixel data.
  // After inputDownscale, the buffer is a Sharp output (not raw) so rawInfo=null.
  const workingRaw =
    isRawPixels && !profile?.inputDownscaled
      ? { w: workingWidth, h: workingHeight, c: rawChannels }
      : null;

  const classification = forceClass
    ? { className: forceClass, metrics: {} }
    : await timedAsync(profile, "classify", "classify", () =>
        classifyImage(sharp, workingBuffer, bitsPerComponent, workingRaw),
      );
  const className = classification.className;
  if (profile) {
    profile.className = className;
  }

  if (className === "BILEVEL") {
    const outPng = await timedAsync(profile, "pngEncode", "pngEncode", () =>
      encodePngLossless(
        sharp,
        workingBuffer,
        workingWidth,
        workingHeight,
        false,
      ),
    );
    const selectedDpi = Math.max(1, Math.round(effectiveDpi || 300));
    const workerProfile =
      profile && taskStartedNs
        ? finalizeProfile(profile, taskStartedNs, {
            selected: {
              format: "png",
              quality: 100,
              dpi: selectedDpi,
              size: outPng.length,
            },
          })
        : null;
    return {
      skipped: false,
      format: "png",
      className,
      outputBytes: Uint8Array.from(outPng),
      outputSize: outPng.length,
      selectedDpi,
      selectedQuality: 100,
      ssim: 1,
      lvRatio: 1,
      metrics: classification.metrics,
      workerProfile,
    };
  }

  const scannedClass =
    className === "SCANNED_TEXT" || className === "HALFTONE_PHOTO";
  const isSynthetic = className === "SYNTHETIC";
  const isPhoto = className === "PHOTO" || className === "HALFTONE_PHOTO";
  const useHalftoneBlur = className === "HALFTONE_PHOTO";

  // scanned dpiFloor 180→150: log shows most scanned images select 150 anyway.
  // photos get 3 steps (DPI matters more for photo downscaling); others get 2.
  const dpiFloor = scannedClass
    ? 150
    : Math.max(60, Number(minAdaptiveDpi) || 60);
  const effective = Math.max(
    1,
    Number(effectiveDpi) || Number(targetDpi) || 150,
  );
  const maxDpiSteps = isPhoto ? 3 : 2;
  const dpiSteps = buildDpiSteps(effective, dpiFloor, maxDpiSteps);
  if (profile) {
    profile.dpiStepCount = dpiSteps.length;
  }

  const qualityFloor = scannedClass ? 82 : 66;
  const jpegQualities = normalizeQualityLadder(qualityLadder, qualityFloor);

  const safeMaxWidthIn = Math.max(
    0.01,
    Number(maxRenderWidthIn) || workingWidth / 72,
  );
  const safeMaxHeightIn = Math.max(
    0.01,
    Number(maxRenderHeightIn) || workingHeight / 72,
  );

  const allPassing = [];
  let fallbackBest = null;
  const originalUncompressedBytes = Math.max(
    1,
    (workingWidth || 1) * (workingHeight || 1) * 3,
  );

  for (const dpi of dpiSteps) {
    const targetWidth = Math.max(1, Math.round(safeMaxWidthIn * dpi));
    const targetHeight = Math.max(1, Math.round(safeMaxHeightIn * dpi));

    const reference = await timedAsync(
      profile,
      "buildReference",
      "buildReference",
      () =>
        buildResizedReference(
          sharp,
          workingBuffer,
          targetWidth,
          targetHeight,
          useHalftoneBlur,
          workingRaw,
        ),
    );

    if (!reference || reference.width <= 0 || reference.height <= 0) continue;

    // 256px metric window: SSIM is reliable at 256px and 4× faster than 512px.
    const metricReference = await timedAsync(
      profile,
      "metricDownscale",
      "metricDownscale",
      () =>
        downscaleRawForMetric(
          sharp,
          reference.data,
          reference.width,
          reference.height,
          reference.channels,
          256,
        ),
    );
    const metricReferenceY = rgbToLuminance(
      metricReference.data,
      metricReference.channels,
    );
    const metricReferenceLv = computeLaplacianVariance(
      metricReferenceY,
      metricReference.width,
      metricReference.height,
    );

    const passingAtDpi = [];
    let highQualityProbe = null;

    if (!isSynthetic && allowLossy !== false && jpegQualities.length > 0) {
      // Binary search the quality ladder instead of scanning every step.
      // Ladder is sorted high→low (e.g. [88,85,82,78,74,70,66]).
      // We find the lowest quality that still passes SSIM in O(log N) encodes.
      // Worst case: 3 encodes for 7-step ladder vs up to 7 previously.
      const ssimFloor = clamp(Number(ssimThreshold) || 0.85, 0.75, 0.999);
      const lvFloor = scannedClass ? 0.7 : 0;

      const evalAt = async (quality) => {
        if (profile) profile.qualityCandidateCount += 1;
        const encoded = await timedAsync(
          profile,
          "jpegEncode",
          "jpegEncode",
          () => encodePreparedRawAtQuality(sharp, reference, quality),
        );
        const qi = await evaluateCandidateQuality(
          sharp,
          metricReference,
          metricReferenceY,
          metricReferenceLv,
          encoded,
          profile,
        );
        return {
          format: "jpeg",
          className,
          dpi,
          quality,
          size: encoded.length,
          outputBytes: Uint8Array.from(encoded),
          ssim: qi.ssim,
          lvRatio: qi.lvRatio,
        };
      };

      const passes = (c) => c.ssim >= ssimFloor && c.lvRatio >= lvFloor;

      let lo = 0,
        hi = jpegQualities.length - 1;
      let bestPassing = null; // lowest quality that passes (most compressed)

      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const c = await evalAt(jpegQualities[mid]); // ladder sorted high→low, mid=lower quality
        if (!fallbackBest || c.ssim > fallbackBest.ssim) fallbackBest = c;
        if (!highQualityProbe || c.quality > highQualityProbe.quality)
          highQualityProbe = c;
        if (passes(c)) {
          bestPassing = c; // this quality passes — try going lower (higher index)
          lo = mid + 1;
        } else {
          hi = mid - 1; // failed — try higher quality (lower index)
        }
      }

      if (bestPassing) {
        passingAtDpi.push(bestPassing);
        allPassing.push(bestPassing);
      }
    }

    if (allowLossy === false) {
      // Lossless-only (smask): PNG, no SSIM needed.
      const png = await timedAsync(profile, "pngEncode", "pngEncode", () =>
        encodePreparedRawPngLossless(sharp, reference),
      );
      const c = {
        format: "png",
        className,
        dpi,
        quality: 100,
        size: png.length,
        outputBytes: Uint8Array.from(png),
        ssim: 1,
        lvRatio: 1,
      };
      if (!fallbackBest || c.ssim > fallbackBest.ssim) fallbackBest = c;
      passingAtDpi.push(c);
      allPassing.push(c);
    } else if (isSynthetic) {
      // SYNTHETIC (charts/diagrams): encode JPEG q=82 and PNG, pick smaller.
      // No SSIM evaluation — charts compress well with JPEG and size is the goal.
      if (profile) profile.qualityCandidateCount += 1;
      const [jpegBuf, pngBuf] = await Promise.all([
        timedAsync(profile, "jpegEncode", "jpegEncode", () =>
          encodePreparedRawAtQuality(sharp, reference, 82),
        ),
        timedAsync(profile, "pngEncode", "pngEncode", () =>
          encodePreparedRawPngLossless(sharp, reference),
        ),
      ]);
      const useJpeg = jpegBuf.length <= pngBuf.length;
      const chosen = useJpeg ? jpegBuf : pngBuf;
      const c = {
        format: useJpeg ? "jpeg" : "png",
        className,
        dpi,
        quality: useJpeg ? 82 : 100,
        size: chosen.length,
        outputBytes: Uint8Array.from(chosen),
        ssim: 1,
        lvRatio: 1,
      };
      if (!fallbackBest || c.size < (fallbackBest.size || Infinity))
        fallbackBest = c;
      passingAtDpi.push(c);
      allPassing.push(c);
    }

    if (isPhoto && highQualityProbe) {
      const threshold = clamp(Number(ssimThreshold) || 0.92, 0.5, 0.999);
      if (
        highQualityProbe.ssim < threshold &&
        highQualityProbe.lvRatio >= 0.75
      ) {
        break;
      }
    }

    if (!isPhoto && scannedClass && passingAtDpi.length === 0) {
      break;
    }
  }

  const selected = selectPareto(allPassing) || fallbackBest;
  if (!selected) {
    return skipped("no-candidate");
  }

  const workerProfile =
    profile && taskStartedNs
      ? finalizeProfile(profile, taskStartedNs, {
          selected: {
            format: selected.format,
            quality: selected.quality,
            dpi: selected.dpi,
            size: selected.size,
          },
        })
      : null;

  return {
    skipped: false,
    format: selected.format,
    className,
    outputBytes: selected.outputBytes,
    outputSize: selected.size,
    selectedDpi: selected.dpi,
    selectedQuality: selected.quality,
    ssim: selected.ssim,
    lvRatio: selected.lvRatio,
    metrics: classification.metrics,
    workerProfile,
  };
}

async function processImageWithTimeout(sharpTask, timeoutMs = 8000) {
  return Promise.race([
    sharpTask(),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Worker task timeout")), timeoutMs),
    ),
  ]);
}

function createPassthroughImageResult(payload = {}, reason = "passthrough") {
  const sourceBuffer = toBuffer(payload?.sourceBytes);
  return {
    skipped: false,
    passthrough: true,
    reason,
    format: String(payload?.format || "jpeg"),
    className: "UNKNOWN",
    outputBytes: Uint8Array.from(sourceBuffer),
    outputSize: sourceBuffer.length,
    selectedDpi: Number(payload?.effectiveDpi) || 0,
    selectedQuality: 100,
    ssim: 1,
    lvRatio: 1,
    metrics: {},
  };
}

if (!parentPort) {
  throw new Error("image-worker requires worker_threads parentPort");
}

parentPort.on("message", async (message) => {
  const taskId = message?.taskId;
  const taskType = String(message?.taskType || "image-encode");
  const payload = message?.payload || {};
  const taskStart = Date.now();

  try {
    let result;
    if (taskType !== "image-encode") {
      result = { skipped: true, reason: `unsupported-task:${taskType}` };
    } else {
      const timeoutMs = Math.max(
        1000,
        Number(payload?.maxWorkerTaskMs) || 8000,
      );
      try {
        result = await processImageWithTimeout(
          () => processImageTask(payload),
          timeoutMs,
        );
      } catch (error) {
        const messageText = String(error?.message || error || "");
        if (messageText.includes("Worker task timeout")) {
          console.warn(
            `[worker] timeout: ${timeoutMs}ms | ${payload?.width || 0}x${
              payload?.height || 0
            } | format: ${payload?.format || "unknown"}`,
          );
          result = createPassthroughImageResult(payload, "worker-task-timeout");
        } else {
          throw error;
        }
      }
    }

    const taskMs = Date.now() - taskStart;
    result = result || { skipped: true, reason: "empty-result" };
    result.taskMs = taskMs;
    result.slowTask = taskMs > 2000;

    if (result.slowTask) {
      const taskWidth = Number(payload?.width) || 0;
      const taskHeight = Number(payload?.height) || 0;
      const taskFormat = String(result?.format || payload?.format || "unknown");
      const inputSize = Number(payload?.encodedSize) || 0;
      console.warn(
        `[worker] slow task: ${taskMs}ms | ${taskWidth}x${taskHeight} | format: ${taskFormat} | inputSize: ${inputSize}`,
      );
    }

    if (result?.outputBytes instanceof Uint8Array) {
      const bytes = result.outputBytes;
      result.outputBuffer = bytes.buffer;
      result.outputByteOffset = bytes.byteOffset;
      result.outputByteLength = bytes.byteLength;
      delete result.outputBytes;
      parentPort.postMessage({ taskId, success: true, result }, [
        result.outputBuffer,
      ]);
      return;
    }

    parentPort.postMessage({ taskId, success: true, result });
  } catch (error) {
    parentPort.postMessage({
      taskId,
      success: false,
      error: error?.message || String(error),
    });
  }
});
