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
type Row = {
  state?: string;
  problem?: string | null;
  siteId?: string | null;
  label?: string;
  address?: string | null;
  checkedAgo?: string;
};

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
    const siteRef = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.websites
          (org_id, community_id, site_ref, site_id, label, address, state, problem,
           requested_by_user_id, created_at, updated_at, checked_at)
        values (${scope.orgId}, ${scope.communityId}, ${siteRef}, ${row.siteId ?? null},
          ${row.label ?? "st-anne"}, ${row.address ?? null}, ${row.state ?? "requested"},
          ${row.problem ?? null}, ${newId()}, now(), now(),
          now() - ${row.checkedAgo ?? "0 seconds"}::interval)
      `;
    });
    return siteRef;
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
      expect(await asApp(sql, other, (tx) => tx`select site_ref from app.websites`)).toEqual([]);
      const changed = await asApp(
        sql,
        other,
        (tx) => tx`update app.websites set label = 'taken-over' returning site_ref`,
      );
      expect(changed).toHaveLength(0);
    }
    const refused = await failureOf(() =>
      asApp(
        sql,
        sibling,
        (tx) => tx`
          insert into app.websites
            (org_id, community_id, site_ref, label, requested_by_user_id, created_at, updated_at,
             checked_at)
          values (${mine.orgId}, ${mine.communityId}, ${newId()}, 'st-anne', ${newId()}, now(),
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

  it.each<[string, Row]>([
    ["websites_state", { state: "live", siteId: "s-0" }],
    ["websites_problem", { state: "failed", problem: "other" }],
    ["websites_problem_pair", { state: "failed" }],
    ["websites_problem_pair", { problem: "build_failed" }],
    ["websites_site_id_pair", { state: "building" }],
    ["websites_label", { label: "St-Anne" }],
    ["websites_label", { label: "st--anne" }],
    ["websites_label", { label: "ab" }],
    ["websites_address", { address: "http://st-anne.example.test" }],
    ["websites_address", { address: "https://st-anne.example.test/path" }],
  ])("refuses a row that breaks %s", async (name, row) => {
    const refused = await failureOf(() => website(scopeOf(), row));
    expect(refused.code).toBe("23514");
    expect(refused.constraint_name).toBe(name);
  });

  it("never lets the service change whose website it is", async () => {
    const scope = scopeOf();
    await website(scope);
    for (const column of ["org_id", "community_id", "created_at"]) {
      const refused = await failureOf(() =>
        asApp(sql, scope, (tx) => tx.unsafe(`update app.websites set ${column} = ${column}`)),
      );
      expect(refused.code, column).toBe("42501");
    }
  });

  it("lists the websites that wait, the longest first, and answers ids only", async () => {
    await sql`delete from app.websites`;
    const old = scopeOf();
    const older = scopeOf();
    const built = scopeOf();
    await website(old, { checkedAgo: "40 seconds" });
    await website(older, { state: "removing", siteId: "s-1", checkedAgo: "2 minutes" });
    await website(built, { state: "ready", siteId: "s-2", checkedAgo: "16 minutes" });
    await website(scopeOf(), { checkedAgo: "10 seconds" });
    await website(scopeOf(), { state: "ready", siteId: "s-3", checkedAgo: "14 minutes" });
    await website(scopeOf(), {
      state: "failed",
      problem: "build_failed",
      checkedAgo: "2 days",
    });
    const due = await sql.begin(async (tx) => {
      await tx.unsafe("set local role app");
      return tx`select * from app.due_website_communities(500)`;
    });
    expect(due.map((row) => ({ ...row }))).toEqual(
      [built, older, old].map((s) => ({ org_id: s.orgId, community_id: s.communityId })),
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

  it("lets a custom role hold the two website permissions", async () => {
    const [row] = await sql<{ def: string }[]>`
      select pg_get_constraintdef(oid) as def from pg_constraint
      where conname = 'custom_role_permissions_permission'
    `;
    expect(row?.def).toContain("website.manage");
    expect(row?.def).toContain("website.edit");
  });
});
