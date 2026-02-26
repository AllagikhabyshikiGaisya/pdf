"use strict";

const zlib = require("zlib");
const {
  PDFArray,
  PDFDict,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} = require("pdf-lib");
const { isSubsetFontName, nameToString, refKey, toRef } = require("./utils");
const { tokenizeContentStream } = require("./parser");

let fontkitLoader = undefined;

function getFontkit() {
  if (fontkitLoader !== undefined) return fontkitLoader;
  try {
    fontkitLoader = require("fontkit");
  } catch (error) {
    fontkitLoader = null;
  }
  return fontkitLoader;
}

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

function decodeStreamToBuffer(streamObject) {
  if (!streamObject) return null;

  if (streamObject instanceof PDFRawStream) {
    try {
      const decoded = decodePDFRawStream(streamObject);
      const bytes = decoded.getBytes();
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } catch (error) {
      const bytes = streamObject.getContents();
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
  }

  if (typeof streamObject.getUnencodedContents === "function") {
    const bytes = streamObject.getUnencodedContents();
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  return null;
}

function decodePdfLiteralStringToken(tokenValue) {
  if (!tokenValue || tokenValue[0] !== "(") return Buffer.alloc(0);
  const source = tokenValue.slice(1, -1);
  const bytes = [];

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch !== "\\") {
      bytes.push(ch.charCodeAt(0) & 0xff);
      continue;
    }

    i += 1;
    if (i >= source.length) break;
    const escaped = source[i];

    if (escaped >= "0" && escaped <= "7") {
      let octal = escaped;
      for (let j = 0; j < 2 && i + 1 < source.length; j += 1) {
        const next = source[i + 1];
        if (next < "0" || next > "7") break;
        i += 1;
        octal += source[i];
      }
      bytes.push(parseInt(octal, 8) & 0xff);
      continue;
    }

    switch (escaped) {
      case "n":
        bytes.push(0x0a);
        break;
      case "r":
        bytes.push(0x0d);
        break;
      case "t":
        bytes.push(0x09);
        break;
      case "b":
        bytes.push(0x08);
        break;
      case "f":
        bytes.push(0x0c);
        break;
      case "(":
      case ")":
      case "\\":
        bytes.push(escaped.charCodeAt(0) & 0xff);
        break;
      case "\n":
      case "\r":
        break;
      default:
        bytes.push(escaped.charCodeAt(0) & 0xff);
        break;
    }
  }

  return Buffer.from(bytes);
}

function decodePdfHexStringToken(tokenValue) {
  if (!tokenValue || tokenValue[0] !== "<" || tokenValue.startsWith("<<")) {
    return Buffer.alloc(0);
  }

  let hex = tokenValue.slice(1, -1).replace(/\s+/g, "");
  if (!hex) return Buffer.alloc(0);
  if (hex.length % 2 !== 0) hex += "0";

  try {
    return Buffer.from(hex, "hex");
  } catch (error) {
    return Buffer.alloc(0);
  }
}

function extractBytesFromToken(token) {
  if (!token) return Buffer.alloc(0);
  if (token.type === "string") return decodePdfLiteralStringToken(token.value);
  if (token.type === "hex") return decodePdfHexStringToken(token.value);
  return Buffer.alloc(0);
}

function collectFontMapForPage(context, pageNode) {
  const resources = resolveMaybeRef(context, pageNode.get(PDFName.of("Resources")));
  const fontDict = resolveMaybeRef(context, resources?.get(PDFName.of("Font")));
  const fontMap = new Map();

  if (fontDict instanceof PDFDict) {
    for (const [fontName, fontValue] of fontDict.entries()) {
      const ref = toRef(context, fontValue);
      if (ref) fontMap.set(nameToString(fontName), ref);
    }
  }

  return fontMap;
}

function collectAppearanceStreamRefs(pdfDoc, inventory) {
  const context = pdfDoc.context;
  const refs = [];
  const appearanceKeys = new Set(Array.isArray(inventory.appearanceRefs) ? inventory.appearanceRefs : []);
  if (appearanceKeys.size === 0) return refs;

  for (const [ref] of context.enumerateIndirectObjects()) {
    const key = refKey(ref);
    if (appearanceKeys.has(key)) refs.push(ref);
  }

  return refs;
}

function collectUsedCodesByFont(pdfDoc, inventory) {
  const context = pdfDoc.context;
  const byFont = new Map();

  const recordBytes = (fontRef, bytes) => {
    if (!fontRef || !bytes || bytes.length === 0) return;
    const key = refKey(fontRef);
    if (!byFont.has(key)) byFont.set(key, new Set());
    const set = byFont.get(key);
    for (let i = 0; i < bytes.length; i += 1) {
      set.add(bytes[i]);
    }
  };

  const parseStream = (streamRef, fontMap) => {
    const streamObject = resolveMaybeRef(context, streamRef);
    const streamBuffer = decodeStreamToBuffer(streamObject);
    if (!streamBuffer || streamBuffer.length === 0) return;

    const tokens = tokenizeContentStream(streamBuffer.toString("latin1"));
    const operands = [];
    let currentFontRef = null;

    for (const token of tokens) {
      if (token.type === "word") {
        const operator = token.value;

        if (operator === "Tf") {
          const nameOperand = operands.length >= 2 ? operands[operands.length - 2] : null;
          if (nameOperand?.type === "name") {
            currentFontRef = fontMap.get(nameToString(nameOperand.value)) || null;
          }
          operands.length = 0;
          continue;
        }

        if (operator === "Tj" || operator === "'" || operator === "\"") {
          const textToken = [...operands].reverse().find((entry) => entry.type === "string" || entry.type === "hex");
          if (textToken && currentFontRef) {
            recordBytes(currentFontRef, extractBytesFromToken(textToken));
          }
          operands.length = 0;
          continue;
        }

        if (operator === "TJ") {
          if (currentFontRef) {
            const arrayStart = operands.findIndex((entry) => entry.type === "array" && entry.value === "[");
            if (arrayStart >= 0) {
              for (let i = arrayStart + 1; i < operands.length; i += 1) {
                const op = operands[i];
                if (op.type === "array" && op.value === "]") break;
                if (op.type === "string" || op.type === "hex") {
                  recordBytes(currentFontRef, extractBytesFromToken(op));
                }
              }
            }
          }
          operands.length = 0;
          continue;
        }

        operands.length = 0;
        continue;
      }

      operands.push(token);
    }
  };

  const pages = pdfDoc.getPages();
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    const pageNode = page.node;
    const fontMap = collectFontMapForPage(context, pageNode);
    const contentRefs = Array.isArray(inventory.pageContentRefs?.[pageIndex])
      ? inventory.pageContentRefs[pageIndex]
      : [];
    for (const ref of contentRefs) {
      parseStream(ref, fontMap);
    }
  }

  const appearanceRefs = collectAppearanceStreamRefs(pdfDoc, inventory);
  for (const apRef of appearanceRefs) {
    const apStream = resolveMaybeRef(context, apRef);
    const apResources = resolveMaybeRef(context, apStream?.dict?.get(PDFName.of("Resources")));
    const apFontDict = resolveMaybeRef(context, apResources?.get(PDFName.of("Font")));
    const fontMap = new Map();

    if (apFontDict instanceof PDFDict) {
      for (const [fontName, fontValue] of apFontDict.entries()) {
        const ref = toRef(context, fontValue);
        if (ref) fontMap.set(nameToString(fontName), ref);
      }
    }

    parseStream(apRef, fontMap);
  }

  return byFont;
}

function collectUsedCodePoints(usedCodesSet) {
  if (!usedCodesSet || usedCodesSet.size === 0) {
    return new Set([32, 9, 10, 13]);
  }
  return new Set([...usedCodesSet].map((value) => Number(value) & 0xff));
}

function parseToUnicodeMappings(cmapText) {
  const mappings = [];
  if (!cmapText) return mappings;

  const bfcharRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
  let match;
  while ((match = bfcharRegex.exec(cmapText)) !== null) {
    const src = parseInt(match[1], 16);
    const dst = match[2].toUpperCase();
    if (Number.isFinite(src)) {
      mappings.push({ src, dst });
    }
  }

  const bfrangeRegex = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
  while ((match = bfrangeRegex.exec(cmapText)) !== null) {
    const start = parseInt(match[1], 16);
    const end = parseInt(match[2], 16);
    const dstStart = parseInt(match[3], 16);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(dstStart)) {
      continue;
    }

    for (let src = start; src <= end; src += 1) {
      const dst = (dstStart + (src - start)).toString(16).toUpperCase().padStart(4, "0");
      mappings.push({ src, dst });
    }
  }

  return mappings;
}

function buildToUnicodeCMap(mappings) {
  const safeMappings = Array.isArray(mappings) ? mappings : [];
  const lines = [];

  lines.push("/CIDInit /ProcSet findresource begin");
  lines.push("12 dict begin");
  lines.push("begincmap");
  lines.push("/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def");
  lines.push("/CMapName /Adobe-Identity-UCS def");
  lines.push("/CMapType 2 def");
  lines.push("1 begincodespacerange");
  lines.push("<00> <FF>");
  lines.push("endcodespacerange");

  const chunkSize = 100;
  for (let i = 0; i < safeMappings.length; i += chunkSize) {
    const chunk = safeMappings.slice(i, i + chunkSize);
    lines.push(`${chunk.length} beginbfchar`);
    for (const mapping of chunk) {
      const src = mapping.src.toString(16).toUpperCase().padStart(2, "0");
      lines.push(`<${src}> <${mapping.dst}>`);
    }
    lines.push("endbfchar");
  }

  lines.push("endcmap");
  lines.push("CMapName currentdict /CMap defineresource pop");
  lines.push("end");
  lines.push("end");
  return lines.join("\n");
}

function updateToUnicodeMap(context, fontDict, usedCodes, stats) {
  const toUnicodeRef = toRef(context, fontDict.get(PDFName.of("ToUnicode")));
  if (!toUnicodeRef) return;

  const toUnicodeStream = resolveMaybeRef(context, toUnicodeRef);
  if (!(toUnicodeStream instanceof PDFRawStream)) return;

  const original = decodeStreamToBuffer(toUnicodeStream);
  if (!original || original.length === 0) return;

  const mappings = parseToUnicodeMappings(original.toString("latin1"));
  if (mappings.length === 0) return;

  const filtered = mappings.filter((mapping) => usedCodes.has(mapping.src & 0xff));
  if (filtered.length === 0) return;

  const cmapText = buildToUnicodeCMap(filtered);
  const compressed = zlib.deflateSync(Buffer.from(cmapText, "latin1"), {
    level: zlib.constants.Z_BEST_COMPRESSION,
  });

  const newDict = toUnicodeStream.dict.clone(context);
  newDict.delete(PDFName.of("Length"));
  newDict.delete(PDFName.of("DecodeParms"));
  newDict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));

  const replacement = PDFRawStream.of(newDict, Uint8Array.from(compressed));
  context.assign(toUnicodeRef, replacement);
  stats.toUnicodeUpdated += 1;
}

function updateSimpleFontWidths(context, fontDict, subsetFont, usedCodes, stats) {
  const widthsArray = resolveMaybeRef(context, fontDict.get(PDFName.of("Widths")));
  if (!(widthsArray instanceof PDFArray)) return;

  const firstChar = Number(fontDict.get(PDFName.of("FirstChar"))?.asNumber?.() || 0);
  const lastChar = Number(fontDict.get(PDFName.of("LastChar"))?.asNumber?.() || 255);
  if (!Number.isFinite(firstChar) || !Number.isFinite(lastChar) || lastChar < firstChar) {
    return;
  }

  const newWidths = [];
  for (let code = firstChar; code <= lastChar; code += 1) {
    const glyph = subsetFont.glyphForCodePoint(code);
    const advanceUnits = glyph ? glyph.advanceWidth || 0 : 0;
    const width = subsetFont.unitsPerEm
      ? Math.round((advanceUnits * 1000) / subsetFont.unitsPerEm)
      : advanceUnits;
    newWidths.push(width);
  }

  while (widthsArray.size() > 0) {
    widthsArray.remove(0);
  }
  for (const width of newWidths) {
    widthsArray.push(PDFNumber.of(width));
  }

  // Keep FirstChar/LastChar stable unless we can safely tighten ranges.
  if (usedCodes && usedCodes.size > 0) {
    const usedInRange = [...usedCodes].filter((code) => code >= firstChar && code <= lastChar);
    if (usedInRange.length > 0) {
      const minCode = Math.min(...usedInRange);
      const maxCode = Math.max(...usedInRange);
      if (minCode >= firstChar && maxCode <= lastChar) {
        fontDict.set(PDFName.of("FirstChar"), PDFNumber.of(firstChar));
        fontDict.set(PDFName.of("LastChar"), PDFNumber.of(lastChar));
      }
    }
  }

  stats.widthsUpdated += 1;
}

function isCompositeOrUnsupportedFont(fontDict) {
  const subtype = nameToString(fontDict.get(PDFName.of("Subtype")));
  if (subtype === "Type0") return true;
  if (subtype === "Type3") return true;
  if (fontDict.has(PDFName.of("DescendantFonts"))) return true;
  return false;
}

async function subsetFonts(pdfDoc, inventory, options = {}) {
  const context = pdfDoc.context;
  const fontkit = getFontkit();
  const stats = {
    scanned: 0,
    alreadySubset: 0,
    subsetApplied: 0,
    skipped: 0,
    skippedComposite: 0,
    skippedByFormSafety: 0,
    skippedBySignatureSafety: 0,
    skippedByOptions: 0,
    bytesBefore: 0,
    bytesAfter: 0,
    toUnicodeUpdated: 0,
    widthsUpdated: 0,
    warnings: [],
  };

  const fontEntries = Array.isArray(inventory.fonts) ? inventory.fonts : [];
  if (fontEntries.length === 0) return stats;

  if (!fontkit) {
    stats.warnings.push("fontkit not installed; font phase skipped");
    stats.skipped = fontEntries.length;
    return stats;
  }

  if (options.enableFontSubsetting === false) {
    stats.skippedByOptions = fontEntries.length;
    stats.skipped = fontEntries.length;
    return stats;
  }

  const hasDigitalSignatures = Boolean(inventory?.safetyFlags?.hasDigitalSignatures);
  if (hasDigitalSignatures) {
    stats.warnings.push("digital signature detected; font subsetting disabled");
    stats.skippedBySignatureSafety = fontEntries.length;
    stats.skipped = fontEntries.length;
    return stats;
  }

  const usedByFont = collectUsedCodesByFont(pdfDoc, inventory);

  for (const fontEntry of fontEntries) {
    stats.scanned += 1;

    const fontDict = resolveMaybeRef(context, fontEntry.ref);
    if (!(fontDict instanceof PDFDict)) {
      stats.skipped += 1;
      continue;
    }

    if (fontEntry.isFormBound) {
      stats.skipped += 1;
      stats.skippedByFormSafety += 1;
      continue;
    }

    const baseFontName = nameToString(fontDict.get(PDFName.of("BaseFont")));
    if (isSubsetFontName(baseFontName)) {
      stats.alreadySubset += 1;
      continue;
    }

    if (isCompositeOrUnsupportedFont(fontDict)) {
      stats.skipped += 1;
      stats.skippedComposite += 1;
      continue;
    }

    const descriptorRef = toRef(context, fontDict.get(PDFName.of("FontDescriptor")));
    if (!descriptorRef) {
      stats.skipped += 1;
      continue;
    }

    const descriptorDict = resolveMaybeRef(context, descriptorRef);
    if (!(descriptorDict instanceof PDFDict)) {
      stats.skipped += 1;
      continue;
    }

    const fontFileKey = ["FontFile", "FontFile2", "FontFile3"].find((key) =>
      descriptorDict.has(PDFName.of(key))
    );
    if (!fontFileKey) {
      stats.skipped += 1;
      continue;
    }

    const fontFileRef = toRef(context, descriptorDict.get(PDFName.of(fontFileKey)));
    if (!fontFileRef) {
      stats.skipped += 1;
      continue;
    }

    const fontFileStream = resolveMaybeRef(context, fontFileRef);
    if (!(fontFileStream instanceof PDFRawStream)) {
      stats.skipped += 1;
      continue;
    }

    const sourceFontBytes = decodeStreamToBuffer(fontFileStream);
    if (!sourceFontBytes || sourceFontBytes.length === 0) {
      stats.skipped += 1;
      continue;
    }

    stats.bytesBefore += sourceFontBytes.length;

    let parsedFont;
    try {
      parsedFont = fontkit.create(sourceFontBytes);
    } catch (error) {
      stats.warnings.push(`Unable to parse font ${baseFontName}: ${error.message}`);
      stats.skipped += 1;
      stats.bytesAfter += sourceFontBytes.length;
      continue;
    }

    if (typeof parsedFont.createSubset !== "function") {
      stats.skipped += 1;
      stats.bytesAfter += sourceFontBytes.length;
      continue;
    }

    const usedCodes = collectUsedCodePoints(usedByFont.get(fontEntry.key));

    try {
      const subset = parsedFont.createSubset();
      for (const codePoint of usedCodes) {
        const glyph = parsedFont.glyphForCodePoint(codePoint);
        if (!glyph) continue;
        subset.includeGlyph(glyph);
      }

      const subsetBytes = await new Promise((resolve, reject) => {
        const chunks = [];
        const stream = subset.encodeStream();
        stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        stream.on("end", () => resolve(Buffer.concat(chunks)));
        stream.on("error", reject);
      });

      if (!subsetBytes || subsetBytes.length === 0 || subsetBytes.length >= sourceFontBytes.length) {
        stats.skipped += 1;
        stats.bytesAfter += sourceFontBytes.length;
        continue;
      }

      const compressedSubset = zlib.deflateSync(subsetBytes, {
        level: zlib.constants.Z_BEST_COMPRESSION,
      });

      const newDict = fontFileStream.dict.clone(context);
      newDict.delete(PDFName.of("Length"));
      newDict.delete(PDFName.of("DecodeParms"));
      newDict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));

      const replacement = PDFRawStream.of(newDict, Uint8Array.from(compressedSubset));
      context.assign(fontFileRef, replacement);

      if (descriptorDict.has(PDFName.of("Length1"))) {
        descriptorDict.set(PDFName.of("Length1"), PDFNumber.of(subsetBytes.length));
      }

      let subsetParsed = null;
      try {
        subsetParsed = fontkit.create(subsetBytes);
      } catch (error) {
        subsetParsed = null;
      }

      if (subsetParsed) {
        updateSimpleFontWidths(context, fontDict, subsetParsed, usedCodes, stats);
      }
      updateToUnicodeMap(context, fontDict, usedCodes, stats);

      stats.subsetApplied += 1;
      stats.bytesAfter += compressedSubset.length;
    } catch (error) {
      stats.warnings.push(`Subset failed for ${baseFontName}: ${error.message}`);
      stats.skipped += 1;
      stats.bytesAfter += sourceFontBytes.length;
    }
  }

  return stats;
}

module.exports = {
  subsetFonts,
};
