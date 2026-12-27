export const RECORDS_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "forbidden",
  "needs_pdf",
  "file_in_use",
  "unavailable",
  "conflict",
  "limit_reached",
] as const;

export type RecordsErrorCode = (typeof RECORDS_ERROR_CODES)[number];

/** Carries a code and nothing else: never a name, a purpose or a document type. */
export class RecordsError extends Error {
  readonly code: RecordsErrorCode;
  constructor(code: RecordsErrorCode) {
    super(code);
    this.name = "RecordsError";
    this.code = code;
  }
}
