import type { AppTransaction } from "@community-hub/db";
import { recordPersonActivity } from "@community-hub/people";

import { addDays, daysBetween } from "../domain/dates.js";
import {
  EMAILS_PAGE,
  EXPIRED_DAYS,
  RENEWAL_DAYS,
  WELCOME_HOURS,
  renewalLead,
  type EmailWords,
} from "../domain/emails.js";
import { MembershipError } from "../domain/error.js";
import { fillValues, type FillIn } from "../domain/fill-ins.js";
import type { EmailKind, EmailReason, EmailStatus, MembershipStatus } from "../domain/values.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { queueEmail } from "./email-queue.js";
import { activeUntilSql, liveRepeat, shownMemberships } from "./held.js";
import { isUuid } from "./ids.js";
import { opener, parseCursor } from "./memberships.js";
import type { MembershipSealer } from "./ports.js";
import { audit } from "./record.js";
import { readTemplateIn } from "./templates.js";

// The emails to members in the database (spec 2026-12-27-membership). A row is queued, claimed
// before it is sent so that two running tasks cannot both send it, and then finished. A claim
// counts an attempt and sets when it may be tried again. No address, name, text or answer of the
// mail service is ever stored. Every query names the organisation and community.

export const EMAIL_ATTEMPTS = 5;
export const EMAIL_RETRY_MINUTES = 15;

export interface EmailClaim {
  readonly id: string;
  readonly attempts: number;
  readonly nextAt: Date;
}

/**
 * Finds the renewal and expired emails that are due on `today`, the community's own day. An expiry
 * is noted, with its activity line, in the same transaction as its email is queued, whether or not
 * an email is wanted. With `queue` false nothing is queued.
 */
export async function findDueEmailsIn(
  tx: AppTransaction,
  input: { readonly now: Date; readonly today: string; readonly queue: boolean },
): Promise<void> {
  const { today } = input;
  if (input.queue) {
    const due = await tx<
      { membership_id: string; term_id: string; starts_on: string; ends_on: string }[]
    >`
      select m.id::text as membership_id, t.id::text as term_id, t.starts_on::text as starts_on,
        t.ends_on::text as ends_on
      ${shownMemberships(tx)}
      where m.org_id = current_setting('app.org_id')::uuid
        and m.community_id = current_setting('app.community_id')::uuid
        and m.status = 'active'
        and m.emails_enabled
        and not ${liveRepeat(tx)}
        and t.ends_on between ${today}::date and ${addDays(today, RENEWAL_DAYS)}::date
        and not exists (
          select 1 from app.membership_emails e
          where e.org_id = m.org_id and e.community_id = m.community_id
            and e.term_id = t.id and e.kind = 'renewal'
        )
    `;
    for (const row of due) {
      if (daysBetween(today, row.ends_on) <= renewalLead(row.starts_on, row.ends_on)) {
        await queueEmail(tx, {
          membershipId: row.membership_id,
          termId: row.term_id,
          kind: "renewal",
          now: input.now,
        });
      }
    }
  }
  const ended = await tx<
    {
      membership_id: string;
      term_id: string;
      person_id: string;
      plan_name: string;
      emails_enabled: boolean;
    }[]
  >`
    select m.id::text as membership_id, t.id::text as term_id, m.person_id::text as person_id,
      t.plan_name, m.emails_enabled
    ${shownMemberships(tx)}
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
      and m.status = 'active'
      and t.ends_on between ${addDays(today, -EXPIRED_DAYS)}::date and ${addDays(today, -1)}::date
      and ${activeUntilSql(tx)} < ${today}::date
      and t.expired_noted_at is null
    order by m.id
  `;
  for (const row of ended) {
    // Another task may have dealt with it since.
    const noted = await tx`
      update app.membership_terms set expired_noted_at = ${input.now}
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${row.term_id}::uuid and expired_noted_at is null
      returning id
    `;
    if (noted.length === 0) {
      continue;
    }
    await recordPersonActivity(tx, {
      personId: row.person_id,
      kind: "membership_expired",
      actorUserId: null,
      now: input.now,
      detail: { membershipId: row.membership_id, planName: row.plan_name },
    });
    if (input.queue && row.emails_enabled) {
      await queueEmail(tx, {
        membershipId: row.membership_id,
        termId: row.term_id,
        kind: "expired",
        now: input.now,
      });
    }
  }
}

/**
 * Takes the next email to send, a welcome first. With `welcomeOnly` the other two are left, for a
 * community whose day has not reached the hour they go. A claim counts an attempt; a send that
 * fails needs no further write until the last one.
 */
export async function claimEmailIn(
  tx: AppTransaction,
  input: { readonly now: Date; readonly welcomeOnly: boolean },
): Promise<EmailClaim | null> {
  // A task that stopped during the last attempt leaves a row nobody would take again.
  await tx`
    update app.membership_emails set status = 'failed'
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and status = 'waiting' and attempts >= ${EMAIL_ATTEMPTS} and next_attempt_at <= ${input.now}
  `;
  const [row] = await tx<{ id: string; attempts: number }[]>`
    select id::text as id, attempts from app.membership_emails
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and status = 'waiting' and hidden_at is null
      and attempts < ${EMAIL_ATTEMPTS} and next_attempt_at <= ${input.now}
      ${input.welcomeOnly ? tx`and kind = 'welcome'` : tx``}
    order by (kind = 'welcome') desc, next_attempt_at, created_at, id
    limit 1
    for update skip locked
  `;
  if (row === undefined) {
    return null;
  }
  const claim = {
    id: row.id,
    attempts: row.attempts + 1,
    nextAt: new Date(input.now.getTime() + EMAIL_RETRY_MINUTES * 60_000),
  };
  await tx`
    update app.membership_emails
    set attempts = ${claim.attempts}, next_attempt_at = ${claim.nextAt},
      attempted_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${claim.id}::uuid
  `;
  return claim;
}

/** True of the row this claim took, while nothing has changed it since. */
function claimed(tx: AppTransaction, claim: EmailClaim) {
  return tx`
    org_id = current_setting('app.org_id')::uuid
    and community_id = current_setting('app.community_id')::uuid
    and id = ${claim.id}::uuid and status = 'waiting'
    and attempts = ${claim.attempts} and next_attempt_at = ${claim.nextAt}
  `;
}

/** Ends an email that will not be sent, with one of the four fixed reasons. */
export async function skipEmailIn(
  tx: AppTransaction,
  input: { readonly claim: EmailClaim; readonly reason: EmailReason },
): Promise<void> {
  await tx`
    update app.membership_emails set status = 'not_sent', reason = ${input.reason}
    where ${claimed(tx, input.claim)}
  `;
}

export async function finishEmailIn(
  tx: AppTransaction,
  input: { readonly claim: EmailClaim; readonly now: Date },
): Promise<void> {
  await tx`
    update app.membership_emails set status = 'sent', attempted_at = ${input.now}
    where ${claimed(tx, input.claim)}
  `;
}

/** A send that failed. Before the last attempt the claim stands, and it is taken again later. */
export async function failEmailIn(
  tx: AppTransaction,
  input: { readonly claim: EmailClaim },
): Promise<void> {
  if (input.claim.attempts < EMAIL_ATTEMPTS) {
    return;
  }
  await tx`
    update app.membership_emails set status = 'failed'
    where ${claimed(tx, input.claim)}
  `;
}

export interface PreparedEmail {
  readonly personId: string;
  readonly words: EmailWords;
  readonly values: Record<FillIn, string>;
}

interface DueRow {
  kind: EmailKind;
  term_id: string;
  created_at: Date;
  number: number;
  status: MembershipStatus;
  emails_enabled: boolean;
  person_id: string;
  given_name: string | null;
  family_name: string | null;
  available: boolean;
  last_term_id: string;
  starts_on: string;
  ends_on: string;
  live_repeat: boolean;
  still_active: boolean;
}

/**
 * Decides, just before sending, whether a claimed email still goes. Null when it does not: the
 * row then says why, or is removed when an edit has moved its day further off, so that it is
 * queued again when the day comes. The address is not read here.
 */
export async function prepareEmailIn(
  tx: AppTransaction,
  input: { readonly claim: EmailClaim; readonly now: Date; readonly today: string },
): Promise<PreparedEmail | null> {
  const { claim, today } = input;
  const [row] = await tx<DueRow[]>`
    select e.kind, e.term_id::text as term_id, e.created_at, m.number, m.status,
      m.emails_enabled, m.person_id::text as person_id, p.given_name, p.family_name,
      (p.deleted_at is null and not p.is_minor and p.status = 'active') as available,
      t.id::text as last_term_id, t.starts_on::text as starts_on, t.ends_on::text as ends_on,
      ${liveRepeat(tx)} as live_repeat,
      ${activeUntilSql(tx)} >= ${today}::date as still_active
    from app.membership_emails e
    join app.memberships m
      on m.org_id = e.org_id and m.community_id = e.community_id and m.id = e.membership_id
    join app.persons p
      on p.org_id = m.org_id and p.community_id = m.community_id and p.id = m.person_id
    join lateral (
      select * from app.membership_terms last
      where last.org_id = m.org_id and last.community_id = m.community_id
        and last.membership_id = m.id
      order by last.starts_on desc
      limit 1
    ) t on true
    where e.org_id = current_setting('app.org_id')::uuid
      and e.community_id = current_setting('app.community_id')::uuid
      and e.id = ${claim.id}::uuid
    for update of e
  `;
  if (row === undefined) {
    return null;
  }
  const left = daysBetween(today, row.ends_on);
  const sameTerm = row.term_id === row.last_term_id;
  const early =
    sameTerm &&
    ((row.kind === "renewal" &&
      (row.live_repeat || left > renewalLead(row.starts_on, row.ends_on))) ||
      (row.kind === "expired" && row.still_active));
  if (early) {
    await tx`delete from app.membership_emails where ${claimed(tx, claim)}`;
    return null;
  }
  const template = await readTemplateIn(tx, row.kind);
  const late = {
    welcome:
      input.now.getTime() - row.created_at.getTime() > WELCOME_HOURS * 3_600_000 ||
      !row.still_active,
    renewal: !sameTerm || left < 0,
    expired: !sameTerm || left < -EXPIRED_DAYS,
  }[row.kind];
  const reason: EmailReason | null = !row.available
    ? "contact_unavailable"
    : !template.enabled || !row.emails_enabled || row.status !== "active"
      ? "switched_off"
      : late
        ? "too_late"
        : null;
  if (reason !== null) {
    await skipEmailIn(tx, { claim, reason });
    return null;
  }
  return {
    personId: row.person_id,
    words: { subject: template.subject, body: template.body },
    values: fillValues({
      memberName: `${row.given_name ?? ""} ${row.family_name ?? ""}`.trim(),
      membershipNumber: row.number,
      startsOn: row.starts_on,
      endsOn: row.ends_on,
    }),
  };
}

export interface EmailLine {
  readonly id: string;
  readonly membershipId: string;
  readonly kind: EmailKind;
  readonly status: EmailStatus;
  readonly reason: EmailReason | null;
  /** The contact's name and email as they are now. */
  readonly name: string;
  readonly email: string | null;
  /** When it was last tried, or else when it was queued. */
  readonly date: Date;
}

/** The lines the log shows: not removed, of a contact that is shown. */
function shownEmails(tx: AppTransaction) {
  return tx`
    from app.membership_emails e
    join app.memberships m
      on m.org_id = e.org_id and m.community_id = e.community_id and m.id = e.membership_id
    join app.persons p
      on p.org_id = m.org_id and p.community_id = m.community_id and p.id = m.person_id
      and p.deleted_at is null and p.is_minor = false
    where e.org_id = current_setting('app.org_id')::uuid
      and e.community_id = current_setting('app.community_id')::uuid
      and e.hidden_at is null
  `;
}

/** 50 at a time, newest first, with how many of all the lines shown were sent. */
export async function listEmailsIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: { readonly cursor?: string | null | undefined },
): Promise<{ items: EmailLine[]; nextCursor: string | null; sent: number }> {
  const after = input.cursor ? parseCursor(input.cursor) : null;
  const rows = await tx<
    {
      id: string;
      membership_id: string;
      kind: EmailKind;
      status: EmailStatus;
      reason: EmailReason | null;
      attempted_at: Date | null;
      created_at: Date;
      created_at_text: string;
      person_id: string;
      given_name: string | null;
      family_name: string | null;
      email: Uint8Array | null;
    }[]
  >`
    select e.id::text as id, e.membership_id::text as membership_id, e.kind, e.status, e.reason,
      e.attempted_at, e.created_at, e.created_at::text as created_at_text,
      p.id::text as person_id, p.given_name, p.family_name, p.email
    ${shownEmails(tx)}
      ${
        after === null
          ? tx``
          : tx`and (e.created_at, e.id) < (${after.c}::text::timestamptz, ${after.i}::uuid)`
      }
    order by e.created_at desc, e.id desc
    limit ${EMAILS_PAGE + 1}
  `;
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n ${shownEmails(tx)} and e.status = 'sent'
  `;
  const open = opener(tx, deps.sealer);
  const items: EmailLine[] = [];
  for (const row of rows.slice(0, EMAILS_PAGE)) {
    items.push({
      id: row.id,
      membershipId: row.membership_id,
      kind: row.kind,
      status: row.status,
      reason: row.reason,
      name: `${row.given_name ?? ""} ${row.family_name ?? ""}`.trim(),
      email: await open("people.email", row.person_id, row.email),
      date: row.attempted_at ?? row.created_at,
    });
  }
  const last = rows[EMAILS_PAGE - 1];
  const nextCursor =
    rows.length > EMAILS_PAGE && last !== undefined
      ? Buffer.from(JSON.stringify({ c: last.created_at_text, i: last.id })).toString("base64url")
      : null;
  return { items, nextCursor, sent: count!.n };
}

/**
 * Takes lines out of the log. The row stays, so the email does not go again, and one that was
 * still waiting is switched off.
 */
export async function removeEmailsIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly now: Date; readonly ids: readonly string[] },
): Promise<number> {
  if (input.ids.length === 0 || input.ids.length > EMAILS_PAGE || !input.ids.every(isUuid)) {
    throw new MembershipError("invalid_input");
  }
  const removed = await tx<{ id: string }[]>`
    update app.membership_emails
    set hidden_at = ${input.now},
      reason = case when status = 'waiting' then 'switched_off' else reason end,
      status = case when status = 'waiting' then 'not_sent' else status end
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = any(${[...input.ids]}::uuid[]) and hidden_at is null
    returning id::text as id
  `;
  if (removed.length > 0) {
    await audit(
      tx,
      input.actorUserId,
      MEMBERSHIP_AUDIT.emailsRemoved,
      removed.map((row) => row.id),
    );
  }
  return removed.length;
}

/** A test that was sent, ids only. */
export async function auditTestEmailIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly communityId: string },
): Promise<void> {
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.testSent, [input.communityId]);
}
