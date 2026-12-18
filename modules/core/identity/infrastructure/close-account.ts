import { encrypt, type KmsPort } from "@community-hub/crypto";
import type { Sql } from "postgres";

import { IdentityError } from "../domain/error.js";
import { deriveIdentityEmailKeys, emailBlindIndex, uuidToBytes } from "./email-lookup.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The address a closed account holds. `.invalid` is reserved, and `normaliseEmail` refuses it. */
export function closedAccountAddress(userId: string): string {
  return `deleted-${userId}@invalid`;
}

/**
 * Closes an account that nothing else uses (ADR 0040), in one identity transaction: its address
 * becomes the placeholder `deleted-<account id>@invalid`, encrypted as addresses are, with an index
 * unique to the account that no real sign-in can match. Its name is cleared, the addresses on its
 * address-change rows are cleared, every session it has is ended, and its passkeys, authenticator
 * and backup codes are deleted. The row and its append-only
 * sign-in history stay, without an address.
 */
export async function closeAccount(
  sql: Sql,
  kms: KmsPort,
  keyArn: string,
  input: { userId: string; now: Date },
): Promise<void> {
  if (!UUID_REGEX.test(input.userId)) {
    throw new IdentityError("invalid_input");
  }
  const keys = await deriveIdentityEmailKeys(sql, kms, keyArn);
  const placeholder = closedAccountAddress(input.userId);
  const ciphertext = await encrypt(
    keys.enc,
    new TextEncoder().encode(placeholder),
    uuidToBytes(keys.keyId),
    {
      tag: "chub/field-identity/v1",
      label: "identity.users.email",
      rowId: uuidToBytes(input.userId),
      region: "au",
    },
  );
  // A tagged template cannot take the branded ciphertext. The update stores the bytes.
  const emailBytes: Uint8Array = ciphertext;
  const emailBidx = await emailBlindIndex(keys.bidx, placeholder);
  const now = input.now.toISOString();
  await sql.begin(async (tx) => {
    const updated = await tx<{ id: string }[]>`
      update identity.users
      set email = ${emailBytes},
          email_bidx = ${emailBidx},
          name = null
      where id = ${input.userId}
      returning id
    `;
    if (updated[0] === undefined) {
      throw new IdentityError("invalid_input");
    }
    await tx`
      update identity.email_changes
      set new_email = null,
          new_email_bidx = null
      where user_id = ${input.userId}
        and (new_email is not null or new_email_bidx is not null)
    `;
    await tx`
      update identity.sessions
      set revoked_at = ${now}::timestamptz
      where user_id = ${input.userId}
        and revoked_at is null
    `;
    await tx`delete from identity.passkey_credentials where user_id = ${input.userId}`;
    await tx`delete from identity.totp_credentials where user_id = ${input.userId}`;
    await tx`delete from identity.backup_codes where user_id = ${input.userId}`;
  });
}
