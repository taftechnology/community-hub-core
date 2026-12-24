import type { KmsPort } from "@community-hub/crypto";
import type { AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import { openField } from "./person.js";
import { existingCommunityFieldKeys } from "./person-keys.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The one address a broadcast is sent to: a contact of this community who is an adult, active and
// not deleted. Anyone else, or a contact with no address, is null. Only the email is read and
// opened. No audit row: the sender asks once for every recipient, and the message is audited.
export async function readMailableAddress(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: { personId: string },
): Promise<string | null> {
  if (typeof input.personId !== "string" || !UUID_RE.test(input.personId)) {
    throw new PeopleError("invalid_input");
  }
  const rows = await tx<{ id: string; community_id: string; email: Uint8Array | null }[]>`
    select id::text as id, community_id::text as community_id, email
    from app.persons
    where id = ${input.personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = false
      and status = 'active'
      and deleted_at is null
  `;
  const row = rows[0];
  if (row === undefined || row.email === null) {
    return null;
  }
  const keys = await existingCommunityFieldKeys(tx, kms, keyArn);
  if (keys === null) {
    throw new Error("community key is missing");
  }
  return openField(row.email, keys.enc, row.id, row.community_id, "people.email");
}
