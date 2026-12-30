import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Static checks over the repository's own source files (not tests, not dist). The functions that
// return a family's field keys may be imported, re-exported or defined only in the files listed
// below, so a new caller cannot open or re-seal a child's fields by accident.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCAN_ROOTS = ["apps", "modules", "packages"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo", "drizzle"]);

const KEY_FUNCTIONS = new Set(["householdFieldKeys", "derivePersonFieldKeys"]);

// The files allowed to name a key function, with the reason. A task that adds a caller adds its
// file here, in the same commit.
const KEY_ALLOW_LIST: Record<string, string> = {
  "modules/core/people/infrastructure/person-keys.ts": "defines derivePersonFieldKeys",
  "modules/core/people/infrastructure/household.ts": "defines householdFieldKeys",
  "modules/core/people/infrastructure/label-check.ts":
    "the family label check reads children's names",
  "modules/core/people/infrastructure/life-event.ts": "a child's and a family's own life events",
  "modules/core/people/infrastructure/life-event-delete.ts":
    "the hidden life events of a family and its adults",
  "modules/core/people/infrastructure/minor-field.ts": "the one View of a child's field",
  "modules/core/people/infrastructure/emergency-contacts.ts": "a family's emergency contacts",
  "modules/core/people/infrastructure/household-list.ts": "the family list's child labels",
  "modules/core/people/infrastructure/pastoral-notes.ts": "a family's pastoral notes",
  "modules/core/people/infrastructure/person.ts": "an adult or a child is created and read",
  "modules/core/people/infrastructure/update-person.ts": "an adult is edited",
  "modules/core/people/infrastructure/minor-update.ts": "a child is edited",
  "modules/core/people/infrastructure/minor-move.ts": "a child moves to another family",
  "modules/core/people/infrastructure/guardian-children.ts":
    "a guardian's own children are listed, and one is removed (ADR 0045)",
};

// The modules that define a key function. A namespace or dynamic import of one counts as a use.
const KEY_MODULE = /(^|\/)(person-keys|household)(\.js|\.ts)?$/;

type Violation = string;

// Returns the problems in one source file, and whether the file names a key function at all.
// `relPath` is the repository-relative path.
export function auditKeyUses(
  relPath: string,
  text: string,
  allowed: Record<string, string> = KEY_ALLOW_LIST,
): { problems: Violation[]; names: boolean } {
  const problems: Violation[] = [];
  const mentionsName = [...KEY_FUNCTIONS].some((name) => text.includes(name));
  const mentionsModule = text.includes("person-keys") || text.includes("household");
  if (!mentionsName && !mentionsModule) {
    return { problems, names: false };
  }
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  let names = false;

  const flag = (node: ts.Node, what: string): void => {
    names = true;
    if (relPath in allowed) {
      return;
    }
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    problems.push(`${relPath}:${line}: ${what}; only the listed files may use a family key`);
  };

  const visit = (node: ts.Node): void => {
    // An import, a re-export or a definition of the name, under any local alias.
    if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
      const imported = (node.propertyName ?? node.name).text;
      if (KEY_FUNCTIONS.has(imported)) {
        flag(node, `names ${imported}`);
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      if (KEY_FUNCTIONS.has(node.name.text)) {
        flag(node, `defines ${node.name.text}`);
      }
    }
    // A namespace import of a module that defines a key function, so its members can be reached.
    if (
      ts.isImportDeclaration(node) &&
      node.importClause?.namedBindings !== undefined &&
      ts.isNamespaceImport(node.importClause.namedBindings) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      KEY_MODULE.test(node.moduleSpecifier.text)
    ) {
      flag(node, "imports a module that defines a family key as a namespace");
    }
    // A dynamic import of such a module.
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] !== undefined &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      KEY_MODULE.test(node.arguments[0].text)
    ) {
      flag(node, "dynamically imports a module that defines a family key");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { problems, names };
}

function sourceFiles(dir: string, into: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, into);
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.(test|spec)\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith(".d.ts")
    ) {
      into.push(full);
    }
  }
  return into;
}

describe("family key functions: who may name them (static)", () => {
  it("only the listed files import, re-export or define householdFieldKeys or derivePersonFieldKeys", () => {
    const problems: Violation[] = [];
    const naming: string[] = [];
    for (const root of SCAN_ROOTS) {
      for (const file of sourceFiles(path.join(REPO_ROOT, root))) {
        const rel = path.relative(REPO_ROOT, file).split(path.sep).join("/");
        const result = auditKeyUses(rel, readFileSync(file, "utf8"));
        problems.push(...result.problems);
        if (result.names) {
          naming.push(rel);
        }
      }
    }
    expect(problems).toEqual([]);
    // A listed file that no longer names a key function is a stale entry: remove it.
    const stale = Object.keys(KEY_ALLOW_LIST).filter((rel) => !naming.includes(rel));
    expect(stale).toEqual([]);
  });

  describe("the check itself (must-fail fixtures)", () => {
    const UNLISTED = "modules/core/people/infrastructure/other.ts";

    it("refuses an import of a key function from an unlisted file", () => {
      const result = auditKeyUses(
        UNLISTED,
        `import { derivePersonFieldKeys } from "./person-keys.js";`,
      );
      expect(result.problems).toHaveLength(1);
      expect(result.names).toBe(true);
    });

    it("refuses an aliased import, a re-export and a definition of a key function", () => {
      for (const text of [
        `import { householdFieldKeys as keys } from "./household.js";`,
        `export { derivePersonFieldKeys } from "./person-keys.js";`,
        `export { derivePersonFieldKeys as k } from "./person-keys.js";`,
        `export async function householdFieldKeys() { return null; }`,
      ]) {
        const result = auditKeyUses(UNLISTED, text);
        expect(result.problems.length, text).toBeGreaterThan(0);
      }
    });

    it("refuses a namespace import and a dynamic import of a defining module", () => {
      for (const text of [
        `import * as keys from "./person-keys.js";`,
        `const keys = await import("./household.js");`,
      ]) {
        const result = auditKeyUses(UNLISTED, text);
        expect(result.problems.length, text).toBeGreaterThan(0);
      }
    });

    it("accepts a listed file, and a file that does not name a key function", () => {
      const listed = auditKeyUses(
        "modules/core/people/infrastructure/minor-move.ts",
        `import { derivePersonFieldKeys } from "./person-keys.js";`,
      );
      expect(listed.problems).toEqual([]);
      expect(listed.names).toBe(true);
      const none = auditKeyUses("apps/api/src/other.ts", `export const x = 1;`);
      expect(none.problems).toEqual([]);
      expect(none.names).toBe(false);
    });
  });
});

describe("minor move imports (static)", () => {
  it("minor-move.ts does not import minor-field.js", () => {
    const text = readFileSync(
      path.join(REPO_ROOT, "modules/core/people/infrastructure/minor-move.ts"),
      "utf8",
    );
    expect(text).not.toMatch(/from\s+["'][^"']*minor-field(\.js|\.ts)?["']/);
  });
});
