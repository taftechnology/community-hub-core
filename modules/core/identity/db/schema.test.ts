import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DRIZZLE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/drizzle",
);

function identitySql(): string {
  const files = readdirSync(DRIZZLE).filter((name) => name.endsWith(".sql"));
  const matches = files.filter((name) => {
    const text = readFileSync(path.join(DRIZZLE, name), "utf8");
    return text.includes('CREATE TABLE "identity"."users"');
  });
  expect(matches).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, matches[0] ?? ""), "utf8");
}

function migration0011Sql(): string {
  const files = readdirSync(DRIZZLE).filter(
    (name) => name.startsWith("0011_") && name.endsWith(".sql"),
  );
  expect(files).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, files[0] ?? ""), "utf8");
}

function migration0012Sql(): string {
  const files = readdirSync(DRIZZLE).filter(
    (name) => name.startsWith("0012_") && name.endsWith(".sql"),
  );
  expect(files).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, files[0] ?? ""), "utf8");
}

function migration0019Sql(): string {
  const files = readdirSync(DRIZZLE).filter(
    (name) => name.startsWith("0019_") && name.endsWith(".sql"),
  );
  expect(files).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, files[0] ?? ""), "utf8");
}

function migration0030Sql(): string {
  const files = readdirSync(DRIZZLE).filter(
    (name) => name.startsWith("0030_") && name.endsWith(".sql"),
  );
  expect(files).toHaveLength(1);
  return readFileSync(path.join(DRIZZLE, files[0] ?? ""), "utf8");
}

function createTableBody(sql: string, schema: string, table: string): string {
  const marker = `CREATE TABLE "${schema}"."${table}"`;
  const start = sql.indexOf(marker);
  expect(start, table).toBeGreaterThanOrEqual(0);
  const open = sql.indexOf("(", start);
  let depth = 0;
  for (let i = open; i < sql.length; i += 1) {
    if (sql[i] === "(") {
      depth += 1;
    } else if (sql[i] === ")") {
      depth -= 1;
      if (depth === 0) {
        return sql.slice(open + 1, i);
      }
    }
  }
  throw new Error(`unclosed create table ${table}`);
}

describe("identity tables", () => {
  it("creates the six tables without org_id or row level security", () => {
    const sql = identitySql();
    for (const table of [
      "users",
      "identity_keys",
      "otp_challenges",
      "passkey_credentials",
      "passkey_challenges",
      "sessions",
    ]) {
      expect(sql).toContain(`CREATE TABLE "identity"."${table}"`);
    }
    expect(sql).toContain("email_bidx");
    expect(sql).toContain("code_hash");
    expect(sql).toContain("cose_key");
    expect(sql).toContain("sign_count");
    expect(sql).toContain("access_hash");
    expect(sql).toContain("refresh_hash");
    expect(sql).toContain("refresh_family");
    expect(sql).toContain("replaced_by");
    expect(sql).toContain("'au'");
    expect(sql).toContain("'register'");
    expect(sql).toContain("'authenticate'");
    expect(sql).not.toMatch(/\borg_id\b/);
    expect(sql).not.toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).not.toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).not.toContain("ON DELETE CASCADE");
    expect(sql).not.toContain("DEFAULT");
    expect(sql).toContain(
      'CREATE INDEX "otp_challenges_email_bidx_idx" ON "identity"."otp_challenges" USING btree ("email_bidx")',
    );
    expect(sql).toContain(
      'CREATE INDEX "sessions_refresh_family_idx" ON "identity"."sessions" USING btree ("refresh_family")',
    );
    expect(sql).not.toContain("CREATE UNIQUE INDEX");
  });

  describe("migration 0011", () => {
    it("contains each column, check and index for operator identity primitives", () => {
      const sql = migration0011Sql();

      // Columns
      expect(sql).toContain('"kind"');
      expect(sql).toContain('"absolute_expires_at"');
      expect(sql).toContain('"purpose"');
      expect(sql).toContain('"rp_id"');
      expect(sql).toContain('"user_verification"');

      // Checks
      expect(sql).toContain("sessions_kind");
      expect(sql).toContain("sessions_absolute_expiry");
      expect(sql).toContain("otp_challenges_purpose");
      expect(sql).toContain("passkey_challenges_user_verification");

      // Index
      expect(sql).toContain("otp_challenges_email_bidx_purpose_idx");

      // Prohibited operations
      expect(sql).not.toMatch(/\bDROP\b/i);
      expect(sql).not.toMatch(/\bGRANT\b/i);
      expect(sql).not.toMatch(/\bREVOKE\b/i);
      expect(sql).not.toMatch(/ALTER\s+COLUMN\b.*?\bTYPE\b/i);
    });
  });

  describe("migration 0012", () => {
    it("contains each column, check, index and revokes for operator tables", () => {
      const sql = migration0012Sql();

      // Tables
      expect(sql).toContain('CREATE TABLE "identity"."operator_grants"');
      expect(sql).toContain('CREATE TABLE "identity"."operator_events"');

      // operator_grants columns
      expect(sql).toContain('"id" uuid');
      expect(sql).toContain('"user_id" uuid');
      expect(sql).toContain('"role_key" text');
      expect(sql).toContain('"enrolment_code_hash" "bytea"');
      expect(sql).toContain('"granted_at" timestamp with time zone');
      expect(sql).toContain('"enrolment_expires_at" timestamp with time zone');
      expect(sql).toContain('"activated_at" timestamp with time zone');
      expect(sql).toContain('"revoked_at" timestamp with time zone');

      // operator_events columns
      expect(sql).toContain('"action" text');
      expect(sql).toContain('"request_id" text');
      expect(sql).toContain('"occurred_at" timestamp with time zone');

      // Checks
      expect(sql).toContain("operator_grants_role_key");
      expect(sql).toContain("operator_events_action");
      expect(sql).toContain("operator_events_role_key");

      // Indexes
      expect(sql).toContain("operator_grants_user_role_live");
      expect(sql).toContain("operator_grants_user_id_idx");

      // Revokes
      expect(sql).toContain(
        "REVOKE UPDATE, DELETE, TRUNCATE ON TABLE identity.operator_events FROM identity;",
      );
      expect(sql).toContain(
        "REVOKE DELETE, TRUNCATE ON TABLE identity.operator_grants FROM identity;",
      );

      // Prohibited operations
      expect(sql).not.toMatch(/\bDROP\b/i);
      expect(sql).not.toMatch(/\bGRANT\b/i);
      expect(sql).not.toMatch(/ALTER TABLE (?!("identity"\.)?"operator_)/i);
      expect(sql).not.toMatch(/\borg_id\b/i);
      expect(sql).not.toContain("ROW LEVEL SECURITY");
    });
  });

  describe("migration 0019", () => {
    it("contains identity.invitation_emails with its columns, checks, unique index and privileges", () => {
      const sql = migration0019Sql();

      // Table
      expect(sql).toContain('CREATE TABLE "identity"."invitation_emails"');
      const body = createTableBody(sql, "identity", "invitation_emails");
      expect(body).not.toMatch(/\borg_id\b/);

      // Columns
      expect(body).toContain('"invitation_id" uuid PRIMARY KEY NOT NULL');
      expect(body).toContain('"region" text NOT NULL');
      expect(body).toContain('"email" "bytea",');
      expect(body).toContain('"email_bidx" "bytea",');
      expect(body).toContain('"dedupe_key" "bytea",');
      expect(body).toContain('"expires_at" timestamp with time zone NOT NULL');
      expect(body).toContain('"closed_at" timestamp with time zone,');
      expect(body).toContain('"created_at" timestamp with time zone NOT NULL');

      // Checks
      expect(body).toContain(
        `CONSTRAINT "invitation_emails_region_au" CHECK ("identity"."invitation_emails"."region" = 'au')`,
      );
      expect(body).toContain(
        `CONSTRAINT "invitation_emails_payload_set" CHECK (("identity"."invitation_emails"."email" is null and "identity"."invitation_emails"."email_bidx" is null and "identity"."invitation_emails"."dedupe_key" is null) or ("identity"."invitation_emails"."email" is not null and "identity"."invitation_emails"."email_bidx" is not null and "identity"."invitation_emails"."dedupe_key" is not null))`,
      );
      expect(body).toContain(
        `CONSTRAINT "invitation_emails_email_bidx_len" CHECK ("identity"."invitation_emails"."email_bidx" is null or octet_length("identity"."invitation_emails"."email_bidx") = 32)`,
      );
      expect(body).toContain(
        `CONSTRAINT "invitation_emails_dedupe_key_len" CHECK ("identity"."invitation_emails"."dedupe_key" is null or octet_length("identity"."invitation_emails"."dedupe_key") = 32)`,
      );

      // Unique index on dedupe_key
      expect(sql).toContain(
        'CREATE UNIQUE INDEX "invitation_emails_dedupe_key_unique" ON "identity"."invitation_emails" USING btree ("dedupe_key")',
      );

      // Privileges
      expect(sql).toContain("REVOKE UPDATE, TRUNCATE ON identity.invitation_emails FROM identity;");
      expect(sql).toContain(
        "GRANT UPDATE (email, email_bidx, dedupe_key, expires_at, closed_at) ON identity.invitation_emails TO identity;",
      );
      expect(sql).toContain("REVOKE ALL ON identity.invitation_emails FROM app, platform;");
    });
  });

  describe("migration 0030", () => {
    it("creates identity.session_events with six columns, three checks, index and no org_id or request_id", () => {
      const sql = migration0030Sql();

      expect(sql).toContain('CREATE TABLE "identity"."session_events"');
      const body = createTableBody(sql, "identity", "session_events");
      expect(body).not.toMatch(/\borg_id\b/);
      expect(body).not.toMatch(/\brequest_id\b/);

      // Six columns and exact types
      expect(body).toContain('"id" uuid PRIMARY KEY NOT NULL');
      expect(body).toContain('"user_id" uuid NOT NULL');
      expect(body).toContain('"action" text NOT NULL');
      expect(body).toContain('"method" text,');
      expect(body).toContain('"refresh_family" uuid NOT NULL');
      expect(body).toContain('"occurred_at" timestamp with time zone NOT NULL');

      const columnLines = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith('"'));
      expect(columnLines).toHaveLength(6);

      // Three CHECK constraints parsed from the SQL
      const checks = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith('CONSTRAINT "session_events_') && line.includes("CHECK"));
      expect(checks).toHaveLength(3);
      expect(body).toContain(
        `CONSTRAINT "session_events_action" CHECK ("identity"."session_events"."action" in ('signed_in', 'signed_out', 'family_revoked'))`,
      );
      expect(body).toContain(
        `CONSTRAINT "session_events_method" CHECK ("identity"."session_events"."method" is null or "identity"."session_events"."method" in ('passkey', 'totp', 'backup_code', 'factor_setup'))`,
      );
      expect(body).toContain(
        `CONSTRAINT "session_events_method_action" CHECK (("identity"."session_events"."method" is not null) = ("identity"."session_events"."action" = 'signed_in'))`,
      );

      // Amendment A1: no foreign key to identity.users (record outlives erased users)
      expect(sql).not.toContain("session_events_user_id_users_id_fk");
      expect(sql).not.toMatch(/ALTER TABLE "identity"\."session_events".*FOREIGN KEY/i);

      // Index on (user_id, occurred_at)
      expect(sql).toContain(
        'CREATE INDEX "session_events_user_id_occurred_at_idx" ON "identity"."session_events" USING btree ("user_id","occurred_at");',
      );

      // Identity tables have no RLS
      expect(sql).not.toMatch(/ALTER TABLE "identity"\."session_events".*ROW LEVEL SECURITY/i);
    });
  });
});

type Runtime = {
  productOnlyUrl: string;
  passwords: { identity: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(
    readFileSync(path.resolve(DRIZZLE, "../test/.runtime.json"), "utf8"),
  ) as Runtime;
}

// action -> [needs the organisation target, needs the community target, needs a ticket]
const PLATFORM_ACTIONS = {
  community_create: [true, true, true],
  organisation_update: [true, false, false],
  community_update: [true, true, false],
  community_type_create: [false, false, false],
  community_suspend: [true, true, true],
  community_unsuspend: [true, true, true],
  billing_reconcile: [true, false, true],
  price_tag: [false, false, true],
  price_create: [false, false, true],
  price_change: [false, false, true],
  price_sync: [false, false, true],
  tax_settings_change: [false, false, true],
  tax_rate_apply: [true, false, true],
  setup_fee_mark_paid: [true, false, true],
  billing_to_card: [true, false, true],
  billing_to_invoice: [true, false, true],
  special_price_set: [true, false, true],
  special_price_cancel: [true, false, true],
  special_price_end: [true, false, true],
  setup_fee_override: [true, false, true],
  price_move: [true, false, true],
  price_move_cancel: [true, false, true],
  price_move_run: [false, false, true],
  support_request_open: [true, true, true],
  support_request_answer: [true, true, true],
  support_request_close: [true, true, true],
  support_text_remove: [true, true, true],
  giving_receipt_default_update: [false, false, true],
  giving_stripe_emails_off: [true, true, true],
  entitlements_plan_set: [true, false, true],
  entitlements_add_on_add: [true, false, true],
  entitlements_add_on_remove: [true, false, true],
  entitlements_exception_grant: [true, false, true],
  entitlements_exception_revoke: [true, false, true],
  entitlements_allocation_add: [true, true, true],
  entitlements_allocation_remove: [true, true, true],
  entitlements_allocate_all: [true, false, true],
} as const;

// The actions that name one plan, add-on or entitlement key in subject_key.
const KEYED_ACTIONS: ReadonlySet<string> = new Set([
  "entitlements_plan_set",
  "entitlements_add_on_add",
  "entitlements_add_on_remove",
  "entitlements_exception_grant",
  "entitlements_exception_revoke",
  "entitlements_allocation_add",
  "entitlements_allocation_remove",
]);

describe("operator events for platform actions in the database", () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const identityPassword = encodeURIComponent(runtime.passwords.identity);
  const identity = createPlaintextIdentitySql(
    `postgres://identity:${identityPassword}@127.0.0.1:5432/hub_product_only`,
  );

  beforeAll(async () => {
    await applyProductMigrations(direct);
  });

  afterAll(async () => {
    await identity.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  async function insert(
    action: string,
    targets: {
      organisation?: string | null;
      community?: string | null;
      app?: string | null;
      ticket?: string | null;
      subjectKey?: string | null;
    },
  ): Promise<void> {
    await identity`
      insert into identity.operator_events (
        id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference,
        target_organisation_id, target_community_id, target_app_id, subject_key
      ) values (
        ${newId()}, ${newId()}, ${action}, null, null, now(), null, ${targets.ticket ?? null},
        ${targets.organisation ?? null}, ${targets.community ?? null}, ${targets.app ?? null},
        ${targets.subjectKey ?? null}
      )
    `;
  }

  // The App Registry actions (migration 0050): action -> needs the community target. Each names an
  // app and a ticket, and none names an organisation.
  for (const [action, needsCommunity] of [
    ["app_create", false],
    ["app_update", false],
    ["app_listing_set", true],
  ] as const) {
    it(`${action} is written only with an app, a ticket${needsCommunity ? " and a community" : ""}`, async () => {
      const good = {
        app: newId(),
        community: needsCommunity ? newId() : null,
        ticket: "INC-1234",
      };
      await insert(action, good);
      await expect(insert(action, { ...good, app: null })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_target_app",
      });
      await expect(insert(action, { ...good, ticket: null })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_ticket",
      });
      await expect(insert(action, { ...good, organisation: newId() })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_target_organisation",
      });
      await expect(
        insert(action, { ...good, community: needsCommunity ? null : newId() }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_target_community",
      });
    });
  }

  for (const [action, ticket] of [
    ["website_template_upload", null],
    ["website_template_update", "INC-1234"],
    ["website_template_delete", null],
  ] as const) {
    it(`${action} takes ${ticket === null ? "no" : "a"} ticket, and names nothing else`, async () => {
      await insert(action, { ticket });
      for (const [targets, rule] of [
        [{ ticket: ticket === null ? "INC-1234" : null }, "ticket"],
        [{ ticket, app: newId() }, "target_app"],
        [{ ticket, organisation: newId() }, "target_organisation"],
        [{ ticket, community: newId() }, "target_community"],
      ] as const) {
        await expect(insert(action, targets), rule).rejects.toMatchObject({
          code: "23514",
          constraint_name: `operator_events_${rule}`,
        });
      }
    });
  }

  it("still allows every kind the migration before 0079 allowed", async () => {
    const before = readFileSync(path.join(DRIZZLE, "0050_app_registry.sql"), "utf8");
    const list = /"operator_events_action" CHECK \([^\n]*?in \(([^)]*)\)/.exec(before);
    const older = [...list![1]!.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
    expect(older.length).toBeGreaterThan(40);
    const rows = await direct<{ definition: string }[]>`
      select pg_get_constraintdef(oid) as definition from pg_constraint
      where conname = 'operator_events_action'
    `;
    for (const action of older) {
      expect(rows[0]?.definition, action).toContain(`'${action}'`);
    }
  });

  it("refuses an app target on an action that names none", async () => {
    await expect(insert("signed_in", { app: newId() })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_target_app",
    });
  });

  for (const [action, [needsOrganisation, needsCommunity, needsTicket]] of Object.entries(
    PLATFORM_ACTIONS,
  )) {
    it(`${action} is written only with exactly its targets and ticket`, async () => {
      const good = {
        organisation: needsOrganisation ? newId() : null,
        community: needsCommunity ? newId() : null,
        ticket: needsTicket ? "INC-1234" : null,
        subjectKey: KEYED_ACTIONS.has(action) ? "module.giving" : null,
      };
      await insert(action, good);

      if (needsOrganisation) {
        await expect(insert(action, { ...good, organisation: null })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_target_organisation",
        });
      } else {
        await expect(insert(action, { ...good, organisation: newId() })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_target_organisation",
        });
      }
      if (needsCommunity) {
        await expect(insert(action, { ...good, community: null })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_target_community",
        });
      } else {
        await expect(insert(action, { ...good, community: newId() })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_target_community",
        });
      }
      if (needsTicket) {
        await expect(insert(action, { ...good, ticket: null })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_ticket",
        });
        await expect(insert(action, { ...good, ticket: "no" })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_ticket",
        });
      } else {
        await expect(insert(action, { ...good, ticket: "INC-1234" })).rejects.toMatchObject({
          code: "23514",
          constraint_name: "operator_events_ticket",
        });
      }
    });
  }

  it("takes one plan, add-on or entitlement key in subject_key, and nothing else", async () => {
    const base = { organisation: newId(), ticket: "INC-1234" };
    await insert("entitlements_plan_set", { ...base, subjectKey: "starter" });
    await insert("entitlements_add_on_add", { ...base, subjectKey: "extra_sms" });
    await insert("entitlements_exception_grant", { ...base, subjectKey: "module.giving" });
    for (const bad of [
      "module.giving,module.forms",
      "module.giving module.forms",
      "ada@example.com",
      "Starter",
      "a",
      `module.${"a".repeat(60)}`,
      "",
    ]) {
      await expect(
        insert("entitlements_plan_set", { ...base, subjectKey: bad }),
      ).rejects.toMatchObject({ code: "23514" });
    }
  });

  it("refuses a subject_key on an action that names none, and none on one that does", async () => {
    const base = { organisation: newId(), ticket: "INC-1234" };
    await expect(
      insert("entitlements_allocate_all", { ...base, subjectKey: "module.giving" }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_subject_key" });
    await expect(insert("entitlements_plan_set", base)).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_subject_key",
    });
    await expect(insert("signed_in", { subjectKey: "module.giving" })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_subject_key",
    });
  });

  it("refuses an action that is not in the list", async () => {
    await expect(insert("community_delete", {})).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_action",
    });
  });

  it("refuses a target on the existing actions", async () => {
    await expect(insert("signed_in", { organisation: newId() })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_target_organisation",
    });
    await expect(insert("signed_in", { community: newId() })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_target_community",
    });
  });

  it("still writes an existing action with no new target", async () => {
    await insert("signed_in", {});
  });

  it("has no foreign key on the new target columns", async () => {
    const rows = await direct<{ conname: string }[]>`
      select conname from pg_constraint
      where conrelid = 'identity.operator_events'::regclass and contype = 'f'
        and conname like '%target_%'
    `;
    expect(rows.map((row) => row.conname)).toEqual(["operator_events_target_user_id_users_id_fk"]);
  });
});
