import { blindIndex, type KmsPort } from "@community-hub/crypto";
import type { AppTransaction } from "@community-hub/db";

import { openField, seal } from "./person.js";
import { existingCommunityFieldKeys, communityFieldKeys } from "./person-keys.js";

type CommunityFieldTarget = {
  // The AAD label of the column, for example "groups.group_location".
  label: string;
  // The id of the row that holds the value. It is bound into the AAD, so a value cannot be moved
  // to another row.
  rowId: string;
};

async function communityId(tx: AppTransaction): Promise<string> {
  const rows = await tx<{ value: string }[]>`
    select current_setting('app.community_id') as value
  `;
  const value = rows[0]?.value;
  if (value === undefined || value.length === 0) {
    throw new Error("tenant setting is missing");
  }
  return value;
}

// Seals one value of a non-person row under the community key, with the same seal a person's
// field uses: the tag `chub/field/v1`, the label, the row id and the community id are bound into
// the AAD. A null value stays null. Decrypting happens only through openCommunityField.
export async function sealCommunityField(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: CommunityFieldTarget & { value: string | null },
): Promise<Uint8Array | null> {
  if (input.value === null) {
    return null;
  }
  const keys = await communityFieldKeys(tx, kms, keyArn);
  return seal(keys.enc, keys.keyId, input.rowId, await communityId(tx), input.label, input.value);
}

// Opens a value sealed by sealCommunityField. The label and the row id must be the ones it was
// sealed with, or the open fails.
export async function openCommunityField(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: CommunityFieldTarget & { bytes: Uint8Array | null },
): Promise<string | null> {
  if (input.bytes === null) {
    return null;
  }
  const keys = await existingCommunityFieldKeys(tx, kms, keyArn);
  if (keys === null) {
    throw new Error("community key is missing");
  }
  return openField(input.bytes, keys.enc, input.rowId, await communityId(tx), input.label);
}

// A blind index of one value, under the community's own index key, so the same value gives the
// same index only inside this community. The caller normalises the value first (for an email,
// trimmed and lower-cased). The purpose names the column, for example "giving.donor_email".
export async function blindCommunityField(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: { purpose: string; value: string },
): Promise<Uint8Array> {
  const keys = await communityFieldKeys(tx, kms, keyArn);
  const mac: Uint8Array = await blindIndex(
    keys.bidx,
    input.purpose,
    new TextEncoder().encode(input.value),
  );
  return mac;
}
