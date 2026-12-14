import { createHash } from "node:crypto";

/**
 * The `Idempotency-Key` for a GivingJar write: the base64url SHA-256 of `<action>:<id>`, cut to 43
 * characters. GivingJar accepts `[A-Za-z0-9_-]{8,64}`. The id is the payment reference for a
 * checkout, the refund row's id for a refund, the recurring row's id for a cancel, and the
 * payment's id for a lost-dispute fee refund. The same action and id always give the same key, so a
 * retry after a timeout is one write at the provider.
 */
export function idempotencyKey(action: string, id: string): string {
  return createHash("sha256").update(`${action}:${id}`).digest("base64url").slice(0, 43);
}
