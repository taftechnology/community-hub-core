export type SupportErrorCode = "invalid_input" | "not_found" | "request_closed" | "rate_limited";

// The message is the code and nothing else: no subject, message, address or name ever reaches an
// error (architecture §12.3).
export class SupportError extends Error {
  readonly code: SupportErrorCode;

  constructor(code: SupportErrorCode) {
    super(code);
    this.name = "SupportError";
    this.code = code;
  }
}
