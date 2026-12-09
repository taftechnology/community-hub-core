export type IdentityErrorCode =
  | "invalid_email"
  | "email_unavailable"
  | "invalid_ceremony"
  | "invalid_grant"
  | "invalid_input"
  | "self"
  | "already_operator"
  | "not_operator"
  | "forbidden"
  | "last_holder"
  | "enrolment_open";

export class IdentityError extends Error {
  readonly code: IdentityErrorCode;

  constructor(code: IdentityErrorCode) {
    super(code);
    this.name = "IdentityError";
    this.code = code;
  }
}
