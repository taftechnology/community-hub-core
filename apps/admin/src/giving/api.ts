import {
  type GivingDonationDetail,
  givingContactResponse,
  givingDonationsAddResponse,
  givingDonationsLinkResponse,
  givingDonationsReceiptPrintResponse,
  givingStatementResponse,
  givingStatementSendResponse,
  givingStatementsListResponse,
  givingStatementsPrintResponse,
  givingStatementsStartResponse,
  givingStatementsStopResponse,
} from "@community-hub/contracts/giving";

import { post, postNoStore } from "../api";
import { dayIn } from "../records-api";

// Giving screens talk to the API through one call. Every route is a POST with the community slug in
// the body: no id, name or amount is ever written to the address. An answer that is not a 200 is a
// failure whatever its body says, and the API's error code (if any) is carried along.

export type Outcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "failed"; readonly status: number; readonly error: string | null }
  | { readonly kind: "unavailable" };

export type Failure = Extract<Outcome<unknown>, { kind: "failed" | "unavailable" }>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorCode(parsed: unknown): string | null {
  return isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function call<T>(
  path: string,
  body: Record<string, unknown>,
  accept: (value: unknown) => value is T,
  options: { noStore?: boolean } = {},
): Promise<Outcome<T>> {
  const response = await (options.noStore === true ? postNoStore(path, body) : post(path, body));
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  const parsed = await readJson(response);
  if (response.status !== 200) {
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  if (!accept(parsed)) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: parsed };
}

/** The CSV the service built. The answer is text, so a failure is read as JSON only when it is not a 200. */
export async function callCsv(
  path: string,
  body: Record<string, unknown>,
): Promise<Outcome<string>> {
  const response = await postNoStore(path, body);
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  if (response.status !== 200) {
    return {
      kind: "failed",
      status: response.status,
      error: errorCode(await readJson(response)),
    };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  if (text === "") {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: text };
}

export function saveCsv(text: string, filename: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

const MONEY = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });

/** Cents as dollars: 12345 reads "$123.45". */
export function formatMoney(cents: number): string {
  return MONEY.format(cents / 100);
}

/** What a person types into an amount box ("25", "25.5", "$1,000.00") as cents, or null when it is not an amount. */
export function parseMoney(text: string): number | null {
  const cleaned = text.trim().replace(/^\$/, "").replaceAll(",", "");
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) {
    return null;
  }
  return Math.round(Number(cleaned) * 100);
}

export function centsToInput(cents: number): string {
  return (cents / 100).toFixed(2);
}

const DAY = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Australia/Sydney",
});

/** A time as a Sydney date: "5 Jan 2026". */
export function formatDay(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : DAY.format(date);
}

/** A "2026-01-05" date with no time zone, read and shown as it is. */
export function formatPlainDay(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return value;
  }
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))));
}

export const GIVING_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  forbidden: "You do not have permission to do that.",
  gone: "This no longer exists. Reload to see the latest.",
  stale: "This was changed by someone else. Reload to see the latest.",
  generic: "That did not work. Try again.",
} as const;

/** The words for an answer that was not a success; `fallback` covers any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return GIVING_MESSAGES.offline;
  }
  if (outcome.status === 409 && outcome.error === "stale") {
    return GIVING_MESSAGES.stale;
  }
  if (outcome.status === 403) {
    return GIVING_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return GIVING_MESSAGES.gone;
  }
  return fallback;
}

// ---- Types the screens read -----------------------------------------------------------------

export type CampaignStatus = "active" | "completed" | "ended" | "inactive";

export interface CampaignRow {
  readonly id: string;
  readonly title: string;
  readonly status: CampaignStatus;
  readonly goalCents: number | null;
  readonly raisedCents: number;
  readonly donors: number;
  readonly donations: number;
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly updatedAt: string;
}

export interface CampaignDetail extends CampaignRow {
  readonly isActive: boolean;
  readonly description: string;
  readonly presetAmountsCents: readonly number[];
  readonly allowRecurring: boolean;
  readonly showGoal: boolean;
  readonly showRaised: boolean;
  readonly splits: readonly {
    readonly name: string;
    readonly description: string | null;
    readonly iconFileId: string | null;
  }[];
  readonly splitTotals: readonly { readonly name: string; readonly cents: number }[];
}

export type DonationStatus =
  | "pending"
  | "paid"
  | "failed"
  | "refunded"
  | "partly_refunded"
  | "disputed"
  | "review"
  | "expired";

export type DonationMethod = "card" | "cash" | "cheque" | "bank";

export const METHOD_LABELS: Readonly<Record<DonationMethod, string>> = {
  card: "Card",
  cash: "Cash",
  cheque: "Cheque",
  bank: "Bank transfer",
};

export const STATUS_LABELS: Readonly<Record<DonationStatus, string>> = {
  pending: "Pending",
  paid: "Paid",
  failed: "Failed",
  refunded: "Refunded",
  partly_refunded: "Partly refunded",
  disputed: "Disputed",
  review: "In review",
  expired: "Expired",
};

/** `none` is a gift added by hand that was given no receipt. */
export type ReceiptStatus = "sent" | "not_sent" | "failed" | "none";

export interface DonationRow {
  readonly id: string;
  readonly donor: string | null;
  readonly anonymous: boolean;
  readonly campaignId: string;
  readonly campaignTitle: string;
  readonly campaignDeleted: boolean;
  readonly frequency: "once" | "week" | "month" | "year";
  readonly amountCents: number;
  readonly refundedCents: number;
  readonly status: DonationStatus;
  readonly createdAt: string;
  readonly receiptStatus: ReceiptStatus;
  readonly receiptNumber: string | null;
  readonly method: DonationMethod;
}

export interface RefundRow {
  readonly id: string;
  readonly amountCents: number;
  readonly status: "pending" | "done" | "failed";
  readonly createdAt: string;
}

export interface DonationDetail extends DonationRow {
  readonly donorName: string | null;
  readonly donorEmail: string | null;
  readonly reference: string;
  readonly splits: readonly { readonly name: string; readonly cents: number }[];
  readonly receiptSentAt: string | null;
  readonly refunds: readonly RefundRow[];
  readonly refundableCents: number;
  readonly pendingRefund: RefundRow | null;
  readonly recurring: {
    readonly id: string;
    readonly interval: "week" | "month" | "year";
    readonly amountCents: number;
    readonly status: "pending" | "active" | "past_due" | "cancelled";
    readonly nextPaymentAt: string | null;
    readonly cancelledAt: string | null;
    readonly payments: readonly {
      readonly donationId: string;
      readonly amountCents: number;
      readonly status: DonationStatus;
      readonly createdAt: string;
    }[];
  } | null;
  /** What staff wrote when they added the gift. */
  readonly note: string | null;
  /** Answered only to staff who may see contacts. */
  readonly contact?: GivingDonationDetail["contact"];
  readonly sameEmail?: GivingDonationDetail["sameEmail"];
}

export interface Finance {
  readonly totals: {
    readonly grossCents: number;
    readonly refundedCents: number;
    readonly netCents: number;
    readonly gifts: number;
    readonly donors: number;
  };
  readonly byType: {
    readonly once: { readonly netCents: number; readonly gifts: number };
    readonly recurring: { readonly netCents: number; readonly gifts: number };
  };
  readonly campaigns: readonly {
    readonly id: string;
    readonly title: string;
    readonly goalCents: number | null;
    readonly raisedCents: number;
    readonly gifts: number;
  }[];
  readonly topDonors: readonly {
    readonly donor: string | null;
    readonly netCents: number;
    readonly gifts: number;
  }[];
  readonly receipts: {
    readonly sent: number;
    readonly notSent: number;
    readonly failed: number;
    readonly recent: readonly {
      readonly donationId: string;
      readonly number: string;
      readonly status: ReceiptStatus;
      readonly amountCents: number;
      readonly createdAt: string;
    }[];
  };
}

export type AccountStatus = "not_set_up" | "in_progress" | "ready" | "restricted";

export interface GivingSettings {
  readonly accountStatus: AccountStatus;
  readonly requirementsDue: number;
  readonly stripeEmailsOff: boolean;
  readonly paymentsReady: boolean;
  readonly legalName: string | null;
  readonly abn: string | null;
  readonly isDgr: boolean;
  readonly receiptPrefix: string;
  readonly useDefaultWording: boolean;
  readonly wording: string | null;
  readonly defaultWording: string | null;
  readonly abnMissing: boolean;
}

export interface Fee {
  readonly type: "none" | "percent" | "fixed";
  readonly percentBasisPoints: number | null;
  readonly fixedMinor: number | null;
  readonly gstInclusive: boolean;
}

// ---- Days and years --------------------------------------------------------------------------

/** The zone Giving counts days in, whatever the browser's is. */
export const GIVING_ZONE = "Australia/Sydney";

export const givingToday = (): string => dayIn(new Date(), GIVING_ZONE);

/** The earliest day a gift can have been received on: 7 years before `today`. */
export function oldestGiftDay(today: string): string {
  const day = `${String(Number(today.slice(0, 4)) - 7)}${today.slice(4)}`;
  return day.endsWith("-02-29") ? `${day.slice(0, 5)}02-28` : day;
}

/** A financial year is named by the year it ends in: 2027 is "2026-27". */
export function financialYearName(year: number): string {
  return `${String(year - 1)}-${String(year % 100).padStart(2, "0")}`;
}

export function financialYearDates(year: number): string {
  return `${financialYearName(year)} (1 July ${String(year - 1)} to 30 June ${String(year)})`;
}

// The guards read the shape a screen depends on. The service validates what it sends, so these
// only keep a malformed answer from reaching a render.
export const isCampaignList = (
  v: unknown,
): v is { campaigns: CampaignRow[]; page: number; pageSize: number; total: number } =>
  isRecord(v) && Array.isArray(v.campaigns) && typeof v.total === "number";
export const isCampaignDetail = (v: unknown): v is CampaignDetail =>
  isRecord(v) && typeof v.id === "string" && typeof v.title === "string" && "isActive" in v;
export const isDeletedCampaign = (v: unknown): v is { deleted: true; donations: number } =>
  isRecord(v) && v.deleted === true;
export const isDonationList = (
  v: unknown,
): v is { donations: DonationRow[]; page: number; pageSize: number; total: number } =>
  isRecord(v) && Array.isArray(v.donations) && typeof v.total === "number";
export const isDonationDetail = (v: unknown): v is DonationDetail =>
  isRecord(v) && typeof v.id === "string" && typeof v.reference === "string";
export const isRefunded = (
  v: unknown,
): v is { refundId: string; amountCents: number; refundedCents: number; status: string } =>
  isRecord(v) && typeof v.refundId === "string";
export const isDeletedDonations = (v: unknown): v is { deleted: number } =>
  isRecord(v) && typeof v.deleted === "number";
export const isResend = (v: unknown): v is { outcome: string } =>
  isRecord(v) && typeof v.outcome === "string";
export const isCancelled = (v: unknown): v is { cancelled: true } =>
  isRecord(v) && v.cancelled === true;
export const isFinance = (v: unknown): v is Finance =>
  isRecord(v) && isRecord(v.totals) && Array.isArray(v.topDonors);
export const isSettings = (v: unknown): v is GivingSettings =>
  isRecord(v) && typeof v.accountStatus === "string" && typeof v.receiptPrefix === "string";
export const isLink = (v: unknown): v is { url: string } =>
  isRecord(v) && typeof v.url === "string";
export const isRefresh = (
  v: unknown,
): v is {
  accountStatus: AccountStatus;
  requirementsDue: number;
  refreshed: boolean;
  fee: Fee | null;
} => isRecord(v) && typeof v.accountStatus === "string" && typeof v.refreshed === "boolean";

const parsedBy =
  <T>(schema: { safeParse(value: unknown): { success: boolean } }) =>
  (value: unknown): value is T =>
    schema.safeParse(value).success;

export const isContactGiving =
  parsedBy<ReturnType<typeof givingContactResponse.parse>>(givingContactResponse);
export const isAddedGift = parsedBy<ReturnType<typeof givingDonationsAddResponse.parse>>(
  givingDonationsAddResponse,
);
export const isLinked = parsedBy<ReturnType<typeof givingDonationsLinkResponse.parse>>(
  givingDonationsLinkResponse,
);
export const isPrintedReceipt = parsedBy<
  ReturnType<typeof givingDonationsReceiptPrintResponse.parse>
>(givingDonationsReceiptPrintResponse);
export const isStatement =
  parsedBy<ReturnType<typeof givingStatementResponse.parse>>(givingStatementResponse);
export const isStatementSent = parsedBy<ReturnType<typeof givingStatementSendResponse.parse>>(
  givingStatementSendResponse,
);

export const isStatements = parsedBy<ReturnType<typeof givingStatementsListResponse.parse>>(
  givingStatementsListResponse,
);
export const isStatementsStarted = parsedBy<ReturnType<typeof givingStatementsStartResponse.parse>>(
  givingStatementsStartResponse,
);
export const isStatementsStopped = parsedBy<ReturnType<typeof givingStatementsStopResponse.parse>>(
  givingStatementsStopResponse,
);
export const isStatementsPrinted = parsedBy<ReturnType<typeof givingStatementsPrintResponse.parse>>(
  givingStatementsPrintResponse,
);

/** Where a page hands the person to another site (Stripe). A test replaces `to`. */
export const redirect = {
  to(url: string): void {
    window.location.assign(url);
  },
  open(url: string): void {
    window.open(url, "_blank", "noopener,noreferrer");
  },
};
