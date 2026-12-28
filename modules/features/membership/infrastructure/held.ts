import type { AppTransaction } from "@community-hub/db";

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
