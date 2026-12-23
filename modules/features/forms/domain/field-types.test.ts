import { describe, expect, it } from "vitest";

import {
  ANSWERABLE_TYPES,
  FIELD_TYPES,
  answerableFields,
  strippedPhone,
  phoneIndexDigits,
  validateAnswer,
} from "./field-types.js";
import { column, definition, field, key } from "./fixtures.js";

const options = [
  { value: "a", label: "Option A" },
  { value: "b", label: "Option B" },
];

describe("field types", () => {
  it("lists the fourteen types, the file type among them, and twelve answerable types", () => {
    expect(FIELD_TYPES).toHaveLength(14);
    expect(FIELD_TYPES).toContain("file");
    expect(ANSWERABLE_TYPES).toHaveLength(12);
  });

  const good: [string, ReturnType<typeof field>, unknown, unknown][] = [
    [
      "name",
      field("name", 1),
      { first: " Sentinel ", last: "Alpha" },
      { first: "Sentinel", last: "Alpha" },
    ],
    ["text", field("text", 2), "  hello  ", "hello"],
    ["email", field("email", 3), " Sentinel.One@Example.org ", "Sentinel.One@Example.org"],
    ["phone", field("phone", 4), "(0491) 570-101", "(0491) 570-101"],
    ["textarea", field("textarea", 5), "line one\nline two", "line one\nline two"],
    ["date", field("date", 6, { dateKind: "other" }), "2026-02-28", "2026-02-28"],
    ["dropdown", field("dropdown", 7, { options }), "a", "a"],
    ["radio", field("radio", 8, { options }), "b", "b"],
    ["checkbox list", field("checkbox", 9, { options }), ["a", "b"], ["a", "b"]],
    ["checkbox boolean", field("checkbox", 10), true, true],
    ["consent", field("consent", 11), true, true],
    [
      "repeater",
      field("repeater", 12, {
        columns: [
          column("text", 13),
          column("number", 14),
          column("dropdown", 15, { options }),
          column("date", 16, { dateKind: "other" }),
        ],
      }),
      [{ [key(13)]: "x", [key(14)]: 3, [key(15)]: "a", [key(16)]: "2026-01-31" }],
      [{ [key(13)]: "x", [key(14)]: 3, [key(15)]: "a", [key(16)]: "2026-01-31" }],
    ],
  ];

  it.each(good)("accepts a good %s answer", (_name, f, raw, expected) => {
    expect(validateAnswer(f, raw)).toEqual({ kind: "answered", value: expected });
  });

  const bad: [string, ReturnType<typeof field>, unknown][] = [
    ["name with one part", field("name", 1), { first: "Sentinel", last: "" }],
    ["name with a stray key", field("name", 1), { first: "A", last: "B", middle: "C" }],
    ["name part over 100", field("name", 1), { first: "a".repeat(101), last: "B" }],
    ["text with a control character", field("text", 2), "bad\u0007text"],
    ["text over 500", field("text", 2), "a".repeat(501)],
    ["text over the field's lower limit", field("text", 2, { maxLength: 5 }), "abcdef"],
    ["text that is a number", field("text", 2), 5],
    ["email without an at sign", field("email", 3), "nobody.example.org"],
    ["email over 254", field("email", 3), `${"a".repeat(250)}@example.org`],
    ["phone with letters", field("phone", 4), "0491 570 abc"],
    ["phone with too few digits", field("phone", 4), "1234567"],
    ["phone with too many digits", field("phone", 4), "1234567890123456"],
    ["phone over 32 characters", field("phone", 4), "0".repeat(33)],
    ["textarea over 5000", field("textarea", 5), "a".repeat(5001)],
    ["date that is not real", field("date", 6, { dateKind: "other" }), "2026-02-30"],
    ["date before 1900", field("date", 6, { dateKind: "other" }), "1899-12-31"],
    ["date after 2100", field("date", 6, { dateKind: "other" }), "2101-01-01"],
    ["date in the wrong shape", field("date", 6, { dateKind: "other" }), "15/12/2026"],
    ["dropdown outside the options", field("dropdown", 7, { options }), "z"],
    ["radio outside the options", field("radio", 8, { options }), "z"],
    ["checkbox duplicate value", field("checkbox", 9, { options }), ["a", "a"]],
    ["checkbox value outside the options", field("checkbox", 9, { options }), ["a", "z"]],
    ["checkbox boolean given a string", field("checkbox", 10), "yes"],
    ["consent given a string", field("consent", 11), "true"],
    [
      "repeater with 21 rows",
      field("repeater", 12, { columns: [column("text", 13)] }),
      Array.from({ length: 21 }, () => ({ [key(13)]: "x" })),
    ],
    [
      "repeater cell of the wrong type",
      field("repeater", 12, { columns: [column("number", 14)] }),
      [{ [key(14)]: "x" }],
    ],
    [
      "repeater row with an unknown column",
      field("repeater", 12, { columns: [column("text", 13)] }),
      [{ [key(99)]: "x" }],
    ],
  ];

  it.each(bad)("refuses %s", (_name, f, raw) => {
    expect(validateAnswer(f, raw)).toEqual({ kind: "invalid" });
  });

  it("treats a blank optional answer as empty and a blank required one as invalid", () => {
    expect(validateAnswer(field("text", 2), "   ")).toEqual({ kind: "empty" });
    expect(validateAnswer(field("text", 2), undefined)).toEqual({ kind: "empty" });
    expect(validateAnswer(field("text", 2, { required: true }), "   ")).toEqual({
      kind: "invalid",
    });
    expect(validateAnswer(field("name", 1), { first: "", last: "" })).toEqual({ kind: "empty" });
    expect(validateAnswer(field("checkbox", 9, { options }), [])).toEqual({ kind: "empty" });
    expect(validateAnswer(field("checkbox", 9, { options, required: true }), [])).toEqual({
      kind: "invalid",
    });
  });

  it("requires a true consent and a true single checkbox when required", () => {
    expect(validateAnswer(field("consent", 11, { required: true }), false)).toEqual({
      kind: "invalid",
    });
    expect(validateAnswer(field("consent", 11, { required: true }), true)).toEqual({
      kind: "answered",
      value: true,
    });
    expect(validateAnswer(field("checkbox", 10, { required: true }), false)).toEqual({
      kind: "invalid",
    });
  });

  it("applies NFKC to a name", () => {
    expect(validateAnswer(field("name", 1), { first: "Ａ", last: "B" })).toEqual({
      kind: "answered",
      value: { first: "A", last: "B" },
    });
  });

  it("strips brackets and hyphens from a phone once, leaving spaces and the plus for the people normaliser", () => {
    expect(strippedPhone("+61 (491) 570-101")).toBe("+61 491 570101");
  });

  it("gives the index digits of a phone, or null when the people rule would refuse it", () => {
    expect(phoneIndexDigits("(0491) 570-101")).toBe("0491570101");
    expect(phoneIndexDigits("+61 491 570 101")).toBe("61491570101");
    expect(phoneIndexDigits("1234567")).toBeNull();
    expect(phoneIndexDigits("++61491570101")).toBeNull();
  });

  it("flattens answerable fields through sections and leaves titles and sections out", () => {
    const def = definition([
      field("title", 1),
      field("section", 2, { fields: [field("text", 3), field("email", 4)] }),
      field("phone", 5),
    ]);
    expect(answerableFields(def).map((f) => f.key)).toEqual([key(3), key(4), key(5)]);
  });
});
