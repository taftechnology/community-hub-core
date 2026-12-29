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
  "abn_missing",
  "unavailable",
  "unknown_fill_ins",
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

/** A template with `{{…}}` that is no fill-in. It carries what staff typed, to name it back. */
export class UnknownFillInsError extends MembershipError {
  readonly fillIns: readonly string[];
  constructor(fillIns: readonly string[]) {
    super("unknown_fill_ins");
    this.fillIns = fillIns;
  }
}
