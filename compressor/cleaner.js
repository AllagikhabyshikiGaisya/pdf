"use strict";

const crypto = require("crypto");
const zlib = require("zlib");
const {
  PDFArray,
  PDFDict,
  PDFName,
  PDFRawStream,
  PDFRef,
  decodePDFRawStream,
} = require("pdf-lib");
const {
  collectReachableRefs,
  getObjectSize,
  nameToString,
  refKey,
  toRef,
} = require("./utils");

let sharpLoader = undefined;
function getSharp() {
  if (sharpLoader !== undefined) return sharpLoader;
  try {
    sharpLoader = require("sharp");
  } catch (error) {
    sharpLoader = null;
  }
  return sharpLoader;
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

function clearDocumentMetadata(pdfDoc) {
  try {
    pdfDoc.setTitle("");
    pdfDoc.setAuthor("");
    pdfDoc.setSubject("");
    pdfDoc.setKeywords([]);
    pdfDoc.setProducer("");
    pdfDoc.setCreator("");
    pdfDoc.setLanguage("");
  } catch (error) {
    // Best effort only.
  }
}

function decodeStreamBytes(streamObject) {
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

function hashBuffer(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function serializePdfValue(value, seen = new Set()) {
  if (value === null || value === undefined) return "null";

  if (value instanceof PDFRef) {
    return `ref:${refKey(value)}`;
  }

  if (value instanceof PDFName) {
    return `name:${nameToString(value)}`;
  }

  if (value instanceof PDFArray) {
    if (seen.has(value)) return "array:[circular]";
    seen.add(value);
    const items = [];
    for (let i = 0; i < value.size(); i += 1) {
      items.push(serializePdfValue(value.get(i), seen));
    }
    seen.delete(value);
    return `array:[${items.join(",")}]`;
  }

  if (value instanceof PDFDict) {
    if (seen.has(value)) return "dict:{circular}";
    seen.add(value);
    const entries = [];
    for (const [key, entryValue] of value.entries()) {
      const normalizedKey = nameToString(key) || String(key);
      entries.push(`${normalizedKey}:${serializePdfValue(entryValue, seen)}`);
    }
    entries.sort();
    seen.delete(value);
    return `dict:{${entries.join("|")}}`;
  }

  if (value instanceof PDFRawStream) {
    return `stream:${serializePdfValue(value.dict, seen)}`;
  }

  if (typeof value.asNumber === "function") {
    const numeric = value.asNumber();
    if (Number.isFinite(numeric)) return `num:${numeric}`;
  }

  if (typeof value.decodeText === "function") {
    try {
      return `text:${value.decodeText()}`;
    } catch (error) {
      // fall through
    }
  }

  if (typeof value.value === "string" || typeof value.value === "number") {
    return `value:${String(value.value)}`;
  }

  if (typeof value === "string") return `str:${value}`;
  if (typeof value === "number") return `num:${value}`;
  if (typeof value === "boolean") return `bool:${value}`;

  return `raw:${String(value)}`;
}

function rewriteRefsInValue(value, canonicalRefMap) {
  if (!value) return value;

  if (value instanceof PDFRef) {
    const replacement = canonicalRefMap.get(refKey(value));
    return replacement || value;
  }

  if (value instanceof PDFArray) {
    for (let i = 0; i < value.size(); i += 1) {
      const current = value.get(i);
      const rewritten = rewriteRefsInValue(current, canonicalRefMap);
      if (rewritten !== current) {
        value.set(i, rewritten);
      }
    }
    return value;
  }

  if (value instanceof PDFDict) {
    for (const [key, dictValue] of value.entries()) {
      const rewritten = rewriteRefsInValue(dictValue, canonicalRefMap);
      if (rewritten !== dictValue) {
        value.set(key, rewritten);
      }
    }
    return value;
  }

  if (value?.dict instanceof PDFDict) {
    rewriteRefsInValue(value.dict, canonicalRefMap);
    return value;
  }

  return value;
}

function shouldHashAsResource(dict) {
  if (!(dict instanceof PDFDict)) return false;
  const type = nameToString(dict.get(PDFName.of("Type")));
  const subtype = nameToString(dict.get(PDFName.of("Subtype")));
  if (subtype === "Image") return true;
  if (type === "Font" || subtype.includes("Font")) return true;
  if (type === "Filespec") return true;
  if (subtype === "XML") return true;
  return true;
}

function streamContentHash(streamObject) {
  const decodedBytes = decodeStreamBytes(streamObject);
  if (!decodedBytes) return null;

  const dictEntries = [];
  const ignored = new Set(["Length", "Filter", "DecodeParms"]);
  for (const [key, value] of streamObject.dict.entries()) {
    const name = nameToString(key);
    if (ignored.has(name)) continue;
    dictEntries.push(`${name}:${serializePdfValue(value)}`);
  }
  dictEntries.sort();

  const signature = `${dictEntries.join("|")}|payload:${hashBuffer(decodedBytes)}`;
  return hashBuffer(Buffer.from(signature, "utf8"));
}

function nonStreamContentHash(object) {
  const canonical = serializePdfValue(object);
  return hashBuffer(Buffer.from(canonical, "utf8"));
}

function removeUnreferencedObjects(context) {
  const roots = [];
  if (context.trailerInfo?.Root instanceof PDFRef) roots.push(context.trailerInfo.Root);

  const reachable = collectReachableRefs(context, roots);
  let removedCount = 0;
  let removedBytesEstimate = 0;

  for (const [ref, object] of context.enumerateIndirectObjects()) {
    const key = refKey(ref);
    if (reachable.has(key)) continue;
    removedCount += 1;
    removedBytesEstimate += getObjectSize(object);
    context.delete(ref);
  }

  return { removedCount, removedBytesEstimate };
}

async function deduplicateSharedResources(pdfDoc, inventory = {}) {
  const context = pdfDoc.context;
  const stats = {
    duplicatesRemoved: 0,
    bytesFreedEstimate: 0,
    imageDuplicatesRemoved: 0,
    fontDuplicatesRemoved: 0,
    otherDuplicatesRemoved: 0,
  };

  const imageRefKeys = new Set((inventory.images || []).map((image) => image.key));
  const fontRefKeys = new Set((inventory.fonts || []).map((font) => font.key));
  const canonicalByHash = new Map();
  const duplicateMap = new Map();
  const duplicateObjects = [];

  for (const [ref, object] of context.enumerateIndirectObjects()) {
    const key = refKey(ref);
    if (!key) continue;

    let contentHash;
    if (object instanceof PDFRawStream) {
      if (!shouldHashAsResource(object.dict)) continue;
      contentHash = streamContentHash(object);
    } else {
      contentHash = nonStreamContentHash(object);
    }

    if (!contentHash) continue;

    const canonicalRef = canonicalByHash.get(contentHash);
    if (!canonicalRef) {
      canonicalByHash.set(contentHash, ref);
      continue;
    }

    duplicateMap.set(key, canonicalRef);
    duplicateObjects.push({ ref, object, key });
  }

  if (duplicateMap.size === 0) {
    return stats;
  }

  for (const [, object] of context.enumerateIndirectObjects()) {
    rewriteRefsInValue(object, duplicateMap);
  }

  for (const duplicate of duplicateObjects) {
    const duplicateSize = getObjectSize(duplicate.object);
    context.delete(duplicate.ref);

    stats.duplicatesRemoved += 1;
    stats.bytesFreedEstimate += duplicateSize;
    if (imageRefKeys.has(duplicate.key)) stats.imageDuplicatesRemoved += 1;
    else if (fontRefKeys.has(duplicate.key)) stats.fontDuplicatesRemoved += 1;
    else stats.otherDuplicatesRemoved += 1;
  }

  return stats;
}

async function decodeImageForHash(sharp, streamObject) {
  if (!(streamObject instanceof PDFRawStream)) return null;
  const subtype = nameToString(streamObject.dict.get(PDFName.of("Subtype")));
  if (subtype !== "Image") return null;

  const encoded = Buffer.from(streamObject.getContents());
  if (!encoded || encoded.length === 0) return null;

  try {
    const raw = await sharp(encoded, {
      failOnError: false,
      limitInputPixels: false,
    })
      .resize({
        width: 9,
        height: 8,
        fit: "fill",
        kernel: "lanczos3",
      })
      .removeAlpha()
      .toColourspace("srgb")
      .raw()
      .toBuffer({ resolveWithObject: true });

    const channels = Math.max(1, raw.info.channels || 3);
    const gray = new Float32Array(raw.info.width * raw.info.height);
    for (let i = 0; i < gray.length; i += 1) {
      const offset = i * channels;
      const r = raw.data[offset] || 0;
      const g = raw.data[offset + 1] || r;
      const b = raw.data[offset + 2] || r;
      gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }

    let hash = 0n;
    let bitIndex = 0n;
    for (let y = 0; y < 8; y += 1) {
      const rowOffset = y * 9;
      for (let x = 0; x < 8; x += 1) {
        const left = gray[rowOffset + x];
        const right = gray[rowOffset + x + 1];
        if (left > right) {
          hash |= 1n << bitIndex;
        }
        bitIndex += 1n;
      }
    }

    const width = Number(streamObject.dict.get(PDFName.of("Width"))?.asNumber?.() || 0);
    const height = Number(streamObject.dict.get(PDFName.of("Height"))?.asNumber?.() || 0);

    return {
      dhash: hash,
      pixels: Math.max(0, width * height),
    };
  } catch (error) {
    return null;
  }
}

function hammingDistance64(a, b) {
  let x = BigInt(a) ^ BigInt(b);
  let distance = 0;
  while (x > 0n) {
    x &= x - 1n;
    distance += 1;
  }
  return distance;
}

async function deduplicateNearDuplicateImages(pdfDoc) {
  const sharp = getSharp();
  const context = pdfDoc.context;
  const stats = {
    nearDuplicateGroups: 0,
    nearDuplicateRewrites: 0,
  };

  if (!sharp) return stats;

  const images = [];
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;
    const subtype = nameToString(object.dict.get(PDFName.of("Subtype")));
    if (subtype !== "Image") continue;

    const hashInfo = await decodeImageForHash(sharp, object);
    if (!hashInfo) continue;

    images.push({
      ref,
      key: refKey(ref),
      object,
      dhash: hashInfo.dhash,
      pixels: hashInfo.pixels,
    });
  }

  const canonicalMap = new Map();

  for (let i = 0; i < images.length; i += 1) {
    const current = images[i];
    let canonical = current;

    for (let j = 0; j < i; j += 1) {
      const candidate = images[j];
      const distance = hammingDistance64(current.dhash, candidate.dhash);
      if (distance <= 4) {
        if (candidate.pixels >= canonical.pixels) {
          canonical = candidate;
        }
      }
    }

    if (canonical.key !== current.key) {
      canonicalMap.set(current.key, canonical.ref);
    }
  }

  if (canonicalMap.size === 0) return stats;

  for (const [, object] of context.enumerateIndirectObjects()) {
    rewriteRefsInValue(object, canonicalMap);
  }

  const groupedCanonical = new Set(canonicalMap.values());
  stats.nearDuplicateGroups = groupedCanonical.size;

  for (const [duplicateKey] of canonicalMap.entries()) {
    for (const [ref] of context.enumerateIndirectObjects()) {
      if (refKey(ref) === duplicateKey) {
        context.delete(ref);
        stats.nearDuplicateRewrites += 1;
        break;
      }
    }
  }

  return stats;
}

function normalizeContentWhitespace(content) {
  if (!content || content.length === 0) return content;

  let out = "";
  let inString = false;
  let escape = false;
  let whitespacePending = false;

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === "\\") {
        escape = true;
      } else if (ch === ")") {
        inString = false;
      }
      continue;
    }

    if (ch === "(") {
      if (whitespacePending && out.length > 0 && out[out.length - 1] !== " ") out += " ";
      whitespacePending = false;
      inString = true;
      out += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      whitespacePending = true;
      continue;
    }

    if (whitespacePending && out.length > 0 && out[out.length - 1] !== " ") {
      out += " ";
    }
    whitespacePending = false;
    out += ch;
  }

  return out.trim();
}

function normalizeContentStreams(pdfDoc) {
  const context = pdfDoc.context;
  let normalizedCount = 0;

  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (!(object instanceof PDFRawStream)) continue;

    const type = nameToString(object.dict.get(PDFName.of("Type")));
    const subtype = nameToString(object.dict.get(PDFName.of("Subtype")));
    const isImage = subtype === "Image";
    const isContentLike = type === "Page" || (!isImage && object.dict.has(PDFName.of("Length")));
    if (!isContentLike || isImage) continue;

    const decoded = decodeStreamBytes(object);
    if (!decoded || decoded.length === 0) continue;

    const normalized = normalizeContentWhitespace(decoded.toString("latin1"));
    if (!normalized || normalized.length === 0) continue;

    const normalizedBytes = Buffer.from(normalized, "latin1");
    if (normalizedBytes.length >= decoded.length) continue;

    const compressed = zlib.deflateSync(normalizedBytes, {
      level: zlib.constants.Z_BEST_COMPRESSION,
    });

    const dict = object.dict.clone(context);
    dict.delete(PDFName.of("Length"));
    dict.delete(PDFName.of("DecodeParms"));
    dict.set(PDFName.of("Filter"), PDFName.of("FlateDecode"));

    const replacement = PDFRawStream.of(dict, Uint8Array.from(compressed));
    context.assign(ref, replacement);
    normalizedCount += 1;
  }

  return normalizedCount;
}

function removeEmptyStructures(pdfDoc) {
  let removed = 0;

  for (const page of pdfDoc.getPages()) {
    const annots = page.node.get(PDFName.of("Annots"));
    if (annots instanceof PDFArray && annots.size() === 0) {
      page.node.delete(PDFName.of("Annots"));
      removed += 1;
    }
  }

  const catalog = pdfDoc.catalog;
  const outputIntents = catalog.get(PDFName.of("OutputIntents"));
  if (outputIntents instanceof PDFArray && outputIntents.size() === 0) {
    catalog.delete(PDFName.of("OutputIntents"));
    removed += 1;
  }

  const ocProps = catalog.get(PDFName.of("OCProperties"));
  if (ocProps instanceof PDFDict && ocProps.size() === 0) {
    catalog.delete(PDFName.of("OCProperties"));
    removed += 1;
  }

  const structTree = catalog.get(PDFName.of("StructTreeRoot"));
  if (structTree instanceof PDFDict && structTree.size() === 0) {
    catalog.delete(PDFName.of("StructTreeRoot"));
    removed += 1;
  }

  return removed;
}

async function cleanPdfDocument(pdfDoc, inventory, options = {}) {
  const context = pdfDoc.context;
  const stats = {
    metadataRemoved: 0,
    thumbnailsRemoved: 0,
    deadObjectsRemoved: 0,
    bytesFreedEstimate: 0,
    normalizedContentStreams: 0,
    emptyStructuresRemoved: 0,
    nearDuplicateImageRewrites: 0,
  };

  clearDocumentMetadata(pdfDoc);

  const catalogMetadataRef = toRef(context, pdfDoc.catalog.get(PDFName.of("Metadata")));
  if (catalogMetadataRef) {
    const metadataObject = resolveMaybeRef(context, catalogMetadataRef);
    stats.metadataRemoved += 1;
    stats.bytesFreedEstimate += getObjectSize(metadataObject);
    context.delete(catalogMetadataRef);
    pdfDoc.catalog.delete(PDFName.of("Metadata"));
  }

  if (context.trailerInfo?.Info) {
    const infoRef = context.trailerInfo.Info;
    const infoObject = resolveMaybeRef(context, infoRef);
    stats.metadataRemoved += 1;
    stats.bytesFreedEstimate += getObjectSize(infoObject);
    if (infoRef instanceof PDFRef) {
      context.delete(infoRef);
    }
    context.trailerInfo.Info = undefined;
  }

  if (pdfDoc.catalog.has(PDFName.of("PieceInfo"))) {
    pdfDoc.catalog.delete(PDFName.of("PieceInfo"));
    stats.metadataRemoved += 1;
  }

  const outputIntents = pdfDoc.catalog.get(PDFName.of("OutputIntents"));
  const keepOutputIntents = options.keepOutputIntents === true;
  if (!keepOutputIntents && outputIntents instanceof PDFArray) {
    pdfDoc.catalog.delete(PDFName.of("OutputIntents"));
    stats.metadataRemoved += 1;
  }

  for (const page of pdfDoc.getPages()) {
    const thumbRef = toRef(context, page.node.get(PDFName.of("Thumb")));
    if (!thumbRef) continue;
    const thumbObject = resolveMaybeRef(context, thumbRef);
    stats.thumbnailsRemoved += 1;
    stats.bytesFreedEstimate += getObjectSize(thumbObject);
    page.node.delete(PDFName.of("Thumb"));
    context.delete(thumbRef);
  }

  stats.emptyStructuresRemoved = removeEmptyStructures(pdfDoc);
  stats.normalizedContentStreams = normalizeContentStreams(pdfDoc);

  const unreferenced = removeUnreferencedObjects(context);
  stats.deadObjectsRemoved += unreferenced.removedCount;
  stats.bytesFreedEstimate += unreferenced.removedBytesEstimate;

  if (options.enableNearDuplicateImageDedupe !== false) {
    const near = await deduplicateNearDuplicateImages(pdfDoc);
    stats.nearDuplicateImageRewrites = near.nearDuplicateRewrites;
  }

  return stats;
}

module.exports = {
  cleanPdfDocument,
  deduplicateSharedResources,
  deduplicateNearDuplicateImages,
};
