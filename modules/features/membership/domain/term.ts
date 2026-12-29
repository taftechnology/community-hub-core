// The dates and price of a term (spec "Price and end date"). The server works out both.

import { addDays, addMonths } from "./dates.js";
import type { PlanType } from "./values.js";

export interface TermPlan {
  readonly type: PlanType;
  readonly priceCents: number;
  readonly partYearPrice: boolean;
  readonly termStartMonth: number | null;
}

export interface Term {
  readonly startsOn: string;
  /** The last day of the term. */
  readonly endsOn: string;
  readonly amountCents: number;
}

/** A renewal: the full price for one month, or for twelve. */
export function renewalTerm(plan: TermPlan, startsOn: string): Term {
  const months = plan.type === "monthly" ? 1 : 12;
  const next = addMonths(startsOn, months);
  // The day before the same day next month or year. Where there is no such day, the last day of
  // that month stands for it.
  const endsOn = addDays(next, -1);
  return { startsOn, endsOn, amountCents: plan.priceCents };
}

/**
 * A new member's term. On a part-year price it covers the months left, the start month counted
 * whole, costs a twelfth for each (half a cent rounds up) and ends the day before the year next
 * starts.
 */
export function joinTerm(plan: TermPlan, startsOn: string): Term {
  if (!plan.partYearPrice || plan.termStartMonth === null) {
    return renewalTerm(plan, startsOn);
  }
  const year = Number(startsOn.slice(0, 4));
  const month = Number(startsOn.slice(5, 7));
  const months = (plan.termStartMonth - month + 12) % 12 || 12;
  const nextYear = plan.termStartMonth <= month ? year + 1 : year;
  const nextStart = `${nextYear}-${String(plan.termStartMonth).padStart(2, "0")}-01`;
  return {
    startsOn,
    endsOn: addDays(nextStart, -1),
    // Whole numbers only: floor((price * months) / 12 + 1/2).
    amountCents: Math.floor((plan.priceCents * months * 2 + 12) / 24),
  };
}
