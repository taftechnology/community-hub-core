import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// One evaluator (forms spec B, pin 19). The admin imports only the pure visibility entry of the forms
// module, the preview is the one place that imports it, and the operator literals live only in the
// two files that hold the contract types and the rule labels.

const SRC = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));
const PREVIEW = "form-preview.tsx";
const ALLOWED_OPERATOR_FILES = new Set(["forms-api.ts", "rule-labels.ts"]);
// The only files that may name RULE_OPERATORS: the contract types, the labels, and the rule checks
// (ruleOperatorFor). Any other file that reads it is a second place that decides a rule's operator.
const OPERATOR_CONSUMERS = new Set(["forms-api.ts", "rule-labels.ts", "form-rules.ts"]);
const VISIBILITY = "@community-hub/forms/visibility";

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      return sourceFiles(full);
    }
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

const isTest = (file: string) => /\.test\.tsx?$/.test(file);
const read = (file: string) => readFileSync(file, "utf8");

describe("the admin imports one evaluator (pin 19)", () => {
  it("FU-19 the preview imports visibleKeys from @community-hub/forms/visibility and defines no evaluator of its own", () => {
    const source = read(path.join(SRC, PREVIEW));
    expect(source).toMatch(
      new RegExp(`import\\s*\\{[^}]*\\bvisibleKeys\\b[^}]*\\}\\s*from\\s*"${VISIBILITY}"`),
    );
    expect(source).not.toMatch(/\bfunction\s+(visibleKeys|sourceMatches)\b/);
    expect(source).not.toMatch(/\b(const|let)\s+visibleKeys\b/);
  });

  it("FU-19 no other @community-hub/forms specifier appears in apps/admin/src", () => {
    const specifiers = sourceFiles(SRC)
      .filter((file) => path.basename(file) !== SELF)
      .flatMap((file) =>
        [...read(file).matchAll(/["'](@community-hub\/forms[^"'\n]*)["']/g)].map((m) => ({
          file: path.relative(SRC, file),
          specifier: m[1]!,
        })),
      );
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((item) => item.specifier !== VISIBILITY)).toEqual([]);
  });

  it("FU-19 no source file in apps/admin/src outside the allow-list spells the operator literals", () => {
    const hits = sourceFiles(SRC)
      .filter((file) => !isTest(file) && !ALLOWED_OPERATOR_FILES.has(path.basename(file)))
      .flatMap((file) =>
        [...read(file).matchAll(/(["'`])(equals|includes)\1/g)].map((m) => ({
          file: path.relative(SRC, file),
          literal: m[0],
        })),
      );
    expect(hits).toEqual([]);
  });

  it("FU-19 RULE_OPERATORS is read only in the files that hold the contract types, the labels and the rule checks", () => {
    const hits = sourceFiles(SRC)
      .filter((file) => !isTest(file) && !OPERATOR_CONSUMERS.has(path.basename(file)))
      .filter((file) => /\bRULE_OPERATORS\b/.test(read(file)))
      .map((file) => path.relative(SRC, file));
    expect(hits).toEqual([]);
  });

  it("FU-19 no non-test source in apps/admin/src names the forms module by a path into modules/features/forms", () => {
    const hits = sourceFiles(SRC)
      .filter((file) => !isTest(file) && path.basename(file) !== SELF)
      .flatMap((file) =>
        [...read(file).matchAll(/["'`]([^"'`\n]*modules\/features\/forms[^"'`\n]*)["'`]/g)].map(
          (m) => ({ file: path.relative(SRC, file), specifier: m[1]! }),
        ),
      );
    expect(hits).toEqual([]);
  });
});

describe("the admin takes only the pure email words from the commerce module", () => {
  it("imports @community-hub/commerce/emails and nothing else of it", () => {
    const specifiers = sourceFiles(SRC)
      .filter((file) => !isTest(file))
      .flatMap((file) =>
        [...read(file).matchAll(/["'](@community-hub\/commerce[^"'\n]*)["']/g)].map((m) => m[1]!),
      );
    expect([...new Set(specifiers)]).toEqual(["@community-hub/commerce/emails"]);
  });
});
