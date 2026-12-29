import type { AppTransaction } from "@community-hub/db";

import { EVERYONE, type AudienceChoice } from "../domain/announcement.js";
import { BroadcastsError } from "../domain/error.js";

export interface AudienceScope {
  orgId: string;
  communityId: string;
}

// The contacts other modules hold. Ids only; this module applies its own rules to them. With
// personId, the answer is about that person alone: [personId] or [].
export interface AudienceMembers {
  // Members of the community's active groups: of these groups, or of all when groupIds is null.
  groupMemberIds(
    tx: AppTransaction,
    scope: AudienceScope,
    input: { groupIds: readonly string[] | null; personId?: string },
  ): Promise<string[]>;
  // Contacts whose RSVP to this event is attending, maybe or pending. None for a deleted event.
  rsvpPersonIds(
    tx: AppTransaction,
    scope: AudienceScope,
    input: { eventId: string; personId?: string },
  ): Promise<string[]>;
  // False once the event is deleted, which rsvpPersonIds can't tell apart from no RSVPs.
  eventExists(
    tx: AppTransaction,
    scope: AudienceScope,
    input: { eventId: string },
  ): Promise<boolean>;
  // Contacts with an Active membership on the community's own day, as it is when this is asked.
  activeMemberIds(
    tx: AppTransaction,
    scope: AudienceScope,
    input: { personId?: string },
  ): Promise<string[]>;
}

// An audience with its members looked up, ready to query.
export interface ResolvedAudience {
  // Whether a confirmed newsletter brings in a contact who isn't active: Everyone only.
  newsletter: boolean;
  // Null is every contact of the community.
  only: readonly string[] | null;
}

// Asks the ports who the choice names. With personId, only about that person, for the check made
// just before their email.
export async function resolveAudience(
  tx: AppTransaction,
  scope: AudienceScope,
  choice: AudienceChoice,
  members?: AudienceMembers,
  personId?: string,
): Promise<ResolvedAudience> {
  const one = personId === undefined ? {} : { personId };
  if (choice.audience === "everyone") {
    return { newsletter: true, only: personId === undefined ? null : [personId] };
  }
  if (choice.audience === "contacts") {
    const only =
      personId === undefined ? choice.ids : choice.ids.filter((chosen) => chosen === personId);
    return { newsletter: false, only };
  }
  if (members === undefined) {
    throw new Error("this audience needs the member ports");
  }
  if (choice.audience === "event_rsvps") {
    const eventId = choice.ids[0];
    if (eventId === undefined) {
      throw new BroadcastsError("invalid_input");
    }
    return {
      newsletter: false,
      only: await members.rsvpPersonIds(tx, scope, { eventId, ...one }),
    };
  }
  if (choice.audience === "members") {
    return { newsletter: false, only: await members.activeMemberIds(tx, scope, one) };
  }
  const groupIds = choice.audience === "all_groups" ? null : choice.ids;
  return { newsletter: false, only: await members.groupMemberIds(tx, scope, { groupIds, ...one }) };
}

// The contacts anything may be sent to by choice: this community's, adult and not deleted, and
// of these ids when a list is given. For a query with app.persons as p.
function adultContacts(tx: AppTransaction, scope: AudienceScope, only: readonly string[] | null) {
  return tx`
    p.org_id = ${scope.orgId}::uuid
    and p.community_id = ${scope.communityId}::uuid
    and p.is_minor = false
    and p.deleted_at is null
    ${only === null ? tx`` : tx`and p.id = any(${[...only]}::uuid[])`}
  `;
}

// Who an email to a list goes to, defined once: the count, the recipient list and the check of one
// person before their email all use it. One row for each contact of the choice who is an adult,
// not deleted, has an address and is active (or, for Everyone, confirmed the newsletter for the
// address they have now); "blocked" when the contact or the address has unsubscribed. Clear
// columns and the blind index only, so nothing is decrypted. A lifted block does not count. A
// block with no address index never matches by address.
// Use it as a subquery: select ... from (${audienceQuery(tx, scope, resolved)}) a.
export function audienceQuery(
  tx: AppTransaction,
  scope: AudienceScope,
  resolved: ResolvedAudience,
) {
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
    where ${adultContacts(tx, scope, resolved.only)}
      and p.email_bidx is not null
      and (
        p.status = 'active'
        or (
          ${resolved.newsletter}::boolean
          and exists (
            select 1 from app.newsletter_sign_ups s
            where s.org_id = p.org_id
              and s.community_id = p.community_id
              and s.email_bidx = p.email_bidx
              and s.person_id = p.id
              and s.confirmed_at is not null
              and s.ended_at is null
          )
        )
      )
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
  choice: AudienceChoice = EVERYONE,
  members?: AudienceMembers,
): Promise<AudienceCount> {
  const resolved = await resolveAudience(tx, scope, choice, members);
  const rows = await tx<AudienceCount[]>`
    select
      count(*) filter (where not a.blocked)::int as recipients,
      count(*) filter (where a.blocked)::int as unsubscribed
    from (${audienceQuery(tx, scope, resolved)}) a
  `;
  return {
    recipients: rows[0]?.recipients ?? 0,
    unsubscribed: rows[0]?.unsubscribed ?? 0,
  };
}

export interface PushAudienceRow {
  device_id: string;
  app_key: string;
  platform: "ios" | "android";
  token: string;
}

// Which phones a notification goes to: the count, the recipient list and the check of a batch all
// use it. For Everyone, every phone that said yes for this community, signed in or not. For chosen
// people, the phones linked to those who are active adults; an email unsubscribe doesn't count.
// Use it as a subquery: select ... from (${pushAudienceQuery(tx, scope, resolved)}) a.
export function pushAudienceQuery(
  tx: AppTransaction,
  scope: AudienceScope,
  resolved: ResolvedAudience,
) {
  // newsletter is set for Everyone alone.
  const everyone = resolved.newsletter;
  const linked = everyone
    ? resolved.only === null
      ? tx``
      : tx`and d.person_id = any(${[...resolved.only]}::uuid[])`
    : tx`and exists (
        select 1 from app.persons p
        where p.id = d.person_id
          and p.status = 'active'
          and ${adultContacts(tx, scope, resolved.only ?? [])}
      )`;
  return tx<PushAudienceRow[]>`
    select d.id::text as device_id, d.app_key, d.platform, d.token
    from app.push_devices d
    where d.org_id = ${scope.orgId}::uuid
      and d.community_id = ${scope.communityId}::uuid
      ${linked}
  `;
}

export async function countPushAudience(
  tx: AppTransaction,
  scope: AudienceScope,
  choice: AudienceChoice = EVERYONE,
  members?: AudienceMembers,
): Promise<{ phones: number }> {
  const resolved = await resolveAudience(tx, scope, choice, members);
  const rows = await tx<{ phones: number }[]>`
    select count(*)::int as phones from (${pushAudienceQuery(tx, scope, resolved)}) a
  `;
  return { phones: rows[0]?.phones ?? 0 };
}
