import type { AppTransaction } from "@community-hub/db";

export interface AudienceScope {
  orgId: string;
  communityId: string;
}

// Who a broadcast goes to, defined once: the count uses it, and so does the sender when it writes
// the recipient rows. One row for each contact of the community who is an adult, active, not
// deleted and has an address; "blocked" when the contact or the address has unsubscribed. Clear
// columns and the blind index only, so nothing is decrypted. A lifted block does not count. A
// block with no address index never matches by address.
// Use it as a subquery: select ... from (${audienceQuery(tx, scope)}) a.
export function audienceQuery(tx: AppTransaction, scope: AudienceScope) {
  return tx<{ person_id: string; blocked: boolean }[]>`
    select
      p.id as person_id,
      exists (
        select 1 from app.email_unsubscribes u
        where u.org_id = p.org_id
          and u.community_id = p.community_id
          and u.lifted_at is null
          and (u.person_id = p.id or u.email_bidx = p.email_bidx)
      ) as blocked
    from app.persons p
    where p.org_id = ${scope.orgId}::uuid
      and p.community_id = ${scope.communityId}::uuid
      and p.is_minor = false
      and p.status = 'active'
      and p.deleted_at is null
      and p.email_bidx is not null
  `;
}

export interface AudienceCount {
  // How many people will get it.
  recipients: number;
  // How many are left out only because they unsubscribed.
  unsubscribed: number;
}

export async function countAudience(
  tx: AppTransaction,
  scope: AudienceScope,
): Promise<AudienceCount> {
  const rows = await tx<AudienceCount[]>`
    select
      count(*) filter (where not a.blocked)::int as recipients,
      count(*) filter (where a.blocked)::int as unsubscribed
    from (${audienceQuery(tx, scope)}) a
  `;
  return {
    recipients: rows[0]?.recipients ?? 0,
    unsubscribed: rows[0]?.unsubscribed ?? 0,
  };
}
