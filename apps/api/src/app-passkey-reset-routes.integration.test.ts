import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, enrolMember, grantRole } from "@community-hub/access";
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
import {
  claimSupportHandoff,
  createMemberSession,
  findOrCreateUserByEmail,
  MemberAccountMailUnavailable,
  rejectingSecondFactorNotice,
  startSupportSession,
  type MemberAccountMail,
  type OtpMail,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson, openCommunityKeySession } from "@community-hub/people";
import { catalogue } from "@community-hub/policy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createSession as createIdentitySession } from "../../../modules/core/identity/infrastructure/session.js";
import { accessRoutes } from "./access-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";
import { signInWithTotp } from "./test-support/second-factor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const PORT = 18740;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const RESET_PATH = "/v1/access/members/app-passkey/reset";
const STATUS_PATH = "/v1/access/members/app-status";
const DENIED = "access.permission.denied";
const RESET = "access.member.app_passkey_reset";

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

describe("app passkey reset route (POST /v1/access/members/app-passkey/reset)", () => {
  const now = new Date("2026-12-08T00:00:00.000Z");
  let server: Server;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();
  const logs: { message: string; fields: Record<string, unknown> }[] = [];
  let resetMails: string[] = [];
  let mailFails = false;
  const accountMail: MemberAccountMail = {
    sendDeleted: () => Promise.resolve(),
    sendPasskeyAdded: () => Promise.resolve(),
    sendPasskeyReset: ({ to }) => {
      if (mailFails) {
        return Promise.reject(new MemberAccountMailUnavailable());
      }
      resetMails.push(to);
      return Promise.resolve();
    },
  };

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
        log: (message, fields) => logs.push({ message, fields }),
        guardLog: () => undefined,
        memberAccountMail: accountMail,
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
      slug: `apr-a1-${newId().slice(-8)}`,
    };
    const scopeA2: Scope = {
      orgId: orgA,
      communityId: newId(),
      slug: `apr-a2-${newId().slice(-8)}`,
    };
    const scopeB1: Scope = {
      orgId: orgB,
      communityId: newId(),
      slug: `apr-b1-${newId().slice(-8)}`,
    };
    const planKey = `apr_plan_${newId().slice(-8)}`;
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
          (${orgA}, ${`apr-org-a-${orgA}`}, 'au', 'implicit'),
          (${orgB}, ${`apr-org-b-${orgB}`}, 'au', 'implicit')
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
    return rows[0]?.fresh_factor_at ?? null;
  }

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

  type AppUser = SignedInUser & { personId: string };

  // A parishioner who signed in to the app: a `mobile_app` membership, no role, one member session.
  async function appMember(scope: Scope): Promise<AppUser> {
    const email = `app-member-${newId().slice(-10)}@example.test`;
    const user = await createSession(email);
    const personId = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const made = await createPerson(tx, kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Pat",
          familyName: "Parishioner",
          email,
          phone: null,
          actorUserId: null,
          source: "mobile_app",
        });
        const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
        const { emailBidx } = await session.contactIndexes({ email, phone: null });
        await enrolMember(tx, { userId: user.userId, emailBidx: emailBidx as Uint8Array, now });
        return made.personId;
      }),
    );
    await createMemberSession(identity as never, kms, KEY_ARN, {
      userId: user.userId,
      orgId: scope.orgId,
      communityId: scope.communityId,
      now,
    });
    return { ...user, personId };
  }

  async function addPasskey(userId: string, forMember: boolean): Promise<void> {
    await direct`
      insert into identity.passkey_credentials
        (id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at,
         for_member)
      values (
        ${newId()}, ${userId}, ${Buffer.from(newId())}, ${Buffer.from("synthetic")}, 0,
        'example.test', true, ${now.toISOString()}::timestamptz, ${forMember}
      )
    `;
  }

  async function passkeys(userId: string, forMember: boolean): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.passkey_credentials
      where user_id = ${userId} and for_member = ${forMember}
    `;
    return rows[0]?.n ?? 0;
  }

  async function liveMemberSessions(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.sessions
      where user_id = ${userId} and kind = 'member' and revoked_at is null
    `;
    return rows[0]?.n ?? 0;
  }

  async function setup(): Promise<Awaited<ReturnType<typeof setupTwoOrgs>>> {
    const env = await setupTwoOrgs();
    await setFresh(env.ownerA.userId, now);
    await setFresh(env.ownerB.userId, now);
    return env;
  }

  function reset(scope: Scope, actor: SignedInUser, userId: string): Promise<Response> {
    return post(API_HOSTNAME, RESET_PATH, { communitySlug: scope.slug, userId }, actor.bearer);
  }

  async function expectAnswer(response: Response, status: number, body?: unknown): Promise<void> {
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    if (body === undefined) {
      expect(await response.text()).toBe("");
    } else {
      expect(await response.json()).toEqual(body);
    }
  }

  const denial = (actor: string, target: string): AuditRow => ({
    actor_id: actor,
    action: DENIED,
    purpose: RESET,
    target_ids: [target],
  });

  beforeEach(() => {
    logs.length = 0;
    resetMails = [];
    mailFails = false;
  });

  it("app-status says whether an app passkey is set up, never counting a staff one", async () => {
    const { scopeA1, ownerA } = await setup();
    const member = await appMember(scopeA1);
    const status = () =>
      post(
        API_HOSTNAME,
        STATUS_PATH,
        { communitySlug: scopeA1.slug, personId: member.personId },
        ownerA.bearer,
      );
    const line = { userId: member.userId, state: "signed_in" };

    await addPasskey(member.userId, false);
    await expectAnswer(await status(), 200, { app: { ...line, passkey: false } });
    await addPasskey(member.userId, true);
    await expectAnswer(await status(), 200, { app: { ...line, passkey: true } });
  });

  it("an owner and an admin reset: the app passkeys and this organisation's app sessions go, one ids-only audit row, one email", async () => {
    const { scopeA1, ownerA } = await setup();
    const admin = await freshMember(scopeA1, ownerA.userId, "admin", "org_admin");
    for (const actor of [ownerA, admin]) {
      const member = await appMember(scopeA1);
      await addPasskey(member.userId, true);
      await addPasskey(member.userId, false);
      const before = (await readAudits(scopeA1)).length;

      await expectAnswer(await reset(scopeA1, actor, member.userId), 204);

      expect(await passkeys(member.userId, true)).toBe(0);
      expect(await passkeys(member.userId, false)).toBe(1);
      expect(await liveMemberSessions(member.userId)).toBe(0);
      expect(await freshAt(member.userId)).toBeNull();
      expect(await freshAt(actor.userId)).toBeNull();
      expect((await readAudits(scopeA1)).slice(before)).toEqual([
        { actor_id: actor.userId, action: RESET, purpose: RESET, target_ids: [member.userId] },
      ]);
      expect(resetMails.splice(0)).toEqual([member.email]);
    }
  });

  it("refuses everyone but an organisation owner or admin, with a committed denial row and nothing spent", async () => {
    const { scopeA1, ownerA, ownerB } = await setup();
    const member = await appMember(scopeA1);
    await addPasskey(member.userId, true);
    const staff = await freshMember(scopeA1, ownerA.userId, "staff", "staff");
    const communityAdmin = await freshMember(
      scopeA1,
      ownerA.userId,
      "community",
      "community_admin",
    );
    const custom = await freshMember(scopeA1, ownerA.userId, "custom", null);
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
          userId: custom.userId,
          roleKey: null,
          customRoleId: role.customRoleId,
          actorUserId: ownerA.userId,
        });
      }),
    );
    const refused = [staff, communityAdmin, custom, ownerB];
    const before = (await readAudits(scopeA1)).length;

    for (const actor of refused) {
      await expectAnswer(await reset(scopeA1, actor, member.userId), 403);
      expect(await freshAt(actor.userId)).not.toBeNull();
    }

    expect((await readAudits(scopeA1)).slice(before)).toEqual(
      refused.map((actor) => denial(actor.userId, member.userId)),
    );
    expect(await passkeys(member.userId, true)).toBe(1);
    expect(await liveMemberSessions(member.userId)).toBe(1);
  });

  it("answers as app-status does for anyone who is not an app member of this organisation", async () => {
    const { scopeA1, scopeB1, ownerA } = await setup();
    const staff = await freshMember(scopeA1, ownerA.userId, "staffTarget", "staff");
    const elsewhere = await appMember(scopeB1);
    const stranger = await createSession(`stranger-${newId().slice(-8)}@example.test`);
    const targets = [staff, elsewhere, stranger];
    for (const target of targets) {
      await addPasskey(target.userId, true);
    }
    const before = (await readAudits(scopeA1)).length;

    for (const target of targets) {
      await expectAnswer(await reset(scopeA1, ownerA, target.userId), 200, { app: null });
      expect(await passkeys(target.userId, true)).toBe(1);
    }
    await expectAnswer(await reset(scopeA1, ownerA, ownerA.userId), 422, { error: "self_reset" });

    expect(await freshAt(ownerA.userId)).not.toBeNull();
    expect((await readAudits(scopeA1)).slice(before)).toEqual(
      [...targets, ownerA].map((target) => denial(ownerA.userId, target.userId)),
    );
  });

  it("without a fresh second factor answers 403 fresh_required, and a recovery session recovery_session", async () => {
    const { scopeA1, ownerA } = await setup();
    const member = await appMember(scopeA1);
    await addPasskey(member.userId, true);
    const resets = async () => (await readAudits(scopeA1)).filter((row) => row.purpose === RESET);

    for (const at of [null, new Date(now.getTime() - 6 * 60_000)]) {
      await setFresh(ownerA.userId, at);
      await expectAnswer(await reset(scopeA1, ownerA, member.userId), 403, {
        error: "fresh_required",
      });
    }
    const backup = await freshMember(scopeA1, ownerA.userId, "backup", "org_admin");
    await direct`
      update identity.sessions set factor = 'otp_backup_code'
      where user_id = ${backup.userId} and kind = 'tenant' and revoked_at is null
    `;
    await expectAnswer(await reset(scopeA1, backup, member.userId), 403, {
      error: "recovery_session",
    });

    expect(await passkeys(member.userId, true)).toBe(1);
    expect(await resets()).toEqual([]);
  });

  it("a reset spends the check, so the next one is 403 fresh_required", async () => {
    const { scopeA1, ownerA } = await setup();
    const first = await appMember(scopeA1);
    const second = await appMember(scopeA1);
    await addPasskey(second.userId, true);

    await expectAnswer(await reset(scopeA1, ownerA, first.userId), 204);
    await expectAnswer(await reset(scopeA1, ownerA, second.userId), 403, {
      error: "fresh_required",
    });

    expect(await passkeys(second.userId, true)).toBe(1);
  });

  // An operator, its operator session, and an admin session it started for this community.
  async function operatorWithSupport(
    scope: Scope,
  ): Promise<{ userId: string; operator: string; support: string }> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `op-${newId().slice(-8)}@ops.example.test`,
    });
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${hourAgo}::timestamptz, ${hourAgo}::timestamptz, ${hourAgo}::timestamptz, ${null}
      )
    `;
    const operator = await createIdentitySession(identity, kms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * 3_600_000),
    });
    const family = await direct<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId} and kind = 'operator'
    `;
    const started = await startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: family[0]!.refresh_family,
      operatorUserId: userId,
      orgId: scope.orgId,
      communityId: scope.communityId,
      now,
    });
    const claimed = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    return {
      userId,
      operator: `Bearer ${operator.accessToken}`,
      support: `Bearer ${claimed.accessToken}`,
    };
  }

  it("refuses a support session, an operator session and a parishioner's member session", async () => {
    const { scopeA1, ownerA } = await setup();
    const target = await appMember(scopeA1);
    await addPasskey(target.userId, true);
    const parishioner = await appMember(scopeA1);
    const member = await createMemberSession(identity as never, kms, KEY_ARN, {
      userId: parishioner.userId,
      orgId: scopeA1.orgId,
      communityId: scopeA1.communityId,
      now,
    });
    const ops = await operatorWithSupport(scopeA1);
    try {
      // The operator's identity user is also an organisation admin here, so no role check refuses it.
      await addMemberWithRole(scopeA1, ownerA.userId, ops.userId, "org_admin");
      const before = await readAudits(scopeA1);
      const body = { communitySlug: scopeA1.slug, userId: target.userId };

      for (const bearer of [ops.support, ops.operator, `Bearer ${member.accessToken}`]) {
        await expectAnswer(await post(API_HOSTNAME, RESET_PATH, body, bearer), 401);
      }

      expect(await passkeys(target.userId, true)).toBe(1);
      expect(await liveMemberSessions(target.userId)).toBe(1);
      expect(await readAudits(scopeA1)).toEqual(before);
      expect(before.filter((row) => row.action === RESET)).toEqual([]);
      expect(await freshAt(ownerA.userId)).not.toBeNull();
      expect(resetMails).toEqual([]);
    } finally {
      await direct`delete from identity.support_handoffs`;
      await direct`delete from identity.operator_events where user_id = ${ops.userId}`;
      await direct`delete from identity.operator_grants where user_id = ${ops.userId}`;
    }
  });

  it("billing read-only: the state shows and the reset is refused", async () => {
    const { scopeA1, ownerA } = await setup();
    const member = await appMember(scopeA1);
    await addPasskey(member.userId, true);
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${scopeA1.orgId}::uuid, 'self_serve', ${`cus_${newId().slice(-8)}`}, ${`sub_${newId().slice(-8)}`}, 'canceled')
    `;

    const status = await post(
      API_HOSTNAME,
      STATUS_PATH,
      { communitySlug: scopeA1.slug, personId: member.personId },
      ownerA.bearer,
    );
    await expectAnswer(status, 200, {
      app: { userId: member.userId, state: "signed_in", passkey: true },
    });
    const refused = await reset(scopeA1, ownerA, member.userId);
    expect(refused.status).toBe(402);
    expect(refused.headers.get("cache-control")).toBe("no-store");

    expect(await passkeys(member.userId, true)).toBe(1);
    expect(await freshAt(ownerA.userId)).not.toBeNull();
  });

  it("checks the host, the body and the session", async () => {
    const { scopeA1, ownerA } = await setup();
    const member = await appMember(scopeA1);
    const body = { communitySlug: scopeA1.slug, userId: member.userId };
    await expectAnswer(
      await post(API_HOSTNAME, RESET_PATH, { ...body, extra: true }, ownerA.bearer),
      400,
    );
    await expectAnswer(await post("wrong.example.test", RESET_PATH, body, ownerA.bearer), 404);
    await expectAnswer(await post(API_HOSTNAME, RESET_PATH, body), 401);
    await expectAnswer(await post(API_HOSTNAME, RESET_PATH, body, member.bearer), 403);
  });

  it("keeps the reset when the email cannot be sent, and logs the kind only", async () => {
    const { scopeA1, ownerA } = await setup();
    const member = await appMember(scopeA1);
    await addPasskey(member.userId, true);
    mailFails = true;

    await expectAnswer(await reset(scopeA1, ownerA, member.userId), 204);

    expect(await passkeys(member.userId, true)).toBe(0);
    expect(logs).toEqual([
      { message: "member_passkey_notice_failed", fields: { kind: "member_passkey_reset" } },
    ]);
  });

  it("an identity write that fails after the audit row leaves no audit row, no reset and no email", async () => {
    const { scopeA1, ownerA } = await setup();
    const member = await appMember(scopeA1);
    await addPasskey(member.userId, true);
    const before = (await readAudits(scopeA1)).length;
    await direct.unsafe(`
      create or replace function public.apr_fail()
      returns trigger language plpgsql as $$
      begin
        raise exception 'forced failure';
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger zz_apr_fail before delete on identity.passkey_credentials
      for each statement execute function public.apr_fail()
    `);
    try {
      await expectAnswer(await reset(scopeA1, ownerA, member.userId), 500);
    } finally {
      await direct.unsafe(`drop trigger if exists zz_apr_fail on identity.passkey_credentials`);
      await direct.unsafe(`drop function if exists public.apr_fail()`);
    }

    expect((await readAudits(scopeA1)).slice(before)).toEqual([]);
    expect(await passkeys(member.userId, true)).toBe(1);
    expect(await liveMemberSessions(member.userId)).toBe(1);
    expect(await freshAt(ownerA.userId)).toBeNull();
    expect(resetMails).toEqual([]);
  });

  it("authorises again after the check is spent: a role lost in between resets nothing", async () => {
    const { scopeA1, ownerA } = await setup();
    const admin = await freshMember(scopeA1, ownerA.userId, "losing", "org_admin");
    const member = await appMember(scopeA1);
    await addPasskey(member.userId, true);
    await direct.unsafe(`
      create or replace function public.apr_demote()
      returns trigger language plpgsql security definer set search_path = pg_catalog, public
      as $$
      begin
        delete from app.organisation_role_grants where user_id = old.user_id;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger zz_apr_demote before update on identity.sessions
      for each row
      when (old.user_id = '${admin.userId}' and new.fresh_factor_at is null)
      execute function public.apr_demote()
    `);
    try {
      await expectAnswer(await reset(scopeA1, admin, member.userId), 403);
    } finally {
      await direct.unsafe(`drop trigger if exists zz_apr_demote on identity.sessions`);
      await direct.unsafe(`drop function if exists public.apr_demote()`);
    }
    expect(await passkeys(member.userId, true)).toBe(1);
  });
});
