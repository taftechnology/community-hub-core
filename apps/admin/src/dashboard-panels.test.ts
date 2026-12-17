import { describe, expect, it } from "vitest";

import { ageLabel } from "./dashboard-panels";
import { formatNoticeInstant } from "./notices-api";

// The clock is always passed in: these tests never read the real one.
const NOW = new Date("2026-12-17T03:00:00.000Z");
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function ago(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

describe("ageLabel", () => {
  it.each([
    ["an instant in the future", -HOUR, "Just now"],
    ["the same instant", 0, "Just now"],
    ["59 seconds", 59 * SECOND, "Just now"],
    ["60 seconds", 60 * SECOND, "1 minute ago"],
    ["2 minutes", 2 * MINUTE, "2 minutes ago"],
    ["59 minutes", 59 * MINUTE, "59 minutes ago"],
    ["60 minutes", 60 * MINUTE, "1 hour ago"],
    ["2 hours", 2 * HOUR, "2 hours ago"],
    ["23 hours", 23 * HOUR, "23 hours ago"],
    ["24 hours", 24 * HOUR, "1 day ago"],
    ["2 days", 2 * DAY, "2 days ago"],
    ["6 days", 6 * DAY, "6 days ago"],
  ])("%s reads %s", (_name, elapsed, words) => {
    expect(ageLabel(ago(elapsed), NOW)).toBe(words);
  });

  it("from 7 days the instant reads as a date, as the notice screens show it", () => {
    const iso = ago(7 * DAY);
    expect(ageLabel(iso, NOW)).toBe(formatNoticeInstant(iso));
    expect(ageLabel(iso, NOW)).not.toMatch(/ago/);
  });

  it("does not crash on a date string that is not a date", () => {
    expect(() => ageLabel("not a date", NOW)).not.toThrow();
    expect(typeof ageLabel("not a date", NOW)).toBe("string");
  });
});
