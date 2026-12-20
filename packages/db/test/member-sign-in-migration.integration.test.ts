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

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

// Statements as the app role under one scope, in one transaction, as the service runs them. The
// definer function is called this way too, so its owner's rights are the only ones it has.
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

function findPostgresError(error: unknown): { code?: string; constraint_name?: string } | null {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      return current as { code?: string; constraint_name?: string };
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

async function messageOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("the call was expected to be refused");
}

describe("member sign-in migration 0052", () => {
  let database: FreshDatabase;
  let sql: Sql;

  async function community(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    const t = communityId.replaceAll("-", "").slice(-12);
    await sql`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`ms-o-${t}`}, 'au', 'implicit')
      on conflict (id) do nothing
    `;
    await sql`insert into platform.communities (id, organisation_id, slug, region) values (${communityId}, ${orgId}, ${`ms-c-${t}`}, 'au')`;
    return { orgId, communityId };
  }

  async function adult(scope: Scope, householdId: string | null = null): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name, family_name)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, false, 'declared_adult', 'Synthetic', 'Adult')
      `;
    });
    return id;
  }

  async function household(scope: Scope, withKey = true): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx`insert into app.households (id, org_id, community_id) values (${id}, ${scope.orgId}, ${scope.communityId})`;
      if (withKey) {
        await tx`
          insert into app.household_keys (id, org_id, community_id, household_id, wrapped, key_version, parent_key_id)
          values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${id}, ${Buffer.from("0123456789abcdef0123456789abcdef")}, '1', ${newId()})
        `;
      }
    });
    return id;
  }

  async function minor(scope: Scope, householdId: string): Promise<string> {
    const id = newId();
    const blob = Buffer.from("0123456789abcdef0123456789abcdef");
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.persons (id, org_id, community_id, household_id, version, is_minor, age_basis, given_name_restricted, family_name_restricted)
        values (${id}, ${scope.orgId}, ${scope.communityId}, ${householdId}, 1, true, 'unknown', ${blob}, ${blob})
      `;
    });
    return id;
  }

  async function guardianLink(
    scope: Scope,
    householdId: string,
    guardian: string,
    child: string,
  ): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${householdId}, ${guardian}, ${child}, true, false, true, false)
      `;
    });
  }

  async function hide(scope: Scope, personId: string): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${personId}`;
    });
  }

  async function member(scope: Scope, userId: string, source = "mobile_app"): Promise<void> {
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${scope.orgId}, ${userId}, ${source}, now())
        on conflict do nothing
      `;
    });
  }

  async function link(scope: Scope, userId: string, personId: string): Promise<void> {
    await member(scope, userId);
    await asApp(sql, scope, async (tx) => {
      await tx`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, ${personId})
      `;
    });
  }

  async function count(scope: Scope, table: string, where: string, value: string): Promise<number> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx.unsafe(
        `select count(*)::int as n from app.${table} where ${where} = $1`,
        [value],
      );
      return (rows[0] as { n: number }).n;
    });
  }

  async function selfDelete(scope: Scope | null, userId: string): Promise<boolean> {
    return asApp(sql, scope, async (tx) => {
      const rows = await tx<{ r: boolean }[]>`select app.self_delete_member(${userId}::uuid) as r`;
      return rows[0]?.r === true;
    });
  }

  async function seedDependents(scope: Scope, personId: string, userId: string) {
    await asApp(sql, scope, async (tx) => {
      const groupId = newId();
      await tx`
        insert into app.groups (org_id, community_id, id, name, name_key, kind, status, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${groupId}, 'Synthetic group', ${`g-${groupId}`}, 'group', 'active', now(), now())
      `;
      await tx`
        insert into app.group_members (org_id, community_id, group_id, person_id, role, added_at)
        values (${scope.orgId}, ${scope.communityId}, ${groupId}, ${personId}, 'member', now())
      `;
      const tagId = newId();
      await tx`insert into app.person_tags (id, org_id, community_id, label) values (${tagId}, ${scope.orgId}, ${scope.communityId}, ${`t-${tagId.slice(0, 8)}`})`;
      await tx`insert into app.person_tag_links (org_id, community_id, person_id, tag_id) values (${scope.orgId}, ${scope.communityId}, ${personId}, ${tagId})`;
      await tx`
        insert into app.person_activity (id, org_id, community_id, person_id, kind, occurred_at)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, 'created', now())
      `;
      await tx`
        insert into app.life_events (id, org_id, community_id, person_id, version, event_type, event_date)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${personId}, 1, ${Buffer.from("x")}, ${Buffer.from("y")})
      `;
      const eventId = newId();
      await tx`
        insert into app.events (org_id, community_id, id, title, status, author_user_id, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${eventId}, 'Synthetic event', 'draft', ${userId}, now(), now())
      `;
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at, source)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${eventId}, ${personId}, 'attending', ${userId}, now(), 'staff')
      `;
      const formId = newId();
      const versionId = newId();
      await tx`
        insert into app.forms (org_id, community_id, id, slug, title, status, created_by, created_at, updated_at)
        values (${scope.orgId}, ${scope.communityId}, ${formId}, ${`f-${formId.slice(0, 8)}`}, 'Synthetic form', 'active', ${userId}, now(), now())
      `;
      await tx`
        insert into app.form_versions (org_id, community_id, id, form_id, number, state, definition, settings, created_at)
        values (${scope.orgId}, ${scope.communityId}, ${versionId}, ${formId}, 1, 'published', '{}'::jsonb, '{}'::jsonb, now())
      `;
      await tx`
        insert into app.form_submissions (org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at, person_id, answers)
        values (${scope.orgId}, ${scope.communityId}, ${newId()}, ${formId}, ${versionId}, ${`R${formId.slice(0, 8)}`}, ${newId()}, false, now(), ${personId}, ${Buffer.from("a")})
      `;
    });
  }

  async function invitation(
    scope: Scope,
    personId: string,
    status: string,
    expiresIn: string,
  ): Promise<string> {
    const id = newId();
    await asApp(sql, scope, async (tx) => {
      await tx.unsafe(
        `insert into app.invitations (org_id, community_id, id, invited_by, token_hash, person_id, status, expires_at, resend_count, last_sent_at, created_at, role_key)
         values ($1, $2, $3, $4, $5, $6, $7, now() + interval '${expiresIn}', 0, now(), now(), $8)`,
        [
          scope.orgId,
          scope.communityId,
          id,
          newId(),
          Buffer.from(id.replaceAll("-", ""), "hex"),
          personId,
          status,
          status === "pending" ? "staff" : null,
        ],
      );
    });
    return id;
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

  describe("the checks", () => {
    async function identityUser(): Promise<string> {
      const id = newId();
      await sql`
        insert into identity.users (id, region, email, email_bidx)
        values (${id}, 'au', ${Buffer.from(id)}, ${Buffer.from(id.replaceAll("-", "") + id.replaceAll("-", ""), "hex").subarray(0, 32)})
      `;
      return id;
    }

    async function insertSession(
      userId: string,
      kind: string,
      org: string | null,
      comm: string | null,
    ): Promise<void> {
      const hash = (): Buffer => Buffer.from(newId() + newId());
      await sql`
        insert into identity.sessions (id, user_id, refresh_family, access_hash, refresh_hash, access_expires_at, refresh_expires_at, kind, member_org_id, member_community_id)
        values (${newId()}, ${userId}, ${newId()}, ${hash()}, ${hash()}, now() + interval '30 days', now() + interval '30 days', ${kind}, ${org}, ${comm})
      `;
    }

    it("accepts a member session with both bindings, and refuses one without or with one", async () => {
      const userId = await identityUser();
      await insertSession(userId, "member", newId(), newId());
      for (const [org, comm] of [
        [null, null],
        [newId(), null],
        [null, newId()],
      ] as const) {
        const failed = await failureOf(() => insertSession(userId, "member", org, comm));
        expect(failed.constraint_name).toBe("sessions_member_binding");
      }
    });

    it("refuses a binding on any other kind of session", async () => {
      const userId = await identityUser();
      const failed = await failureOf(() => insertSession(userId, "tenant", newId(), newId()));
      expect(failed.constraint_name).toBe("sessions_member_binding");
    });

    it("has no absolute expiry for a member session, which sessions_absolute_expiry already allows", async () => {
      const userId = await identityUser();
      await insertSession(userId, "member", newId(), newId());
      const rows = await sql<{ n: number }[]>`
        select count(*)::int as n from identity.sessions where user_id = ${userId} and kind = 'member' and absolute_expires_at is null
      `;
      expect(rows[0]?.n).toBe(1);
    });

    it("accepts the member_sign_in purpose only with a community", async () => {
      const insert = (purpose: string, community: string | null) => sql`
        insert into identity.otp_challenges (id, email_bidx, code_hash, attempts, expires_at, purpose, community_id)
        values (${newId()}, ${Buffer.alloc(32, 1)}, ${Buffer.alloc(32, 2)}, 0, now() + interval '10 minutes', ${purpose}, ${community})
      `;
      await insert("member_sign_in", newId());
      await insert("sign_in", null);
      expect((await failureOf(() => insert("member_sign_in", null))).constraint_name).toBe(
        "otp_challenges_community",
      );
      expect((await failureOf(() => insert("sign_in", newId()))).constraint_name).toBe(
        "otp_challenges_community",
      );
      expect((await failureOf(() => insert("other", null))).constraint_name).toBe(
        "otp_challenges_purpose",
      );
    });

    it("accepts the member_email_code method on a signed_in row", async () => {
      const userId = await identityUser();
      await sql`
        insert into identity.session_events (id, user_id, action, method, refresh_family, occurred_at)
        values (${newId()}, ${userId}, 'signed_in', 'member_email_code', ${newId()}, now())
      `;
    });

    it("accepts the mobile_app membership source and refuses an unknown one", async () => {
      const scope = await community();
      await member(scope, newId(), "mobile_app");
      const failed = await failureOf(() => member(scope, newId(), "elsewhere"));
      expect(failed.constraint_name).toBe("organisation_members_source");
    });
  });

  describe("app.self_delete_member", () => {
    it("is owned by the migrator, runs with its owner's rights and fixed search path, and only the app role may run it", async () => {
      const rows = await sql<
        { owner: string; definer: boolean; config: string[]; app: boolean; others: boolean[] }[]
      >`
        select pg_get_userbyid(p.proowner) as owner,
               p.prosecdef as definer,
               p.proconfig as config,
               has_function_privilege('app', p.oid, 'execute') as app,
               array[
                 has_function_privilege('identity', p.oid, 'execute'),
                 has_function_privilege('platform', p.oid, 'execute')
               ] as others
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname = 'self_delete_member'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.owner).toBe("migrator");
      expect(rows[0]?.definer).toBe(true);
      expect(rows[0]?.config).toContain("search_path=pg_catalog, app");
      expect(rows[0]?.app).toBe(true);
      expect(rows[0]?.others).toEqual([false, false]);
      const acl = await sql<{ grantee: string }[]>`
        select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        cross join lateral aclexplode(p.proacl) a
        where n.nspname = 'app' and p.proname = 'self_delete_member'
        order by 1
      `;
      expect(acl.map((r) => r.grantee)).toEqual(["app", "migrator"]);
    });

    it("refuses a call with no tenant scope", async () => {
      expect(await messageOf(() => selfDelete(null, newId()))).toContain("tenant scope required");
    });

    it("refuses an account with an organisation role, and one with a community role", async () => {
      const scope = await community();
      for (const kind of ["org", "community"] as const) {
        const userId = newId();
        const personId = await adult(scope);
        await link(scope, userId, personId);
        await asApp(sql, scope, async (tx) => {
          if (kind === "org") {
            await tx`insert into app.organisation_role_grants (id, org_id, user_id, role_key) values (${newId()}, ${scope.orgId}, ${userId}, 'org_admin')`;
          } else {
            await tx`insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, 'staff')`;
          }
        });
        expect(await messageOf(() => selfDelete(scope, userId))).toContain("staff_account");
        expect(await count(scope, "persons", "id", personId)).toBe(1);
      }
    });

    it("refuses an account with a role in another community of the organisation", async () => {
      const scope = await community();
      const second = await community(scope.orgId);
      const userId = newId();
      const personId = await adult(scope);
      await link(scope, userId, personId);
      await asApp(sql, second, async (tx) => {
        await tx`insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values (${newId()}, ${second.orgId}, ${second.communityId}, ${userId}, 'staff')`;
      });
      expect(await messageOf(() => selfDelete(scope, userId))).toContain("staff_account");
    });

    it("refuses an account with no link in the community", async () => {
      const scope = await community();
      const userId = newId();
      await member(scope, userId);
      expect(await messageOf(() => selfDelete(scope, userId))).toContain("not_linked");
    });

    it("refuses a minor's only visible guardian, and allows a guardian when another visible one exists", async () => {
      const scope = await community();
      const householdId = await household(scope);
      const guardian = await adult(scope, householdId);
      const other = await adult(scope, householdId);
      const child = await minor(scope, householdId);
      await guardianLink(scope, householdId, guardian, child);
      const userId = newId();
      await link(scope, userId, guardian);

      expect(await messageOf(() => selfDelete(scope, userId))).toContain("sole_guardian");
      expect(await count(scope, "persons", "id", guardian)).toBe(1);

      // A hidden second guardian does not count.
      await guardianLink(scope, householdId, other, child);
      await hide(scope, other);
      expect(await messageOf(() => selfDelete(scope, userId))).toContain("sole_guardian");

      const third = await adult(scope, householdId);
      await guardianLink(scope, householdId, third, child);
      await selfDelete(scope, userId);
      expect(await count(scope, "persons", "id", guardian)).toBe(0);
      // The child and the household stay, with the other guardians.
      expect(await count(scope, "persons", "id", child)).toBe(1);
      expect(await count(scope, "households", "id", householdId)).toBe(1);
      expect(await count(scope, "guardian_links", "child_person_id", child)).toBe(2);
    });

    it("pin 34: a sole guardian of a hidden child cannot delete the account", async () => {
      const scope = await community();
      const householdId = await household(scope);
      const guardian = await adult(scope, householdId);
      const child = await minor(scope, householdId);
      await guardianLink(scope, householdId, guardian, child);
      await hide(scope, child);
      const userId = newId();
      await link(scope, userId, guardian);

      expect(await messageOf(() => selfDelete(scope, userId))).toContain("sole_guardian");
      expect(await count(scope, "persons", "id", guardian)).toBe(1);
    });

    it("removes the contact, every dependent, the link and the membership, and says nothing else uses the account", async () => {
      const scope = await community();
      const userId = newId();
      const personId = await adult(scope);
      await link(scope, userId, personId);
      await seedDependents(scope, personId, userId);

      const stillUsed = await selfDelete(scope, userId);

      expect(stillUsed).toBe(false);
      for (const table of [
        "group_members",
        "person_tag_links",
        "person_activity",
        "life_events",
        "event_rsvps",
        "form_submissions",
      ]) {
        expect(await count(scope, table, "person_id", personId), table).toBe(0);
      }
      expect(await count(scope, "persons", "id", personId)).toBe(0);
      expect(await count(scope, "user_links", "user_id", userId)).toBe(0);
      const members = await asApp(
        sql,
        scope,
        (tx) => tx`select 1 from app.organisation_members where user_id = ${userId}`,
      );
      expect(members).toHaveLength(0);
    });

    it("voids a live pending invitation and an expired one, and clears the contact from a past one", async () => {
      const scope = await community();
      const userId = newId();
      const personId = await adult(scope);
      await link(scope, userId, personId);
      const live = await invitation(scope, personId, "pending", "5 days");
      const expired = await invitation(scope, personId, "pending", "-5 days");
      const past = await invitation(scope, personId, "revoked", "5 days");

      await selfDelete(scope, userId);

      const rows = await asApp(
        sql,
        scope,
        (tx) =>
          tx<{ id: string; status: string; person_id: string | null; closed: boolean }[]>`
            select id, status, person_id, closed_at is not null as closed
            from app.invitations where id = any(${[live, expired, past]}::uuid[])
          `,
      );
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(live)).toMatchObject({ status: "void", person_id: null, closed: true });
      expect(byId.get(expired)).toMatchObject({ status: "void", person_id: null, closed: true });
      expect(byId.get(past)).toMatchObject({ status: "revoked", person_id: null });
    });

    it("deletes an empty household with its keys, and keeps a shared one", async () => {
      const scope = await community();
      const alone = await household(scope);
      const shared = await household(scope);
      const first = newId();
      const second = newId();
      const lonely = await adult(scope, alone);
      const sharing = await adult(scope, shared);
      await adult(scope, shared);
      await link(scope, first, lonely);
      await link(scope, second, sharing);

      await selfDelete(scope, first);
      expect(await count(scope, "households", "id", alone)).toBe(0);
      expect(await count(scope, "household_keys", "household_id", alone)).toBe(0);

      await selfDelete(scope, second);
      expect(await count(scope, "households", "id", shared)).toBe(1);
      expect(await count(scope, "household_keys", "household_id", shared)).toBe(1);
    });

    it("keeps the membership while another link remains, and removes it with the last one", async () => {
      const scope = await community();
      const second = await community(scope.orgId);
      const userId = newId();
      const here = await adult(scope);
      const there = await adult(second);
      await link(scope, userId, here);
      await link(second, userId, there);

      await selfDelete(scope, userId);
      // This community's contact and link are gone, the other community's stay.
      expect(await count(scope, "persons", "id", here)).toBe(0);
      expect(await count(second, "persons", "id", there)).toBe(1);
      expect(await count(second, "user_links", "user_id", userId)).toBe(1);
      const kept = await asApp(
        sql,
        second,
        (tx) => tx`select 1 from app.organisation_members where user_id = ${userId}`,
      );
      expect(kept).toHaveLength(1);

      await selfDelete(second, userId);
      const gone = await asApp(
        sql,
        second,
        (tx) => tx`select 1 from app.organisation_members where user_id = ${userId}`,
      );
      expect(gone).toHaveLength(0);
    });

    it("leaves another community's and another organisation's rows untouched", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const other = await community();
      const userId = newId();
      const mine = await adult(scope);
      const siblingPerson = await adult(sibling);
      const otherPerson = await adult(other);
      await link(scope, userId, mine);
      await link(sibling, newId(), siblingPerson);
      await link(other, newId(), otherPerson);
      await seedDependents(sibling, siblingPerson, newId());
      await seedDependents(other, otherPerson, newId());

      await selfDelete(scope, userId);

      expect(await count(sibling, "persons", "id", siblingPerson)).toBe(1);
      expect(await count(sibling, "group_members", "person_id", siblingPerson)).toBe(1);
      expect(await count(sibling, "form_submissions", "person_id", siblingPerson)).toBe(1);
      expect(await count(other, "persons", "id", otherPerson)).toBe(1);
      expect(await count(other, "person_activity", "person_id", otherPerson)).toBe(1);
    });

    it("never deletes another community's contact when the account is linked in both", async () => {
      const scope = await community();
      const sibling = await community(scope.orgId);
      const userId = newId();
      const mine = await adult(scope);
      const theirs = await adult(sibling);
      await link(scope, userId, mine);
      await link(sibling, userId, theirs);
      await selfDelete(sibling, userId);
      expect(await count(scope, "persons", "id", mine)).toBe(1);
      expect(await count(sibling, "persons", "id", theirs)).toBe(0);
    });

    it("returns true when the account has a membership or a role in another organisation", async () => {
      const scope = await community();
      const elsewhere = await community();
      const userId = newId();
      const personId = await adult(scope);
      await link(scope, userId, personId);
      await member(elsewhere, userId);
      expect(await selfDelete(scope, userId)).toBe(true);

      const roleOnly = await community();
      const user2 = newId();
      const person2 = await adult(scope);
      await link(scope, user2, person2);
      await asApp(sql, roleOnly, async (tx) => {
        await tx`insert into app.organisation_members (org_id, user_id, source, created_at) values (${roleOnly.orgId}, ${user2}, 'invitation', now())`;
        await tx`insert into app.organisation_role_grants (id, org_id, user_id, role_key) values (${newId()}, ${roleOnly.orgId}, ${user2}, 'org_auditor')`;
      });
      expect(await selfDelete(scope, user2)).toBe(true);
    });
  });

  describe("app.member_account_in_use", () => {
    async function inUse(scope: Scope | null, userId: string): Promise<boolean> {
      return asApp(sql, scope, async (tx) => {
        const rows = await tx<
          { r: boolean }[]
        >`select app.member_account_in_use(${userId}::uuid) as r`;
        return rows[0]?.r === true;
      });
    }

    it("is owned by the migrator, runs with its owner's rights and fixed search path, and only the app role may run it", async () => {
      const rows = await sql<
        { owner: string; definer: boolean; config: string[]; app: boolean; others: boolean[] }[]
      >`
        select pg_get_userbyid(p.proowner) as owner,
               p.prosecdef as definer,
               p.proconfig as config,
               has_function_privilege('app', p.oid, 'execute') as app,
               array[
                 has_function_privilege('identity', p.oid, 'execute'),
                 has_function_privilege('platform', p.oid, 'execute')
               ] as others
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'app' and p.proname = 'member_account_in_use'
      `;
      expect(rows).toHaveLength(1);
      expect(rows[0]?.owner).toBe("migrator");
      expect(rows[0]?.definer).toBe(true);
      expect(rows[0]?.config).toContain("search_path=pg_catalog, app");
      expect(rows[0]?.app).toBe(true);
      expect(rows[0]?.others).toEqual([false, false]);
      const acl = await sql<{ grantee: string }[]>`
        select case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end as grantee
        from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        cross join lateral aclexplode(p.proacl) a
        where n.nspname = 'app' and p.proname = 'member_account_in_use'
        order by 1
      `;
      expect(acl.map((r) => r.grantee)).toEqual(["app", "migrator"]);
    });

    it("answers with no tenant scope set, across organisations", async () => {
      const here = await community();
      const there = await community();
      const member1 = newId();
      const roleOnly = newId();
      const communityRole = newId();
      const nobody = newId();
      await member(here, member1);
      await member(there, roleOnly);
      await member(there, communityRole);
      await asApp(sql, there, async (tx) => {
        await tx`insert into app.organisation_role_grants (id, org_id, user_id, role_key) values (${newId()}, ${there.orgId}, ${roleOnly}, 'org_auditor')`;
        await tx`insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values (${newId()}, ${there.orgId}, ${there.communityId}, ${communityRole}, 'staff')`;
      });
      expect(await inUse(null, member1)).toBe(true);
      expect(await inUse(null, roleOnly)).toBe(true);
      expect(await inUse(null, communityRole)).toBe(true);
      expect(await inUse(null, nobody)).toBe(false);
      // A scope for another organisation changes nothing.
      expect(await inUse(there, member1)).toBe(true);
    });
  });
});
