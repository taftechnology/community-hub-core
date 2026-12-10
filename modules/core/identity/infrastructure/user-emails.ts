import type { webcrypto } from "node:crypto";
import { decrypt, deriveKeys, unwrapKmsRoot, type KmsPort } from "@community-hub/crypto";
import type { Sql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { uuidToBytes } from "./email-lookup.js";

const CONTEXT = { key_kind: "identity", region: "au", key_version: "1" } as const;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type UserProfile = {
  email: string;
  name: string | null;
};

function validateUserIds(userIds: readonly string[]): void {
  if (userIds.length > 500) {
    throw new IdentityError("invalid_input");
  }

  for (const id of userIds) {
    if (typeof id !== "string" || !UUID_REGEX.test(id)) {
      throw new IdentityError("invalid_input");
    }
  }
}

async function loadIdentityEncKey(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
): Promise<webcrypto.CryptoKey> {
  const keys = await sql<{ id: string; wrapped: Uint8Array }[]>`
    select id, wrapped from identity.identity_keys where region = 'au' limit 1
  `;
  const key = keys[0];
  if (key === undefined) {
    throw new Error("identity key is missing");
  }

  const hkdfKey = await unwrapKmsRoot(kms, keyArn, key.wrapped, CONTEXT);
  const { enc } = await deriveKeys(hkdfKey);
  return enc;
}

async function decryptIdentityField(
  enc: webcrypto.CryptoKey,
  ciphertext: Uint8Array,
  label: string,
  userId: string,
): Promise<string> {
  const plaintext = await decrypt(ciphertext as never, () => enc, {
    tag: "chub/field-identity/v1",
    label,
    rowId: uuidToBytes(userId),
    region: "au",
  });
  return new TextDecoder().decode(plaintext);
}

/**
 * Decrypts sign-in emails for a set of user ids under the AU identity key.
 * Never creates an identity key, never logs or returns a ciphertext, and omits
 * user ids that have no corresponding row in identity.users.
 */
export async function readUserEmails(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  userIds: readonly string[],
): Promise<Map<string, string>> {
  if (userIds.length === 0) {
    return new Map();
  }

  validateUserIds(userIds);
  const enc = await loadIdentityEncKey(sql, kms, keyArn);

  const rows = await sql<{ id: string; email: Uint8Array }[]>`
    select id, email from identity.users where id = any(${userIds}::uuid[])
  `;

  const result = new Map<string, string>();
  for (const row of rows) {
    result.set(row.id, await decryptIdentityField(enc, row.email, "identity.users.email", row.id));
  }

  return result;
}

/**
 * Decrypts sign-in emails and optional account names for a set of user ids
 * under the AU identity key. Never creates an identity key, never logs or
 * returns a ciphertext, and omits user ids that have no row in identity.users.
 */
export async function readUserProfiles(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  userIds: readonly string[],
): Promise<Map<string, UserProfile>> {
  if (userIds.length === 0) {
    return new Map();
  }

  validateUserIds(userIds);
  const enc = await loadIdentityEncKey(sql, kms, keyArn);

  const rows = await sql<{ id: string; email: Uint8Array; name: Uint8Array | null }[]>`
    select id, email, name from identity.users where id = any(${userIds}::uuid[])
  `;

  const result = new Map<string, UserProfile>();
  for (const row of rows) {
    const email = await decryptIdentityField(enc, row.email, "identity.users.email", row.id);
    const name =
      row.name === null
        ? null
        : await decryptIdentityField(enc, row.name, "identity.users.name", row.id);
    result.set(row.id, { email, name });
  }

  return result;
}
