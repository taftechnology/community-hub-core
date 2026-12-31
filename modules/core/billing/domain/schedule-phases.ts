// The Stripe schedule phases for special pricing, price moves and an early end (spec "Stripe").
// Pure: no I/O. Every phase boundary is an explicit date from `billingDateAfterPeriods`, never a
// duration, so a phase always ends on a billing date and a client is never prorated by accident.

import type { SchedulePhase } from "./port.js";
import {
  billingDateAfterPeriods,
  sydneyDate,
  type SpecialPriceDuration,
  type SpecialPriceStart,
} from "./special-pricing.js";

const HOUR = 3_600_000;
const MAX_PERIODS = 120;

// The instant a Sydney calendar date (YYYY-MM-DD) begins. Sydney is 10 or 11 hours ahead of UTC.
export function sydneyStartOfDay(date: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) {
    throw new Error("Invalid date");
  }
  const midnightUtc = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  for (const offset of [11, 10]) {
    const candidate = new Date(midnightUtc - offset * HOUR);
    if (sydneyDate(candidate) === date && sydneyDate(new Date(candidate.getTime() - 1)) !== date) {
      return candidate;
    }
  }
  throw new Error("Invalid date");
}

export interface BoundaryInput {
  // The subscription's `billing_cycle_anchor` and current period end.
  readonly anchor: Date;
  readonly currentPeriodEnd: Date;
}

// The kth billing date from the current period end: 1 is the current period's end.
function boundaryFn(input: BoundaryInput): (k: number) => Date {
  return (k) => billingDateAfterPeriods(input.anchor, input.currentPeriodEnd, k);
}

export interface SpecialWindowInput extends BoundaryInput {
  readonly starts: SpecialPriceStart;
  // A Sydney calendar date for `on_date`.
  readonly startsOn: string | null;
  readonly duration: SpecialPriceDuration;
  readonly durationMonths: number | null;
  readonly trialEnd: Date | null;
  readonly now: Date;
}

export interface SpecialWindow {
  // When the special price's phase starts: the first paid invoice, or the operator's date. A dated
  // discount first lowers the next paid bill, not the days before it.
  readonly startAt: Date;
  // True when it starts inside a billing period, so the phase asks Stripe to prorate. Only a custom
  // price changes what the rest of that period costs.
  readonly midPeriod: boolean;
  // When the price returns to the list price, or null for a special price with no end.
  readonly endAt: Date | null;
  // The end of the schedule's last phase, which lasts one billing period.
  readonly lastPhaseEnd: Date;
}

function monthsOf(duration: SpecialPriceDuration, durationMonths: number | null): number | null {
  if (duration === "forever") {
    return null;
  }
  return duration === "once" ? 1 : durationMonths;
}

// S5: a discount's months start at the first paid invoice, never inside a trial.
export function specialWindow(input: SpecialWindowInput): SpecialWindow {
  const boundary = boundaryFn(input);
  const trialing = input.trialEnd !== null && input.trialEnd.getTime() > input.now.getTime();
  let startAt: Date;
  if (input.starts === "on_date") {
    if (input.startsOn === null) {
      throw new Error("A start date is required");
    }
    startAt = sydneyStartOfDay(input.startsOn);
    if (trialing && input.trialEnd !== null && input.trialEnd.getTime() > startAt.getTime()) {
      startAt = input.trialEnd;
    }
  } else {
    startAt = trialing && input.trialEnd !== null ? input.trialEnd : boundary(1);
  }

  let first = 1;
  while (boundary(first).getTime() < startAt.getTime()) {
    first += 1;
    if (first > MAX_PERIODS) {
      throw new Error("No billing date found");
    }
  }
  const exact = boundary(first).getTime() === startAt.getTime();
  const months = monthsOf(input.duration, input.durationMonths);
  if (months === null) {
    return {
      startAt,
      midPeriod: !exact,
      endAt: null,
      lastPhaseEnd: exact ? boundary(first + 1) : boundary(first),
    };
  }
  // `first` is the first billing date at or after the start. The months are full periods counted from
  // it. From a start inside a period the phase also spans the rest of that period, which changes the
  // price for a custom price only.
  const endK = first + months;
  return {
    startAt,
    midPeriod: !exact,
    endAt: boundary(endK),
    lastPhaseEnd: boundary(endK + 1),
  };
}

export interface PhaseContext {
  // The start of the phase that is current now. The first written phase keeps it.
  readonly phaseStart: Date;
  readonly quantity: number;
  readonly taxRateId: string | null;
  // The subscription's Price now.
  readonly currentPriceId: string;
  // The Price the client returns to when a special price ends: the plan's current list Price for a
  // custom price, the subscription's own Price for a discount.
  readonly returnPriceId: string;
  readonly trialEnd: Date | null;
}

function trialFor(context: PhaseContext, until: Date, now: Date): { trialEnd?: Date } {
  return context.trialEnd !== null &&
    context.trialEnd.getTime() > now.getTime() &&
    context.trialEnd.getTime() <= until.getTime()
    ? { trialEnd: context.trialEnd }
    : {};
}

export interface SpecialPhaseInput {
  readonly window: SpecialWindow;
  // The Price during the special price: the custom Price, or the subscription's own for a discount.
  readonly discountedPriceId: string;
  readonly couponId: string | null;
  readonly now: Date;
}

// Phase 1 is the price now, up to the start. Phase 2 is the special price. A special price that ends
// gets a phase 3 on the return Price, and the schedule releases when its last phase ends.
export function specialPhases(context: PhaseContext, input: SpecialPhaseInput): SchedulePhase[] {
  const { window } = input;
  const phases: SchedulePhase[] = [
    {
      startDate: context.phaseStart,
      endDate: window.startAt,
      priceId: context.currentPriceId,
      quantity: context.quantity,
      taxRateId: context.taxRateId,
      ...trialFor(context, window.startAt, input.now),
      prorationBehavior: "none",
    },
    {
      startDate: window.startAt,
      endDate: window.endAt ?? window.lastPhaseEnd,
      priceId: input.discountedPriceId,
      quantity: context.quantity,
      taxRateId: context.taxRateId,
      ...(input.couponId === null ? {} : { couponId: input.couponId }),
      prorationBehavior: window.midPeriod ? "create_prorations" : "none",
    },
  ];
  if (window.endAt !== null) {
    phases.push({
      startDate: window.endAt,
      endDate: window.lastPhaseEnd,
      priceId: context.returnPriceId,
      quantity: context.quantity,
      taxRateId: context.taxRateId,
      prorationBehavior: "none",
    });
  }
  return phases;
}

export interface MovePhaseInput extends BoundaryInput {
  // The move or the early end starts on this billing date, `periods` billing dates from the
  // current period end (from `firstBillingDateAfter`).
  readonly startsAt: Date;
  readonly periods: number;
  readonly toPriceId: string;
  // The coupon the client keeps until the start, for an early end of a discount.
  readonly couponUntilStart?: string | null;
  readonly now: Date;
}

// A price move or an early end: the current settings to the billing date, then one period on the new
// Price, with no proration, then the schedule releases.
export function movePhases(context: PhaseContext, input: MovePhaseInput): SchedulePhase[] {
  const boundary = boundaryFn(input);
  return [
    {
      startDate: context.phaseStart,
      endDate: input.startsAt,
      priceId: context.currentPriceId,
      quantity: context.quantity,
      taxRateId: context.taxRateId,
      ...(input.couponUntilStart ? { couponId: input.couponUntilStart } : {}),
      ...trialFor(context, input.startsAt, input.now),
      prorationBehavior: "none",
    },
    {
      startDate: input.startsAt,
      endDate: boundary(input.periods + 1),
      priceId: input.toPriceId,
      quantity: context.quantity,
      taxRateId: context.taxRateId,
      prorationBehavior: "none",
    },
  ];
}
