import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations } from "@community-hub/db";
import { createPlaintextDirectSql } from "@community-hub/db/plaintext";

import { MINOR_RESEAL } from "./minor-reseal.js";

type Runtime = {
  productOnlyUrl: string;
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

// Every foreign key to app.persons, by the table that holds it. The purge handles each one: it
// deletes or unlinks the rows (or, for user_links, skips a linked contact). A new foreign key fails this
// test until the purge handles it and the list here names it (spec Data; ADR 0021 pattern).
// giving_statements is not in the function: its rows go by their key's ON DELETE CASCADE (ADR 0057).
const PURGE_HANDLED_FOREIGN_KEY_TABLES = [
  "certificate_requests",
  "donations",
  "event_rsvps",
  "form_submissions",
  "giving_statements",
  "group_members",
  "guardian_links",
  "invitations",
  "life_events",
  "memberships",
  "pastoral_notes",
  "person_activity",
  "person_tag_links",
  "shop_orders",
  "user_links",
  "volunteers",
] as const;

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

describe("minor re-seal catalog", () => {
  let migrator: ReturnType<typeof createPlaintextDirectSql>;

  beforeAll(async () => {
    migrator = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    await applyProductMigrations(migrator);
  });

  afterAll(async () => {
    await migrator.end({ timeout: 1 });
  });

  it("pin 8: every bytea column of app.persons and app.life_events is re-sealed or indexed", async () => {
    const rows = await migrator<{ table_name: string; column_name: string }[]>`
      select table_name, column_name
      from information_schema.columns
      where table_schema = 'app'
        and table_name in ('persons', 'life_events')
        and data_type = 'bytea'
      order by table_name, column_name
    `;
    const dbColumns = rows.map((r) => `${r.table_name}.${r.column_name}`);

    const classified = [
      ...MINOR_RESEAL.persons.sealed.map((c) => `persons.${c}`),
      ...MINOR_RESEAL.persons.index.map((c) => `persons.${c}`),
      ...MINOR_RESEAL.life_events.sealed.map((c) => `life_events.${c}`),
    ];

    const unclassified = dbColumns.filter((c) => !classified.includes(c));
    expect(unclassified).toEqual([]);

    const missingFromDb = classified.filter((c) => !dbColumns.includes(c));
    expect(missingFromDb).toEqual([]);
  });

  it("pin 9: every foreign key to app.persons is handled by the purge", async () => {
    const rows = await migrator<{ table_name: string }[]>`
      select distinct c_rel.relname as table_name
      from pg_constraint c
      join pg_class c_rel on c_rel.oid = c.conrelid
      join pg_namespace c_ns on c_ns.oid = c_rel.relnamespace
      join pg_class f_rel on f_rel.oid = c.confrelid
      join pg_namespace f_ns on f_ns.oid = f_rel.relnamespace
      where c.contype = 'f'
        and f_ns.nspname = 'app'
        and f_rel.relname = 'persons'
    `;
    const fkTables = rows.map((r) => r.table_name);
    expect(fkTables.length).toBeGreaterThan(0);

    const unhandled = fkTables.filter(
      (t) => !(PURGE_HANDLED_FOREIGN_KEY_TABLES as readonly string[]).includes(t),
    );
    expect(unhandled).toEqual([]);
  });
});
