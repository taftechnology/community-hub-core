import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, grantRole } from "@community-hub/access";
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
import { beforeAll, describe, expect, it } from "vitest";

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
const PORT = 18471;
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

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

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("access flow", () => {
  it("grants and revokes through the server and answers unknown and no-role communities the same way", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const runtime = loadRuntime();
    const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const mail = new MemoryMail();
    const organisationId = newId();
    const communityId = newId();
    const secondCommunityId = newId();
    const otherOrganisationId = newId();
    const otherCommunityId = newId();
    const slug = `flow${organisationId.slice(-8)}`;
    const secondSlug = `sec${secondCommunityId.slice(-8)}`;
    const otherSlug = `other${otherOrganisationId.slice(-8)}`;
    const email = `flow-${organisationId.slice(-8)}@example.com`;
    const subject = newId();
    const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
      if (role === "identity") {
        return run(identity as never);
      }
      if (role === "platform") {
        return run(platform as never);
      }
      return run(app as never);
    };
    const server = startServer({
      env: envFor(PORT),
      routes: [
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
      ],
    });
    let userId = "";
    let memberUserId = "";
    let sharedUserId = "";
    try {
      await new Promise<void>((resolve, reject) => {
        if (server.listening) {
          resolve();
          return;
        }
        server.once("listening", () => resolve());
        server.once("error", reject);
      });
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${organisationId}, ${slug}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${communityId}, ${organisationId}, ${slug}, 'au'),
            (${secondCommunityId}, ${organisationId}, ${secondSlug}, 'au')
        `;
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${otherOrganisationId}, ${otherSlug}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${otherCommunityId}, ${otherOrganisationId}, ${otherSlug}, 'au')
        `;
      });
      const planKey = `plan_${organisationId.slice(-8)}`;
      await upsertPlan(platform, {
        key: planKey,
        entitlements: [
          { key: "people.directory", limit: null },
          { key: "people.households", limit: null },
        ],
      });
      await assignPlan(platform, { organisationId, planKey, now });
      await platform`
        insert into platform.community_toggles (community_id, entitlement_key, enabled)
        values (${secondCommunityId}::uuid, 'people.households', false)
      `;
      await identity`delete from identity.identity_keys`;
      const session = await signInWithTotp(fetch, email, {
        origin: `http://127.0.0.1:${PORT}`,
        hostname: AUTH_HOSTNAME,
        readEmailCode: () => mail.last?.code ?? "",
        now: () => now,
      });
      userId = session.userId;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, (tx) =>
          bootstrapOwner(tx, { now, userId, actorUserId: userId }),
        ),
      );
      const bearer = `Bearer ${session.accessToken}`;

      const memberEmail = `member-${organisationId.slice(-8)}@example.com`;
      const memberSession = await signInWithTotp(fetch, memberEmail, {
        origin: `http://127.0.0.1:${PORT}`,
        hostname: AUTH_HOSTNAME,
        readEmailCode: () => mail.last?.code ?? "",
        now: () => now,
      });
      memberUserId = memberSession.userId;
      const memberBearer = `Bearer ${memberSession.accessToken}`;
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, (tx) =>
          addMember(tx, memberUserId),
        ),
      );
      const memberGranted = await post(
        API_HOSTNAME,
        "/v1/access/grants",
        { communitySlug: slug, userId: memberUserId, roleKey: "member" },
        bearer,
      );
      expect(memberGranted.status).toBe(200);
      const listed = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: slug },
        bearer,
      );
      expect(listed.status).toBe(200);
      const directory = (await listed.json()) as { permissions: string[] };
      expect(directory.permissions).toContain("access.roles.manage");
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: organisationId, communityId }, (tx) =>
          addMember(tx, subject),
        ),
      );
      const granted = await post(
        API_HOSTNAME,
        "/v1/access/grants",
        { communitySlug: slug, userId: subject, roleKey: "member" },
        bearer,
      );
      expect(granted.status).toBe(200);
      const grant = (await granted.json()) as { grantId: string };
      const revoked = await post(
        API_HOSTNAME,
        "/v1/access/grants/revoke",
        { communitySlug: slug, grantId: grant.grantId, scope: "community" },
        bearer,
      );
      expect(revoked.status).toBe(200);
      const missing = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: "no-such-parish" },
        bearer,
      );
      const absent = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: otherSlug },
        bearer,
      );
      expect(missing.status).toBe(absent.status);
      expect(missing.status).toBe(403);
      expect(await missing.text()).toBe("");
      expect(await absent.text()).toBe("");

      // POST /v1/access/capabilities (finding 1: real DB entitlement check with enabled entitlements)
      const auditCount = (): Promise<number> =>
        withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          const rows = await tx<{ count: number }[]>`
            select count(*)::int as count from app.audit_events
          `;
          return rows[0]?.count ?? 0;
        });
      const auditBefore = await auditCount();
      const capRes = await post(
        API_HOSTNAME,
        "/v1/access/capabilities",
        { communitySlug: slug },
        bearer,
      );
      expect(capRes.status).toBe(200);
      const capData = (await capRes.json()) as {
        userId: string;
        permissions: Record<string, boolean>;
        entitlements: Record<string, boolean>;
        roles: Record<string, boolean>;
      };
      expect(capData).toEqual({
        userId,
        permissions: {
          "people.view": true,
          "people.manage": true,
          "people.restricted.read": true,
          "service_times.manage": true,
          "people.delete": true,
          "bulletins.manage": true,
          "groups.manage": true,
          "groups.export": true,
          "notices.manage": true,
          "notices.approve": true,
          "events.manage": true,
          "giving.view": true,
          "giving.manage": true,
          "giving.refund": true,
          "giving.export": true,
          "giving.settings": true,
          "forms.manage": true,
          "enquiries.view": true,
          "enquiries.export": true,
          "settings.manage": true,
          "certifications.manage": true,
          "broadcasts.send": true,
          "records.manage": true,
          "volunteers.manage": true,
          "membership.manage": true,
          "commerce.manage": true,
          "people.pastoral_notes": true,
          "website.manage": true,
          "website.edit": true,
        },
        entitlements: {
          "people.directory": true,
          "people.households": true,
          "module.engagement": false,
          "groups.basic": false,
          "module.giving": false,
          "module.forms": false,
          "module.records": false,
          "module.volunteers": false,
          "module.membership": false,
          "module.commerce": false,
          "website.jellycube": false,
          "communications.email": false,
          "communications.push": false,
        },
        roles: { communityAdmin: true, orgOwner: true, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      });

      // Second community in the same organisation has households toggled off
      const capRes2 = await post(
        API_HOSTNAME,
        "/v1/access/capabilities",
        { communitySlug: secondSlug },
        bearer,
      );
      expect(capRes2.status).toBe(200);
      const capData2 = (await capRes2.json()) as {
        userId: string;
        permissions: Record<string, boolean>;
        entitlements: Record<string, boolean>;
        roles: Record<string, boolean>;
      };
      expect(capData2).toEqual({
        userId,
        permissions: {
          "people.view": true,
          "people.manage": true,
          "people.restricted.read": true,
          "service_times.manage": true,
          "people.delete": true,
          "bulletins.manage": true,
          "groups.manage": true,
          "groups.export": true,
          "notices.manage": true,
          "notices.approve": true,
          "events.manage": true,
          "giving.view": true,
          "giving.manage": true,
          "giving.refund": true,
          "giving.export": true,
          "giving.settings": true,
          "forms.manage": true,
          "enquiries.view": true,
          "enquiries.export": true,
          "settings.manage": true,
          "certifications.manage": true,
          "broadcasts.send": true,
          "records.manage": true,
          "volunteers.manage": true,
          "membership.manage": true,
          "commerce.manage": true,
          "people.pastoral_notes": true,
          "website.manage": true,
          "website.edit": true,
        },
        entitlements: {
          "people.directory": true,
          "people.households": false,
          "module.engagement": false,
          "groups.basic": false,
          "module.giving": false,
          "module.forms": false,
          "module.records": false,
          "module.volunteers": false,
          "module.membership": false,
          "module.commerce": false,
          "website.jellycube": false,
          "communications.email": false,
          "communications.push": false,
        },
        // The same caller is the Community Admin of the first community, so this is the case of
        // a Community Admin elsewhere in the organisation, who reaches this one by an
        // organisation role and has the permissions without the role (pin 136)
        roles: { communityAdmin: false, orgOwner: true, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      });

      // Finding 2: caller with member role grant (no people permissions) gets 200 with all permissions false
      const memberCapRes = await post(
        API_HOSTNAME,
        "/v1/access/capabilities",
        { communitySlug: slug },
        memberBearer,
      );
      expect(memberCapRes.status).toBe(200);
      const memberCapData = (await memberCapRes.json()) as {
        userId: string;
        permissions: Record<string, boolean>;
        entitlements: Record<string, boolean>;
        roles: Record<string, boolean>;
      };
      expect(memberCapData).toEqual({
        userId: memberUserId,
        permissions: {
          "people.view": false,
          "people.manage": false,
          "people.restricted.read": false,
          "service_times.manage": false,
          "people.delete": false,
          "bulletins.manage": false,
          "groups.manage": false,
          "groups.export": false,
          "notices.manage": false,
          "notices.approve": false,
          "events.manage": false,
          "giving.view": false,
          "giving.manage": false,
          "giving.refund": false,
          "giving.export": false,
          "giving.settings": false,
          "forms.manage": false,
          "enquiries.view": false,
          "enquiries.export": false,
          "settings.manage": false,
          "certifications.manage": false,
          "broadcasts.send": false,
          "records.manage": false,
          "volunteers.manage": false,
          "membership.manage": false,
          "commerce.manage": false,
          "people.pastoral_notes": false,
          "website.manage": false,
          "website.edit": false,
        },
        entitlements: {
          "people.directory": true,
          "people.households": true,
          "module.engagement": false,
          "groups.basic": false,
          "module.giving": false,
          "module.forms": false,
          "module.records": false,
          "module.volunteers": false,
          "module.membership": false,
          "module.commerce": false,
          "website.jellycube": false,
          "communications.email": false,
          "communications.push": false,
        },
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        suspended: false,
        supportRequests: false,
        hasPlan: true,
      });

      // Asking for the role writes no audit row, as the admin screens do on every load
      expect(await auditCount()).toBe(auditBefore);

      // Pin 19: stranger and unknown slug return identical empty 403 on capabilities
      const missingCap = await post(
        API_HOSTNAME,
        "/v1/access/capabilities",
        { communitySlug: "no-such-parish" },
        bearer,
      );
      const absentCap = await post(
        API_HOSTNAME,
        "/v1/access/capabilities",
        { communitySlug: otherSlug },
        bearer,
      );
      expect(missingCap.status).toBe(absentCap.status);
      expect(missingCap.status).toBe(403);
      expect(await missingCap.text()).toBe("");
      expect(await absentCap.text()).toBe("");

      // Deactivated member in A gets 403 on capabilities and custom-roles create in A1 and A2,
      // while keeping access in B.
      const sharedEmail = `shared-${organisationId.slice(-8)}@example.com`;
      const sharedSession = await signInWithTotp(fetch, sharedEmail, {
        origin: `http://127.0.0.1:${PORT}`,
        hostname: AUTH_HOSTNAME,
        readEmailCode: () => mail.last?.code ?? "",
        now: () => now,
      });
      sharedUserId = sharedSession.userId;
      const sharedBearer = `Bearer ${sharedSession.accessToken}`;
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          await addMember(tx, sharedSession.userId);
          await grantRole(tx, {
            now,
            userId: sharedSession.userId,
            roleKey: "org_admin",
            customRoleId: null,
            actorUserId: userId,
          });
        });
        await withAppTransaction(
          app,
          { orgId: otherOrganisationId, communityId: otherCommunityId },
          (tx) =>
            bootstrapOwner(tx, {
              now,
              userId: sharedSession.userId,
              actorUserId: sharedSession.userId,
            }),
        );
        await withAppTransaction(app, { orgId: organisationId, communityId }, async (tx) => {
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${sharedSession.userId}::uuid
          `;
        });
      });

      for (const s of [slug, secondSlug]) {
        const capDeact = await post(
          API_HOSTNAME,
          "/v1/access/capabilities",
          { communitySlug: s },
          sharedBearer,
        );
        expect(capDeact.status).toBe(403);
        expect(await capDeact.text()).toBe("");

        const roleCreateDeact = await post(
          API_HOSTNAME,
          "/v1/access/custom-roles",
          {
            communitySlug: s,
            key: "deact_role",
            name: "Deact Role",
            description: "Deactivated test role",
            permissions: ["people.view"],
          },
          sharedBearer,
        );
        expect(roleCreateDeact.status).toBe(403);
      }

      const capB = await post(
        API_HOSTNAME,
        "/v1/access/capabilities",
        { communitySlug: otherSlug },
        sharedBearer,
      );
      expect(capB.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      if (userId !== "") {
        await identity`delete from identity.backup_codes where user_id = ${userId}::uuid`;
        await identity`delete from identity.totp_credentials where user_id = ${userId}::uuid`;
        await identity`delete from identity.sessions where user_id = ${userId}::uuid`;
        await identity`delete from identity.users where id = ${userId}::uuid`;
      }
      if (memberUserId !== "") {
        await identity`delete from identity.backup_codes where user_id = ${memberUserId}::uuid`;
        await identity`delete from identity.totp_credentials where user_id = ${memberUserId}::uuid`;
        await identity`delete from identity.sessions where user_id = ${memberUserId}::uuid`;
        await identity`delete from identity.users where id = ${memberUserId}::uuid`;
      }
      if (sharedUserId !== "") {
        await identity`delete from identity.backup_codes where user_id = ${sharedUserId}::uuid`;
        await identity`delete from identity.totp_credentials where user_id = ${sharedUserId}::uuid`;
        await identity`delete from identity.sessions where user_id = ${sharedUserId}::uuid`;
        await identity`delete from identity.users where id = ${sharedUserId}::uuid`;
      }
      await identity`delete from identity.identity_keys`;
      await identity.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("b2b pin 16: POST /v1/access/custom-roles/update refuses a caller without access.roles.manage with 403 and a denial row", async () => {
    const now = new Date("2026-10-11T00:00:00.000Z");
    const runtime = loadRuntime();
    const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();
    const mail = new MemoryMail();
    const orgA = newId();
    const commA1 = newId();
    const commA2 = newId();
    const orgB = newId();
    const commB1 = newId();
    const slugA1 = `upd-a1-${orgA.slice(-8)}`;
    const slugA2 = `upd-a2-${commA2.slice(-8)}`;
    const slugB1 = `upd-b1-${orgB.slice(-8)}`;
    const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
      if (role === "identity") return run(identity as never);
      if (role === "platform") return run(platform as never);
      return run(app as never);
    };
    const server = startServer({
      env: envFor(PORT),
      routes: [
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
      ],
    });
    const createdUserIds: string[] = [];
    try {
      await new Promise<void>((resolve, reject) => {
        if (server.listening) {
          resolve();
          return;
        }
        server.once("listening", () => resolve());
        server.once("error", reject);
      });
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgA}, ${slugA1}, 'au', 'implicit'), (${orgB}, ${slugB1}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values
            (${commA1}, ${orgA}, ${slugA1}, 'au'),
            (${commA2}, ${orgA}, ${slugA2}, 'au'),
            (${commB1}, ${orgB}, ${slugB1}, 'au')
        `;
      });
      const planKey = `plan_upd_${orgA.slice(-8)}`;
      await upsertPlan(platform, { key: planKey, entitlements: [] });
      await assignPlan(platform, { organisationId: orgA, planKey, now });
      await assignPlan(platform, { organisationId: orgB, planKey, now });
      await identity`delete from identity.identity_keys`;

      const ownerSession = await signInWithTotp(fetch, `upd-owner-${orgA.slice(-8)}@example.test`, {
        origin: `http://127.0.0.1:${PORT}`,
        hostname: AUTH_HOSTNAME,
        readEmailCode: () => mail.last?.code ?? "",
        now: () => now,
      });
      createdUserIds.push(ownerSession.userId);
      const staffSession = await signInWithTotp(fetch, `upd-staff-${orgA.slice(-8)}@example.test`, {
        origin: `http://127.0.0.1:${PORT}`,
        hostname: AUTH_HOSTNAME,
        readEmailCode: () => mail.last?.code ?? "",
        now: () => now,
      });
      createdUserIds.push(staffSession.userId);
      const mgrSession = await signInWithTotp(fetch, `upd-mgr-${orgA.slice(-8)}@example.test`, {
        origin: `http://127.0.0.1:${PORT}`,
        hostname: AUTH_HOSTNAME,
        readEmailCode: () => mail.last?.code ?? "",
        now: () => now,
      });
      createdUserIds.push(mgrSession.userId);

      const legacyId = newId();
      let roleA2Id = "";
      let roleB1Id = "";
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await bootstrapOwner(tx, {
            now,
            userId: ownerSession.userId,
            actorUserId: ownerSession.userId,
          });
          await addMember(tx, staffSession.userId);
          await grantRole(tx, {
            now,
            userId: staffSession.userId,
            roleKey: "staff",
            customRoleId: null,
            actorUserId: ownerSession.userId,
          });
          await addMember(tx, mgrSession.userId);
          // Insert a legacy row with null name & description
          await tx`
            insert into app.custom_roles (id, org_id, community_id, key)
            values (
              ${legacyId}::uuid,
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              'legacy_role'
            )
          `;
          await tx`
            insert into app.custom_role_permissions (org_id, community_id, custom_role_id, permission)
            values (
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              ${legacyId}::uuid,
              'people.view'
            )
          `;
        });
        await withAppTransaction(app, { orgId: orgA, communityId: commA2 }, async (tx) => {
          const r = await post(
            API_HOSTNAME,
            "/v1/access/custom-roles",
            {
              communitySlug: slugA2,
              key: "a2_role",
              name: "A2 Role",
              description: "Role in A2",
              permissions: ["people.view"],
            },
            `Bearer ${ownerSession.accessToken}`,
          );
          expect(r.status).toBe(200);
          roleA2Id = ((await r.json()) as { customRoleId: string }).customRoleId;
          void tx;
        });
        await withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
          const ownerB = newId();
          await bootstrapOwner(tx, { now, userId: ownerB, actorUserId: ownerB });
          const r = await tx<{ id: string }[]>`
            insert into app.custom_roles (id, org_id, community_id, key, name, description)
            values (
              ${newId()}::uuid,
              current_setting('app.org_id')::uuid,
              current_setting('app.community_id')::uuid,
              'b1_role',
              'B1 Role',
              'Role in B1'
            )
            returning id::text as id
          `;
          roleB1Id = r[0]!.id;
        });
      });

      const ownerBearer = `Bearer ${ownerSession.accessToken}`;
      const staffBearer = `Bearer ${staffSession.accessToken}`;
      const mgrBearer = `Bearer ${mgrSession.accessToken}`;

      // Create without name/description -> 400
      const badCreate = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles",
        { communitySlug: slugA1, key: "missing_meta", permissions: ["people.view"] },
        ownerBearer,
      );
      expect(badCreate.status).toBe(400);

      // Create two named roles in A1
      const c1 = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles",
        {
          communitySlug: slugA1,
          key: "choir_lead",
          name: "  Choir Lead  ",
          description: "  Leads the choir  ",
          permissions: ["people.view"],
        },
        ownerBearer,
      );
      expect(c1.status).toBe(200);
      const role1Id = ((await c1.json()) as { customRoleId: string }).customRoleId;

      const c2 = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles",
        {
          communitySlug: slugA1,
          key: "other_lead",
          name: "Other Lead",
          description: "Another role",
          permissions: ["people.view"],
        },
        ownerBearer,
      );
      expect(c2.status).toBe(200);

      // Role view carries name & description (null for legacy row)
      const list1 = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: slugA1 },
        ownerBearer,
      );
      expect(list1.status).toBe(200);
      const dir1 = (await list1.json()) as {
        customRoles: Array<{
          customRoleId: string;
          key: string;
          name: string | null;
          description: string | null;
          permissions: string[];
        }>;
      };
      expect(dir1.customRoles).toEqual(
        expect.arrayContaining([
          {
            customRoleId: legacyId,
            key: "legacy_role",
            name: null,
            description: null,
            permissions: ["people.view"],
          },
          {
            customRoleId: role1Id,
            key: "choir_lead",
            name: "Choir Lead",
            description: "Leads the choir",
            permissions: ["people.view"],
          },
        ]),
      );

      // Strict body (extra field) -> 400
      const extraField = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles/update",
        {
          communitySlug: slugA1,
          customRoleId: role1Id,
          name: "Choir Lead",
          description: "Updated",
          permissions: ["people.view"],
          extra: "forbidden",
        },
        ownerBearer,
      );
      expect(extraField.status).toBe(400);

      // Duplicate name (case-insensitive) -> 409 {"error":"duplicate_name"}
      const dupName = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles/update",
        {
          communitySlug: slugA1,
          customRoleId: role1Id,
          name: "other lead",
          description: "Duplicate name check",
          permissions: ["people.view"],
        },
        ownerBearer,
      );
      expect(dupName.status).toBe(409);
      expect(await dupName.json()).toEqual({ error: "duplicate_name" });

      // Cross-community & cross-org -> 404
      for (const foreignId of [roleA2Id, roleB1Id]) {
        const res = await post(
          API_HOSTNAME,
          "/v1/access/custom-roles/update",
          {
            communitySlug: slugA1,
            customRoleId: foreignId,
            name: "Foreign",
            description: "Should be 404",
            permissions: ["people.view"],
          },
          ownerBearer,
        );
        expect(res.status, foreignId).toBe(404);
      }

      // Pin 16: caller holding every permission of the edited role's current and new sets
      // (people.view, groups.manage) but not access.roles.manage -> 403 and denial row
      const viewerRoleRes = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles",
        {
          communitySlug: slugA1,
          key: "viewer_role",
          name: "Viewer Role",
          description: "Holds people.view and groups.manage without access.roles.manage",
          permissions: ["people.view", "groups.manage"],
        },
        ownerBearer,
      );
      expect(viewerRoleRes.status).toBe(200);
      const viewerRoleId = ((await viewerRoleRes.json()) as { customRoleId: string }).customRoleId;
      const grantViewerRes = await post(
        API_HOSTNAME,
        "/v1/access/grants",
        { communitySlug: slugA1, userId: staffSession.userId, customRoleId: viewerRoleId },
        ownerBearer,
      );
      expect(grantViewerRes.status).toBe(200);

      const denied = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles/update",
        {
          communitySlug: slugA1,
          customRoleId: role1Id,
          name: "Should Not Change",
          description: "No manage permission",
          permissions: ["people.view", "groups.manage"],
        },
        staffBearer,
      );
      expect(denied.status).toBe(403);
      expect(await denied.text()).toBe("");
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          const denials = await tx<{ purpose: string }[]>`
            select purpose
            from app.audit_events
            where action = 'access.permission.denied'
              and actor_id = ${staffSession.userId}::uuid
          `;
          expect(denials).toEqual([{ purpose: "access.custom_role.updated" }]);

          const roleRows = await tx<{ name: string | null; description: string | null }[]>`
            select name, description
            from app.custom_roles
            where id = ${role1Id}::uuid
              and org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
          `;
          expect(roleRows).toEqual([{ name: "Choir Lead", description: "Leads the choir" }]);

          const permRows = await tx<{ permission: string }[]>`
            select permission
            from app.custom_role_permissions
            where custom_role_id = ${role1Id}::uuid
              and org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
            order by permission
          `;
          expect(permRows).toEqual([{ permission: "people.view" }]);
        }),
      );

      // Deactivated holder of access.roles.manage -> 403
      const mgrRoleRes = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles",
        {
          communitySlug: slugA1,
          key: "mgr_role",
          name: "Manager Role",
          description: "Holds roles.manage and people.view",
          permissions: ["access.roles.manage", "people.view", "groups.manage"],
        },
        ownerBearer,
      );
      expect(mgrRoleRes.status).toBe(200);
      const mgrRoleId = ((await mgrRoleRes.json()) as { customRoleId: string }).customRoleId;
      const grantMgrRes = await post(
        API_HOSTNAME,
        "/v1/access/grants",
        { communitySlug: slugA1, userId: mgrSession.userId, customRoleId: mgrRoleId },
        ownerBearer,
      );
      expect(grantMgrRes.status).toBe(200);
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await tx`
            update app.organisation_members
            set status = 'deactivated'
            where org_id = current_setting('app.org_id')::uuid
              and user_id = ${mgrSession.userId}::uuid
          `;
        }),
      );
      const deactUpd = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles/update",
        {
          communitySlug: slugA1,
          customRoleId: role1Id,
          name: "Deactivated Update",
          description: "Deactivated actor must be refused",
          permissions: ["people.view"],
        },
        mgrBearer,
      );
      expect(deactUpd.status).toBe(403);

      // Valid update by active owner -> 200 {} and grants/list reflects update
      const ok = await post(
        API_HOSTNAME,
        "/v1/access/custom-roles/update",
        {
          communitySlug: slugA1,
          customRoleId: role1Id,
          name: "Choir Coordinator",
          description: "Coordinates parish choir and rosters",
          permissions: ["people.view", "groups.manage"],
        },
        ownerBearer,
      );
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({});

      const list2 = await post(
        API_HOSTNAME,
        "/v1/access/grants/list",
        { communitySlug: slugA1 },
        ownerBearer,
      );
      expect(list2.status).toBe(200);
      const dir2 = (await list2.json()) as {
        customRoles: Array<{
          customRoleId: string;
          key: string;
          name: string | null;
          description: string | null;
          permissions: string[];
        }>;
      };
      const updatedRole = dir2.customRoles.find((r) => r.customRoleId === role1Id);
      expect(updatedRole).toBeDefined();
      expect({
        ...updatedRole,
        permissions: [...(updatedRole?.permissions ?? [])].sort(),
      }).toEqual({
        customRoleId: role1Id,
        key: "choir_lead",
        name: "Choir Coordinator",
        description: "Coordinates parish choir and rosters",
        permissions: ["groups.manage", "people.view"],
      });
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      for (const uid of createdUserIds) {
        await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
        await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
        await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
        await identity`delete from identity.users where id = ${uid}::uuid`;
      }
      await identity`delete from identity.identity_keys`;
      await identity.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
