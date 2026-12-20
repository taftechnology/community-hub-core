import type { AppTransaction } from "@community-hub/db";

// What the certificate-request child decision needs to know about a requester's family (ADR 0042).
// Read in the caller's transaction, from clear columns only: no key is opened, and no minor's name
// is read. A minor's name is held encrypted, and this file never selects it. The answer carries the
// requester's own name and the names of other live adults in the household, and a flag for whether
// the household holds any minor at all (hidden or not).
export type RequesterFamily = {
  requesterIsMinor: boolean;
  /** The requester's given and family name, joined by one space; null for a minor. */
  requesterName: string | null;
  /** Other adults of the household with `deleted_at` null; the requester is not in the list. */
  otherAdultNames: string[];
  /** True when any person of the household has `is_minor` true, hidden ones included. */
  householdHasMinor: boolean;
};

const join = (given: string | null, family: string | null): string | null =>
  given === null || family === null ? null : `${given} ${family}`;

export async function readRequesterFamilyIn(
  tx: AppTransaction,
  personId: string,
): Promise<RequesterFamily | null> {
  const people = await tx<
    {
      is_minor: boolean;
      given_name: string | null;
      family_name: string | null;
      household_id: string | null;
    }[]
  >`
    select is_minor, given_name, family_name, household_id::text as household_id
    from app.persons
    where id = ${personId}::uuid
      and deleted_at is null
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const me = people[0];
  if (me === undefined) {
    return null;
  }
  const requesterName = me.is_minor ? null : join(me.given_name, me.family_name);
  if (me.household_id === null) {
    return {
      requesterIsMinor: me.is_minor,
      requesterName,
      otherAdultNames: [],
      householdHasMinor: false,
    };
  }
  const minors = await tx<{ n: string }[]>`
    select count(*)::text as n
    from app.persons
    where household_id = ${me.household_id}::uuid
      and is_minor = true
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const adults = await tx<{ given_name: string | null; family_name: string | null }[]>`
    select given_name, family_name
    from app.persons
    where household_id = ${me.household_id}::uuid
      and is_minor = false
      and deleted_at is null
      and id <> ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by id
  `;
  return {
    requesterIsMinor: me.is_minor,
    requesterName,
    otherAdultNames: adults.flatMap((a) => {
      const name = join(a.given_name, a.family_name);
      return name === null ? [] : [name];
    }),
    householdHasMinor: Number(minors[0]?.n ?? "0") > 0,
  };
}
