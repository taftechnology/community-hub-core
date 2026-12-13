// A zone that is not Sydney, set before any date is built, so a module that fell back to the
// browser's own zone would print the wrong day here.
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = "America/New_York";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Dates = typeof import("./dates.js");
let dates: Dates;

const RealDateTimeFormat = Intl.DateTimeFormat;

beforeAll(async () => {
  // A browser whose own language is not Australian English: a formatter built with no locale gets
  // en-US. dates.ts is loaded after this, so one that dropped "en-AU" would print "Dec 13, 2026".
  Intl.DateTimeFormat = function (
    locale?: string | string[],
    options?: Intl.DateTimeFormatOptions,
  ) {
    return new RealDateTimeFormat(locale ?? "en-US", options);
  } as unknown as typeof Intl.DateTimeFormat;
  dates = await import("./dates.js");
});

afterAll(() => {
  Intl.DateTimeFormat = RealDateTimeFormat;
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

const formatDate = (iso: string, fallback?: string) => dates.formatDate(iso, fallback);
const formatDateTime = (iso: string, fallback?: string) => dates.formatDateTime(iso, fallback);
const formatDateTimeSeconds = (iso: string, fallback?: string) =>
  dates.formatDateTimeSeconds(iso, fallback);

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

  it("turns a narrow no-break space and a no-break space into a plain space", () => {
    expect(dates.plain("11:41\u202Fam")).toBe("11:41 am");
    expect(dates.plain("13\u00A0Dec")).toBe("13 Dec");
    expect(dates.plain("a b")).toBe("a b");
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
