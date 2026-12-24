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

// The unscoped `app` transaction and the two functions it opens a door to. Each is the one door into
// tenant data from a place that has no organisation in scope, so exactly the places named below may
// use it in production source. Any other use, another route, an alias, or a name built in a string,
// is a new door and this check refuses it.
//
// - The support reset's record function (spec "Support reset", step S2): the support reset route's
//   handler only.
// - The memberships function `app.user_role_communities` (ADR 0026): `listUserCommunities`, called
//   from the memberships route's handler only. That route is the second place that opens
//   `withUnscopedAppTransaction`, which loosens this check by exactly that one route.
// - The support inbox (ADR 0032): `apps/api/src/ops-support-routes.ts` opens it once, in its own
//   `unscoped` helper, for the three metadata reads that return no ciphertext.
const UNSCOPED_HELPER = "withUnscopedAppTransaction";
const RECORD_FUNCTION = "record_support_factor_reset";
const SUPPORT_RESET_PATTERN = "/v1/ops/second-factor/reset";
const MEMBERSHIPS_READER = "listUserCommunities";
const MEMBERSHIPS_FUNCTION = "user_role_communities";
const MEMBERSHIPS_PATTERN = "/v1/access/communities/list";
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

// Every place the identifier `name` is used other than a re-export or its own declaration, and every
// call of it.
function helperUses(relPath: string, text: string, name: string): { names: Use[]; calls: Use[] } {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  const names: Use[] = [];
  const calls: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === name) {
      const parent = node.parent;
      const declaration = ts.isFunctionDeclaration(parent) && parent.name === node;
      if (!declaration && !ts.isExportSpecifier(parent)) {
        names.push({ file: relPath, route: enclosingRoute(node) });
        if (ts.isCallExpression(parent) && parent.expression === node) {
          calls.push({ file: relPath, route: enclosingRoute(node) });
        }
      }
    } else if (ts.isStringLiteralLike(node) && node.text.includes(name)) {
      names.push({ file: relPath, route: enclosingRoute(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { names, calls };
}

// Every string or template that names the SQL function `name` (SQL text is a template or a string).
function recordFunctionUses(relPath: string, text: string, name: string): Use[] {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);
  const found: Use[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)) &&
      node.text.includes(name)
    ) {
      found.push({ file: relPath, route: enclosingRoute(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

// The production files that name any of `names`.
function productionSource(names: readonly string[]): { rel: string; text: string }[] {
  return PRODUCTION_ROOTS.flatMap((root) => sourceFiles(path.join(REPO_ROOT, root)))
    .map((file) => ({ rel: relative(file), text: readFileSync(file, "utf8") }))
    .filter(({ text }) => names.some((name) => text.includes(name)));
}

const SEARCHED = [UNSCOPED_HELPER, RECORD_FUNCTION, MEMBERSHIPS_READER, MEMBERSHIPS_FUNCTION];

describe("the unscoped app transaction and the record function (pin 40)", () => {
  it("pin 40: only the support reset, the memberships route, the support metadata reads, the App Registry directory, the two senders' queue and the newsletter use withUnscopedAppTransaction, and only the support reset uses record_support_factor_reset", () => {
    const files = productionSource(SEARCHED);
    // The scan did read the files that name them.
    expect(files.map((file) => file.rel)).toContain("apps/api/src/ops-routes.ts");
    expect(files.map((file) => file.rel)).toContain("apps/api/src/access-routes.ts");
    expect(files.map((file) => file.rel)).toContain("packages/db/src/app-transaction.ts");

    const helper = files.flatMap(({ rel, text }) => helperUses(rel, text, UNSCOPED_HELPER).names);
    const helperCalls = files.flatMap(
      ({ rel, text }) => helperUses(rel, text, UNSCOPED_HELPER).calls,
    );
    const record = files.flatMap(({ rel, text }) => recordFunctionUses(rel, text, RECORD_FUNCTION));

    // The helper is named in six files. Two name it by its import and its one call, inside a
    // route. The ops support routes file names it by its import, its type and its one call, which
    // is the file's `unscoped` helper (the inbox, find and locate metadata reads, ADR 0032). The
    // directory reader names it by its import, its type and its one call, which reads the title,
    // description and logo key of live-listed communities through a definer function (ADR 0038). The
    // queue the two senders share names it by its import, its type and its one call, which is the
    // file's `unscoped` helper (claiming due messages and notifications, purging old rows and
    // resolving an unsubscribe link's token to ids, ADR 0046 and 0048). The newsletter names it by
    // its import and its one call, which resolves a confirmation link's token to ids (ADR 0047).
    expect([...new Set(helper.map((use) => use.file))].sort()).toEqual([
      "apps/api/src/access-routes.ts",
      "apps/api/src/app-directory.ts",
      "apps/api/src/ops-routes.ts",
      "apps/api/src/ops-support-routes.ts",
      "modules/features/communications/infrastructure/lease.ts",
      "modules/features/communications/infrastructure/newsletter.ts",
    ]);
    expect([...helperCalls].sort((a, b) => a.file.localeCompare(b.file))).toEqual([
      { file: "apps/api/src/access-routes.ts", route: MEMBERSHIPS_PATTERN },
      { file: "apps/api/src/app-directory.ts", route: undefined },
      { file: "apps/api/src/ops-routes.ts", route: SUPPORT_RESET_PATTERN },
      { file: "apps/api/src/ops-support-routes.ts", route: undefined },
      { file: "modules/features/communications/infrastructure/lease.ts", route: undefined },
      { file: "modules/features/communications/infrastructure/newsletter.ts", route: undefined },
    ]);
    expect(record).toEqual([{ file: "apps/api/src/ops-routes.ts", route: SUPPORT_RESET_PATTERN }]);
  });

  it("b2 pin 26: only the memberships route's handler calls listUserCommunities, and only its module names user_role_communities", () => {
    const files = productionSource(SEARCHED);
    expect(files.map((file) => file.rel)).toContain("apps/api/src/access-routes.ts");
    expect(files.map((file) => file.rel)).toContain(
      "modules/core/access/infrastructure/user-communities.ts",
    );

    const reader = files.flatMap(({ rel, text }) => helperUses(rel, text, MEMBERSHIPS_READER));
    const sql = files.flatMap(({ rel, text }) =>
      recordFunctionUses(rel, text, MEMBERSHIPS_FUNCTION),
    );

    // One call, in the memberships route's handler. The reader is named in that file twice: its
    // import and its one call. Its declaration and its re-exports are not counted.
    expect(reader.flatMap((use) => use.calls)).toEqual([
      { file: "apps/api/src/access-routes.ts", route: MEMBERSHIPS_PATTERN },
    ]);
    expect([...new Set(reader.flatMap((use) => use.names).map((use) => use.file))]).toEqual([
      "apps/api/src/access-routes.ts",
    ]);
    // The SQL function is named once, in the module file that runs it. That file has no route
    // object (the route's handler passes the transaction in), so its route is `undefined`.
    expect(sql).toEqual([
      { file: "modules/core/access/infrastructure/user-communities.ts", route: undefined },
    ]);
  });

  describe("the check itself (must-fail fixtures)", () => {
    const route = (pattern: string, body: string): string => `
      export const routes = [{ method: "POST", pattern: "${pattern}", handle: async () => { ${body} } }];
    `;

    it("finds a call in another route, another file, or through an alias or a string", () => {
      const other = helperUses(
        "apps/api/src/ops-routes.ts",
        route("/v1/ops/directory", `await ${UNSCOPED_HELPER}(sql, async () => 1);`),
        UNSCOPED_HELPER,
      );
      expect(other.calls).toEqual([
        { file: "apps/api/src/ops-routes.ts", route: "/v1/ops/directory" },
      ]);

      const aliased = helperUses(
        "apps/api/src/other.ts",
        `import { ${UNSCOPED_HELPER} as run } from "@community-hub/db"; const f = ${UNSCOPED_HELPER}; f();`,
        UNSCOPED_HELPER,
      );
      expect(aliased.names.length).toBeGreaterThanOrEqual(2);
      expect(aliased.names.every((use) => use.file === "apps/api/src/other.ts")).toBe(true);

      const named = helperUses(
        "apps/api/src/other.ts",
        `db["${UNSCOPED_HELPER}"](sql, fn);`,
        UNSCOPED_HELPER,
      );
      expect(named.names).toHaveLength(1);
    });

    it("finds the memberships reader called from another route, and its SQL name in a string", () => {
      const other = helperUses(
        "apps/api/src/access-routes.ts",
        route("/v1/access/users/list", `await ${MEMBERSHIPS_READER}(sql, userId);`),
        MEMBERSHIPS_READER,
      );
      expect(other.calls).toEqual([
        { file: "apps/api/src/access-routes.ts", route: "/v1/access/users/list" },
      ]);
      expect(
        recordFunctionUses(
          "apps/api/src/other.ts",
          "await tx`select * from app.user_role_communities(${id}::uuid)`;",
          MEMBERSHIPS_FUNCTION,
        ),
      ).toEqual([{ file: "apps/api/src/other.ts", route: undefined }]);
    });

    it("finds the record function in a template, a tagged template or a string", () => {
      for (const text of [
        "await tx`select app.record_support_factor_reset(${a}, ${b}, ${c})`;",
        "await tx.unsafe('select app.record_support_factor_reset($1, $2, $3)');",
        'const sql = "select app.record_support_factor_reset(1, 2, 3)";',
        "const sql = `select app.${'x'} record_support_factor_reset`; const t = `a ${1} record_support_factor_reset`;",
      ]) {
        expect(
          recordFunctionUses("apps/api/src/other.ts", text, RECORD_FUNCTION).length,
          text,
        ).toBeGreaterThan(0);
      }
    });

    it("accepts a re-export, the declaration, and a name in a comment", () => {
      const text = `
        // ${UNSCOPED_HELPER} and ${RECORD_FUNCTION} are named here only in a comment
        export { ${UNSCOPED_HELPER} } from "./app-transaction.js";
        export async function ${UNSCOPED_HELPER}() { return 1; }
      `;
      expect(helperUses("packages/db/src/index.ts", text, UNSCOPED_HELPER).names).toEqual([]);
      expect(recordFunctionUses("packages/db/src/index.ts", text, RECORD_FUNCTION)).toEqual([]);
    });
  });
});
