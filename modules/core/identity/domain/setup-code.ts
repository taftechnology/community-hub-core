import { randomBytes } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const RAW_BASE32 = /^[A-Za-z2-7]+$/;
const SETUP_CODE_LENGTH = 16;

/**
 * Generates a single 16-character RFC 4648 base32 set-up code (80 bits) using randomBytes.
 */
export function generateSetupCode(): string {
  const bytes = randomBytes(SETUP_CODE_LENGTH);
  let code = "";
  for (const byte of bytes) {
    code += BASE32_ALPHABET.charAt(byte & 0x1f);
  }
  return code;
}

/**
 * Normalises a user-supplied set-up code:
 * - Strips ASCII spaces and hyphens.
 * - Accepts only 16 RFC 4648 base32 characters (A-Z, 2-7, case-insensitive).
 * - Returns the upper-case 16-character code, or null if invalid.
 */
export function normaliseSetupCode(input: string): string | null {
  const stripped = input.replace(/[ -]/g, "");
  if (!RAW_BASE32.test(stripped)) {
    return null;
  }
  const uppercased = stripped.toUpperCase();
  if (uppercased.length !== SETUP_CODE_LENGTH) {
    return null;
  }
  return uppercased;
}

/**
 * Formats a set-up code into four groups of four characters joined by hyphens for display.
 */
export function formatSetupCode(code: string): string {
  const normalised = normaliseSetupCode(code);
  const source = normalised ?? code;
  return source.match(/.{1,4}/g)?.join("-") ?? "";
}
