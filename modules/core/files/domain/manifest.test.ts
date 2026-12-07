import { getTableColumns } from "drizzle-orm";
import { pgSchema } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import filesModule from "../module.manifest.js";
import { filesTables } from "../db/schema.js";

describe("files manifest", () => {
  it("declares core.files with the two ports and no permissions", () => {
    expect(filesModule.key).toBe("core.files");
    expect(filesModule.version).toBe(1);
    expect(filesModule.requires).toEqual([]);
    expect(filesModule.permissions).toEqual([]);
    expect(filesModule.ports).toEqual(["ObjectStore", "PublicFileCdn"]);
    expect(filesModule.publishes).toEqual([]);
    expect(filesModule.subscribes).toEqual([]);
  });

  it("classifies every column of every table and nothing else", () => {
    const tables = filesTables(pgSchema("app"));
    const expected: string[] = [];
    for (const [name, table] of [
      ["files", tables.files],
      ["public_file_removals", tables.publicFileRemovals],
    ] as const) {
      for (const column of Object.values(getTableColumns(table))) {
        expected.push(`${name}.${column.name}`);
      }
    }
    expect(Object.keys(filesModule.dataClasses ?? {}).sort()).toEqual(expected.sort());
  });

  it("holds no personal data: every column is internal", () => {
    for (const [key, klass] of Object.entries(filesModule.dataClasses ?? {})) {
      expect(klass, key).toBe("internal");
    }
  });
});
