/**
 * Core's names for GivingJar's `error.code` values (architecture §14.2). The mapping is by code,
 * never by HTTP status: GivingJar answers 400 for several different refusals. A code that is not
 * listed here, a network failure, a timeout and an unreadable answer all become
 * `provider_unavailable`.
 */
export const PAYMENT_ERROR_CODES = [
  "amount_too_large",
  "already_refunded",
  "fee_not_supported",
  "account_not_ready",
  "not_found",
  "invalid_text",
  "invalid_url",
  "key_mode_mismatch",
  "in_progress",
  "rate_limited",
  "provider_unavailable",
] as const;

export type PaymentErrorCode = (typeof PAYMENT_ERROR_CODES)[number];

const MAPPED: ReadonlySet<string> = new Set(
  PAYMENT_ERROR_CODES.filter((code) => code !== "provider_unavailable"),
);

/** The message is fixed text. A provider's own message is never copied, because it can name a person. */
const MESSAGES: Record<PaymentErrorCode, string> = {
  amount_too_large: "The refund is more than can be refunded.",
  already_refunded: "The payment is already fully refunded.",
  fee_not_supported: "A fixed platform fee cannot be used for recurring gifts.",
  account_not_ready: "The payments account cannot take payments yet.",
  not_found: "The payments provider does not know that record.",
  invalid_text: "The text cannot hold an email address, web address or phone number.",
  invalid_url: "A return address was not accepted by the payments provider.",
  key_mode_mismatch: "The payments key does not match the payments environment.",
  in_progress: "The same request is still running.",
  rate_limited: "Too many requests to the payments provider.",
  provider_unavailable: "The payments provider is unavailable.",
};

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;

  constructor(code: PaymentErrorCode) {
    super(MESSAGES[code]);
    this.name = "PaymentError";
    this.code = code;
  }
}

/** Maps a GivingJar `error.code` to a core code. Never looks at the HTTP status. */
export function mapProviderCode(code: unknown): PaymentErrorCode {
  if (typeof code === "string" && MAPPED.has(code)) {
    return code as PaymentErrorCode;
  }
  return "provider_unavailable";
}
