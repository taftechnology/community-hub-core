export const SIGNATURE_WINDOW_BYTES = 1024;

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"

function containsPdfMagic(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, SIGNATURE_WINDOW_BYTES) - PDF_MAGIC.length;
  for (let start = 0; start <= limit; start += 1) {
    let match = true;
    for (let i = 0; i < PDF_MAGIC.length; i += 1) {
      if (bytes[start + i] !== PDF_MAGIC[i]) {
        match = false;
        break;
      }
    }
    if (match) {
      return true;
    }
  }
  return false;
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

function startsWith(bytes: Uint8Array, magic: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + magic.length) {
    return false;
  }
  return magic.every((value, i) => bytes[offset + i] === value);
}

/** "RIFF", four size bytes, then "WEBP". */
function isWebp(bytes: Uint8Array): boolean {
  return (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  );
}

/** True when the bytes carry the signature of the declared content type. */
export function checkSignature(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === "application/pdf") {
    return containsPdfMagic(bytes);
  }
  // An image must start with its signature: unlike a PDF, nothing may come before it.
  if (contentType === "image/png") {
    return startsWith(bytes, PNG_MAGIC);
  }
  if (contentType === "image/jpeg") {
    return startsWith(bytes, JPEG_MAGIC);
  }
  if (contentType === "image/webp") {
    return isWebp(bytes);
  }
  return false;
}
