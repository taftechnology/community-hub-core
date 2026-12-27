export const VOLUNTEERS_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "conflict",
  "limit_reached",
  "under_age",
  "needs_check",
  "invalid_status",
  "contact_gone",
  "already_volunteer",
  "file_in_use",
  "unavailable",
] as const;

export type VolunteersErrorCode = (typeof VOLUNTEERS_ERROR_CODES)[number];

/** Carries a code and nothing else: never a name, a number or a note. */
export class VolunteersError extends Error {
  readonly code: VolunteersErrorCode;
  constructor(code: VolunteersErrorCode) {
    super(code);
    this.name = "VolunteersError";
    this.code = code;
  }
}
