import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { verifyAuditChain } from "../src/audit-verify.js";
import { newId } from "../src/ids.js";
import { applyMigrations, applyProductMigrations } from "../src/migrate.js";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "../src/plaintext.js";
import { withOrgTransaction } from "../src/tx.js";
import { freshDatabase, type FreshDatabase } from "./fixtures/database-fixture.js";

type Runtime = {
  directUrl: string;
  passwords: {
    app: string;
    identity: string;
    platform: string;
  };
};

type Journal = {
  entries: {
    idx: number;
    version: string;
    when: number;
    tag: string;
    breakpoints: boolean;
  }[];
};

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIZZLE = path.join(DIR, "../drizzle");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function roleDatabaseUrl(
  directDbUrl: string,
  role: "app" | "identity" | "platform",
  password: string,
): string {
  const url = new URL(directDbUrl);
  url.username = role;
  url.password = password;
  return url.toString();
}

function bytes32(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

function pgErrorOf(error: unknown): { code?: string; constraint_name?: string; message?: string } {
  if (typeof error === "object" && error !== null) {
    return error as { code?: string; constraint_name?: string; message?: string };
  }
  return {};
}

describe("staff 2FA recovery migration 0025", () => {
  let runtime: Runtime;
  let database: FreshDatabase;
  let sql: ReturnType<typeof createPlaintextDirectSql>;
  let appSql: ReturnType<typeof createPlaintextAppSql>;
  let identitySql: ReturnType<typeof createPlaintextIdentitySql>;
  let platformSql: ReturnType<typeof createPlaintextPlatformSql>;
  let folder: string;

  const orgA = newId();
  const orgB = newId();
  const commA1 = newId();
  const commA2 = newId();
  const commB1 = newId();

  const operatorUserId = newId();
  const personP = newId();
  const userQ = newId();
  const soloPerson = newId();
  const orgBOnlyUser = newId();
  const noOrgPerson = newId();

  const preGrantEventId = newId();
  const preSecondFactorEventId = newId();

  beforeAll(async () => {
    runtime = loadRuntime();
    database = await freshDatabase(runtime.directUrl);
    sql = createPlaintextDirectSql(database.url);
    appSql = createPlaintextAppSql(roleDatabaseUrl(database.url, "app", runtime.passwords.app));
    identitySql = createPlaintextIdentitySql(
      roleDatabaseUrl(database.url, "identity", runtime.passwords.identity),
    );
    platformSql = createPlaintextPlatformSql(
      roleDatabaseUrl(database.url, "platform", runtime.passwords.platform),
    );

    folder = mkdtempSync(path.join(tmpdir(), "hub-db-2fa-recovery-"));
    cpSync(DRIZZLE, folder, { recursive: true });
    const journalPath = path.join(folder, "meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.filter((entry) => entry.idx <= 24);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));

    // Apply migrations 0000..0024 via the real migrator path first.
    await applyMigrations({
      sql,
      folder,
      table: "__drizzle_migrations",
    });

    // Seed organisations, communities, users, memberships, grants and pre-0025 events.
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`
        insert into platform.organisations (id, slug, region, kind) values
          (${orgA}, ${`org-${orgA}`}, 'au', 'explicit'),
          (${orgB}, ${`org-${orgB}`}, 'au', 'explicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region) values
          (${commA1}, ${orgA}, ${`comm-${commA1}`}, 'au'),
          (${commA2}, ${orgA}, ${`comm-${commA2}`}, 'au'),
          (${commB1}, ${orgB}, ${`comm-${commB1}`}, 'au')
      `;
      await tx`
        insert into identity.users (id, region, email, email_bidx) values
          (${operatorUserId}, 'au', ${bytes32()}, ${bytes32()}),
          (${personP}, 'au', ${bytes32()}, ${bytes32()}),
          (${userQ}, 'au', ${bytes32()}, ${bytes32()}),
          (${soloPerson}, 'au', ${bytes32()}, ${bytes32()}),
          (${orgBOnlyUser}, 'au', ${bytes32()}, ${bytes32()}),
          (${noOrgPerson}, 'au', ${bytes32()}, ${bytes32()})
      `;
      await tx`
        insert into identity.operator_events (id, user_id, action, role_key, request_id, occurred_at)
        values (
          ${preGrantEventId}, ${operatorUserId}, 'granted', 'platform_security',
          ${newId()}, '2026-11-28T00:00:00.000Z'::timestamptz
        )
      `;
      await tx`
        insert into identity.second_factor_events (id, user_id, event, occurred_at)
        values (${preSecondFactorEventId}, ${personP}, 'totp_enrolled', '2026-11-28T00:00:00.000Z'::timestamptz)
      `;
    });

    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA1}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at) values
          (${orgA}, ${personP}, 'provision', now()),
          (${orgA}, ${userQ}, 'provision', now()),
          (${orgA}, ${soloPerson}, 'provision', now())
      `;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values
          (${newId()}, ${orgA}, ${commA1}, ${personP}, 'community_admin'),
          (${newId()}, ${orgA}, ${commA1}, ${personP}, 'staff'),
          (${newId()}, ${orgA}, ${commA1}, ${userQ}, 'community_admin')
      `;
    });

    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      await tx`select set_config('app.community_id', ${commA2}, true)`;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${newId()}, ${orgA}, ${commA2}, ${userQ}, 'community_admin')
      `;
    });

    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgB}, true)`;
      await tx`select set_config('app.community_id', ${commB1}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at) values
          (${orgB}, ${personP}, 'provision', now()),
          (${orgB}, ${userQ}, 'provision', now()),
          (${orgB}, ${orgBOnlyUser}, 'provision', now())
      `;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key) values
          (${newId()}, ${orgB}, ${commB1}, ${personP}, 'community_admin'),
          (${newId()}, ${orgB}, ${commB1}, ${userQ}, 'community_admin')
      `;
    });

    await sql.unsafe("reset role");

    // Apply 0025 from the working tree through the real migrate path.
    await applyProductMigrations(sql);
  }, 180_000);

  afterAll(async () => {
    if (appSql) {
      await appSql.end({ timeout: 1 });
    }
    if (identitySql) {
      await identitySql.end({ timeout: 1 });
    }
    if (platformSql) {
      await platformSql.end({ timeout: 1 });
    }
    if (sql) {
      await sql.end({ timeout: 1 });
    }
    if (folder) {
      rmSync(folder, { recursive: true, force: true });
    }
    if (database) {
      await database.drop();
    }
  }, 120_000);

  async function seedOrgWithCommunities(opts: {
    communities: number;
  }): Promise<{ orgId: string; communityIds: string[] }> {
    const orgId = newId();
    const communityIds: string[] = [];
    for (let i = 0; i < opts.communities; i += 1) {
      communityIds.push(newId());
    }
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`org-${orgId}`}, 'au', 'explicit')
      `;
      for (const commId of communityIds) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${commId}, ${orgId}, ${`comm-${commId}`}, 'au')
        `;
      }
    });
    return { orgId, communityIds };
  }

  async function seedUser(userId = newId()): Promise<string> {
    await identitySql`
      insert into identity.users (id, region, email, email_bidx)
      values (${userId}, 'au', ${bytes32()}, ${bytes32()})
    `;
    return userId;
  }

  async function seedMembership(orgId: string, userId: string): Promise<void> {
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${orgId}, ${userId}, 'provision', now())
      `;
    });
  }

  async function seedCommunityGrant(
    orgId: string,
    communityId: string,
    userId: string,
    roleKey: "community_admin" | "staff",
  ): Promise<string> {
    const grantId = newId();
    await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${orgId}, true)`;
      await tx`select set_config('app.community_id', ${communityId}, true)`;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${grantId}, ${orgId}, ${communityId}, ${userId}, ${roleKey})
      `;
    });
    return grantId;
  }

  async function seedSupportResetEvent(input: {
    actorUserId?: string;
    targetUserId: string;
    ticketReference?: string;
    occurredAt?: Date;
  }): Promise<string> {
    const eventId = newId();
    const actorUserId = input.actorUserId ?? operatorUserId;
    const ticketReference = input.ticketReference ?? "TKT-2026-001";
    const occurredAt = (input.occurredAt ?? new Date("2026-11-29T00:00:00.000Z")).toISOString();
    await identitySql`
      insert into identity.operator_events (
        id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
      ) values (
        ${eventId}, ${actorUserId}, 'second_factor_reset', null, ${newId()},
        ${occurredAt}::timestamptz, ${input.targetUserId}, ${ticketReference}
      )
    `;
    return eventId;
  }

  // Pin 8 / Spec test 16
  it("pin 8: organisation_members_definer_read policy is FOR SELECT only", async () => {
    const rows = await sql<{ cmd: string; roles: string[] }[]>`
      select cmd, roles
      from pg_policies
      where schemaname = 'app'
        and tablename = 'organisation_members'
        and policyname = 'organisation_members_definer_read'
    `;
    expect(rows).toEqual([{ cmd: "SELECT", roles: ["migrator"] }]);
  });

  // Pin 51 / Spec test 16
  it("pin 51: policy is TO migrator only and app sees only its organisation's members", async () => {
    const visible = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      return tx<{ org_id: string; user_id: string }[]>`
        select org_id::text, user_id::text
        from app.organisation_members
        order by org_id, user_id
      `;
    });

    expect(visible.every((row) => row.org_id === orgA)).toBe(true);
    expect(visible.map((row) => row.user_id)).not.toContain(orgBOnlyUser);
    expect(visible.map((row) => row.user_id).sort()).toEqual([personP, soloPerson, userQ].sort());

    const [privPublic] = await sql<{ has_select: boolean }[]>`
      select has_table_privilege('public', 'app.organisation_members', 'SELECT') as has_select
    `;
    const [privIdentity] = await sql<{ has_select: boolean }[]>`
      select has_table_privilege('identity', 'app.organisation_members', 'SELECT') as has_select
    `;
    const [privPlatform] = await sql<{ has_select: boolean }[]>`
      select has_table_privilege('platform', 'app.organisation_members', 'SELECT') as has_select
    `;
    expect(privPublic?.has_select).toBe(false);
    expect(privIdentity?.has_select).toBe(false);
    expect(privPlatform?.has_select).toBe(false);

    await expect(identitySql`select 1 from app.organisation_members`).rejects.toMatchObject({
      code: "42501",
    });
    await expect(platformSql`select 1 from app.organisation_members`).rejects.toMatchObject({
      code: "42501",
    });
  });

  // Pin 52 / Spec test 14 & 15
  it("pin 52: both functions are SECURITY DEFINER owned by migrator and user_in_other_organisation answers for multi-org members", async () => {
    const procs = await sql<{ proname: string; prosecdef: boolean; owner: string }[]>`
      select p.proname, p.prosecdef, pg_get_userbyid(p.proowner) as owner
      from pg_proc p
      where p.pronamespace = 'app'::regnamespace
        and p.proname in ('user_in_other_organisation', 'record_support_factor_reset')
      order by p.proname
    `;
    expect(procs).toEqual([
      { proname: "record_support_factor_reset", prosecdef: true, owner: "migrator" },
      { proname: "user_in_other_organisation", prosecdef: true, owner: "migrator" },
    ]);

    const multi = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      const [row] = await tx<{ result: boolean }[]>`
        select app.user_in_other_organisation(${personP}) as result
      `;
      return row?.result;
    });
    expect(multi).toBe(true);

    const single = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', ${orgA}, true)`;
      const [row] = await tx<{ result: boolean }[]>`
        select app.user_in_other_organisation(${soloPerson}) as result
      `;
      return row?.result;
    });
    expect(single).toBe(false);
  });

  // Pin 53 / Spec test 14 & 15
  it("pin 53: both functions pin search_path to pg_catalog, app", async () => {
    const procs = await sql<{ proname: string; proconfig: string[] | null }[]>`
      select p.proname, p.proconfig
      from pg_proc p
      where p.pronamespace = 'app'::regnamespace
        and p.proname in ('user_in_other_organisation', 'record_support_factor_reset')
      order by p.proname
    `;
    expect(procs).toEqual([
      { proname: "record_support_factor_reset", proconfig: ["search_path=pg_catalog, app"] },
      { proname: "user_in_other_organisation", proconfig: ["search_path=pg_catalog, app"] },
    ]);
  });

  // Pin 54 / Spec test 14 & 15
  it("pin 54: PUBLIC, identity and platform have no EXECUTE on either function", async () => {
    const signatures = [
      "app.user_in_other_organisation(uuid)",
      "app.record_support_factor_reset(uuid, uuid, uuid)",
    ] as const;

    for (const sig of signatures) {
      for (const role of ["public", "identity", "platform"] as const) {
        const [row] = await sql<{ can_exec: boolean }[]>`
          select has_function_privilege(${role}, ${sig}, 'EXECUTE') as can_exec
        `;
        expect(row?.can_exec, `${role} on ${sig}`).toBe(false);
      }
    }
  });

  // Pin 18 / Spec test 14 & 15
  it("pin 18: only app has EXECUTE on both definer functions", async () => {
    const signatures = [
      "app.user_in_other_organisation(uuid)",
      "app.record_support_factor_reset(uuid, uuid, uuid)",
    ] as const;

    for (const sig of signatures) {
      const [appPriv] = await sql<{ can_exec: boolean }[]>`
        select has_function_privilege('app', ${sig}, 'EXECUTE') as can_exec
      `;
      expect(appPriv?.can_exec, `app on ${sig}`).toBe(true);

      for (const role of ["public", "identity", "platform"] as const) {
        const [row] = await sql<{ can_exec: boolean }[]>`
          select has_function_privilege(${role}, ${sig}, 'EXECUTE') as can_exec
        `;
        expect(row?.can_exec, `${role} on ${sig}`).toBe(false);
      }
    }
  });

  // Pin 19 / Spec test 16
  it("pin 19: identity.support_reset_records is closed to runtime roles and PUBLIC", async () => {
    const kinds = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE"] as const;
    for (const role of ["identity", "public", "app", "platform"] as const) {
      for (const kind of kinds) {
        const [row] = await sql<{ granted: boolean }[]>`
          select has_table_privilege(${role}, 'identity.support_reset_records', ${kind}) as granted
        `;
        expect(row?.granted, `${role} ${kind} identity.support_reset_records`).toBe(false);
      }
    }

    await expect(identitySql`select 1 from identity.support_reset_records`).rejects.toMatchObject({
      code: "42501",
    });
  });

  // Pin 9 / Spec test 14
  it("pin 9: user_in_other_organisation raises app.org_id is not set when unset or empty", async () => {
    const freshApp = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    try {
      // Truly unset GUC on a fresh connection
      await expect(
        freshApp.begin(async (tx) => {
          await tx`select app.user_in_other_organisation(${personP})`;
        }),
      ).rejects.toThrow("app.org_id is not set");

      // Empty string GUC
      await expect(
        freshApp.begin(async (tx) => {
          await tx`select set_config('app.org_id', '', true)`;
          await tx`select app.user_in_other_organisation(${personP})`;
        }),
      ).rejects.toThrow("app.org_id is not set");
    } finally {
      await freshApp.end({ timeout: 1 });
    }
  });

  // Pin 10 / Spec test 14
  it("pin 10: user_in_other_organisation raises user is not a member for a non-member of app.org_id", async () => {
    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select app.user_in_other_organisation(${orgBOnlyUser})`;
      }),
    ).rejects.toThrow("user is not a member");

    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select app.user_in_other_organisation(${newId()})`;
      }),
    ).rejects.toThrow("user is not a member");
  });

  // Pin 11 / Spec test 15
  it("pin 11: record_support_factor_reset refuses app.org_id set and writes nothing", async () => {
    const eventId = await seedSupportResetEvent({ targetUserId: soloPerson });
    const reqId = newId();

    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', ${orgA}, true)`;
        await tx`select app.record_support_factor_reset(${soloPerson}, ${eventId}, ${reqId})`;
      }),
    ).rejects.toThrow("app.org_id is set");

    const [rec] = await sql<{ count: number }[]>`
      select count(*)::int as count from identity.support_reset_records where operator_event_id = ${eventId}
    `;
    expect(rec?.count).toBe(0);

    const audits = await withOrgTransaction(
      appSql,
      orgA,
      (tx) => tx<{ id: string }[]>`select id from app.audit_events where request_id = ${reqId}`,
    );
    expect(audits).toEqual([]);
  });

  // Pin 12 / Spec test 15
  it("pin 12: record_support_factor_reset refuses missing event or event for another target", async () => {
    const wrongTargetEventId = await seedSupportResetEvent({ targetUserId: soloPerson });
    const reqId = newId();

    // Event for another person
    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select app.record_support_factor_reset(${personP}, ${wrongTargetEventId}, ${reqId})`;
      }),
    ).rejects.toThrow("operator event not found");

    // Non-existent event
    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select app.record_support_factor_reset(${personP}, ${newId()}, ${reqId})`;
      }),
    ).rejects.toThrow("operator event not found");

    // Existing non-reset operator event
    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select app.record_support_factor_reset(${operatorUserId}, ${preGrantEventId}, ${reqId})`;
      }),
    ).rejects.toThrow("operator event not found");

    const [rec] = await sql<{ count: number }[]>`
      select count(*)::int as count
      from identity.support_reset_records
      where operator_event_id in (${wrongTargetEventId}, ${preGrantEventId})
    `;
    expect(rec?.count).toBe(0);
  });

  // Pin 13 / Spec test 15
  it("pin 13: second call for the same operator event raises and writes nothing", async () => {
    const { orgId } = await seedOrgWithCommunities({ communities: 1 });
    const targetId = await seedUser();
    await seedMembership(orgId, targetId);
    const eventId = await seedSupportResetEvent({ targetUserId: targetId });
    const req1 = newId();
    const req2 = newId();

    const firstWritten = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', '', true)`;
      const [row] = await tx<{ n: number }[]>`
        select app.record_support_factor_reset(${targetId}, ${eventId}, ${req1}) as n
      `;
      return row?.n;
    });
    expect(firstWritten).toBe(1);

    await expect(
      appSql.begin(async (tx) => {
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select app.record_support_factor_reset(${targetId}, ${eventId}, ${req2})`;
      }),
    ).rejects.toThrow("operator event already recorded");

    const audits = await withOrgTransaction(
      appSql,
      orgId,
      (tx) => tx<{ request_id: string }[]>`select request_id::text from app.audit_events`,
    );
    expect(audits).toEqual([{ request_id: req1 }]);
  });

  // Pin 14 / Spec test 15 (P7 forced unique constraint violation + retry sequence counting)
  it("pin 14: retries only on audit_events_org_id_seq_unique and re-raises other unique_violations after one attempt", async () => {
    const { orgId } = await seedOrgWithCommunities({ communities: 1 });
    const targetId = await seedUser();
    await seedMembership(orgId, targetId);
    const eventId = await seedSupportResetEvent({ targetUserId: targetId });
    const collidedReqId = newId();

    await withOrgTransaction(appSql, orgId, async (tx) => {
      await tx`
        insert into app.audit_events (
          id, actor_kind, actor_id, action, target_ids, purpose, request_id
        ) values (
          ${newId()}, 'system', null, 'audit.seed.initial', '{}'::uuid[], 'audit.seed.initial', ${collidedReqId}
        )
      `;
    });

    await sql.unsafe("create sequence if not exists public.test_attempts");
    await sql.unsafe("select setval('public.test_attempts', 1, false)");
    await sql.unsafe("grant usage, select on sequence public.test_attempts to migrator");
    await sql.unsafe(`
      create or replace function public.test_count_audit_attempt()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $$
      begin
        perform pg_catalog.nextval('public.test_attempts');
        return NEW;
      end;
      $$
    `);
    await sql.unsafe(`
      create trigger zz_test_audit_attempts_trigger
      before insert on app.audit_events
      for each row
      execute function public.test_count_audit_attempt()
    `);
    await sql.unsafe(
      "create unique index test_audit_request_id_unique on app.audit_events (request_id)",
    );

    try {
      let caught: unknown;
      try {
        await appSql.begin(async (tx) => {
          await tx`select set_config('app.org_id', '', true)`;
          await tx`select app.record_support_factor_reset(${targetId}, ${eventId}, ${collidedReqId})`;
        });
      } catch (error) {
        caught = error;
      }

      const pgErr = pgErrorOf(caught);
      expect(pgErr.code).toBe("23505");
      expect(pgErr.constraint_name).toBe("test_audit_request_id_unique");

      const [attempts] = await sql<{ last_value: string; is_called: boolean }[]>`
        select last_value::text, is_called from public.test_attempts
      `;
      expect(attempts?.is_called).toBe(true);
      expect(Number(attempts?.last_value)).toBe(1);
    } finally {
      await sql.unsafe("drop index if exists app.test_audit_request_id_unique");
      await sql.unsafe("drop trigger if exists zz_test_audit_attempts_trigger on app.audit_events");
      await sql.unsafe("drop function if exists public.test_count_audit_attempt()");
      await sql.unsafe("drop sequence if exists public.test_attempts");
    }
  });

  // Pin 15 / Spec test 15 (P7 same-transaction reads)
  it("pin 15: clears app.org_id and app.community_id to empty string in the same transaction", async () => {
    const { orgId, communityIds } = await seedOrgWithCommunities({ communities: 1 });
    const targetId = await seedUser();
    await seedMembership(orgId, targetId);
    await seedCommunityGrant(orgId, communityIds[0]!, targetId, "community_admin");
    const eventId = await seedSupportResetEvent({ targetUserId: targetId });
    const reqId = newId();

    const freshApp = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    try {
      const settings = await freshApp.begin(async (tx) => {
        const [res] = await tx<{ written: number }[]>`
          select app.record_support_factor_reset(${targetId}, ${eventId}, ${reqId}) as written
        `;
        const [gucs] = await tx<{ org_id: string | null; community_id: string | null }[]>`
          select
            current_setting('app.org_id', true) as org_id,
            current_setting('app.community_id', true) as community_id
        `;
        return { written: res?.written, gucs };
      });

      expect(settings.written).toBe(2);
      expect(settings.gucs?.org_id).toBe("");
      expect(settings.gucs?.community_id).toBe("");
    } finally {
      await freshApp.end({ timeout: 1 });
    }
  });

  // Pin 16 / Spec test 15 (O6 removes community_admin across all organisations)
  it("pin 16: removes P's community_admin grants in both organisations and audits each with p_request_id", async () => {
    const org1 = await seedOrgWithCommunities({ communities: 2 });
    const org2 = await seedOrgWithCommunities({ communities: 1 });
    const targetP = await seedUser();
    await seedMembership(org1.orgId, targetP);
    await seedMembership(org2.orgId, targetP);
    const grant1 = await seedCommunityGrant(
      org1.orgId,
      org1.communityIds[0]!,
      targetP,
      "community_admin",
    );
    const grant2 = await seedCommunityGrant(
      org2.orgId,
      org2.communityIds[0]!,
      targetP,
      "community_admin",
    );
    const eventId = await seedSupportResetEvent({ targetUserId: targetP });
    const reqId = newId();

    const written = await appSql.begin(async (tx) => {
      await tx`select set_config('app.org_id', '', true)`;
      const [row] = await tx<{ n: number }[]>`
        select app.record_support_factor_reset(${targetP}, ${eventId}, ${reqId}) as n
      `;
      return row?.n;
    });
    expect(written).toBe(4);

    // Both community_admin grants are deleted
    const remaining = await sql<{ id: string }[]>`
      select id::text from app.community_role_grants where id in (${grant1}, ${grant2})
    `;
    expect(remaining).toEqual([]);

    // Recorded-event row matches
    const [rec] = await sql<{ audit_row_count: number }[]>`
      select audit_row_count from identity.support_reset_records where operator_event_id = ${eventId}
    `;
    expect(rec?.audit_row_count).toBe(4);

    // Both orgs have reset_started_by_support + revoked_by_support with p_request_id and valid audit chain
    for (const [orgId, grantId] of [
      [org1.orgId, grant1],
      [org2.orgId, grant2],
    ] as const) {
      const rows = await withOrgTransaction(appSql, orgId, async (tx) => {
        await verifyAuditChain(tx);
        return tx<
          {
            seq: string;
            actor_kind: string;
            actor_id: string;
            action: string;
            purpose: string;
            target_ids: string[];
            request_id: string;
          }[]
        >`
          select
            seq::text,
            actor_kind,
            actor_id::text,
            action,
            purpose,
            target_ids::text[],
            request_id::text
          from app.audit_events
          order by seq
        `;
      });

      expect(rows).toEqual([
        {
          seq: "1",
          actor_kind: "support",
          actor_id: operatorUserId,
          action: "access.second_factor.reset_started_by_support",
          purpose: "access.second_factor.reset_started_by_support",
          target_ids: [targetP, eventId],
          request_id: reqId,
        },
        {
          seq: "2",
          actor_kind: "support",
          actor_id: operatorUserId,
          action: "access.role.revoked_by_support",
          purpose: "access.role.revoked_by_support",
          target_ids: [grantId, targetP, eventId],
          request_id: reqId,
        },
      ]);
    }
  });

  // Pin 17 / Spec test 15 (O6 keeps P's non-community_admin grants and other users' grants)
  it("pin 17: keeps P's staff grant and Q's community_admin grants in P's organisation", async () => {
    const org = await seedOrgWithCommunities({ communities: 2 });
    const targetP = await seedUser();
    const otherQ = await seedUser();
    await seedMembership(org.orgId, targetP);
    await seedMembership(org.orgId, otherQ);
    const pAdminGrant = await seedCommunityGrant(
      org.orgId,
      org.communityIds[0]!,
      targetP,
      "community_admin",
    );
    const pStaffGrant = await seedCommunityGrant(org.orgId, org.communityIds[0]!, targetP, "staff");
    const qGrantSameComm = await seedCommunityGrant(
      org.orgId,
      org.communityIds[0]!,
      otherQ,
      "community_admin",
    );
    const qGrantOtherComm = await seedCommunityGrant(
      org.orgId,
      org.communityIds[1]!,
      otherQ,
      "community_admin",
    );
    const eventId = await seedSupportResetEvent({ targetUserId: targetP });
    const reqId = newId();

    const written = await appSql.begin(async (tx) => {
      const [row] = await tx<{ n: number }[]>`
        select app.record_support_factor_reset(${targetP}, ${eventId}, ${reqId}) as n
      `;
      return row?.n;
    });
    expect(written).toBe(2);

    const remaining = await sql<{ id: string; user_id: string; role_key: string }[]>`
      select id::text, user_id::text, role_key
      from app.community_role_grants
      where id in (${pAdminGrant}, ${pStaffGrant}, ${qGrantSameComm}, ${qGrantOtherComm})
      order by id
    `;
    expect(remaining).toEqual(
      [
        { id: pStaffGrant, user_id: targetP, role_key: "staff" },
        { id: qGrantSameComm, user_id: otherQ, role_key: "community_admin" },
        { id: qGrantOtherComm, user_id: otherQ, role_key: "community_admin" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  // Pin 74 / A8 M1: the support reset takes each organisation's lock (the one lockOrganisation takes).
  it("pin 74: record_support_factor_reset takes the organisation lock, so a community_admin grant to P waits for it", async () => {
    const { orgId, communityIds } = await seedOrgWithCommunities({ communities: 1 });
    const communityId = communityIds[0]!;
    const targetP = await seedUser();
    await seedMembership(orgId, targetP);
    const eventId = await seedSupportResetEvent({ targetUserId: targetP });
    const grantId = newId();

    // Holds a test-only advisory lock so that S2 stops on its first audit insert, which is after the
    // point where S2 takes the organisation lock.
    await sql.unsafe(`
      create or replace function public.test_hold_audit_insert()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $$
      begin
        if NEW.org_id = TG_ARGV[0]::uuid then
          perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('test.pin74.hold', 0));
        end if;
        return NEW;
      end;
      $$
    `);
    await sql.unsafe(`
      create trigger zz_test_hold_audit_trigger
      before insert on app.audit_events
      for each row
      execute function public.test_hold_audit_insert('${orgId}')
    `);

    const holder = createPlaintextDirectSql(database.url);
    const s2Sql = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    const grantSql = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    let releaseHold!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let holding!: () => void;
    const holdingPromise = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const holderDone = holder.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('test.pin74.hold', 0))`;
      holding();
      await gate;
    });
    holderDone.catch(() => holding());

    async function isWaitingOnAdvisoryLock(pid: number): Promise<boolean> {
      const rows = await sql<{ waiting: boolean }[]>`
        select (wait_event_type = 'Lock' and wait_event = 'advisory') as waiting
        from pg_stat_activity
        where pid = ${pid}
      `;
      return rows[0]?.waiting === true;
    }

    async function pollUntil(done: () => boolean, check: () => Promise<boolean>): Promise<boolean> {
      const deadline = Date.now() + 5_000;
      while (!done() && Date.now() < deadline) {
        if (await check()) {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      return false;
    }

    let s2Pid: number | undefined;
    let s2Settled = false;
    let grantPid: number | undefined;
    let grantSettled = false;
    let s2Promise: Promise<number | undefined> = Promise.resolve(undefined);
    let grantPromise: Promise<void> = Promise.resolve();
    try {
      await holdingPromise;

      s2Promise = s2Sql
        .begin(async (tx) => {
          const [pidRow] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          s2Pid = pidRow?.pid;
          const [row] = await tx<{ n: number }[]>`
            select app.record_support_factor_reset(${targetP}, ${eventId}, ${newId()}) as n
          `;
          return row?.n;
        })
        .finally(() => {
          s2Settled = true;
        });
      s2Promise.catch(() => undefined);

      // S2 is stopped on the test lock, after it set the organisation and took its lock.
      const s2Blocked = await pollUntil(
        () => s2Settled,
        async () => s2Pid !== undefined && (await isWaitingOnAdvisoryLock(s2Pid)),
      );
      expect(s2Blocked, "S2 stopped on the test lock").toBe(true);

      // The grant path takes the same organisation lock lockOrganisation takes, then writes.
      grantPromise = grantSql
        .begin(async (tx) => {
          const [pidRow] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          grantPid = pidRow?.pid;
          await tx`select set_config('app.org_id', ${orgId}, true)`;
          await tx`select set_config('app.community_id', ${communityId}, true)`;
          await tx`
            select pg_advisory_xact_lock(
              hashtextextended('access.org:' || current_setting('app.org_id'), 0)
            )
          `;
          await tx`
            insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
            values (${grantId}, ${orgId}, ${communityId}, ${targetP}, 'community_admin')
          `;
        })
        .finally(() => {
          grantSettled = true;
        });
      grantPromise.catch(() => undefined);

      const grantWaited = await pollUntil(
        () => grantSettled,
        async () => grantPid !== undefined && (await isWaitingOnAdvisoryLock(grantPid)),
      );
      expect(grantWaited, "the grant waited while S2 held the organisation lock").toBe(true);
      expect(grantSettled, "the grant had not committed while S2 held the lock").toBe(false);

      releaseHold();
      const written = await s2Promise;
      await grantPromise;

      // S2 committed first with only its start row; the grant landed after S2, so S2 did not remove it.
      expect(written).toBe(1);
      const remaining = await sql<{ id: string }[]>`
        select id::text from app.community_role_grants where id = ${grantId}
      `;
      expect(remaining).toEqual([{ id: grantId }]);
    } finally {
      releaseHold();
      await Promise.allSettled([holderDone, s2Promise, grantPromise]);
      await sql.unsafe("drop trigger if exists zz_test_hold_audit_trigger on app.audit_events");
      await sql.unsafe("drop function if exists public.test_hold_audit_insert()");
      await holder.end({ timeout: 1 });
      await s2Sql.end({ timeout: 1 });
      await grantSql.end({ timeout: 1 });
    }
  });

  // Spec test 15: no-organisation person, old event (> 5 minutes), fresh connection
  it("records a person with no organisation cleanly once and refuses a second call, and accepts an event older than 5 minutes", async () => {
    const oldEventId = await seedSupportResetEvent({
      targetUserId: noOrgPerson,
      occurredAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    const req1 = newId();
    const req2 = newId();

    const freshApp = createPlaintextAppSql(
      roleDatabaseUrl(database.url, "app", runtime.passwords.app),
    );
    try {
      const written = await freshApp.begin(async (tx) => {
        const [row] = await tx<{ n: number }[]>`
          select app.record_support_factor_reset(${noOrgPerson}, ${oldEventId}, ${req1}) as n
        `;
        return row?.n;
      });
      expect(written).toBe(0);

      const [rec] = await sql<{ audit_row_count: number }[]>`
        select audit_row_count from identity.support_reset_records where operator_event_id = ${oldEventId}
      `;
      expect(rec?.audit_row_count).toBe(0);

      const audits = await sql<{ count: number }[]>`
        select count(*)::int as count from app.audit_events where request_id = ${req1}
      `;
      expect(audits[0]?.count).toBe(0);

      await expect(
        freshApp.begin(async (tx) => {
          await tx`select app.record_support_factor_reset(${noOrgPerson}, ${oldEventId}, ${req2})`;
        }),
      ).rejects.toThrow("operator event already recorded");

      const recCount = await sql<{ count: number }[]>`
        select count(*)::int as count from identity.support_reset_records where operator_event_id = ${oldEventId}
      `;
      expect(recCount[0]?.count).toBe(1);
    } finally {
      await freshApp.end({ timeout: 1 });
    }
  });

  // Spec test 15: two concurrent calls for one event write one set
  it("serialises two concurrent calls for one operator event so only one writes", async () => {
    const { orgId } = await seedOrgWithCommunities({ communities: 1 });
    const targetId = await seedUser();
    await seedMembership(orgId, targetId);
    const eventId = await seedSupportResetEvent({ targetUserId: targetId });
    const req1 = newId();
    const req2 = newId();

    const app1 = createPlaintextAppSql(roleDatabaseUrl(database.url, "app", runtime.passwords.app));
    const app2 = createPlaintextAppSql(roleDatabaseUrl(database.url, "app", runtime.passwords.app));
    try {
      const results = await Promise.allSettled([
        app1.begin(async (tx) => {
          const [row] = await tx<{ n: number }[]>`
            select app.record_support_factor_reset(${targetId}, ${eventId}, ${req1}) as n
          `;
          return row?.n;
        }),
        app2.begin(async (tx) => {
          const [row] = await tx<{ n: number }[]>`
            select app.record_support_factor_reset(${targetId}, ${eventId}, ${req2}) as n
          `;
          return row?.n;
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        message: expect.stringContaining("operator event already recorded"),
      });

      const audits = await withOrgTransaction(
        appSql,
        orgId,
        (tx) => tx<{ id: string }[]>`select id from app.audit_events`,
      );
      expect(audits).toHaveLength(1);
    } finally {
      await app1.end({ timeout: 1 });
      await app2.end({ timeout: 1 });
    }
  });

  // Spec test 15: seq collision retry succeeds up to 4 collisions (5 attempts) and raises on 5 collisions
  it("retries up to 5 attempts on audit_events_org_id_seq_unique collisions then raises", async () => {
    const { orgId } = await seedOrgWithCommunities({ communities: 1 });
    const targetId = await seedUser();
    await seedMembership(orgId, targetId);
    const eventOk = await seedSupportResetEvent({ targetUserId: targetId });
    const eventFail = await seedSupportResetEvent({ targetUserId: targetId });

    await sql.unsafe("create sequence if not exists public.test_attempts");
    await sql.unsafe("create sequence if not exists public.test_collisions");
    await sql.unsafe(
      "grant usage, select on sequence public.test_attempts, public.test_collisions to migrator",
    );
    await sql.unsafe(`
      create or replace function public.test_force_seq_collision()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $$
      declare
        v_max_collisions integer := TG_ARGV[0]::integer;
      begin
        perform pg_catalog.nextval('public.test_attempts');
        if pg_catalog.nextval('public.test_collisions') <= v_max_collisions then
          raise sqlstate '23505' using
            message = 'duplicate key value violates unique constraint "audit_events_org_id_seq_unique"',
            constraint = 'audit_events_org_id_seq_unique',
            table = 'audit_events',
            schema = 'app';
        end if;
        return NEW;
      end;
      $$
    `);

    try {
      // 4 forced collisions -> 5th attempt succeeds
      await sql.unsafe("select setval('public.test_attempts', 1, false)");
      await sql.unsafe("select setval('public.test_collisions', 1, false)");
      await sql.unsafe(`
        create trigger zz_test_seq_collision_trigger
        before insert on app.audit_events
        for each row
        execute function public.test_force_seq_collision('4')
      `);

      const reqOk = newId();
      const written = await appSql.begin(async (tx) => {
        const [row] = await tx<{ n: number }[]>`
          select app.record_support_factor_reset(${targetId}, ${eventOk}, ${reqOk}) as n
        `;
        return row?.n;
      });
      expect(written).toBe(1);

      const [attemptsOk] = await sql<{ last_value: string }[]>`
        select last_value::text from public.test_attempts
      `;
      expect(Number(attemptsOk?.last_value)).toBe(5);

      const auditsOk = await withOrgTransaction(
        appSql,
        orgId,
        (tx) => tx<{ request_id: string }[]>`select request_id::text from app.audit_events`,
      );
      expect(auditsOk).toEqual([{ request_id: reqOk }]);

      // 5 forced collisions -> exceeds 5 attempts and raises
      await sql.unsafe("drop trigger if exists zz_test_seq_collision_trigger on app.audit_events");
      await sql.unsafe("select setval('public.test_attempts', 1, false)");
      await sql.unsafe("select setval('public.test_collisions', 1, false)");
      await sql.unsafe(`
        create trigger zz_test_seq_collision_trigger
        before insert on app.audit_events
        for each row
        execute function public.test_force_seq_collision('5')
      `);

      const reqFail = newId();
      await expect(
        appSql.begin(async (tx) => {
          await tx`select app.record_support_factor_reset(${targetId}, ${eventFail}, ${reqFail})`;
        }),
      ).rejects.toMatchObject({
        code: "23505",
        constraint_name: "audit_events_org_id_seq_unique",
      });

      const [attemptsFail] = await sql<{ last_value: string }[]>`
        select last_value::text from public.test_attempts
      `;
      expect(Number(attemptsFail?.last_value)).toBe(5);

      const [recFail] = await sql<{ count: number }[]>`
        select count(*)::int as count from identity.support_reset_records where operator_event_id = ${eventFail}
      `;
      expect(recFail?.count).toBe(0);
    } finally {
      await sql.unsafe("drop trigger if exists zz_test_seq_collision_trigger on app.audit_events");
      await sql.unsafe("drop function if exists public.test_force_seq_collision()");
      await sql.unsafe("drop sequence if exists public.test_attempts");
      await sql.unsafe("drop sequence if exists public.test_collisions");
    }
  });

  // Spec test 26: CHECK constraints and FKs
  it("enforces every new CHECK constraint and FK on operator_events and second_factor_events", async () => {
    const occurredAt = "2026-11-29T00:00:00.000Z";
    const validResetEventId = newId();

    // Pre-0025 rows still exist and existing action/event shapes still succeed
    const [preOp] = await identitySql<{ action: string }[]>`
      select action from identity.operator_events where id = ${preGrantEventId}
    `;
    expect(preOp?.action).toBe("granted");

    const [preSf] = await identitySql<{ event: string }[]>`
      select event from identity.second_factor_events where id = ${preSecondFactorEventId}
    `;
    expect(preSf?.event).toBe("totp_enrolled");

    // Valid second_factor_reset operator_event (min 3 chars and max 32 chars accepted)
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${validResetEventId}, ${operatorUserId}, 'second_factor_reset', null, ${newId()},
          ${occurredAt}::timestamptz, ${personP}, 'AB-1'
        )
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'second_factor_reset', null, ${newId()},
          ${occurredAt}::timestamptz, ${personP}, ${"A".repeat(32)}
        )
      `,
    ).resolves.toBeDefined();

    // Missing target_user_id on second_factor_reset
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'second_factor_reset', null, ${newId()},
          ${occurredAt}::timestamptz, null, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_target" });

    // target_user_id set on non-reset action
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'signed_in', null, ${newId()},
          ${occurredAt}::timestamptz, ${personP}, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_target" });

    // Missing ticket_reference on second_factor_reset
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'second_factor_reset', null, ${newId()},
          ${occurredAt}::timestamptz, ${personP}, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });

    // ticket_reference set on non-reset action
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'signed_in', null, ${newId()},
          ${occurredAt}::timestamptz, null, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });

    // Bad ticket_reference values
    for (const badTicket of ["AB", "A".repeat(33), "INC 123", "user@example.test", "INC_123"]) {
      await expect(
        identitySql`
          insert into identity.operator_events (
            id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
          ) values (
            ${newId()}, ${operatorUserId}, 'second_factor_reset', null, ${newId()},
            ${occurredAt}::timestamptz, ${personP}, ${badTicket}
          )
        `,
        badTicket,
      ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_ticket" });
    }

    // role_key still must be null for second_factor_reset
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'second_factor_reset', 'platform_security', ${newId()},
          ${occurredAt}::timestamptz, ${personP}, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23514", constraint_name: "operator_events_role_key" });

    // target_user_id FK enforced
    await expect(
      identitySql`
        insert into identity.operator_events (
          id, user_id, action, role_key, request_id, occurred_at, target_user_id, ticket_reference
        ) values (
          ${newId()}, ${operatorUserId}, 'second_factor_reset', null, ${newId()},
          ${occurredAt}::timestamptz, ${newId()}, 'INC-123'
        )
      `,
    ).rejects.toMatchObject({ code: "23503" });

    // second_factor_events: reset_by_admin and reset_by_support
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_admin', ${occurredAt}::timestamptz, ${userQ}, null
        )
      `,
    ).resolves.toBeDefined();

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_support', ${occurredAt}::timestamptz, ${operatorUserId}, ${validResetEventId}
        )
      `,
    ).resolves.toBeDefined();

    // reset_by_admin without actor_user_id
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_admin', ${occurredAt}::timestamptz, null, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514" });

    // reset_by_admin with operator_event_id
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_admin', ${occurredAt}::timestamptz, ${userQ}, ${validResetEventId}
        )
      `,
    ).rejects.toMatchObject({ code: "23514" });

    // reset_by_support without actor_user_id or without operator_event_id
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_support', ${occurredAt}::timestamptz, null, ${validResetEventId}
        )
      `,
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_support', ${occurredAt}::timestamptz, ${operatorUserId}, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514" });

    // Non-reset event with actor_user_id or operator_event_id
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'totp_enrolled', ${occurredAt}::timestamptz, ${userQ}, null
        )
      `,
    ).rejects.toMatchObject({ code: "23514" });

    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'totp_enrolled', ${occurredAt}::timestamptz, null, ${validResetEventId}
        )
      `,
    ).rejects.toMatchObject({ code: "23514" });

    // operator_event_id FK enforced
    await expect(
      identitySql`
        insert into identity.second_factor_events (
          id, user_id, event, occurred_at, actor_user_id, operator_event_id
        ) values (
          ${newId()}, ${personP}, 'reset_by_support', ${occurredAt}::timestamptz, ${operatorUserId}, ${newId()}
        )
      `,
    ).rejects.toMatchObject({ code: "23503" });
  });

  // P6 membership probe query
  it("runs the P6 membership probe query finding community_role_grants with no organisation_members row", async () => {
    // Verify clean on the main seeded database
    const cleanOrphans = await sql.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      const communities = await tx<{ id: string; organisation_id: string }[]>`
        select id::text, organisation_id::text from platform.communities
      `;
      const found: { org_id: string; community_id: string; grant_id: string; user_id: string }[] =
        [];
      for (const c of communities) {
        await tx`select set_config('app.org_id', ${c.organisation_id}, true)`;
        await tx`select set_config('app.community_id', ${c.id}, true)`;
        const rows = await tx<
          { org_id: string; community_id: string; grant_id: string; user_id: string }[]
        >`
          select
            crg.org_id::text,
            crg.community_id::text,
            crg.id::text as grant_id,
            crg.user_id::text
          from app.community_role_grants crg
          left join app.organisation_members om
            on om.org_id = crg.org_id
           and om.user_id = crg.user_id
          where om.user_id is null
        `;
        found.push(...rows);
      }
      await tx`select set_config('app.org_id', '', true)`;
      await tx`select set_config('app.community_id', '', true)`;
      return found;
    });
    expect(cleanOrphans).toEqual([]);

    // Prove the probe detects a pre-0020 orphan grant (NOT VALID FK) after 0025
    const orphanDb = await freshDatabase(runtime.directUrl);
    const orphanSql = createPlaintextDirectSql(orphanDb.url);
    const orphanFolder = mkdtempSync(path.join(tmpdir(), "hub-db-p6-probe-"));
    try {
      cpSync(DRIZZLE, orphanFolder, { recursive: true });
      const jPath = path.join(orphanFolder, "meta/_journal.json");
      const j = JSON.parse(readFileSync(jPath, "utf8")) as Journal;
      j.entries = j.entries.filter((entry) => entry.idx <= 19);
      writeFileSync(jPath, JSON.stringify(j, null, 2));

      await applyMigrations({
        sql: orphanSql,
        folder: orphanFolder,
        table: "__drizzle_migrations",
      });

      const oId = newId();
      const cId = newId();
      const orphanUserId = newId();
      const orphanGrantId = newId();
      await orphanSql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`insert into platform.organisations (id, slug, region, kind) values (${oId}, ${`org-${oId}`}, 'au', 'explicit')`;
        await tx`insert into platform.communities (id, organisation_id, slug, region) values (${cId}, ${oId}, ${`comm-${cId}`}, 'au')`;
        await tx`select set_config('app.org_id', ${oId}, true)`;
        await tx`select set_config('app.community_id', ${cId}, true)`;
        await tx`
          insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
          values (${orphanGrantId}, ${oId}, ${cId}, ${orphanUserId}, 'community_admin')
        `;
      });

      await applyProductMigrations(orphanSql);

      const detected = await orphanSql.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        const communities = await tx<{ id: string; organisation_id: string }[]>`
          select id::text, organisation_id::text from platform.communities
        `;
        const found: { org_id: string; community_id: string; grant_id: string; user_id: string }[] =
          [];
        for (const c of communities) {
          await tx`select set_config('app.org_id', ${c.organisation_id}, true)`;
          await tx`select set_config('app.community_id', ${c.id}, true)`;
          const rows = await tx<
            { org_id: string; community_id: string; grant_id: string; user_id: string }[]
          >`
            select
              crg.org_id::text,
              crg.community_id::text,
              crg.id::text as grant_id,
              crg.user_id::text
            from app.community_role_grants crg
            left join app.organisation_members om
              on om.org_id = crg.org_id
             and om.user_id = crg.user_id
            where om.user_id is null
          `;
          found.push(...rows);
        }
        await tx`select set_config('app.org_id', '', true)`;
        await tx`select set_config('app.community_id', '', true)`;
        return found;
      });

      expect(detected).toEqual([
        {
          org_id: oId,
          community_id: cId,
          grant_id: orphanGrantId,
          user_id: orphanUserId,
        },
      ]);
    } finally {
      await orphanSql.end({ timeout: 1 });
      rmSync(orphanFolder, { recursive: true, force: true });
      await orphanDb.drop();
    }
  }, 180_000);
});
