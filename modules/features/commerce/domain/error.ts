export const COMMERCE_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "conflict",
  "limit_reached",
  "name_taken",
  "sku_taken",
  "category_gone",
  "category_in_use",
  "abn_missing",
  "picture_invalid",
  "confirm_no_children",
  "pictures_failed",
  // What staff may do with an order, and why not.
  "needs_checking",
  "not_held",
  "amount_unknown",
  "refunded",
  "disputed",
  "refund_pending",
  "not_finished",
  "no_receipt",
  "no_buyer_email",
  "receipt_pending",
  "unavailable",
] as const;

export type CommerceErrorCode = (typeof COMMERCE_ERROR_CODES)[number];

/** Carries a code and the name of a field: never a name, an email or a note. */
export class CommerceError extends Error {
  readonly code: CommerceErrorCode;
  readonly field: string | undefined;
  constructor(code: CommerceErrorCode, field?: string) {
    super(code);
    this.name = "CommerceError";
    this.code = code;
    this.field = field;
  }
}
