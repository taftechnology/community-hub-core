import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { formatSetupCode, generateSetupCode, normaliseSetupCode } from "./setup-code.js";

vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return { ...original, randomBytes: vi.fn(original.randomBytes) };
});

describe("setup codes", () => {
  it("generateSetupCode gives 16 characters of RFC 4648 base32", () => {
    const first = generateSetupCode();
    const second = generateSetupCode();

    expect(first).toMatch(/^[A-Z2-7]{16}$/);
    expect(second).toMatch(/^[A-Z2-7]{16}$/);
    expect(second).not.toBe(first);
  });

  it("pin 64: each code takes 16 bytes from randomBytes, and 1000 codes are distinct", () => {
    const spy = vi.mocked(randomBytes);
    spy.mockClear();

    const codes = new Set<string>();
    for (let i = 0; i < 1000; i += 1) {
      codes.add(generateSetupCode());
    }

    expect(spy).toHaveBeenCalledTimes(1000);
    for (const call of spy.mock.calls) {
      expect(call).toEqual([16]);
    }
    expect(codes.size).toBe(1000);
  });

  it("pin 1: a 15- and a 17-character code are null", () => {
    expect(normaliseSetupCode("A".repeat(15))).toBeNull();
    expect(normaliseSetupCode("A".repeat(17))).toBeNull();
    expect(normaliseSetupCode(["ABCD", "EFGH", "IJKL", "MNO"].join("-"))).toBeNull();
    expect(normaliseSetupCode(["ABCD", "EFGH", "IJKL", "MNOP", "Q"].join("-"))).toBeNull();
    expect(normaliseSetupCode("A".repeat(16))).toBe("A".repeat(16));
  });

  it("normaliseSetupCode strips spaces and hyphens, upper-cases, and refuses non-base32 characters", () => {
    const expectedUpper = ["ABCD", "EFGH", "IJKL", "MNOP"].join("");
    expect(normaliseSetupCode(["abcd", "efgh", "ijkl", "mnop"].join(" "))).toBe(expectedUpper);
    expect(normaliseSetupCode(["abcd", "efgh", "ijkl", "mnop"].join("-"))).toBe(expectedUpper);
    expect(normaliseSetupCode(` ${["2345", "67ab", "cdef", "ghij"].join("-")} `)).toBe(
      ["2345", "67AB", "CDEF", "GHIJ"].join(""),
    );

    const generated = generateSetupCode();
    expect(normaliseSetupCode(formatSetupCode(generated).toLowerCase())).toBe(generated);

    expect(normaliseSetupCode("")).toBeNull();
    expect(normaliseSetupCode("   --  ")).toBeNull();
    expect(normaliseSetupCode(`0${"A".repeat(15)}`)).toBeNull();
    expect(normaliseSetupCode(`1${"A".repeat(15)}`)).toBeNull();
    expect(normaliseSetupCode(`8${"A".repeat(15)}`)).toBeNull();
    expect(normaliseSetupCode(`9${"A".repeat(15)}`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(15)}=`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(15)}_`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(15)}+`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(15)}/`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(15)}!`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(8)}\t${"A".repeat(8)}`)).toBeNull();
    expect(normaliseSetupCode(`${"A".repeat(8)}\n${"A".repeat(8)}`)).toBeNull();
    expect(normaliseSetupCode(`\u00a0${"A".repeat(16)}`)).toBeNull();
    expect(normaliseSetupCode(`ß${"A".repeat(14)}`)).toBeNull();
    expect(normaliseSetupCode(`ı${"A".repeat(15)}`)).toBeNull();
    expect(normaliseSetupCode(`ſ${"A".repeat(15)}`)).toBeNull();
    expect(normaliseSetupCode(`ﬁ${"A".repeat(14)}`)).toBeNull();
  });

  it("formatSetupCode gives four groups of four joined by hyphens", () => {
    const raw = ["abcd", "efgh", "ijkl", "mnop"].join("");
    expect(formatSetupCode(raw)).toBe(["ABCD", "EFGH", "IJKL", "MNOP"].join("-"));
    expect(formatSetupCode(["2345", "67ab", "cdef", "ghij"].join(" "))).toBe(
      ["2345", "67AB", "CDEF", "GHIJ"].join("-"),
    );

    for (let i = 0; i < 5; i += 1) {
      const code = generateSetupCode();
      const formatted = formatSetupCode(code);
      expect(formatted).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      expect(normaliseSetupCode(formatted)).toBe(code);
    }
  });
});
