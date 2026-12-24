import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// The first-owner step marks the new owner for a set-up code (ADR 0024 points 8 and 10) and takes
// the organisation's first owner grant. Only provision-owner and the ops create route may reach it,
// and the route only inside its new-organisation branch: this test pins the importers and the call
// sites, not only the imports.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo"]);
const PRODUCTION_ROOTS = ["apps", "modules", "packages"];

const FIRST_OWNER_FILE = "apps/api/src/first-owner.ts";
const PROVISION_OWNER_FILE = "apps/api/src/provision-owner.ts";
const OPS_COMMUNITY_ROUTES_FILE = "apps/api/src/ops-community-routes.ts";
const CREATE_ROUTE = "/v1/ops/communities/create";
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

// True when the node sits in the `then` branch of an `if ("new" in <...>organisation)`. An else
// branch, the code after the if, or any other condition does not count.
function inNewOrganisationBranch(node: ts.Node): boolean {
  for (
    let child = node, parent = node.parent;
    parent !== undefined;
    child = parent, parent = parent.parent
  ) {
    if (
      ts.isIfStatement(parent) &&
      parent.thenStatement === child &&
      /^"new"\s+in\s+[\w.]*organisation$/.test(parent.expression.getText())
    ) {
      return true;
    }
  }
  return false;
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
type CallSite = { file: string; route: string | undefined; newBranch: boolean };

function callSites(files: SourceFile[]): CallSite[] {
  const sites: CallSite[] = [];
  for (const { rel, text } of files) {
    if (rel === FIRST_OWNER_FILE || !text.includes(BOOTSTRAP)) {
      continue;
    }
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, kind);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        if (node.expression.text === BOOTSTRAP) {
          sites.push({
            file: rel,
            route: enclosingRoute(node),
            newBranch: inNewOrganisationBranch(node),
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

describe("the first-owner step has fixed callers", () => {
  // It parses every production file: a second alone, but over the default 5 on a busy machine.
  it("is imported only by provision-owner and the ops create route", { timeout: 30_000 }, () => {
    const files = productionSources();
    // The scan did read the step and its callers.
    expect(files.map(({ rel }) => rel)).toContain(FIRST_OWNER_FILE);
    expect(files.map(({ rel }) => rel)).toContain(PROVISION_OWNER_FILE);
    expect(files.map(({ rel }) => rel)).toContain(OPS_COMMUNITY_ROUTES_FILE);
    expect(importers(files)).toEqual([OPS_COMMUNITY_ROUTES_FILE, PROVISION_OWNER_FILE]);
  });

  it("is called by provision-owner outside any route, and by the create route alone, in its new-organisation branch", () => {
    expect(callSites(productionSources())).toEqual([
      { file: OPS_COMMUNITY_ROUTES_FILE, route: CREATE_ROUTE, newBranch: true },
      { file: PROVISION_OWNER_FILE, route: undefined, newBranch: false },
    ]);
  });

  describe("the scan catches the ways round it", () => {
    const base: SourceFile[] = [
      { rel: PROVISION_OWNER_FILE, text: `import "./first-owner.js";` },
      { rel: OPS_COMMUNITY_ROUTES_FILE, text: `import "./first-owner.js";` },
    ];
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
        expect(importers(files)).toEqual([
          OPS_COMMUNITY_ROUTES_FILE,
          PROVISION_OWNER_FILE,
          "apps/api/src/third.ts",
        ]);
      });
    }

    it("flags a call in a route", () => {
      const route = `export const routes = [{ pattern: "/v1/ops/x", handle: async () => { await bootstrapFirstOwner(d, i); } }];`;
      expect(callSites([{ rel: "apps/api/src/ops-routes.ts", text: route }])).toEqual([
        { file: "apps/api/src/ops-routes.ts", route: "/v1/ops/x", newBranch: false },
      ]);
    });

    it("tells the new-organisation branch from an else branch, a call after the if, and another condition", () => {
      const routeWith = (body: string): string =>
        `export const routes = [{ pattern: "${CREATE_ROUTE}", handle: async (body) => { ${body} } }];`;
      const siteFor = (body: string): CallSite[] =>
        callSites([{ rel: OPS_COMMUNITY_ROUTES_FILE, text: routeWith(body) }]);
      const call = "await bootstrapFirstOwner(d, i);";

      expect(siteFor(`if ("new" in body.organisation) { ${call} }`)).toEqual([
        { file: OPS_COMMUNITY_ROUTES_FILE, route: CREATE_ROUTE, newBranch: true },
      ]);
      for (const text of [
        `if ("new" in body.organisation) { a(); } else { ${call} }`,
        `if ("new" in body.organisation) { a(); } ${call}`,
        `${call}`,
        `if ("existingId" in body.organisation) { ${call} }`,
        `if (other) { ${call} }`,
        `if (!("new" in body.organisation)) { ${call} }`,
      ]) {
        expect(siteFor(text), text).toEqual([
          { file: OPS_COMMUNITY_ROUTES_FILE, route: CREATE_ROUTE, newBranch: false },
        ]);
      }
    });
  });
});
