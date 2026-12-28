export const MEMBERSHIP_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "conflict",
  "limit_reached",
  "name_taken",
  "contact_gone",
  "already_member",
  "plan_unavailable",
  "invalid_status",
  "term_ended",
  "term_not_started",
  "overlaps_term",
  "unavailable",
] as const;

export type MembershipErrorCode = (typeof MEMBERSHIP_ERROR_CODES)[number];

/** Carries a code and nothing else: never a name, a number, an email or a note. */
export class MembershipError extends Error {
  readonly code: MembershipErrorCode;
  constructor(code: MembershipErrorCode) {
    super(code);
    this.name = "MembershipError";
    this.code = code;
  }
}
