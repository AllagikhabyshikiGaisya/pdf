"use strict";

async function writeCompressedPdf(pdfDoc, options = {}) {
  const bytes = await pdfDoc.save({
    useObjectStreams: true,
    addDefaultPage: false,
    objectsPerTick: Math.max(80, Number(options.objectsPerTick) || 120),
    updateFieldAppearances: false,
  });
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

module.exports = {
  writeCompressedPdf,
};
