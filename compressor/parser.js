"use strict";

const {
  PDFArray,
  PDFDict,
  PDFName,
  PDFRawStream,
  PDFRef,
  PDFNumber,
  decodePDFRawStream,
} = require("pdf-lib");
const {
  collectReachableRefs,
  getFilterNames,
  getObjectSize,
  nameToString,
  numberFromPdf,
  refKey,
  toRef,
} = require("./utils");

function decodeContentStreamBuffer(streamObject) {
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

function isDelimiterChar(char) {
  return /\s|[()[\]{}<>/%]/.test(char);
}

function tokenizeContentStream(content) {
  const tokens = [];
  let i = 0;
  const len = content.length;

  while (i < len) {
    const ch = content[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === "%") {
      while (i < len && content[i] !== "\n" && content[i] !== "\r") i += 1;
      continue;
    }

    if (ch === "(") {
      const start = i;
      i += 1;
      let depth = 1;
      while (i < len && depth > 0) {
        const c = content[i];
        if (c === "\\") {
          i += 2;
          continue;
        }
        if (c === "(") depth += 1;
        else if (c === ")") depth -= 1;
        i += 1;
      }
      tokens.push({ type: "string", value: content.slice(start, i) });
      continue;
    }

    if (ch === "<" && content[i + 1] === "<") {
      tokens.push({ type: "dict-start", value: "<<" });
      i += 2;
      continue;
    }

    if (ch === ">" && content[i + 1] === ">") {
      tokens.push({ type: "dict-end", value: ">>" });
      i += 2;
      continue;
    }

    if (ch === "<") {
      const start = i;
      i += 1;
      while (i < len && content[i] !== ">") i += 1;
      if (i < len) i += 1;
      tokens.push({ type: "hex", value: content.slice(start, i) });
      continue;
    }

    if (ch === "/" || ch === "[" || ch === "]") {
      if (ch === "/") {
        const start = i;
        i += 1;
        while (i < len && !isDelimiterChar(content[i])) i += 1;
        tokens.push({ type: "name", value: content.slice(start, i) });
      } else {
        tokens.push({ type: "array", value: ch });
        i += 1;
      }
      continue;
    }

    const start = i;
    i += 1;
    while (i < len && !isDelimiterChar(content[i])) i += 1;
    tokens.push({ type: "word", value: content.slice(start, i) });
  }

  return tokens;
}

function toNumericToken(tokenValue) {
  if (typeof tokenValue !== "string") return null;
  const normalized = tokenValue.trim();
  if (!normalized) return null;
  if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[Ee][-+]?\d+)?$/.test(normalized)) {
    return null;
  }
  const number = Number(normalized);
  return Number.isFinite(number) ? number : null;
}

function multiplyAffine(left, right) {
  const [a1, b1, c1, d1, e1, f1] = left;
  const [a2, b2, c2, d2, e2, f2] = right;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function estimateRenderedExtentPts(ctm, imagePixelWidth, imagePixelHeight) {
  const widthScale = Math.max(0.0001, Math.hypot(ctm[0], ctm[1]));
  const heightScale = Math.max(0.0001, Math.hypot(ctm[2], ctm[3]));

  const unitWidthPts = widthScale;
  const unitHeightPts = heightScale;
  const pxScaledWidthPts = widthScale * Math.max(1, imagePixelWidth);
  const pxScaledHeightPts = heightScale * Math.max(1, imagePixelHeight);

  // In real-world PDFs, image space is usually 1x1 before CTM scale.
  // If pixel-scaled estimate is absurdly large, use unit-space interpretation.
  const renderedWidthPts = pxScaledWidthPts > 20_000 ? unitWidthPts : pxScaledWidthPts;
  const renderedHeightPts = pxScaledHeightPts > 20_000 ? unitHeightPts : pxScaledHeightPts;

  return {
    renderedWidthPts: Math.max(0.01, renderedWidthPts),
    renderedHeightPts: Math.max(0.01, renderedHeightPts),
  };
}

function lookupObject(context, maybeRef) {
  if (!maybeRef) return null;
  if (maybeRef instanceof PDFRef) {
    try {
      return context.lookup(maybeRef);
    } catch (error) {
      return null;
    }
  }
  return maybeRef;
}

function collectContentRefsForPage(context, pageNode) {
  const refs = [];
  const contents = pageNode.Contents();
  if (!contents) return refs;

  if (contents instanceof PDFRef) {
    refs.push(contents);
    return refs;
  }

  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i += 1) {
      const ref = toRef(context, contents.get(i));
      if (ref) refs.push(ref);
    }
    return refs;
  }

  let resolved = contents;
  if (!(contents instanceof PDFDict) && !(contents instanceof PDFRawStream)) {
    resolved = context.lookup(contents);
  }
  if (!resolved) return refs;

  if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i += 1) {
      const ref = toRef(context, resolved.get(i));
      if (ref) refs.push(ref);
    }
    return refs;
  }

  const directRef = context.getObjectRef(resolved);
  if (directRef) refs.push(directRef);
  return refs;
}

function ensureImageEntry(imageMap, ref, rawStream) {
  const key = refKey(ref);
  if (imageMap.has(key)) return imageMap.get(key);

  const width = numberFromPdf(rawStream.dict.get(PDFName.of("Width")), 0);
  const height = numberFromPdf(rawStream.dict.get(PDFName.of("Height")), 0);
  const filterNames = getFilterNames(rawStream.dict.get(PDFName.of("Filter")));
  const bitsPerComponent = numberFromPdf(rawStream.dict.get(PDFName.of("BitsPerComponent")), 8);
  const encodedSize =
    typeof rawStream.getContentsSize === "function"
      ? rawStream.getContentsSize()
      : rawStream.getContents().length;

  const entry = {
    key,
    ref,
    width,
    height,
    bitsPerComponent,
    filterNames,
    encodedSize: Number.isFinite(encodedSize) ? encodedSize : 0,
    usages: [],
    maxEffectiveDpi: 0,
    minEffectiveDpi: Number.POSITIVE_INFINITY,
    roleSensitive: false,
    smaskSource: false,
    classificationHint: null,
  };
  imageMap.set(key, entry);
  return entry;
}

function ensureFontEntry(fontMap, ref, fontDict) {
  const key = refKey(ref);
  if (fontMap.has(key)) return fontMap.get(key);

  const entry = {
    key,
    ref,
    baseFont: nameToString(fontDict.get(PDFName.of("BaseFont"))),
    subtype: nameToString(fontDict.get(PDFName.of("Subtype"))),
    usages: [],
    isFormBound: false,
  };
  fontMap.set(key, entry);
  return entry;
}

function safeGetPdfDict(value, context) {
  const resolved = lookupObject(context, value);
  return resolved instanceof PDFDict ? resolved : null;
}

function safeGetPdfArray(value, context) {
  const resolved = lookupObject(context, value);
  return resolved instanceof PDFArray ? resolved : null;
}

function collectFieldDictionaries(context, fieldValue, out) {
  const resolved = lookupObject(context, fieldValue);
  if (!resolved) return;

  if (resolved instanceof PDFArray) {
    for (let i = 0; i < resolved.size(); i += 1) {
      collectFieldDictionaries(context, resolved.get(i), out);
    }
    return;
  }

  if (!(resolved instanceof PDFDict)) return;
  out.push(resolved);

  const kids = safeGetPdfArray(resolved.get(PDFName.of("Kids")), context);
  if (!kids) return;
  for (let i = 0; i < kids.size(); i += 1) {
    collectFieldDictionaries(context, kids.get(i), out);
  }
}

function collectAcroFormInfo(context, pdfDoc) {
  const acroFormDict = safeGetPdfDict(pdfDoc.catalog.get(PDFName.of("AcroForm")), context);
  const info = {
    hasAcroFormFields: false,
    hasDigitalSignatures: false,
    formFontRefKeys: new Set(),
    appearanceRefs: new Set(),
    signatureByteRanges: [],
  };

  if (!(acroFormDict instanceof PDFDict)) {
    return info;
  }

  const fields = safeGetPdfArray(acroFormDict.get(PDFName.of("Fields")), context);
  const fieldDicts = [];
  if (fields) {
    collectFieldDictionaries(context, fields, fieldDicts);
  }
  info.hasAcroFormFields = fieldDicts.length > 0;

  const sigFlags = numberFromPdf(acroFormDict.get(PDFName.of("SigFlags")), 0);
  if (sigFlags > 0) info.hasDigitalSignatures = true;

  const pushFormFonts = (drDict) => {
    const fontDict = safeGetPdfDict(drDict?.get(PDFName.of("Font")), context);
    if (!(fontDict instanceof PDFDict)) return;
    for (const [, fontValue] of fontDict.entries()) {
      const fontRef = toRef(context, fontValue);
      if (fontRef) info.formFontRefKeys.add(refKey(fontRef));
    }
  };

  pushFormFonts(acroFormDict.get(PDFName.of("DR")));

  for (const fieldDict of fieldDicts) {
    const fieldType = nameToString(fieldDict.get(PDFName.of("FT")));
    if (fieldType === "Sig") info.hasDigitalSignatures = true;

    const widgetSubtype = nameToString(fieldDict.get(PDFName.of("Subtype")));
    if (widgetSubtype === "Sig") info.hasDigitalSignatures = true;

    pushFormFonts(fieldDict.get(PDFName.of("DR")));

    const apDict = safeGetPdfDict(fieldDict.get(PDFName.of("AP")), context);
    if (apDict) {
      for (const [, apValue] of apDict.entries()) {
        if (apValue instanceof PDFRef) {
          info.appearanceRefs.add(refKey(apValue));
        }
        const apSub = safeGetPdfDict(apValue, context);
        if (apSub instanceof PDFDict) {
          for (const [, stateValue] of apSub.entries()) {
            const apRef = toRef(context, stateValue);
            if (apRef) info.appearanceRefs.add(refKey(apRef));
          }
        }
      }
    }

    const vDict = safeGetPdfDict(fieldDict.get(PDFName.of("V")), context);
    if (vDict instanceof PDFDict) {
      const byteRange = safeGetPdfArray(vDict.get(PDFName.of("ByteRange")), context);
      if (byteRange && byteRange.size() >= 4) {
        const ranges = [];
        for (let i = 0; i + 1 < byteRange.size(); i += 2) {
          const start = numberFromPdf(byteRange.get(i), -1);
          const length = numberFromPdf(byteRange.get(i + 1), -1);
          if (start >= 0 && length > 0) {
            ranges.push([start, start + length]);
          }
        }
        if (ranges.length > 0) info.signatureByteRanges.push(ranges);
      }
    }
  }

  return info;
}

function countEofMarkers(sourceBuffer) {
  if (!sourceBuffer || sourceBuffer.length === 0) return 0;
  const marker = Buffer.from("%%EOF", "ascii");
  let count = 0;
  let index = 0;
  while (index >= 0 && index < sourceBuffer.length) {
    index = sourceBuffer.indexOf(marker, index);
    if (index < 0) break;
    count += 1;
    index += marker.length;
  }
  return count;
}

function collectObjectRefsRecursive(value, outRefs, visitedObjects = new Set()) {
  if (!value) return;

  if (value instanceof PDFRef) {
    outRefs.push(value);
    return;
  }

  if (visitedObjects.has(value)) return;
  if (typeof value === "object") visitedObjects.add(value);

  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i += 1) {
      collectObjectRefsRecursive(value.get(i), outRefs, visitedObjects);
    }
    return;
  }

  if (value instanceof PDFDict) {
    for (const [, dictValue] of value.entries()) {
      collectObjectRefsRecursive(dictValue, outRefs, visitedObjects);
    }
    return;
  }

  if (value instanceof PDFRawStream) {
    collectObjectRefsRecursive(value.dict, outRefs, visitedObjects);
  }
}

function buildObjectGraph(context, rootRef) {
  const nodes = new Map();
  const reverse = new Map();

  for (const [ref, object] of context.enumerateIndirectObjects()) {
    const key = refKey(ref);
    const referencedRefs = [];
    collectObjectRefsRecursive(object, referencedRefs);
    const uniqueRefs = [...new Set(referencedRefs.map((child) => refKey(child)).filter(Boolean))];

    const streamLength =
      object instanceof PDFRawStream
        ? (typeof object.getContentsSize === "function"
            ? object.getContentsSize()
            : object.getContents().length)
        : 0;

    const node = {
      key,
      ref,
      type:
        object instanceof PDFRawStream
          ? "stream"
          : object instanceof PDFDict
          ? "dict"
          : object instanceof PDFArray
          ? "array"
          : "primitive",
      byteSize: getObjectSize(object),
      streamLength: Number.isFinite(streamLength) ? streamLength : 0,
      references: uniqueRefs,
    };
    nodes.set(key, node);

    for (const childKey of uniqueRefs) {
      if (!reverse.has(childKey)) reverse.set(childKey, new Set());
      reverse.get(childKey).add(key);
    }
  }

  const reachable = collectReachableRefs(context, rootRef ? [rootRef] : []);
  const deadObjectKeys = [];
  for (const key of nodes.keys()) {
    if (!reachable.has(key)) deadObjectKeys.push(key);
  }

  return {
    nodes,
    reverse,
    reachable,
    deadObjectKeys,
  };
}

function collectResourcesChain(context, node) {
  const resources = [];
  let cursor = node;
  const guard = new Set();

  while (cursor && !guard.has(cursor)) {
    guard.add(cursor);
    const resourceDict = safeGetPdfDict(cursor.get(PDFName.of("Resources")), context);
    if (resourceDict) resources.push(resourceDict);
    cursor = safeGetPdfDict(cursor.get(PDFName.of("Parent")), context);
  }

  return resources.reverse();
}

function mergeResourceDicts(context, resourceChain) {
  const merged = {
    XObject: null,
    Font: null,
    Pattern: null,
    ExtGState: null,
  };

  const mergeNamedDict = (key) => {
    const out = new Map();
    for (const dict of resourceChain) {
      const sub = safeGetPdfDict(dict.get(PDFName.of(key)), context);
      if (!(sub instanceof PDFDict)) continue;
      for (const [name, value] of sub.entries()) {
        out.set(nameToString(name), value);
      }
    }
    return out;
  };

  merged.XObject = mergeNamedDict("XObject");
  merged.Font = mergeNamedDict("Font");
  merged.Pattern = mergeNamedDict("Pattern");
  merged.ExtGState = mergeNamedDict("ExtGState");
  return merged;
}

function registerPageFonts(context, mergedResources, pageIndex, fontMap) {
  if (!mergedResources?.Font) return;
  for (const [fontName, fontValue] of mergedResources.Font.entries()) {
    const fontRef = toRef(context, fontValue);
    if (!fontRef) continue;
    const fontDict = lookupObject(context, fontRef);
    if (!(fontDict instanceof PDFDict)) continue;

    const fontEntry = ensureFontEntry(fontMap, fontRef, fontDict);
    fontEntry.usages.push({ pageIndex, fontName, scope: "page" });
  }
}

function scanImageRoleSensitivity(context, imageMap, objectGraph) {
  const type3Parents = new Set();
  const patternParents = new Set();
  const smaskSources = new Set();

  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFDict) && !(object instanceof PDFRawStream)) continue;
    const dict = object instanceof PDFRawStream ? object.dict : object;
    const refId = refKey(ref);

    const subtype = nameToString(dict.get(PDFName.of("Subtype")));
    const type = nameToString(dict.get(PDFName.of("Type")));
    if (subtype === "Type3") type3Parents.add(refId);
    if (type === "Pattern" || dict.has(PDFName.of("PatternType"))) patternParents.add(refId);

    const smaskRef = toRef(context, dict.get(PDFName.of("SMask")));
    if (smaskRef) smaskSources.add(refKey(smaskRef));
  }

  for (const image of imageMap.values()) {
    const imageKey = image.key;
    image.smaskSource = smaskSources.has(imageKey);

    const reverseRefs = objectGraph.reverse.get(imageKey);
    if (!reverseRefs || reverseRefs.size === 0) continue;

    for (const parentKey of reverseRefs) {
      if (type3Parents.has(parentKey) || patternParents.has(parentKey)) {
        image.roleSensitive = true;
        break;
      }
    }
  }
}

function traverseContentStream({
  context,
  streamRef,
  streamObject,
  resources,
  ctm,
  graphicsStack,
  pageIndex,
  imageMap,
  fontMap,
  visitedForms,
  usageScope,
}) {
  const streamBuffer = decodeContentStreamBuffer(streamObject);
  if (!streamBuffer || streamBuffer.length === 0) return;

  const tokens = tokenizeContentStream(streamBuffer.toString("latin1"));
  const operands = [];
  let currentCtm = ctm.slice();
  const stack = graphicsStack.map((entry) => entry.slice());

  const getXObject = (name) => {
    const raw = resources?.XObject?.get(name);
    if (!raw) return { ref: null, object: null };
    const ref = toRef(context, raw);
    const object = lookupObject(context, ref || raw);
    return { ref, object };
  };

  const getFont = (name) => {
    const raw = resources?.Font?.get(name);
    if (!raw) return { ref: null, object: null };
    const ref = toRef(context, raw);
    const object = lookupObject(context, ref || raw);
    return { ref, object };
  };

  for (const token of tokens) {
    if (token.type === "word") {
      const numericValue = toNumericToken(token.value);
      if (numericValue !== null) {
        operands.push({ type: "number", value: numericValue });
        continue;
      }

      const operator = token.value;

      if (operator === "q") {
        stack.push(currentCtm.slice());
        operands.length = 0;
        continue;
      }

      if (operator === "Q") {
        currentCtm = stack.length > 0 ? stack.pop() : [1, 0, 0, 1, 0, 0];
        operands.length = 0;
        continue;
      }

      if (operator === "cm") {
        if (operands.length >= 6) {
          const matrixValues = operands.slice(-6).map((entry) => Number(entry.value) || 0);
          currentCtm = multiplyAffine(currentCtm, matrixValues);
        }
        operands.length = 0;
        continue;
      }

      if (operator === "Tf") {
        if (operands.length >= 2) {
          const fontOperand = operands[operands.length - 2];
          if (fontOperand?.type === "name") {
            const fontName = nameToString(fontOperand.value);
            const { ref, object } = getFont(fontName);
            if (ref && object instanceof PDFDict) {
              const entry = ensureFontEntry(fontMap, ref, object);
              entry.usages.push({ pageIndex, fontName, scope: usageScope || "content" });
            }
          }
        }
        operands.length = 0;
        continue;
      }

      if (operator === "Do") {
        const imageNameToken = operands[operands.length - 1];
        if (imageNameToken?.type === "name") {
          const xObjectName = nameToString(imageNameToken.value);
          const { ref, object } = getXObject(xObjectName);

          if (object instanceof PDFRawStream) {
            const subtype = nameToString(object.dict.get(PDFName.of("Subtype")));
            if (subtype === "Image" && ref) {
              const imageEntry = ensureImageEntry(imageMap, ref, object);
              const imageWidthPx = Math.max(1, imageEntry.width || 1);
              const imageHeightPx = Math.max(1, imageEntry.height || 1);

              const geometry = estimateRenderedExtentPts(
                currentCtm,
                imageWidthPx,
                imageHeightPx
              );

              const effectiveDpiX = imageWidthPx / (geometry.renderedWidthPts / 72);
              const effectiveDpiY = imageHeightPx / (geometry.renderedHeightPts / 72);
              const effectiveDpi = Math.max(effectiveDpiX, effectiveDpiY);

              imageEntry.maxEffectiveDpi = Math.max(
                imageEntry.maxEffectiveDpi,
                Number.isFinite(effectiveDpi) ? effectiveDpi : 0
              );
              imageEntry.minEffectiveDpi = Math.min(
                imageEntry.minEffectiveDpi,
                Number.isFinite(effectiveDpi) ? effectiveDpi : Number.POSITIVE_INFINITY
              );

              imageEntry.usages.push({
                pageIndex,
                xObjectName,
                fromContent: usageScope !== "pattern" && usageScope !== "type3",
                usageScope: usageScope || "content",
                drawCount: 1,
                renderedWidthPts: geometry.renderedWidthPts,
                renderedHeightPts: geometry.renderedHeightPts,
                effectiveDpi,
                ctm: currentCtm.slice(),
              });
            } else if (subtype === "Form") {
              const formRef = ref || context.getObjectRef(object);
              const formKey = formRef ? refKey(formRef) : `${pageIndex}:${xObjectName}`;
              const stackKey = `${formKey}|${currentCtm.join(",")}`;
              if (visitedForms.has(stackKey)) {
                operands.length = 0;
                continue;
              }
              visitedForms.add(stackKey);

              const formDict = object.dict;
              const formMatrixArray = safeGetPdfArray(formDict.get(PDFName.of("Matrix")), context);
              let formMatrix = [1, 0, 0, 1, 0, 0];
              if (formMatrixArray && formMatrixArray.size() >= 6) {
                formMatrix = [
                  numberFromPdf(formMatrixArray.get(0), 1),
                  numberFromPdf(formMatrixArray.get(1), 0),
                  numberFromPdf(formMatrixArray.get(2), 0),
                  numberFromPdf(formMatrixArray.get(3), 1),
                  numberFromPdf(formMatrixArray.get(4), 0),
                  numberFromPdf(formMatrixArray.get(5), 0),
                ];
              }

              const formResourcesDict = safeGetPdfDict(formDict.get(PDFName.of("Resources")), context);
              const childResources = formResourcesDict
                ? mergeResourceDicts(context, [formResourcesDict])
                : resources;

              traverseContentStream({
                context,
                streamRef: formRef,
                streamObject: object,
                resources: childResources,
                ctm: multiplyAffine(currentCtm, formMatrix),
                graphicsStack: stack,
                pageIndex,
                imageMap,
                fontMap,
                visitedForms,
                usageScope,
              });
            }
          }
        }
        operands.length = 0;
        continue;
      }

      operands.length = 0;
      continue;
    }

    if (token.type === "name") {
      operands.push({ type: "name", value: token.value });
      continue;
    }

    operands.push({ type: token.type, value: token.value });
  }
}

function gatherImageFontUsageAcrossPages(pdfDoc, context, imageMap, fontMap) {
  const pages = pdfDoc.getPages();
  const pageContentRefs = [];
  const contentRefMap = new Map();
  const thumbnailRefMap = new Map();

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
    const page = pages[pageIndex];
    const pageNode = page.node;

    const pageContentRefsForNode = collectContentRefsForPage(context, pageNode);
    pageContentRefs[pageIndex] = pageContentRefsForNode;

    for (const contentRef of pageContentRefsForNode) {
      contentRefMap.set(refKey(contentRef), contentRef);
      const streamObject = lookupObject(context, contentRef);
      if (!(streamObject instanceof PDFRawStream)) continue;

      const resourceChain = collectResourcesChain(context, pageNode);
      const mergedResources = mergeResourceDicts(context, resourceChain);
      registerPageFonts(context, mergedResources, pageIndex, fontMap);

      traverseContentStream({
        context,
        streamRef: contentRef,
        streamObject,
        resources: mergedResources,
        ctm: [1, 0, 0, 1, 0, 0],
        graphicsStack: [],
        pageIndex,
        imageMap,
        fontMap,
        visitedForms: new Set(),
        usageScope: "content",
      });
    }

    const annots = safeGetPdfArray(pageNode.get(PDFName.of("Annots")), context);
    if (annots) {
      for (let i = 0; i < annots.size(); i += 1) {
        const annotDict = safeGetPdfDict(annots.get(i), context);
        if (!(annotDict instanceof PDFDict)) continue;

        const subtype = nameToString(annotDict.get(PDFName.of("Subtype")));
        if (subtype === "Sig") {
          // signature safety is handled globally; no-op here.
        }

        const apDict = safeGetPdfDict(annotDict.get(PDFName.of("AP")), context);
        if (!(apDict instanceof PDFDict)) continue;

        for (const [, apValue] of apDict.entries()) {
          const apStateDict = safeGetPdfDict(apValue, context);
          if (apStateDict instanceof PDFDict) {
            for (const [, stateValue] of apStateDict.entries()) {
              const appearanceRef = toRef(context, stateValue);
              const appearanceStream = lookupObject(context, appearanceRef || stateValue);
              if (!(appearanceStream instanceof PDFRawStream)) continue;

              const apResources = safeGetPdfDict(
                appearanceStream.dict.get(PDFName.of("Resources")),
                context
              );
              const mergedResources = apResources
                ? mergeResourceDicts(context, [apResources])
                : mergeResourceDicts(context, collectResourcesChain(context, pageNode));

              traverseContentStream({
                context,
                streamRef: appearanceRef,
                streamObject: appearanceStream,
                resources: mergedResources,
                ctm: [1, 0, 0, 1, 0, 0],
                graphicsStack: [],
                pageIndex,
                imageMap,
                fontMap,
                visitedForms: new Set(),
                usageScope: "appearance",
              });
            }
          } else {
            const appearanceRef = toRef(context, apValue);
            const appearanceStream = lookupObject(context, appearanceRef || apValue);
            if (!(appearanceStream instanceof PDFRawStream)) continue;

            const apResources = safeGetPdfDict(
              appearanceStream.dict.get(PDFName.of("Resources")),
              context
            );
            const mergedResources = apResources
              ? mergeResourceDicts(context, [apResources])
              : mergeResourceDicts(context, collectResourcesChain(context, pageNode));

            traverseContentStream({
              context,
              streamRef: appearanceRef,
              streamObject: appearanceStream,
              resources: mergedResources,
              ctm: [1, 0, 0, 1, 0, 0],
              graphicsStack: [],
              pageIndex,
              imageMap,
              fontMap,
              visitedForms: new Set(),
              usageScope: "appearance",
            });
          }
        }
      }
    }

    const thumbRef = toRef(context, pageNode.get(PDFName.of("Thumb")));
    if (thumbRef) thumbnailRefMap.set(refKey(thumbRef), thumbRef);
  }

  return {
    contentRefs: [...contentRefMap.values()],
    pageContentRefs,
    thumbnailRefs: [...thumbnailRefMap.values()],
  };
}

function collectMetadataRefs(context, pdfDoc) {
  const metadataRefMap = new Map();
  const catalogMetadataRef = toRef(context, pdfDoc.catalog.get(PDFName.of("Metadata")));
  if (catalogMetadataRef) metadataRefMap.set(refKey(catalogMetadataRef), catalogMetadataRef);

  if (context.trailerInfo?.Info instanceof PDFRef) {
    metadataRefMap.set(refKey(context.trailerInfo.Info), context.trailerInfo.Info);
  }

  const pieceInfoRef = toRef(context, pdfDoc.catalog.get(PDFName.of("PieceInfo")));
  if (pieceInfoRef) metadataRefMap.set(refKey(pieceInfoRef), pieceInfoRef);

  return [...metadataRefMap.values()];
}

function summarizeObjectTypes(objects) {
  const totals = {
    image: 0,
    font: 0,
    "content-stream": 0,
    metadata: 0,
    other: 0,
  };
  for (const object of objects) {
    if (!(object.type in totals)) totals.other += object.size;
    else totals[object.type] += object.size;
  }
  return totals;
}

async function parsePdfInventory(pdfDoc, sourceBuffer) {
  const context = pdfDoc.context;
  const pages = pdfDoc.getPages();

  const rootRef = context.trailerInfo?.Root instanceof PDFRef ? context.trailerInfo.Root : null;
  const objectGraph = buildObjectGraph(context, rootRef);

  const acroFormInfo = collectAcroFormInfo(context, pdfDoc);
  const hasEncryption = Boolean(context.trailerInfo?.Encrypt);
  const eofMarkers = countEofMarkers(sourceBuffer);
  const hasIncrementalUpdates = eofMarkers > 1;

  const safetyFlags = {
    hasDigitalSignatures: acroFormInfo.hasDigitalSignatures,
    hasAcroFormFields: acroFormInfo.hasAcroFormFields,
    hasEncryption,
    hasIncrementalUpdates,
  };

  const imageMap = new Map();
  const fontMap = new Map();

  const usage = gatherImageFontUsageAcrossPages(pdfDoc, context, imageMap, fontMap);
  const metadataRefs = collectMetadataRefs(context, pdfDoc);

  for (const font of fontMap.values()) {
    if (acroFormInfo.formFontRefKeys.has(font.key)) {
      font.isFormBound = true;
    }
  }

  scanImageRoleSensitivity(context, imageMap, objectGraph);

  for (const image of imageMap.values()) {
    if (!Number.isFinite(image.minEffectiveDpi)) image.minEffectiveDpi = image.maxEffectiveDpi || 0;
    image.maxEffectiveDpi = Number.isFinite(image.maxEffectiveDpi) ? image.maxEffectiveDpi : 0;
  }

  const imageRefKeys = new Set(imageMap.keys());
  const fontRefKeys = new Set(fontMap.keys());
  const contentRefKeys = new Set((usage.contentRefs || []).map((ref) => refKey(ref)));
  const metadataRefKeys = new Set(metadataRefs.map((ref) => refKey(ref)));

  const objects = [];
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    const key = refKey(ref);
    let type = "other";
    if (imageRefKeys.has(key)) type = "image";
    else if (fontRefKeys.has(key)) type = "font";
    else if (contentRefKeys.has(key)) type = "content-stream";
    else if (metadataRefKeys.has(key)) type = "metadata";

    objects.push({
      key,
      ref,
      type,
      size: getObjectSize(object),
    });
  }

  const totals = summarizeObjectTypes(objects);
  const priorityList = [...objects].sort((a, b) => b.size - a.size);

  return {
    sourceSize: sourceBuffer.length,
    pageCount: pages.length,
    objects,
    totals,
    priorityList,
    images: [...imageMap.values()],
    fonts: [...fontMap.values()],
    contentRefs: usage.contentRefs,
    pageContentRefs: usage.pageContentRefs,
    metadataRefs,
    thumbnailRefs: usage.thumbnailRefs,
    objectGraph,
    safetyFlags,
    signatureByteRanges: acroFormInfo.signatureByteRanges,
    formFontRefKeys: acroFormInfo.formFontRefKeys,
    appearanceRefs: [...acroFormInfo.appearanceRefs],
  };
}

module.exports = {
  parsePdfInventory,
  tokenizeContentStream,
  toNumericToken,
};
