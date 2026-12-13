// A zone that is not Sydney, set before any date is built, so a module that fell back to the
// browser's own zone would print the wrong day here.
process.env.TZ = "America/New_York";

import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, formatDateTimeSeconds } from "./dates.js";

const MORNING = "2026-12-13T00:41:01Z";
const NEAR_MIDNIGHT = "2026-12-13T14:30:00Z";

describe("ops dates", () => {
  it("runs under a zone that is not Sydney", () => {
    expect(new Date(MORNING).getDate()).toBe(12);
  });

  it("prints the date, the date and time, and the time with seconds in Sydney", () => {
    expect(formatDate(MORNING)).toBe("13 Dec 2026");
    expect(formatDateTime(MORNING)).toBe("13 Dec 2026, 11:41 am");
    expect(formatDateTimeSeconds(MORNING)).toBe("13 Dec 2026, 11:41:01 am");
  });

  it("shows the Sydney day when UTC is still the day before", () => {
    expect(formatDate(NEAR_MIDNIGHT)).toBe("14 Dec 2026");
    expect(formatDateTime(NEAR_MIDNIGHT)).toBe("14 Dec 2026, 1:30 am");
  });

  it("uses only plain spaces", () => {
    for (const text of [
      formatDateTime("2026-12-13T03:05:00Z"),
      formatDateTimeSeconds("2026-12-13T03:05:09Z"),
    ]) {
      expect(text).toMatch(/ pm$/);
      expect(text).not.toMatch(/[^\S ]/);
    }
  });

  it("gives the fallback for an unreadable value, nothing by default", () => {
    expect(formatDate("nope")).toBe("");
    expect(formatDateTime("nope")).toBe("");
    expect(formatDateTimeSeconds("nope")).toBe("");
    expect(formatDate("nope", "nope")).toBe("nope");
    expect(formatDateTime("nope", "nope")).toBe("nope");
    expect(formatDateTimeSeconds("nope", "nope")).toBe("nope");
  });
});
