import { encryptedColumn, labelOf } from "@community-hub/db";
import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig, pgSchema, uuid, PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import membershipModule from "../module.manifest.js";
import {
  ATTENTION_REASONS,
  EMAIL_KINDS,
  EMAIL_REASONS,
  EMAIL_STATUSES,
  MEMBERSHIP_STATUSES,
  PAYMENT_STATES,
  PLAN_STATUSES,
  PLAN_TYPES,
  RECEIPT_STATUSES,
  SUBSCRIPTION_STATUSES,
} from "../domain/values.js";
import { PAYER_LABELS } from "../infrastructure/join.js";
import { membershipTables } from "./schema.js";

function tables() {
  const app = pgSchema("app");
  const persons = app.table("persons", { orgId: uuid("org_id"), id: uuid("id") });
  const payments = app.table("payments", {
    orgId: uuid("org_id"),
    communityId: uuid("community_id"),
    id: uuid("id"),
  });
  return membershipTables(app, { persons, payments, encryptedColumn });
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
  ...by("membership_settings", "internal", "prices_include_gst"),
  ...by("membership_payments", "internal", "org_id community_id id state attention_reason"),
  ...by("membership_payments", "internal", "created_at receipt_status receipt_attempts"),
  ...by("membership_payments", "internal", "receipt_next_at receipt_sent_at payment_id"),
  ...by("membership_payments", "internal", "membership_id term_id subscription_id plan_id"),
  ...by("membership_payments", "internal", "plan_name plan_type starts_on ends_on amount_cents"),
  ...by("membership_payments", "internal", "gst_included invoice_number"),
  ...by("membership_payments", "confidential", "name phone notes"),
  ...by("membership_payments", "confidential-blind", "email"),
  ...by("membership_subscriptions", "internal", "org_id community_id id membership_id plan_id"),
  ...by("membership_subscriptions", "internal", "provider_account_id provider_subscription_id"),
  ...by("membership_subscriptions", "internal", "amount_cents status next_payment_at"),
  ...by("membership_subscriptions", "internal", "cancel_requested_at cancelled_at"),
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

  it("seals a payer's details with the labels the columns declare", () => {
    const columns = getTableColumns(tables().membershipPayments);
    expect(PAYER_LABELS).toEqual(
      Object.fromEntries(
        (["name", "email", "phone", "notes"] as const).map((name) => [
          name,
          labelOf(columns[name]),
        ]),
      ),
    );
  });

  it("keeps a payer's details encrypted under their own labels, with no blind index", () => {
    const { membershipPayments } = tables();
    for (const [column, name] of [
      [membershipPayments.name, "name"],
      [membershipPayments.email, "email"],
      [membershipPayments.phone, "phone"],
      [membershipPayments.notes, "notes"],
    ] as const) {
      expect(column.getSQLType(), name).toBe("bytea");
      expect(labelOf(column)).toBe(`membership.membership_payments.${name}`);
    }
    expect(
      Object.values(getTableColumns(membershipPayments)).filter((c) => c.name.endsWith("bidx")),
    ).toEqual([]);
  });

  it("writes the same fixed lists into its database checks as the domain holds", () => {
    const dialect = new PgDialect();
    const {
      membershipPlans,
      memberships,
      membershipTerms,
      membershipEmails,
      membershipPayments,
      membershipSubscriptions,
    } = tables();
    const listed = (
      table:
        | typeof membershipPlans
        | typeof memberships
        | typeof membershipTerms
        | typeof membershipEmails
        | typeof membershipPayments
        | typeof membershipSubscriptions,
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
    expect(listed(membershipPayments, "membership_payments_state")).toEqual([...PAYMENT_STATES]);
    expect(listed(membershipPayments, "membership_payments_attention_reason")).toEqual([
      ...ATTENTION_REASONS,
    ]);
    expect(listed(membershipPayments, "membership_payments_receipt_status")).toEqual([
      ...RECEIPT_STATUSES,
    ]);
    expect(listed(membershipSubscriptions, "membership_subscriptions_status")).toEqual([
      ...SUBSCRIPTION_STATUSES,
    ]);
  });

  it("declares the module's feature and permission", () => {
    expect(membershipModule.features).toEqual(["module.membership"]);
    expect(membershipModule.permissions).toEqual(["membership.manage"]);
  });
});
