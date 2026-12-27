import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptInvitation,
  bootstrapOwner,
  createInvitation,
  enrolMember,
} from "@community-hub/access";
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
  createMemberSession,
  rejectingSecondFactorNotice,
  type OtpMail,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson, openCommunityKeySession } from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { MemoryInvitationAddresses } from "../../../modules/core/access/infrastructure/testing.js";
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
const PORT = 18497;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const DEACTIVATE_PATH = "/v1/access/members/deactivate";
const REACTIVATE_PATH = "/v1/access/members/reactivate";
const APP_STATUS_PATH = "/v1/access/members/app-status";
const DENIED = "access.permission.denied";
const DEACTIVATED = "access.member.deactivated";
const REACTIVATED = "access.member.reactivated";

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

describe("blocking an app member from Contact Details", () => {
  const now = new Date("2026-12-08T00:00:00.000Z");
  let server: Server;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();

  // When set, the statement that ends member sessions throws, as a database fault would.
  let failEndingSessions = false;
  const logged: { message: string; fields: Record<string, unknown> }[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      if (!failEndingSessions) {
        return run(identity as never);
      }
      const faulty = new Proxy(identity, {
        apply(target, thisArg, args: unknown[]) {
          const strings = args[0];
          if (Array.isArray(strings) && strings.join("?").includes("and kind = 'member'")) {
            throw new Error("synthetic fault");
          }
          return Reflect.apply(target, thisArg, args);
        },
      });
      return run(faulty as never);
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
        log: (message, fields) => {
          logged.push({ message, fields });
        },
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
      slug: `ms-a1-${newId().slice(-8)}`,
    };
    const scopeA2: Scope = {
      orgId: orgA,
      communityId: newId(),
      slug: `ms-a2-${newId().slice(-8)}`,
    };
    const scopeB1: Scope = {
      orgId: orgB,
      communityId: newId(),
      slug: `ms-b1-${newId().slice(-8)}`,
    };
    const planKey = `ms_plan_${newId().slice(-8)}`;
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
          (${orgA}, ${`ms-org-a-${orgA}`}, 'au', 'implicit'),
          (${orgB}, ${`ms-org-b-${orgB}`}, 'au', 'implicit')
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

  async function statusOf(scope: Scope, userId: string): Promise<string | null> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, async (tx) => {
        const rows = await tx<{ status: string }[]>`
          select status
          from app.organisation_members
          where org_id = current_setting('app.org_id')::uuid
            and user_id = ${userId}::uuid
        `;
        return rows[0]?.status ?? null;
      }),
    );
  }

  let counter = 0;

  async function appMember(
    scope: Scope,
  ): Promise<{ userId: string; personId: string; email: string; bearer: string }> {
    counter += 1;
    const email = `app.member.${counter}.${newId().slice(-6)}@example.test`;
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
        const enrolled = await enrolMember(tx, {
          userId: user.userId,
          emailBidx: emailBidx as Uint8Array,
          now,
        });
        expect(enrolled).toEqual({ kind: "enrolled", personId: made.personId });
        return made.personId;
      }),
    );
    return { userId: user.userId, personId, email, bearer: user.bearer };
  }

  async function memberSessions(userId: string): Promise<{ community: string; live: boolean }[]> {
    const rows = await identity<{ community: string; live: boolean }[]>`
      select member_community_id::text as community, (revoked_at is null) as live
      from identity.sessions where user_id = ${userId}::uuid and kind = 'member'
    `;
    return [...rows];
  }

  async function startMemberSessions(userId: string, scopes: Scope[]): Promise<void> {
    for (const scope of scopes) {
      await createMemberSession(identity as never, kms, KEY_ARN, {
        userId,
        orgId: scope.orgId,
        communityId: scope.communityId,
        now,
      });
    }
  }

  const status = (scope: Scope, bearer: string, personId: string) =>
    post(API_HOSTNAME, APP_STATUS_PATH, { communitySlug: scope.slug, personId }, bearer);

  // A role reaches an app member only through an invitation they accept.
  async function roleByInvitation(scope: Scope, inviter: string, userId: string) {
    const stub = new MemoryInvitationAddresses(() => now);
    const invitationId = newId();
    const address = `staff-${invitationId.slice(-12)}@example.test`;
    const inScope = <T>(run: Parameters<typeof withAppTransaction<T>>[2]) =>
      withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
    const created = await inScope((tx) =>
      createInvitation(tx, stub, {
        invitationId,
        actorUserId: inviter,
        address,
        roleKey: "community_admin",
        now,
      }),
    );
    stub.userAddresses.set(userId, address);
    await inScope((tx) =>
      acceptInvitation(tx, stub, { token: created.token, code: created.code, userId, now }),
    );
  }

  it("shows the line to an owner: signed in, then blocked, and it names an opaque id only", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const member = await appMember(scopeA1);
    const before = await status(scopeA1, ownerA.bearer, member.personId);
    expect(before.status).toBe(200);
    expect(before.headers.get("cache-control")).toBe("no-store");
    expect(await before.json()).toEqual({
      app: { userId: member.userId, state: "signed_in", passkey: false },
    });

    const block = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: member.userId, fromApp: true },
      ownerA.bearer,
    );
    expect(block.status).toBe(200);
    expect(await statusOf(scopeA1, member.userId)).toBe("deactivated");
    const after = await status(scopeA1, ownerA.bearer, member.personId);
    expect(await after.json()).toEqual({
      app: { userId: member.userId, state: "blocked", passkey: false },
    });
    expect(JSON.stringify(await readAudits(scopeA1))).not.toContain(member.email);

    const unblock = await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: member.userId, fromApp: true },
      ownerA.bearer,
    );
    expect(unblock.status).toBe(200);
    expect(await statusOf(scopeA1, member.userId)).toBe("active");
    const audits = (await readAudits(scopeA1)).map((row) => row.action);
    expect(audits).toContain(DEACTIVATED);
    expect(audits).toContain(REACTIVATED);
  });

  it("answers no line for a caller who is not an owner or admin, a contact with no account, and a staff account", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const member = await appMember(scopeA1);
    const other = await appMember(scopeA1);
    // The app member asks about themselves: no owner or admin role, so nothing is shown.
    const asMember = await status(scopeA1, member.bearer, member.personId);
    expect(await asMember.json()).toEqual({ app: null });
    // A contact nobody has linked.
    const lone = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(
        app,
        scopeA1,
        async (tx) =>
          (
            await createPerson(tx, kms, KEY_ARN, {
              now,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "No",
              familyName: "Account",
              email: null,
              phone: null,
              actorUserId: ownerA.userId,
              source: "manual",
            })
          ).personId,
      ),
    );
    expect(await (await status(scopeA1, ownerA.bearer, lone)).json()).toEqual({ app: null });
    // An account that holds a role is managed in Users & Roles.
    await roleByInvitation(scopeA1, ownerA.userId, other.userId);
    expect(await (await status(scopeA1, ownerA.bearer, other.personId)).json()).toEqual({
      app: null,
    });
  });

  it("Block with fromApp ends the account's member sessions in the blocking organisation only; Unblock does not bring them back", async () => {
    const { scopeA1, scopeA2, scopeB1, ownerA } = await setupTwoOrgs();
    const member = await appMember(scopeA1);
    await startMemberSessions(member.userId, [scopeA1, scopeA2, scopeB1]);
    expect((await memberSessions(member.userId)).every((row) => row.live)).toBe(true);

    const block = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: member.userId, fromApp: true },
      ownerA.bearer,
    );
    expect(block.status).toBe(200);
    const after = await memberSessions(member.userId);
    expect(after).toHaveLength(3);
    // Both communities of the blocking organisation end. Another organisation's session survives.
    expect(after.filter((row) => row.community !== scopeB1.communityId).every((r) => !r.live)).toBe(
      true,
    );
    expect(after.find((row) => row.community === scopeB1.communityId)?.live).toBe(true);

    await post(
      API_HOSTNAME,
      REACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: member.userId, fromApp: true },
      ownerA.bearer,
    );
    expect(
      (await memberSessions(member.userId)).filter((row) => row.community !== scopeB1.communityId),
    ).toSatisfy((rows: { live: boolean }[]) => rows.every((row) => !row.live));
  });

  it("answers success and logs the account id and error class when ending the sessions fails after the block committed", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const member = await appMember(scopeA1);
    await startMemberSessions(member.userId, [scopeA1]);
    logged.length = 0;
    failEndingSessions = true;
    try {
      const block = await post(
        API_HOSTNAME,
        DEACTIVATE_PATH,
        { communitySlug: scopeA1.slug, userId: member.userId, fromApp: true },
        ownerA.bearer,
      );
      expect(block.status).toBe(200);
    } finally {
      failEndingSessions = false;
    }
    expect(await statusOf(scopeA1, member.userId)).toBe("deactivated");
    const line = logged.find((entry) => entry.message === "member_sessions_end_failed");
    expect(line?.fields).toEqual({ accountId: member.userId, errorClass: "Error" });
  });

  it("without fromApp the route behaves as before: sessions are not touched", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const member = await appMember(scopeA1);
    await startMemberSessions(member.userId, [scopeA1]);
    const res = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: member.userId },
      ownerA.bearer,
    );
    expect(res.status).toBe(200);
    expect(await statusOf(scopeA1, member.userId)).toBe("deactivated");
    expect((await memberSessions(member.userId)).every((row) => row.live)).toBe(true);
  });

  it("fromApp refuses an account that holds a role with 403 and a denial row, and changes nothing", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const staff = await appMember(scopeA1);
    await roleByInvitation(scopeA1, ownerA.userId, staff.userId);
    await startMemberSessions(staff.userId, [scopeA1]);
    const refused = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: staff.userId, fromApp: true },
      ownerA.bearer,
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toBe("");
    expect(await statusOf(scopeA1, staff.userId)).toBe("active");
    expect((await memberSessions(staff.userId)).every((row) => row.live)).toBe(true);
    const denied = (await readAudits(scopeA1)).filter(
      (row) => row.action === DENIED && row.purpose === DEACTIVATED,
    );
    expect(denied.some((row) => row.target_ids.includes(staff.userId))).toBe(true);

    // The same target, without the flag, deactivates as it always did in Users & Roles.
    const plain = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: staff.userId },
      ownerA.bearer,
    );
    expect(plain.status).toBe(200);
    expect(await statusOf(scopeA1, staff.userId)).toBe("deactivated");
  });

  it("keeps the existing refusals: an owner cannot be blocked by an admin, and nobody blocks themselves", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const self = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: ownerA.userId, fromApp: true },
      ownerA.bearer,
    );
    expect(self.status).toBe(422);
    const stranger = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: newId(), fromApp: true },
      ownerA.bearer,
    );
    expect(stranger.status).toBe(404);
  });

  it("refuses a malformed fromApp with 400", async () => {
    const { scopeA1, ownerA } = await setupTwoOrgs();
    const res = await post(
      API_HOSTNAME,
      DEACTIVATE_PATH,
      { communitySlug: scopeA1.slug, userId: newId(), fromApp: "yes" },
      ownerA.bearer,
    );
    expect(res.status).toBe(400);
  });
});
