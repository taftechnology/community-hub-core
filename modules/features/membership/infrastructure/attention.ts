// "Needs attention" (spec "Joining and paying online"): what staff do with a paid request core
// couldn't finish. Every query names the organisation and community.
//
// Locks, in the ledger's order: the payment, the request, the community's settings row, the contact
// (FOR SHARE), the membership, then the repeat.

import type { AppTransaction } from "@community-hub/db";
import {
  lockMembershipPaymentIn,
  readMembershipPaymentsIn,
  settleReviewedMembershipPaymentIn,
  type MembershipPaymentMoney,
} from "@community-hub/giving";

import { addDays, todayIn } from "../domain/dates.js";
import { MembershipError } from "../domain/error.js";
import { repeatTerm } from "../domain/join.js";
import { renewalTerm } from "../domain/term.js";
import type { AttentionReason, PlanType } from "../domain/values.js";
import { MEMBERSHIP_AUDIT } from "./audit.js";
import { lockSettings } from "./counters.js";
import { isUuid } from "./ids.js";
import { PAYER_LABELS, lockAdult } from "./join.js";
import {
  addRenewalIn,
  ensureNotHeld,
  insertMembershipIn,
  membershipsHolding,
  opener,
  parseCursor,
} from "./memberships.js";
import {
  finish,
  hasLiveRepeat,
  lockMembershipRow,
  openDetails,
  readRequest,
  type Request,
} from "./payments.js";
import type { MembershipSealer } from "./ports.js";
import { termsOf, type PricedTerm } from "./pricing.js";
import { audit } from "./record.js";
import { linkRepeatIn, lockRepeatIn, markRepeatForCancelIn } from "./repeats.js";

const ATTENTION_PAGE = 50;

interface Scope {
  readonly orgId: string;
  readonly communityId: string;
}

/**
 * Money that is held: what was taken is known, it isn't disputed and it hasn't all gone back. A
 * refund still waiting for its answer counts as gone, so nothing is bought with it.
 */
function held(money: MembershipPaymentMoney | undefined): money is MembershipPaymentMoney {
  return (
    money !== undefined &&
    (money.status === "paid" || money.status === "review") &&
    money.takenCents !== null &&
    money.takenCents - money.refundedCents - (money.pendingRefundCents ?? 0) > 0
  );
}

/** Nothing is held: no payment, or one refunded in whole. An unknown amount is Stripe's to settle. */
function nothingHeld(money: MembershipPaymentMoney | undefined): boolean {
  return (
    money === undefined || (money.takenCents !== null && money.refundedCents >= money.takenCents)
  );
}

export interface AttentionRequest {
  readonly id: string;
  /** Null, with the email, when the payer was erased before the payment came. */
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly planName: string;
  readonly planType: PlanType;
  readonly startsOn: string;
  readonly endsOn: string;
  /** What was asked. */
  readonly amountCents: number;
  /** 0 without a payment, and `null` when core doesn't know it. */
  readonly takenCents: number | null;
  readonly paidAt: Date | null;
  readonly refundedCents: number;
  readonly reason: AttentionReason;
  readonly repeats: boolean;
  readonly canRefund: boolean;
  readonly canFinish: boolean;
  readonly canRemove: boolean;
}

/** 50 at a time, oldest first. The key is opened only when there is a row to show. */
export async function listAttentionIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  scope: Scope,
  input: { readonly cursor?: string | null | undefined },
): Promise<{ requests: AttentionRequest[]; nextCursor: string | null; total: number }> {
  const after = input.cursor ? parseCursor(input.cursor) : null;
  const rows = await tx<
    {
      id: string;
      name: Uint8Array | null;
      email: Uint8Array | null;
      phone: Uint8Array | null;
      plan_name: string;
      plan_type: PlanType;
      starts_on: string;
      ends_on: string;
      amount_cents: number;
      attention_reason: AttentionReason;
      payment_id: string | null;
      subscription_id: string | null;
      created_at_text: string;
    }[]
  >`
    select id::text as id, name, email, phone, plan_name, plan_type,
      starts_on::text as starts_on, ends_on::text as ends_on, amount_cents, attention_reason,
      payment_id::text as payment_id, subscription_id::text as subscription_id,
      created_at::text as created_at_text
    from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and state = 'attention'
      ${
        after === null
          ? tx``
          : tx`and (created_at, id) > (${after.c}::text::timestamptz, ${after.i}::uuid)`
      }
    order by created_at, id
    limit ${ATTENTION_PAGE + 1}
  `;
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and state = 'attention'
  `;
  const page = rows.slice(0, ATTENTION_PAGE);
  const money = await readMembershipPaymentsIn(
    tx,
    scope,
    page.flatMap((row) => (row.payment_id === null ? [] : [row.payment_id])),
  );
  const open = opener(tx, deps.sealer);
  const requests: AttentionRequest[] = [];
  for (const row of page) {
    const paid = row.payment_id === null ? undefined : money.get(row.payment_id);
    requests.push({
      id: row.id,
      name: await open(PAYER_LABELS.name, row.id, row.name),
      email: await open(PAYER_LABELS.email, row.id, row.email),
      phone: await open(PAYER_LABELS.phone, row.id, row.phone),
      planName: row.plan_name,
      planType: row.plan_type,
      startsOn: row.starts_on,
      endsOn: row.ends_on,
      amountCents: row.amount_cents,
      takenCents: paid === undefined ? 0 : paid.takenCents,
      paidAt: paid?.paidAt ?? null,
      refundedCents: paid?.refundedCents ?? 0,
      reason: row.attention_reason,
      repeats: row.subscription_id !== null,
      canRefund: (paid?.refundableCents ?? 0) > 0,
      // One with no payment was never to be paid.
      canFinish: row.payment_id === null || held(paid),
      canRemove: nothingHeld(paid),
    });
  }
  const last = page.at(-1);
  return {
    requests,
    nextCursor:
      rows.length > ATTENTION_PAGE && last !== undefined
        ? Buffer.from(JSON.stringify({ c: last.created_at_text, i: last.id })).toString("base64url")
        : null,
    total: count!.n,
  };
}

/** The request's payment, or `not_found` when the community has no such request. */
export async function requestPaymentIn(
  tx: AppTransaction,
  requestId: string,
): Promise<{ readonly paymentId: string | null }> {
  const { paymentId } = await readRequest(tx, requestId);
  return { paymentId };
}

/** The payment, then the request: the order the ledger's events lock them in. */
async function lockRequest(
  tx: AppTransaction,
  scope: Scope,
  id: string,
): Promise<{ request: Request; money: MembershipPaymentMoney | undefined }> {
  const { paymentId } = await readRequest(tx, id);
  const money =
    paymentId === null ? undefined : await lockMembershipPaymentIn(tx, scope, paymentId);
  return { request: await readRequest(tx, id, { lock: true }), money };
}

/** The request is closed with nothing bought: linked to nobody, and no receipt. */
async function close(tx: AppTransaction, requestId: string): Promise<void> {
  await tx`
    update app.membership_payments
    set state = 'done', attention_reason = null, phone = null, notes = null
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${requestId}::uuid and state = 'attention'
  `;
}

async function erase(tx: AppTransaction, requestId: string): Promise<void> {
  await tx`
    delete from app.membership_payments
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${requestId}::uuid and state = 'attention'
  `;
}

/** The repeat of a request closed with nothing bought is to take no more, unless a member has it. */
async function stopUnheldRepeat(
  tx: AppTransaction,
  repeatId: string | null,
  now: Date,
): Promise<void> {
  if (repeatId === null) {
    return;
  }
  const repeat = await lockRepeatIn(tx, repeatId);
  if (repeat !== null && repeat.membershipId === null) {
    await markRepeatForCancelIn(tx, { id: repeat.id, now });
  }
}

/** Removes a request that holds no money. */
export async function removeRequestIn(
  tx: AppTransaction,
  scope: Scope,
  input: { readonly actorUserId: string; readonly now: Date; readonly id: string },
): Promise<void> {
  const { request, money } = await lockRequest(tx, scope, input.id);
  if (request.state !== "attention" || !nothingHeld(money)) {
    throw new MembershipError("conflict");
  }
  await (request.paymentId === null ? erase(tx, request.id) : close(tx, request.id));
  await stopUnheldRepeat(tx, request.subscriptionId, input.now);
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.requestRemoved, [request.id]);
}

/**
 * After a refund, in its own last transaction: a held request refunded in whole is closed as a
 * removed one is. A finished request and its term are not touched.
 */
export async function refundedRequestIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly id: string;
    readonly refundId: string;
    readonly whole: boolean;
  },
): Promise<void> {
  const request = await readRequest(tx, input.id, { lock: true });
  if (request.state === "attention" && input.whole) {
    await close(tx, request.id);
    await stopUnheldRepeat(tx, request.subscriptionId, input.now);
  }
  await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.paymentRefunded, [
    request.id,
    input.refundId,
  ]);
}

/** Adds the term paid for to a membership that already holds the plan. */
async function addPaidTerm(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly today: string;
    readonly membershipId: string;
    readonly personId: string;
    readonly status: string;
    readonly asked: PricedTerm;
    readonly takenCents: number;
  },
): Promise<string> {
  const { asked, membershipId, today } = input;
  const last = (await termsOf(tx, membershipId)).at(-1)!;
  if (input.status === "pending") {
    throw new MembershipError("invalid_status");
  }
  if (last.startsOn > today) {
    throw new MembershipError("term_not_started");
  }
  let dates = { startsOn: asked.startsOn, endsOn: asked.endsOn };
  if (asked.startsOn <= last.endsOn) {
    // A full term can follow the last one. A part of a year can't be moved.
    const full = (startsOn: string) =>
      renewalTerm(
        {
          type: asked.planType,
          priceCents: asked.amountCents,
          partYearPrice: false,
          termStartMonth: null,
        },
        startsOn,
      );
    if (asked.endsOn !== full(asked.startsOn).endsOn) {
      throw new MembershipError("overlaps_term");
    }
    const following = full(addDays(last.endsOn, 1));
    dates = { startsOn: following.startsOn, endsOn: following.endsOn };
  }
  await ensureNotHeld(tx, {
    personId: input.personId,
    planIds: [asked.planId],
    exceptId: membershipId,
    today,
  });
  const { termId } = await addRenewalIn(tx, {
    actorUserId: input.actorUserId,
    now: input.now,
    today,
    membershipId,
    personId: input.personId,
    term: { ...asked, ...dates, amountCents: input.takenCents },
  });
  return termId;
}

/**
 * The later payments of the same repeat that wait, in the order they were paid: each buys the month
 * after the last one, as it would have had the first been finished when it was made.
 */
async function placeLater(
  tx: AppTransaction,
  scope: Scope,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly today: string;
    readonly timeZone: string;
    readonly repeatId: string;
    readonly firstId: string;
    readonly anchor: string;
    readonly membershipId: string;
    readonly personId: string;
  },
): Promise<void> {
  const waiting = await tx<{ id: string; payment_id: string }[]>`
    select later.id::text as id, later.payment_id::text as payment_id
    from app.membership_payments later
    join app.membership_payments first
      on first.org_id = later.org_id and first.community_id = later.community_id
      and first.id = ${input.firstId}::uuid
    where later.org_id = current_setting('app.org_id')::uuid
      and later.community_id = current_setting('app.community_id')::uuid
      and later.subscription_id = ${input.repeatId}::uuid
      and later.state = 'attention' and later.payment_id is not null
      and (later.created_at, later.id) > (first.created_at, first.id)
    order by later.created_at, later.id
  `;
  for (const row of waiting) {
    const money = await lockMembershipPaymentIn(tx, scope, row.payment_id);
    const request = await readRequest(tx, row.id, { lock: true });
    if (request.state !== "attention" || !held(money)) {
      continue;
    }
    const terms = await termsOf(tx, input.membershipId);
    const term = {
      ...request.term,
      amountCents: money.takenCents!,
      ...repeatTerm({
        anchor: input.anchor,
        lastEndsOn: terms.at(-1)!.endsOn,
        paidOn: todayIn(money.paidAt!, input.timeZone),
      }),
    };
    const { termId } = await addRenewalIn(tx, { ...input, term });
    await finish(tx, {
      requestId: row.id,
      membershipId: input.membershipId,
      termId,
      now: input.now,
    });
    await settleReviewedMembershipPaymentIn(tx, scope, row.payment_id);
    await audit(tx, input.actorUserId, MEMBERSHIP_AUDIT.requestFinished, [
      row.id,
      input.membershipId,
    ]);
  }
}

/**
 * A request from the form without online payment, finished as the form would have saved it: a
 * Pending member with no email. Nothing was paid, so the request's row goes.
 */
async function savePending(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly today: string;
    readonly personId: string;
    readonly request: Request;
  },
): Promise<void> {
  const { actorUserId, now, today, personId, request } = input;
  const holding = await membershipsHolding(tx, {
    personId,
    planIds: [request.term.planId],
    exceptId: null,
    today,
  });
  if (holding.some((membership) => membership.status !== "inactive")) {
    throw new MembershipError("already_member");
  }
  const notes = (await openDetails(tx, deps.sealer, request))?.notes ?? null;
  const made = await insertMembershipIn(tx, deps, {
    actorUserId,
    now,
    today,
    personId,
    status: "pending",
    notes,
    term: request.term,
  });
  await erase(tx, request.id);
  await audit(tx, actorUserId, MEMBERSHIP_AUDIT.requestFinished, [request.id, made.id]);
}

/**
 * Staff say whose payment it is, or whose request. The contact must be a visible adult of the community, or
 * `contact_gone`. With no membership of the plan it becomes an Active one with the dates paid for;
 * otherwise the term is added. The term's amount is what was taken. One with no payment is saved
 * as a Pending member.
 */
export async function resolveRequestIn(
  tx: AppTransaction,
  deps: { readonly sealer: MembershipSealer },
  scope: Scope,
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly today: string;
    readonly timeZone: string;
    readonly id: string;
    readonly personId: string;
  },
): Promise<void> {
  const { actorUserId, now, today, personId } = input;
  const { request, money } = await lockRequest(tx, scope, input.id);
  if (request.state !== "attention" || (request.paymentId !== null && !held(money))) {
    throw new MembershipError("conflict");
  }
  await lockSettings(tx);
  if (!isUuid(personId) || !(await lockAdult(tx, personId))) {
    throw new MembershipError("contact_gone");
  }
  if (!held(money)) {
    await savePending(tx, deps, { actorUserId, now, today, personId, request });
    return;
  }
  const term = { ...request.term, amountCents: money.takenCents! };
  const holding = await membershipsHolding(tx, {
    personId,
    planIds: [term.planId],
    exceptId: null,
    today,
  });
  const existing = holding.find((m) => m.status !== "inactive") ?? holding.at(-1);
  let membershipId: string;
  let termId: string;
  if (existing === undefined) {
    const notes = (await openDetails(tx, deps.sealer, request))?.notes ?? null;
    const made = await insertMembershipIn(tx, deps, {
      actorUserId,
      now,
      today,
      personId,
      status: "active",
      notes,
      sendWelcome: true,
      term,
    });
    membershipId = made.id;
    termId = made.termId;
  } else {
    const locked = await lockMembershipRow(tx, existing.id);
    if (locked === null) {
      throw new MembershipError("conflict");
    }
    membershipId = existing.id;
    termId = await addPaidTerm(tx, {
      actorUserId,
      now,
      today,
      membershipId,
      personId,
      status: locked.status,
      asked: request.term,
      takenCents: term.amountCents,
    });
  }
  await finish(tx, { requestId: request.id, membershipId, termId, now });
  await settleReviewedMembershipPaymentIn(tx, scope, money.paymentId);
  await audit(tx, actorUserId, MEMBERSHIP_AUDIT.requestFinished, [request.id, membershipId]);

  if (request.subscriptionId === null) {
    return;
  }
  const repeat = await lockRepeatIn(tx, request.subscriptionId);
  if (repeat === null) {
    return;
  }
  if (repeat.membershipId === null) {
    // One live repeat a membership: this one is stopped before it is linked.
    if (await hasLiveRepeat(tx, membershipId)) {
      await markRepeatForCancelIn(tx, { id: repeat.id, now });
    }
    await linkRepeatIn(tx, { id: repeat.id, membershipId, now });
  } else if (repeat.membershipId !== membershipId) {
    return;
  }
  await placeLater(tx, scope, {
    actorUserId,
    now,
    today,
    timeZone: input.timeZone,
    repeatId: repeat.id,
    firstId: request.id,
    anchor: (await readRequest(tx, request.id)).term.startsOn,
    membershipId,
    personId,
  });
}
