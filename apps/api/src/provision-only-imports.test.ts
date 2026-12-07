import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".turbo", "coverage"]);
const TOP = ["apps", "modules", "packages", "tooling"];
const OWNER = path.join("apps", "api", "src", "provision-owner.ts");
const IDENTITY = path.join("modules", "core", "identity") + path.sep;
/** Tests of the one caller, and this file, name the function without being callers. */
const OWN_TESTS = new Set(
  [
    "provision-owner.test.ts",
    "provision-owner.integration.test.ts",
    "provision-only-imports.test.ts",
  ].map((name) => path.join("apps", "api", "src", name)),
);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      sourceFiles(full, out);
    } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe("issueSetupCodeForProvision callers", () => {
  it("is imported by provision-owner.ts and by nothing else", () => {
    const importers: string[] = [];
    for (const top of TOP) {
      for (const file of sourceFiles(path.join(ROOT, top))) {
        const relative = path.relative(ROOT, file);
        // Identity's own source and tests define and exercise the function.
        if (relative.startsWith(IDENTITY)) {
          continue;
        }
        if (OWN_TESTS.has(relative)) {
          continue;
        }
        if (readFileSync(file, "utf8").includes("issueSetupCodeForProvision")) {
          importers.push(relative);
        }
      }
    }
    expect(importers).toEqual([OWNER]);
  });
});
