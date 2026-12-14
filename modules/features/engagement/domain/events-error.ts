export const EVENT_ERROR_CODES = [
  "invalid_input",
  "not_found",
  "stale",
  "full",
  "duplicate",
  "not_open",
  "limit",
  "capacity_below_seats",
  "too_many_rows",
] as const;

export type EventsErrorCode = (typeof EVENT_ERROR_CODES)[number];

/** A refusal of an event or RSVP operation. Carries a code only, never a title, name, email, phone or link. */
export class EventsError extends Error {
  readonly code: EventsErrorCode;

  constructor(code: EventsErrorCode) {
    super(code);
    this.name = "EventsError";
    this.code = code;
  }
}
