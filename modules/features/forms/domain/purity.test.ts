import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { validateDefinition } from "./definition.js";
import { validateSubmission } from "./answers.js";
import { FormsError } from "./error.js";
import { NOW, SENTINELS, column, definition, field, key } from "./fixtures.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));

function sources(): { name: string; text: string }[] {
  return readdirSync(DIR)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "fixtures.ts")
    .map((name) => ({ name, text: readFileSync(path.join(DIR, name), "utf8") }));
}

describe("domain purity", () => {
  it("reads no clock, no randomness, no environment and imports no framework, database, crypto or other module", () => {
    for (const { name, text } of sources()) {
      expect(text, name).not.toMatch(
        /Date\.now\(|new Date\(\)|Math\.random|process\.env|crypto\.random/,
      );
      const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1] ?? "");
      for (const spec of imports) {
        const ok = spec.startsWith("./") || spec === "@community-hub/kernel/csv";
        expect(ok, `${name} imports ${spec}`).toBe(true);
      }
    }
  });
});

describe("sentinel sweep", () => {
  const options = [{ value: "a", label: "A" }];
  const def = definition([
    field("name", 1, { required: true }),
    field("text", 2),
    field("email", 3),
    field("phone", 4),
    field("textarea", 5),
    field("date", 6, { dateKind: "date_of_birth" }),
    field("dropdown", 7, { options }),
    field("radio", 8, { options }),
    field("checkbox", 9, { options }),
    field("consent", 10, { required: true }),
    field("repeater", 11, {
      columns: [column("text", 12), column("date", 13, { dateKind: "date_of_birth" })],
    }),
  ]);

  it("no error text, message, stack or field list holds a sentinel, whichever field fails", () => {
    const hostile = {
      [key(1)]: { first: SENTINELS.first, last: SENTINELS.last, extra: SENTINELS.text },
      [key(2)]: { nested: SENTINELS.text },
      [key(3)]: SENTINELS.email,
      [key(4)]: SENTINELS.phone + SENTINELS.first,
      [key(5)]: 42,
      [key(6)]: SENTINELS.address,
      [key(7)]: SENTINELS.text,
      [key(8)]: SENTINELS.email,
      [key(9)]: [SENTINELS.first, SENTINELS.first],
      [key(10)]: SENTINELS.last,
      [key(11)]: [
        { [key(12)]: SENTINELS.text, [key(13)]: SENTINELS.address, [SENTINELS.email]: 1 },
      ],
      [SENTINELS.address]: SENTINELS.last,
      [SENTINELS.phone]: SENTINELS.first,
    };
    let caught: unknown;
    try {
      validateSubmission(def, { under18: SENTINELS.first, answers: hostile }, NOW);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FormsError);
    const error = caught as FormsError;
    const everything = [
      error.message,
      error.stack ?? "",
      JSON.stringify(error),
      JSON.stringify(error.fields),
      error.code,
      String(error),
    ].join("\n");
    for (const value of Object.values(SENTINELS)) {
      expect(everything).not.toContain(value);
    }
  });

  it("no definition error holds a sentinel label, option, key or message", () => {
    const hostile = {
      fields: [
        { key: SENTINELS.email, type: "text", label: SENTINELS.first },
        field("radio", 1, {
          label: SENTINELS.last,
          options: [
            { value: SENTINELS.phone, label: SENTINELS.text },
            { value: SENTINELS.phone, label: SENTINELS.address },
          ],
        }),
        field("date", 2, { label: SENTINELS.address }),
      ],
      confirmationMessage: SENTINELS.text.repeat(40),
    };
    let caught: unknown;
    try {
      validateDefinition(hostile);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(FormsError);
    const error = caught as FormsError;
    const everything = [error.message, error.stack ?? "", JSON.stringify(error)].join("\n");
    for (const value of Object.values(SENTINELS)) {
      expect(everything).not.toContain(value);
    }
  });
});
