import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SKIP = new Set(["node_modules", "dist", ".git", ".turbo", ".superpowers", ".terraform"]);

function walk(dir: string, found: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) {
      continue;
    }
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      walk(path, found);
    } else if (name === "package.json" || name.startsWith("Dockerfile")) {
      found.push(path);
    }
  }
  return found;
}

describe("the browser stays out of every shipped image and site package", () => {
  const files = walk(ROOT, []);

  it("finds the Dockerfile and the app package.json files", () => {
    const rel = files.map((file) => relative(ROOT, file));
    expect(rel).toContain("apps/api/Dockerfile");
    expect(rel).toContain("apps/api/package.json");
    expect(rel).toContain("apps/admin/package.json");
  });

  it("names Playwright only in tooling/proof", () => {
    const naming = files
      .filter((file) => /playwright/i.test(readFileSync(file, "utf8")))
      .map((file) => relative(ROOT, file));
    expect(naming).toEqual(["tooling/proof/package.json"]);
  });
});
