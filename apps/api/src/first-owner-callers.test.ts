import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The first-owner step marks the new owner for a set-up code (ADR 0024 points 8 and 10) and takes
// the organisation's first owner grant. Only provision-owner (and, from task 6, the ops create
// route) may reach it: this test pins the importers and the call sites, not only the imports.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo"]);
const PRODUCTION_ROOTS = ["apps", "modules", "packages"];

const FIRST_OWNER_FILE = "apps/api/src/first-owner.ts";
const PROVISION_OWNER_FILE = "apps/api/src/provision-owner.ts";
const BOOTSTRAP = "bootstrapFirstOwner";
// A module specifier naming first-owner, by relative path or by any alias ending in it.
const FIRST_OWNER_SPECIFIER = /(^|\/)first-owner(\.js|\.ts)?$/;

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

type SourceFile = { rel: string; text: string };

function productionSources(): SourceFile[] {
  return PRODUCTION_ROOTS.flatMap((root) => sourceFiles(path.join(REPO_ROOT, root))).map(
    (file) => ({ rel: relative(file), text: readFileSync(file, "utf8") }),
  );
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

/** Files that import, dynamically import or re-export first-owner, other than first-owner itself. */
function importers(files: SourceFile[]): string[] {
  return files
    .filter(
      ({ rel, text }) =>
        rel !== FIRST_OWNER_FILE &&
        importedSpecifiers(rel, text).some((specifier) => FIRST_OWNER_SPECIFIER.test(specifier)),
    )
    .map(({ rel }) => rel)
    .sort();
}

/** Every call of bootstrapFirstOwner outside first-owner itself, with the route it sits in. */
function callSites(files: SourceFile[]): { file: string; route: string | undefined }[] {
  const sites: { file: string; route: string | undefined }[] = [];
  for (const { rel, text } of files) {
    if (rel === FIRST_OWNER_FILE || !text.includes(BOOTSTRAP)) {
      continue;
    }
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === BOOTSTRAP) {
          sites.push({ file: rel, route: enclosingRoute(node) });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

describe("the first-owner step has fixed callers", () => {
  it("is imported only by provision-owner", () => {
    const files = productionSources();
    // The scan did read the step and its caller.
    expect(files.map(({ rel }) => rel)).toContain(FIRST_OWNER_FILE);
    expect(files.map(({ rel }) => rel)).toContain(PROVISION_OWNER_FILE);
    expect(importers(files)).toEqual([PROVISION_OWNER_FILE]);
  });

  it("is called only by provision-owner, outside any route", () => {
    expect(callSites(productionSources())).toEqual([
      { file: PROVISION_OWNER_FILE, route: undefined },
    ]);
  });

  describe("the scan catches the ways round it", () => {
    const base: SourceFile[] = [{ rel: PROVISION_OWNER_FILE, text: `import "./first-owner.js";` }];
    const cases: Record<string, string> = {
      "a static import": `import { bootstrapFirstOwner } from "./first-owner.js";`,
      "a dynamic import": `const m = await import("./first-owner.js");`,
      "a re-export": `export { bootstrapFirstOwner } from "./first-owner.js";`,
      "a star re-export": `export * from "./first-owner.js";`,
      "a require": `const m = require("./first-owner");`,
    };
    for (const [name, text] of Object.entries(cases)) {
      it(`flags ${name} from a third file`, () => {
        const files = [...base, { rel: "apps/api/src/third.ts", text }];
        expect(importers(files)).toEqual([PROVISION_OWNER_FILE, "apps/api/src/third.ts"]);
      });
    }

    it("flags a call in a route", () => {
      const route = `export const routes = [{ pattern: "/v1/ops/x", handle: async () => { await bootstrapFirstOwner(d, i); } }];`;
      expect(callSites([{ rel: "apps/api/src/ops-routes.ts", text: route }])).toEqual([
        { file: "apps/api/src/ops-routes.ts", route: "/v1/ops/x" },
      ]);
    });
  });
});
