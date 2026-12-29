// What the shop's emails say (spec 2026-12-28-commerce). Pure: no database, no clock. Plain text
// only. A receipt is made from what the order saved, never from today's products. Nothing a buyer
// typed is in any of them, and whatever the parish typed into a one-line field stays on one line.

import type { OrderEmailKind } from "./values.js";

/** For a parish that has saved no time zone. */
export const DEFAULT_SHOP_ZONE = "Australia/Sydney";

export interface ReceiptLine {
  readonly name: string;
  readonly quantity: number;
  readonly priceCents: number;
  readonly gstFree: boolean;
}

export interface ShopReceiptFacts {
  readonly communityName: string;
  readonly legalName: string | null;
  readonly abn: string | null;
  readonly number: number;
  readonly paidAt: Date;
  readonly timeZone: string;
  readonly lines: readonly ReceiptLine[];
  /** What was paid. It is not the lines' sum when staff accepted another amount. */
  readonly totalCents: number;
  readonly gstCents: number;
  readonly gstIncluded: boolean;
  readonly pickupText: string | null;
}

interface Words {
  readonly subject: string;
  readonly text: string;
}

const oneLine = (value: string) => value.replace(/[\s\p{Cc}]+/gu, " ").trim();

/** Text the parish typed over several lines: its line breaks stay, other control characters go. */
const severalLines = (value: string) =>
  value
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/(?!\n)\p{Cc}/gu, " ")
    .trim();

const dollars = (cents: number) =>
  `A$${Math.trunc(cents / 100).toLocaleString("en-AU")}.${String(cents % 100).padStart(2, "0")}`;

const spacedAbn = (abn: string) =>
  `${abn.slice(0, 2)} ${abn.slice(2, 5)} ${abn.slice(5, 8)} ${abn.slice(8)}`;

/** The day of an instant where the parish is, as "15 December 2026". */
const longDay = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone,
  }).format(at);

function collect(pickupText: string | null): string[] {
  const text = severalLines(pickupText ?? "");
  return text === "" ? [] : ["How to collect your order:", ...text.split("\n"), ""];
}

/** A tax invoice needs the order's GST and an ABN the parish has now; otherwise it is a receipt. */
export function composeShopReceipt(facts: ShopReceiptFacts): Words {
  const community = oneLine(facts.communityName);
  const legalName = oneLine(facts.legalName ?? "");
  const taxInvoice = facts.gstIncluded && facts.abn !== null;
  const heading = taxInvoice ? "Tax invoice" : "Receipt";
  const products = facts.lines.reduce((sum, line) => sum + line.priceCents * line.quantity, 0);
  const whole = products === facts.totalCents;
  const text = [
    heading,
    "",
    community,
    ...(legalName === "" || legalName === community ? [] : [legalName]),
    ...(facts.abn === null ? [] : [`ABN ${spacedAbn(facts.abn)}`]),
    "",
    `Order ${facts.number}`,
    `Date paid: ${longDay(facts.paidAt, facts.timeZone)}`,
    "",
    ...facts.lines.flatMap((line) => [
      `${oneLine(line.name)}${taxInvoice && line.gstFree ? " (no GST)" : ""}`,
      `${line.quantity} x ${dollars(line.priceCents)} = ${dollars(line.priceCents * line.quantity)}`,
    ]),
    "",
    ...(whole
      ? [`Total: ${dollars(facts.totalCents)}`]
      : [`Products: ${dollars(products)}`, `Amount paid: ${dollars(facts.totalCents)}`]),
    ...(taxInvoice
      ? [`GST included in the ${whole ? "total" : "amount paid"}: ${dollars(facts.gstCents)}`]
      : []),
    "",
    ...collect(facts.pickupText),
    "This is a purchase, not a donation.",
  ].join("\n");
  return { subject: `${heading} for order ${facts.number}, ${community}`, text };
}

export function composeStatusEmail(facts: {
  readonly kind: OrderEmailKind;
  readonly number: number;
  readonly communityName: string;
  readonly pickupText: string | null;
  /**
   * A reply to the email reaches the parish. `null` is for the admin's preview, which can't know:
   * the line about questions is then left out, and the screen says so in its own words.
   */
  readonly canReply: boolean | null;
}): Words {
  const community = oneLine(facts.communityName);
  const order = `Order ${facts.number}`;
  const said = {
    ready: {
      subject: "is ready to collect",
      body: [`${order} is ready to collect.`, "", ...collect(facts.pickupText)],
    },
    completed: { subject: "is completed", body: [`${order} is completed. Thank you.`, ""] },
    cancelled: {
      subject: "is cancelled",
      body: [
        `${order} is cancelled.`,
        "",
        "If a refund is due, it is made separately. This email does not confirm one.",
        ...(facts.canReply === null
          ? []
          : [
              facts.canReply
                ? "If you have a question, reply to this email."
                : `If you have a question, contact ${community}.`,
            ]),
        "",
      ],
    },
  }[facts.kind];
  return {
    subject: `${order} ${said.subject}, ${community}`,
    text: [...said.body, community].join("\n"),
  };
}

/**
 * The email to staff: the parish, so that somebody on the staff of two can tell them apart, the
 * order's number and where to open it. No buyer, product or amount.
 */
export function composeOrderAlert(facts: {
  readonly number: number;
  /** It waits on "Check the payment". */
  readonly held: boolean;
  readonly communityName: string;
  /** The order's address in the admin, or null where the service knows none. */
  readonly link: string | null;
}): Words {
  const what = facts.held
    ? `Order ${facts.number}: check the payment`
    : `New order ${facts.number}`;
  const subject = `${what}, ${oneLine(facts.communityName)}`;
  return {
    subject,
    text: [subject, "", facts.link ?? "Sign in to Community Hub to see it."].join("\n"),
  };
}
