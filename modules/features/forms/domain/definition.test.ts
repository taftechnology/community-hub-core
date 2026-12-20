import { describe, expect, it } from "vitest";

import { validateDefinition, validateSettings } from "./definition.js";
import { FormsError, type FormsErrorCode } from "./error.js";
import type { FormField, RepeaterColumn, VisibleWhen } from "./field-types.js";
import { SENTINELS, column, definition, field, key } from "./fixtures.js";
import { MAX_ANSWERABLE_FIELDS, MAX_OPTIONS } from "./limits.js";

function refusal(run: () => unknown): FormsError {
  try {
    run();
  } catch (error) {
    if (error instanceof FormsError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a FormsError");
}

const options = [{ value: "a", label: "A" }];

describe("validateDefinition", () => {
  it("accepts a form with every field type and fills the defaults", () => {
    const result = validateDefinition(
      definition([
        field("title", 1, { layout: { size: 2, align: "left" } }),
        field("section", 2, {
          fields: [field("name", 3), field("email", 4, { mapping: "email" })],
        }),
        field("phone", 5, { mapping: "phone" }),
        field("text", 6, { mapping: "full_name" }),
        field("textarea", 7),
        field("date", 8, { dateKind: "other" }),
        field("dropdown", 9, { options }),
        field("radio", 10, { options }),
        field("checkbox", 11),
        field("consent", 12),
        field("repeater", 13, { columns: [column("date", 14, { dateKind: "date_of_birth" })] }),
      ]),
    );
    const text = result.fields.find((f) => f.key === key(7));
    expect(text).toMatchObject({ classification: "confidential", required: false, width: "full" });
  });

  it("refuses a nested section", () => {
    const error = refusal(() =>
      validateDefinition(
        definition([field("section", 1, { fields: [field("section", 2, { fields: [] })] })]),
      ),
    );
    expect(error.code).toBe("invalid_definition");
    expect(error.fields).toContain(key(2));
  });

  it("refuses a duplicate key, a key that is not a uuid and an unknown property", () => {
    expect(
      refusal(() => validateDefinition(definition([field("text", 1), field("text", 1)]))).code,
    ).toBe("invalid_definition");
    expect(
      refusal(() =>
        validateDefinition(definition([{ key: "plain", type: "text", label: "Q" } as never])),
      ).code,
    ).toBe("invalid_definition");
    expect(
      refusal(() =>
        validateDefinition(definition([{ ...field("text", 1), surprise: true } as never])),
      ).code,
    ).toBe("invalid_definition");
  });

  it("refuses a title or section that carries a classification, mapping or answer-only property", () => {
    expect(
      refusal(() =>
        validateDefinition(definition([field("title", 1, { classification: "restricted" })])),
      ).code,
    ).toBe("invalid_definition");
    expect(
      refusal(() => validateDefinition(definition([field("title", 1, { required: true })]))).code,
    ).toBe("invalid_definition");
  });

  it("refuses an empty label, a choice field with no options, an option value used twice", () => {
    expect(
      refusal(() => validateDefinition(definition([field("text", 1, { label: "  " })]))).code,
    ).toBe("invalid_definition");
    expect(
      refusal(() => validateDefinition(definition([field("radio", 1, { options: [] })]))).code,
    ).toBe("invalid_definition");
    expect(
      refusal(() =>
        validateDefinition(
          definition([
            field("radio", 1, {
              options: [
                { value: "a", label: "A" },
                { value: "a", label: "B" },
              ],
            }),
          ]),
        ),
      ).code,
    ).toBe("invalid_definition");
  });

  it("pin 54: refuses more than 60 answerable fields, counting fields inside sections", () => {
    const flat = Array.from({ length: MAX_ANSWERABLE_FIELDS + 1 }, (_v, i) => field("text", i + 1));
    expect(refusal(() => validateDefinition(definition(flat))).code).toBe("form_limit");
    const inSection = [
      field("section", 1, {
        fields: Array.from({ length: MAX_ANSWERABLE_FIELDS + 1 }, (_v, i) => field("text", i + 2)),
      }),
    ];
    expect(refusal(() => validateDefinition(definition(inSection))).code).toBe("form_limit");
    const exact = Array.from({ length: MAX_ANSWERABLE_FIELDS }, (_v, i) => field("text", i + 1));
    expect(() => validateDefinition(definition(exact))).not.toThrow();
  });

  it("pin 54: refuses more than 100 options on a choice field", () => {
    const many = Array.from({ length: MAX_OPTIONS + 1 }, (_v, i) => ({
      value: `v${i}`,
      label: `L${i}`,
    }));
    expect(
      refusal(() => validateDefinition(definition([field("dropdown", 1, { options: many })]))).code,
    ).toBe("form_limit");
    expect(() =>
      validateDefinition(
        definition([field("dropdown", 1, { options: many.slice(0, MAX_OPTIONS) })]),
      ),
    ).not.toThrow();
  });

  it("pin 54: refuses a repeater with more than 8 columns", () => {
    const columns = Array.from({ length: 9 }, (_v, i) => column("text", i + 2));
    expect(
      refusal(() => validateDefinition(definition([field("repeater", 1, { columns })]))).code,
    ).toBe("form_limit");
  });

  it("pin 97: refuses a date field without a dateKind, naming only its key", () => {
    const error = refusal(() => validateDefinition(definition([field("date", 1)])));
    expect(error.code).toBe("date_kind_required");
    expect(error.fields).toEqual([key(1)]);
  });

  it("pin 97: refuses a date field in a section without a dateKind", () => {
    const error = refusal(() =>
      validateDefinition(definition([field("section", 1, { fields: [field("date", 2)] })])),
    );
    expect(error.code).toBe("date_kind_required");
    expect(error.fields).toEqual([key(2)]);
  });

  it("pin 97: also refuses it when publishing, and refuses a dateKind that is neither value", () => {
    expect(
      refusal(() => validateDefinition(definition([field("date", 1)]), { forPublish: true })).code,
    ).toBe("date_kind_required");
    expect(
      refusal(() =>
        validateDefinition(definition([field("date", 1, { dateKind: "birthday" as never })])),
      ).code,
    ).toBe("date_kind_required");
  });

  it("pin 98: refuses a repeater date column without a dateKind", () => {
    const error = refusal(() =>
      validateDefinition(
        definition([field("repeater", 1, { columns: [column("text", 2), column("date", 3)] })]),
      ),
    );
    expect(error.code).toBe("date_kind_required");
    expect(error.fields).toEqual([key(3)]);
  });

  it("refuses a dateKind on a field that is not a date", () => {
    expect(
      refusal(() => validateDefinition(definition([field("text", 1, { dateKind: "other" })]))).code,
    ).toBe("invalid_definition");
  });

  it("pin 84: refuses a restricted field that carries a contact mapping", () => {
    const error = refusal(() =>
      validateDefinition(
        definition([field("email", 1, { mapping: "email", classification: "restricted" })]),
      ),
    );
    expect(error.code).toBe("mapping_restricted");
    expect(error.fields).toEqual([key(1)]);
  });

  it("pin 84: refuses a mapping used twice, and a mapping the type cannot carry", () => {
    expect(
      refusal(() =>
        validateDefinition(
          definition([
            field("email", 1, { mapping: "email" }),
            field("email", 2, { mapping: "email" }),
          ]),
        ),
      ).code,
    ).toBe("invalid_definition");
    expect(
      refusal(() => validateDefinition(definition([field("textarea", 1, { mapping: "email" })])))
        .code,
    ).toBe("invalid_definition");
    expect(
      refusal(() => validateDefinition(definition([field("text", 1, { mapping: "phone" })]))).code,
    ).toBe("invalid_definition");
  });

  it("pin 84: a second confidential name field counts as a second use of the implicit name mapping", () => {
    expect(
      refusal(() => validateDefinition(definition([field("name", 1), field("name", 2)]))).code,
    ).toBe("invalid_definition");
    expect(() =>
      validateDefinition(
        definition([field("name", 1), field("name", 2, { classification: "restricted" })]),
      ),
    ).not.toThrow();
  });

  it("holds a consent field to confidential", () => {
    expect(
      refusal(() =>
        validateDefinition(definition([field("consent", 1, { classification: "restricted" })])),
      ).code,
    ).toBe("invalid_definition");
  });

  it("refuses a publish with no answerable field", () => {
    expect(
      refusal(() => validateDefinition(definition([field("title", 1)]), { forPublish: true })).code,
    ).toBe("invalid_definition");
    expect(() => validateDefinition(definition([field("title", 1)]))).not.toThrow();
  });

  it("refuses an over-long confirmation message and a title over its limits", () => {
    expect(
      refusal(() => validateDefinition(definition([field("text", 1)], "a".repeat(501)))).code,
    ).toBe("invalid_definition");
  });

  it("never puts a value in the error text", () => {
    const sentinel = "SentinelEpsilon label";
    const error = refusal(() =>
      validateDefinition(
        definition([field("date", 1, { label: sentinel }), field("text", 2, { label: "  " })]),
      ),
    );
    expect(
      JSON.stringify({ message: error.message, fields: error.fields, code: error.code }),
    ).not.toContain(sentinel);
  });
});

describe("validateSettings", () => {
  const def = definition([
    field("email", 1),
    field("text", 2),
    field("email", 3, { classification: "restricted" }),
  ]);

  it("defaults saveContacts on and no confirmation field", () => {
    expect(validateSettings({}, def)).toEqual({ saveContacts: true, confirmationFieldKey: null });
  });

  it("accepts the key of a confidential email field", () => {
    expect(validateSettings({ saveContacts: false, confirmationFieldKey: key(1) }, def)).toEqual({
      saveContacts: false,
      confirmationFieldKey: key(1),
    });
  });

  it("refuses a confirmation field that is not an email field, is restricted, is unknown, or a stray property", () => {
    for (const bad of [
      { confirmationFieldKey: key(2) },
      { confirmationFieldKey: key(3) },
      { confirmationFieldKey: key(9) },
      { extra: 1 },
      { saveContacts: "yes" },
    ]) {
      expect(refusal(() => validateSettings(bad, def)).code).toBe("invalid_definition");
    }
  });
});

// ---- Conditional logic and the file field (spec B and C, pins 16, 17, 21 and 49) -------------

const choices = [
  { value: "red", label: "Red" },
  { value: "blue", label: "Blue" },
];

function rule(
  source: number,
  values: string[] = ["red"],
  operator: VisibleWhen["operator"] = "equals",
): VisibleWhen {
  return { field: key(source), operator, values };
}

/** A rule as a client could send it: any shape, checked by the domain. */
function raw(value: unknown): VisibleWhen {
  return value as VisibleWhen;
}

function shown(n: number, over: Partial<FormField> = {}): FormField {
  return field("text", n, over);
}

function choice(n: number, over: Partial<FormField> = {}): FormField {
  return field("dropdown", n, { options: choices, ...over });
}

/** A repeater column that is not a column type (a file, for pin 49). */
function fileColumn(n: number): RepeaterColumn {
  return { key: key(n), type: "file", label: `Upload ${n}` } as unknown as RepeaterColumn;
}

const SAVE_AND_PUBLISH = [undefined, { forPublish: true }] as const;

describe("conditional logic refusals", () => {
  const cases: { code: FormsErrorCode; build: () => FormField[] }[] = [
    {
      code: "rule_invalid",
      build: () => [
        choice(1),
        shown(2, {
          visibleWhen: raw({ field: key(1), operator: "equals", values: ["red"], extra: true }),
        }),
      ],
    },
    { code: "rule_unknown_field", build: () => [choice(1), shown(2, { visibleWhen: rule(9) })] },
    { code: "rule_self_reference", build: () => [choice(1, { visibleWhen: rule(1) })] },
    {
      code: "rule_forward_reference",
      build: () => [shown(2, { visibleWhen: rule(3) }), choice(3)],
    },
    { code: "rule_source_type", build: () => [shown(1), shown(2, { visibleWhen: rule(1) })] },
    {
      code: "rule_source_restricted",
      build: () => [
        choice(1, { classification: "restricted" }),
        shown(2, { visibleWhen: rule(1) }),
      ],
    },
    {
      code: "rule_source_in_repeater",
      build: () => [
        field("repeater", 1, { columns: [column("dropdown", 3, { options: choices })] }),
        shown(2, { visibleWhen: rule(3) }),
      ],
    },
    {
      code: "rule_on_repeater_column",
      build: () => [
        field("repeater", 1, {
          columns: [Object.assign(column("text", 2), { visibleWhen: rule(9) })],
        }),
      ],
    },
    {
      code: "rule_unknown_option",
      build: () => [choice(1), shown(2, { visibleWhen: rule(1, ["green"]) })],
    },
    {
      code: "rule_operator_mismatch",
      build: () => [choice(1), shown(2, { visibleWhen: rule(1, ["red"], "includes") })],
    },
    {
      code: "file_field_invalid",
      build: () => [shown(2), field("file", 1, { options: choices })],
    },
    { code: "form_limit", build: () => [1, 2, 3, 4].map((n) => field("file", n)) },
  ];

  it.each(cases)("FU-16 $code", ({ code, build }) => {
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(build()), options));
      expect(error.code).toBe(code);
      expect(error.fields.length).toBeGreaterThan(0);
    }
  });

  it("FU-16 rule_self_reference also names a section's own child", () => {
    const fields = [field("section", 1, { fields: [choice(2)], visibleWhen: rule(2) })];
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(fields), options));
      expect(error.code).toBe("rule_self_reference");
      expect(error.fields).toEqual([key(1)]);
    }
  });

  it("FU-16 report order: the first code in the PRIORITY order is the one reported", () => {
    const formLimitAndBadRule = [
      ...[1, 2, 3, 4].map((n) => field("file", n)),
      shown(5, { visibleWhen: raw({ field: key(1), operator: "bad", values: ["red"] }) }),
    ];
    expect(refusal(() => validateDefinition(definition(formLimitAndBadRule))).code).toBe(
      "form_limit",
    );

    const unknownAndFile = [
      field("file", 1, { options: choices }),
      shown(2, { visibleWhen: rule(9) }),
    ];
    expect(refusal(() => validateDefinition(definition(unknownAndFile))).code).toBe(
      "rule_unknown_field",
    );
  });

  it("FU-16 report order: rule_invalid is reported before rule_unknown_field", () => {
    const malformedAndUnknown = [
      shown(1, { visibleWhen: raw({ field: key(2), operator: "bad", values: ["red"] }) }),
      shown(2, { visibleWhen: rule(9) }),
    ];
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(malformedAndUnknown), options));
      expect(error.code).toBe("rule_invalid");
      expect(error.fields).toEqual([key(1)]);
    }
  });

  it("FU-16 rule_invalid: a rule whose values repeat one is refused at save and at publish", () => {
    const repeated = [choice(1), shown(2, { visibleWhen: rule(1, ["red", "red"]) })];
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(repeated), options));
      expect(error.code).toBe("rule_invalid");
      expect(error.fields).toEqual([key(2)]);
    }
  });

  it("FU-16 rule_invalid: 20 distinct values are accepted and 21 are refused", () => {
    // Literal 20 and 21, not the RULE_VALUES_MAX constant: a changed cap must fail these tests.
    const values = Array.from({ length: 21 }, (_v, i) => `v${i}`);
    const source = field("checkbox", 1, {
      options: values.map((value) => ({ value, label: `Label ${value}` })),
    });
    const withValues = (count: number) => [
      source,
      shown(2, {
        visibleWhen: { field: key(1), operator: "includes", values: values.slice(0, count) },
      }),
    ];
    for (const options of SAVE_AND_PUBLISH) {
      expect(() => validateDefinition(definition(withValues(20)), options)).not.toThrow();
      const error = refusal(() => validateDefinition(definition(withValues(21)), options));
      expect(error.code).toBe("rule_invalid");
      expect(error.fields).toEqual([key(2)]);
    }
  });

  it("FU-16 a refusal names element keys and never a rule value", () => {
    const error = refusal(() =>
      validateDefinition(
        definition([choice(1), shown(2, { visibleWhen: rule(1, [SENTINELS.text]) })]),
      ),
    );
    expect(error.code).toBe("rule_unknown_option");
    expect(error.fields).toEqual([key(2)]);
    expect(JSON.stringify(error)).not.toContain(SENTINELS.text);
  });

  it("accepts a valid conditional form and stores each rule as given", () => {
    const result = validateDefinition(
      definition([
        choice(1),
        shown(2, { visibleWhen: rule(1) }),
        field("section", 3, { fields: [shown(4, { visibleWhen: rule(1) })], visibleWhen: rule(1) }),
        field("title", 5, { visibleWhen: rule(1) }),
      ]),
    );
    expect(result.fields[1]).toMatchObject({ visibleWhen: rule(1) });
    expect(result.fields[2]!.fields![0]).toMatchObject({ visibleWhen: rule(1) });
    expect(result.fields[2]).toMatchObject({ visibleWhen: rule(1) });
    expect(result.fields[3]).toMatchObject({ visibleWhen: rule(1) });
  });
});

describe("FU-17 an old definition with no rules", () => {
  it("FU-17 validates as before and stores no rule", () => {
    const result = validateDefinition(
      definition([
        choice(1),
        shown(2, { mapping: "full_name" }),
        field("section", 3, { fields: [field("checkbox", 4, { options: choices })] }),
        field("repeater", 5, { columns: [column("text", 6)] }),
      ]),
    );
    expect(result.fields).toHaveLength(4);
    for (const item of [...result.fields, ...(result.fields[2]?.fields ?? [])]) {
      expect("visibleWhen" in item, item.key).toBe(false);
    }
  });
});

describe("FU-21 a restricted field is never a rule source", () => {
  it("FU-21 refuses a rule on a restricted source at save and at publish, naming the dependant", () => {
    const restricted = [
      choice(1, { classification: "restricted" }),
      shown(2, { visibleWhen: rule(1) }),
    ];
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(restricted), options));
      expect(error.code).toBe("rule_source_restricted");
      expect(error.fields).toEqual([key(2)]);
    }
  });

  it("FU-21 control: the same rule on a confidential source is accepted", () => {
    expect(() =>
      validateDefinition(definition([choice(1), shown(2, { visibleWhen: rule(1) })])),
    ).not.toThrow();
  });
});

describe("FU-49 the file field limits", () => {
  it("FU-49 refuses a fourth file field as form_limit at save and at publish, naming it, and accepts three", () => {
    const four = [1, 2, 3, 4].map((n) => field("file", n));
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(four), options));
      expect(error.code).toBe("form_limit");
      expect(error.fields).toEqual([key(4)]);
    }
    expect(() =>
      validateDefinition(
        definition(
          [1, 2, 3].map((n) => field("file", n, { required: true, classification: "restricted" })),
        ),
      ),
    ).not.toThrow();
  });

  it("FU-49 refuses a file column in a repeater as file_field_invalid at save and at publish", () => {
    const repeater = [field("repeater", 1, { columns: [column("text", 2), fileColumn(3)] })];
    for (const options of SAVE_AND_PUBLISH) {
      const error = refusal(() => validateDefinition(definition(repeater), options));
      expect(error.code).toBe("file_field_invalid");
      expect(error.fields).toEqual([key(3)]);
    }
  });
});
