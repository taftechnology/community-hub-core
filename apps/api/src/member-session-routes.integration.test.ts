import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { enrolMember } from "@community-hub/access";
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
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson, openCommunityKeySession } from "@community-hub/people";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createSessionWithoutRecord } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import type { GateRoute } from "./gate.js";
import { productionRoutes } from "./index.js";

// Task 4 of the member sign-in plan (spec: "Other session kinds are refused"): a member token is
// refused by every other route, and no other session kind opens a member route. Everything runs
// through productionRoutes, as the second-factor gate does. A refusal is judged against a token
// that names no session at all: the route must answer a member token exactly as it answers that.

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";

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
function roleUrl(runtime: Runtime, role: Role): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

const runtimeState = loadRuntime();
const appSql = createPlaintextAppSql(roleUrl(runtimeState, "app"));
const identitySql = createPlaintextIdentitySql(roleUrl(runtimeState, "identity"));
const platformSql = createPlaintextPlatformSql(roleUrl(runtimeState, "platform"));
const directSql = createPlaintextDirectSql(runtimeState.productOnlyUrl);
const localKms = createLocalKmsPort();

vi.mock("./checkout.js", () => ({
  createCheckout:
    () =>
    async <T>(role: Role, run: (sql: unknown) => Promise<T>) => {
      const db = role === "app" ? appSql : role === "identity" ? identitySql : platformSql;
      return run(db);
    },
}));
vi.mock("./kms/aws-kms-adapter.js", () => ({
  createAwsKmsPort: () => localKms,
}));

function buildEnv(): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: "18499",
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
      PGPASSWORD_APP: runtimeState.passwords.app,
      PGPASSWORD_IDENTITY: runtimeState.passwords.identity,
      PGPASSWORD_PLATFORM: runtimeState.passwords.platform,
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
      PUBLIC_RATE_LIMIT_KEY: Buffer.alloc(32, 5).toString("base64"),
      FILES_BUCKET: "synthetic-private-files",
      PUBLIC_FILES_BUCKET: "synthetic-public-files",
      PUBLIC_FILES_BASE_URL: "https://files.example.test",
      PUBLIC_FILES_DISTRIBUTION_ID: "ESYNTHETIC0001",
      ADMIN_ORIGIN: "https://admin.au.example.test",
      BILLING_SECRET_ARN:
        "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:staging-billing-123456",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("invalid synthetic env");
  }
  return read.env;
}

const MEMBER_PATTERNS = new Set([
  "/v1/member/auth/start",
  "/v1/member/auth/verify",
  "/v1/member/register",
  "/v1/member/account/delete",
]);
// Routes that read no bearer session at all: sign-in, public reads and writes, provider webhooks.
const NO_SESSION = [
  "/v1/public/",
  "/v1/apps/",
  "/api/v1/communities",
  "/v1/webhooks/",
  "/v1/stripe/webhook",
  "/v1/auth/email-otp/",
  "/v1/auth/passkey/",
  "/v1/auth/session/refresh",
  "/v1/auth/support-session/claim",
  "/v1/invitations/accept",
];

describe("member sessions and every other route", () => {
  const routes = productionRoutes(buildEnv(), pem);
  const now = new Date();
  const userIds: string[] = [];
  let community: { orgId: string; communityId: string; slug: string };
  let other: { orgId: string; communityId: string; slug: string };
  const tokens: Record<string, string> = {};

  async function seedCommunity(label: string) {
    const slug = `ms-${label}-${newId().replaceAll("-", "").slice(-8)}`;
    const org = await createImplicitOrganisation(platformSql, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    const planKey = `ms_plan_${slug.replaceAll("-", "_")}`;
    await upsertPlan(platformSql, {
      key: planKey,
      entitlements: [{ key: "mobile.listing", limit: null }],
    });
    await assignPlan(platformSql, { organisationId: org.organisationId, planKey, now });
    await platformSql`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${org.organisationId}::uuid, 'self_serve', ${`cus_${newId().slice(-8)}`}, ${`sub_${newId().slice(-8)}`}, 'active')
    `;
    return { orgId: org.organisationId, communityId: org.communityId, slug };
  }

  async function enrolledMember(scope: { orgId: string; communityId: string }, email: string) {
    const user = await findOrCreateUserByEmail(identitySql, localKms, KEY_ARN, { email });
    if (!userIds.includes(user.userId)) {
      userIds.push(user.userId);
    }
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(appSql, scope, async (tx) => {
        await createPerson(tx, localKms, KEY_ARN, {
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
        const keys = await openCommunityKeySession(tx, localKms, KEY_ARN, { create: true });
        const { emailBidx } = await keys.contactIndexes({ email, phone: null });
        const result = await enrolMember(tx, {
          userId: user.userId,
          emailBidx: emailBidx as Uint8Array,
          now,
        });
        expect(result.kind).toBe("enrolled");
      }),
    );
    return user.userId;
  }

  async function call(
    route: GateRoute,
    body: unknown,
    bearer: string,
  ): Promise<{ status: number }> {
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        route.handle(
          new Request(`http://127.0.0.1${route.pattern}`, {
            method: route.method,
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": API_HOSTNAME,
              "x-community-hub-client-ip": "203.0.113.9",
              authorization: `Bearer ${bearer}`,
            },
            ...(route.method === "GET" ? {} : { body: JSON.stringify(body) }),
          }),
          { billing: route.billing, pattern: route.pattern },
        ),
      ),
    );
    await response.text();
    return { status: response.status };
  }

  async function supportToken(): Promise<string> {
    const hour = 3_600_000;
    const { userId } = await findOrCreateUserByEmail(identitySql, localKms, KEY_ARN, {
      email: `ms.op.${newId().slice(-8)}@ops.example.test`,
    });
    userIds.push(userId);
    await directSql`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(now.getTime() - 2 * hour).toISOString()}::timestamptz,
        ${new Date(now.getTime() - hour).toISOString()}::timestamptz,
        ${new Date(now.getTime() - hour).toISOString()}::timestamptz, ${null}
      )
    `;
    await createSessionWithoutRecord(identitySql, localKms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * hour),
    });
    const fam = await directSql<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identitySql, localKms, KEY_ARN, {
      operatorFamily: fam[0]!.refresh_family,
      operatorUserId: userId,
      orgId: community.orgId,
      communityId: community.communityId,
      now,
    });
    const claimed = await claimSupportHandoff(identitySql, localKms, KEY_ARN, {
      code: started.handoffCode,
      now,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    return claimed.accessToken;
  }

  beforeAll(async () => {
    await applyProductMigrations(directSql);
    await directSql`delete from identity.identity_keys`;
    community = await seedCommunity("a");
    other = await seedCommunity("b");
    const memberEmail = `ms.${newId().slice(-8)}@example.test`;
    const memberId = await enrolledMember(community, memberEmail);
    // The same account is a full member of the other community too, so only the session's own
    // binding stops its token there.
    await enrolledMember(other, memberEmail);
    tokens.member = (
      await createMemberSession(identitySql, localKms, KEY_ARN, {
        userId: memberId,
        orgId: community.orgId,
        communityId: community.communityId,
        now,
      })
    ).accessToken;
    const hour = 3_600_000;
    const make = async (kind: string, extra: Record<string, unknown>) =>
      (
        await createSessionWithoutRecord(identitySql, localKms, KEY_ARN, {
          userId: memberId,
          now,
          kind,
          ...extra,
        } as never)
      ).accessToken;
    tokens.tenant = await make("tenant", { factor: "otp_totp" });
    tokens.operator = await make("operator", { absoluteExpiresAt: new Date(now.getTime() + hour) });
    tokens.support = await supportToken();
    tokens.enrolment = await make("enrolment", {});
    tokens.second_factor = await make("second_factor", {});
  });

  afterAll(async () => {
    await directSql`delete from identity.support_handoffs`;
    await directSql.unsafe("delete from identity.operator_events where user_id = any($1::uuid[])", [
      userIds,
    ]);
    await directSql.unsafe("delete from identity.operator_grants where user_id = any($1::uuid[])", [
      userIds,
    ]);
    await directSql.unsafe("delete from identity.sessions where user_id = any($1::uuid[])", [
      userIds,
    ]);
    await appSql.end({ timeout: 1 });
    await identitySql.end({ timeout: 1 });
    await platformSql.end({ timeout: 1 });
    await directSql.end({ timeout: 1 });
  });

  it("refuses a member token on every route that reads a session, as it refuses no session at all", async () => {
    const garbage = "g".repeat(43);
    const checked: string[] = [];
    for (const route of routes) {
      if (
        route.surface !== "tenant" ||
        MEMBER_PATTERNS.has(route.pattern) ||
        NO_SESSION.some((prefix) => route.pattern.startsWith(prefix))
      ) {
        continue;
      }
      const body = { communitySlug: "no-such-community" };
      const nothing = await call(route, body, garbage);
      const member = await call(route, body, tokens.member!);
      expect(member.status, `${route.method} ${route.pattern}`).toBe(nothing.status);
      expect([400, 401, 404], `${route.method} ${route.pattern}`).toContain(member.status);
      checked.push(route.pattern);
    }
    // The staff routes and the account routes are in the set.
    expect(checked.length).toBeGreaterThan(100);
    expect(checked).toContain("/v1/access/communities/list");
    expect(checked).toContain("/v1/account/profile/read");
    expect(checked).toContain("/v1/auth/session/end");
  });

  it("refuses a member token on every staff route when the body names the member's own real community, as it refuses no session at all", async () => {
    const garbage = "g".repeat(43);
    let checked = 0;
    for (const route of routes) {
      if (
        route.surface !== "tenant" ||
        MEMBER_PATTERNS.has(route.pattern) ||
        NO_SESSION.some((prefix) => route.pattern.startsWith(prefix))
      ) {
        continue;
      }
      const body = { communitySlug: community.slug, community: community.slug };
      const nothing = await call(route, body, garbage);
      const member = await call(route, body, tokens.member!);
      expect(member.status, `${route.method} ${route.pattern}`).toBe(nothing.status);
      expect([400, 401, 404], `${route.method} ${route.pattern}`).toContain(member.status);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(100);
  });

  it("refuses a member token with a staff-shaped body that names its own community", async () => {
    const route = routes.find((r) => r.pattern === "/v1/access/communities/list")!;
    expect((await call(route, {}, tokens.member!)).status).toBe(401);
  });

  it("refuses every other session kind on the delete route", async () => {
    const route = routes.find((r) => r.pattern === "/v1/member/account/delete")!;
    for (const kind of ["tenant", "operator", "support", "enrolment", "second_factor"]) {
      const answer = await call(route, { community: community.communityId }, tokens[kind]!);
      expect(answer.status, kind).toBe(401);
    }
    expect((await call(route, { community: community.communityId }, "g".repeat(43))).status).toBe(
      401,
    );
  });

  it("refuses a member token for another community on the delete route", async () => {
    const route = routes.find((r) => r.pattern === "/v1/member/account/delete")!;
    expect((await call(route, { community: other.communityId }, tokens.member!)).status).toBe(401);
  });

  it("accepts the member token on its own community's delete route past the session checks", async () => {
    const route = routes.find((r) => r.pattern === "/v1/member/account/delete")!;
    const answer = await call(route, { community: community.communityId }, tokens.member!);
    expect(answer.status).not.toBe(401);
  });
});
