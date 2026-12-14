const ACCOUNT_ID = /^[A-Za-z0-9_]{1,64}$/;

// A connected account id from the payment provider (Stripe's `acct_...`). Letters, digits and
// underscores only, which is what the database check allows.
export function isGivingAccountId(value: unknown): value is string {
  return typeof value === "string" && ACCOUNT_ID.test(value);
}

export const RECEIPT_WORDING_MAX = 2000;

// Plain text, 1 to 2,000 characters, not blank. The database counts characters (code points), so a
// string of emoji is measured the same way.
export function isReceiptWording(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    return false;
  }
  // A code point is at most two UTF-16 units, so a longer string cannot fit and is not spread.
  if (value.length > RECEIPT_WORDING_MAX * 2) {
    return false;
  }
  return [...value].length <= RECEIPT_WORDING_MAX;
}
