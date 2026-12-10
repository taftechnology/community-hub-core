import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo"]);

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

// The operator surface: the ops app, the operator routes and helpers in the API, and any module
// path that starts with "ops" or "operator".
function isOpsFile(rel: string): boolean {
  const segments = rel.split("/");
  const base = segments[segments.length - 1] ?? "";
  if (rel.startsWith("apps/ops/")) {
    return true;
  }
  if (rel.startsWith("apps/api/src/") && /^(ops|db-ops|operator)-/.test(base)) {
    return true;
  }
  return rel.startsWith("modules/") && segments.some((s) => /^(ops|operator)/.test(s));
}

describe("account name stays out of operator code (task 5, pin 40)", () => {
  const opsFiles = [
    ...sourceFiles(path.join(REPO_ROOT, "apps")),
    ...sourceFiles(path.join(REPO_ROOT, "modules")),
  ]
    .map(relative)
    .filter(isOpsFile);

  it("finds the operator routes, so the scan cannot pass on an empty set", () => {
    expect(opsFiles).toContain("apps/api/src/ops-routes.ts");
    expect(opsFiles).toContain("apps/api/src/ops-operator-routes.ts");
    expect(opsFiles).toContain("apps/api/src/ops-community-routes.ts");
    expect(opsFiles.some((file) => file.startsWith("apps/ops/"))).toBe(true);
  });

  it("no operator file imports readUserProfiles or reads users.name", () => {
    const offenders: string[] = [];
    for (const rel of opsFiles) {
      const text = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      if (/\breadUserProfiles\b/.test(text) || /\busers\.name\b/.test(text)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
