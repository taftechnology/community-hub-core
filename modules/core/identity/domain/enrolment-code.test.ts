import { describe, expect, it } from "vitest";

import { newEnrolmentCode, normaliseEnrolmentCode } from "./enrolment-code.js";

describe("normaliseEnrolmentCode", () => {
  it("refuses codes under 26 characters and accepts 26 characters", () => {
    expect(normaliseEnrolmentCode("A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(26))).toBe("A".repeat(26));
  });

  it("refuses digits 0, 1, 8, 9 and underscore", () => {
    expect(normaliseEnrolmentCode("0" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("1" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("8" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("9" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("_" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(25) + "_")).toBeNull();
  });

  it("refuses padding: = at start, = at end, and a 26-character code containing one =", () => {
    expect(normaliseEnrolmentCode("=" + "A".repeat(26))).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(26) + "=")).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(25) + "=")).toBeNull();
    expect(normaliseEnrolmentCode("=" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(12) + "=" + "A".repeat(13))).toBeNull();
    expect(normaliseEnrolmentCode("abcd" + "A".repeat(22) + "=")).toBeNull();
  });

  it("refuses non-ASCII characters that upper-case to ASCII base32", () => {
    expect(normaliseEnrolmentCode("ß" + "A".repeat(24))).toBeNull();
    expect(normaliseEnrolmentCode("ı" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("ſ" + "A".repeat(25))).toBeNull();
    expect(normaliseEnrolmentCode("ﬁ" + "A".repeat(24))).toBeNull();
  });

  it("refuses non-space whitespace like NBSP and tab", () => {
    expect(normaliseEnrolmentCode("\u00a0" + "A".repeat(26))).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(13) + "\t" + "A".repeat(13))).toBeNull();
  });

  it("normalises lower case, spaces and hyphens", () => {
    expect(normaliseEnrolmentCode("abcd efgh-ijkl mnop qrst uvwx yz")).toBe(
      "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    );
    expect(normaliseEnrolmentCode("2345-67ab-cdef-ghij-klmn-opqr-stuv")).toBe(
      "234567ABCDEFGHIJKLMNOPQRSTUV",
    );
  });

  it("refuses codes above 128 characters", () => {
    expect(normaliseEnrolmentCode("A".repeat(128))).toBe("A".repeat(128));
    expect(normaliseEnrolmentCode("A".repeat(129))).toBeNull();
    expect(normaliseEnrolmentCode("A".repeat(150))).toBeNull();
  });

  it("refuses empty or whitespace-only input", () => {
    expect(normaliseEnrolmentCode("")).toBeNull();
    expect(normaliseEnrolmentCode("   --  ")).toBeNull();
  });
});

describe("newEnrolmentCode", () => {
  it("encodes the 20 filler bytes as 32 Base32 characters that normaliseEnrolmentCode accepts", () => {
    const zeros = newEnrolmentCode((bytes) => bytes.fill(0));
    expect(zeros).toBe("A".repeat(32));
    const ones = newEnrolmentCode((bytes) => bytes.fill(0xff));
    expect(ones).toBe("7".repeat(32));
    const ramp = newEnrolmentCode((bytes) => {
      bytes.set(new TextEncoder().encode("foobarfoobarfoobarfo"));
    });
    expect(ramp).toBe("MZXW6YTBOJTG633CMFZGM33PMJQXEZTP");
    for (const code of [zeros, ones, ramp]) {
      expect(normaliseEnrolmentCode(code)).toBe(code);
    }
  });
});
