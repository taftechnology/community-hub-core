import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo"]);
const PRODUCTION_ROOTS = ["apps", "modules", "packages"];

const MARK_TX_HELPER = "markUserForSetupCodeInTx";
const REQUIRE_SETUP_CODE = "requireSetupCode";
const FIND_OR_CREATE_USER = "findOrCreateUserByEmail";
const SETUP_CODE_REQUIRED_OPT = "setupCodeRequired";
const SUPPORT_RESET_S3 = "runSupportResetS3";
const MARK_FOR_SETUP_CODE_OPT = "markForSetupCode";
const SETUP_CODE_REQUIRED_AT_COL = "setup_code_required_at";

const FIRST_OWNER_FILE = "apps/api/src/first-owner.ts";
const OPS_ROUTES_FILE = "apps/api/src/ops-routes.ts";
const SUPPORT_RESET_PATTERN = "/v1/ops/second-factor/reset";
const IDENTITY_SETUP_CODE_FILE = "modules/core/identity/infrastructure/setup-code.ts";
const IDENTITY_RESET_FILE = "modules/core/identity/infrastructure/second-factor-reset.ts";
const IDENTITY_EMAIL_LOOKUP_FILE = "modules/core/identity/infrastructure/email-lookup.ts";
const IDENTITY_PUBLIC_FILE = "modules/core/identity/public/index.ts";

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

function enclosingFunctionName(node: ts.Node): string | undefined {
  for (let parent = node.parent; parent !== undefined; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) && parent.name !== undefined) {
      return parent.name.text;
    }
    if (
      ts.isVariableDeclaration(parent) &&
      ts.isIdentifier(parent.name) &&
      parent.initializer !== undefined &&
      (ts.isArrowFunction(parent.initializer) || ts.isFunctionExpression(parent.initializer))
    ) {
      return parent.name.text;
    }
  }
  return undefined;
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

function isDeclarationOrReexport(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) {
    return true;
  }
  if (ts.isExportSpecifier(parent)) {
    return true;
  }
  return false;
}

type Site = {
  file: string;
  fn: string | undefined;
  route: string | undefined;
  kind: "call" | "import" | "reference" | "string" | "option" | "sql";
};

type ScanResult = {
  markTxUses: Site[];
  requireSetupCodeUses: Site[];
  findOrCreateWithOption: Site[];
  findOrCreateInRoutes: Site[];
  supportResetS3Uses: Site[];
  markForSetupCodeInRoutes: Site[];
  setupCodeRequiredAtWrites: Site[];
};

function isRouteFile(relPath: string): boolean {
  return /(^|\/)[^/]*-routes?\.tsx?$/.test(relPath);
}

function hasEnabledSetupCodeOption(arg: ts.Expression | undefined): boolean | "dynamic" {
  if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
    return "dynamic";
  }
  for (const prop of arg.properties) {
    if (ts.isSpreadAssignment(prop)) {
      return "dynamic";
    }
    if (
      ts.isPropertyAssignment(prop) &&
      ts.isIdentifier(prop.name) &&
      prop.name.text === SETUP_CODE_REQUIRED_OPT
    ) {
      if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) {
        return false;
      }
      return true;
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === SETUP_CODE_REQUIRED_OPT) {
      return true;
    }
  }
  return false;
}

function isCallTo(node: ts.CallExpression, name: string): boolean {
  if (ts.isIdentifier(node.expression) && node.expression.text === name) {
    return true;
  }
  if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name) {
    return true;
  }
  return false;
}

function scanFile(relPath: string, text: string, into: ScanResult): void {
  const kind = relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true, kind);

  const siteOf = (node: ts.Node, siteKind: Site["kind"]): Site => ({
    file: relPath,
    fn: enclosingFunctionName(node),
    route: enclosingRoute(node),
    kind: siteKind,
  });

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (node.text === MARK_TX_HELPER && !isDeclarationOrReexport(node)) {
        const parent = node.parent;
        if (ts.isImportSpecifier(parent)) {
          into.markTxUses.push(siteOf(node, "import"));
        } else if (ts.isCallExpression(parent) && parent.expression === node) {
          into.markTxUses.push(siteOf(node, "call"));
        } else {
          into.markTxUses.push(siteOf(node, "reference"));
        }
      } else if (node.text === REQUIRE_SETUP_CODE && !isDeclarationOrReexport(node)) {
        const parent = node.parent;
        if (ts.isImportSpecifier(parent)) {
          into.requireSetupCodeUses.push(siteOf(node, "import"));
        } else if (ts.isCallExpression(parent) && parent.expression === node) {
          into.requireSetupCodeUses.push(siteOf(node, "call"));
        } else {
          into.requireSetupCodeUses.push(siteOf(node, "reference"));
        }
      } else if (node.text === SUPPORT_RESET_S3 && !isDeclarationOrReexport(node)) {
        const parent = node.parent;
        if (ts.isImportSpecifier(parent)) {
          into.supportResetS3Uses.push(siteOf(node, "import"));
        } else if (ts.isCallExpression(parent) && parent.expression === node) {
          into.supportResetS3Uses.push(siteOf(node, "call"));
        } else {
          into.supportResetS3Uses.push(siteOf(node, "reference"));
        }
      } else if (
        node.text === FIND_OR_CREATE_USER &&
        isRouteFile(relPath) &&
        !isDeclarationOrReexport(node)
      ) {
        into.findOrCreateInRoutes.push(siteOf(node, "reference"));
      }
    } else if (ts.isCallExpression(node) && isCallTo(node, FIND_OR_CREATE_USER)) {
      const opt = hasEnabledSetupCodeOption(node.arguments[3]);
      if (opt === true || opt === "dynamic") {
        into.findOrCreateWithOption.push(siteOf(node, "option"));
      }
    } else if (
      (ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === MARK_FOR_SETUP_CODE_OPT) ||
      (ts.isShorthandPropertyAssignment(node) && node.name.text === MARK_FOR_SETUP_CODE_OPT)
    ) {
      if (isRouteFile(relPath)) {
        into.markForSetupCodeInRoutes.push(siteOf(node, "option"));
      }
    } else if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const value = node.text;
      if (value.includes(MARK_TX_HELPER)) {
        into.markTxUses.push(siteOf(node, "string"));
      }
      if (value.includes(REQUIRE_SETUP_CODE)) {
        into.requireSetupCodeUses.push(siteOf(node, "string"));
      }
      if (value.includes(SUPPORT_RESET_S3)) {
        into.supportResetS3Uses.push(siteOf(node, "string"));
      }
      if (
        value.includes(SETUP_CODE_REQUIRED_AT_COL) &&
        (/set\s+setup_code_required_at\s*=\s*(?!null\b)\S/i.test(value) ||
          (ts.isTemplateHead(node) && /set\s+setup_code_required_at\s*=\s*$/i.test(value)) ||
          /insert\s+into\s+identity\.users\b[^)]*setup_code_required_at/i.test(value))
      ) {
        into.setupCodeRequiredAtWrites.push(siteOf(node, "sql"));
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(source);
}

function scanFiles(files: readonly { rel: string; text: string }[]): ScanResult {
  const result: ScanResult = {
    markTxUses: [],
    requireSetupCodeUses: [],
    findOrCreateWithOption: [],
    findOrCreateInRoutes: [],
    supportResetS3Uses: [],
    markForSetupCodeInRoutes: [],
    setupCodeRequiredAtWrites: [],
  };
  for (const file of files) {
    scanFile(file.rel, file.text, result);
  }
  return result;
}

function productionSources(): { rel: string; text: string }[] {
  return PRODUCTION_ROOTS.flatMap((root) => sourceFiles(path.join(REPO_ROOT, root)))
    .map((file) => ({ rel: relative(file), text: readFileSync(file, "utf8") }))
    .filter(
      ({ rel, text }) =>
        rel !== IDENTITY_PUBLIC_FILE &&
        (text.includes(MARK_TX_HELPER) ||
          text.includes(REQUIRE_SETUP_CODE) ||
          text.includes(FIND_OR_CREATE_USER) ||
          text.includes(SUPPORT_RESET_S3) ||
          text.includes(MARK_FOR_SETUP_CODE_OPT) ||
          text.includes(SETUP_CODE_REQUIRED_AT_COL)),
    );
}

describe("set-up code marking route scan (pin 42)", () => {
  it("pin 42: the mark (markUserForSetupCodeInTx, requireSetupCode, and setupCodeRequired) is reached only from first-owner and S3, never from a route file", () => {
    const files = productionSources();
    const rels = files.map((file) => file.rel);

    // Confirm the scan actually inspected the relevant production files.
    expect(rels).toContain(FIRST_OWNER_FILE);
    expect(rels).toContain(OPS_ROUTES_FILE);
    expect(rels).toContain(IDENTITY_SETUP_CODE_FILE);
    expect(rels).toContain(IDENTITY_RESET_FILE);
    expect(rels).toContain(IDENTITY_EMAIL_LOOKUP_FILE);

    const scan = scanFiles(files);

    // 1. markUserForSetupCodeInTx is used only by requireSetupCode (identity), runAdminResetB (the
    // product reset) and runSupportResetS3 (S3).
    expect(scan.markTxUses).toEqual([
      {
        file: IDENTITY_RESET_FILE,
        fn: undefined,
        route: undefined,
        kind: "import",
      },
      {
        file: IDENTITY_RESET_FILE,
        fn: "runAdminResetB",
        route: undefined,
        kind: "call",
      },
      {
        file: IDENTITY_RESET_FILE,
        fn: SUPPORT_RESET_S3,
        route: undefined,
        kind: "call",
      },
      {
        file: IDENTITY_SETUP_CODE_FILE,
        fn: REQUIRE_SETUP_CODE,
        route: undefined,
        kind: "call",
      },
    ]);

    // 2. requireSetupCode is called only by findOrCreateUserByEmail in email-lookup.ts, never from a route file.
    expect(scan.requireSetupCodeUses).toEqual([
      {
        file: IDENTITY_EMAIL_LOOKUP_FILE,
        fn: undefined,
        route: undefined,
        kind: "import",
      },
      {
        file: IDENTITY_EMAIL_LOOKUP_FILE,
        fn: FIND_OR_CREATE_USER,
        route: undefined,
        kind: "call",
      },
    ]);

    // 3. findOrCreateUserByEmail with setupCodeRequired is called only in first-owner.ts; never in route files.
    expect(scan.findOrCreateWithOption).toEqual([
      {
        file: FIRST_OWNER_FILE,
        fn: "bootstrapFirstOwner",
        route: undefined,
        kind: "option",
      },
    ]);
    expect(scan.findOrCreateInRoutes).toEqual([]);

    // 4. runSupportResetS3 and markForSetupCode in route files appear only on POST /v1/ops/second-factor/reset.
    expect(scan.supportResetS3Uses).toEqual([
      {
        file: OPS_ROUTES_FILE,
        fn: undefined,
        route: undefined,
        kind: "import",
      },
      {
        file: OPS_ROUTES_FILE,
        fn: "opsRoutes",
        route: SUPPORT_RESET_PATTERN,
        kind: "call",
      },
    ]);
    expect(scan.markForSetupCodeInRoutes).toEqual([
      {
        file: OPS_ROUTES_FILE,
        fn: "opsRoutes",
        route: SUPPORT_RESET_PATTERN,
        kind: "option",
      },
    ]);

    // 5. SQL writes setting setup_code_required_at stay inside email-lookup and setup-code internals.
    expect(scan.setupCodeRequiredAtWrites).toEqual([
      {
        file: IDENTITY_EMAIL_LOOKUP_FILE,
        fn: "insertIdentityUserWithKeys",
        route: undefined,
        kind: "sql",
      },
      {
        file: IDENTITY_SETUP_CODE_FILE,
        fn: MARK_TX_HELPER,
        route: undefined,
        kind: "sql",
      },
    ]);
  });

  describe("the check itself (must-fail fixtures)", () => {
    it("catches requireSetupCode called or imported from any route file", () => {
      const routeWithCall = `
        import { requireSetupCode } from "@community-hub/identity";
        export const routes = [{
          method: "POST",
          pattern: "/v1/access/users/mark",
          handle: async () => {
            await requireSetupCode(sql, { userId: "id", now: new Date() });
          },
        }];
      `;
      const scan = scanFiles([{ rel: "apps/api/src/access-routes.ts", text: routeWithCall }]);
      expect(scan.requireSetupCodeUses).toHaveLength(2);
      expect(scan.requireSetupCodeUses[1]).toEqual({
        file: "apps/api/src/access-routes.ts",
        fn: undefined,
        route: "/v1/access/users/mark",
        kind: "call",
      });
    });

    it("catches markUserForSetupCodeInTx, setupCodeRequired, runSupportResetS3, or markForSetupCode outside their two callers", () => {
      const offendingRoute = `
        import { findOrCreateUserByEmail, runSupportResetS3 } from "@community-hub/identity";
        import { markUserForSetupCodeInTx } from "./setup-code.js";
        export const routes = [{
          method: "POST",
          pattern: "/v1/ops/second-factor/setup-code",
          handle: async () => {
            await markUserForSetupCodeInTx(tx, { userId: "id", now: new Date() });
            await findOrCreateUserByEmail(sql, kms, keyArn, { email, setupCodeRequired: true });
            await runSupportResetS3(sql, { ...input, markForSetupCode: true });
          },
        }];
      `;
      const scan = scanFiles([{ rel: OPS_ROUTES_FILE, text: offendingRoute }]);
      expect(scan.markTxUses.length).toBeGreaterThan(0);
      expect(scan.findOrCreateInRoutes.length).toBeGreaterThan(0);
      expect(scan.findOrCreateWithOption).toHaveLength(1);
      expect(
        scan.supportResetS3Uses.some((use) => use.route === "/v1/ops/second-factor/setup-code"),
      ).toBe(true);
      expect(
        scan.markForSetupCodeInRoutes.some(
          (use) => use.route === "/v1/ops/second-factor/setup-code",
        ),
      ).toBe(true);
    });

    it("catches aliased, bracket-indexed, and raw SQL mark attempts", () => {
      const sneaky = `
        import * as identity from "@community-hub/identity";
        const fn = identity["requireSetupCode"];
        const q = "update identity.users set setup_code_required_at = now()";
        void fn;
        void q;
      `;
      const scan = scanFiles([{ rel: "apps/api/src/auth-routes.ts", text: sneaky }]);
      expect(scan.requireSetupCodeUses).toHaveLength(1);
      expect(scan.setupCodeRequiredAtWrites).toHaveLength(1);
    });
  });
});
