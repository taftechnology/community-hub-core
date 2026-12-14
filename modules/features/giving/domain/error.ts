export type GivingErrorCode =
  | "invalid_input"
  | "not_found"
  | "stale"
  | "campaign_has_recurring_gifts"
  | "payments_not_set_up"
  | "payments_not_ready";

/** A refusal of a Giving operation. Carries a code only, never a title, name, email or amount. */
export class GivingError extends Error {
  readonly code: GivingErrorCode;

  constructor(code: GivingErrorCode) {
    super(code);
    this.name = "GivingError";
    this.code = code;
  }
}
