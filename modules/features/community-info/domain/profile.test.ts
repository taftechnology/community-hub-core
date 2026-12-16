import { describe, expect, it } from "vitest";

import { canonicalTimeZone, isValidTimeZone, LIMITS, validateProfile } from "./profile.js";
import type { ProfileInput } from "./profile.js";

function input(over: Partial<ProfileInput> = {}): ProfileInput {
  return {
    siteTitle: "Synthetic Parish",
    siteDescription: null,
    denomination: null,
    missionStatement: null,
    description: null,
    physicalAddress: null,
    mailingAddress: null,
    phone: null,
    emergencyPhone: null,
    fax: null,
    generalEmail: null,
    website: null,
    timeZone: "Australia/Sydney",
    ...over,
  };
}

function errorsOf(over: Partial<ProfileInput>) {
  const result = validateProfile(input(over));
  if (result.ok) {
    throw new Error("expected a refusal");
  }
  return result.errors;
}

describe("validateProfile", () => {
  it("accepts the smallest profile: a Site Title and a zone", () => {
    const result = validateProfile(input());
    expect(result).toEqual({
      ok: true,
      value: {
        siteTitle: "Synthetic Parish",
        siteDescription: null,
        denomination: null,
        missionStatement: null,
        description: null,
        physicalAddress: null,
        mailingAddress: null,
        phone: null,
        emergencyPhone: null,
        fax: null,
        generalEmail: null,
        website: null,
        timeZone: "Australia/Sydney",
      },
    });
  });

  it("trims every text field and turns an empty optional field into null", () => {
    const result = validateProfile(
      input({
        siteTitle: "  Synthetic Parish  ",
        siteDescription: "   ",
        missionStatement: "",
        physicalAddress: "  1 Example St\r\nSampletown  ",
        phone: "  02 9000 0000  ",
      }),
    );
    expect(result.ok && result.value).toMatchObject({
      siteTitle: "Synthetic Parish",
      siteDescription: null,
      missionStatement: null,
      physicalAddress: "1 Example St\nSampletown",
      phone: "02 9000 0000",
    });
  });

  it("requires a Site Title of 1 to 120 characters, counted after trimming", () => {
    expect(errorsOf({ siteTitle: "" }).siteTitle).toBeDefined();
    expect(errorsOf({ siteTitle: "   " }).siteTitle).toBeDefined();
    expect(errorsOf({ siteTitle: "x".repeat(LIMITS.siteTitle + 1) }).siteTitle).toBeDefined();
    expect(validateProfile(input({ siteTitle: "x".repeat(LIMITS.siteTitle) })).ok).toBe(true);
    expect(validateProfile(input({ siteTitle: ` ${"x".repeat(LIMITS.siteTitle)} ` })).ok).toBe(
      true,
    );
    expect(validateProfile(input({ siteTitle: "x" })).ok).toBe(true);
  });

  it.each([
    ["siteDescription", 500],
    ["missionStatement", 1000],
    ["description", 5000],
    ["physicalAddress", 300],
    ["mailingAddress", 300],
  ] as const)("limits %s to %i characters", (field, limit) => {
    expect(validateProfile(input({ [field]: "x".repeat(limit) })).ok).toBe(true);
    expect(errorsOf({ [field]: "x".repeat(limit + 1) })[field]).toBeDefined();
  });

  it("allows line breaks in the long fields and refuses them in a one-line field", () => {
    expect(validateProfile(input({ description: "one\ntwo\r\nthree" })).ok).toBe(true);
    expect(errorsOf({ siteTitle: "one\ntwo" }).siteTitle).toBeDefined();
    expect(errorsOf({ phone: "02\n9000" }).phone).toBeDefined();
    expect(errorsOf({ generalEmail: "a@b.org\nc" }).generalEmail).toBeDefined();
  });

  it("refuses a NUL and other control characters in every text field", () => {
    for (const field of [
      "siteTitle",
      "siteDescription",
      "missionStatement",
      "description",
      "physicalAddress",
      "mailingAddress",
    ] as const) {
      expect(errorsOf({ [field]: "a\u0000b" })[field], field).toBeDefined();
      expect(errorsOf({ [field]: "a\u0007b" })[field], field).toBeDefined();
    }
  });

  it("accepts a phone of digits, spaces and + ( ) - up to 40 characters, in all three fields", () => {
    for (const field of ["phone", "emergencyPhone", "fax"] as const) {
      expect(validateProfile(input({ [field]: "+61 (2) 9000-0000" })).ok, field).toBe(true);
      expect(validateProfile(input({ [field]: "1".repeat(40) })).ok, field).toBe(true);
      expect(errorsOf({ [field]: "1".repeat(41) })[field], field).toBeDefined();
      expect(errorsOf({ [field]: "0400 abc 000" })[field], field).toBeDefined();
      expect(errorsOf({ [field]: "02.9000.0000" })[field], field).toBeDefined();
    }
  });

  it("checks the email's shape and length", () => {
    expect(validateProfile(input({ generalEmail: "office@example.org" })).ok).toBe(true);
    for (const bad of ["office", "office@", "@example.org", "a b@example.org", "a@b"]) {
      expect(errorsOf({ generalEmail: bad }).generalEmail, bad).toBeDefined();
    }
    const long = `${"a".repeat(250)}@e.org`;
    expect(errorsOf({ generalEmail: long }).generalEmail).toBeDefined();
  });

  it("accepts an http or https website and refuses every other scheme or shape", () => {
    for (const good of ["http://example.org", "https://example.org/path?x=1"]) {
      expect(validateProfile(input({ website: good })).ok, good).toBe(true);
    }
    for (const bad of [
      "ftp://example.org",
      "javascript:alert(1)",
      "example.org",
      "https://",
      "https:// example.org",
      "//example.org",
    ]) {
      expect(errorsOf({ website: bad }).website, bad).toBeDefined();
    }
    expect(errorsOf({ website: `https://example.org/${"x".repeat(300)}` }).website).toBeDefined();
  });

  it("accepts Laravel's nine denominations and none, and refuses any other", () => {
    for (const value of [
      "Catholic",
      "Protestant",
      "Orthodox",
      "Baptist",
      "Methodist",
      "Lutheran",
      "Presbyterian",
      "Episcopal",
      "Other",
    ]) {
      expect(validateProfile(input({ denomination: value })).ok, value).toBe(true);
    }
    expect(validateProfile(input({ denomination: "" })).ok).toBe(true);
    expect(errorsOf({ denomination: "catholic" }).denomination).toBeDefined();
    expect(errorsOf({ denomination: "Pastafarian" }).denomination).toBeDefined();
  });

  it("requires a time zone the runtime knows, and stores its canonical name", () => {
    expect(errorsOf({ timeZone: "" }).timeZone).toBeDefined();
    expect(errorsOf({ timeZone: "Mars/Olympus" }).timeZone).toBeDefined();
    expect(errorsOf({ timeZone: "x".repeat(65) }).timeZone).toBeDefined();
    const result = validateProfile(input({ timeZone: "australia/perth" }));
    expect(result.ok && result.value.timeZone).toBe("Australia/Perth");
    expect(isValidTimeZone("Australia/Adelaide")).toBe(true);
    expect(isValidTimeZone(42)).toBe(false);
    expect(canonicalTimeZone("australia/sydney")).toBe("Australia/Sydney");
  });

  it("collects every invalid field in one answer", () => {
    const errors = errorsOf({
      siteTitle: "",
      phone: "abc",
      generalEmail: "nope",
      website: "ftp://x",
      timeZone: "Nowhere",
      denomination: "Other-ish",
    });
    expect(Object.keys(errors).sort()).toEqual([
      "denomination",
      "generalEmail",
      "phone",
      "siteTitle",
      "timeZone",
      "website",
    ]);
  });

  it("never puts a submitted value in a message", () => {
    const secret = "SENTINEL-VALUE-123";
    const errors = errorsOf({
      siteTitle: secret.repeat(20),
      phone: secret,
      generalEmail: secret,
      website: secret,
      timeZone: secret,
      denomination: secret,
      siteDescription: secret.repeat(100),
    });
    expect(JSON.stringify(errors)).not.toContain("SENTINEL");
  });
});
