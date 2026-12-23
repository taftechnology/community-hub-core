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

const choice = [
  { value: "a", label: "A" },
  { value: "b", label: "B" },
];
const showWhenA = { field: key(40), operator: "equals" as const, values: ["a"] };
const TOKEN = key(901);
const OTHER_TOKEN = key(902);

describe("validateSubmission: conditional logic (Task 3)", () => {
  it("FU-10 a section's rule hides everything inside it, required children included", () => {
    const def = definition([
      field("radio", 40, { options: choice }),
      field("section", 41, {
        visibleWhen: showWhenA,
        fields: [field("text", 42, { required: true, mapping: "full_name" })],
      }),
    ]);
    const hidden = run({ [key(40)]: "b" }, false, def);
    expect(hidden.confidential).toEqual({ [key(40)]: "b" });
    expect(failure({ [key(40)]: "a" }, false, def).fields).toEqual([key(42)]);
    expect(run({ [key(40)]: "a", [key(42)]: "Shown" }, false, def).confidential).toEqual({
      [key(40)]: "a",
      [key(42)]: "Shown",
    });
  });

  it("FU-11 a hidden required field is not required, and is required once shown", () => {
    const def = definition([
      field("radio", 40, { options: choice }),
      field("text", 51, { required: true, visibleWhen: showWhenA }),
    ]);
    expect(() => run({ [key(40)]: "b" }, false, def)).not.toThrow();
    expect(failure({ [key(40)]: "a" }, false, def).fields).toEqual([key(51)]);
  });

  it("FU-15 an unknown key is still refused beside a hidden element, and names only itself", () => {
    const def = definition([
      field("radio", 40, { options: choice }),
      field("text", 61, { visibleWhen: showWhenA }),
    ]);
    const error = failure({ [key(40)]: "b", [key(99)]: "x" }, false, def);
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([key(99)]);
  });

  it("drops a hidden answer before it is validated: a bad value for a hidden field is not refused", () => {
    const def = definition([
      field("radio", 40, { options: choice }),
      field("radio", 62, { options: choice, visibleWhen: showWhenA }),
    ]);
    const result = run({ [key(40)]: "b", [key(62)]: "not an option" }, false, def);
    expect(result.confidential).toEqual({ [key(40)]: "b" });
    expect(result.uploads).toEqual([]);
  });

  it("FU-14 a hidden email is not mapped to a contact", () => {
    const def = definition([
      field("radio", 40, { options: choice }),
      field("email", 63, { mapping: "email", visibleWhen: showWhenA }),
    ]);
    const result = run({ [key(40)]: "b", [key(63)]: SENTINELS.email }, false, def);
    expect(result.mapped).toEqual({});
  });

  it("FU-13 a hidden date of birth under 18 does not make a child's submission", () => {
    const def = definition([
      field("radio", 40, { options: choice }),
      field("date", 64, { dateKind: "date_of_birth", visibleWhen: showWhenA }),
    ]);
    const result = run(
      { [key(40)]: "b", [key(64)]: addDays(yearsBefore(TODAY, 18), 1) },
      false,
      def,
    );
    expect(result.isChild).toBe(false);
  });

  it("FU-49 a second file for one field is refused, naming the field key", () => {
    const def = definition([field("file", 70)]);
    const one = { upload: TOKEN, name: "form.pdf" };
    expect(run({ [key(70)]: one }, false, def).uploads).toEqual([
      { fieldKey: key(70), token: TOKEN, name: "form.pdf" },
    ]);
    const error = failure({ [key(70)]: [one, { upload: OTHER_TOKEN, name: "b.pdf" }] }, false, def);
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([key(70)]);
  });

  it("FU-84 refuses a file name with a format character (U+202E) or a control character", () => {
    const def = definition([field("file", 70)]);
    expect(
      run({ [key(70)]: { upload: TOKEN, name: "invoice.pdf" } }, false, def).uploads,
    ).toHaveLength(1);
    for (const name of ["invoice\u202Efdp.exe", "scan\u0007.pdf", "tab\there.pdf", "a\u0000.pdf"]) {
      expect(failure({ [key(70)]: { upload: TOKEN, name } }, false, def).fields).toEqual([key(70)]);
    }
  });
});

describe("validateSubmission: file answers (Task 3)", () => {
  const fileForm = definition([
    field("file", 70, { required: true, classification: "restricted" }),
  ]);

  it("returns a file answer as an upload with its trimmed name, and seals nothing for it yet", () => {
    const result = run({ [key(70)]: { upload: TOKEN, name: "  form.pdf  " } }, false, fileForm);
    expect(result.uploads).toEqual([{ fieldKey: key(70), token: TOKEN, name: "form.pdf" }]);
    expect(result.restricted).toEqual({});
    expect(result.confidential).toEqual({});
    expect(result.childAnswers).toBeNull();
    const child = run({ [key(70)]: { upload: TOKEN, name: "form.pdf" } }, true, fileForm);
    expect(child.childAnswers).toEqual({});
    expect(child.uploads).toHaveLength(1);
  });

  it("refuses a required visible file field with no answer, naming its key", () => {
    const error = failure({}, false, fileForm);
    expect(error.code).toBe("invalid_answers");
    expect(error.fields).toEqual([key(70)]);
  });

  it("refuses a file answer that is not exactly { upload, name } with a token-shaped upload", () => {
    const bad: unknown[] = [
      "form.pdf",
      { upload: TOKEN },
      { name: "form.pdf" },
      { upload: "not-a-token", name: "form.pdf" },
      { upload: TOKEN, name: "form.pdf", size: 1 },
      { upload: 5, name: "form.pdf" },
    ];
    for (const answer of bad) {
      expect(failure({ [key(70)]: answer }, false, fileForm).fields).toEqual([key(70)]);
    }
  });

  it("reads a file's name by its last part and refuses a name that has no part left", () => {
    expect(
      run({ [key(70)]: { upload: TOKEN, name: "C:\\Users\\Sentinel\\form.pdf" } }, false, fileForm)
        .uploads[0]?.name,
    ).toBe("form.pdf");
    expect(
      run({ [key(70)]: { upload: TOKEN, name: "folder/invoice.pdf" } }, false, fileForm).uploads[0]
        ?.name,
    ).toBe("invoice.pdf");
    for (const name of ["", "   ", "folder/", "x".repeat(101)]) {
      expect(failure({ [key(70)]: { upload: TOKEN, name } }, false, fileForm).fields).toEqual([
        key(70),
      ]);
    }
    expect(
      run({ [key(70)]: { upload: TOKEN, name: "x".repeat(100) } }, false, fileForm).uploads[0]
        ?.name,
    ).toHaveLength(100);
  });

  it("FU-84 an optional visible file field left empty is accepted and gives no upload", () => {
    const def = definition([field("file", 71)]);
    const empty = run({}, false, def);
    expect(empty.uploads).toEqual([]);
    expect(empty.confidential).toEqual({});
    const nulled = run({ [key(71)]: null }, false, def);
    expect(nulled.uploads).toEqual([]);
    expect(nulled.confidential).toEqual({});
  });

  it("FU-84 a file name is NFKC-normalised before the separator cut", () => {
    const def = definition([field("file", 72)]);
    expect(
      run({ [key(72)]: { upload: TOKEN, name: "folder\uFF0Finvoice.pdf" } }, false, def).uploads[0]
        ?.name,
    ).toBe("invoice.pdf");
  });

  it("FU-84 the 100-character limit counts code points", () => {
    const def = definition([field("file", 73)]);
    const emoji = "\u{1F600}".repeat(100);
    expect(run({ [key(73)]: { upload: TOKEN, name: emoji } }, false, def).uploads[0]?.name).toBe(
      emoji,
    );
    expect(
      failure({ [key(73)]: { upload: TOKEN, name: "\u{1F600}".repeat(101) } }, false, def).fields,
    ).toEqual([key(73)]);
  });
});

describe("splitFullName", () => {
  it("splits at the first space", () => {
    expect(splitFullName("Sentinel Alpha Beta")).toEqual({ first: "Sentinel", last: "Alpha Beta" });
    expect(splitFullName("  Single  ")).toBeNull();
    expect(splitFullName("")).toBeNull();
  });
});
