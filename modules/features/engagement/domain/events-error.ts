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
  "confirm_no_children",
  "picture_invalid",
  "pictures_failed",
] as const;

export type EventsErrorCode = (typeof EVENT_ERROR_CODES)[number];

/** The input a picture refusal belongs to. */
export type EventsErrorField = "banner" | "gallery" | "noChildrenConfirmed";

/** A refusal of an event or RSVP operation. Carries a code only, never a title, name, email, phone or link. */
export class EventsError extends Error {
  readonly code: EventsErrorCode;

  readonly field: EventsErrorField | undefined;

  constructor(code: EventsErrorCode, field?: EventsErrorField) {
    super(code);
    this.name = "EventsError";
    this.code = code;
    this.field = field;
  }
}
