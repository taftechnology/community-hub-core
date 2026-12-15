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
  // The amount off, or the custom price per community, in AUD cents.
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

// The billing date `months` after the first one, keeping the anchor day: a month shorter than the
// anchor clamps to its last day, and the next month goes back to the anchor (Stripe's rule; the
// sandbox probe in the plan records it). The time of day is the period end's.
function billingDateAt(first: Date, anchorDay: number, months: number): Date {
  const total = first.getUTCFullYear() * 12 + first.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12;
  const day = Math.min(anchorDay, daysInMonth(year, month));
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      first.getUTCHours(),
      first.getUTCMinutes(),
      first.getUTCSeconds(),
      first.getUTCMilliseconds(),
    ),
  );
}

export interface BillingDate {
  readonly endsAt: Date;
  // The number of billing periods from the current period's start to `endsAt`: 1 is the current
  // period's end. This is the `interval_count` of the schedule's first phase.
  readonly months: number;
}

// S4: the first billing date at least `days` days after `from`, counted in Sydney calendar days, as
// a whole number of months from the current period's start. `currentPeriodEnd` is the first
// candidate. `anchorDay` is the day of the month the subscription bills on; it defaults to the
// period end's own day, which is wrong only when that end was itself clamped.
export function firstBillingDateAfter(
  currentPeriodEnd: Date,
  from: Date,
  days: number,
  anchorDay: number = currentPeriodEnd.getUTCDate(),
): BillingDate {
  const fromDay = dayNumber(sydneyDate(from));
  if (fromDay === null) {
    throw new Error("Invalid notice date");
  }
  const earliest = fromDay + days;
  for (let months = 1; months <= 120; months += 1) {
    const candidate = billingDateAt(currentPeriodEnd, anchorDay, months - 1);
    const candidateDay = dayNumber(sydneyDate(candidate));
    if (candidateDay !== null && candidateDay >= earliest) {
      return { endsAt: candidate, months };
    }
  }
  throw new Error("No billing date found");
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
