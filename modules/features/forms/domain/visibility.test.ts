import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type { FormField } from "./field-types.js";
import { visibleKeys } from "./visibility.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));

interface Vector {
  readonly name: string;
  readonly fields: FormField[];
  readonly answers: Record<string, unknown>;
  readonly visible: string[];
}

const vectors = JSON.parse(readFileSync(path.join(DIR, "visibility-vectors.json"), "utf8")) as {
  readonly cases: readonly Vector[];
};

/** The vectors whose name starts with a pin id, so each pin test runs every vector for that pin. */
function vectorsFor(pin: number): Vector[] {
  return vectors.cases.filter((c) => c.name.startsWith(`FU-${pin} `));
}

function run(vector: Vector): string[] {
  const visible = visibleKeys(
    { fields: vector.fields, confirmationMessage: "Thank you." },
    vector.answers,
  );
  return [...visible].sort();
}

describe("visibleKeys: the shared vectors", () => {
  it("FU-8 the rule table: every equals, includes and yes/no vector gives its visible set", () => {
    const cases = vectorsFor(8);
    expect(cases.length).toBeGreaterThanOrEqual(15);
    for (const vector of cases) {
      expect(run(vector), vector.name).toEqual([...vector.visible].sort());
    }
  });

  it("FU-9 propagation: every vector in which a hidden source hides its dependant gives its visible set", () => {
    const cases = vectorsFor(9);
    expect(cases.length).toBeGreaterThanOrEqual(4);
    for (const vector of cases) {
      expect(run(vector), vector.name).toEqual([...vector.visible].sort());
    }
  });

  it("FU-10 sections: every vector in which a section's rule hides what is inside it gives its visible set", () => {
    const cases = vectorsFor(10);
    expect(cases.length).toBeGreaterThanOrEqual(5);
    for (const vector of cases) {
      expect(run(vector), vector.name).toEqual([...vector.visible].sort());
    }
  });
});

describe("visibleKeys: shape", () => {
  it("returns a set of keys, one pass, and never throws on a wrong-typed answer bag", () => {
    const fields = vectors.cases[0]!.fields;
    expect(() => visibleKeys({ fields, confirmationMessage: "x" }, null as never)).not.toThrow();
    expect(() => visibleKeys({ fields, confirmationMessage: "x" }, "nope" as never)).not.toThrow();
  });
});

describe("visibility.ts is pure", () => {
  it("has only type imports and transpiles to no import and no require", () => {
    const source = readFileSync(path.join(DIR, "visibility.ts"), "utf8");
    const imports = [...source.matchAll(/^\s*import\s[^;]*;/gm)].map((m) => m[0].trim());
    expect(imports.length).toBeGreaterThan(0);
    for (const statement of imports) {
      expect(statement, statement).toMatch(/^import type\s/);
    }
    const output = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    expect(output).not.toMatch(/^\s*import\s/m);
    expect(output).not.toMatch(/\brequire\s*\(/);
  });

  it("keeps the vectors out of the shipped package: the package ships dist only and the file is not under dist", () => {
    const pkg = JSON.parse(readFileSync(path.join(DIR, "..", "package.json"), "utf8")) as {
      files: string[];
      exports: Record<string, { import: string }>;
    };
    expect(pkg.files).toEqual(["dist"]);
    expect(pkg.exports["./visibility"]?.import).toBe("./dist/domain/visibility.js");
    expect(
      path.relative(path.join(DIR, ".."), path.join(DIR, "visibility-vectors.json")),
    ).not.toMatch(/^dist/);
  });
});
