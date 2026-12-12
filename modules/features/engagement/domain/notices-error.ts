export type NoticesErrorCode =
  "invalid_input" | "not_found" | "stale" | "too_many" | "too_many_rows";

/** A refusal of a notice operation. Carries a code only, never a title, text, link or reason. */
export class NoticesError extends Error {
  readonly code: NoticesErrorCode;

  constructor(code: NoticesErrorCode) {
    super(code);
    this.name = "NoticesError";
    this.code = code;
  }
}
