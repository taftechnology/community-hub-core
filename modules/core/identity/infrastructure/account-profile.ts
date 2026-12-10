import { encrypt, type KmsPort } from "@community-hub/crypto";
import type { Sql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { deriveIdentityEmailKeys, uuidToBytes } from "./email-lookup.js";
import { readUserProfiles } from "./user-emails.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type OwnProfile = {
  email: string;
  name: string | null;
};

export type ReadOwnProfileInput = {
  userId: string;
};

export type UpdateOwnNameInput = {
  userId: string;
  name: string;
};

function parseAccountName(raw: string): string {
  if (typeof raw !== "string") {
    throw new IdentityError("invalid_input");
  }
  const trimmed = raw.trim();
  const codePointCount = [...trimmed].length;
  if (codePointCount < 1 || codePointCount > 255 || /\p{Cc}/u.test(trimmed)) {
    throw new IdentityError("invalid_input");
  }
  return trimmed;
}

function assertValidUserId(userId: string): void {
  if (typeof userId !== "string" || !UUID_REGEX.test(userId)) {
    throw new IdentityError("invalid_input");
  }
}

/**
 * Reads the caller's own sign-in email and decrypted account name.
 */
export async function readOwnProfile(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: ReadOwnProfileInput,
): Promise<OwnProfile | null> {
  assertValidUserId(input.userId);
  const profiles = await readUserProfiles(sql, kms, keyArn, [input.userId]);
  return profiles.get(input.userId.toLowerCase()) ?? null;
}

/**
 * Validates and encrypts the caller's own account name under the AU identity key.
 */
export async function updateOwnName(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: UpdateOwnNameInput,
): Promise<{ name: string }> {
  assertValidUserId(input.userId);
  const name = parseAccountName(input.name);
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const ciphertext = await encrypt(
    keys.enc,
    new TextEncoder().encode(name),
    uuidToBytes(keys.keyId),
    {
      tag: "chub/field-identity/v1",
      label: "identity.users.name",
      rowId: uuidToBytes(input.userId),
      region: "au",
    },
  );
  // A tagged template cannot take the branded ciphertext. The update stores the bytes.
  const nameBytes: Uint8Array = ciphertext;
  const updated = await sql<{ id: string }[]>`
    update identity.users
    set name = ${nameBytes}
    where id = ${input.userId}
    returning id
  `;
  if (updated[0] === undefined) {
    throw new IdentityError("invalid_input");
  }
  return { name };
}
