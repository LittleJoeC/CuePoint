// Compatibility boundary for the inherited NetworkDevice artwork extension lookup.
// The qualified Node runtime supports synchronous require() of this ESM package.
// Keep the literal CommonJS import visible to the packaging closure audit.
const { fileTypeFromBuffer } = require('file-type') as {
  fileTypeFromBuffer: (bytes: Uint8Array) => Promise<{ ext: string } | undefined>;
};
if (typeof fileTypeFromBuffer !== 'function') {
  throw new Error('Incompatible file-type runtime');
}

// Preserve file-type 16.5.4's bounded Illustrator extension classification.
// Source of the compatibility behavior: sindresorhus/file-type v16.5.4,
// core.js, MIT. This only labels bytes; it does not parse or validate a PDF.
const ILLUSTRATOR_OFFSET = 1350;
const ILLUSTRATOR_SCAN_BYTES = 10 * 1024 * 1024;

/** Return a filename extension, never an image validation or authorization result. */
export async function detectArtworkExtension(bytes: unknown): Promise<string | undefined> {
  if (!Buffer.isBuffer(bytes) || bytes.length < 2) return undefined;
  try {
    const detected = await fileTypeFromBuffer(bytes);
    if (detected?.ext === 'pdf' && bytes.subarray(0, 4).toString('ascii') === '%PDF' &&
        bytes.subarray(ILLUSTRATOR_OFFSET, ILLUSTRATOR_OFFSET + ILLUSTRATOR_SCAN_BYTES)
          .includes('AIPrivateData')) return 'ai';
    return detected?.ext;
  } catch {
    // A malformed individual record must not abort source registration or
    // artwork export. Preserve the inherited unknown/extensionless behavior.
    return undefined;
  }
}
