import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations, type MigrationReport } from "../src/migrate.js";
import {
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
  passwords: { identity: string; platform: string };
};

type Journal = { entries: { idx: number; tag: string }[] };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function roleDatabaseUrl(directDbUrl: string, role: "identity" | "platform", password: string) {
  const url = new URL(directDbUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function bytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

// The migration that adds the plan price tables is the one tagged `_plan_prices`.
function planPricesIdx(): number {
  const journal = JSON.parse(
    readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
  ) as Journal;
  const entries = journal.entries.filter((entry) => entry.tag.endsWith("_plan_prices"));
  expect(entries).toHaveLength(1);
  return entries[0]!.idx;
}

// action -> [needs the organisation target, needs a ticket]
const NEW_ACTIONS = {
  price_tag: [false, true],
  price_create: [false, true],
  price_change: [false, true],
  price_sync: [false, true],
  tax_settings_change: [false, true],
  tax_rate_apply: [true, true],
  setup_fee_mark_paid: [true, true],
} as const;

describe("plan prices migration", () => {
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;
  let folder: string;
  let report: MigrationReport;
  const preOrganisation = newId();
  const preCommunityEventId = newId();
  const preSignedInEventId = newId();
  const preReconcileEventId = newId();

  beforeAll(async () => {
    const runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    identitySql = createPlaintextIdentitySql(
      roleDatabaseUrl(database.url, "identity", runtime.passwords.identity),
    );
    platformSql = createPlaintextPlatformSql(
      roleDatabaseUrl(database.url, "platform", runtime.passwords.platform),
    );

    const idx = planPricesIdx();
    folder = mkdtempSync(path.join(tmpdir(), "hub-db-plan-prices-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.filter((entry) => entry.idx < idx);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    await applyMigrations({ sql, folder, table: "__drizzle_migrations" });

    // Rows that exist before the migration: an account, and operator events with their old rules.
    await platformSql`
      insert into platform.organisations (id, slug, region, kind)
      values (${preOrganisation}::uuid, ${`org-${newId().replaceAll("-", "")}`}, 'au', 'explicit')
    `;
    await platformSql`
      insert into platform.billing_accounts (organisation_id, mode, plan_lookup_key)
      values (${preOrganisation}::uuid, 'self_serve', 'growth_monthly')
    `;
    const operator = newId();
    await identitySql`
      insert into identity.users (id, region, email, email_bidx)
      values (${operator}, 'au', ${bytes32()}, ${bytes32()})
    `;
    await identitySql`
      insert into identity.operator_events (
        id, user_id, action, occurred_at, ticket_reference, target_organisation_id, target_community_id
      ) values
        (${preCommunityEventId}, ${operator}, 'community_create', now(), 'INC-1234', ${newId()}, ${newId()}),
        (${preReconcileEventId}, ${operator}, 'billing_reconcile', now(), 'INC-1235', ${newId()}, null),
        (${preSignedInEventId}, ${operator}, 'signed_in', now(), null, null, null)
    `;

    cpSync(DRIZZLE, folder, { recursive: true });
    const full = JSON.parse(
      readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
    ) as Journal;
    full.entries = full.entries.filter((entry) => entry.idx <= idx);
    writeFileSync(journalPath, JSON.stringify(full, null, 2));
    report = await applyMigrations({ sql, folder, table: "__drizzle_migrations" });
  }, 180_000);

  afterAll(async () => {
    await identitySql?.end({ timeout: 1 });
    await platformSql?.end({ timeout: 1 });
    await sql?.end({ timeout: 1 });
    if (folder) {
      rmSync(folder, { recursive: true, force: true });
    }
    await database?.drop();
  }, 120_000);

  async function insertEvent(
    action: string,
    targets: { organisation?: string | null; community?: string | null; ticket?: string | null },
  ): Promise<void> {
    await identitySql`
      insert into identity.operator_events (
        id, user_id, action, occurred_at, ticket_reference, target_organisation_id, target_community_id
      ) values (
        ${newId()}, ${newId()}, ${action}, now(), ${targets.ticket ?? null},
        ${targets.organisation ?? null}, ${targets.community ?? null}
      )
    `;
  }

  it("applies exactly this migration on top of the previous ones", () => {
    expect(report.applied).toHaveLength(1);
    expect(report.applied[0]).toMatch(/_plan_prices$/);
  });

  it("leaves existing billing accounts with every new column null", async () => {
    const [row] = await platformSql<Record<string, unknown>[]>`
      select plan_lookup_key, setup_fee_paid_at, checkout_session_id,
             checkout_session_expires_at, stripe_price_id
      from platform.billing_accounts where organisation_id = ${preOrganisation}::uuid
    `;
    expect(row).toEqual({
      plan_lookup_key: "growth_monthly",
      setup_fee_paid_at: null,
      checkout_session_id: null,
      checkout_session_expires_at: null,
      stripe_price_id: null,
    });
  });

  it("keeps the operator events written before it", async () => {
    const rows = await sql<{ id: string; action: string; ticket_reference: string | null }[]>`
      select id, action, ticket_reference from identity.operator_events
      where id in (${preCommunityEventId}, ${preReconcileEventId}, ${preSignedInEventId})
      order by action
    `;
    expect(rows.map((r) => [r.action, r.ticket_reference])).toEqual([
      ["billing_reconcile", "INC-1235"],
      ["community_create", "INC-1234"],
      ["signed_in", null],
    ]);
  });

  for (const [action, [needsOrganisation]] of Object.entries(NEW_ACTIONS)) {
    it(`${action} is accepted with a ticket${needsOrganisation ? " and an organisation target" : ""}, and refused otherwise`, async () => {
      const good = {
        ticket: "INC-4321",
        organisation: needsOrganisation ? newId() : null,
      };
      await insertEvent(action, good);
      await expect(insertEvent(action, { ...good, ticket: null })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_ticket",
      });
      await expect(insertEvent(action, { ...good, ticket: "no" })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_ticket",
      });
      await expect(insertEvent(action, { ...good, community: newId() })).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_target_community",
      });
      await expect(
        insertEvent(action, { ...good, organisation: needsOrganisation ? null : newId() }),
      ).rejects.toMatchObject({
        code: "23514",
        constraint_name: "operator_events_target_organisation",
      });
    });
  }

  it("a user target is refused on every new action", async () => {
    for (const action of Object.keys(NEW_ACTIONS)) {
      await expect(
        identitySql`
          insert into identity.operator_events (
            id, user_id, action, occurred_at, ticket_reference, target_user_id, target_organisation_id
          ) values (
            ${newId()}, ${newId()}, ${action}, now(), 'INC-4321', ${newId()},
            ${NEW_ACTIONS[action as keyof typeof NEW_ACTIONS][0] ? newId() : null}
          )
        `,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_target" });
    }
  });

  it("a role key is refused on every new action", async () => {
    for (const action of Object.keys(NEW_ACTIONS)) {
      await expect(
        identitySql`
          insert into identity.operator_events (
            id, user_id, action, role_key, occurred_at, ticket_reference, target_organisation_id
          ) values (
            ${newId()}, ${newId()}, ${action}, 'platform_admin', now(), 'INC-4321',
            ${NEW_ACTIONS[action as keyof typeof NEW_ACTIONS][0] ? newId() : null}
          )
        `,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_role_key" });
    }
  });

  it("still requires a ticket on the actions that had one, and a target on community_create", async () => {
    await expect(
      insertEvent("community_create", { organisation: newId(), community: newId() }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });
    await expect(insertEvent("billing_reconcile", { organisation: newId() })).rejects.toMatchObject(
      { code: "23514", constraint_name: "operator_events_ticket" },
    );
    await expect(
      insertEvent("organisation_update", { ticket: "INC-1234", organisation: newId() }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });
  });

  it("still refuses an action that is not in the list", async () => {
    await expect(insertEvent("price_delete", { ticket: "INC-4321" })).rejects.toMatchObject({
      code: "23514",
      constraint_name: "operator_events_action",
    });
  });
});
