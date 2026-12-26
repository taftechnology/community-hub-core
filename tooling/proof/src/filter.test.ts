import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { minorBirthDate, minorNames } from "../journeys/lib/synthetic.js";
import { fakeContext } from "../journeys/lib/fake-context.js";
import { memberClient } from "../journeys/lib/member.js";
import type { SinkRecord } from "./inbox.js";
import { stagingTarget } from "./target.js";

import {
  assertSafe,
  assertSafeValue,
  clearKnownValues,
  FilterRefusal,
  refusedKinds,
  registerSecretValue,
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

describe("the community slug", () => {
  const SLUG = "proof-0a1b2c3d";

  it("is refused once it is known, in any case, and its value is not in the refusal", () => {
    setKnownValues({ communitySlug: SLUG });
    expect(refusedKinds(`community ${SLUG} opened`)).toContain("community-slug");
    expect(refusedKinds(`community ${SLUG.toUpperCase()}`)).toContain("community-slug");
    try {
      assertSafe(`community ${SLUG}`);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FilterRefusal);
      expect(String((error as Error).message)).not.toContain(SLUG);
    }
  });

  it("is not refused before it is known, and other proof- text is not refused after", () => {
    expect(refusedKinds(`community ${SLUG}`)).not.toContain("community-slug");
    setKnownValues({ communitySlug: SLUG });
    expect(refusedKinds("journey proof-owner passed")).toEqual([]);
  });

  it("is added without forgetting the zone and the account id", () => {
    setKnownValues({ communitySlug: SLUG });
    expect(refusedKinds(`host ${ZONE}`)).toContain("zone");
    expect(refusedKinds(`account ${ACCOUNT}`)).toContain("account-id");
    setKnownValues({ zone: "other.example.invalid" });
    expect(refusedKinds(`community ${SLUG}`)).toContain("community-slug");
    expect(refusedKinds(`account ${ACCOUNT}`)).toContain("account-id");
  });

  it("is forgotten by clearKnownValues", () => {
    setKnownValues({ communitySlug: SLUG });
    clearKnownValues();
    expect(refusedKinds(`community ${SLUG}`)).not.toContain("community-slug");
  });
});

describe("secret values registered when the harness learns them", () => {
  it("refuses any text holding a registered value, by kind only", () => {
    registerSecretValue("plain-setup-word");
    expect(refusedKinds("fill 'plain-setup-word' failed")).toContain("secret-value");
    try {
      assertSafe("fill 'plain-setup-word' failed");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FilterRefusal);
      expect(String((error as Error).message)).not.toContain("plain-setup-word");
    }
  });

  it("is not refused before registration, and is forgotten by clearKnownValues", () => {
    expect(refusedKinds("plain-setup-word")).toEqual([]);
    registerSecretValue("plain-setup-word");
    clearKnownValues();
    expect(refusedKinds("plain-setup-word")).toEqual([]);
  });

  it("matches in any letter case", () => {
    registerSecretValue("Plain-Setup-Word");
    expect(refusedKinds("fill 'PLAIN-setup-WORD' failed")).toContain("secret-value");
    expect(refusedKinds("fill 'plain-setup-word' failed")).toContain("secret-value");
  });

  it("ignores an empty value", () => {
    registerSecretValue("");
    expect(refusedKinds("anything at all")).toEqual([]);
  });
});

describe("a member's session token", () => {
  // Plain enough that no pattern of the filter matches it: only its registration refuses it.
  const token = "made.up-member~session_1";
  const member = "proof-member-abcdefgh@inbox.staging.example.test";

  it("never reaches the output once the member helper has read it", async () => {
    expect(refusedKinds(`answer ${token}`)).toEqual([]);
    const records: SinkRecord[] = [{ kind: "otp", to: member, code: "135790", at: new Date() }];
    let clock = 0;
    const ctx = fakeContext({
      target: {
        ...stagingTarget,
        send: async () => ({ status: 200, text: JSON.stringify({ token }) }),
      },
      inbox: {
        sink: { records: () => records },
        now: () => (clock += 1_000),
        sleep: async () => undefined,
      },
    });
    await memberClient(ctx, { parish: "proof-0a1b2c3d", email: member }).signIn();
    expect(refusedKinds(`answer ${token}`)).toEqual(["secret-value"]);
    expect(() => assertSafe(`Bearer ${token}`)).toThrow(FilterRefusal);
  });
});

describe("a child's made-up details", () => {
  it("are refused as soon as they are made", () => {
    clearKnownValues();
    const { given } = minorNames("abcdefgh");
    const birth = minorBirthDate(new Date(2026, 11, 25));
    expect(refusedKinds(`saw ${given.toUpperCase()}`)).toContain("secret-value");
    expect(birth).toBe("2018-12-28");
    expect(refusedKinds(`born ${birth}`)).toContain("secret-value");
  });
});

describe("compatibility forms", () => {
  it("are read as what they look like", () => {
    clearKnownValues();
    registerSecretValue("hunter2-secret");
    setKnownValues({ zone: "staging.example.test" });
    const wide = (text: string) =>
      text.replace(/[!-~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0));
    expect(refusedKinds("someone\uff20example.test")).toContain("at-sign");
    expect(refusedKinds(wide("staging.example.test"))).toEqual(
      refusedKinds("staging.example.test"),
    );
    expect(refusedKinds(wide("hunter2-secret"))).toContain("secret-value");
    clearKnownValues();
  });
});
