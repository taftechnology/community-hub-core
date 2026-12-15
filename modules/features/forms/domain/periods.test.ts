import { describe, expect, it } from "vitest";

import { civilDateIn, periodBounds } from "./periods.js";

const iso = (date: Date): string => date.toISOString();

describe("civilDateIn", () => {
  it("gives the zone's calendar day either side of local midnight", () => {
    expect(civilDateIn(new Date("2026-12-14T12:59:59Z"), "Australia/Sydney")).toBe("2026-12-14");
    expect(civilDateIn(new Date("2026-12-14T13:00:00Z"), "Australia/Sydney")).toBe("2026-12-15");
  });
});

describe("periodBounds", () => {
  it("pin 76: today runs from local midnight to the next one", () => {
    const b = periodBounds(new Date("2026-12-16T05:00:00Z")); // Wed 16 Dec 16:00 Sydney
    expect(b.today).toBe("2026-12-16");
    expect(iso(b.dayStart)).toBe("2026-12-15T13:00:00.000Z");
    expect(iso(b.dayEnd)).toBe("2026-12-16T13:00:00.000Z");
  });

  it("pin 76: an instant either side of local midnight belongs to different days", () => {
    const before = periodBounds(new Date("2026-12-15T12:59:59Z"));
    const after = periodBounds(new Date("2026-12-15T13:00:00Z"));
    expect(before.today).toBe("2026-12-15");
    expect(after.today).toBe("2026-12-16");
    expect(iso(after.dayStart)).toBe("2026-12-15T13:00:00.000Z");
  });

  it("pin 76: the week starts on Monday, and an instant either side of Monday midnight changes week", () => {
    const sunday = periodBounds(new Date("2026-12-13T12:59:59Z")); // Sun 13 Dec 23:59:59
    const monday = periodBounds(new Date("2026-12-13T13:00:00Z")); // Mon 14 Dec 00:00:00
    expect(iso(sunday.weekStart)).toBe("2026-12-06T13:00:00.000Z"); // Mon 7 Dec
    expect(iso(sunday.weekEnd)).toBe("2026-12-13T13:00:00.000Z");
    expect(iso(monday.weekStart)).toBe("2026-12-13T13:00:00.000Z"); // Mon 14 Dec
    expect(iso(monday.weekEnd)).toBe("2026-12-20T13:00:00.000Z");
  });

  it("pin 76: a Sunday belongs to the week that began the Monday before, not the next", () => {
    const b = periodBounds(new Date("2026-12-20T02:00:00Z")); // Sun 20 Dec 13:00
    expect(iso(b.weekStart)).toBe("2026-12-13T13:00:00.000Z");
    expect(iso(b.weekEnd)).toBe("2026-12-20T13:00:00.000Z");
  });

  it("copes with the daylight-saving start (Sunday 4 October 2026): the day is 23 hours, the week 167", () => {
    const b = periodBounds(new Date("2026-10-04T05:00:00Z")); // Sun 4 Oct 16:00 AEDT
    expect(iso(b.dayStart)).toBe("2026-10-03T14:00:00.000Z"); // 00:00 AEST (+10)
    expect(iso(b.dayEnd)).toBe("2026-10-04T13:00:00.000Z"); // 00:00 AEDT (+11)
    expect(iso(b.weekStart)).toBe("2026-09-27T14:00:00.000Z"); // Mon 28 Sep 00:00 AEST
    expect(iso(b.weekEnd)).toBe("2026-10-04T13:00:00.000Z"); // Mon 5 Oct 00:00 AEDT
    expect((b.dayEnd.getTime() - b.dayStart.getTime()) / 3_600_000).toBe(23);
    expect((b.weekEnd.getTime() - b.weekStart.getTime()) / 3_600_000).toBe(167);
  });

  it("copes with the daylight-saving end (Sunday 5 April 2026): the day is 25 hours", () => {
    const b = periodBounds(new Date("2026-04-05T05:00:00Z"));
    expect((b.dayEnd.getTime() - b.dayStart.getTime()) / 3_600_000).toBe(25);
  });

  it("uses another zone when given one", () => {
    const b = periodBounds(new Date("2026-12-15T09:00:00Z"), "UTC");
    expect(iso(b.dayStart)).toBe("2026-12-15T00:00:00.000Z");
    expect(iso(b.weekStart)).toBe("2026-12-14T00:00:00.000Z");
  });
});
