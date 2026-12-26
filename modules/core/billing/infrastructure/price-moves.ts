// Price moves (spec "ops-special-pricing", "Price moves", ADR 0036): moving a client to the plan's
// current Price with a notice and a start no sooner than 30 days after it (S4), one at a time or as
// a resumable run over a frozen set of organisations (S9). Each move follows the spec's order:
// record, claim the send, send, record the send, then write to Stripe. Nothing here logs or returns
// an address.

import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { BillingNoticeError, type BillingNoticeErrorCode } from "../domain/notice-mail.js";
import { BillingUnavailable, type StripeBilling, type StripeSubscription } from "../domain/port.js";
import { movePhases } from "../domain/schedule-phases.js";
import {
  firstBillingDateAfter,
  NOTICE_DAYS,
  startMeetsNotice,
  sydneyDate,
} from "../domain/special-pricing.js";
import { readAccount, readAccountPriceInfo, type BillingAccount } from "./accounts.js";
import type { BillingNotices } from "./notices.js";
import { latestPlanPrice, planPriceByStripeId, type PlanPrice } from "./plan-prices.js";
import {
  PRICE_MOVE_COLUMNS,
  readOpenPriceMove,
  readPriceMoveById,
  toPriceMove,
  type PriceMoveRecord,
} from "./price-move-records.js";
import {
  checkSubscription,
  communityCount,
  lockedCommunityCount,
  createAndRecordSchedule,
  loadBillingContext,
  phaseContext,
  planName,
  stripeFailureOf,
  transact,
  type PlanKey,
  type StripeFailureCode,
  SEND_CLAIM_STALE_MS,
  newPhaseHasBegun,
} from "./schedule-support.js";
import { lockAccount, readOpenSpecialPrice } from "./special-pricing.js";

export { SEND_CLAIM_STALE_MS };
// The moves one `continue`, `resume` or `cancel-run` call handles.
export const RUN_BATCH_SIZE = 25;

// Why a move is not made (S9). The same words are the `failure_code` of a skipped move.
export type SkipReason =
  "invoiced" | "open_change" | "no_subscription" | "already_current" | "no_plan_price";

const SKIP_REASONS: readonly SkipReason[] = [
  "invoiced",
  "open_change",
  "no_subscription",
  "already_current",
  "no_plan_price",
];

export type PriceMoveError =
  | "not_found"
  | "no_plan"
  | "not_open"
  | "already_started"
  | "run_not_found"
  | "not_run_operator"
  | "nothing_to_move"
  | "mail_claimed"
  | "notice_in_progress"
  | "unavailable"
  | SkipReason
  | BillingNoticeErrorCode
  | StripeFailureCode;

export type PriceMoveResult<T extends object = object> =
  ({ readonly ok: true } & T) | { readonly ok: false; readonly error: PriceMoveError };

export interface PriceMoveDeps {
  // The platform SQL handle.
  readonly sql: Sql | TransactionSql;
  readonly stripe: StripeBilling;
  readonly notices: BillingNotices;
  readonly now: Date;
  readonly operatorUserId: string;
  // Runs once for each move the caller has claimed, before the notice is sent or Stripe is written.
  // It writes the move's operator event. When it answers false the claim is given back and the
  // batch stops.
  readonly onMove?: (move: { id: string; organisationId: string }) => Promise<boolean>;
}

function noticeFailure(thrown: unknown): BillingNoticeErrorCode {
  return thrown instanceof BillingNoticeError ? thrown.code : "mail_unavailable";
}

function liveSubscription(account: BillingAccount): boolean {
  return (
    account.stripeSubscriptionId !== null &&
    (account.stripeStatus === "active" || account.stripeStatus === "trialing")
  );
}

// ---------------------------------------------------------------------------------------------
// Who is out of date.

export interface PriceMoveCounts {
  readonly toMove: number;
  readonly skipped: {
    readonly specialPricing: number;
    readonly invoiced: number;
    readonly openChange: number;
    readonly noSubscription: number;
    readonly alreadyCurrent: number;
    // The client's Price is not one Community Hub recorded, so "from" cannot be stated.
    readonly priceUnknown: number;
  };
}

type Outcome =
  | "to_move"
  | "special_pricing"
  | "invoiced"
  | "open_change"
  | "no_subscription"
  | "already_current"
  | "price_unknown";

interface Candidate {
  readonly organisationId: string;
  readonly outcome: Outcome;
  readonly fromStripePriceId: string | null;
  readonly fromAmountMinor: number | null;
  readonly quantity: number;
}

type CandidateRow = {
  organisation_id: string;
  mode: string;
  stripe_status: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  quantity: number | null;
  has_special: boolean;
  has_move: boolean;
};

/**
 * Every organisation on the plan, with what stops it being moved. `sameTargetMoves` says whether an
 * open move to this same target Price counts as "another open change": the preview says yes; a run
 * start says no, because the unique key on (organisation, target Price) already keeps that move
 * from being made twice (S9).
 */
async function classify(
  tx: Sql | TransactionSql,
  planKey: PlanKey,
  target: PlanPrice,
  options: { lock: boolean; sameTargetMoves: boolean },
): Promise<Candidate[]> {
  const rows = await tx.unsafe<CandidateRow[]>(
    `select a.organisation_id::text as organisation_id, a.mode, a.stripe_status,
            a.stripe_subscription_id, a.stripe_price_id, a.quantity,
            exists (
              select 1 from platform.special_prices s
              where s.organisation_id = a.organisation_id
                and s.state in ('waiting','scheduled','active','ending')
            ) as has_special,
            exists (
              select 1 from platform.price_moves m
              where m.organisation_id = a.organisation_id
                and m.state in ('queued','noticing','noticed','scheduled')
                and ($3::boolean or m.to_stripe_price_id <> $2)
            ) as has_move
     from platform.billing_accounts a
     where coalesce(
       (select p.key from platform.plans p where p.stripe_lookup_key = a.plan_lookup_key),
       (select p.key from platform.organisation_plans op
          join platform.plans p on p.id = op.plan_id
          where op.organisation_id = a.organisation_id)
     ) = $1
     order by a.organisation_id
     ${options.lock ? "for update of a" : ""}`,
    [planKey, target.stripePriceId, options.sameTargetMoves],
  );
  const priceIds = [
    ...new Set(rows.map((row) => row.stripe_price_id).filter((id): id is string => id !== null)),
  ];
  const amounts = new Map<string, number>();
  if (priceIds.length > 0) {
    const known = await tx<{ stripe_price_id: string; amount_minor: number }[]>`
      select distinct on (stripe_price_id) stripe_price_id, amount_minor
      from platform.plan_prices
      where stripe_price_id = any(${priceIds}::text[])
      order by stripe_price_id, created_at desc, id desc
    `;
    for (const row of known) {
      amounts.set(row.stripe_price_id, row.amount_minor);
    }
  }
  return rows.map((row): Candidate => {
    const fromAmount =
      row.stripe_price_id === null ? null : (amounts.get(row.stripe_price_id) ?? null);
    const base = {
      organisationId: row.organisation_id,
      fromStripePriceId: row.stripe_price_id,
      fromAmountMinor: fromAmount,
      quantity: row.quantity !== null && row.quantity >= 1 ? row.quantity : 1,
    };
    let outcome: Outcome;
    if (row.mode !== "self_serve") {
      outcome = "invoiced";
    } else if (
      row.stripe_subscription_id === null ||
      (row.stripe_status !== "active" && row.stripe_status !== "trialing")
    ) {
      outcome = "no_subscription";
    } else if (row.stripe_price_id === target.stripePriceId) {
      outcome = "already_current";
    } else if (row.stripe_price_id === null || fromAmount === null) {
      outcome = "price_unknown";
    } else if (row.has_special) {
      outcome = "special_pricing";
    } else if (row.has_move) {
      outcome = "open_change";
    } else {
      outcome = "to_move";
    }
    return { ...base, outcome };
  });
}

/** Counts only, never an organisation (spec step 1 of "Moving all clients on a plan"). */
export async function previewPriceMoves(
  sql: Sql | TransactionSql,
  planKey: PlanKey,
): Promise<PriceMoveResult<PriceMoveCounts & { targetAmountMinor: number }>> {
  const target = await latestPlanPrice(sql, planKey);
  if (target === null) {
    return { ok: false, error: "no_plan_price" };
  }
  const candidates = await classify(sql, planKey, target, { lock: false, sameTargetMoves: true });
  const count = (outcome: Outcome) => candidates.filter((c) => c.outcome === outcome).length;
  return {
    ok: true,
    targetAmountMinor: target.amountMinor,
    toMove: count("to_move"),
    skipped: {
      specialPricing: count("special_pricing"),
      invoiced: count("invoiced"),
      openChange: count("open_change"),
      noSubscription: count("no_subscription"),
      alreadyCurrent: count("already_current"),
      priceUnknown: count("price_unknown"),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Recording moves.

type QueuedMove = {
  readonly id: string;
  readonly organisationId: string;
  readonly runId: string | null;
  readonly planKey: PlanKey;
  readonly fromStripePriceId: string;
  readonly fromAmountMinor: number;
  readonly toStripePriceId: string;
  readonly toAmountMinor: number;
  readonly quantity: number;
};

// One move per organisation and target Price (S9). A move that was cancelled or failed is queued
// again, with its notice forgotten, because the client is to be noticed afresh. A move in any other
// state is left as it is, so a rerun never notices a client twice.
async function queueMove(
  tx: Sql | TransactionSql,
  move: QueuedMove,
  createdBy: string,
  now: Date,
): Promise<string | null> {
  const rows = await tx<{ id: string }[]>`
    insert into platform.price_moves (
      id, organisation_id, run_id, plan_key, from_stripe_price_id, to_stripe_price_id,
      from_amount_minor, to_amount_minor, quantity, state, created_by, created_at
    ) values (
      ${move.id}::uuid, ${move.organisationId}::uuid, ${move.runId}, ${move.planKey},
      ${move.fromStripePriceId}, ${move.toStripePriceId}, ${move.fromAmountMinor},
      ${move.toAmountMinor}, ${move.quantity}, 'queued', ${createdBy}::uuid, ${now}
    )
    on conflict (organisation_id, to_stripe_price_id) do update set
      run_id = excluded.run_id, plan_key = excluded.plan_key,
      from_stripe_price_id = excluded.from_stripe_price_id,
      from_amount_minor = excluded.from_amount_minor, to_amount_minor = excluded.to_amount_minor,
      quantity = excluded.quantity, state = 'queued', send_claimed_at = null, failure_code = null,
      notice_sent_at = null, notice_recipients = null, starts_on = null, stripe_schedule_id = null,
      created_by = excluded.created_by, created_at = excluded.created_at, cancelled_by = null,
      cancelled_at = null
    where price_moves.state = 'cancelled'
       or (price_moves.state = 'failed' and price_moves.notice_sent_at is null)
    returning id
  `;
  return rows[0]?.id ?? null;
}

async function setFailure(
  sql: Sql | TransactionSql,
  id: string,
  code: string,
  options: { releaseClaim: boolean },
): Promise<void> {
  await sql`
    update platform.price_moves
    set failure_code = ${code},
        send_claimed_at = case when ${options.releaseClaim} then null else send_claimed_at end
    where id = ${id}::uuid and state in ('queued', 'noticing', 'noticed')
  `;
}

async function skipMove(
  sql: Sql | TransactionSql,
  id: string,
  reason: SkipReason,
): Promise<MoveOutcome> {
  await sql`
    update platform.price_moves
    set state = case when notice_sent_at is null then 'failed' else 'noticed' end,
        failure_code = ${reason}, send_claimed_at = null
    where id = ${id}::uuid and state in ('queued', 'noticing', 'noticed')
  `;
  return { kind: "skipped", reason };
}

// A noticed move whose subscription is gone cannot be priced and must not hold the organisation's
// one open change: it is cancelled, under the account lock, and the client is told it is cancelled.
// The email is best effort (the notices module logs a failure by kind and count) and never undoes
// the cancel.
async function cancelForNoSubscription(
  deps: PriceMoveDeps,
  move: PriceMoveRecord,
  planKey: string | null,
): Promise<MoveOutcome> {
  const cancelled = await transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, move.organisationId))) {
      return false;
    }
    const rows = await tx<{ id: string }[]>`
      update platform.price_moves
      set state = 'cancelled', failure_code = 'no_subscription', cancelled_at = ${deps.now},
          send_claimed_at = null
      where id = ${move.id}::uuid and state in ('queued', 'noticing', 'noticed')
        and notice_sent_at is not null
      returning id
    `;
    return rows.length > 0;
  });
  if (cancelled) {
    try {
      await deps.notices.priceMoveCancelled(move.organisationId, {
        planName: planName(planKey ?? move.planKey),
      });
    } catch {
      // Nothing is left to price; the cancel stands.
    }
  }
  return { kind: "skipped", reason: "no_subscription" };
}

// ---------------------------------------------------------------------------------------------
// One move.

export type MoveOutcome =
  | { readonly kind: "scheduled"; readonly startsOn: string }
  | { readonly kind: "skipped"; readonly reason: SkipReason }
  | { readonly kind: "failed"; readonly error: PriceMoveError }
  | { readonly kind: "busy" };

// Releases a schedule this caller wrote for a move that was cancelled in the meantime, and clears
// the id recorded on the billing account. Its phase has not begun (the start is at least 30 days
// out), so releasing leaves the subscription as it was.
async function dropWrittenSchedule(
  deps: PriceMoveDeps,
  move: PriceMoveRecord,
  scheduleId: string,
): Promise<void> {
  try {
    await deps.stripe.releaseSchedule(
      scheduleId,
      move.id,
      `release:${scheduleId}:${move.id}`,
      scheduleId,
    );
  } catch (thrown) {
    if (stripeFailureOf(thrown) === null) {
      throw thrown;
    }
    // Stripe did not answer: the id stays recorded, so the next change finds and replaces it.
    return;
  }
  await deps.sql`
    update platform.billing_accounts set stripe_schedule_id = null
    where organisation_id = ${move.organisationId}::uuid and stripe_schedule_id = ${scheduleId}
  `;
}

/**
 * Carries one move as far as it will go: claim the send, send the notice, record it, write the
 * Stripe schedule, record `scheduled` with Stripe's own start date. A retry picks up where the move
 * stopped: a notice already recorded is never sent again, and its start date is worked out from the
 * recorded `notice_sent_at`, not from now (S4).
 */
export async function advanceMove(
  deps: PriceMoveDeps,
  moveId: string,
  options: { onlyQueued?: boolean } = {},
): Promise<MoveOutcome> {
  const move = await readPriceMoveById(deps.sql, moveId);
  if (move === null) {
    return { kind: "failed", error: "not_found" };
  }
  if (options.onlyQueued === true && move.state !== "queued") {
    // A run's batch only takes moves that are still waiting for it: another call has this one.
    return { kind: "busy" };
  }
  if (move.state === "scheduled") {
    // Another call finished it first: not this call's work.
    return { kind: "busy" };
  }
  if (move.state !== "queued" && move.state !== "noticing" && move.state !== "noticed") {
    return { kind: "failed", error: "not_open" };
  }
  const context = await loadBillingContext(deps.sql, move.organisationId);
  if (context === null) {
    return { kind: "failed", error: "not_found" };
  }
  const { account } = context;

  // S9, read again at the moment of the move: the run's members were frozen at its start, but a
  // client may have been given special pricing or gone to an invoice since.
  if (account.mode !== "self_serve") {
    return skipMove(deps.sql, move.id, "invoiced");
  }
  if (!liveSubscription(account)) {
    if (move.noticeSentAt !== null) {
      return cancelForNoSubscription(deps, move, context.planKey);
    }
    return skipMove(deps.sql, move.id, "no_subscription");
  }
  if ((await readOpenSpecialPrice(deps.sql, move.organisationId)) !== null) {
    return skipMove(deps.sql, move.id, "open_change");
  }
  const recorded = await readAccountPriceInfo(deps.sql as Sql, move.organisationId);
  if (recorded?.stripePriceId === move.toStripePriceId) {
    return skipMove(deps.sql, move.id, "already_current");
  }

  // The claim. Only the caller whose update returns the row sends, so two runs or two tabs cannot
  // both send. A notice that is already recorded needs no send, only the move from `queued`.
  let claimedAt: Date | null = null;
  if (move.noticeSentAt === null) {
    const claimed = await deps.sql<{ id: string }[]>`
      update platform.price_moves
      set state = 'noticing', send_claimed_at = ${deps.now}, failure_code = null
      where id = ${move.id}::uuid and notice_sent_at is null
        and (
          state = 'queued'
          or (
            state = 'noticing'
            and (send_claimed_at is null
              or send_claimed_at < ${new Date(deps.now.getTime() - SEND_CLAIM_STALE_MS)})
          )
        )
      returning id
    `;
    if (claimed.length === 0) {
      return { kind: "busy" };
    }
    claimedAt = deps.now;
  } else if (move.state === "queued") {
    const taken = await deps.sql<{ id: string }[]>`
      update platform.price_moves set state = 'noticed', failure_code = null
      where id = ${move.id}::uuid and state = 'queued'
      returning id
    `;
    if (taken.length === 0) {
      return { kind: "busy" };
    }
  }

  const release = async (): Promise<void> => {
    await deps.sql`
      update platform.price_moves
      set state = 'queued', send_claimed_at = null
      where id = ${move.id}::uuid and state in ('noticing', 'noticed')
    `;
  };

  if (deps.onMove !== undefined) {
    let recorded = false;
    try {
      recorded = await deps.onMove({ id: move.id, organisationId: move.organisationId });
    } catch {
      recorded = false;
    }
    if (!recorded) {
      await release();
      return { kind: "failed", error: "unavailable" };
    }
  }

  // Reads before the email: a subscription that cannot take the change stops here, with nothing sent.
  let sub: StripeSubscription;
  try {
    sub = await deps.stripe.retrieveSubscription(account.stripeSubscriptionId ?? "");
  } catch (thrown) {
    const code = stripeFailureOf(thrown) ?? "stripe_unavailable";
    await setFailure(deps.sql, move.id, code, { releaseClaim: true });
    return { kind: "failed", error: code };
  }
  const checked = checkSubscription(sub, account.stripeScheduleId);
  if (!checked.ok) {
    await setFailure(deps.sql, move.id, checked.error, { releaseClaim: true });
    return { kind: "failed", error: checked.error };
  }
  if (sub.priceId === move.toStripePriceId) {
    return skipMove(deps.sql, move.id, "already_current");
  }
  let fromAmountMinor = move.fromAmountMinor;
  if (sub.priceId !== move.fromStripePriceId) {
    const known = await planPriceByStripeId(deps.sql, checked.priceId);
    if (known === null) {
      await setFailure(deps.sql, move.id, "no_plan_price", { releaseClaim: true });
      return { kind: "failed", error: "no_plan_price" };
    }
    fromAmountMinor = known.amountMinor;
    await deps.sql`
      update platform.price_moves
      set from_stripe_price_id = ${checked.priceId}, from_amount_minor = ${known.amountMinor}
      where id = ${move.id}::uuid
    `;
  }
  const quantity = await communityCount(deps.sql, account.organisationId);
  await deps.sql`
    update platform.price_moves set quantity = ${quantity} where id = ${move.id}::uuid
  `;
  const plan = context.planKey ?? move.planKey;

  let noticeSentAt = move.noticeSentAt;
  if (noticeSentAt === null) {
    const proposed = firstBillingDateAfter(
      checked.anchor,
      checked.currentPeriodEnd,
      deps.now,
      NOTICE_DAYS,
    );
    let recipients: number;
    try {
      const sent = await deps.notices.priceMoveNotice(move.organisationId, {
        planName: planName(plan),
        fromAmountMinor,
        toAmountMinor: move.toAmountMinor,
        quantity,
        startsOn: sydneyDate(proposed.endsAt),
      });
      recipients = sent.recipients;
    } catch (thrown) {
      const code = noticeFailure(thrown);
      // No address means nothing was sent, so a retry may go at once. A failed send may still have
      // reached someone (a timeout), so its claim is kept until it goes stale.
      await setFailure(deps.sql, move.id, code, { releaseClaim: code === "no_billing_contact" });
      return { kind: "failed", error: code };
    }
    const recorded = await deps.sql<{ id: string }[]>`
      update platform.price_moves
      set state = 'noticed', notice_sent_at = ${deps.now}, notice_recipients = ${recipients},
          failure_code = null
      where id = ${move.id}::uuid and state = 'noticing' and send_claimed_at = ${claimedAt}
      returning id
    `;
    if (recorded.length === 0) {
      // The claim went stale during a slow send and another caller took the move over.
      return { kind: "busy" };
    }
    noticeSentAt = deps.now;
  }

  // Read again under the billing account lock just before Stripe is written: a cancel may have
  // taken the move while the notice was being sent.
  const stillOpen = await transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, move.organisationId))) {
      return false;
    }
    const fresh = await readPriceMoveById(tx, move.id);
    return fresh !== null && (fresh.state === "noticing" || fresh.state === "noticed");
  });
  if (!stillOpen) {
    return { kind: "failed", error: "not_open" };
  }

  // A start worked out for the notice may have passed, or be under a day away, by a retry: roll it
  // to the next billing date that is at least a day from now (and still 30 days after the notice).
  const found = firstBillingDateAfter(
    checked.anchor,
    checked.currentPeriodEnd,
    noticeSentAt,
    NOTICE_DAYS,
    new Date(deps.now.getTime() + 24 * 60 * 60 * 1000),
  );
  // S4, before any Stripe write, so the table's own check can never refuse the row afterwards.
  if (!startMeetsNotice(sydneyDate(found.endsAt), noticeSentAt, NOTICE_DAYS)) {
    await setFailure(deps.sql, move.id, "unavailable", { releaseClaim: true });
    return { kind: "failed", error: "unavailable" };
  }
  let startsOn: string;
  let scheduleId: string;
  try {
    const schedule = await createAndRecordSchedule(deps, {
      organisationId: move.organisationId,
      changeId: move.id,
      subscriptionId: sub.id,
      recordedScheduleId: account.stripeScheduleId,
      record: async (id) => {
        await deps.sql`
          update platform.price_moves set stripe_schedule_id = ${id} where id = ${move.id}::uuid
        `;
      },
    });
    scheduleId = schedule.id;
    // Read again now: a community may have been added while the notice was sent.
    const billed = await lockedCommunityCount(deps.sql, move.organisationId);
    await deps.sql`
      update platform.price_moves set quantity = ${billed} where id = ${move.id}::uuid
    `;
    const phases = movePhases(
      phaseContext({
        schedule,
        sub,
        quantity: billed,
        returnPriceId: checked.priceId,
        now: deps.now,
      }),
      {
        anchor: checked.anchor,
        currentPeriodEnd: checked.currentPeriodEnd,
        startsAt: found.endsAt,
        periods: found.periods,
        toPriceId: move.toStripePriceId,
        now: deps.now,
      },
    );
    const written = await deps.stripe.updateSchedulePhases({
      scheduleId: schedule.id,
      organisationId: move.organisationId,
      phases,
      changeId: move.id,
      recordedScheduleId: schedule.id,
      // Stripe refuses a key reused with other parameters, so a retry with another count has its
      // own.
      idempotencyKey: `schedule:${move.organisationId}:${move.id}:move:${billed}`,
    });
    // The start date is the end of the first phase as Stripe holds it.
    startsOn = sydneyDate(written.phases[0]?.endDate ?? found.endsAt);
  } catch (thrown) {
    const code = stripeFailureOf(thrown);
    if (code === null) {
      throw thrown;
    }
    // The notice is out and recorded: the move stays `noticed` and a retry writes the schedule.
    await setFailure(deps.sql, move.id, code, { releaseClaim: false });
    return { kind: "failed", error: code };
  }
  const recordedScheduled = await deps.sql<{ id: string }[]>`
    update platform.price_moves
    set state = 'scheduled', starts_on = ${startsOn}::date, stripe_schedule_id = ${scheduleId},
        failure_code = null, send_claimed_at = null
    where id = ${move.id}::uuid and state in ('noticing', 'noticed')
    returning id
  `;
  if (recordedScheduled.length === 0) {
    // A cancel took the move after the re-read: the schedule just written must not stay.
    await dropWrittenSchedule(deps, move, scheduleId);
    return { kind: "failed", error: "not_open" };
  }
  return { kind: "scheduled", startsOn };
}

function outcomeToResult(
  move: { id: string },
  outcome: MoveOutcome,
): PriceMoveResult<{ priceMoveId: string; startsOn: string }> {
  switch (outcome.kind) {
    case "scheduled":
      return { ok: true, priceMoveId: move.id, startsOn: outcome.startsOn };
    case "skipped":
      return { ok: false, error: outcome.reason };
    case "failed":
      return { ok: false, error: outcome.error };
    case "busy":
      return { ok: false, error: "mail_claimed" };
  }
}

/**
 * Moves one organisation to the plan's current Price. It is refused for special pricing or another
 * open change, an invoiced client, a client with no active or trialing subscription, and one
 * already on the current Price. A move of this organisation that stopped after its claim or its
 * notice is carried on, and sends no second notice for the one already recorded.
 */
export async function startPriceMove(
  deps: PriceMoveDeps,
  input: { organisationId: string },
): Promise<PriceMoveResult<{ priceMoveId: string; startsOn: string }>> {
  const context = await loadBillingContext(deps.sql, input.organisationId);
  if (context === null) {
    return { ok: false, error: "not_found" };
  }
  const { account } = context;
  if (context.planKey === null) {
    return { ok: false, error: "no_plan" };
  }
  if (context.listPrice === null) {
    return { ok: false, error: "no_plan_price" };
  }
  if (account.mode !== "self_serve") {
    return { ok: false, error: "invoiced" };
  }
  if (!liveSubscription(account)) {
    return { ok: false, error: "no_subscription" };
  }
  let sub: StripeSubscription;
  try {
    sub = await deps.stripe.retrieveSubscription(account.stripeSubscriptionId ?? "");
  } catch (thrown) {
    return { ok: false, error: stripeFailureOf(thrown) ?? "stripe_unavailable" };
  }
  const checked = checkSubscription(sub, account.stripeScheduleId);
  if (!checked.ok) {
    return checked;
  }
  const target = context.listPrice;
  if (checked.priceId === target.stripePriceId) {
    return { ok: false, error: "already_current" };
  }
  const from = await planPriceByStripeId(deps.sql, checked.priceId);
  if (from === null) {
    return { ok: false, error: "no_plan_price" };
  }
  const quantity = await communityCount(deps.sql, account.organisationId);

  const planKey = context.planKey;
  const recorded = await transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, input.organisationId))) {
      return { error: "not_found" as const };
    }
    if ((await readOpenSpecialPrice(tx, input.organisationId)) !== null) {
      return { error: "open_change" as const };
    }
    const open = await readOpenPriceMove(tx, input.organisationId);
    if (open !== null) {
      // Only this organisation's own move to this Price, stopped part-way, is carried on.
      return open.toStripePriceId === target.stripePriceId &&
        (open.state === "noticing" || open.state === "noticed")
        ? { id: open.id }
        : { error: "open_change" as const };
    }
    const id = await queueMove(
      tx,
      {
        id: newId(),
        organisationId: input.organisationId,
        runId: null,
        planKey,
        fromStripePriceId: checked.priceId,
        fromAmountMinor: from.amountMinor,
        toStripePriceId: target.stripePriceId,
        toAmountMinor: target.amountMinor,
        quantity,
      },
      deps.operatorUserId,
      deps.now,
    );
    // None queued: a move to this Price already took place for this organisation.
    return id === null ? { error: "already_current" as const } : { id };
  });
  if ("error" in recorded) {
    return { ok: false, error: recorded.error };
  }
  return outcomeToResult({ id: recorded.id }, await advanceMove(deps, recorded.id));
}

// ---------------------------------------------------------------------------------------------
// Cancelling.

// Takes the later phase out of a schedule that is ours and releases it. `already_started` when the
// new Price has begun, read first and again from Stripe's refusal to edit a phase that has begun.
async function undoSchedule(
  deps: PriceMoveDeps,
  move: PriceMoveRecord,
  account: BillingAccount,
): Promise<PriceMoveResult> {
  const scheduleId = move.stripeScheduleId ?? account.stripeScheduleId;
  if (scheduleId === null || account.stripeSubscriptionId === null) {
    return { ok: true };
  }
  try {
    const sub = await deps.stripe.retrieveSubscription(account.stripeSubscriptionId);
    const schedule = await deps.stripe.readSchedule(scheduleId);
    if (!schedule.chManaged && schedule.id !== account.stripeScheduleId) {
      return { ok: false, error: "stripe_schedule_foreign" };
    }
    if (newPhaseHasBegun(schedule, deps.now, move.toStripePriceId)) {
      return { ok: false, error: "already_started" };
    }
    const first = schedule.phases[0];
    if (first !== undefined) {
      const trialing = sub.trialEnd !== null && sub.trialEnd.getTime() > deps.now.getTime();
      try {
        // Keeps only the current phase. Stripe refuses it when the later phase has begun.
        await deps.stripe.updateSchedulePhases({
          scheduleId: schedule.id,
          organisationId: move.organisationId,
          phases: [
            {
              startDate: first.startDate,
              endDate: first.endDate,
              priceId: first.priceId ?? sub.priceId ?? "",
              quantity: sub.quantity ?? 1,
              taxRateId: sub.taxRateId,
              ...(trialing && sub.trialEnd !== null ? { trialEnd: sub.trialEnd } : {}),
              prorationBehavior: "none",
            },
          ],
          changeId: move.id,
          recordedScheduleId: account.stripeScheduleId,
          idempotencyKey: `schedule:${move.organisationId}:${move.id}:cancel:${sub.quantity ?? 1}`,
        });
      } catch (thrown) {
        if (thrown instanceof BillingUnavailable && thrown.code === "STRIPE_INVALID_REQUEST") {
          return { ok: false, error: "already_started" };
        }
        throw thrown;
      }
    }
    await deps.stripe.releaseSchedule(
      schedule.id,
      move.id,
      `release:${schedule.id}:${move.id}`,
      account.stripeScheduleId,
    );
    await deps.sql`
      update platform.billing_accounts set stripe_schedule_id = null
      where organisation_id = ${move.organisationId}::uuid and stripe_schedule_id = ${schedule.id}
    `;
    return { ok: true };
  } catch (thrown) {
    const code = stripeFailureOf(thrown);
    if (code === null) {
      throw thrown;
    }
    return { ok: false, error: code };
  }
}

const OPEN_MOVE_STATES: ReadonlySet<string> = new Set([
  "queued",
  "noticing",
  "noticed",
  "scheduled",
]);

// Takes the billing account lock and reads the move again under it, so a cancel never acts on a
// state another caller has moved on from. A move whose notice is being sent right now is refused:
// the client would be told of a change this cancel then undoes before the notice is recorded.
async function cancelMove(
  deps: PriceMoveDeps,
  move: PriceMoveRecord,
): Promise<PriceMoveResult<{ noticeSent: boolean }>> {
  const staleBefore = new Date(deps.now.getTime() - SEND_CLAIM_STALE_MS);
  const outcome = await transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, move.organisationId))) {
      return { ok: false as const, error: "not_found" as const };
    }
    const fresh = await readPriceMoveById(tx, move.id);
    if (fresh === null || !OPEN_MOVE_STATES.has(fresh.state)) {
      return { ok: false as const, error: "not_open" as const };
    }
    if (
      fresh.state === "noticing" &&
      fresh.sendClaimedAt !== null &&
      fresh.sendClaimedAt.getTime() >= staleBefore.getTime()
    ) {
      return { ok: false as const, error: "notice_in_progress" as const };
    }
    const inner: PriceMoveDeps = { ...deps, sql: tx };
    const account = await readAccount(tx as unknown as Sql, fresh.organisationId);
    if (account === null) {
      return { ok: false as const, error: "not_found" as const };
    }
    if (fresh.stripeScheduleId !== null || fresh.state === "scheduled") {
      const undone = await undoSchedule(inner, fresh, account);
      if (!undone.ok) {
        if (undone.error === "already_started") {
          // Left alone, and not tried again by a run's cancel.
          await tx`
            update platform.price_moves set failure_code = 'already_started'
            where id = ${fresh.id}::uuid and state in ('queued', 'noticing', 'noticed', 'scheduled')
          `;
        }
        return { ok: false as const, error: undone.error };
      }
    }
    const done = await tx<{ id: string }[]>`
      update platform.price_moves
      set state = 'cancelled', cancelled_by = ${deps.operatorUserId}::uuid,
          cancelled_at = ${deps.now}, send_claimed_at = null
      where id = ${fresh.id}::uuid and state in ('queued', 'noticing', 'noticed', 'scheduled')
      returning id
    `;
    if (done.length === 0) {
      return { ok: false as const, error: "already_started" as const };
    }
    return { ok: true as const, noticeSentAt: fresh.noticeSentAt, planKey: fresh.planKey };
  });
  if (!outcome.ok) {
    return { ok: false, error: outcome.error };
  }
  // The client was told only if the notice went out. The short email follows the cancel and never
  // undoes it.
  let noticeSent = false;
  if (outcome.noticeSentAt !== null) {
    try {
      const context = await loadBillingContext(deps.sql, move.organisationId);
      await deps.notices.priceMoveCancelled(move.organisationId, {
        planName: planName(context?.planKey ?? outcome.planKey),
      });
      noticeSent = true;
    } catch {
      noticeSent = false;
    }
  }
  return { ok: true, noticeSent };
}

/**
 * Cancels the organisation's open move until it starts. The schedule is read from Stripe first and
 * `already_started` changes nothing. The "price change cancelled" email follows when the client had
 * been told.
 */
export async function cancelPriceMove(
  deps: PriceMoveDeps,
  input: { organisationId: string },
): Promise<PriceMoveResult<{ noticeSent: boolean }>> {
  const move = await readOpenPriceMove(deps.sql, input.organisationId);
  if (move === null) {
    return { ok: false, error: "not_open" };
  }
  return cancelMove(deps, move);
}

// ---------------------------------------------------------------------------------------------
// Runs.

export interface PriceMoveRunRecord {
  readonly id: string;
  readonly planKey: PlanKey;
  readonly toStripePriceId: string;
  readonly ticketReference: string;
  readonly createdBy: string;
  readonly drivenBy: string;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

type RunRow = {
  id: string;
  plan_key: string;
  to_stripe_price_id: string;
  ticket_reference: string;
  created_by: string;
  driven_by: string;
  created_at: Date;
  finished_at: Date | null;
};

function toRun(row: RunRow): PriceMoveRunRecord {
  return {
    id: row.id,
    planKey: row.plan_key as PlanKey,
    toStripePriceId: row.to_stripe_price_id,
    ticketReference: row.ticket_reference,
    createdBy: row.created_by,
    drivenBy: row.driven_by,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

export async function readPriceMoveRun(
  sql: Sql | TransactionSql,
  id: string,
): Promise<PriceMoveRunRecord | null> {
  const rows = await sql<RunRow[]>`
    select id, plan_key, to_stripe_price_id, ticket_reference, created_by, driven_by, created_at, finished_at
    from platform.price_move_runs where id = ${id}::uuid
  `;
  return rows[0] === undefined ? null : toRun(rows[0]);
}

export interface PriceMoveRunProgress {
  readonly total: number;
  // Scheduled, or applied since.
  readonly moved: number;
  // Left out for one of the S9 reasons.
  readonly skipped: number;
  // Stopped after the claim or the notice, or failed: retried by Resume run or one by one.
  readonly failed: number;
  readonly cancelled: number;
  // Not yet handled by a `continue`. The run is done when none remain.
  readonly remaining: number;
  readonly done: boolean;
}

type ProgressRow = {
  total: string;
  moved: string;
  skipped: string;
  failed: string;
  cancelled: string;
  queued: string;
};

const PROGRESS_COLUMNS = `
  count(m.id)::text as total,
  (count(*) filter (where m.state in ('scheduled', 'applied')))::text as moved,
  (count(*) filter (
    where m.state = 'failed' and m.failure_code = any($2::text[])
  ))::text as skipped,
  (count(*) filter (
    where (m.state = 'failed' and not (m.failure_code = any($2::text[])))
       or m.state in ('noticing', 'noticed')
  ))::text as failed,
  (count(*) filter (where m.state = 'cancelled'))::text as cancelled,
  (count(*) filter (where m.state = 'queued'))::text as queued
`;

function toProgress(row: ProgressRow): PriceMoveRunProgress {
  const remaining = Number(row.queued);
  return {
    total: Number(row.total),
    moved: Number(row.moved),
    skipped: Number(row.skipped),
    failed: Number(row.failed),
    cancelled: Number(row.cancelled),
    remaining,
    done: remaining === 0,
  };
}

export async function readRunProgress(
  sql: Sql | TransactionSql,
  runId: string,
): Promise<PriceMoveRunProgress> {
  const rows = await sql.unsafe<ProgressRow[]>(
    `select ${PROGRESS_COLUMNS} from platform.price_moves m where m.run_id = $1::uuid`,
    [runId, SKIP_REASONS as unknown as string[]],
  );
  return toProgress(rows[0] as ProgressRow);
}

/** Recent runs with their counts, newest first. */
export async function listPriceMoveRuns(
  sql: Sql | TransactionSql,
  limit = 20,
): Promise<
  { run: PriceMoveRunRecord; toAmountMinor: number | null; progress: PriceMoveRunProgress }[]
> {
  const runs = await sql<RunRow[]>`
    select id, plan_key, to_stripe_price_id, ticket_reference, created_by, driven_by, created_at, finished_at
    from platform.price_move_runs
    order by created_at desc, id desc
    limit ${limit}
  `;
  const out: {
    run: PriceMoveRunRecord;
    toAmountMinor: number | null;
    progress: PriceMoveRunProgress;
  }[] = [];
  for (const row of runs) {
    const run = toRun(row);
    out.push({
      run,
      toAmountMinor: (await planPriceByStripeId(sql, run.toStripePriceId))?.amountMinor ?? null,
      progress: await readRunProgress(sql, run.id),
    });
  }
  return out;
}

/**
 * Starts a run: the run row and a `queued` move for every organisation the preview would move,
 * written in one transaction. The membership is frozen here and no later call adds to it. A rerun
 * finds each organisation's move already there, so it queues nothing and answers `nothing_to_move`.
 */
export async function startPriceMoveRun(
  deps: Pick<PriceMoveDeps, "sql" | "now" | "operatorUserId">,
  input: { planKey: PlanKey; ticketReference: string },
): Promise<PriceMoveResult<{ runId: string; progress: PriceMoveRunProgress }>> {
  const target = await latestPlanPrice(deps.sql, input.planKey);
  if (target === null) {
    return { ok: false, error: "no_plan_price" };
  }
  const runId = newId();
  const made = await transact(deps.sql, async (tx) => {
    const candidates = (
      await classify(tx, input.planKey, target, { lock: true, sameTargetMoves: false })
    ).filter((candidate) => candidate.outcome === "to_move");
    await tx`
      insert into platform.price_move_runs (
        id, plan_key, to_stripe_price_id, ticket_reference, created_by, driven_by, created_at
      ) values (
        ${runId}::uuid, ${input.planKey}, ${target.stripePriceId}, ${input.ticketReference},
        ${deps.operatorUserId}::uuid, ${deps.operatorUserId}::uuid, ${deps.now}
      )
    `;
    let queued = 0;
    for (const candidate of candidates) {
      const id = await queueMove(
        tx,
        {
          id: newId(),
          organisationId: candidate.organisationId,
          runId,
          planKey: input.planKey,
          fromStripePriceId: candidate.fromStripePriceId ?? "",
          fromAmountMinor: candidate.fromAmountMinor ?? 0,
          toStripePriceId: target.stripePriceId,
          toAmountMinor: target.amountMinor,
          quantity: candidate.quantity,
        },
        deps.operatorUserId,
        deps.now,
      );
      if (id !== null) {
        queued += 1;
      }
    }
    if (queued === 0) {
      // Nothing new: no run is left behind.
      await tx`delete from platform.price_move_runs where id = ${runId}::uuid`;
    }
    return queued;
  });
  if (made === 0) {
    return { ok: false, error: "nothing_to_move" };
  }
  return { ok: true, runId, progress: await readRunProgress(deps.sql, runId) };
}

async function finishIfDone(
  sql: Sql | TransactionSql,
  runId: string,
  progress: PriceMoveRunProgress,
  now: Date,
): Promise<void> {
  if (progress.done) {
    await sql`
      update platform.price_move_runs set finished_at = ${now}
      where id = ${runId}::uuid and finished_at is null
    `;
  }
}

async function processBatch(
  deps: PriceMoveDeps,
  runId: string,
): Promise<{ processed: number; stopped: boolean }> {
  // Only moves frozen at the run's start, and only those still `queued`.
  const queued = await deps.sql<{ id: string }[]>`
    select id from platform.price_moves
    where run_id = ${runId}::uuid and state = 'queued'
    order by created_at, id
    limit ${RUN_BATCH_SIZE}
  `;
  let processed = 0;
  for (const row of queued) {
    const outcome = await advanceMove(deps, row.id, { onlyQueued: true });
    if (outcome.kind === "failed" && outcome.error === "unavailable") {
      return { processed, stopped: true };
    }
    if (outcome.kind === "failed" && outcome.error === "not_open") {
      continue;
    }
    if (outcome.kind !== "busy") {
      processed += 1;
    }
  }
  return { processed, stopped: false };
}

/**
 * Handles up to 25 of the run's `queued` moves. It only advances moves frozen at the start, and
 * only for the operator who started (or resumed) the run.
 */
export async function continuePriceMoveRun(
  deps: PriceMoveDeps,
  input: { runId: string },
): Promise<
  PriceMoveResult<{ processed: number; progress: PriceMoveRunProgress; stopped: boolean }>
> {
  const run = await readPriceMoveRun(deps.sql, input.runId);
  if (run === null) {
    return { ok: false, error: "run_not_found" };
  }
  if (run.drivenBy !== deps.operatorUserId) {
    return { ok: false, error: "not_run_operator" };
  }
  const batch = await processBatch(deps, run.id);
  const progress = await readRunProgress(deps.sql, run.id);
  await finishIfDone(deps.sql, run.id, progress, deps.now);
  return { ok: true, processed: batch.processed, progress, stopped: batch.stopped };
}

/**
 * Takes a stopped run up again on its frozen membership. Who started it and its ticket stay as they were. Moves that stopped
 * after their claim or their notice are queued again (a notice already recorded is not sent again),
 * the run now belongs to the resuming operator, and the first 25 are handled.
 */
export async function resumePriceMoveRun(
  deps: PriceMoveDeps,
  input: { runId: string; ticketReference: string },
): Promise<
  PriceMoveResult<{ processed: number; progress: PriceMoveRunProgress; stopped: boolean }>
> {
  const run = await readPriceMoveRun(deps.sql, input.runId);
  if (run === null) {
    return { ok: false, error: "run_not_found" };
  }
  await transact(deps.sql, async (tx) => {
    await tx`
      update platform.price_move_runs
      set driven_by = ${deps.operatorUserId}::uuid, finished_at = null
      where id = ${run.id}::uuid
    `;
    await tx`
      update platform.price_moves
      set state = 'queued', send_claimed_at = null, failure_code = null
      where run_id = ${run.id}::uuid
        and (
          state = 'noticed'
          or (
            state = 'noticing'
            and (send_claimed_at is null
              or send_claimed_at < ${new Date(deps.now.getTime() - SEND_CLAIM_STALE_MS)})
          )
        )
    `;
  });
  const batch = await processBatch(deps, run.id);
  const progress = await readRunProgress(deps.sql, run.id);
  await finishIfDone(deps.sql, run.id, progress, deps.now);
  return { ok: true, processed: batch.processed, progress, stopped: batch.stopped };
}

/**
 * Cancels the run's open moves. Moves that were never noticed go in one statement. Moves with a
 * notice or a schedule are cancelled one by one, 25 a call, each read from Stripe first. A move
 * whose new Price has begun stays, and is not tried again.
 */
export async function cancelPriceMoveRun(
  deps: PriceMoveDeps,
  input: { runId: string },
): Promise<
  PriceMoveResult<{ cancelled: number; remaining: number; progress: PriceMoveRunProgress }>
> {
  const run = await readPriceMoveRun(deps.sql, input.runId);
  if (run === null) {
    return { ok: false, error: "run_not_found" };
  }
  const plain = await deps.sql<{ id: string }[]>`
    update platform.price_moves
    set state = 'cancelled', cancelled_by = ${deps.operatorUserId}::uuid,
        cancelled_at = ${deps.now}, send_claimed_at = null
    where run_id = ${run.id}::uuid and notice_sent_at is null and stripe_schedule_id is null
      and state in ('queued', 'noticing')
      and (state = 'queued' or send_claimed_at is null
        or send_claimed_at < ${new Date(deps.now.getTime() - SEND_CLAIM_STALE_MS)})
    returning id
  `;
  let cancelled = plain.length;
  const rows = await deps.sql.unsafe<Parameters<typeof toPriceMove>[0][]>(
    `select ${PRICE_MOVE_COLUMNS} from platform.price_moves
     where run_id = $1::uuid and state in ('queued', 'noticing', 'noticed', 'scheduled')
       and (failure_code is distinct from 'already_started')
     order by created_at, id
     limit ${RUN_BATCH_SIZE}`,
    [run.id],
  );
  for (const row of rows) {
    const result = await cancelMove(deps, toPriceMove(row));
    if (result.ok) {
      cancelled += 1;
    }
  }
  const progress = await readRunProgress(deps.sql, run.id);
  const left = await deps.sql<{ count: string }[]>`
    select count(*)::text as count from platform.price_moves
    where run_id = ${run.id}::uuid and state in ('queued', 'noticing', 'noticed', 'scheduled')
      and (failure_code is distinct from 'already_started')
  `;
  await finishIfDone(deps.sql, run.id, progress, deps.now);
  return { ok: true, cancelled, remaining: Number(left[0]?.count ?? 0), progress };
}
