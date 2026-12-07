import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import type { KmsContext, KmsPort } from "@community-hub/crypto";

const KEY_LENGTH = 32;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

function canonicalContext(context: KmsContext): string {
  if (context === null || typeof context !== "object") {
    throw new Error("invalid KMS context");
  }
  const record = context as Record<string, unknown>;
  return JSON.stringify(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key]]),
  );
}

function aad(keyId: string, context: KmsContext): Buffer {
  return Buffer.from(`chub-local-kms/v1\0${keyId}\0${canonicalContext(context)}`, "utf8");
}

/**
 * An in-memory KMS for the local rehearsal only. The wrapping key is made for
 * each instance and never leaves memory, so nothing it wrapped survives the
 * process. The key id and the encryption context are bound as AAD, so a blob
 * only opens under the same key id and context. This is a local stand-in that
 * lives outside packages/crypto and does not import its testing adapter.
 */
export function createInMemoryKms(): KmsPort {
  const wrappingKey = randomBytes(KEY_LENGTH);

  return {
    generateDataKey(keyId, context) {
      return Promise.resolve().then(() => {
        const plaintext = randomBytes(KEY_LENGTH);
        const iv = randomBytes(IV_LENGTH);
        const cipher = createCipheriv("aes-256-gcm", wrappingKey, iv);
        cipher.setAAD(aad(keyId, context));
        const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const blob = Buffer.concat([iv, body, cipher.getAuthTag()]);
        return { plaintext: new Uint8Array(plaintext), blob: new Uint8Array(blob) };
      });
    },
    decrypt(keyId, blob, context) {
      return Promise.resolve().then(() => {
        if (blob.byteLength < IV_LENGTH + TAG_LENGTH) {
          throw new Error("invalid KMS blob");
        }
        const buffer = Buffer.from(blob);
        const iv = buffer.subarray(0, IV_LENGTH);
        const tag = buffer.subarray(buffer.length - TAG_LENGTH);
        const body = buffer.subarray(IV_LENGTH, buffer.length - TAG_LENGTH);
        const decipher = createDecipheriv("aes-256-gcm", wrappingKey, iv);
        decipher.setAAD(aad(keyId, context));
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
        return new Uint8Array(plaintext);
      });
    },
  };
}
