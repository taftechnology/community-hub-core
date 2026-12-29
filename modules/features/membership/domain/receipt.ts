// What a membership receipt says (spec 2026-12-27-membership). Pure: no database, no clock. Plain
// text only. It is a tax invoice when the request said its price included GST and the parish has
// an ABN now.

import { longDate } from "./dates.js";
import { formatInvoiceNumber } from "./membership.js";

export interface ReceiptFacts {
  readonly communityName: string;
  readonly legalName: string | null;
  readonly abn: string | null;
  readonly payerName: string;
  readonly invoiceNumber: number;
  /** The community's own day. */
  readonly paidOn: string;
  readonly planName: string;
  readonly startsOn: string;
  readonly endsOn: string;
  /** What was taken. */
  readonly amountCents: number;
  readonly gstIncluded: boolean;
  /** It was paid by a repeating payment. */
  readonly repeats: boolean;
  /** A reply to the email reaches the parish. */
  readonly canReply: boolean;
}

const oneLine = (value: string) => value.replace(/[\s\p{Cc}]+/gu, " ").trim();

const dollars = (cents: number) =>
  `A$${Math.trunc(cents / 100).toLocaleString("en-AU")}.${String(cents % 100).padStart(2, "0")}`;

const spacedAbn = (abn: string) =>
  `${abn.slice(0, 2)} ${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8)}`;

export function composeReceipt(facts: ReceiptFacts): { subject: string; text: string } {
  const community = oneLine(facts.communityName);
  const taxInvoice = facts.gstIncluded && facts.abn !== null;
  const heading = taxInvoice ? "Tax invoice" : "Receipt";
  const lines = [
    heading,
    "",
    oneLine(facts.payerName),
    `Invoice number: ${formatInvoiceNumber(facts.invoiceNumber)}`,
    `Date paid: ${longDate(facts.paidOn)}`,
    `Plan: ${oneLine(facts.planName)}`,
    `Period: from ${longDate(facts.startsOn)} to ${longDate(facts.endsOn)}`,
    `Amount: ${dollars(facts.amountCents)}`,
    ...(taxInvoice ? [`Includes GST of ${dollars(Math.round(facts.amountCents / 11))}`] : []),
    "",
    oneLine(facts.legalName ?? "") || community,
    ...(facts.abn === null ? [] : [`ABN ${spacedAbn(facts.abn)}`]),
    "",
    "This is a membership fee, not a donation.",
    ...(facts.repeats
      ? [
          "",
          facts.canReply
            ? "To stop your monthly payments, reply to this email."
            : `To stop your monthly payments, contact ${community}.`,
        ]
      : []),
  ];
  return { subject: `${heading} for your membership, ${community}`, text: lines.join("\n") };
}
