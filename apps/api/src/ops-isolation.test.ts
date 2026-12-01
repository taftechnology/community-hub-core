import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// A support operator never reads a person (ADR 0017 point 4). No operator route reads people today,
// and this keeps it that way: no source file of the ops surface imports the people or groups
// modules. A support read, when it is built, goes through the same rule as every other reader.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo"]);
const FORBIDDEN_PACKAGES = ["@community-hub/people", "@community-hub/groups"];
// The same modules reached by a relative path instead of the package name.
const FORBIDDEN_PATHS = /(^|\/)(core\/people|features\/groups)(\/|$)/;

function sourceFiles(dir: string, into: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, into);
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
      into.push(full);
    }
  }
  return into;
}

function relative(file: string): string {
  return path.relative(REPO_ROOT, file).split(path.sep).join("/");
}

// The ops surface: the API's ops-* files, the ops app, and any ops* file or folder of a module.
function opsFiles(): string[] {
  const api = sourceFiles(path.join(REPO_ROOT, "apps/api/src"))
    .map(relative)
    .filter((rel) => /^apps\/api\/src\/ops-[^/]+$/.test(rel));
  const app = sourceFiles(path.join(REPO_ROOT, "apps/ops/src")).map(relative);
  const modules = sourceFiles(path.join(REPO_ROOT, "modules"))
    .map(relative)
    .filter((rel) =>
      rel
        .split("/")
        .slice(1)
        .some((segment) => segment.startsWith("ops")),
    );
  return [...api, ...app, ...modules].sort();
}

// Every module specifier a file names: import, export from, import(), require() and import types.
function importedSpecifiers(relPath: string, text: string): string[] {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const take = (node: ts.Node | undefined): void => {
    if (node !== undefined && ts.isStringLiteralLike(node)) {
      found.push(node.text);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      take(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      take(node.arguments[0]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      take(node.argument.literal);
    } else if (ts.isExternalModuleReference(node)) {
      take(node.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function forbiddenImports(relPath: string, text: string): string[] {
  return importedSpecifiers(relPath, text)
    .filter(
      (specifier) =>
        FORBIDDEN_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`)) ||
        FORBIDDEN_PATHS.test(specifier),
    )
    .map((specifier) => `${relPath} imports ${specifier}`);
}

describe("the ops surface and people records (pin 82)", () => {
  it("pin 82: no ops file imports people or groups", () => {
    const files = opsFiles();
    // The scan did read the surface.
    expect(files).toContain("apps/api/src/ops-routes.ts");
    expect(files).toContain("apps/api/src/ops-operator.ts");
    expect(files).toContain("apps/ops/src/main.tsx");
    expect(files.filter((file) => /\.test\.tsx?$/.test(file))).toEqual([]);

    const problems = files.flatMap((file) =>
      forbiddenImports(file, readFileSync(path.join(REPO_ROOT, file), "utf8")),
    );
    expect(problems).toEqual([]);
  });

  describe("the check itself (must-fail fixtures)", () => {
    it("finds every way of importing the people or groups modules", () => {
      for (const text of [
        `import { readPerson } from "@community-hub/people";`,
        `import type { ChildView } from "@community-hub/people";`,
        `import * as groups from "@community-hub/groups";`,
        `export { listMembers } from "@community-hub/groups";`,
        `const people = await import("@community-hub/people");`,
        `const people = require("@community-hub/people");`,
        `type Reader = import("@community-hub/people").ChildView;`,
        `import people = require("@community-hub/people");`,
        `import { x } from "../../../modules/core/people/public/index.js";`,
        `import { x } from "../../../modules/features/groups/public/index.js";`,
        `import "@community-hub/people/anything";`,
      ]) {
        expect(forbiddenImports("apps/api/src/ops-routes.ts", text), text).toHaveLength(1);
      }
    });

    it("accepts other imports, and a name in a comment or a string", () => {
      const text = `
        // @community-hub/people is never imported here
        import { listDirectory } from "@community-hub/tenancy";
        import { x } from "@community-hub/people-shaped";
        export const note = "@community-hub/people";
      `;
      expect(forbiddenImports("apps/api/src/ops-routes.ts", text)).toEqual([]);
    });
  });
});

// The unscoped `app` transaction and the support reset's record function (spec "Support reset",
// step S2). Both are the one door a support operator's reset opens into tenant data, so exactly one
// place in production source may use each: the support reset route's handler. Any other use, a
// second route, an alias, or a name built in a string, is a new door and this check refuses it.
const UNSCOPED_HELPER = "withUnscopedAppTransaction";
const RECORD_FUNCTION = "record_support_factor_reset";
const SUPPORT_RESET_PATTERN = "/v1/ops/second-factor/reset";
const PRODUCTION_ROOTS = ["apps", "modules", "packages"];

type Use = { file: string; route: string | undefined };

// The `pattern` of the route object a node sits in, if it sits in one.
function enclosingRoute(node: ts.Node): string | undefined {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isObjectLiteralExpression(parent)) {
      for (const property of parent.properties) {
        if (
          ts.isPropertyAssignment(property) &&
          ts.isIdentifier(property.name) &&
          property.name.text === "pattern" &&
          ts.isStringLiteralLike(property.initializer)
        ) {
          return property.initializer.text;
        }
      }
    }
  }
  return undefined;
}

// Every place the helper is named other than a re-export or its own declaration, and every call.
function helperUses(relPath: string, text: string): { names: Use[]; calls: Use[] } {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  const names: Use[] = [];
  const calls: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === UNSCOPED_HELPER) {
      const parent = node.parent;
      const declaration = ts.isFunctionDeclaration(parent) && parent.name === node;
      if (!declaration && !ts.isExportSpecifier(parent)) {
        names.push({ file: relPath, route: enclosingRoute(node) });
        if (ts.isCallExpression(parent) && parent.expression === node) {
          calls.push({ file: relPath, route: enclosingRoute(node) });
        }
      }
    } else if (ts.isStringLiteralLike(node) && node.text.includes(UNSCOPED_HELPER)) {
      names.push({ file: relPath, route: enclosingRoute(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { names, calls };
}

// Every string or template that names the record function (SQL text is a template or a string).
function recordFunctionUses(relPath: string, text: string): Use[] {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  const found: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      node.text.includes(RECORD_FUNCTION)
    ) {
      found.push({ file: relPath, route: enclosingRoute(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function productionSource(): { rel: string; text: string }[] {
  return PRODUCTION_ROOTS.flatMap((root) => sourceFiles(path.join(REPO_ROOT, root)))
    .map((file) => ({ rel: relative(file), text: readFileSync(file, "utf8") }))
    .filter(({ text }) => text.includes(UNSCOPED_HELPER) || text.includes(RECORD_FUNCTION));
}

describe("the unscoped app transaction and the record function (pin 40)", () => {
  it("pin 40: only the support reset route's handler uses withUnscopedAppTransaction and record_support_factor_reset", () => {
    const files = productionSource();
    // The scan did read the files that name them.
    expect(files.map((file) => file.rel)).toContain("apps/api/src/ops-routes.ts");
    expect(files.map((file) => file.rel)).toContain("packages/db/src/app-transaction.ts");

    const helper = files.flatMap(({ rel, text }) => helperUses(rel, text).names);
    const helperCalls = files.flatMap(({ rel, text }) => helperUses(rel, text).calls);
    const record = files.flatMap(({ rel, text }) => recordFunctionUses(rel, text));

    // The helper is named in two places of one file: its import and its one call.
    expect([...new Set(helper.map((use) => use.file))]).toEqual(["apps/api/src/ops-routes.ts"]);
    expect(helperCalls).toEqual([
      { file: "apps/api/src/ops-routes.ts", route: SUPPORT_RESET_PATTERN },
    ]);
    expect(record).toEqual([{ file: "apps/api/src/ops-routes.ts", route: SUPPORT_RESET_PATTERN }]);
  });

  describe("the check itself (must-fail fixtures)", () => {
    const route = (pattern: string, body: string): string => `
      export const routes = [{ method: "POST", pattern: "${pattern}", handle: async () => { ${body} } }];
    `;

    it("finds a call in another route, another file, or through an alias or a string", () => {
      const other = helperUses(
        "apps/api/src/ops-routes.ts",
        route("/v1/ops/directory", `await ${UNSCOPED_HELPER}(sql, async () => 1);`),
      );
      expect(other.calls).toEqual([
        { file: "apps/api/src/ops-routes.ts", route: "/v1/ops/directory" },
      ]);

      const aliased = helperUses(
        "apps/api/src/other.ts",
        `import { ${UNSCOPED_HELPER} as run } from "@community-hub/db"; const f = ${UNSCOPED_HELPER}; f();`,
      );
      expect(aliased.names.length).toBeGreaterThanOrEqual(2);
      expect(aliased.names.every((use) => use.file === "apps/api/src/other.ts")).toBe(true);

      const named = helperUses("apps/api/src/other.ts", `db["${UNSCOPED_HELPER}"](sql, fn);`);
      expect(named.names).toHaveLength(1);
    });

    it("finds the record function in a template, a tagged template or a string", () => {
      for (const text of [
        "await tx`select app.record_support_factor_reset(${a}, ${b}, ${c})`;",
        "await tx.unsafe('select app.record_support_factor_reset($1, $2, $3)');",
        'const sql = "select app.record_support_factor_reset(1, 2, 3)";',
        "const sql = `select app.${'x'} record_support_factor_reset`; const t = `a ${1} record_support_factor_reset`;",
      ]) {
        expect(recordFunctionUses("apps/api/src/other.ts", text).length, text).toBeGreaterThan(0);
      }
    });

    it("accepts a re-export, the declaration, and a name in a comment", () => {
      const text = `
        // ${UNSCOPED_HELPER} and ${RECORD_FUNCTION} are named here only in a comment
        export { ${UNSCOPED_HELPER} } from "./app-transaction.js";
        export async function ${UNSCOPED_HELPER}() { return 1; }
      `;
      expect(helperUses("packages/db/src/index.ts", text).names).toEqual([]);
      expect(recordFunctionUses("packages/db/src/index.ts", text)).toEqual([]);
    });
  });
});
