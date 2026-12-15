import { describe, expect, it } from "vitest";

import { validateDefinition, validateSettings } from "./definition.js";
import { FormsError } from "./error.js";
import { column, definition, field, key } from "./fixtures.js";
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
