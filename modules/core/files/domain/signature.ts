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

/** True when the bytes carry the signature of the declared content type. */
export function checkSignature(bytes: Uint8Array, contentType: string): boolean {
  if (contentType === "application/pdf") {
    return containsPdfMagic(bytes);
  }
  return false;
}
