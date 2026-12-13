import { describe, expect, it } from "vitest";

import {
  RSVP_LIMIT,
  RSVP_PAGE_SIZE,
  RSVP_STATUSES,
  capacityAllowed,
  matchRsvp,
  seatsLeft,
  seatsTaken,
  wouldExceedCapacity,
  type RsvpSearchRow,
} from "./events-rsvps.js";

function contact(overrides: Partial<RsvpSearchRow> = {}): RsvpSearchRow {
  return {
    kind: "contact",
    name: "Sam Example",
    email: "sam.example@example.test",
    phone: "0491 570 156",
    ...overrides,
  };
}

const REMOVED: RsvpSearchRow = {
  kind: "removed",
  name: null,
  email: null,
  phone: null,
};

describe("RSVP constants", () => {
  it("defines the closed status list, page size and per-event limit", () => {
    expect(RSVP_STATUSES).toEqual(["attending", "maybe", "pending", "declined"]);
    expect(RSVP_PAGE_SIZE).toBe(50);
    expect(RSVP_LIMIT).toBe(5_000);
  });
});

describe("seatsTaken and wouldExceedCapacity", () => {
  it("pin 30: declined takes no seat and a null capacity never fills", () => {
    expect(
      seatsTaken([
        { status: "attending" },
        { status: "maybe" },
        { status: "pending" },
        { status: "declined" },
        { status: "declined" },
      ]),
    ).toBe(3);

    expect(seatsTaken([{ status: "declined" }])).toBe(0);
    expect(seatsTaken([])).toBe(0);

    // Capacity 2 with 2 seats refuses Attending, Maybe, Pending and accepts Declined
    expect(wouldExceedCapacity(2, 1, "attending")).toBe(false);
    expect(wouldExceedCapacity(2, 2, "attending")).toBe(true);
    expect(wouldExceedCapacity(2, 2, "maybe")).toBe(true);
    expect(wouldExceedCapacity(2, 2, "pending")).toBe(true);
    expect(wouldExceedCapacity(2, 2, "declined")).toBe(false);

    // Null capacity never fills
    expect(wouldExceedCapacity(null, 500, "attending")).toBe(false);
    expect(wouldExceedCapacity(null, 500, "maybe")).toBe(false);
    expect(wouldExceedCapacity(null, 500, "pending")).toBe(false);
    expect(wouldExceedCapacity(null, 500, "declined")).toBe(false);
  });
});

describe("capacityAllowed and seatsLeft", () => {
  it("pin 31: capacityAllowed refuses capacity below seats taken", () => {
    expect(capacityAllowed(2, 3)).toBe(false);
    expect(capacityAllowed(3, 3)).toBe(true);
    expect(capacityAllowed(4, 3)).toBe(true);
    expect(capacityAllowed(null, 3)).toBe(true);
  });

  it("computes remaining seats and clamps at zero", () => {
    expect(seatsLeft(null, 10)).toBeNull();
    expect(seatsLeft(10, 4)).toBe(6);
    expect(seatsLeft(10, 12)).toBe(0);
  });
});

describe("matchRsvp", () => {
  it("pin 36: matchRsvp matches name, email and formatted phone case-insensitively and hides removed rows for non-empty terms", () => {
    const sam = contact();

    // Name substring, case-insensitive
    expect(matchRsvp(sam, "sam")).toBe(true);
    expect(matchRsvp(sam, "EXAM")).toBe(true);

    // Email in another case
    expect(matchRsvp(sam, "SAM.EXAMPLE@EXAMPLE.TEST")).toBe(true);
    expect(matchRsvp(sam, "example.test")).toBe(true);

    // Phone typed with spaces, without spaces, or with dashes/parens against stored "0491 570 156"
    expect(matchRsvp(sam, "0491 570 156")).toBe(true);
    expect(matchRsvp(sam, "0491570156")).toBe(true);
    expect(matchRsvp(sam, "(0491) 570-156")).toBe(true);
    expect(matchRsvp(sam, "570 15")).toBe(true);

    // Stored phone without spaces matches typed spaces
    expect(matchRsvp(contact({ phone: "0491570156" }), "0491 570")).toBe(true);

    // Non-matches
    expect(matchRsvp(sam, "someone else")).toBe(false);
    expect(matchRsvp(sam, "0491 570 157")).toBe(false);
    expect(matchRsvp(sam, "---")).toBe(false);
    expect(matchRsvp(contact({ email: null, phone: null }), "example.test")).toBe(false);

    // Empty term matches all including removed; non-empty term matches no removed row
    expect(matchRsvp(sam, "")).toBe(true);
    expect(matchRsvp(REMOVED, "")).toBe(true);
    expect(matchRsvp(REMOVED, "   ")).toBe(true);
    expect(matchRsvp(REMOVED, "sam")).toBe(false);
    expect(matchRsvp(REMOVED, "removed")).toBe(false);
  });
});
