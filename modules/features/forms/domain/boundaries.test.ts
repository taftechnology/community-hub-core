import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const MODULE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function typescriptFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "dist" || entry.name === "node_modules") {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...typescriptFiles(full));
    } else if (entry.name.endsWith(".ts") && entry.name !== "boundaries.test.ts") {
      out.push(full);
    }
  }
  return out;
}

function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? "");
}

describe("forms boundaries", () => {
  it("imports no crypto package, so the sealer is a port implemented in apps/api", () => {
    const hits = typescriptFiles(MODULE).filter((file) =>
      importsOf(file).some((name) => name.startsWith("@community-hub/" + "crypto")),
    );
    expect(hits).toEqual([]);
  });

  it("imports no people, tenancy or identity internals", () => {
    const hits = typescriptFiles(MODULE).filter((file) =>
      importsOf(file).some(
        (name) =>
          name.startsWith("@community-hub/" + "people/") ||
          name.startsWith("@community-hub/" + "tenancy") ||
          name.startsWith("@community-hub/" + "identity"),
      ),
    );
    expect(hits).toEqual([]);
  });

  it("FU-80 imports no core.files internal: files are reached through the forms port only", () => {
    const hits = typescriptFiles(MODULE).filter((file) =>
      importsOf(file).some((name) => name.startsWith("@community-hub/" + "files")),
    );
    expect(hits).toEqual([]);
  });

  it("reaches no other module's internals by a relative path", () => {
    const hits = typescriptFiles(MODULE).filter((file) =>
      importsOf(file).some((name) => name.startsWith("../../") && name.includes("modules")),
    );
    expect(hits).toEqual([]);
  });

  it("has no non-type import from @community-hub/db in the schema source", () => {
    const source = readFileSync(path.join(MODULE, "db/schema.ts"), "utf8");
    expect(source).not.toMatch(/import\s+(?!type)[^;]*from\s+["']@community-hub\/db/);
  });
});
