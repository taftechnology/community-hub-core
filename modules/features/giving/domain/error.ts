export type GivingErrorCode =
  | "invalid_input"
  | "not_found"
  | "stale"
  | "campaign_has_recurring_gifts"
  | "payments_not_set_up"
  | "payments_not_ready"
  | "amount_too_large"
  | "already_refunded"
  | "refund_pending"
  | "provider_unavailable"
  | "not_refundable"
  | "not_cancellable"
  | "export_too_large"
  | "contact_gone"
  | "campaign_gone"
  | "date_out_of_range"
  | "likely_duplicate"
  | "daily_limit"
  | "id_conflict"
  | "legal_name_required"
  | "no_receipt"
  | "link_first"
  | "contact_view_required"
  | "no_email"
  | "no_gifts"
  | "statement_queued"
  | "statement_changed"
  | "run_going"
  | "nobody_to_email"
  | "year_not_ended"
  | "membership_unplaced"
  | "order_unplaced";

/** The cause of `provider_unavailable` when the payment was read but had not succeeded. */
export const PAYMENT_NOT_SUCCEEDED = "payment_not_succeeded";

/** A refusal of a Giving operation. Carries a code only, never a title, name, email or amount. */
export class GivingError extends Error {
  readonly code: GivingErrorCode;

  constructor(code: GivingErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = "GivingError";
    this.code = code;
  }
}
