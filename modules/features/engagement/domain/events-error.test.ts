import { describe, expect, it } from "vitest";

import { EVENT_ERROR_CODES, EventsError, type EventsErrorCode } from "./events-error.js";

describe("EventsError", () => {
  const codes: EventsErrorCode[] = [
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
  ];

  it.each(codes)("carries the code %s as its name, code and message, and nothing else", (code) => {
    const error = new EventsError(code);
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(EventsError);
    expect(error.name).toBe("EventsError");
    expect(error.code).toBe(code);
    expect(error.message).toBe(code);
  });

  it("permits exactly twelve codes matching EVENT_ERROR_CODES", () => {
    expect(codes).toHaveLength(12);
    expect(EVENT_ERROR_CODES).toEqual(codes);
  });
});
