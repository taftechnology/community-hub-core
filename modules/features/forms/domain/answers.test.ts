import { describe, expect, it } from "vitest";

import { splitFullName, validateSubmission } from "./answers.js";
import { FormsError } from "./error.js";
import {
  NOW,
  SENTINELS,
  TODAY,
  addDays,
  column,
  definition,
  field,
  key,
  yearsBefore,
} from "./fixtures.js";
import { ANSWERS_MAX_BYTES } from "./limits.js";

const options = [
  { value: "a", label: "A" },
  { value: "b", label: "B" },
];

const form = definition([
  field("title", 1),
  field("name", 2, { required: true }),
  field("email", 3, { required: true, mapping: "email" }),
  field("phone", 4, { mapping: "phone" }),
  field("text", 5, { mapping: "full_name" }),
  field("textarea", 6),
  field("radio", 7, { options }),
  field("textarea", 8, { classification: "restricted" }),
  field("section", 9, { fields: [field("text", 10, { mapping: "address" })] }),
]);

const base = {
  [key(2)]: { first: SENTINELS.first, last: SENTINELS.last },
  [key(3)]: SENTINELS.email,
};

function run(answers: unknown, under18: unknown = false, def = form) {
  return validateSubmission(def, { under18, answers }, NOW);
}

function failure(answers: unknown, under18: unknown = false, def = form): FormsError {
  try {
    run(answers, under18, def);
  } catch (error) {
    if (error instanceof FormsError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("validateSubmission", () => {
  it("splits an adult's answers into confidential and restricted objects and maps the contact values", () => {
    const result = run({
      ...base,
      [key(4)]: SENTINELS.phone,
      [key(5)]: "Sentinel Epsilon",
      [key(6)]: SENTINELS.text,
      [key(8)]: "restricted detail",
      [key(10)]: SENTINELS.address,
    });
    expect(result.isChild).toBe(false);
    expect(result.childAnswers).toBeNull();
    expect(Object.keys(result.restricted)).toEqual([key(8)]);
    expect(Object.keys(result.confidential)).toEqual(
      expect.arrayContaining([key(2), key(3), key(4), key(5), key(6), key(10)]),
    );
    expect(result.confidential).not.toHaveProperty(key(8));
    expect(result.mapped).toEqual({
      givenName: SENTINELS.first,
      familyName: SENTINELS.last,
      email: SENTINELS.email,
      phone: SENTINELS.phone,
      fullName: "Sentinel Epsilon",
      address: SENTINELS.address,
    });
  });

  it("never maps a restricted value to a contact", () => {
    const restrictedName = definition([
      field("name", 1, { classification: "restricted" }),
      field("email", 2, { mapping: "email" }),
    ]);
    const result = run(
      { [key(1)]: { first: "A", last: "B" }, [key(2)]: SENTINELS.email },
      false,
      restrictedName,
    );
    expect(result.mapped).toEqual({ email: SENTINELS.email });
    expect(Object.keys(result.restricted)).toEqual([key(1)]);
  });

  it("leaves an unanswered optional field out of the stored objects", () => {
    const result = run(base);
    expect(Object.keys(result.confidential).sort()).toEqual([key(2), key(3)].sort());
    expect(result.restricted).toEqual({});
  });

  it("pin 45: requires under_18 to be a boolean", () => {
    for (const bad of [undefined, null, "true", 1, 0]) {
      let caught: unknown;
      try {
        validateSubmission(form, { under18: bad, answers: base }, NOW);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(FormsError);
      expect((caught as FormsError).code).toBe("invalid_answers");
      expect((caught as FormsError).fields).toEqual(["under_18"]);
    }
  });

  it("pin 45: a yes makes a child's submission: every answer sealed together, no contact values", () => {
    const result = run({ ...base, [key(4)]: SENTINELS.phone, [key(8)]: "restricted detail" }, true);
    expect(result.isChild).toBe(true);
    expect(result.confidential).toEqual({});
    expect(result.restricted).toEqual({});
    expect(result.mapped).toEqual({});
    expect(Object.keys(result.childAnswers ?? {}).sort()).toEqual(
      [key(2), key(3), key(4), key(8)].sort(),
    );
  });

  it("pin 45: a date of birth under 18 beside a no makes a child's submission", () => {
    const withDob = definition([field("name", 1), field("date", 2, { dateKind: "date_of_birth" })]);
    const result = run(
      { [key(1)]: { first: "A", last: "B" }, [key(2)]: addDays(yearsBefore(TODAY, 18), 1) },
      false,
      withDob,
    );
    expect(result.isChild).toBe(true);
    expect(result.mapped).toEqual({});
  });

  it("pin 112: a date of birth after the community's day is invalid_answers naming its key", () => {
    const withDob = definition([field("date", 2, { dateKind: "date_of_birth" })]);
    const error = failure({ [key(2)]: addDays(TODAY, 1) }, false, withDob);
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([key(2)]);
  });

  it("pin 42: refuses an unknown key, a title key and a section key, saving nothing", () => {
    for (const extra of [key(99), key(1), key(9)]) {
      const error = failure({ ...base, [extra]: "x" });
      expect(error.code).toBe("invalid_answers");
    }
  });

  it("pin 42: does not echo an unknown key that is not shaped like a field key", () => {
    const error = failure({ ...base, [SENTINELS.email]: "x" });
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([]);
    expect(JSON.stringify(error.fields)).not.toContain(SENTINELS.email);
  });

  it("refuses an answers value that is not an object", () => {
    for (const bad of [null, [], "x", 5]) {
      expect(failure(bad).code).toBe("invalid_answers");
    }
  });

  it("pin 43: refuses a missing required answer, naming every failing key and no value", () => {
    const error = failure({ [key(3)]: "not an address" });
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([key(2), key(3)]);
    expect(error.message).toBe("invalid_answers");
  });

  it("pin 43: refuses a radio value outside the options and does not carry the value", () => {
    const error = failure({ ...base, [key(7)]: SENTINELS.text });
    expect(error.fields).toEqual([key(7)]);
    expect(JSON.stringify(error)).not.toContain(SENTINELS.text);
  });

  it("pin 43: refuses a wrong type and an over-length string", () => {
    expect(failure({ ...base, [key(6)]: 5 }).fields).toEqual([key(6)]);
    expect(failure({ ...base, [key(6)]: "a".repeat(5001) }).fields).toEqual([key(6)]);
  });

  it("pin 46: refuses an answers object over 48 KiB with no field keys", () => {
    const filler = "a".repeat(ANSWERS_MAX_BYTES);
    const error = failure({ ...base, [key(6)]: filler });
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([]);
  });

  it("pin 46: counts bytes, not characters, when measuring the cap", () => {
    const wide = definition([field("repeater", 1, { columns: [column("text", 2)] })]);
    const rows = Array.from({ length: 20 }, () => ({ [key(2)]: "€".repeat(500) }));
    expect(ANSWERS_MAX_BYTES).toBe(48 * 1024);
    // 20 rows of 500 three-byte characters is 30,000 bytes: under the cap.
    expect(() => run({ [key(1)]: rows }, false, wide)).not.toThrow();
    const big = definition([
      field("textarea", 1),
      field("textarea", 2),
      field("textarea", 3),
      field("textarea", 4),
    ]);
    const body = {
      [key(1)]: "€".repeat(5000),
      [key(2)]: "€".repeat(5000),
      [key(3)]: "€".repeat(5000),
      [key(4)]: "€".repeat(5000),
    };
    expect(failure(body, false, big).fields).toEqual([]);
  });

  it("never puts a sentinel value in an error, whatever field fails", () => {
    const all = {
      [key(2)]: { first: SENTINELS.first, last: 5 },
      [key(3)]: SENTINELS.email + SENTINELS.text,
      [key(4)]: SENTINELS.phone + "abc",
      [key(6)]: { nested: SENTINELS.address },
      [key(7)]: SENTINELS.text,
      [SENTINELS.last]: SENTINELS.first,
    };
    const error = failure(all);
    const text = JSON.stringify({
      code: error.code,
      fields: error.fields,
      message: error.message,
      stack: error.stack,
    });
    for (const value of Object.values(SENTINELS)) {
      expect(text).not.toContain(value);
    }
  });

  it("checks a repeater cell in every row and names the repeater", () => {
    const rep = definition([
      field("repeater", 1, { columns: [column("number", 2, { required: true })] }),
    ]);
    const error = failure({ [key(1)]: [{ [key(2)]: 1 }, { [key(2)]: "x" }] }, false, rep);
    expect(error.fields).toEqual([key(1)]);
  });
});

describe("splitFullName", () => {
  it("splits at the first space", () => {
    expect(splitFullName("Sentinel Alpha Beta")).toEqual({ first: "Sentinel", last: "Alpha Beta" });
    expect(splitFullName("  Single  ")).toBeNull();
    expect(splitFullName("")).toBeNull();
  });
});
