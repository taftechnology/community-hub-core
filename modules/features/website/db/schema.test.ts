import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, pgSchema, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import { WEBSITE_PROBLEMS, WEBSITE_STATES } from "../domain/states.js";
import websiteModule from "../module.manifest.js";
import { websiteTables } from "./schema.js";

const { websites } = websiteTables(pgSchema("app"));
const config = getTableConfig(websites);
const dialect = new PgDialect();

function listIn(name: string): string[] {
  const found = config.checks.find((entry) => entry.name === name);
  if (found === undefined) {
    throw new Error(`no check ${name}`);
  }
  return [...dialect.sqlToQuery(found.value).sql.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? "");
}

describe("app.websites", () => {
  it("is scoped to a community, with row level security", () => {
    expect(getTableName(websites)).toBe("websites");
    expect(config.enableRLS).toBe(true);
    expect(config.policies.map((policy) => policy.name)).toEqual(["community_isolation"]);
    expect(config.primaryKeys[0]?.columns.map((column) => column.name)).toEqual([
      "org_id",
      "community_id",
    ]);
  });

  it("allows the same states and problems as the code", () => {
    expect(listIn("websites_state")).toEqual([...WEBSITE_STATES]);
    expect(listIn("websites_problem")).toEqual([...WEBSITE_PROBLEMS]);
  });

  it("has a data class for every column, and no other", () => {
    const columns = Object.values(getTableColumns(websites)).map((c) => `websites.${c.name}`);
    expect(Object.keys(websiteModule.dataClasses ?? {}).sort()).toEqual(columns.sort());
  });

  it("belongs to the website plan key and its two permissions", () => {
    expect(websiteModule.features).toEqual(["website.jellycube"]);
    expect(websiteModule.permissions).toEqual(["website.manage", "website.edit"]);
  });
});
