import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const SELF = "modules/core/access/infrastructure/member-removal-caller.test.ts";
const SCAN_ROOTS = ["modules", "apps", "packages"] as const;
const SKIP_DIRS = new Set([".turbo", "dist", "node_modules"]);
const TARGET_SYMBOL = "remove_organisation_member";

const MIGRATION_PATTERN = /^packages\/db\/drizzle\/0033_[^/]+\.sql$/;
const MIGRATION_TEST = "packages/db/test/users-roles-parity-migration.integration.test.ts";
const REMOVAL_MODULE = "modules/core/access/infrastructure/member-removal.ts";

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

describe("remove_organisation_member single-caller scan", () => {
  it("b2b pin 12: remove_organisation_member appears only in migration 0033, its db test, and member-removal.ts", () => {
    const hits = SCAN_ROOTS.flatMap((root) => walkFiles(path.join(REPO_ROOT, root)))
      .filter((rel) => readFileSync(path.join(REPO_ROOT, rel), "utf8").includes(TARGET_SYMBOL))
      .sort();

    const unexpected = hits.filter(
      (rel) => !MIGRATION_PATTERN.test(rel) && rel !== MIGRATION_TEST && rel !== REMOVAL_MODULE,
    );
    expect(unexpected).toEqual([]);

    expect(hits.some((rel) => MIGRATION_PATTERN.test(rel))).toBe(true);
    expect(hits).toContain(MIGRATION_TEST);
    expect(existsSync(path.join(REPO_ROOT, REMOVAL_MODULE))).toBe(true);
    expect(hits).toContain(REMOVAL_MODULE);
  });
});
