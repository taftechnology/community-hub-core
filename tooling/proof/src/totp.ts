import { createHmac } from "node:crypto";

// RFC 6238 TOTP: SHA-1, 30-second step, 6 digits, from a base32 secret.

export const STEP_MS = 30_000;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Decode(text: string): Buffer {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) {
      throw new Error("secret is not base32");
    }
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

export function totpAt(secret: string, timeMs: number, digits = 6): string {
  const counter = Math.floor(timeMs / STEP_MS);
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const binary =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  return (binary % 10 ** digits).toString().padStart(digits, "0");
}

export interface TotpSource {
  /** The code for the current step, or for the next one if this identity already used the current. */
  next(identity: string, secret: string): Promise<string>;
}

/**
 * `assumeUsedAt`, for a resume: the saved run may have used a code in the step that is still
 * running, and the product never accepts a step twice. An identity with no use of its own yet is
 * taken to have used a code at that time, so its first code comes from the step after it.
 */
export function createTotpSource(
  clock: {
    now(): number;
    sleep(ms: number): Promise<void>;
  },
  options: { assumeUsedAt?: number } = {},
): TotpSource {
  const lastStep = new Map<string, number>();
  const assumed =
    options.assumeUsedAt === undefined ? undefined : Math.floor(options.assumeUsedAt / STEP_MS);
  return {
    async next(identity, secret) {
      let step = Math.floor(clock.now() / STEP_MS);
      const last = lastStep.get(identity) ?? assumed;
      while (last !== undefined && step <= last) {
        // A step is never reused: wait for the one after the last used. A timer can wake early,
        // so wait until the step has advanced.
        await clock.sleep((last + 1) * STEP_MS - clock.now());
        step = Math.floor(clock.now() / STEP_MS);
      }
      lastStep.set(identity, step);
      return totpAt(secret, step * STEP_MS);
    },
  };
}
