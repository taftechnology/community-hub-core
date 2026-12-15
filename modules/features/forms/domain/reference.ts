import { DEFAULT_TIME_ZONE } from "./limits.js";
import { civilDateIn } from "./periods.js";

/** Thirty-two characters with no I, O, 0 or 1, so a low-five-bits map from a byte has no bias. */
export const REFERENCE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const REFERENCE_PATTERN = /^\d{8}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
const SUFFIX_LENGTH = 6;

/**
 * An enquiry reference: the community's day as `YYYYMMDD`, a hyphen, six characters from the
 * alphabet. `random` returns that many random bytes (the caller supplies a secure source; a test
 * supplies fixed bytes). Uniqueness is the repository's: it retries on a collision.
 */
export function newReference(
  now: Date,
  random: (length: number) => Uint8Array,
  zone: string = DEFAULT_TIME_ZONE,
): string {
  const day = civilDateIn(now, zone).replaceAll("-", "");
  const bytes = random(SUFFIX_LENGTH);
  let suffix = "";
  for (let i = 0; i < SUFFIX_LENGTH; i += 1) {
    suffix += REFERENCE_ALPHABET.charAt((bytes[i] ?? 0) & 31);
  }
  return `${day}-${suffix}`;
}
