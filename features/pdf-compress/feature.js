// features/pdf-compress/feature.js - Part 1: Setup & Configuration

import eventBus from "../../core/event-bus.js";
import * as utils from "../../core/utils.js";

// Constants
const MAX_TOTAL_SIZE = 1 * 1024 * 1024 * 1024; // 1GB limit

const MIN_TARGET_REDUCTION = 40;

// Compression settings - adaptive quality/size tradeoff
const COMPRESSION_SETTINGS = {
  maximum: {
    description: "Maximum (Node-native compression)",
    targetReduction: MIN_TARGET_REDUCTION,
    targetDpi: 150,
    maxQualityLoss: 0.1,
    imageConcurrency: undefined,
    zlibLevel: 9,
    objectsPerTick: 160,
    jpegQualitySteps: [88, 85, 82, 78, 74, 70, 66],
    minAdaptiveDpi: 72,
    dpiSearchTolerance: 6,
    useZopfli: true,
    zopfliIterations: 5,
    maxImageDimension: 4000,
    maxDispatchTasks: 500,
    maxWorkerTaskMs: 8000,
    skipSmallImageBytes: 1500,
    skipWellCompressedJpegRatio: 0,
  },
};

// State
let state = {
  pdfFiles: [],
  currentLang: "ja",
  processing: false,
  compressionMode: "merge",
  compressionLevel: "maximum",
  progressStartedAt: 0,
  progressElements: null,
  progressRenderMeta: {
    ts: 0,
    percent: -1,
    detail: "",
    originalSize: -1,
    compressedSize: -1,
    reduction: -1,
  },
};

// Language translations
const LANG = {
  ja: {
    back: "戻る",
    uploadTitle: "PDF 圧縮",
    uploadPrompt: "PDFファイルをドラッグ&ドロップ",
    uploadSubtext: "または",
    selectBtn: "ファイルを選択",
    uploadHint: "複数のPDFファイルを選択可能 (合計1GB以下)",
    optionsTitle: "圧縮オプション",
    fileListTitle: "ファイルリスト",
    addMore: "さらに追加",
    optionsPanelTitle: "設定",
    sizeInfoTitle: "ファイル情報",
    filesCountLabel: "ファイル数:",
    totalSizeLabel: "合計サイズ:",
    limitLabel: "制限:",
    limitValue: "1 GB",
    warningText: "合計サイズが1GBを超えています",
    compressionOptionsTitle: "圧縮方法",
    mergeOptionTitle: "結合して圧縮",
    mergeOptionDesc: "全てのPDFを1つに結合してから圧縮",
    separateOptionTitle: "個別に圧縮",
    separateOptionDesc: "各PDFを個別に圧縮して保存",
    compressionLevelTitle: "圧縮レベル",
    standardLevel: "標準 (推奨)",
    maximumLevel: "最大圧縮",
    compressBtn: "圧縮を開始",
    progressTitle: "圧縮中...",
    progressDetail: "準備中...",
    elapsedLabel: "経過",
    etaLabel: "残り",
    originalSize: "元のサイズ:",
    compressedSize: "圧縮後:",
    reduction: "削減率:",
    successTitle: "圧縮完了!",
    successMessage: "PDFファイルが圧縮されました",
    compressMore: "もっと圧縮",
    goHome: "ホームに戻る",
    errorTooLarge: "ファイルサイズが1GBを超えています",
    errorInvalidPdf: "無効なPDFファイルです",
    errorLoading: "PDFの読み込みに失敗しました",
    errorCompressing: "圧縮に失敗しました",
    errorNoFilesCompressed: "圧縮に成功したPDFがありません",
    saveCanceled: "保存がキャンセルされました",
    loadingFiles: "ファイルを読み込み中...",
    mergingFiles: "ファイルを結合中...",
    compressingFiles: "圧縮中...",
    savingFiles: "保存中...",
    errorSinglePdfSeparate: "1つのPDFでは個別圧縮は選択できません",
  },
  en: {
    back: "Back",
    uploadTitle: "PDF Compress",
    uploadPrompt: "Drag & drop PDF files",
    uploadSubtext: "or",
    selectBtn: "Select Files",
    uploadHint: "Multiple PDF files can be selected (max 1GB total)",
    optionsTitle: "Compression Options",
    fileListTitle: "File List",
    addMore: "Add More",
    optionsPanelTitle: "Settings",
    sizeInfoTitle: "File Information",
    filesCountLabel: "Files:",
    totalSizeLabel: "Total Size:",
    limitLabel: "Limit:",
    limitValue: "1 GB",
    warningText: "Total size exceeds 1GB",
    compressionOptionsTitle: "Compression Method",
    mergeOptionTitle: "Merge & Compress",
    mergeOptionDesc: "Merge all PDFs into one, then compress",
    separateOptionTitle: "Compress Separately",
    separateOptionDesc: "Compress each PDF individually",
    compressionLevelTitle: "Compression Level",
    standardLevel: "Standard (Recommended)",
    maximumLevel: "Maximum Compression",
    compressBtn: "Start Compression",
    progressTitle: "Compressing...",
    progressDetail: "Preparing...",
    elapsedLabel: "Elapsed",
    etaLabel: "ETA",
    originalSize: "Original Size:",
    compressedSize: "Compressed:",
    reduction: "Reduction:",
    successTitle: "Compression Complete!",
    successMessage: "PDF file(s) have been compressed",
    compressMore: "Compress More",
    goHome: "Go Home",
    errorTooLarge: "File size exceeds 1GB",
    errorInvalidPdf: "Invalid PDF file",
    errorLoading: "Failed to load PDF",
    errorCompressing: "Failed to compress",
    errorNoFilesCompressed: "No files were compressed successfully",
    saveCanceled: "Save cancelled",
    loadingFiles: "Loading files...",
    mergingFiles: "Merging files...",
    compressingFiles: "Compressing...",
    savingFiles: "Saving...",
    errorSinglePdfSeparate: "Cannot compress separately with only one PDF",
  },
};
// features/pdf-compress/feature.js - Part 2: Initialization & UI Functions

/**
 * Initialize feature
 */
export async function init(container, params = {}) {
  console.log("🚀 PDF Compress feature initializing...");

  try {
    state.currentLang = params.lang || "ja";
    state.pdfFiles = [];
    state.processing = false;
    state.compressionMode = "merge";
    state.compressionLevel = "maximum";

    applyLanguage();
    setupEventListeners();

    eventBus.on(
      "language-changed",
      (lang) => {
        state.currentLang = lang;
        applyLanguage();
      },
      "pdf-compress",
    );

    console.log("✅ PDF Compress feature initialized");
    return state;
  } catch (error) {
    console.error("❌ Failed to initialize PDF Compress:", error);
    throw error;
  }
}

/**
 * Cleanup feature
 */
export async function cleanup() {
  console.log("🧹 Cleaning up PDF Compress feature...");

  try {
    state.pdfFiles = [];
    state.processing = false;
    eventBus.clear("language-changed");
    console.log("✅ PDF Compress cleanup complete");
  } catch (error) {
    console.error("❌ Cleanup error:", error);
  }
}

/**
 * Apply language to UI
 */
function applyLanguage() {
  const L = LANG[state.currentLang];

  const elements = {
    backText: L.back,
    uploadTitle: L.uploadTitle,
    uploadPrompt: L.uploadPrompt,
    uploadSubtext: L.uploadSubtext,
    selectBtnText: L.selectBtn,
    uploadHint: L.uploadHint,
    backOptionsText: L.back,
    optionsTitle: L.optionsTitle,
    fileListTitle: L.fileListTitle,
    addMoreText: L.addMore,
    optionsPanelTitle: L.optionsPanelTitle,
    sizeInfoTitle: L.sizeInfoTitle,
    filesCountLabel: L.filesCountLabel,
    totalSizeLabel: L.totalSizeLabel,
    limitLabel: L.limitLabel,
    limitValue: L.limitValue,
    warningText: L.warningText,
    compressionOptionsTitle: L.compressionOptionsTitle,
    mergeOptionTitle: L.mergeOptionTitle,
    mergeOptionDesc: L.mergeOptionDesc,
    separateOptionTitle: L.separateOptionTitle,
    separateOptionDesc: L.separateOptionDesc,
    compressionLevelTitlePanel: L.compressionLevelTitle,
    standardLevelTextPanel: L.standardLevel,
    maximumLevelTextPanel: L.maximumLevel,
    compressBtnTextPanel: L.compressBtn,
    progressTitle: L.progressTitle,
    progressDetail: L.progressDetail,
    originalSizeLabel: L.originalSize,
    compressedSizeLabel: L.compressedSize,
    reductionLabel: L.reduction,
    successTitle: L.successTitle,
    successMessage: L.successMessage,
    compressMoreText: L.compressMore,
    goHomeText: L.goHome,
    successOriginalLabel: L.originalSize,
    successCompressedLabel: L.compressedSize,
    successReductionLabel: L.reduction,
  };

  Object.entries(elements).forEach(([id, text]) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  });

  const progressTiming = document.getElementById("progressTiming");
  if (progressTiming) {
    progressTiming.textContent = buildProgressTimingText(0, null);
  }
}

/**
 * Show upload stage
 */
function showUploadStage() {
  const uploadStage = document.getElementById("uploadStage");
  const optionsStage = document.getElementById("optionsStage");

  if (uploadStage) uploadStage.classList.add("active");
  if (optionsStage) optionsStage.classList.remove("active");
}

/**
 * Show options stage
 */
function showOptionsStage() {
  const uploadStage = document.getElementById("uploadStage");
  const optionsStage = document.getElementById("optionsStage");

  if (uploadStage) uploadStage.classList.remove("active");
  if (optionsStage) optionsStage.classList.add("active");
}

/**
 * Render PDF list
 */
function renderPdfList() {
  const container = document.getElementById("pdfListContainer");
  if (!container) return;

  container.innerHTML = "";

  state.pdfFiles.forEach((pdf) => {
    const item = document.createElement("div");
    item.className = "pdf-item";
    item.innerHTML = `
      <div class="pdf-icon">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z" />
          <polyline points="13 2 13 9 20 9" />
        </svg>
      </div>
      <div class="pdf-details">
        <h4 class="pdf-name" title="${pdf.name}">${pdf.name}</h4>
        <p class="pdf-size">${utils.formatFileSize(pdf.size)}</p>
      </div>
      <button class="delete-pdf-btn" data-id="${pdf.id}">×</button>
    `;

    const deleteBtn = item.querySelector(".delete-pdf-btn");
    deleteBtn.addEventListener("click", () => deletePdf(pdf.id));

    container.appendChild(item);
  });
}

/**
 * Delete PDF from list
 */
function deletePdf(id) {
  const index = state.pdfFiles.findIndex((p) => p.id === id);
  if (index === -1) return;

  state.pdfFiles.splice(index, 1);
  console.log(`🗑️ Deleted PDF: ${id}`);

  if (state.pdfFiles.length === 0) {
    showUploadStage();
  } else {
    renderPdfList();
    updateSizeInfo();
    validateCompressionMode();
  }
}

/**
 * Update size information and validation
 */
function updateSizeInfo() {
  const filesCount = document.getElementById("filesCount");
  const totalSize = document.getElementById("totalSize");
  const sizeBar = document.getElementById("sizeBar");
  const sizeWarning = document.getElementById("sizeWarning");
  const compressBtn = document.getElementById("startCompressBtn");

  const totalBytes = state.pdfFiles.reduce((sum, p) => sum + p.size, 0);
  const percentage = (totalBytes / MAX_TOTAL_SIZE) * 100;
  const isOverLimit = totalBytes > MAX_TOTAL_SIZE;

  if (filesCount) filesCount.textContent = state.pdfFiles.length;
  if (totalSize) totalSize.textContent = utils.formatFileSize(totalBytes);

  if (sizeBar) {
    sizeBar.style.width = `${Math.min(percentage, 100)}%`;
    sizeBar.classList.remove("warning", "danger");
    if (percentage > 90) sizeBar.classList.add("danger");
    else if (percentage > 70) sizeBar.classList.add("warning");
  }

  if (sizeWarning) {
    sizeWarning.style.display = isOverLimit ? "flex" : "none";
  }

  if (compressBtn) {
    compressBtn.disabled = isOverLimit || state.pdfFiles.length === 0;
  }

  console.log(
    `📊 Total size: ${utils.formatFileSize(totalBytes)} (${percentage.toFixed(
      1,
    )}%)`,
  );
}

/**
 * Validate compression mode (single PDF cannot use "separate")
 */
function validateCompressionMode() {
  const L = LANG[state.currentLang];
  const separateRadio = document.querySelector(
    'input[name="compressMode"][value="separate"]',
  );

  if (state.pdfFiles.length === 1 && state.compressionMode === "separate") {
    state.compressionMode = "merge";
    const mergeRadio = document.querySelector(
      'input[name="compressMode"][value="merge"]',
    );
    if (mergeRadio) mergeRadio.checked = true;
    utils.showToast(L.errorSinglePdfSeparate, "warning");
  }

  if (separateRadio) {
    separateRadio.disabled = state.pdfFiles.length === 1;
    const separateCard = document.getElementById("separateOptionCard");
    if (separateCard) {
      separateCard.style.opacity = state.pdfFiles.length === 1 ? "0.5" : "1";
      separateCard.style.cursor =
        state.pdfFiles.length === 1 ? "not-allowed" : "pointer";
    }
  }
}
// features/pdf-compress/feature.js - Part 3: Event Listeners & File Handling

/**
 * Setup all event listeners
 */
function setupEventListeners() {
  const backToHome = document.getElementById("backToHome");
  if (backToHome) {
    backToHome.addEventListener("click", () => {
      if (window.featureManager) {
        window.featureManager.deactivateAll();
      }
    });
  }

  const backToUpload = document.getElementById("backToUpload");
  if (backToUpload) {
    backToUpload.addEventListener("click", () => {
      showUploadStage();
      state.pdfFiles = [];
    });
  }

  const fileInput = document.getElementById("pdfFileInput");
  const selectFileBtn = document.getElementById("selectFileBtn");
  const uploadArea = document.getElementById("uploadArea");

  if (selectFileBtn && fileInput) {
    selectFileBtn.addEventListener("click", () => fileInput.click());
  }

  if (fileInput) {
    fileInput.addEventListener("change", (e) => handleFiles(e.target.files));
  }

  if (uploadArea) {
    ["dragenter", "dragover"].forEach((evt) => {
      uploadArea.addEventListener(evt, (e) => {
        e.preventDefault();
        uploadArea.classList.add("drag-over");
      });
    });

    ["dragleave", "drop"].forEach((evt) => {
      uploadArea.addEventListener(evt, (e) => {
        e.preventDefault();
        uploadArea.classList.remove("drag-over");
      });
    });

    uploadArea.addEventListener("drop", (e) => {
      const files = e.dataTransfer?.files;
      if (files) handleFiles(files);
    });

    uploadArea.addEventListener("click", (e) => {
      if (e.target === uploadArea || e.target.closest(".upload-icon")) {
        fileInput.click();
      }
    });
  }

  const addMoreBtn = document.getElementById("addMoreFilesBtn");
  if (addMoreBtn) {
    addMoreBtn.addEventListener("click", () => fileInput.click());
  }

  const modeRadios = document.querySelectorAll('input[name="compressMode"]');
  modeRadios.forEach((radio) => {
    radio.addEventListener("change", (e) => {
      state.compressionMode = e.target.value;
      console.log(`📝 Compression mode: ${state.compressionMode}`);
      validateCompressionMode();
    });
  });

  const levelRadios = document.querySelectorAll(
    'input[name="compressionLevel"]',
  );
  levelRadios.forEach((radio) => {
    radio.addEventListener("change", (e) => {
      const selectedLevel = e.target.value;
      state.compressionLevel = COMPRESSION_SETTINGS[selectedLevel]
        ? selectedLevel
        : "maximum";
      const settings = COMPRESSION_SETTINGS[state.compressionLevel];
      console.log(
        `📝 Compression level: ${state.compressionLevel} (${settings.description})`,
      );
    });
  });

  const compressBtn = document.getElementById("startCompressBtn");
  if (compressBtn) {
    compressBtn.addEventListener("click", startCompression);
  }

  const compressMoreBtn = document.getElementById("compressMoreBtn");
  if (compressMoreBtn) {
    compressMoreBtn.addEventListener("click", () => {
      hideSuccessModal();
      showUploadStage();
      state.pdfFiles = [];
    });
  }

  const goHomeBtn = document.getElementById("goHomeBtn");
  if (goHomeBtn) {
    goHomeBtn.addEventListener("click", () => {
      if (window.featureManager) {
        window.featureManager.deactivateAll();
      }
    });
  }
}

/**
 * Handle file selection
 */
async function handleFiles(files) {
  if (!files || files.length === 0) return;

  console.log(`📁 Processing ${files.length} file(s)`);

  const L = LANG[state.currentLang];
  const fileArray = Array.from(files);

  const validFiles = [];
  for (const file of fileArray) {
    const resolvedPath =
      (typeof file.path === "string" && file.path) ||
      (typeof window.electronAPI?.getPathForFile === "function"
        ? window.electronAPI.getPathForFile(file)
        : "");

    if (!resolvedPath || typeof resolvedPath !== "string") {
      utils.showToast(`${file.name}: local file path not available`, "error");
      continue;
    }
    const validation = utils.validatePdfFile(file);
    if (!validation.valid) {
      utils.showToast(`${file.name}: ${validation.error}`, "error");
      continue;
    }
    validFiles.push(file);
  }

  if (validFiles.length === 0) return;

  const loader = utils.createLoadingOverlay(L.loadingFiles);
  loader.show();

  try {
    for (let i = 0; i < validFiles.length; i++) {
      const file = validFiles[i];
      loader.updateMessage(
        `${L.loadingFiles} ${i + 1}/${validFiles.length}: ${file.name}`,
      );

      try {
        state.pdfFiles.push({
          id: utils.generateId(),
          file,
          name: file.name,
          size: file.size,
          path:
            (typeof file.path === "string" && file.path) ||
            (typeof window.electronAPI?.getPathForFile === "function"
              ? window.electronAPI.getPathForFile(file)
              : ""),
        });

        console.log(
          `✅ Added: ${file.name} (${utils.formatFileSize(file.size)})`,
        );
      } catch (error) {
        console.error(`❌ Failed to add ${file.name}:`, error);
        utils.showToast(`${file.name}: ${L.errorLoading}`, "error");
      }
    }

    loader.hide();

    if (state.pdfFiles.length > 0) {
      showOptionsStage();
      renderPdfList();
      updateSizeInfo();
      validateCompressionMode();
    }
  } catch (error) {
    loader.hide();
    console.error("❌ Error handling files:", error);
    utils.showToast(L.errorLoading, "error");
  }
} // features/pdf-compress/feature.js - Part 4: Compression Logic

function ensurePdfExtension(fileName) {
  if (!fileName) return `compressed_${Date.now()}.pdf`;
  return fileName.toLowerCase().endsWith(".pdf") ? fileName : `${fileName}.pdf`;
}

function getMergedOutputName() {
  if (state.pdfFiles.length === 1) {
    return ensurePdfExtension(`compressed_${state.pdfFiles[0].name}`);
  }
  return `compressed_merged_${Date.now()}.pdf`;
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function cloneUint8Array(data) {
  const bytes = toUint8Array(data);
  return new Uint8Array(bytes);
}

function isIpcCloneError(error) {
  const message = String(error?.message || error || "");
  return message.includes("could not be cloned");
}

function uint8ArrayToBase64(bytes) {
  return new Promise((resolve, reject) => {
    try {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result !== "string") {
          reject(new Error("Failed to encode file bytes"));
          return;
        }
        const commaIndex = reader.result.indexOf(",");
        resolve(
          commaIndex >= 0 ? reader.result.slice(commaIndex + 1) : reader.result,
        );
      };
      reader.onerror = () =>
        reject(reader.error || new Error("Failed to encode file bytes"));
      reader.readAsDataURL(new Blob([bytes], { type: "application/pdf" }));
    } catch (error) {
      reject(error);
    }
  });
}

function formatDuration(ms, ceil = false) {
  if (!Number.isFinite(ms) || ms < 0) return "--";
  const totalSeconds = ceil ? Math.ceil(ms / 1000) : Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(
      seconds,
    ).padStart(2, "0")}`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function buildProgressTimingText(elapsedMs, etaMs) {
  const L = LANG[state.currentLang];
  const elapsedText = formatDuration(elapsedMs, false);
  const etaText = etaMs === null ? "--" : formatDuration(etaMs, true);
  return `${L.elapsedLabel}: ${elapsedText} | ${L.etaLabel}: ${etaText}`;
}

function createThrottledProgressReporter(callback, minIntervalMs = 120) {
  const report = typeof callback === "function" ? callback : () => {};
  let lastTime = 0;
  let lastValue = -1;

  return (value, force = false) => {
    const clampedValue = Math.max(0, Math.min(1, Number(value) || 0));
    const now = Date.now();
    const shouldReport =
      force ||
      clampedValue >= 1 ||
      lastValue < 0 ||
      clampedValue - lastValue >= 0.02 ||
      now - lastTime >= minIntervalMs;

    if (!shouldReport) return;
    lastTime = now;
    lastValue = clampedValue;
    report(clampedValue);
  };
}

function getCompressionSettings() {
  return (
    COMPRESSION_SETTINGS[state.compressionLevel] || COMPRESSION_SETTINGS.maximum
  );
}

function createCompressionRequestId() {
  return `compress_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function createBackendCompressionOptions(settings = {}) {
  return {
    targetDpi: settings.targetDpi || 150,
    maxQualityLoss: settings.maxQualityLoss ?? 0.1,
    imageConcurrency:
      Number.isFinite(settings.imageConcurrency) &&
      settings.imageConcurrency > 0
        ? Math.floor(settings.imageConcurrency)
        : undefined,
    zlibLevel: settings.zlibLevel ?? 9,
    objectsPerTick: settings.objectsPerTick || 160,
    minAdaptiveDpi: settings.minAdaptiveDpi ?? 72,
    dpiSearchTolerance: settings.dpiSearchTolerance ?? 6,
    useZopfli: settings.useZopfli !== false,
    zopfliIterations: settings.zopfliIterations ?? 5,
    maxImageDimension: settings.maxImageDimension ?? 4000,
    maxDispatchTasks: settings.maxDispatchTasks ?? 500,
    maxWorkerTaskMs: settings.maxWorkerTaskMs ?? 8000,
    skipSmallImageBytes: settings.skipSmallImageBytes ?? 10000,
    skipWellCompressedJpegRatio: settings.skipWellCompressedJpegRatio ?? 0.15,
    jpegQualitySteps: Array.isArray(settings.jpegQualitySteps)
      ? settings.jpegQualitySteps
      : [88, 85, 82, 78, 74, 70, 66],
  };
}

async function compressPdfViaBackend(sourceSpec, settings, progressCallback) {
  if (!window.electronAPI?.compressPdfBuffer) {
    throw new Error("Compression API is unavailable");
  }

  const requestId = createCompressionRequestId();
  const options = createBackendCompressionOptions(settings);
  const reportProgress = createThrottledProgressReporter((value) => {
    if (typeof progressCallback === "function") {
      progressCallback({
        overallProgress: value,
        phaseProgress: value,
        detail: "",
      });
    }
  }, 90);

  let unsubscribe = null;
  if (typeof window.electronAPI.onPdfCompressProgress === "function") {
    unsubscribe = window.electronAPI.onPdfCompressProgress((payload) => {
      if (!payload || payload.requestId !== requestId) return;
      const overallProgress = Math.max(
        0,
        Math.min(1, Number(payload.overallProgress) || 0),
      );
      reportProgress(overallProgress);

      if (typeof progressCallback === "function") {
        progressCallback({
          phase: payload.phase || "",
          detail: payload.detail || "",
          phaseProgress: Math.max(
            0,
            Math.min(1, Number(payload.phaseProgress) || 0),
          ),
          overallProgress,
        });
      }
    });
  }

  try {
    const response = await window.electronAPI.compressPdfBuffer({
      requestId,
      ...sourceSpec,
      options,
    });

    if (!response?.success) {
      throw new Error(response?.message || "Compression failed");
    }

    const size = Math.max(0, Number(response.size) || 0);
    const sourceSize = Math.max(
      0,
      Number(response?.stats?.sourceSize) ||
        Number(sourceSpec?.sourceSizeHint) ||
        0,
    );
    const targetReduction = Math.max(
      0,
      Number(settings?.targetReduction ?? MIN_TARGET_REDUCTION) ||
        MIN_TARGET_REDUCTION,
    );
    const reduction =
      sourceSize > 0
        ? Math.max(0, ((sourceSize - size) / sourceSize) * 100)
        : 0;

    reportProgress(1, true);

    return {
      tempFilePath: response.tempFilePath || "",
      size,
      sourceSize,
      reduction,
      targetReduction,
      targetMet: reduction >= targetReduction,
      stats: response.stats || null,
    };
  } finally {
    if (typeof unsubscribe === "function") {
      unsubscribe();
    }
  }
}

async function createCompressionContext(sourceBytes) {
  const PDFLib = await ensurePDFLib();
  const pdfjsLib = window.pdfjsLib;

  if (!pdfjsLib) {
    throw new Error("PDF.js not loaded");
  }

  const stableSourceBytes = toUint8Array(sourceBytes);
  let srcPdfPromise = null;
  const getSourcePdf = () => {
    if (!srcPdfPromise) {
      srcPdfPromise = PDFLib.PDFDocument.load(stableSourceBytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
    }
    return srcPdfPromise;
  };

  const loadingTask = pdfjsLib.getDocument({
    data: cloneUint8Array(stableSourceBytes),
  });
  const pdfDoc = await loadingTask.promise;
  const pageCount = Math.max(0, Number(pdfDoc?.numPages) || 0);

  return {
    PDFLib,
    pageCount,
    pdfDoc,
    loadingTask,
    getSourcePdf,
  };
}

async function releaseCompressionContext(context) {
  if (!context) return;

  try {
    if (context.pdfDoc?.cleanup) {
      context.pdfDoc.cleanup();
    }
  } catch (cleanupError) {
    console.warn("  ⚠️ PDF.js cleanup warning:", cleanupError);
  }

  try {
    if (context.pdfDoc?.destroy) {
      await context.pdfDoc.destroy();
    }
  } catch (destroyError) {
    console.warn("  ⚠️ PDF.js destroy warning:", destroyError);
  }
}

async function isValidCompressedPdfBytes(bytes, PDFLib) {
  try {
    await PDFLib.PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
    });
    return true;
  } catch (validationError) {
    console.warn("  ⚠️ Skipping invalid compressed attempt:", validationError);
    return false;
  }
}

const HEAVY_FILE_THRESHOLD_BYTES = 180 * 1024 * 1024;
const VERY_HEAVY_FILE_THRESHOLD_BYTES = 350 * 1024 * 1024;
const HEAVY_PAGE_THRESHOLD = 180;
const VERY_HEAVY_PAGE_THRESHOLD = 280;

function createAdaptiveCompressionPlan(
  originalSizeBytes,
  pageCount,
  profileCount = 1,
) {
  const defaultProfileLimit =
    pageCount >= 80 ? 2 : Math.min(Math.max(1, profileCount), 3);

  const plan = {
    mode: "normal",
    profileLimit: Math.max(1, Math.min(profileCount, defaultProfileLimit)),
    maxScale: 1.7,
    minScale: 0.8,
    maxPixelsPerPage: 2_300_000,
    smoothingQuality: "medium",
    yieldEveryPages: 7,
    objectsPerTick: 80,
    validateEveryAttempt: false,
    preferAggressiveProfiles: true,
    fastReturnOnFirstCandidate: true,
  };

  if (
    originalSizeBytes >= VERY_HEAVY_FILE_THRESHOLD_BYTES ||
    pageCount >= VERY_HEAVY_PAGE_THRESHOLD
  ) {
    plan.mode = "very-heavy";
    plan.profileLimit = 1;
    plan.maxScale = 1.0;
    plan.minScale = 0.8;
    plan.maxPixelsPerPage = 1_000_000;
    plan.smoothingQuality = "low";
    plan.yieldEveryPages = 16;
    plan.objectsPerTick = 220;
    plan.validateEveryAttempt = false;
    plan.fastReturnOnFirstCandidate = true;
    return plan;
  }

  if (
    originalSizeBytes >= HEAVY_FILE_THRESHOLD_BYTES ||
    pageCount >= HEAVY_PAGE_THRESHOLD
  ) {
    plan.mode = "heavy";
    plan.profileLimit = Math.max(1, Math.min(profileCount, 2));
    plan.maxScale = 1.2;
    plan.minScale = 0.85;
    plan.maxPixelsPerPage = 1_500_000;
    plan.smoothingQuality = "medium";
    plan.yieldEveryPages = 11;
    plan.objectsPerTick = 140;
    plan.validateEveryAttempt = false;
    plan.fastReturnOnFirstCandidate = true;
  }

  return plan;
}

function resolveAdaptiveRenderScale(baseScale, pageViewport, adaptivePlan) {
  const width = Math.max(1, Number(pageViewport?.width) || 1);
  const height = Math.max(1, Number(pageViewport?.height) || 1);
  const base = clampNumber(
    baseScale,
    adaptivePlan.minScale,
    adaptivePlan.maxScale,
    adaptivePlan.maxScale,
  );

  const pixelsAtScaleOne = width * height;
  if (!Number.isFinite(pixelsAtScaleOne) || pixelsAtScaleOne <= 0) {
    return base;
  }

  const pixelLimitedScale = Math.sqrt(
    adaptivePlan.maxPixelsPerPage / pixelsAtScaleOne,
  );
  if (!Number.isFinite(pixelLimitedScale) || pixelLimitedScale <= 0) {
    return base;
  }

  return clampNumber(
    Math.min(base, pixelLimitedScale),
    adaptivePlan.minScale,
    adaptivePlan.maxScale,
    base,
  );
}

function logCompressionPlan(adaptivePlan, pageCount, originalSizeBytes) {
  const sizeMb = Math.round(originalSizeBytes / (1024 * 1024));
  console.log(
    `  ⚙️ Plan: mode=${adaptivePlan.mode}, size=${sizeMb}MB, pages=${pageCount}, attempts=${adaptivePlan.profileLimit}, maxScale=${adaptivePlan.maxScale}, maxPixels=${adaptivePlan.maxPixelsPerPage}, perAttemptValidation=${adaptivePlan.validateEveryAttempt}`,
  );
}

/**
 * Start compression process
 */
async function startCompression() {
  if (state.processing || state.pdfFiles.length === 0) return;

  const L = LANG[state.currentLang];
  const totalBytes = state.pdfFiles.reduce((sum, p) => sum + p.size, 0);

  if (totalBytes > MAX_TOTAL_SIZE) {
    utils.showToast(L.errorTooLarge, "error");
    return;
  }

  state.processing = true;
  state.progressStartedAt = Date.now();
  state.progressElements = null;
  state.progressRenderMeta = {
    ts: 0,
    percent: -1,
    detail: "",
    originalSize: -1,
    compressedSize: -1,
    reduction: -1,
  };
  console.log(`\n${"=".repeat(60)}`);
  console.log(`🚀 COMPRESSION START`);
  console.log(`   Mode: ${state.compressionMode}`);
  console.log(`   Level: ${state.compressionLevel}`);
  console.log(`   Files: ${state.pdfFiles.length}`);
  console.log(`   Total Size: ${utils.formatFileSize(totalBytes)}`);
  console.log(`${"=".repeat(60)}\n`);

  showProgressOverlay();
  updateProgress(0, L.progressDetail, 0, 0, 0);

  try {
    if (state.compressionMode === "merge") {
      await compressMerged();
    } else {
      await compressSeparate();
    }
  } catch (error) {
    console.error("❌ Compression failed:", error);
    hideProgressOverlay();
    utils.showToast(L.errorCompressing, "error");
  } finally {
    state.processing = false;
    state.progressStartedAt = 0;
    state.progressElements = null;
  }
}

/**
 * MERGE AND COMPRESS MODE
 * Strategy: Merge PDFs first, then optimize using pdf-lib's compression
 */
async function compressMerged() {
  const L = LANG[state.currentLang];
  const startTime = Date.now();

  console.log("Merge and compress mode");

  try {
    const totalSize = state.pdfFiles.reduce((sum, p) => sum + p.size, 0);
    const sourcePaths = state.pdfFiles
      .map((pdf) => (typeof pdf.path === "string" ? pdf.path : ""))
      .filter(Boolean);

    if (sourcePaths.length !== state.pdfFiles.length) {
      throw new Error("Unable to access local path for one or more files");
    }

    const sourceSpec =
      sourcePaths.length > 1
        ? {
            sourcePaths,
            mergeInputs: true,
            sourceSizeHint: totalSize,
          }
        : {
            sourcePath: sourcePaths[0],
            sourceSizeHint: totalSize,
          };

    if (sourcePaths.length > 1) {
      updateProgress(20, `${L.mergingFiles}...`, totalSize, 0, 0);
      console.log(
        `Delegating merge of ${sourcePaths.length} PDFs to main process...`,
      );
    }

    updateProgress(40, `${L.compressingFiles}...`, totalSize, 0, 0);

    const settings = getCompressionSettings();
    const compressedResult = await compressPdfViaBackend(
      sourceSpec,
      settings,
      ({ overallProgress, detail }) => {
        const safeProgress = Math.max(
          0,
          Math.min(1, Number(overallProgress) || 0),
        );
        const detailText = detail
          ? `${L.compressingFiles} (${detail})`
          : `${L.compressingFiles}...`;
        updateProgress(40 + safeProgress * 50, detailText, totalSize, 0, 0);
      },
    );

    const compressedSize = compressedResult.size;
    const reduction =
      totalSize > 0
        ? Math.max(0, ((totalSize - compressedSize) / totalSize) * 100)
        : 0;

    if (compressedResult.targetMet === false) {
      utils.showToast(
        `Target ${compressedResult.targetReduction}% not reached for this file`,
        "warning",
      );
    }

    updateProgress(90, L.savingFiles, totalSize, compressedSize, reduction);

    const fileName = getMergedOutputName();
    const result = await window.electronAPI.savePdfFile({
      fileName,
      tempFilePath: compressedResult.tempFilePath,
    });

    hideProgressOverlay();

    if (result?.message === "canceled") {
      utils.showToast(L.saveCanceled, "info");
      return;
    }

    if (result && result.success) {
      const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`Total time: ${totalTime}s`);
      showSuccessModal(result.path, totalSize, compressedSize, reduction);
    } else {
      throw new Error("Failed to save file");
    }
  } catch (error) {
    console.error("Merge compression failed:", error);
    throw error;
  }
}

/**
 * COMPRESS SEPARATE MODE
 * Strategy: Compress each PDF individually
 */
async function compressSeparate() {
  const L = LANG[state.currentLang];
  const startTime = Date.now();

  console.log("Separate compression mode");

  let totalOriginalSize = 0;
  let totalCompressedSize = 0;
  const compressedFiles = [];
  let targetMissCount = 0;

  try {
    const settings = getCompressionSettings();

    for (let i = 0; i < state.pdfFiles.length; i++) {
      const pdfData = state.pdfFiles[i];
      const baseProgress = (i / state.pdfFiles.length) * 100;
      const fileLabel = `${L.compressingFiles} (${i + 1}/${state.pdfFiles.length}): ${pdfData.name}`;

      try {
        if (!pdfData.path) throw new Error("Missing file path");
        const originalSize = pdfData.size;

        const compressedResult = await compressPdfViaBackend(
          { sourcePath: pdfData.path, sourceSizeHint: originalSize },
          settings,
          ({ overallProgress, detail }) => {
            const safeProgress = Math.max(
              0,
              Math.min(1, Number(overallProgress) || 0),
            );
            const fileProgress =
              baseProgress + (safeProgress / state.pdfFiles.length) * 100;
            const inFlightOriginal = totalOriginalSize + originalSize;
            const inFlightReduction =
              inFlightOriginal > 0
                ? Math.max(
                    0,
                    ((inFlightOriginal - totalCompressedSize) /
                      inFlightOriginal) *
                      100,
                  )
                : 0;
            updateProgress(
              fileProgress,
              detail ? `${fileLabel} (${detail})` : fileLabel,
              inFlightOriginal,
              totalCompressedSize,
              inFlightReduction,
            );
          },
        );

        totalOriginalSize += originalSize;
        totalCompressedSize += compressedResult.size;
        if (compressedResult.targetMet === false) targetMissCount += 1;

        compressedFiles.push({
          name: ensurePdfExtension(`compressed_${pdfData.name}`),
          tempFilePath: compressedResult.tempFilePath,
        });
      } catch (error) {
        console.error(`Failed: ${pdfData.name}`, error);
        utils.showToast(`${pdfData.name}: ${L.errorCompressing}`, "error");
      }
    }

    if (compressedFiles.length === 0) {
      throw new Error(L.errorNoFilesCompressed);
    }

    const totalReductionBeforeSave =
      totalOriginalSize > 0
        ? Math.max(
            0,
            ((totalOriginalSize - totalCompressedSize) / totalOriginalSize) *
              100,
          )
        : 0;
    updateProgress(
      99,
      L.savingFiles,
      totalOriginalSize,
      totalCompressedSize,
      totalReductionBeforeSave,
    );

    const folderResult = await window.electronAPI.saveMultiplePdfFiles({
      files: compressedFiles,
    });

    if (folderResult?.message === "canceled") {
      hideProgressOverlay();
      utils.showToast(L.saveCanceled, "info");
      return;
    }

    if (!folderResult?.success) {
      throw new Error(folderResult?.message || "Failed to save files");
    }

    const totalReduction =
      totalOriginalSize > 0
        ? Math.max(
            0,
            ((totalOriginalSize - totalCompressedSize) / totalOriginalSize) *
              100,
          )
        : 0;
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);

    hideProgressOverlay();
    showSuccessModal(
      folderResult.path,
      totalOriginalSize,
      totalCompressedSize,
      totalReduction,
    );

    console.log(`\nAll files compressed in ${totalTime}s`);
    console.log(`   Total reduction: ${totalReduction.toFixed(1)}%`);
    if (targetMissCount > 0) {
      utils.showToast(
        `Target ${settings.targetReduction}% not reached for ${targetMissCount} file(s)`,
        "warning",
      );
    }
  } catch (error) {
    console.error("Separate compression failed:", error);
    throw error;
  }
}

/**
 * Smart PDF Compression with REAL image recompression
 * Runs multiple quality profiles and picks the best valid output.
 */
async function compressPdfSmart(pdfBytes, settings, progressCallback) {
  console.log(`  🔧 Starting smart PDF compression...`);

  const reportProgress = createThrottledProgressReporter(progressCallback);
  const sourceBytes = toUint8Array(pdfBytes);
  const originalSize = sourceBytes.byteLength;
  const targetReduction = Math.max(
    0,
    settings?.targetReduction ?? MIN_TARGET_REDUCTION,
  );
  const profiles = getCompressionProfiles(settings);
  let bestCandidate = null;
  let compressionContext = null;

  if (originalSize === 0) {
    return {
      bytes: cloneUint8Array(sourceBytes),
      size: 0,
      reduction: 0,
      targetReduction,
      targetMet: false,
    };
  }

  try {
    reportProgress(0.02, true);
    compressionContext = await createCompressionContext(sourceBytes);
    const adaptivePlan = createAdaptiveCompressionPlan(
      originalSize,
      compressionContext.pageCount,
      profiles.length,
    );
    const selectedProfiles = adaptivePlan.preferAggressiveProfiles
      ? profiles.slice(Math.max(0, profiles.length - adaptivePlan.profileLimit))
      : profiles.slice(0, adaptivePlan.profileLimit);
    const activeProfiles = selectedProfiles
      .map((profile) => ({
        ...profile,
        renderScale: clampNumber(
          profile.renderScale,
          adaptivePlan.minScale,
          adaptivePlan.maxScale,
          profile.renderScale,
        ),
      }))
      .sort((a, b) =>
        adaptivePlan.preferAggressiveProfiles
          ? a.renderScale - b.renderScale || a.jpegQuality - b.jpegQuality
          : b.renderScale - a.renderScale || b.jpegQuality - a.jpegQuality,
      );

    logCompressionPlan(
      adaptivePlan,
      compressionContext.pageCount,
      originalSize,
    );

    for (let i = 0; i < activeProfiles.length; i++) {
      const profile = activeProfiles[i];
      const profileStart = i / activeProfiles.length;
      const profileSpan = 1 / activeProfiles.length;

      try {
        console.log(
          `  🧪 Attempt ${i + 1}/${activeProfiles.length}: quality ${Math.round(
            profile.jpegQuality * 100,
          )}%, scale ${profile.renderScale}x`,
        );

        const attempt = await compressPdfWithProfile(
          compressionContext,
          profile,
          adaptivePlan,
          (profileProgress) => {
            reportProgress(
              Math.min(1, profileStart + profileProgress * profileSpan),
            );
          },
        );

        if (!attempt || attempt.size <= 0) {
          continue;
        }

        const reduction = Math.max(
          0,
          ((originalSize - attempt.size) / originalSize) * 100,
        );

        console.log(
          `  📉 Attempt ${i + 1} result: ${Math.round(
            attempt.size / 1024,
          )}KB (${reduction.toFixed(1)}% reduction)`,
        );

        if (attempt.size < originalSize) {
          if (adaptivePlan.validateEveryAttempt) {
            const shouldValidateCandidate =
              !bestCandidate ||
              attempt.size < bestCandidate.size ||
              reduction >= targetReduction;
            if (!shouldValidateCandidate) {
              continue;
            }

            const isValid = await isValidCompressedPdfBytes(
              attempt.bytes,
              compressionContext.PDFLib,
            );
            if (!isValid) {
              continue;
            }
          }

          const candidate = {
            bytes: attempt.bytes,
            size: attempt.size,
            reduction,
          };
          let candidateValidated = adaptivePlan.validateEveryAttempt;

          if (!bestCandidate || candidate.size < bestCandidate.size) {
            bestCandidate = candidate;
          }

          if (adaptivePlan.fastReturnOnFirstCandidate && i === 0) {
            if (!candidateValidated) {
              candidateValidated = await isValidCompressedPdfBytes(
                candidate.bytes,
                compressionContext.PDFLib,
              );
            }
            if (candidateValidated) {
              reportProgress(1, true);
              return {
                ...candidate,
                targetReduction,
                targetMet: reduction >= targetReduction,
              };
            }
          }

          if (reduction >= targetReduction) {
            if (!adaptivePlan.validateEveryAttempt) {
              if (!candidateValidated) {
                candidateValidated = await isValidCompressedPdfBytes(
                  candidate.bytes,
                  compressionContext.PDFLib,
                );
              }
              if (!candidateValidated) {
                continue;
              }
            }
            reportProgress(1, true);
            return {
              ...candidate,
              targetReduction,
              targetMet: true,
            };
          }
        } else if (i === 0 && adaptivePlan.preferAggressiveProfiles) {
          // If the strongest profile cannot reduce size, weaker ones are unlikely to help.
          break;
        }
      } catch (attemptError) {
        console.warn(`  ⚠️ Attempt ${i + 1} failed:`, attemptError);
      }
    }

    reportProgress(1, true);

    if (bestCandidate) {
      if (!adaptivePlan.validateEveryAttempt) {
        const isValid = await isValidCompressedPdfBytes(
          bestCandidate.bytes,
          compressionContext.PDFLib,
        );
        if (!isValid) {
          return {
            bytes: cloneUint8Array(sourceBytes),
            size: originalSize,
            reduction: 0,
            targetReduction,
            targetMet: false,
          };
        }
      }
      return {
        ...bestCandidate,
        targetReduction,
        targetMet: bestCandidate.reduction >= targetReduction,
      };
    }

    console.warn("  ⚠️ Could not produce a smaller valid PDF. Using original.");
    return {
      bytes: cloneUint8Array(sourceBytes),
      size: originalSize,
      reduction: 0,
      targetReduction,
      targetMet: false,
    };
  } finally {
    await releaseCompressionContext(compressionContext);
  }
}

function getCompressionProfiles(settings = {}) {
  const profiles =
    Array.isArray(settings.profiles) && settings.profiles.length > 0
      ? settings.profiles
      : [
          {
            jpegQuality: settings.jpegQuality ?? 0.8,
            renderScale: settings.renderScale ?? 1.6,
          },
        ];

  return profiles.map((profile) => ({
    jpegQuality: clampNumber(profile.jpegQuality, 0.5, 0.95, 0.8),
    renderScale: clampNumber(profile.renderScale, 0.75, 2.3, 1.4),
  }));
}

function clampNumber(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

async function compressPdfWithProfile(
  compressionContext,
  profile,
  adaptivePlan,
  progressCallback,
) {
  const reportProgress =
    typeof progressCallback === "function" ? progressCallback : () => {};
  const safePlan = adaptivePlan || createAdaptiveCompressionPlan(0, 0, 1);

  const { PDFLib, pageCount, pdfDoc, getSourcePdf } = compressionContext;
  const optimizedPdf = await PDFLib.PDFDocument.create();

  const supportsOffscreenCanvas = typeof OffscreenCanvas === "function";
  let canvas = supportsOffscreenCanvas
    ? new OffscreenCanvas(1, 1)
    : document.createElement("canvas");
  let context = canvas.getContext("2d", { alpha: false, desynchronized: true });
  if (!context && supportsOffscreenCanvas) {
    canvas = document.createElement("canvas");
    context = canvas.getContext("2d", { alpha: false, desynchronized: true });
  }
  if (!context) {
    throw new Error("Failed to create canvas context");
  }
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = safePlan.smoothingQuality || "high";

  try {
    reportProgress(0.04);

    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      try {
        const page = await pdfDoc.getPage(pageNum);
        const outputViewport = page.getViewport({ scale: 1 });
        const renderScale = resolveAdaptiveRenderScale(
          profile.renderScale,
          outputViewport,
          safePlan,
        );
        const renderViewport = page.getViewport({ scale: renderScale });

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, canvas.width, canvas.height);

        await page.render({
          canvasContext: context,
          viewport: renderViewport,
        }).promise;

        const imageBlob =
          typeof canvas.convertToBlob === "function"
            ? await canvas.convertToBlob({
                type: "image/jpeg",
                quality: profile.jpegQuality,
              })
            : await new Promise((resolve, reject) => {
                canvas.toBlob(
                  (blob) => {
                    if (blob) resolve(blob);
                    else
                      reject(new Error("Canvas toBlob returned empty result"));
                  },
                  "image/jpeg",
                  profile.jpegQuality,
                );
              });

        const imageBytes = new Uint8Array(await imageBlob.arrayBuffer());
        const jpegImage = await optimizedPdf.embedJpg(imageBytes);
        const pageWidth = Math.max(1, outputViewport.width);
        const pageHeight = Math.max(1, outputViewport.height);
        const newPage = optimizedPdf.addPage([pageWidth, pageHeight]);

        newPage.drawImage(jpegImage, {
          x: 0,
          y: 0,
          width: pageWidth,
          height: pageHeight,
        });

        const progress = 0.1 + (pageNum / pageCount) * 0.75;
        reportProgress(progress);

        if (page.cleanup) {
          page.cleanup();
        }

        if (pageNum % Math.max(1, safePlan.yieldEveryPages || 6) === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      } catch (pageError) {
        console.error(`    ✗ Failed on page ${pageNum}:`, pageError);
        try {
          const srcPdf = await getSourcePdf();
          const pages = await optimizedPdf.copyPages(srcPdf, [pageNum - 1]);
          optimizedPdf.addPage(pages[0]);
        } catch (fallbackError) {
          console.warn(
            `    ⚠️ Fallback copy failed for page ${pageNum}, inserting blank page`,
            fallbackError,
          );
          optimizedPdf.addPage([595, 842]);
        }
      }
    }

    try {
      optimizedPdf.setTitle("");
      optimizedPdf.setAuthor("");
      optimizedPdf.setSubject("");
      optimizedPdf.setKeywords([]);
      optimizedPdf.setProducer("");
      optimizedPdf.setCreator("");
    } catch (metadataError) {}

    reportProgress(0.9);

    const compressedBytes = await optimizedPdf.save({
      useObjectStreams: true,
      addDefaultPage: false,
      objectsPerTick: Math.max(50, safePlan.objectsPerTick || 50),
    });

    reportProgress(1);
    return {
      bytes: cloneUint8Array(compressedBytes),
      size: compressedBytes.length,
    };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
/**
 * Ensure PDFLib is loaded
 */
async function ensurePDFLib() {
  if (window.PDFLib) return window.PDFLib;

  const pdfLibPath = window.libs?.pdfLibPath;
  if (!pdfLibPath) throw new Error("pdf-lib path not available");

  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `file://${pdfLibPath}`;
    script.onload = () => {
      if (window.PDFLib) {
        resolve(window.PDFLib);
      } else {
        reject(new Error("PDFLib not loaded"));
      }
    };
    script.onerror = () => reject(new Error("Failed to load pdf-lib"));
    document.head.appendChild(script);
  });
}

/**
 * Progress overlay controls
 */
function showProgressOverlay() {
  const overlay = document.getElementById("progressOverlay");
  if (overlay) overlay.classList.add("active");
  const timingEl = document.getElementById("progressTiming");
  if (timingEl) {
    timingEl.textContent = buildProgressTimingText(0, null);
  }
}

function hideProgressOverlay() {
  const overlay = document.getElementById("progressOverlay");
  if (overlay) overlay.classList.remove("active");
  state.progressElements = null;
}

function getProgressElements() {
  if (state.progressElements) {
    return state.progressElements;
  }

  state.progressElements = {
    progressBar: document.getElementById("progressBar"),
    progressPercent: document.getElementById("progressPercent"),
    progressDetail: document.getElementById("progressDetail"),
    progressTiming: document.getElementById("progressTiming"),
    originalSizeEl: document.getElementById("originalSizeValue"),
    compressedSizeEl: document.getElementById("compressedSizeValue"),
    reductionEl: document.getElementById("reductionValue"),
  };

  return state.progressElements;
}

function updateProgress(
  percent,
  detail,
  originalSize,
  compressedSize,
  reduction,
  options = {},
) {
  const clampedPercent = Math.max(0, Math.min(100, Number(percent) || 0));
  const originalBytes = Math.max(0, Number(originalSize) || 0);
  const compressedBytes = Math.max(0, Number(compressedSize) || 0);
  const safeReduction = Math.max(0, Number(reduction) || 0);
  const safeDetail = detail || "";

  const now = Date.now();
  const elapsedMs = state.progressStartedAt
    ? Math.max(0, now - state.progressStartedAt)
    : 0;
  const etaMs =
    clampedPercent >= 100
      ? 0
      : clampedPercent > 0
        ? (elapsedMs * (100 - clampedPercent)) / clampedPercent
        : null;

  const renderMeta = state.progressRenderMeta || {
    ts: 0,
    percent: -1,
    detail: "",
    originalSize: -1,
    compressedSize: -1,
    reduction: -1,
  };

  const shouldRender =
    options.force === true ||
    now - renderMeta.ts >= 90 ||
    Math.abs(clampedPercent - renderMeta.percent) >= 0.5 ||
    safeDetail !== renderMeta.detail ||
    Math.abs(originalBytes - renderMeta.originalSize) >= 256 * 1024 ||
    Math.abs(compressedBytes - renderMeta.compressedSize) >= 256 * 1024 ||
    Math.abs(safeReduction - renderMeta.reduction) >= 0.25;

  if (!shouldRender) return;

  state.progressRenderMeta = {
    ts: now,
    percent: clampedPercent,
    detail: safeDetail,
    originalSize: originalBytes,
    compressedSize: compressedBytes,
    reduction: safeReduction,
  };

  const {
    progressBar,
    progressPercent,
    progressDetail,
    progressTiming,
    originalSizeEl,
    compressedSizeEl,
    reductionEl,
  } = getProgressElements();

  if (progressBar) progressBar.style.width = `${clampedPercent}%`;
  if (progressPercent)
    progressPercent.textContent = `${Math.round(clampedPercent)}%`;
  if (progressDetail) progressDetail.textContent = safeDetail;
  if (progressTiming) {
    progressTiming.textContent = buildProgressTimingText(elapsedMs, etaMs);
  }
  if (originalSizeEl)
    originalSizeEl.textContent = utils.formatFileSize(originalBytes);
  if (compressedSizeEl) {
    compressedSizeEl.textContent = utils.formatFileSize(compressedBytes);
  }
  if (reductionEl) reductionEl.textContent = `${Math.round(safeReduction)}%`;
}

/**
 * Success modal controls
 */
function showSuccessModal(path, originalSize, compressedSize, reduction) {
  const modal = document.getElementById("successModal");
  const pathEl = document.getElementById("successPath");
  const originalEl = document.getElementById("successOriginalValue");
  const compressedEl = document.getElementById("successCompressedValue");
  const reductionEl = document.getElementById("successReductionValue");

  if (pathEl && path) pathEl.textContent = path;
  if (originalEl) originalEl.textContent = utils.formatFileSize(originalSize);
  if (compressedEl)
    compressedEl.textContent = utils.formatFileSize(compressedSize);
  if (reductionEl) reductionEl.textContent = `${Math.round(reduction)}%`;
  if (modal) modal.classList.add("active");
}

function hideSuccessModal() {
  const modal = document.getElementById("successModal");
  if (modal) modal.classList.remove("active");
}

/**
 * Export
 */
export default {
  init,
  cleanup,
};
