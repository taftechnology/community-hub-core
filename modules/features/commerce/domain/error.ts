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
  "unavailable",
] as const;

export type CommerceErrorCode = (typeof COMMERCE_ERROR_CODES)[number];

/** Carries a code and nothing else: never a name, an email or a note. */
export class CommerceError extends Error {
  readonly code: CommerceErrorCode;
  constructor(code: CommerceErrorCode) {
    super(code);
    this.name = "CommerceError";
    this.code = code;
  }
}
