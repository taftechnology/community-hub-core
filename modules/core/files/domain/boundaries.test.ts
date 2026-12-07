import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["dist", "node_modules", "test", "test-support"].includes(entry.name)) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...productionFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/(?:import|export)\s+[^;]*?from\s+["']([^"']+)["']/g)].map(
    (m) => m[1] ?? "",
  );
}

describe("files boundaries", () => {
  it("keeps domain/ framework-free", () => {
    for (const file of productionFiles(path.join(MODULE, "domain"))) {
      for (const specifier of specifiers(file)) {
        expect(
          specifier.startsWith(".") || specifier.startsWith("node:"),
          `${path.relative(MODULE, file)} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it("imports only kernel, db, drizzle and postgres, and no cloud SDK or other module", () => {
    const allowed = ["@community-hub/kernel", "@community-hub/db", "drizzle-orm", "postgres"];
    for (const file of productionFiles(MODULE)) {
      if (file.endsWith("vitest.config.ts")) {
        continue;
      }
      for (const specifier of specifiers(file)) {
        if (specifier.startsWith(".") || specifier.startsWith("node:")) {
          continue;
        }
        expect(
          allowed.some((a) => specifier === a || specifier.startsWith(`${a}/`)),
          `${path.relative(MODULE, file)} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });
});
