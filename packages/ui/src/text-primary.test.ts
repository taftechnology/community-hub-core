// @vitest-environment node
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// WCAG 1.4.3: `--ch-primary` is #0f766e in both themes, 3.6:1 on the dark page
// background. Text must use `text-primary-ink` (#5eead4 in dark mode). The logo
// is a graphic and needs only 3:1 (1.4.11), so it is the one exception.
const BARE_TEXT_PRIMARY = /(?<![\w-])text-primary(?![\w-])/g;
const ALLOWED = new Set(["packages/ui/src/logo.tsx"]);
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const roots = ["packages/ui/src", "apps/admin/src", "apps/ops/src"];

function sourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory)) {
    const fullPath = path.join(directory, entry);
    if (statSync(fullPath).isDirectory()) {
      files.push(...sourceFiles(fullPath));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("text colour contrast (WCAG 1.4.3)", () => {
  it("uses text-primary-ink, never a bare text-primary, for text", () => {
    const hits: string[] = [];
    let scanned = 0;
    for (const root of roots) {
      for (const file of sourceFiles(path.join(repoRoot, root))) {
        const relative = path.relative(repoRoot, file);
        if (ALLOWED.has(relative)) continue;
        scanned += 1;
        const lines = readFileSync(file, "utf8").split("\n");
        lines.forEach((line, index) => {
          if (BARE_TEXT_PRIMARY.test(line)) hits.push(`${relative}:${index + 1}`);
          BARE_TEXT_PRIMARY.lastIndex = 0;
        });
      }
    }
    expect(scanned).toBeGreaterThan(0);
    expect(hits).toEqual([]);
  });
});
