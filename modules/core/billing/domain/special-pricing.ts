// Special pricing and price moves (spec "ops-special-pricing"). Pure rules: no I/O, no Stripe.
// The table checks in db/schema.ts repeat S3, S4, S7 and S11, so a bug in one layer is caught by the other.

export const SPECIAL_PRICE_KINDS = ["percent_off", "amount_off", "custom_price"] as const;
export type SpecialPriceKind = (typeof SPECIAL_PRICE_KINDS)[number];

export const SPECIAL_PRICE_DURATIONS = ["once", "months", "forever"] as const;
export type SpecialPriceDuration = (typeof SPECIAL_PRICE_DURATIONS)[number];

export const SPECIAL_PRICE_STARTS = ["next_invoice", "on_date"] as const;
export type SpecialPriceStart = (typeof SPECIAL_PRICE_STARTS)[number];

// S7: a fixed list. A ticket is always required too.
export const SPECIAL_PRICE_REASONS = [
  "partner",
  "hardship",
  "promotion",
  "migration",
  "other",
] as const;
export type SpecialPriceReason = (typeof SPECIAL_PRICE_REASONS)[number];

export const SPECIAL_PRICE_STATES = [
  "waiting",
  "scheduled",
  "active",
  "ending",
  "ended",
  "cancelled",
  "failed",
] as const;
export type SpecialPriceState = (typeof SPECIAL_PRICE_STATES)[number];

export const PRICE_MOVE_STATES = [
  "queued",
  "noticing",
  "noticed",
  "scheduled",
  "applied",
  "cancelled",
  "failed",
] as const;
export type PriceMoveState = (typeof PRICE_MOVE_STATES)[number];

// The states that count as an open change. The table's partial unique indexes use the same lists.
export const OPEN_SPECIAL_PRICE_STATES: readonly SpecialPriceState[] = [
  "waiting",
  "scheduled",
  "active",
  "ending",
];
export const OPEN_MOVE_STATES: readonly PriceMoveState[] = [
  "queued",
  "noticing",
  "noticed",
  "scheduled",
];

// S11: letters, numbers and spaces, 1 to 40 characters. It is printed on the client's invoice.
export const INVOICE_LABEL_PATTERN = /^[A-Za-z0-9 ]{1,40}$/;

// S3: 100% off is allowed for at most this many months.
export const FULL_DISCOUNT_MAX_MONTHS = 12;
export const MONTHS_MIN = 2;
export const MONTHS_MAX = 36;
export const START_DATE_MAX_DAYS_AHEAD = 365;

// S4: the notice before a price rise.
export const NOTICE_DAYS = 30;

export interface SpecialPriceInput {
  readonly kind: SpecialPriceKind;
  readonly percentOff: number | null;
  // The amount off each monthly bill, or the custom price per community, in AUD cents.
  readonly amountMinor: number | null;
  readonly duration: SpecialPriceDuration;
  readonly durationMonths: number | null;
  readonly starts: SpecialPriceStart;
  // A calendar date, YYYY-MM-DD, in Sydney.
  readonly startsOn: string | null;
  readonly reason: string;
  readonly invoiceLabel: string;
  // One community's current list price on the client's plan, in AUD cents.
  readonly listPriceMinor: number;
  readonly mode: "self_serve" | "invoiced";
  // Today's date in Sydney, YYYY-MM-DD.
  readonly today: string;
}

export type SpecialPriceRefusal =
  | "invoiced"
  | "kind_invalid"
  | "percent_invalid"
  | "amount_invalid"
  | "duration_invalid"
  | "full_discount_too_long"
  | "start_date_invalid"
  | "reason_invalid"
  | "label_invalid";

export type SpecialPriceCheck =
  { readonly ok: true } | { readonly ok: false; readonly code: SpecialPriceRefusal };

function refuse(code: SpecialPriceRefusal): SpecialPriceCheck {
  return { ok: false, code };
}

function isInteger(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

// A real calendar date as days since the epoch, or null.
function dayNumber(date: string): number | null {
  const match = DATE_PATTERN.exec(date);
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const value = Date.UTC(year, month - 1, day);
  const check = new Date(value);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return value / 86_400_000;
}

export function validateSpecialPrice(input: SpecialPriceInput): SpecialPriceCheck {
  if (input.mode === "invoiced") {
    return refuse("invoiced");
  }

  if (!(SPECIAL_PRICE_KINDS as readonly string[]).includes(input.kind)) {
    return refuse("kind_invalid");
  }

  if (input.kind === "percent_off") {
    if (
      !isInteger(input.percentOff) ||
      input.percentOff < 1 ||
      input.percentOff > 100 ||
      input.amountMinor !== null
    ) {
      return refuse("percent_invalid");
    }
  } else if (
    !isInteger(input.amountMinor) ||
    input.amountMinor < 1 ||
    input.amountMinor >= input.listPriceMinor ||
    input.percentOff !== null
  ) {
    return refuse("amount_invalid");
  }

  if (!(SPECIAL_PRICE_DURATIONS as readonly string[]).includes(input.duration)) {
    return refuse("duration_invalid");
  }
  if (input.duration === "months") {
    if (
      !isInteger(input.durationMonths) ||
      input.durationMonths < MONTHS_MIN ||
      input.durationMonths > MONTHS_MAX
    ) {
      return refuse("duration_invalid");
    }
  } else if (input.durationMonths !== null) {
    return refuse("duration_invalid");
  }

  // S3: exactly 100% off, at most 12 months. A custom price above zero or an amount off below the
  // list price may run for any duration (E3).
  if (
    input.kind === "percent_off" &&
    input.percentOff === 100 &&
    (input.duration === "forever" ||
      (input.duration === "months" && (input.durationMonths ?? 0) > FULL_DISCOUNT_MAX_MONTHS))
  ) {
    return refuse("full_discount_too_long");
  }

  if (input.starts === "on_date") {
    const today = dayNumber(input.today);
    const start = input.startsOn === null ? null : dayNumber(input.startsOn);
    if (today === null || start === null) {
      return refuse("start_date_invalid");
    }
    if (start < today + 1 || start > today + START_DATE_MAX_DAYS_AHEAD) {
      return refuse("start_date_invalid");
    }
  } else if (input.starts !== "next_invoice" || input.startsOn !== null) {
    return refuse("start_date_invalid");
  }

  if (!(SPECIAL_PRICE_REASONS as readonly string[]).includes(input.reason)) {
    return refuse("reason_invalid");
  }

  if (!INVOICE_LABEL_PATTERN.test(input.invoiceLabel)) {
    return refuse("label_invalid");
  }

  return { ok: true };
}

const SYDNEY_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Australia/Sydney",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// The calendar date of an instant in Sydney, YYYY-MM-DD. The tables use the same zone.
export function sydneyDate(instant: Date): string {
  return SYDNEY_DATE.format(instant);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

// A billing date: the day of month and time of day come from the subscription's
// `billing_cycle_anchor`, clamped to the last day of a shorter month (Stripe's rule: a clamped month
// goes back to the anchor day the next month; the sandbox probe in the plan records it). `ref` only
// gives the calendar month the count starts from. The period end's own day is never used, because a
// clamped period start or end would carry its clamped day into later months.
function billingDateAt(anchor: Date, ref: Date, months: number): Date {
  const total = ref.getUTCFullYear() * 12 + ref.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const day = Math.min(anchor.getUTCDate(), daysInMonth(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

export interface BillingDate {
  readonly endsAt: Date;
  // The number of billing periods after the current period's start: 1 is the current period's end.
  readonly periods: number;
}

// The billing date `periods` billing periods after the current period's start: 1 is the current
// period's end. Every schedule phase end goes through this function (the move or ending start, the
// N-months end of a custom price, and the one-period last phase). `anchor` is the subscription's
// `billing_cycle_anchor` and is required.
export function billingDateAfterPeriods(
  anchor: Date,
  currentPeriodEnd: Date,
  periods: number,
): Date {
  if (!Number.isInteger(periods) || periods < 1) {
    throw new Error("periods must be a whole number of at least 1");
  }
  return billingDateAt(anchor, currentPeriodEnd, periods - 1);
}

// S4: the first billing date at least `days` days after `from`, counted in Sydney calendar days.
// `currentPeriodEnd` is the first candidate.
//
// `notBefore` is for a retry: the date worked out when the notice went out may have passed, or be
// under a day away, by the time Stripe is written. The start then rolls to the next billing date
// that is also at least `notBefore` (a day on from now), so the schedule never starts in the past.
export function firstBillingDateAfter(
  anchor: Date,
  currentPeriodEnd: Date,
  from: Date,
  days: number,
  notBefore?: Date,
): BillingDate {
  const fromDay = dayNumber(sydneyDate(from));
  if (fromDay === null) {
    throw new Error("Invalid notice date");
  }
  const earliest = fromDay + days;
  for (let periods = 1; periods <= 120; periods += 1) {
    const candidate = billingDateAfterPeriods(anchor, currentPeriodEnd, periods);
    const candidateDay = dayNumber(sydneyDate(candidate));
    if (
      candidateDay !== null &&
      candidateDay >= earliest &&
      (notBefore === undefined || candidate.getTime() >= notBefore.getTime())
    ) {
      return { endsAt: candidate, periods };
    }
  }
  throw new Error("No billing date found");
}

// S4 as the table states it (`price_moves_notice_days`): the start is at least `days` Sydney days
// after the day the notice was sent. Checked before Stripe is written, so the table can never
// refuse the row after the schedule exists.
export function startMeetsNotice(startsOn: string, noticeSentAt: Date, days: number): boolean {
  const start = dayNumber(startsOn);
  const sent = dayNumber(sydneyDate(noticeSentAt));
  return start !== null && sent !== null && start >= sent + days;
}

export type OpenChange = "special_price" | "price_move";

// One open price change at a time (spec "One change at a time"). Special pricing is reported first.
export function openChange(input: {
  readonly specialPriceStates: readonly string[];
  readonly moveStates: readonly string[];
}): OpenChange | null {
  if (
    input.specialPriceStates.some((state) =>
      (OPEN_SPECIAL_PRICE_STATES as readonly string[]).includes(state),
    )
  ) {
    return "special_price";
  }
  if (input.moveStates.some((state) => (OPEN_MOVE_STATES as readonly string[]).includes(state))) {
    return "price_move";
  }
  return null;
}
