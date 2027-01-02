// Donation rules (Giving spec, "Donations"). Amounts are integer cents in AUD.

export const DONATION_PAGE_SIZE = 25;
/** One request deletes at most this many gifts. */
export const BULK_DELETE_MAX = 100;
/** A CSV export holds at most this many rows; above it the admin is asked to narrow the dates. */
export const EXPORT_MAX_ROWS = 50_000;
/** The name every list, the Finance page and the CSV show for an anonymous gift. */
export const ANONYMOUS_LABEL = "Anonymous";

/** The statuses staff filter by. "expired" is hidden from a list unless the filter asks for it. */
export const DONATION_STATUSES = [
  "pending",
  "paid",
  "failed",
  "refunded",
  "partly_refunded",
  "disputed",
  "review",
  "expired",
] as const;
export type DonationStatus = (typeof DONATION_STATUSES)[number];

export const DONATION_FREQUENCY_FILTERS = ["once", "recurring"] as const;
export type DonationFrequencyFilter = (typeof DONATION_FREQUENCY_FILTERS)[number];

/** How a gift was paid. Every online gift is `card`; the others are added by hand. */
export const DONATION_METHODS = ["card", "cash", "cheque", "bank"] as const;
export type DonationMethod = (typeof DONATION_METHODS)[number];

/** `none` is a gift added by hand that was given no receipt. */
export type ReceiptDisplayStatus = "sent" | "not_sent" | "failed" | "none";

/**
 * The status staff see, from the ledger row. A fully refunded gift, and a lost dispute (which
 * counts as refunded in full), are "refunded". A paid gift with some refund is "partly_refunded".
 */
export function donationStatus(payment: {
  status: string;
  amountCents: number;
  refundedCents: number;
}): DonationStatus {
  switch (payment.status) {
    case "paid":
      if (payment.refundedCents <= 0) {
        return "paid";
      }
      return payment.refundedCents >= payment.amountCents ? "refunded" : "partly_refunded";
    case "dispute_lost":
      return "refunded";
    case "disputed":
    case "pending":
    case "failed":
    case "expired":
    case "review":
      return payment.status;
    default:
      return "failed";
  }
}

/** Receipt status as the admin reads it: pending counts as "not sent" until it goes out. */
export function receiptDisplayStatus(stored: string | null): "sent" | "not_sent" | "failed" {
  if (stored === "sent") {
    return "sent";
  }
  if (stored === "failed") {
    return "failed";
  }
  return "not_sent";
}

/** `1234` becomes `12.34`. Always two decimals, no thousands separator, so a spreadsheet reads it. */
export function centsToDollars(cents: number): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(cents));
  const whole = Math.floor(abs / 100);
  const part = String(abs % 100).padStart(2, "0");
  return `${sign}${whole}.${part}`;
}

/**
 * One CSV cell. A value whose first non-space character is `=`, `+`, `-` or `@` (or that starts with a tab or carriage return, which
 * some spreadsheets also treat as the start of a formula) is made text by a leading apostrophe, and
 * it is then quoted. A value with a comma, a quote or a line break is quoted, with quotes doubled.
 * Amounts are written by `centsToDollars` as plain numbers; they go through here too, and a refund
 * shown as a negative number is not one this export writes.
 */
export function csvCell(value: string): string {
  const risky = /^[\t\r]|^\s*[=+\-@]/.test(value);
  const text = risky ? `'${value}` : value;
  if (risky || /[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export const CSV_COLUMNS = [
  "Donor",
  "Email",
  "Campaign",
  "Type",
  "Method",
  "Amount",
  "Refunded",
  "Date",
  "Status",
  "Receipt",
  "Reference",
] as const;

export function csvRow(cells: readonly string[]): string {
  return cells.map(csvCell).join(",");
}

/** The whole file: a header and one line per row, CRLF line ends, a trailing newline. */
export function buildCsv(rows: readonly (readonly string[])[]): string {
  return [csvRow(CSV_COLUMNS), ...rows.map(csvRow)].join("\r\n") + "\r\n";
}
