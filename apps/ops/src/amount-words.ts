// Amounts on the plans-and-prices screens. Money is whole cents everywhere: a dollars-and-cents
// field is converted here, and the amount is written out in words on the confirmation so the
// operator reads it a second time before the passkey step.

const ONES = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
];
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

// 1 to 99.
function underHundred(n: number): string {
  if (n < 20) {
    return ONES[n]!;
  }
  const tens = TENS[Math.floor(n / 10)]!;
  const ones = n % 10;
  return ones === 0 ? tens : `${tens}-${ONES[ones]}`;
}

// 1 to 999.
function underThousand(n: number): string {
  if (n < 100) {
    return underHundred(n);
  }
  const hundreds = `${ONES[Math.floor(n / 100)]} hundred`;
  const rest = n % 100;
  return rest === 0 ? hundreds : `${hundreds} and ${underHundred(rest)}`;
}

// 1 to 999,999.
function wholeNumber(n: number): string {
  if (n < 1000) {
    return underThousand(n);
  }
  const thousands = `${underThousand(Math.floor(n / 1000))} thousand`;
  const rest = n % 1000;
  if (rest === 0) {
    return thousands;
  }
  // "one thousand and one", but "one thousand five hundred".
  return rest < 100
    ? `${thousands} and ${underHundred(rest)}`
    : `${thousands} ${underThousand(rest)}`;
}

/** "two hundred and twenty dollars and fifty cents" for 22050. Throws for 0 or a fraction. */
export function amountInWords(cents: number): string {
  if (!Number.isInteger(cents) || cents < 1 || cents > 99_999_999) {
    throw new RangeError("An amount in words needs whole cents from 1 to 99,999,999");
  }
  const dollars = Math.floor(cents / 100);
  const rest = cents % 100;
  const dollarWords =
    dollars === 0 ? null : `${wholeNumber(dollars)} ${dollars === 1 ? "dollar" : "dollars"}`;
  const centWords = rest === 0 ? null : `${underHundred(rest)} ${rest === 1 ? "cent" : "cents"}`;
  return [dollarWords, centWords].filter((part) => part !== null).join(" and ");
}

/** "AUD 1,500.00" for 150000. */
export function formatAud(cents: number): string {
  const dollars = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return `AUD ${dollars.toLocaleString("en-AU")}.${rest}`;
}

/** Whether the current GST settings say prices include GST. Undefined means not known. */
export type GstBasis = "exclusive" | "inclusive";

/**
 * "AUD 200.00 a month, plus GST" (prices exclude GST), "AUD 200.00 a month, including GST" (they
 * include it), or "AUD 200.00 a month" when the basis is not known. The setup fee is "once".
 */
export function planAmountText(priceKey: string, cents: number, basis?: GstBasis): string {
  const base = `${formatAud(cents)} ${priceKey === "setup_fee" ? "once" : "a month"}`;
  if (basis === "exclusive") {
    return `${base}, plus GST`;
  }
  return basis === "inclusive" ? `${base}, including GST` : base;
}

// The same limits the API enforces (packages/contracts): 1 cent to AUD 100,000.
export const MAX_AMOUNT_MINOR = 10_000_000;

export type ParsedAmount = { ok: true; cents: number } | { ok: false; reason: "format" | "range" };

/**
 * Dollars and cents to integer cents, without floating point. A third decimal place, a sign, an
 * exponent and any text are refused as "format"; zero and too much are "range".
 */
export function parseDollarsToCents(text: string): ParsedAmount {
  const value = text.trim();
  const match = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) {
    return { ok: false, reason: "format" };
  }
  const dollars = Number(match[1]!.replaceAll(",", ""));
  const cents = Number((match[2] ?? "").padEnd(2, "0"));
  const total = dollars * 100 + cents;
  if (!Number.isSafeInteger(total) || total < 1 || total > MAX_AMOUNT_MINOR) {
    return { ok: false, reason: "range" };
  }
  return { ok: true, cents: total };
}

export type ParsedRate = { ok: true; bps: number } | { ok: false };

/** A GST rate in percent ("10", "7.5") to basis points, 0 to 5,000, without floating point. */
export function parsePercentToBps(text: string): ParsedRate {
  const match = /^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) {
    return { ok: false };
  }
  const bps = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return bps >= 0 && bps <= 5000 ? { ok: true, bps } : { ok: false };
}

/** Basis points to percent text: 1000 is "10", 1050 is "10.5", 7 is "0.07". */
export function bpsToPercent(bps: number): string {
  const whole = Math.floor(bps / 100);
  const frac = String(bps % 100)
    .padStart(2, "0")
    .replace(/0+$/, "");
  return frac === "" ? String(whole) : `${whole}.${frac}`;
}

/** "6 Dec 2026", in UTC so the same instant reads the same everywhere. */
export function formatDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}
