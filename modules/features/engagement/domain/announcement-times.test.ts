import { describe, expect, it } from "vitest";

import { eventOver, instantInZone, noticeLiveAt, usableZone } from "./announcement-times.js";

describe("8:00 am in the community's zone", () => {
  // Sydney moves its clocks forward on 4 October 2026 and back on 5 April 2026.
  it.each([
    ["2026-10-03", "2026-10-02T22:00:00.000Z"],
    ["2026-10-04", "2026-10-03T21:00:00.000Z"],
    ["2026-04-04", "2026-04-03T21:00:00.000Z"],
    ["2026-04-05", "2026-04-04T22:00:00.000Z"],
  ])("Sydney on %s", (date, instant) => {
    expect(noticeLiveAt(date, "Australia/Sydney").toISOString()).toBe(instant);
  });

  it("follows the zone", () => {
    expect(noticeLiveAt("2026-12-24", "Australia/Perth").toISOString()).toBe(
      "2026-12-24T00:00:00.000Z",
    );
    expect(instantInZone("2026-12-24", "08:00", "America/New_York").toISOString()).toBe(
      "2026-12-24T13:00:00.000Z",
    );
  });

  it("falls back to Sydney without a usable zone", () => {
    expect(usableZone(null)).toBe("Australia/Sydney");
    expect(usableZone("Nowhere/Else")).toBe("Australia/Sydney");
    expect(usableZone("Australia/Perth")).toBe("Australia/Perth");
  });
});

describe("an event is over", () => {
  // 10:00 on 10 June 2026 in Sydney.
  const now = new Date("2026-06-10T00:00:00.000Z");
  const over = (startDate: string | null, endDate: string | null, endTime: string | null) =>
    eventOver({ startDate, endDate, endTime }, now, "Australia/Sydney");

  it("by its end date and time, in the zone", () => {
    expect(over("2026-06-09", "2026-06-09", "23:00")).toBe(true);
    expect(over("2026-06-10", "2026-06-10", "09:59")).toBe(true);
    expect(over("2026-06-10", "2026-06-10", "10:00")).toBe(true);
    expect(over("2026-06-10", "2026-06-10", "10:01")).toBe(false);
    expect(over("2026-06-09", "2026-06-11", "09:00")).toBe(false);
    expect(
      eventOver(
        { startDate: "2026-06-10", endDate: "2026-06-10", endTime: "09:00" },
        now,
        "Australia/Perth",
      ),
    ).toBe(false);
  });

  it("with no end time or no end", () => {
    expect(over("2026-06-10", "2026-06-10", null)).toBe(false);
    expect(over("2026-06-09", "2026-06-09", null)).toBe(true);
    expect(over("2026-06-09", null, null)).toBe(true);
    expect(over("2026-06-10", null, "09:00")).toBe(true);
    expect(over(null, null, null)).toBe(false);
  });
});
