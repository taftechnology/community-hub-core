import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId } from "../src/ids.js";
import { applyMigrations } from "../src/migrate.js";
import { createPlaintextDirectSql } from "../src/plaintext.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = { directUrl: string };
type Sql = ReturnType<typeof createPlaintextDirectSql>;
type Tx = Parameters<Parameters<Sql["begin"]>[1]>[0];
type Scope = { orgId: string; communityId: string };

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");
const MIGRATION = "0062_broadcasts.sql";
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");
const TABLES = ["broadcast_recipients", "broadcasts", "email_unsubscribes"];

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

async function asApp<T>(sql: Sql, scope: Scope | null, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx.unsafe("set local role app");
    if (scope !== null) {
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
    }
    return work(tx);
  })) as T;
}

function findPostgresError(
  error: unknown,
): { code?: string; constraint_name?: string; message?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string; message?: string };
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return null;
}

async function failureOf(work: () => Promise<unknown>) {
  let caught: unknown = null;
  try {
    await work();
  } catch (error) {
    caught = error;
  }
  const found = findPostgresError(caught);
  expect(found, "the statement was expected to be refused").not.toBeNull();
  return found ?? {};
}

type Over = Partial<{
  id: string;
  clientKey: string;
  status: string;
  scheduled: string;
  next: string;
  lease: string | null;
  deleted: boolean;
  subject: Buffer | null;
  body: Buffer | null;
  started: string | null;
}>;

describe("broadcasts migration 0062", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`bc-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`bc-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  async function adult(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, null, 1, false, 'declared_adult', 'Synthetic', 'Adult')
      `;
    });
    return id;
  }

  // Intervals are relative to now(), as "-1 hour".
  async function broadcast(scope: Scope, over: Over = {}, as: Scope = scope): Promise<string> {
    const id = over.id ?? newId();
    const deleted = over.deleted ?? false;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.broadcasts
          (org_id, community_id, id, client_key, created_by, status, subject, body, scheduled_at,
           next_attempt_at, lease_until, deleted_at, started_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.clientKey ?? newId()}, ${newId()},
          ${over.status ?? "scheduled"},
          ${over.subject === undefined ? (deleted ? null : BLOB) : over.subject},
          ${over.body === undefined ? (deleted ? null : BLOB) : over.body},
          now() + ${over.scheduled ?? "-1 hour"}::interval,
          now() + ${over.next ?? "-1 hour"}::interval,
          now() + ${over.lease ?? null}::interval,
          case when ${deleted}::boolean then now() end,
          now() + ${over.started ?? null}::interval)
      `;
    });
    return id;
  }

  async function recipient(
    scope: Scope,
    broadcastId: string,
    personId: string,
    over: Partial<{ status: string; attempted: string | null; hash: Buffer | null }> = {},
    as: Scope = scope,
  ): Promise<void> {
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.broadcast_recipients
          (org_id, community_id, broadcast_id, person_id, status, attempted_at, token_hash)
        values (${scope.orgId}, ${scope.communityId}, ${broadcastId}, ${personId},
          ${over.status ?? "pending"}, now() + ${over.attempted ?? null}::interval,
          ${over.hash ?? null})
      `;
    });
  }

  async function block(scope: Scope, personId: string, as: Scope = scope): Promise<void> {
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.email_unsubscribes
          (org_id, community_id, email_bidx, person_id, created_at, source)
        values (${scope.orgId}, ${scope.communityId}, ${BLOB}, ${personId}, now(), 'link')
      `;
    });
  }

  const hash = () => Buffer.from(`${newId()}`.replaceAll("-", "").repeat(2), "hex");

  async function count(scope: Scope, table: string): Promise<number> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx.unsafe(`select count(*)::int as n from app.${table}`);
      return (rows[0] as { n: number }).n;
    });
  }

  async function seed(scope: Scope) {
    const person = await adult(scope);
    const id = await broadcast(scope);
    await recipient(scope, id, person);
    await block(scope, person);
    return { person, id };
  }

  // Run as the superuser, so no test sees another's due messages or old recipients.
  async function clear(): Promise<void> {
    await sql`delete from app.broadcast_recipients`;
    await sql`delete from app.broadcasts`;
  }

  const claim = (limit = 50) =>
    asApp(
      sql,
      null,
      (tx) =>
        tx<
          { org_id: string; community_id: string; broadcast_id: string; lease_token: string }[]
        >`select * from app.claim_due_broadcasts(${limit})`,
    );

  beforeAll(async () => {
    database = await freshDatabase(loadRuntime().directUrl);
    sql = createPlaintextDirectSql(database.url);
    await applyMigrations({ sql, folder: DRIZZLE, table: "__drizzle_migrations" });
  }, 60_000);

  afterAll(async () => {
    await sql.end({ timeout: 1 });
    await database.drop();
  });

  describe("tenancy", () => {
    it("has RLS and FORCE RLS on all three tables", async () => {
      const rows = await sql<{ relname: string; rls: boolean; forced: boolean }[]>`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ${sql(TABLES)}
        order by c.relname
      `;
      expect(rows).toEqual(TABLES.map((relname) => ({ relname, rls: true, forced: true })));
    });

    it("keeps another organisation and another community from reading or writing a row", async () => {
      const first = await community();
      const other = await community();
      const sibling = await community(first.orgId);
      const { person, id } = await seed(first);

      for (const scope of [other, sibling]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          expect(
            await tx`update app.broadcasts set status = 'stopped' where id = ${id} returning 1`,
          ).toHaveLength(0);
          expect(
            await tx`update app.broadcast_recipients set status = 'sent' where broadcast_id = ${id} returning 1`,
          ).toHaveLength(0);
        });
        expect((await failureOf(() => broadcast(first, {}, scope))).code).toBe("42501");
        expect((await failureOf(() => recipient(first, id, newId(), {}, scope))).code).toBe(
          "42501",
        );
        expect((await failureOf(() => block(first, person, scope))).code).toBe("42501");
      }
      for (const table of TABLES) {
        expect(await count(first, table), table).toBe(1);
      }
    });

    it("refuses a recipient that names another community's message", async () => {
      const scope = await community();
      const other = await community(scope.orgId);
      const foreign = await broadcast(other);
      const failure = await failureOf(() => recipient(scope, foreign, newId()));
      expect(failure.constraint_name).toBe("broadcast_recipients_broadcast_fk");
    });
  });

  describe("the checks", () => {
    it("keeps subject and body null exactly when the message is deleted", async () => {
      const scope = await community();
      await broadcast(scope, { deleted: true });
      for (const over of [
        { subject: null },
        { body: null },
        { deleted: true, subject: BLOB },
        { deleted: true, body: BLOB },
      ] satisfies Over[]) {
        expect((await failureOf(() => broadcast(scope, over))).constraint_name).toBe(
          "broadcasts_text_deleted",
        );
      }
    });

    it("refuses an unknown status on a message and on a recipient", async () => {
      const scope = await community();
      expect((await failureOf(() => broadcast(scope, { status: "queued" }))).constraint_name).toBe(
        "broadcasts_status",
      );
      const id = await broadcast(scope);
      expect(
        (await failureOf(() => recipient(scope, id, newId(), { status: "queued" })))
          .constraint_name,
      ).toBe("broadcast_recipients_status");
    });

    it("keeps one message per client key, one row per person, one token and one block", async () => {
      const scope = await community();
      const clientKey = newId();
      const id = await broadcast(scope, { clientKey });
      expect((await failureOf(() => broadcast(scope, { clientKey }))).constraint_name).toBe(
        "broadcasts_client_key_unique",
      );
      await broadcast(await community(), { clientKey });

      const person = newId();
      const token = hash();
      await recipient(scope, id, person, { hash: token });
      expect((await failureOf(() => recipient(scope, id, person))).code).toBe("23505");
      expect(
        (await failureOf(() => recipient(scope, id, newId(), { hash: token }))).constraint_name,
      ).toBe("broadcast_recipients_token_hash_unique");

      await block(scope, person);
      expect((await failureOf(() => block(scope, person))).code).toBe("23505");
      // The same address for a second person is its own block.
      await block(scope, newId());
    });
  });

  describe("what the app role can change", () => {
    it("holds UPDATE on the named columns only", async () => {
      const rows = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ${sql(TABLES)}
        order by table_name, column_name
      `;
      const granted = (table: string) =>
        rows.filter((r) => r.table_name === table).map((r) => r.column_name);
      expect(granted("broadcasts")).toEqual(
        [
          "status",
          "stop_reason",
          "subject",
          "body",
          "started_at",
          "finished_at",
          "deleted_at",
          "next_attempt_at",
          "lease_token",
          "lease_until",
          "people_count",
          "sent_count",
          "failed_count",
          "unsure_count",
          "not_sent_count",
          // Added by 0063, to move a waiting announcement.
          "scheduled_at",
        ].sort(),
      );
      expect(granted("broadcast_recipients")).toEqual(["attempted_at", "status", "token_hash"]);
      // Added by 0063, to lift a block and to set it again.
      expect(granted("email_unsubscribes")).toEqual(["created_at", "lifted_at"]);
    });

    it.each([
      ["broadcasts", "client_key = gen_random_uuid()"],
      ["broadcasts", "created_by = gen_random_uuid()"],
      ["broadcasts", "community_id = gen_random_uuid()"],
      ["broadcast_recipients", "person_id = gen_random_uuid()"],
      ["broadcast_recipients", "broadcast_id = gen_random_uuid()"],
      ["email_unsubscribes", "source = 'x'"],
      ["email_unsubscribes", "person_id = gen_random_uuid()"],
      ["email_unsubscribes", "email_bidx = '\\x00'::bytea"],
    ])("refuses the app role updating %s: %s", async (table, assignment) => {
      const scope = await community();
      await seed(scope);
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx.unsafe(`update app.${table} set ${assignment}`);
        }),
      );
      expect(failure.code).toBe("42501");
    });

    // Staff delete sets deleted_at. Rows go only through the definer functions.
    it.each(TABLES)("refuses the app role deleting from %s", async (table) => {
      const scope = await community();
      await seed(scope);
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx.unsafe(`delete from app.${table}`);
        }),
      );
      expect(failure.code).toBe("42501");
      expect(await count(scope, table)).toBe(1);
    });

    it("lets the app role delete a message's text and move a recipient on", async () => {
      const scope = await community();
      const { id } = await seed(scope);
      await asApp(sql, scope, async (tx) => {
        await tx`
          update app.broadcasts set subject = null, body = null, deleted_at = now(), status = 'stopped'
          where id = ${id}
        `;
        await tx`
          update app.broadcast_recipients set status = 'sending', attempted_at = now(), token_hash = ${hash()}
          where broadcast_id = ${id}
        `;
      });
    });
  });

  describe("the three functions", () => {
    const calls = [
      "select * from app.claim_due_broadcasts(1)",
      "select * from app.resolve_unsubscribe('\\x00'::bytea)",
      "select app.purge_broadcast_recipients(1)",
    ];

    it.each(calls)("refuses a tenant scope: %s", async (call) => {
      const scope = await community();
      for (const settings of [
        ["app.org_id"],
        ["app.community_id"],
        ["app.org_id", "app.community_id"],
      ]) {
        const failure = await failureOf(() =>
          asApp(sql, null, async (tx) => {
            for (const setting of settings) {
              await tx`select set_config(${setting}, ${scope.orgId}, true)`;
            }
            await tx.unsafe(call);
          }),
        );
        expect(failure.message).toContain("tenant scope must not be set");
      }
    });

    it("is owned by migrator, fixes its search path and is granted to app only", async () => {
      const rows = await sql<
        {
          proname: string;
          result: string;
          owner: string;
          definer: boolean;
          config: string[] | null;
          app: boolean;
          pub: boolean;
        }[]
      >`
        select p.proname, pg_get_function_result(p.oid) as result, r.rolname as owner,
          p.prosecdef as definer, p.proconfig as config,
          has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app'
          and p.proname in ('claim_due_broadcasts', 'resolve_unsubscribe', 'purge_broadcast_recipients')
        order by p.proname
      `;
      expect(rows.map((r) => r.result)).toEqual([
        "TABLE(org_id uuid, community_id uuid, broadcast_id uuid, lease_token uuid)",
        "integer",
        "TABLE(org_id uuid, community_id uuid, broadcast_id uuid)",
      ]);
      for (const row of rows) {
        expect(row, row.proname).toMatchObject({
          owner: "migrator",
          definer: true,
          config: ["search_path=pg_catalog, app"],
          app: true,
          pub: false,
        });
      }
    });

    it("claims the due messages of two communities and leases each for 2 minutes", async () => {
      await clear();
      const first = await community();
      const second = await community();
      const a = await broadcast(first, { next: "-2 hour" });
      const b = await broadcast(second, { status: "sending", lease: "-1 second" });
      const rows = await claim();
      expect(rows.map((r) => [r.org_id, r.community_id, r.broadcast_id])).toEqual(
        expect.arrayContaining([
          [first.orgId, first.communityId, a],
          [second.orgId, second.communityId, b],
        ]),
      );
      expect(rows).toHaveLength(2);
      const stored = await sql<{ lease_token: string; seconds: number }[]>`
        select lease_token, extract(epoch from lease_until - now())::int as seconds
        from app.broadcasts order by id
      `;
      expect(stored.map((s) => s.lease_token).sort()).toEqual(
        rows.map((r) => r.lease_token).sort(),
      );
      for (const row of stored) {
        expect(row.seconds).toBeGreaterThan(100);
        expect(row.seconds).toBeLessThanOrEqual(120);
      }
      expect(await claim()).toHaveLength(0);
    });

    it("takes the longest-waiting message first and no more than the limit", async () => {
      await clear();
      const scope = await community();
      await broadcast(scope, { next: "-1 minute" });
      const oldest = await broadcast(scope, { next: "-3 hour" });
      expect((await claim(1)).map((r) => r.broadcast_id)).toEqual([oldest]);
    });

    it.each([
      ["scheduled in the future", { scheduled: "1 minute" }],
      ["paused", { status: "sending", next: "15 minutes" }],
      ["leased", { status: "sending", lease: "1 minute" }],
      ["deleted", { deleted: true }],
      ["sent", { status: "sent" }],
      ["stopped", { status: "stopped" }],
    ] satisfies [string, Over][])("does not claim a message that is %s", async (_label, over) => {
      await clear();
      await broadcast(await community(), over);
      expect(await claim()).toHaveLength(0);
    });

    it("refuses a limit outside its range", async () => {
      for (const call of [
        "select * from app.claim_due_broadcasts(0)",
        "select * from app.claim_due_broadcasts(51)",
        "select app.purge_broadcast_recipients(0)",
        "select app.purge_broadcast_recipients(10001)",
      ]) {
        const failure = await failureOf(() => asApp(sql, null, (tx) => tx.unsafe(call)));
        expect(failure.message, call).toContain("limit must be between");
      }
    });

    it("resolves a token of either community, and none that is unknown or a year old", async () => {
      const first = await community();
      const second = await community();
      const tokens = [hash(), hash(), hash()];
      const ids: string[] = [];
      for (const [scope, token, attempted] of [
        [first, tokens[0], "-364 days"],
        [second, tokens[1], "-1 second"],
        [second, tokens[2], "-366 days"],
      ] as const) {
        const id = await broadcast(scope);
        ids.push(id);
        await recipient(scope, id, newId(), { status: "sent", attempted, hash: token });
      }
      const resolve = (token: Buffer) =>
        asApp(sql, null, (tx) => tx`select * from app.resolve_unsubscribe(${token})`);
      expect(await resolve(tokens[0] as Buffer)).toEqual([
        { org_id: first.orgId, community_id: first.communityId, broadcast_id: ids[0] },
      ]);
      expect(await resolve(tokens[1] as Buffer)).toEqual([
        { org_id: second.orgId, community_id: second.communityId, broadcast_id: ids[1] },
      ]);
      expect(await resolve(tokens[2] as Buffer)).toHaveLength(0);
      expect(await resolve(hash())).toHaveLength(0);
    });

    it("purges recipient rows more than a year old in two communities and returns a count", async () => {
      await clear();
      const first = await community();
      const second = await community();
      const a = await broadcast(first, { status: "sent" });
      const b = await broadcast(second, { status: "stopped", started: "-2 years" });
      const c = await broadcast(second);
      const kept = newId();
      await recipient(first, a, newId(), { status: "sent", attempted: "-1 year -1 day" });
      await recipient(first, a, kept, { status: "sent", attempted: "-1 year 1 day" });
      // Never attempted: its message's start decides.
      await recipient(second, b, newId(), { status: "skipped" });
      const waiting = newId();
      await recipient(second, c, waiting);
      await block(first, kept);
      const purge = (limit: number) =>
        asApp(sql, null, async (tx) => {
          const rows = await tx<
            { n: number }[]
          >`select app.purge_broadcast_recipients(${limit}) as n`;
          return rows[0]?.n;
        });
      expect(await purge(1)).toBe(1);
      expect(await purge(100)).toBe(1);
      expect(await purge(100)).toBe(0);
      const left = await sql<{ person_id: string }[]>`
        select person_id from app.broadcast_recipients order by person_id
      `;
      expect(left.map((r) => r.person_id)).toEqual([kept, waiting].sort());
      expect(await count(first, "email_unsubscribes")).toBe(1);
    });
  });

  describe("the permission", () => {
    it("accepts broadcasts.send in a custom role and refuses an unknown key", async () => {
      const scope = await community();
      const roleId = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.custom_roles (id, org_id, community_id, key)
          values (${roleId}, ${scope.orgId}, ${scope.communityId}, ${`r_${roleId.slice(-8)}`})
        `;
        for (const permission of ["broadcasts.send", "certifications.manage"]) {
          await tx`
            insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
            values (${scope.orgId}, ${scope.communityId}, ${roleId}, ${permission})
          `;
        }
      });
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`
            insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
            values (${scope.orgId}, ${scope.communityId}, ${roleId}, 'broadcasts.view')
          `;
        }),
      );
      expect(failure.constraint_name).toBe("custom_role_permissions_permission");
    });
  });

  describe("deleting a contact", () => {
    async function twoWithRows(scope: Scope) {
      const gone = await adult(scope);
      const stays = await adult(scope);
      const id = await broadcast(scope);
      for (const person of [gone, stays]) {
        await recipient(scope, id, person);
        await block(scope, person);
      }
      return { gone, stays };
    }

    async function expectOnly(scope: Scope, stays: string) {
      await asApp(sql, scope, async (tx) => {
        const rows = await tx<{ person_id: string }[]>`
          select person_id from app.broadcast_recipients
        `;
        expect(rows.map((r) => r.person_id)).toEqual([stays]);
      });
      expect(await count(scope, "email_unsubscribes")).toBe(2);
    }

    it("self_delete_member removes the contact's recipient rows and keeps the block", async () => {
      const scope = await community();
      const { gone, stays } = await twoWithRows(scope);
      const userId = newId();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.organisation_members (org_id, user_id, source, created_at)
          values (${scope.orgId}, ${userId}, 'mobile_app', now())
        `;
        await tx`
          insert into app.user_links (id, org_id, community_id, user_id, person_id)
          values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, ${gone})
        `;
        await tx`select app.self_delete_member(${userId}::uuid)`;
      });
      await expectOnly(scope, stays);
    });

    it("purge_deleted_persons removes the contact's recipient rows and keeps the block", async () => {
      const scope = await community();
      const { gone, stays } = await twoWithRows(scope);
      await sql.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id = ${gone}`;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
      await asApp(sql, scope, (tx) => tx`select * from app.purge_deleted_persons(50)`);
      await expectOnly(scope, stays);
    });

    it.each([
      ["self_delete_member", "0058_mobile_family_members.sql", "v_all"],
      ["purge_deleted_persons", "0056_certifications.sql", "v_target_ids"],
    ])("changes only one delete in %s", (name, previous, ids) => {
      const body = (file: string) => {
        const text = readFileSync(path.join(DRIZZLE, file), "utf8");
        const start = text.indexOf(`CREATE OR REPLACE FUNCTION app.${name}(`);
        expect(start, file).toBeGreaterThanOrEqual(0);
        return text.slice(start, text.indexOf("\n$$;", start));
      };
      const added = [
        "  DELETE FROM app.broadcast_recipients",
        "  WHERE org_id = v_org_uuid",
        "    AND community_id = v_community_uuid",
        `    AND person_id = ANY(${ids});`,
        "",
        "",
      ].join("\n");
      const now = body(MIGRATION);
      expect(now.split(added)).toHaveLength(2);
      expect(now.replace(added, "")).toBe(body(previous));
    });

    it("keeps the deletion functions' owner, search path and grants", async () => {
      const rows = await sql<
        { owner: string; definer: boolean; config: string[]; app: boolean; pub: boolean }[]
      >`
        select r.rolname as owner, p.prosecdef as definer, p.proconfig as config,
          has_function_privilege('app', p.oid, 'EXECUTE') as app,
          has_function_privilege('public', p.oid, 'EXECUTE') as pub
        from pg_proc p
          join pg_namespace n on n.oid = p.pronamespace
          join pg_roles r on r.oid = p.proowner
        where n.nspname = 'app' and p.proname in ('self_delete_member', 'purge_deleted_persons')
      `;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toEqual({
          owner: "migrator",
          definer: true,
          config: ["search_path=pg_catalog, app"],
          app: true,
          pub: false,
        });
      }
    });
  });

  it("is expand only and ends with a recovery note", () => {
    const text = readFileSync(path.join(DRIZZLE, MIGRATION), "utf8");
    expect(text).not.toMatch(/DROP TABLE|DROP COLUMN/);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
