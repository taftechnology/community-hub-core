// Joining on the parish's website (spec "Joining and paying online"): the public list of plans,
// the quote, opening a request, saving a Pending member where payment isn't offered, and erasing
// what was never paid. Every query names the organisation and community.

import { newId, type AppTransaction } from "@community-hub/db";
import { lockUnpaidPaymentsIn } from "@community-hub/giving";
import { PeopleError, visiblePersonIds } from "@community-hub/people";

import { addDays, isDateOnly } from "../domain/dates.js";
import { MembershipError } from "../domain/error.js";
import { splitName, type JoinDetails } from "../domain/join.js";
import { parseStartDate } from "../domain/membership.js";
import { joinTerm } from "../domain/term.js";
import type { AttentionReason, PaymentState, PlanType } from "../domain/values.js";
import { lockSettings } from "./counters.js";
import { insertMembershipIn, membershipsHolding } from "./memberships.js";
import { offeredPlan } from "./plans.js";
import type { MembershipSealer, MembershipSealSession } from "./ports.js";
import type { PricedTerm } from "./pricing.js";

/** How long a request that was never paid is kept. */
const UNPAID_HOURS = 7 * 24;

// The labels the columns declare in db/schema.ts, which cannot import this file; db/schema.test.ts
// keeps them equal.
export const PAYER_LABELS = {
  name: "membership.membership_payments.name",
  email: "membership.membership_payments.email",
  phone: "membership.membership_payments.phone",
  notes: "membership.membership_payments.notes",
} as const;

/**
 * Finds the one adult contact a payer is, or makes one, inside the caller's transaction, as the
 * other public forms do. Null when there is no single contact to use. The regional service writes
 * it: a contact is never changed, and a deleted one and a child's are never answered.
 */
export type ResolveMemberContact = (
  tx: AppTransaction,
  input: {
    readonly orgId: string;
    readonly communityId: string;
    readonly requestId: string;
    readonly givenName: string;
    readonly familyName: string;
    readonly email: string;
    readonly phone: string | null;
  },
) => Promise<string | null>;

export interface PublicPlan {
  readonly id: string;
  readonly name: string;
  readonly type: PlanType;
  readonly priceCents: number;
  /** The month the year starts in, for a part-year price. */
  readonly termStartMonth: number | null;
  readonly partYearPrice: boolean;
  readonly description: string | null;
  readonly features: readonly string[];
}

/** The published plans that are not deleted, oldest first, by an allow-list of columns. */
export async function publishedPlansIn(tx: AppTransaction): Promise<PublicPlan[]> {
  const rows = await tx<
    {
      id: string;
      name: string;
      type: PlanType;
      price_cents: number;
      term_start_month: number | null;
      part_year_price: boolean;
      description: string | null;
      features: string[];
    }[]
  >`
    select id::text as id, name, type, price_cents, term_start_month, part_year_price,
      description, features
    from app.membership_plans
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and status = 'published' and deleted_at is null
    order by created_at, id
  `;
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    priceCents: row.price_cents,
    termStartMonth: row.term_start_month,
    partYearPrice: row.part_year_price,
    description: row.description,
    features: row.features,
  }));
}

/** The plan as the payer of this request saw it, or null when the request is gone. */
export async function requestPlanNameIn(
  tx: AppTransaction,
  requestId: string,
): Promise<string | null> {
  const [row] = await tx<{ plan_name: string }[]>`
    select plan_name from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${requestId}::uuid
  `;
  return row?.plan_name ?? null;
}

export interface JoinQuote extends PricedTerm {
  readonly renewalDate: string;
}

export interface JoinPlanInput {
  readonly planId: string;
  /** Annual only: from today to a year ahead. A Monthly plan starts today. */
  readonly startsOn?: string | undefined;
  /** The community's day. */
  readonly today: string;
}

/** The price and dates of joining, by the server's own reckoning. */
export async function quoteJoinIn(tx: AppTransaction, input: JoinPlanInput): Promise<JoinQuote> {
  const plan = await offeredPlan(tx, input.planId);
  let startsOn = input.today;
  if (plan.type === "annual") {
    const asked = input.startsOn;
    if (asked === undefined || !isDateOnly(asked) || asked < input.today) {
      throw new MembershipError("invalid_input");
    }
    startsOn = asked;
  }
  const term = joinTerm(plan, parseStartDate(startsOn, input.today));
  return {
    planId: plan.id,
    planName: plan.name,
    planType: plan.type,
    ...term,
    renewalDate: addDays(term.endsOn, 1),
  };
}

export interface NewRequest {
  readonly id: string;
  readonly state: PaymentState;
  readonly attentionReason: AttentionReason | null;
  readonly paymentId: string | null;
  readonly term: PricedTerm;
  readonly gstIncluded: boolean;
  /** Null for a later payment of a request whose payer was erased. */
  readonly details: JoinDetails | null;
  readonly subscriptionId?: string | null;
  readonly now: Date;
}

export async function pricesIncludeGst(tx: AppTransaction): Promise<boolean> {
  const [row] = await tx<{ prices_include_gst: boolean }[]>`
    select prices_include_gst from app.membership_settings
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  return row?.prices_include_gst ?? false;
}

async function sealOptional(
  session: MembershipSealSession,
  label: string,
  rowId: string,
  value: string | null,
): Promise<Buffer | null> {
  return value === null ? null : Buffer.from(await session.seal({ label, rowId, value }));
}

/** Writes one request, the payer's details sealed under the community key for its own id. */
export async function insertRequest(
  tx: AppTransaction,
  sealer: MembershipSealer,
  input: NewRequest,
): Promise<void> {
  const session = await sealer.openOrCreate(tx);
  const { details, term, id } = input;
  const name = await sealOptional(session, PAYER_LABELS.name, id, details?.name ?? null);
  const email = await sealOptional(session, PAYER_LABELS.email, id, details?.email ?? null);
  const phone = await sealOptional(
    session,
    PAYER_LABELS.phone,
    id,
    details === null || details.phone === "" ? null : details.phone,
  );
  const notes = await sealOptional(session, PAYER_LABELS.notes, id, details?.notes ?? null);
  await tx`
    insert into app.membership_payments
      (org_id, community_id, id, state, attention_reason, payment_id, subscription_id, plan_id,
       plan_name, plan_type, starts_on, ends_on, amount_cents, gst_included, name, email, phone,
       notes, created_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, ${input.state}, ${input.attentionReason}, ${input.paymentId}::uuid,
      ${input.subscriptionId ?? null}::uuid, ${term.planId}::uuid, ${term.planName},
      ${term.planType}, ${term.startsOn}::date, ${term.endsOn}::date, ${term.amountCents},
      ${input.gstIncluded}, ${name}, ${email}, ${phone}, ${notes}, ${input.now})
  `;
}

/**
 * Opens a request that is to be paid. `openPayment` writes the ledger's payment for this request's
 * id and the amount worked out here, and the request is written after it: its payment can't be
 * set later. The amount never comes from outside.
 */
export async function openJoinRequestIn<Payment extends { readonly paymentId: string }>(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer; readonly now: () => Date },
  input: JoinPlanInput & { readonly details: JoinDetails },
  openPayment: (request: {
    readonly requestId: string;
    readonly amountCents: number;
  }) => Promise<Payment>,
): Promise<{ requestId: string; quote: JoinQuote; payment: Payment }> {
  const quote = await quoteJoinIn(tx, input);
  const requestId = newId();
  const payment = await openPayment({ requestId, amountCents: quote.amountCents });
  await insertRequest(tx, deps.sealer, {
    id: requestId,
    state: "waiting",
    attentionReason: null,
    paymentId: payment.paymentId,
    term: quote,
    gstIncluded: await pricesIncludeGst(tx),
    details: input.details,
    now: deps.now(),
  });
  return { requestId, quote, payment };
}

// What the people rules refuse, they refuse every time.
const REFUSED_CONTACT: readonly string[] = [
  "invalid_name",
  "invalid_email",
  "invalid_phone",
  "duplicate_email",
  "duplicate_phone",
  "duplicate_deleted",
];

/** The contact of a payer, or null when there is none to use. */
export async function contactOf(
  tx: AppTransaction,
  resolve: ResolveMemberContact,
  scope: { readonly orgId: string; readonly communityId: string },
  requestId: string,
  details: { readonly name: string; readonly email: string; readonly phone: string | null },
): Promise<string | null> {
  const names = splitName(details.name);
  if (names === null) {
    return null;
  }
  try {
    return await resolve(tx, {
      orgId: scope.orgId,
      communityId: scope.communityId,
      requestId,
      givenName: names.given,
      familyName: names.family,
      email: details.email,
      phone: details.phone,
    });
  } catch (error) {
    if (error instanceof PeopleError && REFUSED_CONTACT.includes(error.code)) {
      return null;
    }
    throw error;
  }
}

/** Locks the contact and answers whether it is one a membership may have: visible and an adult. */
export async function lockAdult(tx: AppTransaction, personId: string): Promise<boolean> {
  const found = await visiblePersonIds(tx, [personId], { childView: "presence", lock: "share" });
  return found.length === 1;
}

/**
 * The form where payment isn't offered: a Pending member, and no email. Where it can't be saved,
 * the request goes to "Needs attention". The answer is the same every way, so the form never says
 * who is a member.
 */
export async function joinWithoutPaymentIn(
  tx: AppTransaction,
  deps: {
    readonly sealer: MembershipSealer;
    readonly now: () => Date;
    readonly resolveContact: ResolveMemberContact;
  },
  scope: { readonly orgId: string; readonly communityId: string },
  input: JoinPlanInput & { readonly details: JoinDetails },
): Promise<{ quote: JoinQuote }> {
  const quote = await quoteJoinIn(tx, input);
  const requestId = newId();
  const now = deps.now();
  // Before the contact: making one writes an audit row, which other settings holders wait for.
  await lockSettings(tx);
  const personId = await contactOf(tx, deps.resolveContact, scope, requestId, input.details);
  let reason: AttentionReason | null = null;
  if (personId === null || !(await lockAdult(tx, personId))) {
    reason = "no_single_contact";
  } else {
    const held = await membershipsHolding(tx, {
      personId,
      planIds: [quote.planId],
      exceptId: null,
      today: input.today,
    });
    if (held.some((membership) => membership.status !== "inactive")) {
      reason = "already_has_plan";
    } else {
      await insertMembershipIn(tx, deps, {
        actorUserId: null,
        now,
        today: input.today,
        personId,
        status: "pending",
        notes: input.details.notes,
        term: quote,
      });
    }
  }
  if (reason !== null) {
    await insertRequest(tx, deps.sealer, {
      id: requestId,
      state: "attention",
      attentionReason: reason,
      paymentId: null,
      term: quote,
      gstIncluded: await pricesIncludeGst(tx),
      details: input.details,
      now,
    });
  }
  return { quote };
}

/**
 * Deletes a waiting request and writes it again as a stub with no name, email, phone or notes: the
 * app role can't update a name or an email. A payment confirmed later is still listed from the stub.
 * False when no waiting request has this id.
 */
async function stubRequest(tx: AppTransaction, id: string): Promise<boolean> {
  const [row] = await tx<
    {
      payment_id: string | null;
      subscription_id: string | null;
      plan_id: string;
      plan_name: string;
      plan_type: PlanType;
      starts_on: string;
      ends_on: string;
      amount_cents: number;
      gst_included: boolean;
      created_at: string;
    }[]
  >`
    delete from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid and state = 'waiting'
    returning payment_id::text as payment_id, subscription_id::text as subscription_id,
      plan_id::text as plan_id, plan_name, plan_type, starts_on::text as starts_on,
      ends_on::text as ends_on, amount_cents, gst_included, created_at::text as created_at
  `;
  if (row === undefined) {
    return false;
  }
  await tx`
    insert into app.membership_payments
      (org_id, community_id, id, state, payment_id, subscription_id, plan_id, plan_name,
       plan_type, starts_on, ends_on, amount_cents, gst_included, created_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 'waiting', ${row.payment_id}::uuid, ${row.subscription_id}::uuid,
      ${row.plan_id}::uuid, ${row.plan_name}, ${row.plan_type}, ${row.starts_on}::date,
      ${row.ends_on}::date, ${row.amount_cents}, ${row.gst_included},
      ${row.created_at}::text::timestamptz)
  `;
  return true;
}

/**
 * For a request whose payment page the provider refused to open: erases the payer from it, so the
 * same transaction can save the person without payment and keep no second copy. The payment is
 * locked first. False, with nothing changed, when the payment isn't an unpaid one, something else
 * holds its row, or no waiting request has this id.
 */
export async function forgetRefusedRequestIn(
  tx: AppTransaction,
  scope: { readonly orgId: string; readonly communityId: string },
  request: { readonly requestId: string; readonly paymentId: string },
): Promise<boolean> {
  const unpaid = await lockUnpaidPaymentsIn(tx, scope, [request.paymentId]);
  return unpaid.length > 0 && stubRequest(tx, request.requestId);
}

/**
 * Erases the payer from this community's requests that were never paid, 7 days after they were
 * made. Each is deleted and written again as a stub with no name, email, phone or notes, so that a
 * payment confirmed later is still listed and its repeat can be stopped. A request that is
 * finished, that needs attention, or whose payment took money is never touched. It answers how
 * many were erased.
 */
export async function eraseUnpaidRequestsIn(
  tx: AppTransaction,
  scope: { readonly orgId: string; readonly communityId: string },
  now: Date,
): Promise<number> {
  // One that still names its payer: a stub is not written again.
  const old = await tx<{ id: string; payment_id: string | null }[]>`
    select id::text as id, payment_id::text as payment_id from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and state = 'waiting' and name is not null
      and created_at < ${new Date(now.getTime() - UNPAID_HOURS * 3_600_000)}
  `;
  // The payments first, then the requests: the order the ledger's events lock them in.
  const unpaid = await lockUnpaidPaymentsIn(
    tx,
    scope,
    old.flatMap((row) => (row.payment_id === null ? [] : [row.payment_id])),
  );
  let erased = 0;
  for (const { id, payment_id: paymentId } of old) {
    if (paymentId !== null && !unpaid.includes(paymentId)) {
      continue;
    }
    if (await stubRequest(tx, id)) {
      erased += 1;
    }
  }
  return erased;
}
