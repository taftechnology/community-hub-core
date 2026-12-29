import type { AppTransaction } from "@community-hub/db";

import { REPEAT_GRACE_DAYS } from "../domain/membership.js";

/** Whether `m` has a repeating payment that is still to take money. */
export function liveRepeat(tx: AppTransaction) {
  return tx`
    exists (
      select 1 from app.membership_subscriptions s
      where s.org_id = m.org_id and s.community_id = m.community_id and s.membership_id = m.id
        and s.cancel_requested_at is null and s.cancelled_at is null
    )
  `;
}

/**
 * The last day `m` counts as Active, from its last term `t`: the SQL of `activeUntil` in the
 * domain.
 */
export function activeUntilSql(tx: AppTransaction) {
  return tx`(t.ends_on + case when ${liveRepeat(tx)} then ${REPEAT_GRACE_DAYS}::int else 0 end)`;
}

/**
 * The memberships a community shows: those of a visible adult contact, each with its last term.
 * `m` is the membership, `p` the contact and `t` the term. The caller adds its own `where`, which
 * names the organisation and community again.
 */
export function shownMemberships(tx: AppTransaction) {
  return tx`
    from app.memberships m
    join app.persons p
      on p.org_id = m.org_id and p.community_id = m.community_id and p.id = m.person_id
      and p.deleted_at is null and p.is_minor = false
    join lateral (
      select * from app.membership_terms last
      where last.org_id = m.org_id and last.community_id = m.community_id
        and last.membership_id = m.id
      order by last.starts_on desc
      limit 1
    ) t on true
  `;
}
