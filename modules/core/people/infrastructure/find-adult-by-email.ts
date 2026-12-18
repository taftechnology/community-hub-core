import type { AppTransaction } from "@community-hub/db";

export type VisibleAdult = {
  personId: string;
  givenName: string;
  familyName: string;
};

// The visible adult contact in the current scope with this address index, for a parishioner's
// sign-in. The address index only: never the phone, never a hidden contact, never a minor. The
// answer carries the id and the two clear name columns, nothing else.
export async function findVisibleAdultByEmail(
  tx: AppTransaction,
  input: { emailBidx: Uint8Array },
): Promise<VisibleAdult | null> {
  const rows = await tx<{ id: string; given_name: string | null; family_name: string | null }[]>`
    select id::text as id, given_name, family_name
    from app.persons
    where email_bidx = ${input.emailBidx}
      and is_minor = false
      and deleted_at is null
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by id
    limit 1
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { personId: row.id, givenName: row.given_name ?? "", familyName: row.family_name ?? "" };
}

// The same answer for one contact by id: a visible adult, or null. The per-call re-check of a
// signed-in parishioner uses it, and so does the name on the sign-in answer.
export async function findVisibleAdultById(
  tx: AppTransaction,
  personId: string,
): Promise<VisibleAdult | null> {
  const rows = await tx<{ id: string; given_name: string | null; family_name: string | null }[]>`
    select id::text as id, given_name, family_name
    from app.persons
    where id = ${personId}::uuid
      and is_minor = false
      and deleted_at is null
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { personId: row.id, givenName: row.given_name ?? "", familyName: row.family_name ?? "" };
}

// Whether any adult in the current scope holds this address index, a hidden contact included. The
// unique index on an adult's address covers hidden contacts too, so register must not create one.
export async function adultAddressInUse(
  tx: AppTransaction,
  input: { emailBidx: Uint8Array },
): Promise<boolean> {
  const rows = await tx<{ found: boolean }[]>`
    select exists (
      select 1
      from app.persons
      where email_bidx = ${input.emailBidx}
        and is_minor = false
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
    ) as found
  `;
  return rows[0]?.found === true;
}
