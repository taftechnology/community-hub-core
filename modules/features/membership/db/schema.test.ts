import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, pgSchema, uuid, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import membershipModule from "../module.manifest.js";
import {
  EMAIL_KINDS,
  EMAIL_REASONS,
  EMAIL_STATUSES,
  MEMBERSHIP_STATUSES,
  PLAN_STATUSES,
  PLAN_TYPES,
} from "../domain/values.js";
import { membershipTables } from "./schema.js";

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", { orgId: uuid("org_id"), id: uuid("id") });
  return membershipTables(app, { persons });
}

// The classification of every column, restated here from the spec's Data section so a change to
// the manifest alone fails this test.
const by = (table: string, cls: string, columns: string) =>
  columns.split(" ").map((column) => [`${table}.${column}`, cls] as const);

const CLASSES: Record<string, string> = Object.fromEntries([
  ...by("membership_plans", "internal", "org_id community_id id version status created_by"),
  ...by("membership_plans", "internal", "created_at updated_at deleted_at"),
  ...by("membership_plans", "public", "name type price_cents term_start_month part_year_price"),
  ...by("membership_plans", "public", "description features"),
  ...by("memberships", "internal", "org_id community_id id version number created_by"),
  ...by("memberships", "internal", "created_at updated_at person_id status emails_enabled"),
  ...by("memberships", "restricted", "notes"),
  ...by("membership_terms", "internal", "org_id community_id id membership_id plan_id plan_name"),
  ...by("membership_terms", "internal", "plan_type starts_on ends_on amount_cents invoice_number"),
  ...by("membership_terms", "internal", "expired_noted_at created_by created_at"),
  ...by("membership_emails", "internal", "org_id community_id id membership_id term_id kind"),
  ...by("membership_emails", "internal", "status reason attempts next_attempt_at attempted_at"),
  ...by("membership_emails", "internal", "created_at hidden_at"),
  ...by("membership_settings", "internal", "org_id community_id next_number next_invoice_number"),
  ...by("membership_settings", "internal", "welcome_enabled welcome_subject welcome_body"),
  ...by("membership_settings", "internal", "renewal_enabled renewal_subject renewal_body"),
  ...by("membership_settings", "internal", "expired_enabled expired_subject expired_body"),
]);

describe("membership schema", () => {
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
    expect(Object.keys(membershipModule.dataClasses ?? {}).sort()).toEqual(declared.sort());
    expect(membershipModule.dataClasses).toEqual(CLASSES);
  });

  it("keeps the encrypted notes as bytes", () => {
    expect(tables().memberships.notes.getSQLType()).toBe("bytea");
  });

  it("writes the same fixed lists into its database checks as the domain holds", () => {
    const dialect = new PgDialect();
    const { membershipPlans, memberships, membershipTerms, membershipEmails } = tables();
    const listed = (
      table:
        | typeof membershipPlans
        | typeof memberships
        | typeof membershipTerms
        | typeof membershipEmails,
      name: string,
    ) => {
      const found = getTableConfig(table).checks.find((c) => c.name === name);
      expect(found, name).toBeDefined();
      const text = dialect.sqlToQuery(found!.value).sql;
      return [...text.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
    };
    expect(listed(membershipPlans, "membership_plans_status")).toEqual([...PLAN_STATUSES]);
    expect(listed(membershipPlans, "membership_plans_type")).toEqual([...PLAN_TYPES]);
    expect(listed(membershipTerms, "membership_terms_plan_type")).toEqual([...PLAN_TYPES]);
    expect(listed(memberships, "memberships_status")).toEqual([...MEMBERSHIP_STATUSES]);
    expect(listed(membershipEmails, "membership_emails_kind")).toEqual([...EMAIL_KINDS]);
    expect(listed(membershipEmails, "membership_emails_status")).toEqual([...EMAIL_STATUSES]);
    expect(listed(membershipEmails, "membership_emails_reason")).toEqual([...EMAIL_REASONS]);
  });

  it("declares the module's feature and permission", () => {
    expect(membershipModule.features).toEqual(["module.membership"]);
    expect(membershipModule.permissions).toEqual(["membership.manage"]);
  });
});
