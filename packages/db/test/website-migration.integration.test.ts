import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };
type Row = { state?: string; address?: string; publishedAt?: string; checkedAgo?: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): { directUrl: string } {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as {
    directUrl: string;
  };
}

async function asApp<T>(sql: Sql, scope: Scope, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
    await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    return work(tx);
  })) as T;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  expect(caught, "the statement was expected to be refused").not.toBeNull();
  return caught as { code?: string; constraint_name?: string; message: string };
}

const scopeOf = (): Scope => ({ orgId: newId(), communityId: newId() });

describe("website migration 0081", () => {
  let database: FreshDatabase;
  let sql: Sql;

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  });

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
    await database?.drop();
  });

  async function website(scope: Scope, row: Row = {}): Promise<string> {
    const siteId = `site-${newId()}`;
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.websites
          (org_id, community_id, site_id, address, state, first_published_at, created_at,
           updated_at, checked_at)
        values (${scope.orgId}, ${scope.communityId}, ${siteId},
          ${row.address ?? "https://st-anne.example.test"}, ${row.state ?? "ready"},
          ${row.publishedAt ?? null}, now(), now(),
          now() - ${row.checkedAgo ?? "0 seconds"}::interval)
      `;
    });
    return siteId;
  }

  it("forces row level security", async () => {
    const [row] = await sql<{ on: boolean; forced: boolean }[]>`
      select relrowsecurity as on, relforcerowsecurity as forced
      from pg_class where oid = 'app.websites'::regclass
    `;
    expect(row).toEqual({ on: true, forced: true });
  });

  it("keeps one community's website from another, in the same organisation too", async () => {
    const mine = scopeOf();
    await website(mine);
    const sibling = { orgId: mine.orgId, communityId: newId() };
    for (const other of [sibling, scopeOf()]) {
      expect(await asApp(sql, other, (tx) => tx`select site_id from app.websites`)).toEqual([]);
      const changed = await asApp(
        sql,
        other,
        (tx) => tx`update app.websites set state = 'suspended' returning site_id`,
      );
      expect(changed).toHaveLength(0);
    }
    const refused = await failureOf(() =>
      asApp(
        sql,
        sibling,
        (tx) => tx`
          insert into app.websites
            (org_id, community_id, site_id, address, created_at, updated_at, checked_at)
          values (${mine.orgId}, ${mine.communityId}, 's-0', 'https://st-anne.example.test', now(),
            now(), now())
        `,
      ),
    );
    expect(refused.code).toBe("42501");
  });

  it("holds one website for a community", async () => {
    const scope = scopeOf();
    await website(scope);
    expect((await failureOf(() => website(scope))).code).toBe("23505");
  });

  it("gives a website to one community only", async () => {
    const siteId = await website(scopeOf());
    const other = scopeOf();
    const refused = await failureOf(() =>
      asApp(
        sql,
        other,
        (tx) => tx`
          insert into app.websites
            (org_id, community_id, site_id, address, created_at, updated_at, checked_at)
          values (${other.orgId}, ${other.communityId}, ${siteId}, 'https://st-bede.example.test',
            now(), now(), now())
        `,
      ),
    );
    expect(refused.constraint_name).toBe("websites_site_id_unique");
  });

  it.each<[string, Row]>([
    ["websites_state", { state: "building" }],
    ["websites_address", { address: "http://st-anne.example.test" }],
    ["websites_address", { address: "https://st-anne.example.test/path" }],
    ["websites_published_pair", { publishedAt: "2026-12-31T03:00:00Z" }],
  ])("refuses a row that breaks %s", async (name, row) => {
    const refused = await failureOf(() => website(scopeOf(), row));
    expect(refused.code).toBe("23514");
    expect(refused.constraint_name).toBe(name);
  });

  it("never lets the service change whose website it is", async () => {
    const scope = scopeOf();
    await website(scope);
    for (const column of ["org_id", "community_id", "site_id", "created_at"]) {
      const refused = await failureOf(() =>
        asApp(sql, scope, (tx) => tx.unsafe(`update app.websites set ${column} = ${column}`)),
      );
      expect(refused.code, column).toBe("42501");
    }
  });

  it("lists the websites not asked about for 15 minutes, the longest first, and answers ids only", async () => {
    await sql`delete from app.websites`;
    const old = scopeOf();
    const older = scopeOf();
    await website(old, { checkedAgo: "16 minutes" });
    await website(older, { state: "suspended", checkedAgo: "2 days" });
    await website(scopeOf(), { checkedAgo: "14 minutes" });
    const due = await sql.begin(async (tx) => {
      await tx.unsafe("set local role app");
      return tx`select * from app.due_website_communities(500)`;
    });
    expect(due.map((row) => ({ ...row }))).toEqual(
      [older, old].map((s) => ({ org_id: s.orgId, community_id: s.communityId })),
    );
  });

  it("answers the list only outside a community, and within its limit", async () => {
    const inside = await failureOf(() =>
      asApp(sql, scopeOf(), (tx) => tx`select * from app.due_website_communities(10)`),
    );
    expect(inside.message).toContain("tenant scope must not be set");
    for (const limit of [0, 501]) {
      const refused = await failureOf(
        () => sql`select * from app.due_website_communities(${limit})`,
      );
      expect(refused.message).toContain("limit must be between 1 and 500");
    }
  });

  it("records an operator giving out and taking back a website", async () => {
    const add = (action: string, community: string | null) => sql`
      insert into identity.operator_events
        (id, user_id, action, occurred_at, target_organisation_id, target_community_id)
      values (${newId()}, ${newId()}, ${action}, now(), ${newId()}, ${community})
    `;
    for (const action of ["website_assign", "website_unassign"]) {
      await add(action, newId());
      expect((await failureOf(() => add(action, null))).constraint_name).toBe(
        "operator_events_target_community",
      );
    }
  });

  it("lets a custom role hold the two website permissions", async () => {
    const [row] = await sql<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint
      where conname = 'custom_role_permissions_permission'
    `;
    expect(row?.def).toContain("website.manage");
    expect(row?.def).toContain("website.edit");
  });
});
