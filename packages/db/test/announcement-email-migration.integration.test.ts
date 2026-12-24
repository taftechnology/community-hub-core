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
const MIGRATION = "0063_announcement_email.sql";
const BLOB = Buffer.from("0123456789abcdef0123456789abcdef");
const NEW_TABLES = ["announcements", "newsletter_sign_ups"];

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

const ids = (n: number) => Array.from({ length: n }, () => newId());
const hash = () => Buffer.from(newId().replaceAll("-", "").repeat(2), "hex");

type Announcement = Partial<{
  itemType: string;
  itemId: string;
  channel: string;
  audience: string;
  audienceIds: (string | null)[];
  outcome: string | null;
  broadcastId: string | null;
}>;

type Message = Partial<{
  kind: string;
  itemType: string | null;
  itemId: string | null;
  audience: string;
  audienceIds: string[];
  subject: Buffer | null;
  body: Buffer | null;
  deleted: boolean;
}>;

type SignUp = Partial<{
  id: string;
  bidx: Buffer | null;
  token: Buffer;
  email: Buffer | null;
  givenName: Buffer | null;
  familyName: Buffer | null;
  personId: string | null;
  created: string;
  confirmed: string | null;
  ended: string | null;
}>;

describe("announcement email migration 0063", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`ae-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`ae-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  async function adult(scope: Scope): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name, source)
        values (${id}, ${scope.orgId}, ${scope.communityId}, null, 1, false, 'declared_adult', 'Synthetic', 'Adult', 'newsletter')
      `;
    });
    return id;
  }

  async function announcement(
    scope: Scope,
    over: Announcement = {},
    as: Scope = scope,
  ): Promise<string> {
    const itemId = over.itemId ?? newId();
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.announcements
          (org_id, community_id, item_type, item_id, channel, enabled, audience, audience_ids,
           outcome, broadcast_id, set_by, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${over.itemType ?? "notice"}, ${itemId},
          ${over.channel ?? "email"}, true, ${over.audience ?? "everyone"},
          ${over.audienceIds ?? []}::uuid[], ${over.outcome ?? null}, ${over.broadcastId ?? null},
          ${newId()}, now())
      `;
    });
    return itemId;
  }

  async function message(scope: Scope, over: Message = {}): Promise<string> {
    const id = newId();
    const announcing = over.kind === "announcement";
    const deleted = over.deleted ?? false;
    const text = announcing || deleted ? null : BLOB;
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.broadcasts
          (org_id, community_id, id, client_key, created_by, status, subject, body, scheduled_at,
           next_attempt_at, deleted_at, kind, item_type, item_id, audience, audience_ids)
        values (${scope.orgId}, ${scope.communityId}, ${id}, ${newId()}, ${newId()}, 'scheduled',
          ${over.subject === undefined ? text : over.subject},
          ${over.body === undefined ? text : over.body}, now(), now(),
          case when ${deleted}::boolean then now() end,
          ${over.kind ?? "message"},
          ${over.itemType === undefined ? (announcing ? "notice" : null) : over.itemType},
          ${over.itemId === undefined ? (announcing ? newId() : null) : over.itemId},
          ${over.audience ?? "everyone"}, ${over.audienceIds ?? []}::uuid[])
      `;
    });
    return id;
  }

  // Intervals are relative to now(), as "-1 day". A confirmed row holds no sealed fields.
  async function signUp(scope: Scope, over: SignUp = {}, as: Scope = scope): Promise<string> {
    const id = over.id ?? newId();
    const confirmed = over.confirmed ?? null;
    const sealed = confirmed === null ? BLOB : null;
    const personId =
      over.personId === undefined ? (confirmed === null ? null : newId()) : over.personId;
    await asApp(sql, as, async (tx) => {
      await tx`
        insert into app.newsletter_sign_ups
          (org_id, community_id, id, email, given_name, family_name, email_bidx, token_hash,
           person_id, wording_version, created_at, confirmed_at, ended_at)
        values (${scope.orgId}, ${scope.communityId}, ${id},
          ${over.email === undefined ? sealed : over.email},
          ${over.givenName === undefined ? sealed : over.givenName},
          ${over.familyName === undefined ? sealed : over.familyName},
          ${over.bidx === undefined ? BLOB : over.bidx}, ${over.token ?? hash()}, ${personId}, 1,
          now() + ${over.created ?? "0"}::interval, now() + ${confirmed}::interval,
          now() + ${over.ended ?? null}::interval)
      `;
    });
    return id;
  }

  async function block(scope: Scope, personId: string): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.email_unsubscribes
          (org_id, community_id, email_bidx, person_id, created_at, source)
        values (${scope.orgId}, ${scope.communityId}, ${BLOB}, ${personId}, now(), 'link')
      `;
    });
  }

  async function bulletin(scope: Scope, status: string, publishAt: string | null): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.bulletins
          (org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at,
           author_user_id, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, 'Synthetic bulletin', 'text',
          '<p>Synthetic</p>', ${status}, current_date, now() + ${publishAt}::interval, ${newId()},
          now(), now())
      `;
    });
  }

  async function count(scope: Scope, table: string): Promise<number> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx.unsafe(`select count(*)::int as n from app.${table}`);
      return (rows[0] as { n: number }).n;
    });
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
      await announcement(first);
      await signUp(first);

      for (const scope of [other, sibling]) {
        await asApp(sql, scope, async (tx) => {
          for (const table of NEW_TABLES) {
            expect(await tx.unsafe(`select 1 from app.${table}`), table).toHaveLength(0);
          }
          expect(await tx`update app.announcements set enabled = false returning 1`).toHaveLength(
            0,
          );
          expect(
            await tx`update app.newsletter_sign_ups set ended_at = null returning 1`,
          ).toHaveLength(0);
        });
        expect((await failureOf(() => announcement(first, {}, scope))).code).toBe("42501");
        expect((await failureOf(() => signUp(first, {}, scope))).code).toBe("42501");
      }
      for (const table of NEW_TABLES) {
        expect(await count(first, table), table).toBe(1);
      }
    });

    it("refuses an announcement that names another community's message", async () => {
      const scope = await community();
      const foreign = await message(await community(scope.orgId), { kind: "announcement" });
      const failure = await failureOf(() => announcement(scope, { broadcastId: foreign }));
      expect(failure.constraint_name).toBe("announcements_broadcast_fk");
    });
  });

  describe("the checks on app.announcements", () => {
    it("keeps one row an item a channel", async () => {
      const scope = await community();
      const itemId = await announcement(scope, { itemType: "event" });
      expect(
        (await failureOf(() => announcement(scope, { itemType: "event", itemId }))).constraint_name,
      ).toBe("announcements_org_id_item_type_item_id_channel_pk");
      await announcement(scope, { itemType: "notice", itemId });
    });

    it.each([
      ["announcements_item_type", { itemType: "article" }],
      ["announcements_channel", { channel: "sms" }],
      ["announcements_audience", { audience: "event_rsvps", audienceIds: ids(1) }],
      ["announcements_outcome", { outcome: "sent" }],
      ["announcements_audience_ids", { audience: "everyone", audienceIds: ids(1) }],
      ["announcements_audience_ids", { audience: "all_groups", audienceIds: ids(1) }],
      ["announcements_audience_ids", { audience: "contacts", audienceIds: [] }],
      ["announcements_audience_ids", { audience: "contacts", audienceIds: ids(501) }],
      ["announcements_audience_ids", { audience: "groups", audienceIds: [] }],
      ["announcements_audience_ids", { audience: "groups", audienceIds: ids(101) }],
      ["announcements_audience_ids", { audience: "groups", audienceIds: [null] }],
    ] satisfies [string, Announcement][])("refuses %s: %o", async (constraint, over) => {
      const scope = await community();
      expect((await failureOf(() => announcement(scope, over))).constraint_name).toBe(constraint);
    });

    it("takes 500 contacts, 100 groups and both outcomes", async () => {
      const scope = await community();
      await announcement(scope, { audience: "contacts", audienceIds: ids(500), outcome: "queued" });
      await announcement(scope, { audience: "groups", audienceIds: ids(100), outcome: "skipped" });
      await announcement(scope, { audience: "all_groups" });
    });
  });

  describe("the new columns on app.broadcasts", () => {
    it("makes a row written as before a message for everyone", async () => {
      const scope = await community();
      await asApp(sql, scope, async (tx) => {
        await tx`
          insert into app.broadcasts
            (org_id, community_id, id, client_key, created_by, status, subject, body,
             scheduled_at, next_attempt_at)
          values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${newId()}, ${newId()},
            'scheduled', ${BLOB}, ${BLOB}, now(), now())
        `;
        const rows = await tx`
          select kind, item_type, item_id, audience, audience_ids from app.broadcasts
        `;
        expect(rows).toEqual([
          {
            kind: "message",
            item_type: null,
            item_id: null,
            audience: "everyone",
            audience_ids: [],
          },
        ]);
      });
    });

    it("lets an announcement, and only an announcement, hold no text while it is not deleted", async () => {
      const scope = await community();
      await message(scope, { kind: "announcement" });
      await message(scope, { kind: "announcement", deleted: true });
      await message(scope, { deleted: true });
      for (const over of [
        { subject: null },
        { body: null },
        { subject: null, body: null },
        { deleted: true, subject: BLOB },
        { kind: "announcement", subject: BLOB },
        { kind: "announcement", body: BLOB },
      ] satisfies Message[]) {
        expect((await failureOf(() => message(scope, over))).constraint_name).toBe(
          "broadcasts_text_deleted",
        );
      }
    });

    it("takes a message for an event's RSVPs, with the event in audience_ids", async () => {
      const scope = await community();
      await message(scope, { audience: "event_rsvps", audienceIds: ids(1) });
    });

    it.each([
      ["broadcasts_kind", { kind: "push" }],
      ["broadcasts_item", { itemType: "notice", itemId: newId() }],
      ["broadcasts_item", { kind: "announcement", itemType: null, itemId: null }],
      ["broadcasts_item", { kind: "announcement", itemId: null }],
      ["broadcasts_item_type", { kind: "announcement", itemType: "article" }],
      ["broadcasts_audience", { audience: "nobody" }],
      [
        "broadcasts_audience",
        { kind: "announcement", audience: "event_rsvps", audienceIds: ids(1) },
      ],
      ["broadcasts_audience_ids", { audience: "everyone", audienceIds: ids(1) }],
      ["broadcasts_audience_ids", { audience: "event_rsvps" }],
      ["broadcasts_audience_ids", { audience: "event_rsvps", audienceIds: ids(2) }],
      ["broadcasts_audience_ids", { kind: "announcement", audience: "contacts" }],
      [
        "broadcasts_audience_ids",
        { kind: "announcement", audience: "groups", audienceIds: ids(101) },
      ],
    ] satisfies [string, Message][])("refuses %s: %o", async (constraint, over) => {
      const scope = await community();
      expect((await failureOf(() => message(scope, over))).constraint_name).toBe(constraint);
    });
  });

  describe("the checks on app.newsletter_sign_ups", () => {
    it.each([
      { email: null },
      { givenName: null },
      { familyName: null },
      { personId: newId() },
      { ended: "0" },
      { confirmed: "0", email: BLOB },
      { confirmed: "0", givenName: BLOB },
      { confirmed: "0", familyName: BLOB },
      { confirmed: "0", personId: null },
    ] satisfies SignUp[])("refuses a half-confirmed row: %o", async (over) => {
      const scope = await community();
      expect((await failureOf(() => signUp(scope, over))).constraint_name).toBe(
        "newsletter_sign_ups_state",
      );
    });

    it("keeps one row a token, and lets an address sign up again", async () => {
      const scope = await community();
      const token = hash();
      await signUp(scope, { token });
      await signUp(scope);
      expect((await failureOf(() => signUp(scope, { token }))).constraint_name).toBe(
        "newsletter_sign_ups_token_hash_unique",
      );
    });
  });

  it("refuses a sign-up with no address index", async () => {
    const scope = await community();
    const failure = await failureOf(() => signUp(scope, { bidx: null }));
    expect(failure.constraint_name).toBe("newsletter_sign_ups_email_bidx");
  });

  describe("what the app role can change", () => {
    it("holds UPDATE on the named columns only", async () => {
      const rows = await sql<{ table_name: string; column_name: string }[]>`
        select table_name, column_name from information_schema.column_privileges
        where grantee = 'app' and privilege_type = 'UPDATE' and table_schema = 'app'
          and table_name in ${sql([...NEW_TABLES, "broadcasts", "email_unsubscribes"])}
      `;
      const granted = (table: string) =>
        rows
          .filter((r) => r.table_name === table)
          .map((r) => r.column_name)
          .sort();
      expect(granted("announcements")).toEqual(
        [
          "enabled",
          "audience",
          "audience_ids",
          "outcome",
          "broadcast_id",
          "set_by",
          "updated_at",
        ].sort(),
      );
      expect(granted("newsletter_sign_ups")).toEqual(
        ["email", "given_name", "family_name", "person_id", "confirmed_at", "ended_at"].sort(),
      );
      expect(granted("email_unsubscribes")).toEqual(["created_at", "lifted_at"]);
      expect(granted("broadcasts")).toContain("scheduled_at");
      expect(granted("broadcasts")).toContain("next_attempt_at");
      for (const fixed of ["kind", "item_type", "item_id", "audience", "audience_ids"]) {
        expect(granted("broadcasts")).not.toContain(fixed);
      }
    });

    it.each(NEW_TABLES)("refuses the app role deleting from %s", async (table) => {
      const scope = await community();
      await announcement(scope);
      await signUp(scope);
      const failure = await failureOf(() =>
        asApp(sql, scope, async (tx) => {
          await tx.unsafe(`delete from app.${table}`);
        }),
      );
      expect(failure.code).toBe("42501");
      expect(await count(scope, table)).toBe(1);
    });
  });

  describe("the three functions", () => {
    const calls = [
      "select * from app.due_bulletin_communities(1)",
      "select * from app.resolve_newsletter_token('\\x00'::bytea)",
      "select app.purge_newsletter_sign_ups(1)",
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
          and p.proname in ('due_bulletin_communities', 'resolve_newsletter_token', 'purge_newsletter_sign_ups')
        order by p.proname
      `;
      expect(rows.map((r) => r.result)).toEqual([
        "TABLE(org_id uuid, community_id uuid)",
        "integer",
        "TABLE(org_id uuid, community_id uuid, sign_up_id uuid)",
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

    it("refuses a limit outside its range", async () => {
      for (const call of [
        "select * from app.due_bulletin_communities(0)",
        "select * from app.due_bulletin_communities(501)",
        "select app.purge_newsletter_sign_ups(0)",
        "select app.purge_newsletter_sign_ups(10001)",
      ]) {
        const failure = await failureOf(() => asApp(sql, null, (tx) => tx.unsafe(call)));
        expect(failure.message, call).toContain("limit must be between");
      }
    });

    it("lists each community with a due scheduled bulletin once, the longest overdue first", async () => {
      await sql`delete from app.bulletins`;
      const late = await community();
      const later = await community();
      const waiting = await community();
      await bulletin(later, "scheduled", "-1 minute");
      await bulletin(late, "scheduled", "-1 hour");
      await bulletin(late, "scheduled", "-1 second");
      await bulletin(waiting, "scheduled", "1 hour");
      await bulletin(waiting, "draft", null);
      await bulletin(waiting, "published", null);
      const due = (limit: number) =>
        asApp(sql, null, (tx) => tx`select * from app.due_bulletin_communities(${limit})`);
      const row = (s: Scope) => ({ org_id: s.orgId, community_id: s.communityId });
      expect(await due(50)).toEqual([row(late), row(later)]);
      expect(await due(1)).toEqual([row(late)]);
    });

    it("resolves a token for 7 days, confirmed or not", async () => {
      const first = await community();
      const second = await community();
      const tokens = [hash(), hash(), hash()] as const;
      const open = await signUp(first, { token: tokens[0], created: "-6 days" });
      const used = await signUp(second, { token: tokens[1], confirmed: "0" });
      await signUp(second, { token: tokens[2], created: "-8 days" });
      const resolve = (token: Buffer) =>
        asApp(sql, null, (tx) => tx`select * from app.resolve_newsletter_token(${token})`);
      expect(await resolve(tokens[0])).toEqual([
        { org_id: first.orgId, community_id: first.communityId, sign_up_id: open },
      ]);
      expect(await resolve(tokens[1])).toEqual([
        { org_id: second.orgId, community_id: second.communityId, sign_up_id: used },
      ]);
      expect(await resolve(tokens[2])).toHaveLength(0);
      expect(await resolve(hash())).toHaveLength(0);
    });

    it("purges unconfirmed rows after 7 days and confirmed ones 1 year after they end", async () => {
      await sql`delete from app.newsletter_sign_ups`;
      const first = await community();
      const second = await community();
      await signUp(first, { created: "-7 days -1 minute" });
      await signUp(second, {
        created: "-3 years",
        confirmed: "-3 years",
        ended: "-1 year -1 day",
      });
      const kept = [
        await signUp(first, { created: "-6 days" }),
        await signUp(first, { created: "-3 years", confirmed: "-3 years" }),
        await signUp(second, {
          created: "-3 years",
          confirmed: "-3 years",
          ended: "-1 year 1 day",
        }),
      ];
      const person = newId();
      await block(second, person);
      const purge = (limit: number) =>
        asApp(sql, null, async (tx) => {
          const rows = await tx<
            { n: number }[]
          >`select app.purge_newsletter_sign_ups(${limit}) as n`;
          return rows[0]?.n;
        });
      expect(await purge(1)).toBe(1);
      expect(await purge(100)).toBe(1);
      expect(await purge(100)).toBe(0);
      const left = await sql<{ id: string }[]>`select id from app.newsletter_sign_ups`;
      expect(left.map((r) => r.id).sort()).toEqual(kept.sort());
      expect(await count(second, "email_unsubscribes")).toBe(1);
    });
  });

  describe("deleting a contact", () => {
    async function twoWithRows(scope: Scope) {
      const gone = await adult(scope);
      const stays = await adult(scope);
      for (const person of [gone, stays]) {
        await signUp(scope, { confirmed: "0", personId: person });
        await block(scope, person);
      }
      // An unconfirmed row names no contact, so it waits for the 7-day purge.
      await signUp(scope);
      return { gone, stays };
    }

    async function expectOnly(scope: Scope, stays: string) {
      await asApp(sql, scope, async (tx) => {
        const rows = await tx<{ person_id: string | null }[]>`
          select person_id from app.newsletter_sign_ups order by person_id nulls last
        `;
        expect(rows.map((r) => r.person_id)).toEqual([stays, null]);
      });
      expect(await count(scope, "email_unsubscribes")).toBe(2);
    }

    it("self_delete_member removes the contact's newsletter rows and keeps the block", async () => {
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

    it("purge_deleted_persons removes the contact's newsletter rows and keeps the block", async () => {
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
      ["self_delete_member", "v_all"],
      ["purge_deleted_persons", "v_target_ids"],
    ])("changes only one delete in %s", (name, list) => {
      const body = (file: string) => {
        const text = readFileSync(path.join(DRIZZLE, file), "utf8");
        const start = text.indexOf(`CREATE OR REPLACE FUNCTION app.${name}(`);
        expect(start, file).toBeGreaterThanOrEqual(0);
        return text.slice(start, text.indexOf("\n$$;", start));
      };
      const added = [
        "  DELETE FROM app.newsletter_sign_ups",
        "  WHERE org_id = v_org_uuid",
        "    AND community_id = v_community_uuid",
        `    AND person_id = ANY(${list});`,
        "",
        "",
      ].join("\n");
      const now = body(MIGRATION);
      expect(now.split(added)).toHaveLength(2);
      expect(now.replace(added, "")).toBe(body("0062_broadcasts.sql"));
    });
  });

  it("is expand only and ends with a recovery note", () => {
    const text = readFileSync(path.join(DRIZZLE, MIGRATION), "utf8");
    expect(text).not.toMatch(/DROP TABLE|DROP COLUMN/);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/^-- Recovery note: expand only\./);
  });
});
