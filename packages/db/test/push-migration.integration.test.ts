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
const MIGRATION = "0065_push_notifications.sql";
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");
const NEW_TABLES = ["push_devices", "push_recipients"];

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

type Device = Partial<{
  appKey: string;
  platform: string;
  token: string;
  personId: string | null;
  seen: string;
}>;

type Push = Partial<{
  kind: string;
  channel: string | null;
  status: string;
  next: string;
  lease: string | null;
  finished: string | null;
}>;

describe("push notifications migration 0065", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`pn-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`pn-c-${t}`}, 'au')`;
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

  // Intervals are relative to now(), as "-1 day".
  async function device(scope: Scope, over: Device = {}, as: Scope = scope): Promise<string> {
    const id = newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.push_devices
          (org_id, community_id, id, app_key, platform, token, person_id, opted_in_at, last_seen_at)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${over.appKey ?? "synthetic-app"},
          ${over.platform ?? "ios"}, ${over.token ?? `token-${id}`}, ${over.personId ?? null},
          now(), now() + ${over.seen ?? "0"}::interval)
      `;
    });
    return id;
  }

  // An announcement broadcast. A null channel leaves the column to its default.
  async function broadcast(scope: Scope, over: Push = {}): Promise<string> {
    const id = newId();
    const kind = over.kind ?? "announcement";
    const text = kind === "announcement" ? null : BLOB;
    const channel = over.channel === undefined ? "push" : over.channel;
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.broadcasts
          (org_id, community_id, id, client_key, created_by, status, subject, body, kind,
           item_type, item_id, scheduled_at, next_attempt_at
           ${channel === null ? tx`` : tx`, channel`})
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${newId()}, ${newId()},
          ${over.status ?? "scheduled"}, ${text}, ${text}, ${kind},
          ${kind === "announcement" ? "notice" : null},
          ${kind === "announcement" ? newId() : null}, now() - interval '1 hour',
          now() - interval '1 hour' ${channel === null ? tx`` : tx`, ${channel}`})
      `;
      await tx`
        update app.broadcasts
        set next_attempt_at = now() + ${over.next ?? "-1 hour"}::interval,
          lease_until = now() + ${over.lease ?? null}::interval,
          finished_at = now() + ${over.finished ?? null}::interval
        where id = ${id}
      `;
    });
    return id;
  }

  async function recipient(
    scope: Scope,
    broadcastId: string,
    deviceId: string = newId(),
    status = "pending",
    as: Scope = scope,
  ): Promise<string> {
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.push_recipients (org_id, community_id, broadcast_id, device_id, status)
        values (${scope.orgId}, ${scope.communityId}, ${broadcastId}, ${deviceId}, ${status})
      `;
    });
    return deviceId;
  }

  async function count(scope: Scope, table: string): Promise<number> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx.unsafe(`select count(*)::int as n from app.${table}`);
      return (rows[0] as { n: number }).n;
    });
  }

  async function seed(scope: Scope) {
    const deviceId = await device(scope);
    const id = await broadcast(scope);
    await recipient(scope, id, deviceId);
    return { deviceId, id };
  }

  const claim = (fn: "claim_due_broadcasts" | "claim_due_pushes", limit = 50) =>
    asApp(sql, null, async (tx) => {
      const rows = await tx.unsafe(`select * from app.${fn}(${limit})`);
      return rows as unknown as {
        org_id: string;
        community_id: string;
        broadcast_id: string;
        lease_token: string;
      }[];
    });

  async function clearBroadcasts(): Promise<void> {
    await sql`delete from app.push_recipients`;
    await sql`delete from app.broadcasts`;
  }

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
    it("has RLS and FORCE RLS on both new tables", async () => {
      const rows = await sql<{ relname: string; rls: boolean; forced: boolean }[]>`
        select c.relname, c.relrowsecurity as rls, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'app' and c.relname in ${sql(NEW_TABLES)}
        order by c.relname
      `;
      expect(rows).toEqual(NEW_TABLES.map((relname) => ({ relname, rls: true, forced: true })));
    });

    it("keeps another organisation and another community from reading or writing a row", async () => {
      const first = await community();
      const other = await community();
      const sibling = await community(first.orgId);
      const { id } = await seed(first);

      for (const scope of [other, sibling]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of NEW_TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          expect(await tx`update app.push_devices set person_id = null returning 1`).toHaveLength(
            0,
          );
          expect(await tx`delete from app.push_devices returning 1`).toHaveLength(0);
          expect(await tx`update app.push_recipients set status = 'sent' returning 1`).toHaveLength(
            0,
          );
        });
        expect((await failureOf(() => device(first, {}, scope))).code).toBe("42501");
        expect((await failureOf(() => recipient(first, id, newId(), "pending", scope))).code).toBe(
          "42501",
        );
      }
      for (const table of NEW_TABLES) {
        expect(await count(first, table), table).toBe(1);
      }
    });

    it("refuses a recipient that names another community's notification", async () => {
      const scope = await community();
      const foreign = await broadcast(await community(scope.orgId));
      const failure = await failureOf(() => recipient(scope, foreign));
      expect(failure.constraint_name).toBe("push_recipients_broadcast_fk");
    });
  });

  describe("the checks", () => {
    it("keeps one row a phone a community, per app and platform", async () => {
      const scope = await community();
      await device(scope, { token: "same" });
      expect((await failureOf(() => device(scope, { token: "same" }))).constraint_name).toBe(
        "push_devices_token_unique",
      );
      await device(scope, { token: "same", platform: "android" });
      await device(scope, { token: "same", appKey: "other-app" });
      await device(await community(), { token: "same" });
    });

    it.each([
      ["push_devices_platform", { platform: "web" }],
      ["push_devices_token_len", { token: "" }],
      ["push_devices_token_len", { token: "t".repeat(1025) }],
    ] satisfies [string, Device][])("refuses %s", async (constraint, over) => {
      const scope = await community();
      expect((await failureOf(() => device(scope, over))).constraint_name).toBe(constraint);
    });

    it("takes a token of 1,024 characters", async () => {
      await device(await community(), { token: "t".repeat(1024) });
    });

    it("keeps one row a phone a notification, with a known status", async () => {
      const scope = await community();
      const { id, deviceId } = await seed(scope);
      expect((await failureOf(() => recipient(scope, id, deviceId))).constraint_name).toBe(
        "push_recipients_org_id_broadcast_id_device_id_pk",
      );
      expect(
        (await failureOf(() => recipient(scope, id, newId(), "waiting"))).constraint_name,
      ).toBe("push_recipients_status");
      for (const status of ["sending", "sent", "failed", "unsure", "skipped"]) {
        await recipient(scope, id, newId(), status);
      }
    });

    it("reads a row written as before as email", async () => {
      const scope = await community();
      await broadcast(scope, { channel: null });
      await broadcast(scope, { channel: null, kind: "message" });
      await asApp(sql, scope, async (tx) => {
        const rows = await tx`select distinct channel from app.broadcasts`;
        expect(rows).toEqual([{ channel: "email" }]);
      });
    });

    it.each([{ channel: "sms" }, { channel: "push", kind: "message" }] satisfies Push[])(
      "refuses a broadcast that is %o",
      async (over) => {
        const scope = await community();
        expect((await failureOf(() => broadcast(scope, over))).constraint_name).toBe(
          "broadcasts_channel",
        );
      },
    );

    it("lets an item have an email row and a push row, and no other channel", async () => {
      const scope = await community();
      const itemId = newId();
      const announce = (channel: string) =>
        asApp(sql, scope, async (tx) => {
          await tx`
            insert into app.announcements
              (org_id, community_id, item_type, item_id, channel, enabled, audience, set_by, updated_at)
            values (${scope.orgId}, ${scope.communityId}, 'notice', ${itemId}, ${channel}, true,
              'everyone', ${newId()}, now())
          `;
        });
      await announce("email");
      await announce("push");
      expect((await failureOf(() => announce("sms"))).constraint_name).toBe(
        "announcements_channel",
      );
    });
  });

  describe("what the app role can do", () => {
    it("holds exactly these grants", async () => {
      const table = await sql<{ table_name: string; privilege_type: string }[]>`
        select table_name, privilege_type from information_schema.role_table_grants
        where grantee = 'app' and table_schema = 'app' and table_name in ${sql(NEW_TABLES)}
        order by table_name, privilege_type
      `;
      expect(table.map((r) => `${r.table_name}:${r.privilege_type}`)).toEqual([
        "push_devices:DELETE",
        "push_devices:INSERT",
        "push_devices:SELECT",
        "push_recipients:INSERT",
        "push_recipients:SELECT",
      ]);
      const columns = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ${sql([...NEW_TABLES, "broadcasts"])}
        order by table_name, column_name
      `;
      const granted = (name: string) =>
        columns.filter((r) => r.table_name === name).map((r) => r.column_name);
      expect(granted("push_devices")).toEqual(["last_seen_at", "person_id", "token"]);
      expect(granted("push_recipients")).toEqual(["retry_at", "status"]);
      expect(granted("broadcasts")).not.toContain("channel");
    });

    it.each([
      ["push_devices", "community_id = gen_random_uuid()"],
      ["push_devices", "platform = 'android'"],
      ["push_devices", "app_key = 'other-app'"],
      ["push_devices", "opted_in_at = now()"],
      ["push_recipients", "device_id = gen_random_uuid()"],
      ["push_recipients", "broadcast_id = gen_random_uuid()"],
      ["broadcasts", "channel = 'email'"],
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

    it("can move, link and delete a phone and move a recipient on, but not delete one", async () => {
      const scope = await community();
      await seed(scope);
      await asApp(sql, scope, async (tx) => {
        await tx`update app.push_devices set token = 'moved', person_id = ${newId()}, last_seen_at = now()`;
        await tx`update app.push_recipients set status = 'sending', retry_at = now()`;
        expect(await tx`delete from app.push_devices returning 1`).toHaveLength(1);
      });
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx`delete from app.push_recipients`;
        }),
      );
      expect(failure.code).toBe("42501");
    });
  });

  describe("the three functions", () => {
    const calls = [
      "select * from app.claim_due_broadcasts(1)",
      "select * from app.claim_due_pushes(1)",
      "select app.purge_push(1)",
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
          and p.proname in ('claim_due_broadcasts', 'claim_due_pushes', 'purge_push')
        order by p.proname
      `;
      const table = "TABLE(org_id uuid, community_id uuid, broadcast_id uuid, lease_token uuid)";
      expect(rows.map((r) => r.result)).toEqual([table, table, "integer"]);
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

    it("gives email messages to one claim and pushes to the other, in two communities", async () => {
      await clearBroadcasts();
      const first = await community();
      const second = await community();
      const emails = [
        await broadcast(first, { channel: "email" }),
        await broadcast(second, { channel: null, kind: "message" }),
      ];
      const pushes = [
        await broadcast(first, { next: "-2 hour" }),
        await broadcast(second, { status: "sending", lease: "-1 second" }),
      ];
      const email = await claim("claim_due_broadcasts");
      expect(email.map((r) => r.broadcast_id).sort()).toEqual([...emails].sort());
      const push = await claim("claim_due_pushes");
      expect(push.map((r) => r.broadcast_id).sort()).toEqual([...pushes].sort());
      expect(push.map((r) => r.community_id).sort()).toEqual(
        [first.communityId, second.communityId].sort(),
      );
      const leased = await sql<{ ok: boolean }[]>`
        select lease_until between now() + interval '110 seconds' and now() + interval '121 seconds'
          and lease_token is not null as ok
        from app.broadcasts
      `;
      expect(leased.every((r) => r.ok)).toBe(true);
      expect(await claim("claim_due_pushes")).toHaveLength(0);
    });

    it("takes the longest-waiting push first and no more than the limit", async () => {
      await clearBroadcasts();
      const scope = await community();
      await broadcast(scope, { next: "-1 hour" });
      const oldest = await broadcast(scope, { next: "-3 hour" });
      expect((await claim("claim_due_pushes", 1)).map((r) => r.broadcast_id)).toEqual([oldest]);
    });

    it.each([
      ["waiting for its time", { next: "1 hour" }],
      ["leased", { lease: "1 minute" }],
      ["finished", { status: "sent" }],
      ["stopped", { status: "stopped" }],
    ] satisfies [string, Push][])("does not claim a push that is %s", async (_label, over) => {
      await clearBroadcasts();
      await broadcast(await community(), over);
      expect(await claim("claim_due_pushes")).toHaveLength(0);
    });

    it("refuses a limit outside its range", async () => {
      for (const call of [
        "select * from app.claim_due_pushes(0)",
        "select * from app.claim_due_pushes(51)",
        "select app.purge_push(0)",
        "select app.purge_push(10001)",
      ]) {
        const failure = await failureOf(() => asApp(sql, null, (tx) => tx.unsafe(call)));
        expect(failure.message, call).toContain("limit must be between");
      }
    });

    const purge = (limit: number) =>
      asApp(sql, null, async (tx) => {
        const rows = await tx<{ n: number }[]>`select app.purge_push(${limit}) as n`;
        return rows[0]?.n;
      });

    it("purges phones unseen for a year, in every community", async () => {
      await sql`delete from app.push_devices`;
      await clearBroadcasts();
      const first = await community();
      const second = await community();
      await device(first, { seen: "-1 year -1 day" });
      await device(second, { seen: "-2 years" });
      const kept = [await device(first, { seen: "-1 year 1 day" }), await device(second)];
      expect(await purge(1)).toBe(1);
      expect(await purge(100)).toBe(1);
      expect(await purge(100)).toBe(0);
      const left = await sql<{ id: string }[]>`select id from app.push_devices`;
      expect(left.map((r) => r.id).sort()).toEqual(kept.sort());
    });

    it("purges recipient rows 30 days after the notification finished, and keeps its counts", async () => {
      await sql`delete from app.push_devices`;
      await clearBroadcasts();
      const scope = await community();
      const old = await broadcast(scope, { status: "sent", finished: "-31 days" });
      const oldStopped = await broadcast(scope, { status: "stopped", finished: "-31 days" });
      const recent = await broadcast(scope, { status: "sent", finished: "-29 days" });
      const running = await broadcast(scope, { status: "sending" });
      for (const id of [old, oldStopped, recent, running]) {
        await recipient(scope, id);
      }
      await recipient(scope, old);
      expect(await purge(1)).toBe(1);
      expect(await purge(100)).toBe(2);
      expect(await purge(100)).toBe(0);
      const left = await sql<{ broadcast_id: string }[]>`
        select broadcast_id from app.push_recipients
      `;
      expect(left.map((r) => r.broadcast_id).sort()).toEqual([recent, running].sort());
      expect(await count(scope, "broadcasts")).toBe(4);
    });
  });

  describe("deleting a contact", () => {
    async function phones(scope: Scope) {
      const gone = await adult(scope);
      const stays = await adult(scope);
      await device(scope, { personId: gone });
      await device(scope, { personId: gone, platform: "android" });
      const kept = [await device(scope, { personId: stays }), await device(scope)];
      return { gone, kept };
    }

    async function expectPhones(scope: Scope, kept: string[]) {
      await asApp(sql, scope, async (tx) => {
        const rows = await tx<{ id: string }[]>`select id from app.push_devices`;
        expect(rows.map((r) => r.id).sort()).toEqual([...kept].sort());
      });
    }

    it("self_delete_member removes the person's phones and nobody else's", async () => {
      const scope = await community();
      const { gone, kept } = await phones(scope);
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
      await expectPhones(scope, kept);
    });

    it("purge_deleted_persons removes the person's phones and nobody else's", async () => {
      const scope = await community();
      const { gone, kept } = await phones(scope);
      await sql.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id = ${gone}`;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
      await asApp(sql, scope, (tx) => tx`select * from app.purge_deleted_persons(50)`);
      await expectPhones(scope, kept);
    });

    const body = (file: string, name: string) => {
      const text = readFileSync(path.join(DRIZZLE, file), "utf8");
      const start = text.indexOf(`CREATE OR REPLACE FUNCTION app.${name}(`);
      expect(start, file).toBeGreaterThanOrEqual(0);
      return text.slice(start, text.indexOf("\n$$;", start));
    };

    it.each([
      ["self_delete_member", "v_all", "0064_life_events_parity.sql"],
      ["purge_deleted_persons", "v_target_ids", "0063_announcement_email.sql"],
    ])("changes only one delete in %s", (name, list, before) => {
      const added = [
        "  DELETE FROM app.push_devices",
        "  WHERE org_id = v_org_uuid",
        "    AND community_id = v_community_uuid",
        `    AND person_id = ANY(${list});`,
        "",
        "",
      ].join("\n");
      const now = body(MIGRATION, name);
      expect(now.split(added)).toHaveLength(2);
      expect(now.replace(added, "")).toBe(body(before, name));
    });

    it("changes only the channel filter in the email claim", () => {
      const added = "      AND b.channel = 'email'\n";
      const now = body(MIGRATION, "claim_due_broadcasts");
      expect(now.split(added)).toHaveLength(2);
      expect(now.replace(added, "")).toBe(body("0062_broadcasts.sql", "claim_due_broadcasts"));
    });
  });

  it("is expand only and ends with a recovery note", () => {
    const text = readFileSync(path.join(DRIZZLE, MIGRATION), "utf8");
    expect(text).not.toMatch(/DROP TABLE|DROP COLUMN/);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
