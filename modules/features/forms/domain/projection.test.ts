import { describe, expect, it } from "vitest";

import { definition, field, column, key, SENTINELS } from "./fixtures.js";
import { projectPublicSchema } from "./projection.js";

const options = [{ value: "a", label: "A" }];

const stored = {
  form: {
    slug: "contact",
    title: "Contact Us",
    description: null,
    recipients: [key(90)],
    status: "active",
    id: key(80),
  },
  version: {
    number: 3,
    definition: definition(
      [
        field("title", 1, { layout: { size: 2, align: "center" } }),
        field("section", 2, {
          layout: { columns: 2, tabletColumns: 2, mobileColumns: 1, direction: "row" },
          fields: [
            field("name", 3, {
              required: true,
              classification: "restricted",
              help: "Your name",
              placeholder: "Name",
              width: "half",
            }),
            field("email", 4, { mapping: "email", classification: "confidential" }),
          ],
        }),
        field("date", 5, { dateKind: "date_of_birth" }),
        field("radio", 6, { options }),
        field("text", 7, { maxLength: 40 }),
        field("repeater", 8, {
          columns: [
            column("date", 9, { dateKind: "date_of_birth", required: true }),
            column("dropdown", 10, { options }),
          ],
        }),
      ],
      "Thanks.",
    ),
    settings: { saveContacts: true, confirmationFieldKey: key(4) },
    isMinor: true,
    origins: ["https://parish.example.org"],
  },
};

const ALLOWED_FIELD_KEYS = new Set([
  "key",
  "type",
  "label",
  "help",
  "placeholder",
  "required",
  "width",
  "options",
  "max_length",
  "columns",
  "layout",
  "fields",
]);
const ALLOWED_COLUMN_KEYS = new Set(["key", "type", "label", "required", "options", "max_length"]);

function collectFieldKeys(items: Record<string, unknown>[]): Set<string> {
  const seen = new Set<string>();
  for (const item of items) {
    for (const k of Object.keys(item)) {
      seen.add(k);
    }
    if (Array.isArray(item["fields"])) {
      for (const k of collectFieldKeys(item["fields"] as Record<string, unknown>[])) {
        seen.add(k);
      }
    }
  }
  return seen;
}

describe("projectPublicSchema", () => {
  const schema = projectPublicSchema(stored.form, stored.version);

  it("pin 12: emits exactly the allow-listed keys at the top and on every field", () => {
    expect(Object.keys(schema).sort()).toEqual(
      ["asks_under_18", "confirmation_message", "fields", "form", "version"].sort(),
    );
    expect(Object.keys(schema.form).sort()).toEqual(["description", "slug", "title"]);
    for (const k of collectFieldKeys(schema.fields as never)) {
      expect(ALLOWED_FIELD_KEYS.has(k)).toBe(true);
    }
    const repeater = schema.fields.find((f) => f.key === key(8));
    for (const col of repeater?.columns ?? []) {
      for (const k of Object.keys(col)) {
        expect(ALLOWED_COLUMN_KEYS.has(k)).toBe(true);
      }
    }
  });

  it("carries the public facts of a field and nothing more", () => {
    const section = schema.fields.find((f) => f.key === key(2));
    expect(section).toMatchObject({
      type: "section",
      layout: { columns: 2, tabletColumns: 2, mobileColumns: 1, direction: "row" },
    });
    const name = section?.fields?.[0];
    expect(name).toEqual({
      key: key(3),
      type: "name",
      label: "Question 3",
      help: "Your name",
      placeholder: "Name",
      required: true,
      width: "half",
    });
    expect(schema.fields.find((f) => f.key === key(7))).toMatchObject({ max_length: 40 });
    expect(schema.fields.find((f) => f.key === key(6))?.options).toEqual([
      { value: "a", label: "A" },
    ]);
  });

  it("pin 85: never carries classification, mapping, dateKind, recipients, settings, status, ids, origins or a minor flag", () => {
    const text = JSON.stringify(schema);
    for (const forbidden of [
      "classification",
      "restricted",
      "confidential",
      "mapping",
      "dateKind",
      "date_of_birth",
      "recipients",
      "saveContacts",
      "confirmationFieldKey",
      "status",
      "isMinor",
      "origins",
      "parish.example.org",
      key(80),
      key(90),
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });

  it("states that the form asks the under-18 question and gives the confirmation message and version", () => {
    expect(schema.asks_under_18).toBe(true);
    expect(schema.confirmation_message).toBe("Thanks.");
    expect(schema.version).toBe(3);
    expect(schema.form).toEqual({ slug: "contact", title: "Contact Us", description: null });
  });

  it("omits an absent optional property rather than emitting null or undefined", () => {
    const plain = schema.fields.find((f) => f.key === key(7));
    expect(Object.keys(plain ?? {}).sort()).toEqual(
      ["key", "label", "max_length", "required", "type", "width"].sort(),
    );
  });

  it("never echoes anything outside the allow-list even when the stored field carries an extra property", () => {
    const poisoned = {
      ...stored.version,
      definition: definition([
        { ...field("text", 1), note: SENTINELS.text, classification: "restricted" } as never,
      ]),
    };
    expect(JSON.stringify(projectPublicSchema(stored.form, poisoned))).not.toContain(
      SENTINELS.text,
    );
  });
});
