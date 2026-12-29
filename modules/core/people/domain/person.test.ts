import { describe, expect, it } from "vitest";

import { PeopleError } from "./error.js";
import {
  ageOn,
  birthdayMd,
  isMinor,
  normaliseAddress,
  normaliseEmail,
  normaliseGender,
  normaliseName,
  normalisePhone,
  normaliseTag,
  PERSON_GENDERS,
  PERSON_SOURCES,
  resolveAge,
} from "./person.js";

const SYDNEY_ELEVENTH = new Date("2026-10-11T00:00:00+11:00");

function throwsCode(fn: () => void, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PeopleError);
    expect(error).toBeInstanceOf(Error);
    expect((error as PeopleError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

describe("person domain", () => {
  it("computes a minor from the Sydney civil date", () => {
    expect(isMinor("2008-10-12", SYDNEY_ELEVENTH)).toBe(true);
    expect(isMinor("2008-10-11", SYDNEY_ELEVENTH)).toBe(false);
    expect(isMinor(null, SYDNEY_ELEVENTH)).toBe(true);
    expect(isMinor("2008-02-29", new Date("2026-02-28T12:00:00+11:00"))).toBe(true);
    expect(isMinor("2008-02-29", new Date("2026-03-01T12:00:00+11:00"))).toBe(false);
    expect(birthdayMd("2008-10-11")).toBe(1011);
    expect(birthdayMd(null)).toBeNull();
  });

  it("keeps a missing date of birth as a minor unless the caller declares an adult", () => {
    expect(resolveAge("2008-10-11", false, SYDNEY_ELEVENTH)).toEqual({
      isMinor: false,
      ageBasis: "date_of_birth",
    });
    expect(resolveAge("2008-10-11", true, SYDNEY_ELEVENTH)).toEqual({
      isMinor: false,
      ageBasis: "date_of_birth",
    });
    expect(resolveAge("2008-10-12", false, SYDNEY_ELEVENTH)).toEqual({
      isMinor: true,
      ageBasis: "date_of_birth",
    });
    throwsCode(() => resolveAge("2008-10-12", true, SYDNEY_ELEVENTH), "invalid_declaration");
    expect(resolveAge(null, true, SYDNEY_ELEVENTH)).toEqual({
      isMinor: false,
      ageBasis: "declared_adult",
    });
    expect(resolveAge(null, false, SYDNEY_ELEVENTH)).toEqual({
      isMinor: true,
      ageBasis: "unknown",
    });
  });

  it("treats only the boolean true as a declaration of adulthood", () => {
    const unknown = { isMinor: true, ageBasis: "unknown" };
    expect(resolveAge(null, "false" as never, SYDNEY_ELEVENTH)).toEqual(unknown);
    expect(resolveAge(null, 1 as never, SYDNEY_ELEVENTH)).toEqual(unknown);
    expect(resolveAge(null, "true" as never, SYDNEY_ELEVENTH)).toEqual(unknown);
  });

  it("rejects a date that is not a real past calendar day", () => {
    throwsCode(() => isMinor("2026-02-31", SYDNEY_ELEVENTH), "invalid_date");
    throwsCode(() => isMinor("11/10/2008", SYDNEY_ELEVENTH), "invalid_date");
    throwsCode(() => isMinor("2026-10-12", SYDNEY_ELEVENTH), "invalid_date");
  });

  it("normalises an email the way identity does", () => {
    expect(normaliseEmail("Ada@Example.com")).toBe("ada@example.com");
    expect(normaliseEmail("ada@example.com")).toBe("ada@example.com");
    for (const value of [
      "",
      "ada",
      "a da@example.com",
      "ada@@example.com",
      "ada@example",
      "ada@-example.com",
      "ada@exam\nple.com",
    ]) {
      throwsCode(() => normaliseEmail(value), "invalid_email");
    }
  });

  it("normalises a phone to digits", () => {
    expect(normalisePhone("+61 412 345 678")).toBe("61412345678");
    throwsCode(() => normalisePhone("12"), "invalid_phone");
  });

  it("trims a name and rejects a control character or 81 characters", () => {
    expect(normaliseName(" Ada ")).toBe("Ada");
    throwsCode(() => normaliseName("Ada\n"), "invalid_name");
    throwsCode(() => normaliseName("a".repeat(81)), "invalid_name");
  });

  it("stores a tag in lowercase", () => {
    expect(normaliseTag("Choir")).toBe("choir");
    throwsCode(() => normaliseTag("A_b"), "invalid_tag");
  });

  it("PERSON_SOURCES lists the thirteen keys in order", () => {
    expect(PERSON_SOURCES).toEqual([
      "manual",
      "family_records",
      "website",
      "form",
      "donation",
      "event_rsvp",
      "event_booking",
      "volunteer_application",
      "mobile_app",
      "mobile_app_family",
      "newsletter",
      "membership",
      "shop",
      "auto",
    ]);
  });

  it("ageOn: counts completed years on the Sydney civil date", () => {
    expect(ageOn(null, SYDNEY_ELEVENTH)).toBeNull();

    // Sydney/UTC boundary:
    // 2026-10-10T23:30:00Z is 2026-10-11T10:30:00+11:00 in Australia/Sydney.
    const boundaryInstant = new Date("2026-10-10T23:30:00Z");
    // In Sydney it is 2026-10-11. Born 2000-10-11 -> completed 26 years.
    expect(ageOn("2000-10-11", boundaryInstant)).toBe(26);
    // Born 2000-10-12 -> in Sydney it is not yet Oct 12 -> completed 25 years.
    expect(ageOn("2000-10-12", boundaryInstant)).toBe(25);

    // Leap year handling
    expect(ageOn("2008-02-29", new Date("2026-02-28T12:00:00+11:00"))).toBe(17);
    expect(ageOn("2008-02-29", new Date("2026-03-01T12:00:00+11:00"))).toBe(18);

    // Future date rejects with invalid_date
    throwsCode(() => ageOn("2026-10-12", SYDNEY_ELEVENTH), "invalid_date");
    throwsCode(() => ageOn("2026-02-31", SYDNEY_ELEVENTH), "invalid_date");
  });

  it("normaliseGender accepts male, female, other and rejects everything else", () => {
    expect(PERSON_GENDERS).toEqual(["male", "female", "other"]);
    expect(normaliseGender("male")).toBe("male");
    expect(normaliseGender("female")).toBe("female");
    expect(normaliseGender("other")).toBe("other");

    for (const bad of ["", "Male", "FEMALE", "nonbinary", " male ", "unknown"]) {
      throwsCode(() => normaliseGender(bad), "invalid_input");
    }
    throwsCode(() => normaliseGender(null as never), "invalid_input");
  });

  it("normaliseAddress trims, keeps line breaks, maps empty to null, and caps at 500 characters", () => {
    expect(normaliseAddress("")).toBeNull();
    expect(normaliseAddress("   \n\t\r\n  ")).toBeNull();
    expect(normaliseAddress("  42 Wattle St\nUnit 3\r\nSydney NSW 2000  ")).toBe(
      "42 Wattle St\nUnit 3\r\nSydney NSW 2000",
    );
    expect(normaliseAddress(`  ${"a".repeat(500)}  `)).toBe("a".repeat(500));

    throwsCode(() => normaliseAddress("a".repeat(501)), "invalid_input");
    throwsCode(() => normaliseAddress(`${"a".repeat(499)}\nbb`), "invalid_input");
    throwsCode(() => normaliseAddress("123\x00Main St"), "invalid_input");
    throwsCode(() => normaliseAddress(123 as never), "invalid_input");
  });
});

describe("person domain: year of birth", () => {
  it("knows the Sydney calendar year and tells a bad date from a future one", async () => {
    const { civilAgeOn, sydneyYear } = await import("./person.js");
    expect(sydneyYear(new Date("2026-12-31T20:00:00Z"))).toBe(2027);
    expect(sydneyYear(new Date("2026-12-31T12:00:00Z"))).toBe(2026);
    expect(civilAgeOn("2008-10-11", SYDNEY_ELEVENTH)).toEqual({ kind: "age", years: 18 });
    expect(civilAgeOn("2026-10-12", SYDNEY_ELEVENTH)).toEqual({ kind: "future" });
    expect(civilAgeOn("2026-13-01", SYDNEY_ELEVENTH)).toEqual({ kind: "invalid" });
  });
});
