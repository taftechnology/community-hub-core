import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// The operator's unscoped inbox reads are reachable from one file. The three SQL functions run with
// the table owner's rights and the database cannot tell an operator from any other caller, so the
// boundary is in the code: the ops entry of the support module is imported by the ops support route
// file and nothing else, and no other source file names the functions (spec 2026-12-12 Risks).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".superpowers",
  ".turbo",
  "coverage",
  "drizzle",
  "docs",
]);
const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|cjs|sql)$/;
const TEST_FILE = /\.test\.(ts|tsx)$/;

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) {
      continue;
    }
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walk(full, out);
    } else if (SOURCE.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

const files = ["apps", "modules", "packages", "tooling", "infra"]
  .map((dir) => path.join(ROOT, dir))
  .flatMap((dir) => {
    try {
      return walk(dir, []);
    } catch {
      return [];
    }
  })
  .map((file) => ({ path: rel(file), text: readFileSync(file, "utf8") }));

const ROUTE_FILE = "apps/api/src/ops-support-routes.ts";
const SELF = "apps/api/src/ops-support-boundary.test.ts";

describe("the ops support import boundary", () => {
  it("scans the repository", () => {
    expect(files.length).toBeGreaterThan(200);
    expect(files.some((file) => file.path === ROUTE_FILE)).toBe(true);
  });

  it("only the ops support route file imports @community-hub/support/ops (tests may seed through it)", () => {
    const importers = files
      .filter(
        (file) =>
          file.path !== SELF &&
          !TEST_FILE.test(file.path) &&
          file.text.includes("@community-hub/support/ops"),
      )
      .map((file) => file.path);
    expect(importers).toEqual([ROUTE_FILE]);
  });

  it("no other source file names support_inbox, support_find or support_locate", () => {
    const names = /support_inbox|support_find|support_locate/;
    const offenders = files
      .filter(
        (file) =>
          file.path !== SELF &&
          file.path !== "modules/features/support/infrastructure/inbox.ts" &&
          !TEST_FILE.test(file.path) &&
          !file.path.includes("/migrations/") &&
          names.test(file.text),
      )
      .map((file) => file.path);
    expect(offenders).toEqual([]);
  });

  // Relative imports reach the same files without naming the package, so the rule is on the path
  // too. Inside the support module only its own ops entry and its infrastructure may touch the
  // inbox file or the ops entry (a module's tests sit in the same directories).
  it("no file outside the support module's ops and infrastructure reaches the inbox or the ops entry by a relative import", () => {
    const specifier = /(?:from|import|require)\s*\(?\s*["']([^"']+)["']/g;
    const offenders: string[] = [];
    for (const file of files) {
      if (
        file.path === SELF ||
        file.path.startsWith("modules/features/support/ops/") ||
        file.path.startsWith("modules/features/support/infrastructure/")
      ) {
        continue;
      }
      for (const match of file.text.matchAll(specifier)) {
        const target = match[1] ?? "";
        const reachesInbox = /infrastructure\/inbox(\.|$|\/)/.test(target);
        const reachesOps =
          target.startsWith(".") && /(^|\/)support\/ops(\/|$)|(^|\/)ops\/index(\.|$)/.test(target);
        if (reachesInbox || reachesOps) {
          offenders.push(`${file.path}: ${target}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("only the ops support route file and the support module name the inbox and operator functions", () => {
    const names =
      /\b(inboxList|inboxFind|locateRequest|operatorGetRequest|operatorAddMessage|operatorCloseRequest|operatorRemoveText)\b/;
    const offenders = files
      .filter(
        (file) =>
          file.path !== SELF &&
          file.path !== ROUTE_FILE &&
          !file.path.startsWith("modules/features/support/") &&
          !TEST_FILE.test(file.path) &&
          names.test(file.text),
      )
      .map((file) => file.path);
    expect(offenders).toEqual([]);
  });
});
