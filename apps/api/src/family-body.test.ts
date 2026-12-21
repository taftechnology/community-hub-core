import { describe, expect, it } from "vitest";

import { displayName, fieldErrorFor, initialsOf, parseFamilyAddBody } from "./family-body.js";
import { splitAtLastSpace } from "./member-routes.js";

const NOW = new Date("2026-12-21T01:00:00Z");
const parse = (body: unknown) => parseFamilyAddBody(body, NOW, splitAtLastSpace);

describe("parseFamilyAddBody", () => {
  it("splits name at the last space, with a dash for one word, unless both parts are sent", () => {
    expect(parse({ name: "Anna van der Berg", relationship: "Spouse" })).toMatchObject({
      ok: true,
      value: { givenName: "Anna van der", familyName: "Berg", namesFromParts: false },
    });
    expect(parse({ name: "Cher", relationship: "Spouse" })).toMatchObject({
      ok: true,
      value: { givenName: "Cher", familyName: "-" },
    });
    expect(
      parse({ name: "X Y", first_name: "Anna Maria", last_name: "Berg", relationship: "Spouse" }),
    ).toMatchObject({
      ok: true,
      value: { givenName: "Anna Maria", familyName: "Berg", namesFromParts: true },
    });
    expect(parse({ name: "X Y", first_name: "Anna", relationship: "Spouse" })).toMatchObject({
      ok: true,
      value: { givenName: "X", familyName: "Y", namesFromParts: false },
    });
  });

  it("treats an empty string as missing, and reads is_child and the year in Laravel's forms", () => {
    expect(
      parse({
        name: "A B",
        relationship: "Spouse",
        dob: "",
        email: " ",
        is_child: "",
        birth_year: "",
      }),
    ).toMatchObject({
      ok: true,
      value: { dateOfBirth: null, email: null, isChild: undefined, birthYear: null },
    });
    for (const [sent, want] of [
      [true, true],
      [1, true],
      ["1", true],
      [false, false],
      [0, false],
      ["0", false],
    ] as const) {
      expect(parse({ name: "A B", relationship: "Spouse", is_child: sent })).toMatchObject({
        ok: true,
        value: { isChild: want },
      });
    }
    expect(parse({ name: "A B", relationship: "Son", birth_year: "2015" })).toMatchObject({
      ok: true,
      value: { birthYear: 2015 },
    });
    for (const bad of ["true", "yes", 2, []]) {
      expect(parse({ name: "A B", relationship: "Spouse", is_child: bad })).toMatchObject({
        ok: false,
      });
    }
  });

  it("never looks at a child's email, phone or address", () => {
    const parsed = parse({
      name: "A B",
      relationship: "Son",
      birth_year: 2020,
      email: 7,
      phone: {},
      address: [],
    });
    expect(parsed).toMatchObject({ ok: true, value: { email: null, phone: null, address: null } });
    expect(parse({ name: "A B", relationship: "Spouse", email: 7 })).toMatchObject({ ok: false });
  });

  it("lowercases a gender and refuses an unknown one without repeating it", () => {
    expect(parse({ name: "A B", relationship: "Spouse", gender: "FEMALE" })).toMatchObject({
      ok: true,
      value: { gender: "female" },
    });
    const bad = parse({ name: "A B", relationship: "Spouse", gender: "Canary" });
    expect(JSON.stringify(bad)).not.toContain("Canary");
  });
});

describe("fieldErrorFor and initialsOf", () => {
  it("maps a people code to its field, and an unknown code to nothing", () => {
    expect(fieldErrorFor("year_needed", false)).toEqual({
      birth_year: ["Enter the year of birth for anyone under 18."],
    });
    expect(fieldErrorFor("invalid_name", true)).toHaveProperty("first_name");
    expect(fieldErrorFor("version_conflict", false)).toBeNull();
  });

  it("takes the first letters, and no letter for the dash of a one-word name", () => {
    expect(initialsOf("anna", "berg")).toBe("AB");
    expect(initialsOf("Cher", "-")).toBe("C");
  });

  it("takes the first letter of every word of the whole name, as Laravel does", () => {
    expect(initialsOf("Mary Ann", "Smith")).toBe("MAS");
    expect(initialsOf("anna", "van der Berg")).toBe("AVDB");
    expect(initialsOf("  ", "-")).toBe("");
  });

  it("shows no dash for a one-word name", () => {
    expect(displayName("Cher", "-")).toBe("Cher");
    expect(displayName("Anna", "Berg")).toBe("Anna Berg");
  });
});
