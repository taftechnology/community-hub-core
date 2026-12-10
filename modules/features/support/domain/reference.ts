// A support reference is "SR-" and 12 characters from this alphabet (no I, L, O or U), in groups
// of four: SR-XXXX-XXXX-XXXX. 60 bits from a secure random source, so it is not guessable and a
// sequence number never leaks across organisations. It fits the ops ticket pattern
// ^[A-Za-z0-9-]{3,32}$.
export const REFERENCE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const REFERENCE_PATTERN = /^SR-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/;

export type RandomBytes = (length: number) => Uint8Array;

export function secureRandomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

// Each of the 12 random bytes picks one character from its low five bits (32 symbols, so no
// modulo bias). The source is injectable so a test can fix the bytes.
export function generateReference(random: RandomBytes = secureRandomBytes): string {
  const bytes = random(12);
  if (bytes.length < 12) {
    throw new Error("random source returned too few bytes");
  }
  let out = "SR-";
  for (let i = 0; i < 12; i += 1) {
    if (i > 0 && i % 4 === 0) {
      out += "-";
    }
    out += REFERENCE_ALPHABET.charAt((bytes[i] ?? 0) & 31);
  }
  return out;
}
