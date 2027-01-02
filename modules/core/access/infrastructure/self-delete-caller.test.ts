import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SELF = "modules/core/access/infrastructure/self-delete-caller.test.ts";
const SCAN_ROOTS = ["modules", "apps", "packages"] as const;
const SKIP_DIRS = new Set([".turbo", "dist", "node_modules"]);
const TARGET_SYMBOL = "self_delete_member";

// Migration 0056 re-creates the function with the certificate-request step (ADR 0042 point 6), as
// ADR 0040 said the deletion would be extended. Migration 0058 re-creates it again with the family
// members the parishioner added in the app (ADR 0044 point 7). Migration 0062 adds the delete of
// broadcast recipient rows, 0063 the delete of newsletter sign-up rows, 0064 the delete of an
// emptied family's own life events, 0065 the delete of push phones, 0073 the volunteers step
// (ADR 0051), 0075 the memberships step, 0078 the shop orders step, 0080 the pastoral notes (ADR
// 0053), and 0082 the gifts step (ADR 0055).
const MIGRATION_PATTERN =
  /^packages\/db\/drizzle\/(0052|0056|0058|0062|0063|0064|0065|0073|0075|0078|0080|0082)_[^/]+\.sql$/;
const MIGRATION_TESTS = new Set([
  "packages/db/test/member-sign-in-migration.integration.test.ts",
  "packages/db/test/certifications-migration.integration.test.ts",
  "packages/db/test/mobile-family-members-migration.integration.test.ts",
  "packages/db/test/life-events-parity-migration.integration.test.ts",
  "packages/db/test/broadcasts-migration.integration.test.ts",
  "packages/db/test/announcement-email-migration.integration.test.ts",
  "packages/db/test/push-migration.integration.test.ts",
  "packages/db/test/volunteers-erasure-migration.integration.test.ts",
  "packages/db/test/membership-erasure-migration.integration.test.ts",
  "packages/db/test/membership-payments-migration.integration.test.ts",
  "packages/db/test/shop-erasure-migration.integration.test.ts",
  "packages/db/test/pastoral-notes-migration.integration.test.ts",
  "packages/db/test/gifts-by-hand-migration.integration.test.ts",
  "packages/db/test/statements-migration.integration.test.ts",
  "apps/api/src/memberships-payments-routes.integration.test.ts",
  "modules/core/people/db/life-event-photos.integration.test.ts",
]);
const CALLER = "modules/core/access/infrastructure/self-delete.ts";

function toRel(fullPath: string): string {
  return path.relative(REPO_ROOT, fullPath).split(path.sep).join("/");
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    const rel = toRel(full);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (rel !== SELF) {
      out.push(rel);
    }
  }
  return out;
}

describe("self_delete_member single-caller scan", () => {
  it("ADR 0040: self_delete_member appears only in migration 0052, its db test, and self-delete.ts", () => {
    const hits = SCAN_ROOTS.flatMap((root) => walkFiles(path.join(REPO_ROOT, root)))
      .filter((rel) => readFileSync(path.join(REPO_ROOT, rel), "utf8").includes(TARGET_SYMBOL))
      .sort();

    const unexpected = hits.filter(
      (rel) => !MIGRATION_PATTERN.test(rel) && !MIGRATION_TESTS.has(rel) && rel !== CALLER,
    );
    expect(unexpected).toEqual([]);

    expect(hits.some((rel) => MIGRATION_PATTERN.test(rel))).toBe(true);
    expect(hits).toContain("packages/db/test/member-sign-in-migration.integration.test.ts");
    expect(existsSync(path.join(REPO_ROOT, CALLER))).toBe(true);
    expect(hits).toContain(CALLER);
  });

  it("ADR 0040: member_account_in_use appears only in migration 0052, its db test, and the two callers", () => {
    const symbol = "member_account_in_use";
    const runbookClose = "apps/api/src/member-close.ts";
    const hits = SCAN_ROOTS.flatMap((root) => walkFiles(path.join(REPO_ROOT, root)))
      .filter((rel) => readFileSync(path.join(REPO_ROOT, rel), "utf8").includes(symbol))
      .sort();

    const unexpected = hits.filter(
      (rel) => !MIGRATION_PATTERN.test(rel) && !MIGRATION_TESTS.has(rel) && rel !== runbookClose,
    );
    expect(unexpected).toEqual([]);
    expect(hits).toContain(runbookClose);
    expect(hits).toContain("packages/db/test/member-sign-in-migration.integration.test.ts");
    expect(hits.some((rel) => MIGRATION_PATTERN.test(rel))).toBe(true);
  });
});
