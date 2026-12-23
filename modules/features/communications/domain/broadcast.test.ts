import { describe, expect, it } from "vitest";

import { parseBody, parseSchedule, parseSubject } from "./broadcast.js";
import { BroadcastsError } from "./error.js";

const NOW = new Date("2031-03-04T05:06:07.000Z");
const MINUTE = 60_000;
const refused = expect.objectContaining({ code: "invalid_input" });

describe("the subject", () => {
  it("is trimmed and 1 to 150 characters", () => {
    expect(parseSubject("  Mass times  ")).toBe("Mass times");
    expect(parseSubject("🙂".repeat(150))).toHaveLength(300);
    for (const value of ["", "   ", "a".repeat(151), 7, null]) {
      expect(() => parseSubject(value)).toThrow(BroadcastsError);
    }
  });

  it("is one line", () => {
    for (const value of ["a\nb", "a\r\nBcc: x", "a\u2028b", "a\u0000b"]) {
      expect(() => parseSubject(value)).toThrow(refused);
    }
  });
});

describe("the message", () => {
  it("is trimmed, 1 to 10,000 characters, and keeps its line feeds", () => {
    expect(parseBody(" one\r\ntwo ")).toBe("one\ntwo");
    expect(parseBody("a".repeat(10_000))).toHaveLength(10_000);
    for (const value of ["", " \n ", "a".repeat(10_001), "a\u0000b", undefined]) {
      expect(() => parseBody(value)).toThrow(refused);
    }
  });
});

describe("a tab", () => {
  it("becomes one space in the subject and the message", () => {
    expect(parseSubject("Mass\ttimes")).toBe("Mass times");
    expect(parseBody("one\t\ttwo\r\n\tthree")).toBe("one  two\n three");
    expect(() => parseSubject("\t")).toThrow(refused);
  });
});

describe("the schedule", () => {
  const at = (ms: number) => new Date(NOW.getTime() + ms);

  it("is now when there is no time", () => {
    expect(parseSchedule(null, NOW)).toEqual(NOW);
  });

  it("is at least 5 minutes and at most 1 year ahead", () => {
    const year = new Date("2032-03-04T05:06:07.000Z");
    expect(parseSchedule(at(5 * MINUTE), NOW)).toEqual(at(5 * MINUTE));
    expect(parseSchedule(year, NOW)).toEqual(year);
    for (const value of [
      at(5 * MINUTE - 1),
      NOW,
      at(-MINUTE),
      new Date(year.getTime() + 1),
      new Date("nonsense"),
      "2031-04-01T00:00:00.000Z",
      undefined,
    ]) {
      expect(() => parseSchedule(value, NOW)).toThrow(refused);
    }
  });
});
