import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, pgSchema, uuid, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import volunteersModule from "../module.manifest.js";
import {
  CHECK_KINDS,
  CHECK_RESULTS,
  CHECK_STATES,
  MINISTRY_AREAS,
  VOLUNTEER_STATUSES,
} from "../domain/values.js";
import { volunteersTables } from "./schema.js";

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", { orgId: uuid("org_id"), id: uuid("id") });
  const files = app.table("files", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return volunteersTables(app, { persons, files });
}

// The classification of every column, restated here from the spec's Data section so a change to
// the manifest alone fails this test.
const by = (table: string, cls: string, columns: string) =>
  columns.split(" ").map((column) => [`${table}.${column}`, cls] as const);

const CLASSES: Record<string, string> = Object.fromEntries([
  ...by(
    "volunteers",
    "internal",
    "org_id community_id id version created_by created_at updated_at",
  ),
  ...by("volunteers", "internal", "person_id status status_changed_at status_changed_by"),
  ...by("volunteers", "internal", "identity_checked_at identity_checked_by"),
  ...by("volunteers", "internal", "deleted_at deleted_by"),
  ...by("volunteers", "restricted", "birth_date details"),
  ...by("volunteers", "confidential", "role_title"),
  ...by("volunteers", "confidential-queryable", "ministry_areas works_with_children"),
  ...by("volunteer_checks", "internal", "org_id community_id id volunteer_id kind state"),
  ...by("volunteer_checks", "internal", "recorded_by created_at soon_reminded_at"),
  ...by("volunteer_checks", "internal", "expired_reminded_at reminder_next_at reminder_attempts"),
  ...by("volunteer_checks", "restricted", "number checked_person"),
  ...by("volunteer_checks", "confidential-queryable", "result checked_on expires_on"),
  ...by("volunteer_documents", "internal", "org_id community_id id volunteer_id file_id"),
  ...by("volunteer_documents", "internal", "created_by created_at"),
  ...by("volunteer_documents", "confidential", "name"),
]);

describe("volunteers schema", () => {
  it("has org_id and community_id on every table", () => {
    for (const table of Object.values(tables())) {
      const columns = Object.values(getTableColumns(table)).map((c) => c.name);
      expect(columns).toContain("org_id");
      expect(columns).toContain("community_id");
    }
  });

  it("classifies exactly the declared columns, as the spec's Data section says", () => {
    const declared = Object.values(tables()).flatMap((table) =>
      Object.values(getTableColumns(table)).map((c) => `${getTableName(table)}.${c.name}`),
    );
    expect(Object.keys(volunteersModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
    expect(volunteersModule.dataClasses).toEqual(CLASSES);
  });

  it("keeps every encrypted field as bytes", () => {
    const { volunteers, volunteerChecks, volunteerDocuments } = tables();
    for (const column of [
      volunteers.birthDate,
      volunteers.details,
      volunteers.roleTitle,
      volunteerChecks.number,
      volunteerChecks.checkedPerson,
      volunteerDocuments.name,
    ]) {
      expect(column.getSQLType(), column.name).toBe("bytea");
    }
  });

  it("writes the same fixed lists into its database checks as the domain holds", () => {
    const dialect = new PgDialect();
    const { volunteers, volunteerChecks } = tables();
    const checkSql = (table: typeof volunteers | typeof volunteerChecks, name: string): string => {
      const found = getTableConfig(table).checks.find((c) => c.name === name);
      expect(found, name).toBeDefined();
      return dialect.sqlToQuery(found!.value).sql;
    };
    const listed = (text: string) => [...text.matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1]);
    expect(listed(checkSql(volunteers, "volunteers_status"))).toEqual([...VOLUNTEER_STATUSES]);
    expect(listed(checkSql(volunteers, "volunteers_ministry_areas"))).toEqual([...MINISTRY_AREAS]);
    expect(listed(checkSql(volunteerChecks, "volunteer_checks_kind"))).toEqual([...CHECK_KINDS]);
    expect(listed(checkSql(volunteerChecks, "volunteer_checks_state"))).toEqual([
      "police",
      ...CHECK_STATES,
    ]);
    expect(listed(checkSql(volunteerChecks, "volunteer_checks_result"))).toEqual([
      ...CHECK_RESULTS,
    ]);
  });

  it("declares the module's feature and permission", () => {
    expect(volunteersModule.features).toEqual(["module.volunteers"]);
    expect(volunteersModule.permissions).toEqual(["volunteers.manage"]);
  });
});
