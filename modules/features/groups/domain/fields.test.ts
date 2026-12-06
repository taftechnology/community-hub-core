import { describe, expect, it } from "vitest";

import { GroupsError } from "./error.js";
import {
  checkMeetingPair,
  GROUP_COLOURS,
  parseCategory,
  parseColour,
  parseLocation,
  parseMeetingDay,
  parseMeetingTime,
} from "./fields.js";

function code(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof GroupsError ? error.code : "other";
  }
  return undefined;
}

describe("group category", () => {
  it("is trimmed and holds 1 to 60 characters", () => {
    expect(parseCategory("  Youth  ")).toBe("Youth");
    expect(parseCategory("x".repeat(60))).toBe("x".repeat(60));
    expect(code(() => parseCategory("x".repeat(61)))).toBe("invalid_input");
    expect(code(() => parseCategory("   "))).toBe("invalid_input");
    expect(code(() => parseCategory(""))).toBe("invalid_input");
  });

  it("is cleared by null and refuses a non-string", () => {
    expect(parseCategory(null)).toBeNull();
    expect(code(() => parseCategory(5))).toBe("invalid_input");
    expect(code(() => parseCategory(undefined))).toBe("invalid_input");
  });

  it("counts the length after trimming, not before", () => {
    expect(parseCategory(` ${"x".repeat(60)} `)).toBe("x".repeat(60));
  });
});

describe("group colour", () => {
  it("accepts the ten tone keys and nothing else", () => {
    expect(GROUP_COLOURS).toEqual([
      "blue",
      "green",
      "orange",
      "violet",
      "pink",
      "fuchsia",
      "teal",
      "amber",
      "rose",
      "cyan",
    ]);
    for (const colour of GROUP_COLOURS) {
      expect(parseColour(colour)).toBe(colour);
    }
    expect(code(() => parseColour("red"))).toBe("invalid_input");
    expect(code(() => parseColour("#ff0000"))).toBe("invalid_input");
    expect(code(() => parseColour("Blue"))).toBe("invalid_input");
    expect(code(() => parseColour(null))).toBe("invalid_input");
  });
});

describe("group location", () => {
  it("is trimmed and holds 1 to 200 characters", () => {
    expect(parseLocation("  Parish hall ")).toBe("Parish hall");
    expect(parseLocation("x".repeat(200))).toBe("x".repeat(200));
    expect(code(() => parseLocation("x".repeat(201)))).toBe("invalid_input");
    expect(code(() => parseLocation("  "))).toBe("invalid_input");
    expect(parseLocation(null)).toBeNull();
    expect(code(() => parseLocation(12))).toBe("invalid_input");
  });
});

describe("group meeting day and time", () => {
  it("takes an ISO day from 1 to 7", () => {
    for (const day of [1, 2, 3, 4, 5, 6, 7]) {
      expect(parseMeetingDay(day)).toBe(day);
    }
    expect(parseMeetingDay(null)).toBeNull();
    for (const bad of [0, 8, -1, 1.5, "3", Number.NaN]) {
      expect(code(() => parseMeetingDay(bad))).toBe("invalid_input");
    }
  });

  it("takes 24-hour HH:MM only", () => {
    expect(parseMeetingTime("00:00")).toBe("00:00");
    expect(parseMeetingTime("09:30")).toBe("09:30");
    expect(parseMeetingTime("23:59")).toBe("23:59");
    expect(parseMeetingTime(null)).toBeNull();
    for (const bad of ["24:00", "9:30", "09:60", "09:30:00", "0930", "09.30", "", " 09:30", 930]) {
      expect(code(() => parseMeetingTime(bad))).toBe("invalid_input");
    }
  });

  it("allows a time only with a day", () => {
    expect(() => checkMeetingPair(3, "09:30")).not.toThrow();
    expect(() => checkMeetingPair(3, null)).not.toThrow();
    expect(() => checkMeetingPair(null, null)).not.toThrow();
    expect(code(() => checkMeetingPair(null, "09:30"))).toBe("invalid_input");
  });
});
