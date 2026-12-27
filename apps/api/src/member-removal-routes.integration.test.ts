import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole, linkUser } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { rejectingSecondFactorNotice, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson } from "@community-hub/people";
import { catalogue } from "@community-hub/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { accessRoutes } from "./access-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { householdRoutes } from "./household-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";
import { signInWithTotp } from "./test-support/second-factor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const PORT = 18530;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const REMOVE_PATH = "/v1/access/members/remove";
const DENIED = "access.permission.denied";
const REMOVED = "access.member.removed";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

type Scope = {
  orgId: string;
  communityId: string;
  slug: string;
};

type SignedInUser = {
  userId: string;
  email: string;
  bearer: string;
};

type AuditRow = {
  actor_id: string | null;
  action: string;
  purpose: string;
  target_ids: string[];
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME,
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

function post(
  hostname: string,
  pathName: string,
  body: unknown,
  authorization?: string,
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": hostname,
  });
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("member removal route (POST /v1/access/members/remove)", () => {
  const now = new Date("2026-12-08T00:00:00.000Z");
  let server: Server;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  beforeAll(async () => {
    const runtime = loadRuntime();
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));

    const routes = [
      ...authRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        mail,
        notice: rejectingSecondFactorNotice,
        now: () => now,
        authHostname: AUTH_HOSTNAME,
        log: () => undefined,
      }),
      ...secondFactorRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        mail,
        notice: rejectingSecondFactorNotice,
        now: () => now,
        authHostname: AUTH_HOSTNAME,
        log: () => undefined,
      }),
      ...accessRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: () => undefined,
        guardLog: () => undefined,
      }),
      ...householdRoutes({
        checkout,
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        files: undefined,
        log: () => undefined,
        guardLog: () => undefined,
      }),
    ];

    server = startServer({ env: envFor(PORT), routes, signals: { on: () => undefined } });
    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  beforeEach(async () => {
    await identity`delete from identity.backup_codes`;
    await identity`delete from identity.totp_credentials`;
    await identity`delete from identity.sessions`;
    await identity`delete from identity.passkey_credentials`;
    await identity`delete from identity.passkey_challenges`;
    await identity`delete from identity.otp_challenges`;
    await identity`delete from identity.users`;
    await identity`delete from identity.identity_keys`;
  });

  async function createSession(email: string): Promise<SignedInUser> {
    const result = await signInWithTotp(fetch, email, {
      origin: `http://127.0.0.1:${PORT}`,
      hostname: AUTH_HOSTNAME,
      readEmailCode: () => mail.last?.code ?? "",
      now: () => now,
    });
    return {
      userId: result.userId,
      email,
      bearer: `Bearer ${result.accessToken}`,
    };
  }

  async function setupTwoOrgs(): Promise<{
    scopeA1: Scope;
    scopeA2: Scope;
    scopeB1: Scope;
    ownerA: SignedInUser;
    ownerB: SignedInUser;
  }> {
    const orgA = newId();
    const orgB = newId();
    const scopeA1: Scope = {
      orgId: orgA,
      communityId: newId(),
      slug: `mrr-a1-${newId().slice(-8)}`,
    };
    const scopeA2: Scope = {
      orgId: orgA,
      communityId: newId(),
      slug: `mrr-a2-${newId().slice(-8)}`,
    };
    const scopeB1: Scope = {
      orgId: orgB,
      communityId: newId(),
      slug: `mrr-b1-${newId().slice(-8)}`,
    };
    const planKey = `mrr_plan_${newId().slice(-8)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });

    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgA}, ${`mrr-org-a-${orgA}`}, 'au', 'implicit'),
          (${orgB}, ${`mrr-org-b-${orgB}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${scopeA1.communityId}, ${orgA}, ${scopeA1.slug}, 'au'),
          (${scopeA2.communityId}, ${orgA}, ${scopeA2.slug}, 'au'),
          (${scopeB1.communityId}, ${orgB}, ${scopeB1.slug}, 'au')
      `;
    });

    await assignPlan(platform, { organisationId: orgA, planKey, now });
    await assignPlan(platform, { organisationId: orgB, planKey, now });

    const ownerA = await createSession(`owner-a-${newId().slice(-8)}@example.test`);
    const ownerB = await createSession(`owner-b-${newId().slice(-8)}@example.test`);

    await withRequest({ requestId: REQUEST_ID }, async () => {
      await withAppTransaction(app, scopeA1, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerA.userId, actorUserId: ownerA.userId }),
      );
      await withAppTransaction(app, scopeB1, (tx) =>
        bootstrapOwner(tx, { now, userId: ownerB.userId, actorUserId: ownerB.userId }),
      );
    });

    return { scopeA1, scopeA2, scopeB1, ownerA, ownerB };
  }

  async function addMemberWithRole(
    scope: Scope,
    actorUserId: string,
    userId: string,
    roleKey: string | null,
  ): Promise<void> {
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        await addMember(tx, userId);
        if (roleKey !== null) {
          await grantRole(tx, {
            now,
            userId,
            roleKey,
            customRoleId: null,
            actorUserId,
          });
        }
      }),
    );
  }

  async function readAudits(scope: Scope): Promise<AuditRow[]> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        scope,
        (tx) =>
          tx<AuditRow[]>`
          select actor_id::text as actor_id, action, purpose, target_ids::text[] as target_ids
          from app.audit_events
          where org_id = current_setting('app.org_id')::uuid
          order by seq asc
        `,
      ),
    );
  }

  // The two organisations, with both owners holding a fresh second factor.
  async function setup(): Promise<Awaited<ReturnType<typeof setupTwoOrgs>>> {
    const env = await setupTwoOrgs();
    await setFresh(env.ownerA.userId, now);
    await setFresh(env.ownerB.userId, now);
    return env;
  }

  type Holdings = { member: number; community: number; organisation: number; links: number };

  // What one user holds in the organisation of `scope`: the membership row and the grants and
  // links that scope's community can see (the community tables are community-scoped).
  async function holdings(scope: Scope, userId: string): Promise<Holdings> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const count = async (rows: Promise<{ n: number }[]>): Promise<number> =>
          (await rows)[0]?.n ?? 0;
        return {
          member: await count(tx<{ n: number }[]>`
            select count(*)::int as n from app.organisation_members
            where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid`),
          community: await count(tx<{ n: number }[]>`
            select count(*)::int as n from app.community_role_grants
            where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid`),
          organisation: await count(tx<{ n: number }[]>`
            select count(*)::int as n from app.organisation_role_grants
            where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid`),
          links: await count(tx<{ n: number }[]>`
            select count(*)::int as n from app.user_links
            where org_id = current_setting('app.org_id')::uuid and user_id = ${userId}::uuid`),
        };
      }),
    );
  }

  async function setFresh(userId: string, at: Date | null): Promise<void> {
    await direct`
      update identity.sessions
      set fresh_factor_at = ${at === null ? null : at.toISOString()}::timestamptz
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
  }

  async function freshAt(userId: string): Promise<Date | null> {
    const rows = await direct<{ fresh_factor_at: Date | null }[]>`
      select fresh_factor_at from identity.sessions
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
    expect(rows).toHaveLength(1);
    return rows[0]?.fresh_factor_at ?? null;
  }

  async function liveSessions(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.sessions
      where user_id = ${userId} and revoked_at is null
    `;
    return rows[0]?.n ?? 0;
  }

  async function identityUsers(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.users where id = ${userId}
    `;
    return rows[0]?.n ?? 0;
  }

  async function spendAttempts(): Promise<number> {
    const rows = await direct<{ n: number }[]>`select count(*)::int as n from public.mrr_spend_log`;
    return rows[0]?.n ?? 0;
  }

  async function invitationCount(scope: Scope): Promise<number> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const rows = await tx<{ n: number }[]>`
          select count(*)::int as n from app.invitations
          where org_id = current_setting('app.org_id')::uuid
        `;
        return rows[0]?.n ?? 0;
      }),
    );
  }

  // A signed-in user with a fresh second factor who is a member of A1 with `roleKey`.
  async function freshMember(
    scope: Scope,
    actorUserId: string,
    label: string,
    roleKey: string | null,
  ): Promise<SignedInUser> {
    const user = await createSession(`${label}-${newId().slice(-8)}@example.test`);
    await addMemberWithRole(scope, actorUserId, user.userId, roleKey);
    await setFresh(user.userId, now);
    return user;
  }

  function remove(scope: Scope, actor: SignedInUser, userId: string): Promise<Response> {
    return post(API_HOSTNAME, REMOVE_PATH, { communitySlug: scope.slug, userId }, actor.bearer);
  }

  async function expectRefusal(response: Response, status: number, error?: string): Promise<void> {
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (error === undefined) {
      expect(await response.text()).toBe("");
    } else {
      expect(await response.json()).toEqual({ error });
    }
  }

  // A statement-level spy on identity.sessions: one row per statement that spends a fresh factor
  // (sets fresh_factor_at to null). It lets a test see whether the route tried to spend at all.
  beforeAll(async () => {
    await direct.unsafe(
      `create table if not exists public.mrr_spend_log (id bigserial primary key)`,
    );
    await direct.unsafe(`
      create or replace function public.mrr_spend_spy()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $$
      begin
        if current_query() ~ 'set\\s+fresh_factor_at\\s*=\\s*null' then
          insert into public.mrr_spend_log default values;
        end if;
        return null;
      end;
      $$
    `);
    await direct.unsafe(`drop trigger if exists zz_mrr_spend_spy on identity.sessions`);
    await direct.unsafe(`
      create trigger zz_mrr_spend_spy
      before update on identity.sessions
      for each statement
      execute function public.mrr_spend_spy()
    `);
  });

  afterAll(async () => {
    await direct.unsafe(`drop trigger if exists zz_mrr_spend_spy on identity.sessions`);
    await direct.unsafe(`drop function if exists public.mrr_spend_spy()`);
    await direct.unsafe(`drop table if exists public.mrr_spend_log`);
  });

  beforeEach(async () => {
    await direct.unsafe(`truncate public.mrr_spend_log`);
  });

  it("b2b pin 22: self remove is refused (422 self with a denial row) and the fresh factor stays unspent", async () => {
    const { scopeA1, ownerA } = await setup();
    await setFresh(ownerA.userId, now);
    const before = (await readAudits(scopeA1)).length;

    const response = await remove(scopeA1, ownerA, ownerA.userId);

    await expectRefusal(response, 422, "self");
    expect((await holdings(scopeA1, ownerA.userId)).member).toBe(1);
    expect(await freshAt(ownerA.userId)).not.toBeNull();
    expect(await spendAttempts()).toBe(0);
    expect((await readAudits(scopeA1)).slice(before)).toEqual([
      { actor_id: ownerA.userId, action: DENIED, purpose: REMOVED, target_ids: [ownerA.userId] },
    ]);
  });

  it("authorisation (D2): an org_admin removes staff; an org_admin cannot remove an org_owner, active or deactivated; a custom role with every permission is refused; a user who belongs to B only is 404", async () => {
    const { scopeA1, scopeB1, ownerA, ownerB } = await setup();
    const admin = await freshMember(scopeA1, ownerA.userId, "admin", "org_admin");
    const staff = await freshMember(scopeA1, ownerA.userId, "staff", "staff");
    const owner2 = await freshMember(scopeA1, ownerA.userId, "owner2", "org_owner");
    const customHolder = await freshMember(scopeA1, ownerA.userId, "custom", null);
    const bOnly = await freshMember(scopeB1, ownerB.userId, "bonly", "staff");
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeA1, async (tx) => {
        const role = await createCustomRole(tx, {
          now,
          key: "all_catalogue",
          name: "All Catalogue",
          description: "Holds every catalogue permission",
          permissions: [...catalogue()],
          actorUserId: ownerA.userId,
        });
        await grantRole(tx, {
          now,
          userId: customHolder.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: ownerA.userId,
        });
      }),
    );
    const before = (await readAudits(scopeA1)).length;

    await expectRefusal(await remove(scopeA1, admin, ownerA.userId), 403);
    await expectRefusal(await remove(scopeA1, admin, owner2.userId), 403);
    await direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${scopeA1.orgId}::uuid and user_id = ${owner2.userId}::uuid
    `;
    await expectRefusal(await remove(scopeA1, admin, owner2.userId), 403);
    await expectRefusal(await remove(scopeA1, customHolder, staff.userId), 403);
    await expectRefusal(await remove(scopeA1, ownerA, bOnly.userId), 404);

    const denials = (await readAudits(scopeA1)).slice(before);
    expect(denials).toEqual([
      { actor_id: admin.userId, action: DENIED, purpose: REMOVED, target_ids: [ownerA.userId] },
      { actor_id: admin.userId, action: DENIED, purpose: REMOVED, target_ids: [owner2.userId] },
      { actor_id: admin.userId, action: DENIED, purpose: REMOVED, target_ids: [owner2.userId] },
      {
        actor_id: customHolder.userId,
        action: DENIED,
        purpose: REMOVED,
        target_ids: [staff.userId],
      },
      { actor_id: ownerA.userId, action: DENIED, purpose: REMOVED, target_ids: [bOnly.userId] },
    ]);
    for (const user of [admin, customHolder, ownerA]) {
      expect(await freshAt(user.userId)).not.toBeNull();
    }
    expect((await holdings(scopeA1, staff.userId)).member).toBe(1);
    expect((await holdings(scopeB1, bOnly.userId)).member).toBe(1);

    const removed = await remove(scopeA1, admin, staff.userId);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({});
    expect((await holdings(scopeA1, staff.userId)).member).toBe(0);
    expect(await freshAt(admin.userId)).toBeNull();
  });

  it("b2b pin 25: without a fresh second factor remove answers 403 fresh_required, does not try to spend, and removes nothing", async () => {
    const { scopeA1, ownerA } = await setup();
    const staff = await freshMember(scopeA1, ownerA.userId, "staff25", "staff");
    const before = (await readAudits(scopeA1)).length;

    for (const at of [null, new Date(now.getTime() - 6 * 60_000)]) {
      await setFresh(ownerA.userId, at);
      await expectRefusal(await remove(scopeA1, ownerA, staff.userId), 403, "fresh_required");
    }

    expect(await spendAttempts()).toBe(0);
    expect((await holdings(scopeA1, staff.userId)).member).toBe(1);
    expect((await holdings(scopeA1, staff.userId)).community).toBe(1);
    expect((await readAudits(scopeA1)).slice(before)).toEqual([]);
  });

  it("b2b pin 26: a backup-code session and a recovery session answer 403 recovery_session, do not try to spend, and remove nothing", async () => {
    const { scopeA1, ownerA } = await setup();
    const staff = await freshMember(scopeA1, ownerA.userId, "staff26", "staff");
    const backup = await freshMember(scopeA1, ownerA.userId, "backup26", "org_admin");
    await direct`
      update identity.sessions set factor = 'otp_backup_code'
      where user_id = ${backup.userId} and kind = 'tenant' and revoked_at is null
    `;
    const recovering = await freshMember(scopeA1, ownerA.userId, "recovering26", "org_admin");
    await direct`
      update identity.sessions
      set recovery_until = ${new Date(now.getTime() + 3_600_000).toISOString()}::timestamptz
      where user_id = ${recovering.userId} and kind = 'tenant' and revoked_at is null
    `;

    await expectRefusal(await remove(scopeA1, backup, staff.userId), 403, "recovery_session");
    await expectRefusal(await remove(scopeA1, recovering, staff.userId), 403, "recovery_session");

    expect(await spendAttempts()).toBe(0);
    expect((await holdings(scopeA1, staff.userId)).member).toBe(1);
    expect(await freshAt(backup.userId)).not.toBeNull();
  });

  it("b2b pin 27: one removal spends the fresh factor, so a second removal in the same window answers 403 fresh_required", async () => {
    const { scopeA1, ownerA } = await setup();
    const first = await freshMember(scopeA1, ownerA.userId, "first27", "staff");
    const second = await freshMember(scopeA1, ownerA.userId, "second27", "staff");

    const ok = await remove(scopeA1, ownerA, first.userId);
    expect(ok.status).toBe(200);
    expect(await freshAt(ownerA.userId)).toBeNull();
    expect(await spendAttempts()).toBe(1);

    await expectRefusal(await remove(scopeA1, ownerA, second.userId), 403, "fresh_required");
    expect((await holdings(scopeA1, second.userId)).member).toBe(1);
    expect((await holdings(scopeA1, first.userId)).member).toBe(0);
  });

  it("b2b pin 28: a refused authorisation leaves the fresh factor unspent and the rows intact, and a not_fresh or recovery outcome from the spend itself removes nothing", async () => {
    const { scopeA1, ownerA } = await setup();
    const admin = await freshMember(scopeA1, ownerA.userId, "admin28", "org_admin");

    // An org_admin cannot remove the owner: refused before anything is spent or deleted.
    await expectRefusal(await remove(scopeA1, admin, ownerA.userId), 403);
    expect(await freshAt(admin.userId)).not.toBeNull();
    expect(await spendAttempts()).toBe(0);
    expect(await holdings(scopeA1, ownerA.userId)).toMatchObject({ member: 1, organisation: 1 });

    // The spend refuses although the read allowed it (a race): the row-level trigger skips the
    // spend, so the conditional update matches nothing, as if the factor had gone in between.
    const staff = await freshMember(scopeA1, ownerA.userId, "staff28", "staff");
    await direct.unsafe(`
      create or replace function public.mrr_skip_spend()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $$
      begin
        if new.fresh_factor_at is null and old.fresh_factor_at is not null then
          if tg_argv[0] = 'recovery' then
            update identity.sessions
            set recovery_until = now() + interval '1 hour'
            where id = old.id and recovery_until is null;
          end if;
          return null;
        end if;
        return new;
      end;
      $$
    `);
    try {
      for (const [mode, error] of [
        ["not_fresh", "fresh_required"],
        ["recovery", "recovery_session"],
      ] as const) {
        await setFresh(ownerA.userId, now);
        await direct`
          update identity.sessions set recovery_until = null
          where user_id = ${ownerA.userId} and kind = 'tenant' and revoked_at is null
        `;
        await direct.unsafe(`drop trigger if exists zz_mrr_skip_spend on identity.sessions`);
        await direct.unsafe(`
          create trigger zz_mrr_skip_spend
          before update on identity.sessions
          for each row
          when (old.user_id = '${ownerA.userId}')
          execute function public.mrr_skip_spend('${mode}')
        `);
        await expectRefusal(await remove(scopeA1, ownerA, staff.userId), 403, error);
        expect(await holdings(scopeA1, staff.userId)).toMatchObject({ member: 1, community: 1 });
      }
    } finally {
      await direct.unsafe(`drop trigger if exists zz_mrr_skip_spend on identity.sessions`);
      await direct.unsafe(`drop function if exists public.mrr_skip_spend()`);
    }
  });

  it("billing read-only: remove still succeeds", async () => {
    const { scopeA1, ownerA } = await setup();
    const staff = await freshMember(scopeA1, ownerA.userId, "billing", "staff");
    await setFresh(ownerA.userId, now);
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${scopeA1.orgId}::uuid, 'self_serve', ${`cus_${newId().slice(-8)}`}, ${`sub_${newId().slice(-8)}`}, 'canceled')
    `;

    const response = await remove(scopeA1, ownerA, staff.userId);

    expect(response.status).toBe(200);
    expect((await holdings(scopeA1, staff.userId)).member).toBe(0);
  });

  it("effect (two organisations): grants and links in A1 and A2 and the A membership go; B stays; the person, the account, the sessions and the invitations stay; the next request is refused in A and succeeds in B", async () => {
    const { scopeA1, scopeA2, scopeB1, ownerA, ownerB } = await setup();
    const shared = await freshMember(scopeA1, ownerA.userId, "shared", "community_admin");
    const bystander = await freshMember(scopeA1, ownerA.userId, "bystander", "community_admin");
    await withRequest({ requestId: REQUEST_ID }, async () => {
      for (const userId of [shared.userId, bystander.userId]) {
        await withAppTransaction(app, scopeA2, (tx) =>
          grantRole(tx, {
            now,
            userId,
            roleKey: "community_admin",
            customRoleId: null,
            actorUserId: ownerA.userId,
          }),
        );
      }
      await withAppTransaction(app, scopeA1, (tx) =>
        grantRole(tx, {
          now,
          userId: shared.userId,
          roleKey: "org_auditor",
          customRoleId: null,
          actorUserId: ownerA.userId,
        }),
      );
    });
    await addMemberWithRole(scopeB1, ownerB.userId, shared.userId, "community_admin");

    // One linked person per community for the member, and one in B.
    const persons: Record<string, string> = {};
    for (const [key, scope, actor] of [
      ["a1", scopeA1, ownerA],
      ["a2", scopeA2, ownerA],
      ["b1", scopeB1, ownerB],
    ] as const) {
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const person = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: `Linked${key}`,
            familyName: "Member",
            email: null,
            phone: null,
            actorUserId: actor.userId,
          });
          persons[key] = person.personId;
          await linkUser(tx, {
            now,
            userId: shared.userId,
            personId: person.personId,
            actorUserId: actor.userId,
          });
        }),
      );
    }
    const personCount = async (scope: Scope, personId: string): Promise<number> =>
      withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const rows = await tx<{ n: number }[]>`
            select count(*)::int as n from app.persons where id = ${personId}::uuid
          `;
          return rows[0]?.n ?? 0;
        }),
      );
    const households = async (scope: Scope, user: SignedInUser): Promise<number> =>
      (await post(API_HOSTNAME, "/v1/households/list", { communitySlug: scope.slug }, user.bearer))
        .status;

    expect(await holdings(scopeA1, shared.userId)).toEqual({
      member: 1,
      community: 1,
      organisation: 1,
      links: 1,
    });
    expect(await holdings(scopeA2, shared.userId)).toMatchObject({ community: 1, links: 1 });
    expect(await households(scopeA1, shared)).toBe(200);
    expect(await households(scopeA2, shared)).toBe(200);
    expect(await households(scopeB1, shared)).toBe(200);
    const invitationsBefore = await invitationCount(scopeA1);
    const sessionsBefore = await liveSessions(shared.userId);
    const auditBefore = (await readAudits(scopeA1)).length;
    const bystanderBefore = [
      await holdings(scopeA1, bystander.userId),
      await holdings(scopeA2, bystander.userId),
    ];

    const response = await remove(scopeA1, ownerA, shared.userId);

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({});
    // Read before the follow-up requests: a refused request writes its own denial row.
    const removalAudits = (await readAudits(scopeA1)).slice(auditBefore);
    for (const scope of [scopeA1, scopeA2]) {
      expect(await holdings(scope, shared.userId)).toEqual({
        member: 0,
        community: 0,
        organisation: 0,
        links: 0,
      });
    }
    expect(await holdings(scopeB1, shared.userId)).toEqual({
      member: 1,
      community: 1,
      organisation: 0,
      links: 1,
    });
    expect([
      await holdings(scopeA1, bystander.userId),
      await holdings(scopeA2, bystander.userId),
    ]).toEqual(bystanderBefore);

    // The person records, the account and the sessions stay; so do the invitation rows.
    expect(await personCount(scopeA1, persons.a1 ?? "")).toBe(1);
    expect(await personCount(scopeA2, persons.a2 ?? "")).toBe(1);
    expect(await personCount(scopeB1, persons.b1 ?? "")).toBe(1);
    expect(await identityUsers(shared.userId)).toBe(1);
    expect(await liveSessions(shared.userId)).toBe(sessionsBefore);
    expect(await invitationCount(scopeA1)).toBe(invitationsBefore);

    // The next request is refused in A and succeeds in B.
    expect(await households(scopeA1, shared)).toBe(403);
    expect(await households(scopeA2, shared)).toBe(403);
    expect(await households(scopeB1, shared)).toBe(200);

    expect(removalAudits).toEqual([
      {
        actor_id: ownerA.userId,
        action: REMOVED,
        purpose: REMOVED,
        target_ids: [shared.userId],
      },
    ]);
  });

  it("b2b pin 29: remove writes one audit row whose targetIds carry only the user id", async () => {
    const { scopeA1, ownerA } = await setup();
    const staff = await freshMember(scopeA1, ownerA.userId, "staff29", "staff");
    const before = (await readAudits(scopeA1)).length;

    expect((await remove(scopeA1, ownerA, staff.userId)).status).toBe(200);

    const rows = (await readAudits(scopeA1)).slice(before);
    expect(rows).toEqual([
      { actor_id: ownerA.userId, action: REMOVED, purpose: REMOVED, target_ids: [staff.userId] },
    ]);
    for (const id of rows.flatMap((row) => row.target_ids)) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    }
  });

  it("a failure injected after the spend removes nothing and the factor stays spent", async () => {
    const { scopeA1, ownerA } = await setup();
    const target = await freshMember(scopeA1, ownerA.userId, "target-fail", "staff");
    await setFresh(ownerA.userId, now);
    const before = (await readAudits(scopeA1)).length;
    // The definer function deletes the membership last; a trigger that raises there makes the
    // function raise after the grants and links were already deleted in its transaction.
    await direct.unsafe(`
      create or replace function public.mrr_fail_member_delete()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, public
      as $$
      begin
        raise exception 'forced failure';
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger zz_mrr_fail_member_delete
      before delete on app.organisation_members
      for each row
      when (old.user_id = '${target.userId}')
      execute function public.mrr_fail_member_delete()
    `);
    try {
      const response = await remove(scopeA1, ownerA, target.userId);

      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
      expect(await holdings(scopeA1, target.userId)).toMatchObject({
        member: 1,
        community: 1,
        organisation: 0,
      });
      expect(await freshAt(ownerA.userId)).toBeNull();
      expect(await spendAttempts()).toBe(1);
      expect((await readAudits(scopeA1)).slice(before)).toEqual([]);
    } finally {
      await direct.unsafe(
        `drop trigger if exists zz_mrr_fail_member_delete on app.organisation_members`,
      );
      await direct.unsafe(`drop function if exists public.mrr_fail_member_delete()`);
    }
  });

  it("a user with no membership row answers 404, removing twice answers 404 the second time, and the body, host and session are checked", async () => {
    const { scopeA1, scopeB1, ownerA, ownerB } = await setup();
    const staff = await freshMember(scopeA1, ownerA.userId, "staff404", "staff");
    const memberB = await freshMember(scopeB1, ownerB.userId, "memberb404", "staff");
    const stranger = await createSession(`stranger-${newId().slice(-8)}@example.test`);

    await expectRefusal(await remove(scopeA1, ownerA, memberB.userId), 404);
    await expectRefusal(await remove(scopeA1, ownerA, stranger.userId), 404);
    expect(await freshAt(ownerA.userId)).not.toBeNull();

    expect((await remove(scopeA1, ownerA, staff.userId)).status).toBe(200);
    await setFresh(ownerA.userId, now);
    await expectRefusal(await remove(scopeA1, ownerA, staff.userId), 404);
    expect(await freshAt(ownerA.userId)).not.toBeNull();
    expect((await holdings(scopeB1, memberB.userId)).member).toBe(1);

    const strict = await post(
      API_HOSTNAME,
      REMOVE_PATH,
      { communitySlug: scopeA1.slug, userId: staff.userId, extra: true },
      ownerA.bearer,
    );
    await expectRefusal(strict, 400);
    const foreign = await post(
      "wrong.example.test",
      REMOVE_PATH,
      { communitySlug: scopeA1.slug, userId: staff.userId },
      ownerA.bearer,
    );
    await expectRefusal(foreign, 404);
    const unauthenticated = await post(API_HOSTNAME, REMOVE_PATH, {
      communitySlug: scopeA1.slug,
      userId: staff.userId,
    });
    await expectRefusal(unauthenticated, 401);
  });
});
