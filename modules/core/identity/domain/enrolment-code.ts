const RAW_BASE32 = /^[A-Za-z2-7]+$/;
const MIN_LENGTH = 26;
const MAX_LENGTH = 128;

/**
 * Normalises an operator enrolment code:
 * - Upper-cases and removes spaces and hyphens.
 * - Refuses codes shorter than 26 or longer than 128 characters.
 * - Refuses codes with characters outside RFC 4648 base32 (A-Z, 2-7).
 * - Never strips '=' padding; input containing '=' is refused.
 */
export function normaliseEnrolmentCode(input: string): string | null {
  const stripped = input.replace(/[ -]/g, "");
  if (!RAW_BASE32.test(stripped)) {
    return null;
  }
  const uppercased = stripped.toUpperCase();
  if (uppercased.length < MIN_LENGTH || uppercased.length > MAX_LENGTH) {
    return null;
  }
  return uppercased;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ENROLMENT_CODE_BYTES = 20;

/**
 * A new operator enrolment code: 20 random bytes (160 bits), RFC 4648 Base32, 32 characters, no padding.
 * The caller supplies the byte source (the infrastructure passes `crypto.getRandomValues`), as for
 * `eightDigitsFrom`, so the encoding is testable with a fixed filler.
 */
export function newEnrolmentCode(fill: (bytes: Uint8Array) => void): string {
  const bytes = new Uint8Array(ENROLMENT_CODE_BYTES);
  fill(bytes);
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  return out;
}
