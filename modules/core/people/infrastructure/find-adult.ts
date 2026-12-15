import type { AppTransaction } from "@community-hub/db";

export type FoundAdult = { personId: string; hidden: boolean };

// Finds an adult in the current scope by the index bytes `contactIndexes` made. Email is checked
// first, then phone. No key and no KMS call: the caller already holds the bytes. A minor is never
// found, even with the same address. The answer carries an id and a deleted flag, nothing else.
export async function findAdultByContact(
  tx: AppTransaction,
  input: { emailBidx?: Uint8Array | null; phoneBidx?: Uint8Array | null },
): Promise<FoundAdult | null> {
  if (input.emailBidx !== null && input.emailBidx !== undefined) {
    const rows = await tx<{ id: string; hidden: boolean }[]>`
      select id::text as id, deleted_at is not null as hidden
      from app.persons
      where email_bidx = ${input.emailBidx}
        and is_minor = false
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
      order by id
      limit 1
    `;
    if (rows[0] !== undefined) {
      return { personId: rows[0].id, hidden: rows[0].hidden };
    }
  }
  if (input.phoneBidx !== null && input.phoneBidx !== undefined) {
    const rows = await tx<{ id: string; hidden: boolean }[]>`
      select id::text as id, deleted_at is not null as hidden
      from app.persons
      where phone_bidx = ${input.phoneBidx}
        and is_minor = false
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
      order by id
      limit 1
    `;
    if (rows[0] !== undefined) {
      return { personId: rows[0].id, hidden: rows[0].hidden };
    }
  }
  return null;
}
