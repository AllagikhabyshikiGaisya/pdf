"use strict";

const crypto = require("crypto");
const {
  PDFArray,
  PDFDict,
  PDFName,
  PDFRawStream,
  PDFRef,
} = require("pdf-lib");

function refKey(ref) {
  if (!ref) return "";
  if (typeof ref.tag === "string") return ref.tag;
  const objectNumber = Number(ref.objectNumber || 0);
  const generationNumber = Number(ref.generationNumber || 0);
  return `${objectNumber} ${generationNumber} R`;
}

function nameToString(name) {
  if (!name) return "";
  const raw = String(name);
  return raw.startsWith("/") ? raw.slice(1) : raw;
}

function numberFromPdf(value, fallback = 0) {
  if (value === null || value === undefined) return fallback;
  if (typeof value.asNumber === "function") {
    const numeric = value.asNumber();
    return Number.isFinite(numeric) ? numeric : fallback;
  }
  const numeric = Number(value.number ?? value.value ?? value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function hashBuffer(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.from(data);
  throw new Error("Unsupported binary payload");
}

function toRef(context, value) {
  if (!value) return null;
  if (value instanceof PDFRef) return value;

  if (
    value instanceof PDFDict ||
    value instanceof PDFArray ||
    value instanceof PDFRawStream
  ) {
    const directRef = context.getObjectRef(value);
    if (directRef) return directRef;
  }

  try {
    const lookedUp = context.lookup(value);
    if (!lookedUp) return null;
    const ref = context.getObjectRef(lookedUp);
    return ref || null;
  } catch (error) {
    return null;
  }
}

function getObjectSize(object) {
  if (!object) return 0;
  if (typeof object.sizeInBytes === "function") {
    const value = object.sizeInBytes();
    if (Number.isFinite(value)) return value;
  }
  if (object instanceof PDFRawStream && typeof object.getContentsSize === "function") {
    const size = object.getContentsSize();
    if (Number.isFinite(size)) return size;
  }
  return 0;
}

function getFilterNames(filterValue, context) {
  if (!filterValue) return [];

  let resolved = filterValue;
  if (filterValue instanceof PDFRef && context) {
    resolved = context.lookup(filterValue);
  }

  if (resolved instanceof PDFName) {
    return [nameToString(resolved)];
  }

  if (resolved instanceof PDFArray) {
    const names = [];
    for (let i = 0; i < resolved.size(); i += 1) {
      const item = resolved.get(i);
      if (item instanceof PDFRef && context) {
        const looked = context.lookup(item);
        if (looked instanceof PDFName) {
          names.push(nameToString(looked));
        }
      } else if (item instanceof PDFName) {
        names.push(nameToString(item));
      }
    }
    return names;
  }

  return [];
}

function createLimiter(concurrency = 4) {
  const safeConcurrency = Math.max(1, Number(concurrency) || 1);
  let activeCount = 0;
  const queue = [];

  const runNext = () => {
    if (activeCount >= safeConcurrency) return;
    const next = queue.shift();
    if (!next) return;

    activeCount += 1;
    Promise.resolve()
      .then(next.fn)
      .then(next.resolve, next.reject)
      .finally(() => {
        activeCount -= 1;
        runNext();
      });
  };

  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      runNext();
    });
}

function collectDirectChildRefs(object, outRefs) {
  if (!object) return;

  if (object instanceof PDFRef) {
    outRefs.push(object);
    return;
  }

  if (object instanceof PDFArray) {
    for (let i = 0; i < object.size(); i += 1) {
      collectDirectChildRefs(object.get(i), outRefs);
    }
    return;
  }

  if (object instanceof PDFDict) {
    for (const [, value] of object.entries()) {
      collectDirectChildRefs(value, outRefs);
    }
    return;
  }

  if (object.dict instanceof PDFDict) {
    collectDirectChildRefs(object.dict, outRefs);
  }
}

function collectReachableRefs(context, rootRefs) {
  const reachable = new Set();
  const queue = [];

  for (const rootRef of rootRefs || []) {
    if (rootRef instanceof PDFRef) {
      queue.push(rootRef);
    }
  }

  while (queue.length > 0) {
    const currentRef = queue.pop();
    const key = refKey(currentRef);
    if (!key || reachable.has(key)) continue;
    reachable.add(key);

    let object;
    try {
      object = context.lookup(currentRef);
    } catch (lookupError) {
      object = null;
    }
    if (!object) continue;

    const childRefs = [];
    collectDirectChildRefs(object, childRefs);
    for (const childRef of childRefs) {
      const childKey = refKey(childRef);
      if (!childKey || reachable.has(childKey)) continue;
      queue.push(childRef);
    }
  }

  return reachable;
}

function isSubsetFontName(fontName) {
  return /^[A-Z]{6}\+/.test(fontName || "");
}

module.exports = {
  clamp,
  collectReachableRefs,
  createLimiter,
  getFilterNames,
  getObjectSize,
  hashBuffer,
  isSubsetFontName,
  nameToString,
  numberFromPdf,
  refKey,
  toBuffer,
  toRef,
};
