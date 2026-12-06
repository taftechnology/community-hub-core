import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertSafe,
  assertSafeValue,
  clearKnownValues,
  FilterRefusal,
  refusedKinds,
  setKnownValues,
} from "./filter.js";

const ZONE = "staging.example.invalid";
const ACCOUNT = "111111111111";

beforeEach(() => {
  setKnownValues({ zone: ZONE, accountId: ACCOUNT });
});
afterEach(() => {
  clearKnownValues();
});

describe("output filter refuses each kind", () => {
  const cases: [string, string][] = [
    ["email-code", "code 12345678 sent"],
    ["totp-code", "typed 123456 now"],
    ["backup-code", "use ABCDEFGHJKLM next"],
    ["backup-code", "use ABCD EFGH JKLM next"],
    ["base32-secret", "key JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP here"],
    ["jwt", "token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln here"],
    ["at-sign", "mail someone@example.invalid"],
    ["zone", `host ${ZONE}`],
    ["zone", `host ${ZONE.toUpperCase()}`],
    ["uuid", "id 3f2b1c4e-5a6d-4e7f-8a9b-0c1d2e3f4a5b"],
    ["url", "see https://example.invalid/path"],
    ["account-id", `account ${ACCOUNT}`],
  ];
  it.each(cases)("%s: %s", (kind, text) => {
    expect(refusedKinds(text)).toContain(kind);
    expect(() => assertSafe(text)).toThrow(FilterRefusal);
  });

  it("never puts the refused value in the refusal message", () => {
    try {
      assertSafe("code 12345678 sent");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FilterRefusal);
      expect(String((error as Error).message)).not.toContain("12345678");
    }
  });
});

describe("output filter allows", () => {
  it.each([
    "journey auth-owner passed",
    "failed 2 of 7",
    "durations are 7 digits 1234567 long",
    "account length 12",
    "checks: zone ok, account matches",
    "Organisation",
  ])("%s", (text) => {
    expect(refusedKinds(text)).toEqual([]);
  });

  it("allows a number in a declared duration or count field", () => {
    expect(() => assertSafeValue({ durationMs: 123456, count: 12345678 })).not.toThrow();
  });

  it("refuses a 6-digit run in a string, even in a declared field", () => {
    expect(() => assertSafeValue({ durationMs: "123456" })).toThrow(FilterRefusal);
  });

  it("refuses a 6-digit number in an undeclared field", () => {
    expect(() => assertSafeValue({ value: 123456 })).toThrow(FilterRefusal);
  });

  it("walks nested arrays and objects, and checks keys", () => {
    expect(() => assertSafeValue({ journeys: [{ name: "a", note: "x@y" }] })).toThrow(
      FilterRefusal,
    );
    expect(() => assertSafeValue({ "x@y": 1 })).toThrow(FilterRefusal);
  });
});
