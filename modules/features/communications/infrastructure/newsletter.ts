import { createHash, randomBytes } from "node:crypto";

import type { KmsPort } from "@community-hub/crypto";
import {
  appendAuditEvent,
  newId,
  withUnscopedAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import { openCommunityKeySession } from "@community-hub/people";
import type { Sql } from "postgres";

import { NEWSLETTER_LIMITS, NEWSLETTER_WORDING_VERSION } from "../domain/newsletter.js";
import type { AudienceScope } from "./audience.js";

// Sign-ups and their confirmation. The token is random, only its hash is stored, and nothing
// here logs.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const EMAIL_LABEL = "communications.newsletter_sign_ups.email";
const GIVEN_LABEL = "communications.newsletter_sign_ups.given_name";
const FAMILY_LABEL = "communications.newsletter_sign_ups.family_name";

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export type SignUpResult =
  // A confirmation is to be sent to the typed address, with this token in its link.
  | { kind: "send"; token: string }
  // The address has had its confirmations: nothing is stored or sent.
  | { kind: "limited" }
  // The community has taken its sign-ups for the day.
  | { kind: "full" }
  // The people rules refuse the address.
  | { kind: "invalid_email" };

// Stores one sign-up under the limits, in the caller's transaction. It never looks at contacts,
// so a known, unknown, unsubscribed or hidden address is treated exactly alike.
export async function requestSignUp(
  tx: AppTransaction,
  scope: AudienceScope,
  input: {
    kms: KmsPort;
    keyArn: string;
    now: Date;
    givenName: string;
    familyName: string;
    email: string;
  },
): Promise<SignUpResult> {
  const session = await openCommunityKeySession(tx, input.kms, input.keyArn, { create: true });
  const { emailBidx } = await session.contactIndexes({ email: input.email, phone: null });
  if (emailBidx === null) {
    return { kind: "invalid_email" };
  }
  // Sealed before the limits are read, so a limited address does the same work but the insert.
  const id = newId();
  const seal = (label: string, value: string) => session.seal({ label, rowId: id, value });
  const email = await seal(EMAIL_LABEL, input.email);
  const givenName = await seal(GIVEN_LABEL, input.givenName);
  const familyName = await seal(FAMILY_LABEL, input.familyName);

  // The community's sign-ups take turns until this transaction ends, so racing requests can't
  // both count before either has written.
  await tx`
    select pg_advisory_xact_lock(hashtextextended(${`newsletter:${scope.communityId}`}, 0))
  `;
  const hourAgo = new Date(input.now.getTime() - HOUR_MS);
  const dayAgo = new Date(input.now.getTime() - DAY_MS);
  const [counts] = await tx<{ community: number; hour: number; day: number }[]>`
    select
      count(*)::int as community,
      count(*) filter (where email_bidx = ${emailBidx} and created_at > ${hourAgo})::int as hour,
      count(*) filter (where email_bidx = ${emailBidx})::int as day
    from app.newsletter_sign_ups
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and created_at > ${dayAgo}
  `;
  if (counts!.community >= NEWSLETTER_LIMITS.communityDay) {
    return { kind: "full" };
  }
  if (
    counts!.hour >= NEWSLETTER_LIMITS.addressHour ||
    counts!.day >= NEWSLETTER_LIMITS.addressDay
  ) {
    return { kind: "limited" };
  }
  const token = randomBytes(32).toString("base64url");
  await tx`
    insert into app.newsletter_sign_ups
      (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
       wording_version, created_at)
    values (${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${email}, ${givenName},
      ${familyName}, ${emailBidx}, ${hashToken(token)}, ${NEWSLETTER_WORDING_VERSION}, ${input.now})
  `;
  return { kind: "send", token };
}

export interface ConfirmationLink {
  scope: AudienceScope;
  signUpId: string;
}

// Whose sign-up a link's token belongs to, or null for a forged or expired one (7 days).
export async function resolveConfirmation(
  app: <T>(run: (sql: Sql) => Promise<T>) => Promise<T>,
  token: string,
): Promise<ConfirmationLink | null> {
  if (!TOKEN.test(token)) {
    return null;
  }
  const rows = await app((sql) =>
    withUnscopedAppTransaction(
      sql,
      (tx) => tx<{ org_id: string; community_id: string; sign_up_id: string }[]>`
        select org_id::text as org_id, community_id::text as community_id,
          sign_up_id::text as sign_up_id
        from app.resolve_newsletter_token(${hashToken(token)})
      `,
    ),
  );
  const row = rows[0];
  return row === undefined
    ? null
    : { scope: { orgId: row.org_id, communityId: row.community_id }, signUpId: row.sign_up_id };
}

// Whether a sign-up is already confirmed, or null when it has gone. Writes nothing.
export async function isSignUpConfirmed(
  tx: AppTransaction,
  scope: AudienceScope,
  signUpId: string,
): Promise<boolean | null> {
  const rows = await tx<{ confirmed: boolean }[]>`
    select confirmed_at is not null as confirmed
    from app.newsletter_sign_ups
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${signUpId}::uuid
  `;
  return rows[0]?.confirmed ?? null;
}

// The details of a sign-up, for whoever finds or creates the contact.
export interface SignUpContact {
  signUpId: string;
  givenName: string;
  familyName: string;
  email: string;
  emailBidx: Uint8Array;
}

export type ConfirmResult = "confirmed" | "already" | "unlinked" | "gone";

// Confirms one sign-up in the caller's transaction: the row is locked, the contact is linked, the
// consent is recorded and the unsubscribes of that contact and that address are lifted, without
// freeing anyone else. When the contact can't be linked, nothing is written.
export async function confirmSignUp(
  tx: AppTransaction,
  scope: AudienceScope,
  input: {
    signUpId: string;
    kms: KmsPort;
    keyArn: string;
    now: Date;
    // The contact's id, or null when there is none to link.
    linkContact: (contact: SignUpContact) => Promise<string | null>;
  },
): Promise<ConfirmResult> {
  const rows = await tx<
    {
      confirmed: boolean;
      email: Uint8Array | null;
      given_name: Uint8Array | null;
      family_name: Uint8Array | null;
      email_bidx: Uint8Array;
    }[]
  >`
    select confirmed_at is not null as confirmed, email, given_name, family_name, email_bidx
    from app.newsletter_sign_ups
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.signUpId}::uuid
    for update
  `;
  const row = rows[0];
  if (row === undefined) {
    return "gone";
  }
  if (row.confirmed) {
    return "already";
  }
  const session = await openCommunityKeySession(tx, input.kms, input.keyArn, { create: false });
  const open = (label: string, bytes: Uint8Array) =>
    session.open({ label, rowId: input.signUpId, bytes });
  const personId = await input.linkContact({
    signUpId: input.signUpId,
    givenName: await open(GIVEN_LABEL, row.given_name!),
    familyName: await open(FAMILY_LABEL, row.family_name!),
    email: await open(EMAIL_LABEL, row.email!),
    emailBidx: row.email_bidx,
  });
  if (personId === null) {
    return "unlinked";
  }
  await tx`
    update app.newsletter_sign_ups
    set confirmed_at = ${input.now}, person_id = ${personId}::uuid,
      email = null, given_name = null, family_name = null
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.signUpId}::uuid
  `;
  // A confirmation frees the confirmed person and the confirmed address, never another person.
  // Someone else who unsubscribed from this address, and may have moved since, first gets a block
  // of their own with no address.
  await tx`
    insert into app.email_unsubscribes
      (org_id, community_id, email_bidx, person_id, created_at, source)
    select org_id, community_id, null, person_id, created_at, source
    from app.email_unsubscribes
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and lifted_at is null
      and email_bidx = ${row.email_bidx}
      and person_id <> ${personId}::uuid
    on conflict (org_id, community_id, email_bidx, person_id) do update set lifted_at = null
  `;
  const lifted = await tx`
    update app.email_unsubscribes
    set lifted_at = ${input.now}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and lifted_at is null
      and (person_id = ${personId}::uuid or email_bidx = ${row.email_bidx})
    returning person_id
  `;
  const audit = (action: string) =>
    appendAuditEvent(tx, {
      actorKind: "system",
      actorId: null,
      action,
      purpose: action,
      targetIds: [input.signUpId, personId],
    });
  await audit("communications.newsletter.confirmed");
  if (lifted.length > 0) {
    await audit("communications.newsletter.unsubscribe_lifted");
  }
  return "confirmed";
}

export interface ContactNewsletter {
  // When this contact confirmed the newsletter for the address they have now, unless it ended.
  confirmedAt: Date | null;
  // The contact, or their address, has unsubscribed from emails.
  unsubscribed: boolean;
}

// For Contact Details. Adults only: null for a child, a deleted contact or an unknown id, by the
// same matching the audience query uses.
export async function readContactNewsletter(
  tx: AppTransaction,
  scope: AudienceScope,
  personId: string,
): Promise<ContactNewsletter | null> {
  const rows = await tx<{ confirmed_at: Date | null; unsubscribed: boolean }[]>`
    select
      (
        select max(s.confirmed_at) from app.newsletter_sign_ups s
        where s.org_id = p.org_id
          and s.community_id = p.community_id
          and s.person_id = p.id
          and s.email_bidx = p.email_bidx
          and s.ended_at is null
      ) as confirmed_at,
      exists (
        select 1 from app.email_unsubscribes u
        where u.org_id = p.org_id
          and u.community_id = p.community_id
          and u.lifted_at is null
          and (u.person_id = p.id or u.email_bidx = p.email_bidx)
      ) as unsubscribed
    from app.persons p
    where p.org_id = ${scope.orgId}::uuid
      and p.community_id = ${scope.communityId}::uuid
      and p.id = ${personId}::uuid
      and p.is_minor = false
      and p.deleted_at is null
  `;
  const row = rows[0];
  return row === undefined
    ? null
    : { confirmedAt: row.confirmed_at, unsubscribed: row.unsubscribed };
}
