// Special pricing for one organisation (spec "ops-special-pricing", ADR 0036). Each write follows the
// spec's order: record the change under the billing account's row lock, send the notice, record the
// send, then write to Stripe. The functions never log or return an address.

import { newId } from "@community-hub/db";
import type { Sql, TransactionSql } from "postgres";

import { BillingNoticeError, type BillingNoticeErrorCode } from "../domain/notice-mail.js";
import { BillingUnavailable, type StripeBilling, type StripeSubscription } from "../domain/port.js";
import { movePhases, specialPhases, specialWindow } from "../domain/schedule-phases.js";
import {
  firstBillingDateAfter,
  NOTICE_DAYS,
  openChange,
  sydneyDate,
  validateSpecialPrice,
  type SpecialPriceDuration,
  type SpecialPriceKind,
  type SpecialPriceReason,
  type SpecialPriceRefusal,
  type SpecialPriceStart,
  type SpecialPriceState,
} from "../domain/special-pricing.js";
import type { BillingNotices } from "./notices.js";
import { planPriceByStripeId, latestPlanPrice } from "./plan-prices.js";
import {
  checkSubscription,
  communityCount,
  lockedCommunityCount,
  createAndRecordSchedule,
  hasLiveSubscription,
  loadBillingContext,
  phaseContext,
  planName,
  stripeFailureOf,
  transact,
  type StripeFailureCode,
  SEND_CLAIM_STALE_MS,
  newPhaseHasBegun,
} from "./schedule-support.js";
import { productFor } from "./stripe-products.js";

export type SpecialPricingError =
  | "not_found"
  | "invoiced"
  | "invalid"
  | "open_change"
  | "no_plan"
  | "no_plan_price"
  | "no_plan_product"
  | "no_subscription"
  | "not_open"
  | "not_active"
  | "already_started"
  | "fee_paid"
  | "has_subscription"
  | "mail_claimed"
  | BillingNoticeErrorCode
  | StripeFailureCode;

export type SpecialPricingResult<T extends object = object> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly error: SpecialPricingError;
      // For `invalid`: which rule refused.
      readonly refusal?: SpecialPriceRefusal;
    };

export interface SpecialPricingDeps {
  // The platform SQL handle.
  readonly sql: Sql | TransactionSql;
  readonly stripe: StripeBilling;
  readonly notices: BillingNotices;
  readonly now: Date;
  readonly operatorUserId: string;
}

export interface SetSpecialPriceInput {
  readonly organisationId: string;
  readonly kind: SpecialPriceKind;
  readonly percentOff: number | null;
  readonly amountMinor: number | null;
  readonly duration: SpecialPriceDuration;
  readonly durationMonths: number | null;
  readonly starts: SpecialPriceStart;
  readonly startsOn: string | null;
  readonly reason: string;
  readonly invoiceLabel: string;
}

export interface SpecialPriceRecord {
  readonly id: string;
  readonly organisationId: string;
  readonly kind: SpecialPriceKind;
  readonly percentOff: number | null;
  readonly amountMinor: number | null;
  readonly planKey: string;
  readonly duration: SpecialPriceDuration;
  readonly durationMonths: number | null;
  readonly starts: SpecialPriceStart;
  readonly startsOn: string | null;
  readonly reason: SpecialPriceReason;
  readonly invoiceLabel: string;
  readonly state: SpecialPriceState;
  readonly failureCode: string | null;
  readonly endsOn: string | null;
  // The start and end of the special price's schedule phase (null until it is written to Stripe).
  readonly startsAt: Date | null;
  readonly endsAt: Date | null;
  readonly setNoticeSentAt: Date | null;
  readonly setNoticeRecipients: number | null;
  readonly endNoticeSentAt: Date | null;
  readonly endNoticeRecipients: number | null;
  readonly stripeCouponId: string | null;
  readonly stripePriceId: string | null;
  readonly stripeScheduleId: string | null;
  readonly createdBy: string;
  readonly createdAt: Date;
}

type Row = {
  id: string;
  organisation_id: string;
  kind: string;
  percent_off: number | null;
  amount_minor: number | null;
  plan_key: string;
  duration: string;
  duration_months: number | null;
  starts: string;
  starts_on: string | null;
  reason: string;
  invoice_label: string;
  state: string;
  failure_code: string | null;
  ends_on: string | null;
  starts_at: Date | null;
  ends_at: Date | null;
  set_notice_sent_at: Date | null;
  set_notice_recipients: number | null;
  end_notice_sent_at: Date | null;
  end_notice_recipients: number | null;
  stripe_coupon_id: string | null;
  stripe_price_id: string | null;
  stripe_schedule_id: string | null;
  created_by: string;
  created_at: Date;
};

export function toSpecialPrice(row: Row): SpecialPriceRecord {
  return {
    id: row.id,
    organisationId: row.organisation_id,
    kind: row.kind as SpecialPriceKind,
    percentOff: row.percent_off,
    amountMinor: row.amount_minor,
    planKey: row.plan_key,
    duration: row.duration as SpecialPriceDuration,
    durationMonths: row.duration_months,
    starts: row.starts as SpecialPriceStart,
    startsOn: row.starts_on,
    reason: row.reason as SpecialPriceReason,
    invoiceLabel: row.invoice_label,
    state: row.state as SpecialPriceState,
    failureCode: row.failure_code,
    endsOn: row.ends_on,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    setNoticeSentAt: row.set_notice_sent_at,
    setNoticeRecipients: row.set_notice_recipients,
    endNoticeSentAt: row.end_notice_sent_at,
    endNoticeRecipients: row.end_notice_recipients,
    stripeCouponId: row.stripe_coupon_id,
    stripePriceId: row.stripe_price_id,
    stripeScheduleId: row.stripe_schedule_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

const COLUMNS = `
  id, organisation_id, kind, percent_off, amount_minor, plan_key, duration, duration_months, starts,
  starts_on::text as starts_on, reason, invoice_label, state, failure_code, ends_on::text as ends_on,
  starts_at, ends_at,
  set_notice_sent_at, set_notice_recipients, end_notice_sent_at, end_notice_recipients,
  stripe_coupon_id, stripe_price_id, stripe_schedule_id, created_by, created_at
`;

/** The organisation's open special price, or its newest one when none is open. */
export async function readSpecialPrice(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<SpecialPriceRecord | null> {
  const rows = await sql.unsafe<Row[]>(
    `select ${COLUMNS} from platform.special_prices where organisation_id = $1::uuid
     order by (state in ('waiting','scheduled','active','ending')) desc, created_at desc, id desc limit 1`,
    [organisationId],
  );
  return rows[0] === undefined ? null : toSpecialPrice(rows[0]);
}

export async function readSpecialPriceById(
  sql: Sql | TransactionSql,
  id: string,
): Promise<SpecialPriceRecord | null> {
  const rows = await sql.unsafe<Row[]>(
    `select ${COLUMNS} from platform.special_prices where id = $1::uuid`,
    [id],
  );
  return rows[0] === undefined ? null : toSpecialPrice(rows[0]);
}

const OPEN_SPECIAL = ["waiting", "scheduled", "active", "ending"] as const;

/** The open special price, when there is one. */
export async function readOpenSpecialPrice(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<SpecialPriceRecord | null> {
  const rows = await sql.unsafe<Row[]>(
    `select ${COLUMNS} from platform.special_prices
     where organisation_id = $1::uuid and state = any($2::text[]) limit 1`,
    [organisationId, OPEN_SPECIAL as unknown as string[]],
  );
  return rows[0] === undefined ? null : toSpecialPrice(rows[0]);
}

// One open change per organisation across both tables. The caller holds the billing account's row
// lock, so two requests cannot both pass this check.
export async function openChangeOf(
  tx: Sql | TransactionSql,
  organisationId: string,
): Promise<"special_price" | "price_move" | null> {
  const specials = await tx<{ state: string }[]>`
    select state from platform.special_prices where organisation_id = ${organisationId}::uuid
  `;
  const moves = await tx<{ state: string }[]>`
    select state from platform.price_moves where organisation_id = ${organisationId}::uuid
  `;
  return openChange({
    specialPriceStates: specials.map((row) => row.state),
    moveStates: moves.map((row) => row.state),
  });
}

/** Locks the billing account row for the rest of the transaction. */
export async function lockAccount(tx: TransactionSql, organisationId: string): Promise<boolean> {
  const rows = await tx<{ organisation_id: string }[]>`
    select organisation_id from platform.billing_accounts
    where organisation_id = ${organisationId}::uuid for update
  `;
  return rows.length > 0;
}

export async function failRow(sql: Sql | TransactionSql, id: string, code: string): Promise<void> {
  await sql`
    update platform.special_prices
    set state = 'failed', failure_code = ${code}
    where id = ${id}::uuid and state in ('waiting', 'scheduled')
  `;
}

function noticeFailure(thrown: unknown): BillingNoticeErrorCode {
  return thrown instanceof BillingNoticeError ? thrown.code : "mail_unavailable";
}

function dateOf(instant: Date | null): string | null {
  return instant === null ? null : sydneyDate(instant);
}

// What the client pays each month, excluding GST, with this special price.
export function specialMonthlyTotal(
  record: Pick<SpecialPriceRecord, "kind" | "percentOff" | "amountMinor">,
  baseMinor: number,
  quantity: number,
): number {
  const gross = baseMinor * quantity;
  if (record.kind === "percent_off") {
    return Math.round((gross * (100 - (record.percentOff ?? 0))) / 100);
  }
  if (record.kind === "amount_off") {
    return Math.max(gross - (record.amountMinor ?? 0), 0);
  }
  return (record.amountMinor ?? 0) * quantity;
}

async function planProducts(sql: Sql | TransactionSql): Promise<readonly [string, string] | null> {
  const starter = await productFor(sql, "starter");
  const growth = await productFor(sql, "growth");
  return starter === null || growth === null
    ? null
    : [starter.stripeProductId, growth.stripeProductId];
}

/**
 * The Stripe objects a special price needs: a coupon (percent or amount off, limited to the two plan
 * Products, S8) or a custom Price. Idempotent: the keys are `coupon:` and `customprice:` plus the
 * special price id, and a recorded id is reused. Used when it is set, and at Checkout for a waiting
 * one.
 */
export async function ensureStripeObjects(
  deps: Pick<SpecialPricingDeps, "sql" | "stripe">,
  record: SpecialPriceRecord,
): Promise<
  | { readonly ok: true; readonly couponId: string | null; readonly priceId: string | null }
  | { readonly ok: false; readonly error: "no_plan_product" }
> {
  if (record.kind === "custom_price") {
    if (record.stripePriceId !== null) {
      return { ok: true, couponId: null, priceId: record.stripePriceId };
    }
    const product = await productFor(deps.sql, record.planKey as "starter" | "growth");
    if (product === null) {
      return { ok: false, error: "no_plan_product" };
    }
    const price = await deps.stripe.createCustomPrice({
      specialPriceId: record.id,
      organisationId: record.organisationId,
      productId: product.stripeProductId,
      amountMinor: record.amountMinor ?? 0,
      planKey: record.planKey,
      idempotencyKey: `customprice:${record.id}`,
    });
    await deps.sql`
      update platform.special_prices set stripe_price_id = ${price.id}
      where id = ${record.id}::uuid
    `;
    return { ok: true, couponId: null, priceId: price.id };
  }
  if (record.stripeCouponId !== null) {
    return { ok: true, couponId: record.stripeCouponId, priceId: null };
  }
  const products = await planProducts(deps.sql);
  if (products === null) {
    return { ok: false, error: "no_plan_product" };
  }
  const coupon = await deps.stripe.createCoupon({
    specialPriceId: record.id,
    productIds: products,
    name: record.invoiceLabel,
    kind: record.kind === "percent_off" ? "percent_off" : "amount_off",
    value: (record.kind === "percent_off" ? record.percentOff : record.amountMinor) ?? 0,
    duration:
      record.duration === "forever" ? "forever" : record.duration === "once" ? "once" : "repeating",
    ...(record.duration === "months" && record.durationMonths !== null
      ? { months: record.durationMonths }
      : {}),
    organisationId: record.organisationId,
    idempotencyKey: `coupon:${record.id}`,
  });
  await deps.sql`
    update platform.special_prices set stripe_coupon_id = ${coupon.id}
    where id = ${record.id}::uuid
  `;
  return { ok: true, couponId: coupon.id, priceId: null };
}

/**
 * Writes a recorded special price to a live subscription: a coupon straight on the subscription when
 * it starts at the next invoice and there is no trial, otherwise a schedule (spec "Stripe"). Returns
 * the date the price returns to the list price, or null.
 */
export async function writeSpecialPrice(
  deps: Pick<SpecialPricingDeps, "sql" | "stripe" | "now">,
  record: SpecialPriceRecord,
  sub: StripeSubscription,
  account: { organisationId: string; stripeScheduleId: string | null; quantity: number },
  listPriceId: string,
): Promise<
  | { readonly ok: true; readonly endsOn: string | null; readonly scheduled: boolean }
  | { readonly ok: false; readonly error: SpecialPricingError }
> {
  const checked = checkSubscription(sub, account.stripeScheduleId);
  if (!checked.ok) {
    return checked;
  }
  const objects = await ensureStripeObjects(deps, record);
  if (!objects.ok) {
    return objects;
  }
  const window = specialWindow({
    anchor: checked.anchor,
    currentPeriodEnd: checked.currentPeriodEnd,
    trialEnd: sub.trialEnd,
    now: deps.now,
    starts: record.starts,
    startsOn: record.startsOn,
    duration: record.duration,
    durationMonths: record.durationMonths,
  });
  const endsOn = dateOf(window.endAt);
  const trialing = sub.trialEnd !== null && sub.trialEnd.getTime() > deps.now.getTime();

  if (record.kind !== "custom_price" && record.starts === "next_invoice" && !trialing) {
    await deps.stripe.setSubscriptionDiscount({
      subscriptionId: sub.id,
      couponId: objects.couponId,
      idempotencyKey: `discount:${record.id}`,
    });
    await deps.sql`
      update platform.special_prices
      set ends_on = ${endsOn}::date, starts_at = ${window.startAt}, ends_at = ${window.endAt}
      where id = ${record.id}::uuid
    `;
    return { ok: true, endsOn, scheduled: false };
  }

  const schedule = await createAndRecordSchedule(deps, {
    organisationId: record.organisationId,
    changeId: record.id,
    subscriptionId: sub.id,
    recordedScheduleId: account.stripeScheduleId,
    record: async (scheduleId) => {
      await deps.sql`
        update platform.special_prices set stripe_schedule_id = ${scheduleId}
        where id = ${record.id}::uuid
      `;
    },
  });
  const context = phaseContext({
    schedule,
    sub,
    quantity: account.quantity,
    returnPriceId: record.kind === "custom_price" ? listPriceId : checked.priceId,
    now: deps.now,
  });
  const phases = specialPhases(context, {
    window,
    discountedPriceId: record.kind === "custom_price" ? (objects.priceId ?? "") : checked.priceId,
    couponId: objects.couponId,
    now: deps.now,
  });
  await deps.stripe.updateSchedulePhases({
    scheduleId: schedule.id,
    organisationId: record.organisationId,
    phases,
    changeId: record.id,
    recordedScheduleId: schedule.id,
    idempotencyKey: `schedule:${record.organisationId}:${record.id}:phases:${context.quantity}`,
  });
  await deps.sql`
    update platform.special_prices
    set ends_on = ${endsOn}::date, starts_at = ${window.startAt}, ends_at = ${window.endAt}
    where id = ${record.id}::uuid
  `;
  return { ok: true, endsOn, scheduled: true };
}

/**
 * Gives an organisation special pricing (spec "Special pricing"). Order: validate, record the row
 * under the account lock, send the set-up email, record the send, write to Stripe. A time-limited
 * special price needs the email (E1): without it the row is marked failed and nothing reaches Stripe.
 */
export async function setSpecialPrice(
  deps: SpecialPricingDeps,
  input: SetSpecialPriceInput,
): Promise<
  SpecialPricingResult<{
    specialPriceId: string;
    state: SpecialPriceState;
    noticeSent: boolean;
  }>
> {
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
  const checked = validateSpecialPrice({
    ...input,
    listPriceMinor: context.listPrice.amountMinor,
    mode: account.mode,
    today: sydneyDate(deps.now),
  });
  if (!checked.ok) {
    return checked.code === "invoiced"
      ? { ok: false, error: "invoiced" }
      : { ok: false, error: "invalid", refusal: checked.code };
  }

  const live = hasLiveSubscription(account);
  const id = newId();
  const recorded = await transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, input.organisationId))) {
      return "not_found" as const;
    }
    if ((await openChangeOf(tx, input.organisationId)) !== null) {
      return "open_change" as const;
    }
    await tx`
      insert into platform.special_prices (
        id, organisation_id, kind, percent_off, amount_minor, plan_key, duration, duration_months,
        starts, starts_on, reason, invoice_label, state, created_by, created_at
      ) values (
        ${id}::uuid, ${input.organisationId}::uuid, ${input.kind}, ${input.percentOff},
        ${input.amountMinor}, ${context.planKey}, ${input.duration}, ${input.durationMonths},
        ${input.starts}, ${input.startsOn}::date, ${input.reason}, ${input.invoiceLabel},
        ${live ? "scheduled" : "waiting"}, ${deps.operatorUserId}::uuid, ${deps.now}
      )
    `;
    return "recorded" as const;
  });
  if (recorded !== "recorded") {
    return { ok: false, error: recorded };
  }

  // Reads before the email: a subscription that cannot take the change stops here, with nothing sent.
  let sub: StripeSubscription | null = null;
  let anchorCheck: ReturnType<typeof checkSubscription> | null = null;
  if (live) {
    try {
      sub = await deps.stripe.retrieveSubscription(account.stripeSubscriptionId ?? "");
    } catch (thrown) {
      await failRow(deps.sql, id, "stripe_unavailable");
      return { ok: false, error: stripeFailureOf(thrown) ?? "stripe_unavailable" };
    }
    anchorCheck = checkSubscription(sub, account.stripeScheduleId);
    if (!anchorCheck.ok) {
      await failRow(deps.sql, id, anchorCheck.error);
      return { ok: false, error: anchorCheck.error };
    }
  }

  const quantity = await communityCount(deps.sql, account.organisationId);
  let endsOn: string | null = null;
  if (sub !== null && anchorCheck?.ok === true) {
    endsOn = dateOf(
      specialWindow({
        anchor: anchorCheck.anchor,
        currentPeriodEnd: anchorCheck.currentPeriodEnd,
        trialEnd: sub.trialEnd,
        now: deps.now,
        starts: input.starts,
        startsOn: input.startsOn,
        duration: input.duration,
        durationMonths: input.durationMonths,
      }).endAt,
    );
  }

  // E1: the set-up email is the notice for a time-limited special price's end.
  let noticeSent = false;
  try {
    const sent = await deps.notices.specialPricingSet(input.organisationId, {
      planName: planName(context.planKey),
      kind: input.kind,
      percentOff: input.percentOff,
      amountMinor: input.amountMinor,
      invoiceLabel: input.invoiceLabel,
      startsOn: input.startsOn,
      endsOn,
      durationMonths:
        input.duration === "forever" ? null : input.duration === "once" ? 1 : input.durationMonths,
      listPriceMinor: context.listPrice.amountMinor,
      quantity,
    });
    noticeSent = true;
    await deps.sql`
      update platform.special_prices
      set set_notice_sent_at = ${deps.now}, set_notice_recipients = ${sent.recipients}
      where id = ${id}::uuid
    `;
  } catch (thrown) {
    if (input.duration !== "forever") {
      const code = noticeFailure(thrown);
      await failRow(deps.sql, id, code);
      return { ok: false, error: code };
    }
  }

  if (!live || sub === null) {
    return { ok: true, specialPriceId: id, state: "waiting", noticeSent };
  }

  try {
    const record = await readSpecialPriceById(deps.sql, id);
    const written = await writeSpecialPrice(
      deps,
      record!,
      sub,
      {
        organisationId: input.organisationId,
        stripeScheduleId: account.stripeScheduleId,
        // Read again now: a community may have been added while the email was sent.
        quantity: await lockedCommunityCount(deps.sql, input.organisationId),
      },
      context.listPrice.stripePriceId,
    );
    if (!written.ok) {
      await failRow(deps.sql, id, written.error);
      return written;
    }
  } catch (thrown) {
    const code = stripeFailureOf(thrown);
    if (code === null) {
      throw thrown;
    }
    await failRow(deps.sql, id, code);
    return { ok: false, error: code };
  }
  return { ok: true, specialPriceId: id, state: "scheduled", noticeSent };
}

/**
 * Cancels special pricing that has not started. A waiting one has nothing in Stripe. One on a live
 * subscription is checked against Stripe first (`already_started`), and the next phase is taken out
 * of the schedule; Stripe refuses that edit once the phase has begun, which answers `already_started`
 * too, so the race between the read and the write is closed.
 */
export async function cancelSpecialPrice(
  deps: SpecialPricingDeps,
  input: { organisationId: string },
): Promise<SpecialPricingResult> {
  // Under the billing account lock, with the state read again under it, so a cancel never acts on
  // a state another caller (Checkout's attach, an end, the webhook) has moved on from.
  return transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, input.organisationId))) {
      return { ok: false, error: "not_found" } as const;
    }
    return cancelUnderLock({ ...deps, sql: tx }, input);
  });
}

async function cancelUnderLock(
  deps: SpecialPricingDeps,
  input: { organisationId: string },
): Promise<SpecialPricingResult> {
  const context = await loadBillingContext(deps.sql, input.organisationId);
  if (context === null) {
    return { ok: false, error: "not_found" };
  }
  const record = await readOpenSpecialPrice(deps.sql, input.organisationId);
  if (record === null) {
    return { ok: false, error: "not_open" };
  }
  if (record.state === "active" || record.state === "ending") {
    return { ok: false, error: "already_started" };
  }
  // The recorded start has passed: Stripe applies it on its own, whatever Stripe's read says next.
  if (record.startsAt !== null && record.startsAt.getTime() <= deps.now.getTime()) {
    return { ok: false, error: "already_started" };
  }
  const { account } = context;

  if (record.state === "scheduled" && account.stripeSubscriptionId !== null) {
    try {
      const sub = await deps.stripe.retrieveSubscription(account.stripeSubscriptionId);
      if (record.stripeScheduleId !== null) {
        const schedule = await deps.stripe.readSchedule(record.stripeScheduleId);
        if (!schedule.chManaged && schedule.id !== account.stripeScheduleId) {
          return { ok: false, error: "stripe_schedule_foreign" };
        }
        if (newPhaseHasBegun(schedule, deps.now, record.stripePriceId)) {
          return { ok: false, error: "already_started" };
        }
        const first = schedule.phases[0];
        if (first !== undefined) {
          const trialing = sub.trialEnd !== null && sub.trialEnd.getTime() > deps.now.getTime();
          try {
            // Keeps only the current phase. Stripe refuses it when the later phase has begun.
            await deps.stripe.updateSchedulePhases({
              scheduleId: schedule.id,
              organisationId: input.organisationId,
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
              changeId: record.id,
              recordedScheduleId: account.stripeScheduleId,
              idempotencyKey: `schedule:${input.organisationId}:${record.id}:cancel:${sub.quantity ?? 1}`,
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
          record.id,
          `release:${schedule.id}:${record.id}`,
          account.stripeScheduleId,
        );
        await deps.sql`
          update platform.billing_accounts set stripe_schedule_id = null
          where organisation_id = ${input.organisationId}::uuid and stripe_schedule_id = ${schedule.id}
        `;
      } else if (record.stripeCouponId !== null) {
        // A discount set straight on the subscription starts with the next period.
        if (
          sub.currentPeriodStart !== null &&
          sub.currentPeriodStart !== undefined &&
          sub.currentPeriodStart.getTime() >= record.createdAt.getTime()
        ) {
          return { ok: false, error: "already_started" };
        }
        await deps.stripe.setSubscriptionDiscount({
          subscriptionId: sub.id,
          couponId: null,
          idempotencyKey: `discount:${record.id}:cancel`,
        });
      }
    } catch (thrown) {
      const code = stripeFailureOf(thrown);
      if (code === null) {
        throw thrown;
      }
      return { ok: false, error: code };
    }
  }

  const done = await deps.sql<{ id: string }[]>`
    update platform.special_prices
    set state = 'cancelled', cancelled_by = ${deps.operatorUserId}::uuid, cancelled_at = ${deps.now}
    where id = ${record.id}::uuid and state in ('waiting', 'scheduled')
    returning id
  `;
  return done.length === 0 ? { ok: false, error: "already_started" } : { ok: true };
}

/**
 * Ends an active special price early. The price rises, so it is a price move: a notice, then the end
 * on the first billing date at least 30 days after it (S4). A retry after a failure reuses the
 * recorded notice time and sends nothing again.
 */
export async function endSpecialPrice(
  deps: SpecialPricingDeps,
  input: { organisationId: string },
): Promise<SpecialPricingResult<{ endsOn: string }>> {
  const context = await loadBillingContext(deps.sql, input.organisationId);
  if (context === null) {
    return { ok: false, error: "not_found" };
  }
  const { account } = context;
  if (context.planKey === null || context.listPrice === null) {
    return { ok: false, error: "no_plan_price" };
  }
  const record = await readOpenSpecialPrice(deps.sql, input.organisationId);
  if (record === null || (record.state !== "active" && record.state !== "ending")) {
    return { ok: false, error: "not_active" };
  }
  if (!hasLiveSubscription(account)) {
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
  const quantity = await communityCount(deps.sql, account.organisationId);

  // Claim: only the caller whose update returns the row sends, as for a move. A notice already
  // recorded needs no send, so a retry after a Stripe failure goes straight to the schedule. A claim
  // taken less than ten minutes ago is live: another caller may be sending.
  const staleBefore = new Date(deps.now.getTime() - SEND_CLAIM_STALE_MS);
  const claimed = await transact(deps.sql, async (tx) => {
    if (!(await lockAccount(tx, input.organisationId))) {
      return null;
    }
    const rows = await tx<{ end_notice_sent_at: Date | null }[]>`
      update platform.special_prices
      set state = 'ending',
          end_send_claimed_at = case
            when end_notice_sent_at is null then ${deps.now} else end_send_claimed_at end
      where id = ${record.id}::uuid and state in ('active', 'ending')
        and (end_notice_sent_at is not null or end_send_claimed_at is null
          or end_send_claimed_at < ${staleBefore})
      returning end_notice_sent_at
    `;
    return rows[0] ?? null;
  });
  if (claimed === null) {
    const now = await readSpecialPriceById(deps.sql, record.id);
    return {
      ok: false,
      error:
        now !== null && (now.state === "active" || now.state === "ending")
          ? "mail_claimed"
          : "not_active",
    };
  }
  const claimedAt = claimed.end_notice_sent_at === null ? deps.now : null;

  let noticeSentAt = claimed.end_notice_sent_at;
  const baseAmount =
    (sub.priceId === null ? null : await planPriceByStripeId(deps.sql, sub.priceId))?.amountMinor ??
    context.listPrice.amountMinor;
  if (noticeSentAt === null) {
    const endAt = firstBillingDateAfter(
      checked.anchor,
      checked.currentPeriodEnd,
      deps.now,
      NOTICE_DAYS,
    ).endsAt;
    try {
      const sent = await deps.notices.specialPricingEnding(input.organisationId, {
        planName: planName(context.planKey),
        fromMonthlyTotalMinor: specialMonthlyTotal(record, baseAmount, quantity),
        toMonthlyTotalMinor:
          (record.kind === "custom_price" ? context.listPrice.amountMinor : baseAmount) * quantity,
        endsOn: sydneyDate(endAt),
      });
      noticeSentAt = deps.now;
      const recorded = await deps.sql<{ id: string }[]>`
        update platform.special_prices
        set end_notice_sent_at = ${deps.now}, end_notice_recipients = ${sent.recipients},
            end_send_claimed_at = null, ends_on = ${sydneyDate(endAt)}::date
        where id = ${record.id}::uuid and state = 'ending' and end_send_claimed_at = ${claimedAt}
        returning id
      `;
      if (recorded.length === 0) {
        // The claim went stale during a slow send and another caller took it over.
        return { ok: false, error: "mail_claimed" };
      }
    } catch (thrown) {
      // Not sent: the special price is active again. With no address nothing was sent, so the claim
      // is given back; a failed send may still have reached someone, so its claim is kept until it
      // goes stale.
      const code = noticeFailure(thrown);
      await deps.sql`
        update platform.special_prices
        set state = 'active',
            end_send_claimed_at = case
              when ${code === "no_billing_contact"} then null else end_send_claimed_at end
        where id = ${record.id}::uuid and end_notice_sent_at is null
      `;
      return { ok: false, error: code };
    }
  }

  const found = firstBillingDateAfter(
    checked.anchor,
    checked.currentPeriodEnd,
    noticeSentAt,
    NOTICE_DAYS,
  );
  try {
    const schedule = await createAndRecordSchedule(deps, {
      organisationId: input.organisationId,
      changeId: record.id,
      subscriptionId: sub.id,
      recordedScheduleId: account.stripeScheduleId,
      record: async (scheduleId) => {
        await deps.sql`
          update platform.special_prices set stripe_schedule_id = ${scheduleId}
          where id = ${record.id}::uuid
        `;
      },
    });
    // Read again now: a community may have been added while the notice was sent.
    const billed = await lockedCommunityCount(deps.sql, input.organisationId);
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
        toPriceId:
          record.kind === "custom_price" ? context.listPrice.stripePriceId : checked.priceId,
        couponUntilStart: record.kind === "custom_price" ? null : record.stripeCouponId,
        now: deps.now,
      },
    );
    await deps.stripe.updateSchedulePhases({
      scheduleId: schedule.id,
      organisationId: input.organisationId,
      phases,
      changeId: record.id,
      recordedScheduleId: schedule.id,
      idempotencyKey: `schedule:${input.organisationId}:${record.id}:end:${billed}`,
    });
  } catch (thrown) {
    const code = stripeFailureOf(thrown);
    if (code === null) {
      throw thrown;
    }
    // The notice is out and recorded: the special price stays `ending` and a retry writes the schedule.
    return { ok: false, error: code };
  }
  const endsOn = sydneyDate(found.endsAt);
  await deps.sql`
    update platform.special_prices
    set ends_on = ${endsOn}::date, ends_at = ${found.endsAt}
    where id = ${record.id}::uuid
  `;
  return { ok: true, endsOn };
}

export type SetupFeeOverrideInput =
  | { readonly organisationId: string; readonly mode: "clear" }
  | {
      readonly organisationId: string;
      readonly mode: "waive" | "reduce";
      readonly amountMinor: number | null;
      readonly reason: string;
    };

/**
 * Waives or reduces the setup fee for one organisation, or clears it. Only while the fee is unpaid
 * and the client has no subscription. The database only: Checkout reads it (spec "Setup fee
 * override").
 */
export async function overrideSetupFee(
  deps: Pick<SpecialPricingDeps, "sql">,
  input: SetupFeeOverrideInput,
): Promise<
  SpecialPricingResult<{ amountMinor: number | null; reason: SpecialPriceReason | null }>
> {
  const context = await loadBillingContext(deps.sql, input.organisationId);
  if (context === null) {
    return { ok: false, error: "not_found" };
  }
  const { account } = context;
  if (account.mode === "invoiced") {
    return { ok: false, error: "invoiced" };
  }
  if (hasLiveSubscription(account)) {
    return { ok: false, error: "has_subscription" };
  }
  const paid = await deps.sql<{ setup_fee_paid_at: Date | null }[]>`
    select setup_fee_paid_at from platform.billing_accounts
    where organisation_id = ${input.organisationId}::uuid
  `;
  if (paid[0]?.setup_fee_paid_at !== null && paid[0]?.setup_fee_paid_at !== undefined) {
    return { ok: false, error: "fee_paid" };
  }

  if (input.mode === "clear") {
    await deps.sql`
      update platform.billing_accounts
      set setup_fee_override_minor = null, setup_fee_override_reason = null
      where organisation_id = ${input.organisationId}::uuid
    `;
    return { ok: true, amountMinor: null, reason: null };
  }

  if (!["partner", "hardship", "promotion", "migration", "other"].includes(input.reason)) {
    return { ok: false, error: "invalid", refusal: "reason_invalid" };
  }
  let amount = 0;
  if (input.mode === "reduce") {
    const list = await latestPlanPrice(deps.sql, "setup_fee");
    if (list === null) {
      return { ok: false, error: "no_plan_price" };
    }
    // More than 0 and less than the current list fee.
    if (
      input.amountMinor === null ||
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor < 1 ||
      input.amountMinor >= list.amountMinor
    ) {
      return { ok: false, error: "invalid", refusal: "amount_invalid" };
    }
    amount = input.amountMinor;
  }
  await deps.sql`
    update platform.billing_accounts
    set setup_fee_override_minor = ${amount}, setup_fee_override_reason = ${input.reason}
    where organisation_id = ${input.organisationId}::uuid
  `;
  return { ok: true, amountMinor: amount, reason: input.reason as SpecialPriceReason };
}

/** The organisation's setup fee override: 0 waives the fee, a positive amount reduces it. */
export async function readSetupFeeOverride(
  sql: Sql | TransactionSql,
  organisationId: string,
): Promise<{ amountMinor: number | null; reason: SpecialPriceReason | null }> {
  const rows = await sql<{ amount: number | null; reason: string | null }[]>`
    select setup_fee_override_minor as amount, setup_fee_override_reason as reason
    from platform.billing_accounts where organisation_id = ${organisationId}::uuid
  `;
  return {
    amountMinor: rows[0]?.amount ?? null,
    reason: (rows[0]?.reason ?? null) as SpecialPriceReason | null,
  };
}
