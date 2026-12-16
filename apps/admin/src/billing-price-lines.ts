import type { BillingPriceChange, BillingSpecialPricing } from "./api";

// "30 June 2027" from a calendar date such as 2027-06-30. A calendar date has no time zone, so it
// is read as that day and printed in UTC.
const LONG_DATE = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

export function calendarDateText(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) {
    return date;
  }
  const value = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(value.getTime()) ? date : LONG_DATE.format(value);
}

// "14 January 2027" from a timestamp such as 2027-01-13T13:00:00Z, read as the Sydney day it falls
// on (billing dates are Sydney days). An unreadable value is shown as it came.
const SYDNEY_LONG_DATE = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "Australia/Sydney",
});

export function timestampDateText(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : SYDNEY_LONG_DATE.format(date);
}

// "AUD 220.00": always two decimals, as everywhere else in billing.
export function audText(cents: number): string {
  const dollars = Math.floor(cents / 100);
  const rest = cents % 100;
  return `AUD ${dollars.toLocaleString("en-AU")}.${String(rest).padStart(2, "0")}`;
}

/** "Partner discount, 20% off until 30 June 2027." or "..., with no end date." */
export function specialPricingLine(special: BillingSpecialPricing): string {
  let what: string;
  if (special.kind === "percent_off") {
    what = `${special.percentOff}% off`;
  } else if (special.kind === "amount_off") {
    what = `${audText(special.amountMinor ?? 0)} off per community per month`;
  } else {
    what = `${audText(special.amountMinor ?? 0)} per community per month`;
  }
  const end =
    special.endsOn === null ? "with no end date" : `until ${calendarDateText(special.endsOn)}`;
  return `${special.invoiceLabel}, ${what} ${end}.`;
}

/** "Your price changes on 1 March 2027 to AUD 220 per community per month, plus GST." */
export function priceChangeLine(change: BillingPriceChange): string {
  return `Your price changes on ${calendarDateText(change.startsOn)} to ${audText(change.newPricePerCommunityMinor)} per community per month, plus GST.`;
}

/** The note shown while a schedule holds the subscription. */
export function plansPausedLine(change: BillingPriceChange): string {
  return `Plan changes are paused until your price change on ${calendarDateText(change.startsOn)}.`;
}
