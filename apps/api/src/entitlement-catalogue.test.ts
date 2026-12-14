import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCatalogueKey } from "@community-hub/contracts/entitlements";
import { describe, expect, it } from "vitest";

const modulesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../modules");

function manifestPaths(): string[] {
  const found: string[] = [];
  for (const group of readdirSync(modulesRoot, { withFileTypes: true })) {
    if (!group.isDirectory()) {
      continue;
    }
    for (const entry of readdirSync(path.join(modulesRoot, group.name), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const candidate = path.join(modulesRoot, group.name, entry.name, "module.manifest.ts");
        if (readdirSync(path.dirname(candidate)).includes("module.manifest.ts")) {
          found.push(candidate);
        }
      }
    }
  }
  return found;
}

describe("module manifests and the entitlement catalogue", () => {
  it("finds every manifest", () => {
    expect(manifestPaths().length).toBeGreaterThanOrEqual(10);
  });

  it("holds every manifest's features and entitlement in the catalogue", async () => {
    const outside: string[] = [];
    for (const file of manifestPaths()) {
      const loaded = (await import(pathToFileURL(file).href)) as {
        default: { key: string; features?: string[]; entitlement?: string };
      };
      const manifest = loaded.default;
      const keys = [...(manifest.features ?? [])];
      if (manifest.entitlement !== undefined) {
        keys.push(manifest.entitlement);
      }
      for (const key of keys) {
        if (!isCatalogueKey(key)) {
          outside.push(`${manifest.key}: ${key}`);
        }
      }
    }
    expect(outside).toEqual([]);
  });
});
