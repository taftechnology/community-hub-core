// The yearly statement (spec 2026-12-31-gifts-by-hand). Pure: no database, no clock.

import type { DonationMethod } from "./donation.js";
import {
  formatAbn,
  formatAud,
  mayClaimTax,
  PAID_BY,
  taxSentence,
  type RenderedReceipt,
} from "./receipt.js";

/** An Australian financial year is named by the year it ends in: 1 July to 30 June. */
export function financialYearOf(day: string): number {
  const year = Number(day.slice(0, 4));
  return Number(day.slice(5, 7)) >= 7 ? year + 1 : year;
}

export function financialYearDays(financialYear: number): { from: string; to: string } {
  return { from: `${financialYear - 1}-07-01`, to: `${financialYear}-06-30` };
}

export function financialYearLabel(financialYear: number): string {
  return `${financialYear - 1}-${String(financialYear % 100).padStart(2, "0")}`;
}

export interface StatementLine {
  /** `YYYY-MM-DD`, the day it was received. */
  readonly receivedOn: string;
  readonly campaignTitle: string;
  readonly method: DonationMethod;
  readonly receiptNumber: string | null;
  readonly amountCents: number;
  readonly refundedCents: number;
  /** The name on the gift, only when the lines carry different names. */
  readonly donorName: string | null;
}

export interface StatementInput {
  readonly legalName: string;
  readonly abn: string | null;
  readonly isDgr: boolean;
  readonly donorName: string | null;
  readonly financialYear: number;
  /** `YYYY-MM-DD`. */
  readonly madeOn: string;
  readonly lines: readonly StatementLine[];
  readonly totalCents: number;
}

function words(day: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    timeZone: "UTC",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(`${day}T00:00:00Z`));
}

export function renderStatement(input: StatementInput): RenderedReceipt {
  const year = financialYearLabel(input.financialYear);
  const days = financialYearDays(input.financialYear);
  const lines: string[] = [
    `Giving statement ${year}`,
    "",
    input.legalName,
    ...(input.abn === null ? [] : [`ABN: ${formatAbn(input.abn)}`]),
    "",
    `Donor: ${input.donorName ?? "Not named"}`,
    `Financial year: ${words(days.from)} to ${words(days.to)}`,
    `Made on: ${words(input.madeOn)}`,
    "",
  ];
  for (const line of input.lines) {
    lines.push(
      [
        words(line.receivedOn),
        ...(line.donorName === null ? [] : [line.donorName]),
        line.campaignTitle,
        PAID_BY[line.method] ?? "Card",
        line.receiptNumber === null ? "No receipt" : `Receipt ${line.receiptNumber}`,
        formatAud(line.amountCents),
        ...(line.refundedCents === 0 ? [] : [`Refunded ${formatAud(line.refundedCents)}`]),
      ].join(", "),
    );
  }
  lines.push(
    "",
    `Total: ${formatAud(input.totalCents)}`,
    "",
    // One gift is spoken of as the receipt speaks of it.
    input.lines.length === 1
      ? taxSentence(input)
      : mayClaimTax(input)
        ? `${input.legalName} is a deductible gift recipient (DGR). These gifts are tax deductible in Australia.`
        : "Thank you for your gifts.",
    "If you already have a receipt for a gift on this list, don't claim it twice.",
  );
  return {
    subject: `Your giving statement ${year} from ${input.legalName}`,
    text: lines.join("\n"),
  };
}
