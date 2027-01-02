/**
 * What a receipt says. Pure: no database, no clock. The numbers, the tax wording rule and the
 * wording choice are the spec's "Receipts" section.
 */

export const BUILT_IN_WORDING = "Thank you for your generous support of our community.";

import type { DonationMethod } from "./donation.js";

export type ReceiptFrequency = "once" | "week" | "month" | "year";

export interface ReceiptInput {
  readonly number: string;
  readonly paidAt: Date;
  /** Always the donor's name, even for an anonymous gift: the receipt goes only to the donor. */
  readonly donorName: string | null;
  readonly amountCents: number;
  readonly frequency: ReceiptFrequency;
  /** Said for cash, cheque and bank transfer only: an online gift's email is as it was. */
  readonly method?: DonationMethod;
  readonly campaignTitle: string;
  readonly legalName: string | null;
  readonly abn: string | null;
  readonly isDgr: boolean;
  readonly wording: string;
  readonly reference: string;
}

export interface SettingsWording {
  readonly useDefaultWording: boolean;
  readonly wording: string | null;
}

/** The parish's own wording wins when it has set one and has not chosen the default. */
export function chooseWording(settings: SettingsWording, platformDefault: string | null): string {
  const own = settings.wording?.trim() ?? "";
  if (!settings.useDefaultWording && own !== "") {
    return own;
  }
  const fallback = platformDefault?.trim() ?? "";
  return fallback === "" ? BUILT_IN_WORDING : fallback;
}

/** Whether the receipt may make a tax claim: ticked as a DGR and an ABN to print. */
export function mayClaimTax(input: { isDgr: boolean; abn: string | null }): boolean {
  return input.isDgr && input.abn !== null;
}

const FREQUENCY_WORDS: Record<Exclude<ReceiptFrequency, "once">, string> = {
  week: "weekly gift",
  month: "monthly gift",
  year: "yearly gift",
};

export const PAID_BY: Record<DonationMethod, string | null> = {
  card: null,
  cash: "Cash",
  cheque: "Cheque",
  bank: "Bank transfer",
};

export function formatAud(cents: number): string {
  const dollars = Math.trunc(cents / 100);
  const rest = String(Math.abs(cents % 100)).padStart(2, "0");
  return `$${dollars.toLocaleString("en-AU")}.${rest}`;
}

export function formatSydneyDate(date: Date): string {
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

export function formatAbn(abn: string): string {
  return `${abn.slice(0, 2)} ${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8)}`;
}

export interface RenderedReceipt {
  readonly subject: string;
  readonly text: string;
}

/** A receipt's closing sentence about tax. A statement, which lists gifts, has its own. */
export function taxSentence(input: {
  legalName: string | null;
  abn: string | null;
  isDgr: boolean;
}): string {
  const organisation = input.legalName ?? "Your parish";
  return mayClaimTax(input)
    ? `${organisation} is a deductible gift recipient (DGR). This gift is tax deductible in Australia.`
    : "Thank you for your gift.";
}

export function renderReceipt(input: ReceiptInput): RenderedReceipt {
  const organisation = input.legalName ?? "Your parish";
  const amount =
    input.frequency === "once"
      ? formatAud(input.amountCents)
      : `${formatAud(input.amountCents)} (${FREQUENCY_WORDS[input.frequency]})`;
  const lines: string[] = [];
  lines.push(`Receipt ${input.number}`);
  lines.push("");
  lines.push(input.donorName === null ? "Dear donor," : `Dear ${input.donorName},`);
  lines.push("");
  lines.push(input.wording);
  lines.push("");
  lines.push(`Date: ${formatSydneyDate(input.paidAt)}`);
  lines.push(`Amount: ${amount}`);
  const paidBy = PAID_BY[input.method ?? "card"];
  if (paidBy !== null) {
    lines.push(`Paid by: ${paidBy}`);
  }
  lines.push(`Campaign: ${input.campaignTitle}`);
  lines.push(`Received by: ${organisation}`);
  if (input.abn !== null) {
    lines.push(`ABN: ${formatAbn(input.abn)}`);
  }
  lines.push(`Reference: ${input.reference}`);
  lines.push("");
  lines.push(taxSentence(input));
  return { subject: `Your receipt ${input.number} from ${organisation}`, text: lines.join("\n") };
}
