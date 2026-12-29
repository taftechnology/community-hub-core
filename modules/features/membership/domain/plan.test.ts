import { describe, expect, it } from "vitest";

import { MembershipError } from "./error.js";
import { parsePlan, type RawPlanInput } from "./plan.js";

const PLAN: RawPlanInput = {
  name: "Family",
  type: "annual",
  priceCents: 12000,
  partYearPrice: false,
  status: "published",
};

const parse = (over: Partial<RawPlanInput> = {}) => parsePlan({ ...PLAN, ...over });

function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof MembershipError) {
      return error.code;
    }
    throw error;
  }
  return "done";
}

describe("plan fields", () => {
  it("stores one line for the name, and nothing for an empty description or feature", () => {
    expect(
      parse({ name: "  Family \n plan ", description: "  ", features: [" Hall hire ", "  ", ""] }),
    ).toEqual({
      name: "Family plan",
      type: "annual",
      priceCents: 12000,
      partYearPrice: false,
      termStartMonth: null,
      description: null,
      features: ["Hall hire"],
      status: "published",
    });
  });

  it.each([
    "jo@example.org",
    "see https://example.org",
    "Call 0400123456",
    "Call 0400 123 456",
    "Call 0400-123-456",
    "Call 040.012.3456",
    "Call 12/34/567",
    "Call +61 (4) 1234",
    "Call 123,4567",
    "Call 123_4567",
    "Call [123] {4567}",
    "Call 123–4567",
    "Call １２３４５６７",
    "Family＠home",
    "Call 123\u00a04567",
  ])(
    "refuses the name %j, which GivingJar would refuse or a person could be reached by",
    (name) => {
      expect(codeOf(() => parse({ name }))).toBe("invalid_input");
    },
  );

  it.each(["Family 2027", "Six digits 123456", "123 and 456", "Seniors (65+)", "www club"])(
    "takes the name %j",
    (name) => {
      expect(parse({ name }).name).toBe(name);
    },
  );

  it("holds the lengths", () => {
    expect(parse({ name: "a".repeat(120) }).name).toHaveLength(120);
    expect(codeOf(() => parse({ name: "a".repeat(121) }))).toBe("invalid_input");
    expect(codeOf(() => parse({ name: "  " }))).toBe("invalid_input");
    expect(parse({ description: "a".repeat(2000) }).description).toHaveLength(2000);
    expect(codeOf(() => parse({ description: "a".repeat(2001) }))).toBe("invalid_input");
    expect(parse({ features: Array(20).fill("a".repeat(120)) }).features).toHaveLength(20);
    expect(codeOf(() => parse({ features: Array(21).fill("a") }))).toBe("invalid_input");
    expect(codeOf(() => parse({ features: ["a".repeat(121)] }))).toBe("invalid_input");
  });

  it("takes a price in whole cents from 0 to A$100,000", () => {
    expect(parse({ priceCents: 0 }).priceCents).toBe(0);
    expect(parse({ priceCents: 10_000_000 }).priceCents).toBe(10_000_000);
    for (const priceCents of [-1, 10_000_001, 1.5, Number.NaN]) {
      expect(codeOf(() => parse({ priceCents }))).toBe("invalid_input");
    }
  });

  it("keeps a year start only for an Annual plan with a part-year price", () => {
    expect(parse({ partYearPrice: true, termStartMonth: 7 }).termStartMonth).toBe(7);
    expect(parse({ termStartMonth: 7 }).termStartMonth).toBeNull();
    for (const termStartMonth of [null, 0, 13, 1.5]) {
      expect(codeOf(() => parse({ partYearPrice: true, termStartMonth }))).toBe("invalid_input");
    }
    expect(codeOf(() => parse({ type: "monthly", partYearPrice: true, termStartMonth: 7 }))).toBe(
      "invalid_input",
    );
  });

  it("refuses an unknown type or status", () => {
    expect(codeOf(() => parse({ type: "weekly" }))).toBe("invalid_input");
    expect(codeOf(() => parse({ status: "deleted" }))).toBe("invalid_input");
  });
});
