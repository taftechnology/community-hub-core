import { newId, type AppTransaction } from "@community-hub/db";
import { personNameSearch, recordPersonActivity, visiblePersonIds } from "@community-hub/people";

import { addDays } from "../domain/dates.js";
import { MembershipError } from "../domain/error.js";
import {
  MAX_SEARCH,
  MEMBERSHIPS_PAGE,
  MEMBERSHIP_STATES,
  canSetStatus,
  parseMembershipNumber,
  parseNotes,
  statusOf,
  type MembershipState,
} from "../domain/membership.js";
import type { MembershipStatus, PlanType } from "../domain/values.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { lockSettings, takeInvoiceNumber, takeNumber } from "./counters.js";
import { queueEmail } from "./email-queue.js";
import { activeUntilSql, liveRepeat, shownMemberships } from "./held.js";
import { isUuid } from "./ids.js";
import type { MembershipSealer } from "./ports.js";
import {
  priceEdit,
  priceJoin,
  priceRenewal,
  termsOf,
  type PricedTerm,
  type TermRecord,
} from "./pricing.js";
import { audit } from "./record.js";

// A community's memberships. Every query names the organisation and community as well as relying
// on RLS. The membership of a hidden contact is not listed, counted or found, and takes no write.
// No function takes an amount: the plan gives it.

const NOTES_LABEL = "membership.notes";
// The people module's own labels, under which a contact's columns were sealed.
const EMAIL_LABEL = "people.email";
const PHONE_LABEL = "people.phone";

export interface MembershipRow {
  readonly id: string;
  readonly version: number;
  readonly number: number;
  readonly personId: string;
  readonly name: string;
  readonly email: string | null;
  /** The plan and dates of the last term, the plan as it was named then. */
  readonly planId: string;
  readonly planName: string;
  readonly planType: PlanType;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly renewalDate: string;
  readonly invoiceNumber: number;
  readonly status: MembershipState;
  readonly emailsEnabled: boolean;
  readonly createdAt: Date;
}

export interface MembershipDetail extends MembershipRow {
  readonly phone: string | null;
  readonly notes: string | null;
  /** The newest first. */
  readonly terms: readonly (TermRecord & { readonly renewalDate: string })[];
}

export interface MembershipCards {
  readonly total: number;
  readonly joinedThisMonth: number;
  readonly active: number;
  readonly publishedPlans: number;
  /** What the last terms of active members on Monthly plans add up to: not money received. */
  readonly monthlyFeesCents: number;
}

export interface ListMembershipsInput {
  readonly today: string;
  /** A name, a membership number or a whole email address. */
  readonly search?: string | undefined;
  readonly status?: MembershipState | undefined;
  readonly cursor?: string | null | undefined;
}

export interface Quote {
  readonly startsOn: string;
  readonly endsOn: string;
  readonly renewalDate: string;
  readonly amountCents: number;
}

export type QuoteInput = { readonly today: string; readonly planId: string } & (
  | { readonly kind: "join"; readonly startsOn: string }
  | { readonly kind: "renew"; readonly membershipId: string; readonly startsOn?: string }
  | { readonly kind: "edit"; readonly membershipId: string; readonly startsOn: string }
);

interface DbMembership {
  id: string;
  version: number;
  number: number;
  person_id: string;
  status: MembershipStatus;
  emails_enabled: boolean;
  notes: Uint8Array | null;
  created_at: Date;
  created_at_text: string;
  given_name: string | null;
  family_name: string | null;
  email: Uint8Array | null;
  phone: Uint8Array | null;
  plan_id: string;
  plan_name: string;
  plan_type: PlanType;
  starts_on: string;
  ends_on: string;
  invoice_number: number;
  live_repeat: boolean;
}

function shownColumns(tx: AppTransaction) {
  return tx`
    m.id::text as id, m.version, m.number, m.person_id::text as person_id, m.status,
    m.emails_enabled, m.notes, m.created_at, m.created_at::text as created_at_text,
    p.given_name, p.family_name, p.email, p.phone, t.plan_id::text as plan_id, t.plan_name,
    t.plan_type, t.starts_on::text as starts_on, t.ends_on::text as ends_on, t.invoice_number,
    ${liveRepeat(tx)} as live_repeat
  `;
}

/** Opens the contact's and the membership's sealed values, with the key opened once if at all. */
export function opener(tx: AppTransaction, sealer: MembershipSealer) {
  let session: ReturnType<MembershipSealer["openExisting"]> | null = null;
  return async (label: string, rowId: string, bytes: Uint8Array | null) => {
    if (bytes === null) {
      return null;
    }
    session ??= sealer.openExisting(tx);
    const open = await session;
    if (open === null) {
      throw new MembershipError("unavailable");
    }
    return open.open({ label, rowId, bytes: new Uint8Array(bytes) });
  };
}

async function toRow(
  open: ReturnType<typeof opener>,
  row: DbMembership,
  today: string,
): Promise<MembershipRow> {
  return {
    id: row.id,
    version: row.version,
    number: row.number,
    personId: row.person_id,
    name: `${row.given_name ?? ""} ${row.family_name ?? ""}`.trim(),
    email: await open(EMAIL_LABEL, row.person_id, row.email),
    planId: row.plan_id,
    planName: row.plan_name,
    planType: row.plan_type,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    renewalDate: addDays(row.ends_on, 1),
    invoiceNumber: row.invoice_number,
    status: statusOf(row.status, { endsOn: row.ends_on }, today, row.live_repeat),
    emailsEnabled: row.emails_enabled,
    createdAt: new Date(row.created_at),
  };
}

const TIMESTAMPTZ_TEXT_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

/** The cursor keeps the time as the text Postgres prints, microseconds and all. */
export function parseCursor(cursor: string): { c: string; i: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      c?: unknown;
      i?: unknown;
    };
    if (typeof parsed.c === "string" && TIMESTAMPTZ_TEXT_RE.test(parsed.c) && isUuid(parsed.i)) {
      return { c: parsed.c, i: parsed.i };
    }
  } catch {
    // Not a cursor.
  }
  throw new MembershipError("invalid_input");
}

// The clause is handed back inside an object: a bare fragment returned from an async function
// would be run as a query of its own.
async function searchClause(tx: AppTransaction, sealer: MembershipSealer, term: string) {
  if (term.includes("@")) {
    const session = await sealer.openExisting(tx);
    const index =
      session === null
        ? null
        : (await session.contactIndexes({ email: term, phone: null })).emailBidx;
    return { clause: index === null ? tx`and false` : tx`and p.email_bidx = ${index}` };
  }
  const number = parseMembershipNumber(term);
  return {
    clause: number === null ? personNameSearch(tx, term) : tx`and m.number = ${number}`,
  };
}

function statusClause(tx: AppTransaction, status: MembershipState, today: string) {
  switch (status) {
    case "active":
      return tx`and m.status = 'active' and ${activeUntilSql(tx)} >= ${today}::date`;
    case "expired":
      return tx`and m.status = 'active' and ${activeUntilSql(tx)} < ${today}::date`;
    default:
      return tx`and m.status = ${status}`;
  }
}

/** 50 at a time, newest first. */
export async function listMembershipsIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: ListMembershipsInput,
): Promise<{ items: MembershipRow[]; nextCursor: string | null }> {
  const term = (input.search ?? "").trim();
  if (
    term.length > MAX_SEARCH ||
    (input.status !== undefined && !MEMBERSHIP_STATES.includes(input.status))
  ) {
    throw new MembershipError("invalid_input");
  }
  const after = input.cursor ? parseCursor(input.cursor) : null;
  const search = term === "" ? null : await searchClause(tx, deps.sealer, term);
  const rows = await tx<DbMembership[]>`
    select ${shownColumns(tx)}
    ${shownMemberships(tx)}
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
      ${search === null ? tx`` : search.clause}
      ${input.status === undefined ? tx`` : statusClause(tx, input.status, input.today)}
      ${
        after === null
          ? tx``
          : tx`and (m.created_at, m.id) < (${after.c}::text::timestamptz, ${after.i}::uuid)`
      }
    order by m.created_at desc, m.id desc
    limit ${MEMBERSHIPS_PAGE + 1}
  `;
  const open = opener(tx, deps.sealer);
  const items: MembershipRow[] = [];
  for (const row of rows.slice(0, MEMBERSHIPS_PAGE)) {
    items.push(await toRow(open, row, input.today));
  }
  const last = rows[MEMBERSHIPS_PAGE - 1];
  const nextCursor =
    rows.length > MEMBERSHIPS_PAGE && last !== undefined
      ? Buffer.from(JSON.stringify({ c: last.created_at_text, i: last.id })).toString("base64url")
      : null;
  return { items, nextCursor };
}

/** The four cards. "This month" is the community's own. */
export async function membershipCardsIn(
  tx: AppTransaction,
  input: { readonly today: string; readonly timeZone: string },
): Promise<MembershipCards> {
  const [members] = await tx<
    { total: number; joined: number; active: number; monthly_fees: string }[]
  >`
    select count(*)::int as total,
      count(*) filter (
        where to_char(m.created_at at time zone ${input.timeZone}, 'YYYY-MM') =
          ${input.today.slice(0, 7)}
      )::int as joined,
      count(*) filter (
        where m.status = 'active' and ${activeUntilSql(tx)} >= ${input.today}::date
      )::int as active,
      coalesce(sum(t.amount_cents) filter (
        where m.status = 'active' and ${activeUntilSql(tx)} >= ${input.today}::date
          and t.plan_type = 'monthly'
      ), 0)::text as monthly_fees
    ${shownMemberships(tx)}
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
  `;
  const [plans] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.membership_plans
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and status = 'published' and deleted_at is null
  `;
  return {
    total: members!.total,
    joinedThisMonth: members!.joined,
    active: members!.active,
    publishedPlans: plans!.n,
    monthlyFeesCents: Number(members!.monthly_fees),
  };
}

async function shownRow(tx: AppTransaction, id: string): Promise<DbMembership | null> {
  if (!isUuid(id)) {
    return null;
  }
  const rows = await tx<DbMembership[]>`
    select ${shownColumns(tx)}
    ${shownMemberships(tx)}
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
      and m.id = ${id}::uuid
  `;
  return rows[0] ?? null;
}

/** One membership with its notes and every term, or null when there is none to show. */
export async function readMembershipIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: { readonly id: string; readonly today: string },
): Promise<MembershipDetail | null> {
  const row = await shownRow(tx, input.id);
  if (row === null) {
    return null;
  }
  const open = opener(tx, deps.sealer);
  const terms = await termsOf(tx, row.id);
  return {
    ...(await toRow(open, row, input.today)),
    phone: await open(PHONE_LABEL, row.person_id, row.phone),
    notes: await open(NOTES_LABEL, row.id, row.notes),
    terms: terms.reverse().map((term) => ({ ...term, renewalDate: addDays(term.endsOn, 1) })),
  };
}

/** The price and dates saving would give. It saves nothing. */
export async function quoteMembershipIn(tx: AppTransaction, input: QuoteInput): Promise<Quote> {
  let term: PricedTerm | TermRecord;
  if (input.kind === "join") {
    term = await priceJoin(tx, input);
  } else {
    const row = await shownRow(tx, input.membershipId);
    if (row === null) {
      throw new MembershipError("not_found");
    }
    const terms = await termsOf(tx, row.id);
    term =
      input.kind === "renew"
        ? await priceRenewal(tx, terms, input)
        : ((await priceEdit(tx, terms, input)) ?? terms.at(-1)!);
  }
  return {
    startsOn: term.startsOn,
    endsOn: term.endsOn,
    renewalDate: addDays(term.endsOn, 1),
    amountCents: term.amountCents,
  };
}

/** The plans a membership holds: of its last term, and of each term that has not ended. */
function plansHeld(
  terms: readonly { readonly planId: string; readonly endsOn: string }[],
  today: string,
): string[] {
  return [
    ...new Set(
      terms
        .filter((term, index) => index === terms.length - 1 || term.endsOn >= today)
        .map((term) => term.planId),
    ),
  ];
}

/**
 * The person's memberships, of any status, that hold one of the plans: by their last term, or by a
 * term that has not ended. The settings row must be locked.
 */
export async function membershipsHolding(
  tx: AppTransaction,
  input: {
    readonly personId: string;
    readonly planIds: string[];
    readonly exceptId: string | null;
    readonly today: string;
  },
): Promise<{ id: string; status: MembershipStatus }[]> {
  return tx<{ id: string; status: MembershipStatus }[]>`
    select m.id::text as id, m.status
    from app.memberships m
    where m.org_id = current_setting('app.org_id')::uuid
      and m.community_id = current_setting('app.community_id')::uuid
      and m.person_id = ${input.personId}::uuid
      and (${input.exceptId}::uuid is null or m.id <> ${input.exceptId}::uuid)
      and exists (
        select 1 from app.membership_terms t
        where t.org_id = m.org_id and t.community_id = m.community_id and t.membership_id = m.id
          and t.plan_id = any(${input.planIds}::uuid[])
          and (
            t.ends_on >= ${input.today}::date
            or t.starts_on = (
              select max(other.starts_on) from app.membership_terms other
              where other.org_id = m.org_id and other.community_id = m.community_id
                and other.membership_id = m.id
            )
          )
      )
    order by m.number
  `;
}

/**
 * `already_member` when another Pending, Active or Expired membership of the person holds one of
 * the plans. The settings row must be locked.
 */
export async function ensureNotHeld(
  tx: AppTransaction,
  input: Parameters<typeof membershipsHolding>[1],
): Promise<void> {
  const held = await membershipsHolding(tx, input);
  if (held.some((membership) => membership.status !== "inactive")) {
    throw new MembershipError("already_member");
  }
}

/** A term that has ended when it is added is marked, so no "Membership expired" line follows. */
export async function insertTerm(
  tx: AppTransaction,
  input: {
    readonly membershipId: string;
    readonly term: PricedTerm;
    readonly actorUserId: string | null;
    readonly today: string;
    readonly now: Date;
  },
): Promise<string> {
  const id = newId();
  const { term } = input;
  await tx`
    insert into app.membership_terms
      (org_id, community_id, id, membership_id, plan_id, plan_name, plan_type, starts_on, ends_on,
       amount_cents, invoice_number, expired_noted_at, created_by, created_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, ${input.membershipId}::uuid, ${term.planId}::uuid, ${term.planName},
      ${term.planType}, ${term.startsOn}::date, ${term.endsOn}::date, ${term.amountCents},
      ${await takeInvoiceNumber(tx)}, ${term.endsOn < input.today ? input.now : null},
      ${input.actorUserId}::uuid, ${input.now})
  `;
  return id;
}

async function sealNotes(
  tx: AppTransaction,
  sealer: MembershipSealer,
  id: string,
  notes: string | null,
): Promise<Buffer | null> {
  if (notes === null) {
    return null;
  }
  const session = await sealer.openOrCreate(tx);
  return Buffer.from(await session.seal({ label: NOTES_LABEL, rowId: id, value: notes }));
}

/**
 * Gives a contact a plan. The contact must be a visible adult of the community, or
 * `contact_gone`. `actorUserId` is null when no staff member added it.
 */
export async function createMembershipIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: {
    readonly actorUserId: string | null;
    readonly now: Date;
    readonly today: string;
    readonly personId: string;
    readonly planId: string;
    readonly startsOn: string;
    readonly status: "active" | "pending";
    readonly notes: string | null;
    /** Queue the welcome email: only for Active, and not for a term that has ended. */
    readonly sendWelcome?: boolean | undefined;
  },
): Promise<{ id: string; termId: string }> {
  if (input.status !== "active" && input.status !== "pending") {
    throw new MembershipError("invalid_input");
  }
  const notes = parseNotes(input.notes);
  await lockSettings(tx);
  if (
    !isUuid(input.personId) ||
    (await visiblePersonIds(tx, [input.personId], { childView: "presence", lock: "share" }))
      .length === 0
  ) {
    throw new MembershipError("contact_gone");
  }
  const term = await priceJoin(tx, input);
  await ensureNotHeld(tx, {
    personId: input.personId,
    planIds: [term.planId],
    exceptId: null,
    today: input.today,
  });
  return insertMembershipIn(tx, deps, { ...input, notes, term });
}

/**
 * Writes a membership with its first term. The settings row must be locked, and the contact and
 * the one-of-a-plan rule checked. `term` is the price and dates, however they were made.
 */
export async function insertMembershipIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: {
    readonly actorUserId: string | null;
    readonly now: Date;
    readonly today: string;
    readonly personId: string;
    readonly status: "active" | "pending";
    readonly notes: string | null;
    readonly sendWelcome?: boolean | undefined;
    readonly term: PricedTerm;
  },
): Promise<{ id: string; termId: string }> {
  const { term, notes } = input;
  const id = newId();
  await tx`
    insert into app.memberships
      (org_id, community_id, id, version, number, person_id, status, notes, created_by,
       created_at, updated_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 1, ${await takeNumber(tx)}, ${input.personId}::uuid, ${input.status},
      ${await sealNotes(tx, deps.sealer, id, notes)}, ${input.actorUserId}::uuid, ${input.now},
      ${input.now})
  `;
  const termId = await insertTerm(tx, { ...input, membershipId: id });
  if (input.sendWelcome === true && input.status === "active" && term.endsOn >= input.today) {
    await queueEmail(tx, { membershipId: id, termId, kind: "welcome", now: input.now });
  }
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.created, [id, termId]);
  await recordPersonActivity(tx, {
    personId: input.personId,
    kind: "membership_added",
    actorUserId: input.actorUserId,
    now: input.now,
    detail: { membershipId: id, planName: term.planName },
  });
  return { id, termId };
}

interface Locked {
  readonly id: string;
  readonly version: number;
  readonly personId: string;
  readonly status: MembershipStatus;
  /** The first one first. */
  readonly terms: readonly TermRecord[];
}

/**
 * Locks a membership for a write. The contact is locked first, the order an erasure takes them in.
 * `not_found` when there is none, or its contact is hidden.
 */
export async function lockMembership(tx: AppTransaction, id: string): Promise<Locked> {
  const [found] = !isUuid(id)
    ? []
    : await tx<{ person_id: string }[]>`
        select person_id::text as person_id from app.memberships
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and id = ${id}::uuid
      `;
  if (
    found === undefined ||
    (await visiblePersonIds(tx, [found.person_id], { childView: "presence", lock: "share" }))
      .length === 0
  ) {
    throw new MembershipError("not_found");
  }
  const [row] = await tx<{ version: number; status: MembershipStatus }[]>`
    select version, status from app.memberships
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid
    for update
  `;
  if (row === undefined) {
    throw new MembershipError("not_found");
  }
  return {
    id,
    version: row.version,
    personId: found.person_id,
    status: row.status,
    terms: await termsOf(tx, id),
  };
}

/**
 * Saves the notes, the member's own email switch, and the plan and start of the last term, over
 * the version the caller read. A change of plan or start works out the price and end date again.
 * The term stays the same row, so an email that has gone for it does not go again.
 */
export async function updateMembershipIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly today: string;
    readonly id: string;
    readonly version: number;
    readonly planId: string;
    readonly startsOn: string;
    readonly notes: string | null;
    readonly emailsEnabled: boolean;
  },
): Promise<void> {
  const notes = parseNotes(input.notes);
  await lockSettings(tx);
  const row = await lockMembership(tx, input.id);
  if (row.version !== input.version) {
    throw new MembershipError("conflict");
  }
  const term = await priceEdit(tx, row.terms, input);
  if (term !== null) {
    if (row.status !== "inactive") {
      await ensureNotHeld(tx, {
        personId: row.personId,
        planIds: plansHeld([...row.terms.slice(0, -1), term], input.today),
        exceptId: row.id,
        today: input.today,
      });
    }
    await tx`
      update app.membership_terms
      set plan_id = ${term.planId}::uuid, plan_name = ${term.planName},
        plan_type = ${term.planType}, starts_on = ${term.startsOn}::date,
        ends_on = ${term.endsOn}::date, amount_cents = ${term.amountCents},
        expired_noted_at = case
          when ${term.endsOn}::date >= ${input.today}::date then null else expired_noted_at end
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${row.terms.at(-1)!.id}::uuid
    `;
  }
  await tx`
    update app.memberships
    set version = version + 1, notes = ${await sealNotes(tx, deps.sealer, row.id, notes)},
      emails_enabled = ${input.emailsEnabled}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${row.id}::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.updated, [row.id]);
}

/** Adds a term at the full price, with its own invoice number, and makes the membership Active. */
export async function renewMembershipIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string | null;
    readonly now: Date;
    readonly today: string;
    readonly id: string;
    readonly version: number;
    readonly planId: string;
    readonly startsOn?: string | undefined;
  },
): Promise<{ termId: string }> {
  await lockSettings(tx);
  const row = await lockMembership(tx, input.id);
  if (row.version !== input.version) {
    throw new MembershipError("conflict");
  }
  const term = await priceRenewal(tx, row.terms, {
    planId: input.planId,
    today: input.today,
    ...(input.startsOn === undefined ? {} : { startsOn: input.startsOn }),
  });
  await ensureNotHeld(tx, {
    personId: row.personId,
    planIds: plansHeld([...row.terms, term], input.today),
    exceptId: row.id,
    today: input.today,
  });
  return addRenewalIn(tx, { ...input, membershipId: row.id, personId: row.personId, term });
}

/**
 * Adds a later term, makes the membership Active and writes "Renewed membership". The settings row,
 * the contact and the membership must be locked.
 */
export async function addRenewalIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string | null;
    readonly now: Date;
    readonly today: string;
    readonly membershipId: string;
    readonly personId: string;
    readonly term: PricedTerm;
  },
): Promise<{ termId: string }> {
  const { term } = input;
  const termId = await insertTerm(tx, input);
  await tx`
    update app.memberships
    set version = version + 1, status = 'active', updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.membershipId}::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.renewed, [input.membershipId, termId]);
  await recordPersonActivity(tx, {
    personId: input.personId,
    kind: "membership_renewed",
    actorUserId: input.actorUserId,
    now: input.now,
    detail: { membershipId: input.membershipId, planName: term.planName },
  });
  return { termId };
}

/** Activate and Make inactive. A membership whose term has ended is renewed, not activated. */
export async function setMembershipStatusIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly today: string;
    readonly id: string;
    readonly status: "active" | "inactive";
    /** Queue the welcome email when activating. */
    readonly sendWelcome?: boolean | undefined;
  },
): Promise<void> {
  if (input.status !== "active" && input.status !== "inactive") {
    throw new MembershipError("invalid_input");
  }
  if (input.status === "active") {
    await lockSettings(tx);
  }
  const row = await lockMembership(tx, input.id);
  const last = row.terms.at(-1)!;
  if (!canSetStatus(row.status, input.status, last, input.today)) {
    throw new MembershipError(
      input.status === "active" && last.endsOn < input.today ? "term_ended" : "invalid_status",
    );
  }
  if (input.status === "active") {
    await ensureNotHeld(tx, {
      personId: row.personId,
      planIds: plansHeld(row.terms, input.today),
      exceptId: row.id,
      today: input.today,
    });
  }
  await tx`
    update app.memberships
    set version = version + 1, status = ${input.status}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${row.id}::uuid
  `;
  if (input.status === "active" && input.sendWelcome === true) {
    await queueEmail(tx, {
      membershipId: row.id,
      termId: last.id,
      kind: "welcome",
      now: input.now,
    });
  }
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.statusChanged, [row.id]);
  await recordPersonActivity(tx, {
    personId: row.personId,
    kind: "membership_status_changed",
    actorUserId: input.actorUserId,
    now: input.now,
    detail: { membershipId: row.id, planName: last.planName, status: input.status },
  });
}

/** Removes the membership, its terms and its emails from the log. The contact stays. */
export async function deleteMembershipIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<void> {
  const row = await lockMembership(tx, input.id);
  await tx`
    delete from app.membership_emails
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and membership_id = ${row.id}::uuid
  `;
  await tx`
    delete from app.membership_terms
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and membership_id = ${row.id}::uuid
  `;
  await tx`
    delete from app.memberships
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${row.id}::uuid
  `;
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.deleted, [row.id]);
}
