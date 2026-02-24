// features/pdf-compress/feature.js - Part 1: Setup & Configuration

import eventBus from "../../core/event-bus.js";
import * as utils from "../../core/utils.js";

// Constants
const MAX_TOTAL_SIZE = 1 * 1024 * 1024 * 1024; // 1GB limit

const MIN_TARGET_REDUCTION = 40;

// Compression settings - adaptive quality/size tradeoff
const COMPRESSION_SETTINGS = {
  standard: {
    description: "Standard (40% target reduction)",
    targetReduction: MIN_TARGET_REDUCTION,
    profiles: [
      { jpegQuality: 0.9, renderScale: 2.0 },
      { jpegQuality: 0.84, renderScale: 1.75 },
      { jpegQuality: 0.78, renderScale: 1.5 },
      { jpegQuality: 0.72, renderScale: 1.35 },
    ],
  },
  maximum: {
    description: "Maximum (40%+ target reduction)",
    targetReduction: MIN_TARGET_REDUCTION,
    profiles: [
      { jpegQuality: 0.86, renderScale: 1.8 },
      { jpegQuality: 0.76, renderScale: 1.45 },
      { jpegQuality: 0.68, renderScale: 1.3 },
      { jpegQuality: 0.62, renderScale: 1.15 },
    ],
  },
};

// State
let state = {
  pdfFiles: [],
  currentLang: "ja",
  processing: false,
  compressionMode: "merge",
  compressionLevel: "standard",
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
    state.compressionLevel = "standard";

    applyLanguage();
    setupEventListeners();

    eventBus.on(
      "language-changed",
      (lang) => {
        state.currentLang = lang;
        applyLanguage();
      },
      "pdf-compress"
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
      1
    )}%)`
  );
}

/**
 * Validate compression mode (single PDF cannot use "separate")
 */
function validateCompressionMode() {
  const L = LANG[state.currentLang];
  const separateRadio = document.querySelector(
    'input[name="compressMode"][value="separate"]'
  );

  if (state.pdfFiles.length === 1 && state.compressionMode === "separate") {
    state.compressionMode = "merge";
    const mergeRadio = document.querySelector(
      'input[name="compressMode"][value="merge"]'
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
    'input[name="compressionLevel"]'
  );
  levelRadios.forEach((radio) => {
    radio.addEventListener("change", (e) => {
      state.compressionLevel = e.target.value;
      const settings = COMPRESSION_SETTINGS[e.target.value];
      console.log(
        `📝 Compression level: ${state.compressionLevel} (${settings.description})`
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
        `${L.loadingFiles} ${i + 1}/${validFiles.length}: ${file.name}`
      );

      try {
        state.pdfFiles.push({
          id: utils.generateId(),
          file,
          name: file.name,
          size: file.size,
        });

        console.log(
          `✅ Added: ${file.name} (${utils.formatFileSize(file.size)})`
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
  }
}

/**
 * MERGE AND COMPRESS MODE
 * Strategy: Merge PDFs first, then optimize using pdf-lib's compression
 */
async function compressMerged() {
  const L = LANG[state.currentLang];
  const startTime = Date.now();

  console.log("📦 Merge and compress mode");

  try {
    const totalSize = state.pdfFiles.reduce((sum, p) => sum + p.size, 0);
    const PDFLib = await ensurePDFLib();

    // STEP 1: Merge if multiple PDFs
    let finalPdfBytes;

    if (state.pdfFiles.length > 1) {
      updateProgress(10, `${L.mergingFiles}...`, 0, 0, 0);
      console.log(`📝 Merging ${state.pdfFiles.length} PDFs...`);

      const mergedPdf = await PDFLib.PDFDocument.create();

      for (let i = 0; i < state.pdfFiles.length; i++) {
        const pdfData = state.pdfFiles[i];

        try {
          const arrayBuffer = await utils.readFileAsArrayBuffer(pdfData.file);
          const pdf = await PDFLib.PDFDocument.load(arrayBuffer, {
            ignoreEncryption: true,
          });

          const pages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
          pages.forEach((page) => mergedPdf.addPage(page));

          const progress = 10 + ((i + 1) / state.pdfFiles.length) * 30;
          updateProgress(
            progress,
            `${L.mergingFiles} (${i + 1}/${state.pdfFiles.length})...`,
            0,
            0,
            0
          );

          console.log(
            `  ✅ Merged: ${pdfData.name} (${pdf.getPageCount()} pages)`
          );
        } catch (error) {
          console.error(`  ❌ Failed to merge ${pdfData.name}:`, error);
          throw new Error(`Failed to merge ${pdfData.name}: ${error.message}`);
        }
      }

      console.log(`✅ Merge complete: ${mergedPdf.getPageCount()} total pages`);

      // Save merged PDF without compression first
      finalPdfBytes = await mergedPdf.save({
        useObjectStreams: false,
        addDefaultPage: false,
      });
    } else {
      // Single PDF - just read it
      console.log(`📝 Single PDF mode`);
      finalPdfBytes = await utils.readFileAsArrayBuffer(state.pdfFiles[0].file);
    }

    // STEP 2: Compress using smart PDF optimization
    updateProgress(40, `${L.compressingFiles}...`, 0, 0, 0);
    console.log(`🗜️ Compressing PDF...`);

    const settings = COMPRESSION_SETTINGS[state.compressionLevel];
    const compressedResult = await compressPdfSmart(
      finalPdfBytes,
      settings,
      (progress) => {
        updateProgress(40 + progress * 50, `${L.compressingFiles}...`, 0, 0, 0);
      }
    );

    const compressedBytes = toUint8Array(compressedResult.bytes);
    const compressedSize = compressedResult.size;
    const reduction =
      totalSize > 0
        ? Math.max(0, ((totalSize - compressedSize) / totalSize) * 100)
        : 0;

    console.log(`✅ Compression complete:`);
    console.log(`   Original: ${utils.formatFileSize(totalSize)}`);
    console.log(`   Compressed: ${utils.formatFileSize(compressedSize)}`);
    console.log(`   Reduction: ${reduction.toFixed(1)}%`);
    if (compressedResult.targetMet === false) {
      console.warn(
        `⚠️ Target reduction (${compressedResult.targetReduction}%) was not reached for this file.`
      );
      utils.showToast(
        `Target ${compressedResult.targetReduction}% not reached for this file`,
        "warning"
      );
    }

    // STEP 3: Save file
    updateProgress(90, `Saving...`, totalSize, compressedSize, reduction);

    const fileName = getMergedOutputName();
    const result = await window.electronAPI.savePdfFile({
      fileName,
      bytes: compressedBytes,
    });

    hideProgressOverlay();

    if (result?.message === "canceled") {
      utils.showToast(L.saveCanceled, "info");
      return;
    }

    if (result && result.success) {
      const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(`⏱️ Total time: ${totalTime}s`);
      showSuccessModal(result.path, totalSize, compressedSize, reduction);
    } else {
      throw new Error("Failed to save file");
    }
  } catch (error) {
    console.error("❌ Merge compression failed:", error);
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

  console.log("📦 Separate compression mode");

  let totalOriginalSize = 0;
  let totalCompressedSize = 0;
  const compressedFiles = [];
  let targetMissCount = 0;

  try {
    const settings = COMPRESSION_SETTINGS[state.compressionLevel];

    for (let i = 0; i < state.pdfFiles.length; i++) {
      const pdfData = state.pdfFiles[i];
      const baseProgress = (i / state.pdfFiles.length) * 100;

      updateProgress(
        baseProgress,
        `${L.compressingFiles} (${i + 1}/${state.pdfFiles.length}): ${
          pdfData.name
        }`,
        totalOriginalSize,
        totalCompressedSize,
        totalOriginalSize > 0
          ? ((totalOriginalSize - totalCompressedSize) / totalOriginalSize) *
              100
          : 0
      );

      console.log(
        `\n🗜️ Compressing ${i + 1}/${state.pdfFiles.length}: ${pdfData.name}`
      );

      try {
        const arrayBuffer = await utils.readFileAsArrayBuffer(pdfData.file);
        const originalSize = pdfData.size;

        console.log(`  Original size: ${utils.formatFileSize(originalSize)}`);

        // Compress using smart optimization
        const compressedResult = await compressPdfSmart(
          arrayBuffer,
          settings,
          (progress) => {
            const fileProgress =
              baseProgress + (progress / state.pdfFiles.length) * 100;
            updateProgress(fileProgress, `${L.compressingFiles}...`, 0, 0, 0);
          }
        );

        const compressedBytes = toUint8Array(compressedResult.bytes);
        const compressedSize = compressedResult.size;
        const reduction =
          originalSize > 0
            ? Math.max(0, ((originalSize - compressedSize) / originalSize) * 100)
            : 0;

        console.log(`  ✅ Compressed: ${utils.formatFileSize(compressedSize)}`);
        console.log(`  📉 Reduction: ${reduction.toFixed(1)}%`);

        totalOriginalSize += originalSize;
        totalCompressedSize += compressedSize;
        if (compressedResult.targetMet === false) {
          targetMissCount += 1;
        }

        compressedFiles.push({
          name: ensurePdfExtension(`compressed_${pdfData.name}`),
          bytes: compressedBytes,
        });
      } catch (error) {
        console.error(`  ❌ Failed: ${pdfData.name}`, error);
        utils.showToast(`${pdfData.name}: ${L.errorCompressing}`, "error");
      }
    }

    if (compressedFiles.length === 0) {
      throw new Error(L.errorNoFilesCompressed);
    }

    // Save all files to a folder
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
            ((totalOriginalSize - totalCompressedSize) / totalOriginalSize) * 100
          )
        : 0;
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);

    hideProgressOverlay();
    showSuccessModal(
      folderResult.path,
      totalOriginalSize,
      totalCompressedSize,
      totalReduction
    );

    console.log(`\n✅ All files compressed in ${totalTime}s`);
    console.log(`   Total reduction: ${totalReduction.toFixed(1)}%`);
    if (targetMissCount > 0) {
      utils.showToast(
        `Target ${settings.targetReduction}% not reached for ${targetMissCount} file(s)`,
        "warning"
      );
    }
  } catch (error) {
    console.error("❌ Separate compression failed:", error);
    throw error;
  }
}

/**
 * Smart PDF Compression with REAL image recompression
 * Runs multiple quality profiles and picks the best valid output.
 */
async function compressPdfSmart(pdfBytes, settings, progressCallback) {
  console.log(`  🔧 Starting smart PDF compression...`);

  const reportProgress =
    typeof progressCallback === "function" ? progressCallback : () => {};
  const sourceBytes = toUint8Array(pdfBytes);
  const originalSize = sourceBytes.byteLength;
  const targetReduction = Math.max(
    0,
    settings?.targetReduction ?? MIN_TARGET_REDUCTION
  );
  const profiles = getCompressionProfiles(settings);
  let bestCandidate = null;

  if (originalSize === 0) {
    return {
      bytes: sourceBytes,
      size: 0,
      reduction: 0,
      targetReduction,
      targetMet: false,
    };
  }

  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i];
    const profileStart = i / profiles.length;
    const profileSpan = 1 / profiles.length;

    try {
      console.log(
        `  🧪 Attempt ${i + 1}/${profiles.length}: quality ${Math.round(
          profile.jpegQuality * 100
        )}%, scale ${profile.renderScale}x`
      );

      const attempt = await compressPdfWithProfile(
        sourceBytes,
        profile,
        (profileProgress) => {
          reportProgress(
            Math.min(1, profileStart + profileProgress * profileSpan)
          );
        }
      );

      if (!attempt || attempt.size <= 0) {
        continue;
      }

      const reduction = Math.max(
        0,
        ((originalSize - attempt.size) / originalSize) * 100
      );

      console.log(
        `  📉 Attempt ${i + 1} result: ${Math.round(
          attempt.size / 1024
        )}KB (${reduction.toFixed(1)}% reduction)`
      );

      if (attempt.size < originalSize) {
        const candidate = {
          bytes: attempt.bytes,
          size: attempt.size,
          reduction,
        };

        if (!bestCandidate || candidate.size < bestCandidate.size) {
          bestCandidate = candidate;
        }

        if (reduction >= targetReduction) {
          reportProgress(1);
          return {
            ...candidate,
            targetReduction,
            targetMet: true,
          };
        }
      }
    } catch (attemptError) {
      console.warn(`  ⚠️ Attempt ${i + 1} failed:`, attemptError);
    }
  }

  reportProgress(1);

  if (bestCandidate) {
    return {
      ...bestCandidate,
      targetReduction,
      targetMet: bestCandidate.reduction >= targetReduction,
    };
  }

  console.warn("  ⚠️ Could not produce a smaller valid PDF. Using original.");
  return {
    bytes: sourceBytes,
    size: originalSize,
    reduction: 0,
    targetReduction,
    targetMet: false,
  };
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
    renderScale: clampNumber(profile.renderScale, 1.0, 2.5, 1.6),
  }));
}

function clampNumber(value, min, max, fallback) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, numeric));
}

async function compressPdfWithProfile(sourceBytes, profile, progressCallback) {
  const reportProgress =
    typeof progressCallback === "function" ? progressCallback : () => {};

  const PDFLib = await ensurePDFLib();
  const pdfjsLib = window.pdfjsLib;
  if (!pdfjsLib) {
    throw new Error("PDF.js not loaded");
  }

  let pdfDoc = null;

  try {
    reportProgress(0.03);

    const srcPdf = await PDFLib.PDFDocument.load(sourceBytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    const pageCount = srcPdf.getPageCount();

    reportProgress(0.08);

    const loadingTask = pdfjsLib.getDocument({ data: sourceBytes });
    pdfDoc = await loadingTask.promise;

    const optimizedPdf = await PDFLib.PDFDocument.create();

    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      try {
        const page = await pdfDoc.getPage(pageNum);
        const renderViewport = page.getViewport({ scale: profile.renderScale });
        const outputViewport = page.getViewport({ scale: 1 });

        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", {
          alpha: false,
          desynchronized: true,
        });
        if (!context) {
          throw new Error("Failed to create canvas context");
        }

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        context.imageSmoothingEnabled = true;
        context.imageSmoothingQuality = "high";

        await page.render({
          canvasContext: context,
          viewport: renderViewport,
        }).promise;

        const imageBlob = await new Promise((resolve, reject) => {
          canvas.toBlob(
            (blob) => {
              if (blob) resolve(blob);
              else reject(new Error("Canvas toBlob returned empty result"));
            },
            "image/jpeg",
            profile.jpegQuality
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

        canvas.width = 0;
        canvas.height = 0;
        if (page.cleanup) {
          page.cleanup();
        }

        if (pageNum % 3 === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      } catch (pageError) {
        console.error(`    ✗ Failed on page ${pageNum}:`, pageError);
        const pages = await optimizedPdf.copyPages(srcPdf, [pageNum - 1]);
        optimizedPdf.addPage(pages[0]);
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
      objectsPerTick: 50,
    });

    await PDFLib.PDFDocument.load(compressedBytes, {
      ignoreEncryption: true,
      updateMetadata: false,
      throwOnInvalidObject: false,
    });

    reportProgress(1);
    return {
      bytes: toUint8Array(compressedBytes),
      size: compressedBytes.length,
    };
  } finally {
    try {
      if (pdfDoc?.cleanup) {
        pdfDoc.cleanup();
      }
    } catch (cleanupError) {
      console.warn("  ⚠️ PDF.js cleanup warning:", cleanupError);
    }
    try {
      if (pdfDoc?.destroy) {
        await pdfDoc.destroy();
      }
    } catch (destroyError) {
      console.warn("  ⚠️ PDF.js destroy warning:", destroyError);
    }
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
}

function hideProgressOverlay() {
  const overlay = document.getElementById("progressOverlay");
  if (overlay) overlay.classList.remove("active");
}

function updateProgress(
  percent,
  detail,
  originalSize,
  compressedSize,
  reduction
) {
  const progressBar = document.getElementById("progressBar");
  const progressPercent = document.getElementById("progressPercent");
  const progressDetail = document.getElementById("progressDetail");
  const originalSizeEl = document.getElementById("originalSizeValue");
  const compressedSizeEl = document.getElementById("compressedSizeValue");
  const reductionEl = document.getElementById("reductionValue");

  if (progressBar) progressBar.style.width = `${Math.min(percent, 100)}%`;
  if (progressPercent) progressPercent.textContent = `${Math.round(percent)}%`;
  if (progressDetail) progressDetail.textContent = detail;
  if (originalSizeEl)
    originalSizeEl.textContent = utils.formatFileSize(originalSize);
  if (compressedSizeEl)
    compressedSizeEl.textContent = utils.formatFileSize(compressedSize);
  if (reductionEl) reductionEl.textContent = `${Math.round(reduction)}%`;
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
