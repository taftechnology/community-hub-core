import { parseDollarsToCents } from "./amount-words.js";
import {
  SETUP_FEE_AMOUNT_INVALID,
  SETUP_FEE_REASON_INVALID,
  SPECIAL_AMOUNT_INVALID,
  SPECIAL_DATE_INVALID,
  SPECIAL_FULL_TOO_LONG,
  SPECIAL_LABEL_INVALID,
  SPECIAL_MONTHS_INVALID,
  SPECIAL_PERCENT_INVALID,
} from "./messages.js";

// The same rules the API enforces (modules/core/billing/domain/special-pricing.ts), so a refused
// value is named on the screen before the passkey step. The API checks them again.

export type SpecialKind = "percent_off" | "amount_off" | "custom_price";
export type SpecialDuration = "once" | "months" | "forever";
export type SpecialStarts = "next_invoice" | "on_date";

export type SpecialForm = {
  kind: SpecialKind;
  percent: string;
  amount: string;
  duration: SpecialDuration;
  months: string;
  starts: SpecialStarts;
  startsOn: string;
  reason: string;
  label: string;
};

export const EMPTY_SPECIAL_FORM: SpecialForm = {
  kind: "percent_off",
  percent: "",
  amount: "",
  duration: "months",
  months: "",
  starts: "next_invoice",
  startsOn: "",
  reason: "partner",
  label: "",
};

export const INVOICE_LABEL_PATTERN = /^[A-Za-z0-9 ]{1,40}$/;
const FULL_DISCOUNT_MAX_MONTHS = 12;
const START_DATE_MAX_DAYS_AHEAD = 365;

const SYDNEY_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Australia/Sydney",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Today's date in Sydney as YYYY-MM-DD. */
export function sydneyToday(now: Date = new Date()): string {
  return SYDNEY_DATE.format(now);
}

function dayNumber(date: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (match === null) {
    return null;
  }
  const value = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const check = new Date(value);
  return check.getUTCFullYear() === Number(match[1]) &&
    check.getUTCMonth() === Number(match[2]) - 1 &&
    check.getUTCDate() === Number(match[3])
    ? value / 86_400_000
    : null;
}

export type SpecialBodyFields = {
  kind: SpecialKind;
  percentOff: number | null;
  amountMinor: number | null;
  duration: SpecialDuration;
  durationMonths: number | null;
  starts: SpecialStarts;
  startsOn: string | null;
  reason: string;
  invoiceLabel: string;
};

export type SpecialCheck = { ok: true; fields: SpecialBodyFields } | { ok: false; message: string };

/** The fields the API takes, or the words for the first value that is not allowed. */
export function checkSpecialForm(
  form: SpecialForm,
  context: { listPriceMinor: number; today: string },
): SpecialCheck {
  let percentOff: number | null = null;
  let amountMinor: number | null = null;
  if (form.kind === "percent_off") {
    const text = form.percent.trim();
    percentOff = /^\d{1,3}$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isInteger(percentOff) || percentOff < 1 || percentOff > 100) {
      return { ok: false, message: SPECIAL_PERCENT_INVALID };
    }
  } else {
    const parsed = parseDollarsToCents(form.amount);
    if (!parsed.ok || parsed.cents >= context.listPriceMinor) {
      return { ok: false, message: SPECIAL_AMOUNT_INVALID };
    }
    amountMinor = parsed.cents;
  }

  let durationMonths: number | null = null;
  if (form.duration === "months") {
    const text = form.months.trim();
    durationMonths = /^\d{1,2}$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isInteger(durationMonths) || durationMonths < 2 || durationMonths > 36) {
      return { ok: false, message: SPECIAL_MONTHS_INVALID };
    }
  }

  // S3: exactly 100% off lasts at most 12 months.
  if (
    form.kind === "percent_off" &&
    percentOff === 100 &&
    (form.duration === "forever" ||
      (form.duration === "months" && (durationMonths ?? 0) > FULL_DISCOUNT_MAX_MONTHS))
  ) {
    return { ok: false, message: SPECIAL_FULL_TOO_LONG };
  }

  let startsOn: string | null = null;
  if (form.starts === "on_date") {
    const today = dayNumber(context.today);
    const start = dayNumber(form.startsOn.trim());
    if (
      today === null ||
      start === null ||
      start < today + 1 ||
      start > today + START_DATE_MAX_DAYS_AHEAD
    ) {
      return { ok: false, message: SPECIAL_DATE_INVALID };
    }
    startsOn = form.startsOn.trim();
  }

  // S11: the name printed on the client's invoice.
  if (!INVOICE_LABEL_PATTERN.test(form.label)) {
    return { ok: false, message: SPECIAL_LABEL_INVALID };
  }

  return {
    ok: true,
    fields: {
      kind: form.kind,
      percentOff,
      amountMinor,
      duration: form.duration,
      durationMonths,
      starts: form.starts,
      startsOn,
      reason: form.reason,
      invoiceLabel: form.label,
    },
  };
}

export type SetupFeeForm = { mode: "waive" | "reduce" | "clear"; amount: string; reason: string };

export type SetupFeeCheck =
  | {
      ok: true;
      fields: { mode: SetupFeeForm["mode"]; amountMinor: number | null; reason: string | null };
    }
  | { ok: false; message: string };

export function checkSetupFeeForm(form: SetupFeeForm, listFeeMinor: number): SetupFeeCheck {
  if (form.mode === "clear") {
    return { ok: true, fields: { mode: "clear", amountMinor: null, reason: null } };
  }
  if (form.reason === "") {
    return { ok: false, message: SETUP_FEE_REASON_INVALID };
  }
  if (form.mode === "waive") {
    return { ok: true, fields: { mode: "waive", amountMinor: null, reason: form.reason } };
  }
  const parsed = parseDollarsToCents(form.amount);
  if (!parsed.ok || parsed.cents >= listFeeMinor) {
    return { ok: false, message: SETUP_FEE_AMOUNT_INVALID };
  }
  return { ok: true, fields: { mode: "reduce", amountMinor: parsed.cents, reason: form.reason } };
}
