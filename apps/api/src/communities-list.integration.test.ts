import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { listCommunitiesResponse } from "@community-hub/contracts/access";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { rejectingSecondFactorNotice, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
const PORT = 18495;
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const ROUTE = "/v1/access/communities/list";
const BASE_NOW = new Date("2026-12-07T00:00:00.000Z");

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

async function cleanIdentity(sql: ReturnType<typeof createPlaintextIdentitySql>): Promise<void> {
  await sql`delete from identity.backup_codes`;
  await sql`delete from identity.totp_credentials`;
  await sql`delete from identity.sessions`;
  await sql`delete from identity.passkey_credentials`;
  await sql`delete from identity.passkey_challenges`;
  await sql`delete from identity.otp_challenges`;
  await sql`delete from identity.users`;
  await sql`delete from identity.identity_keys`;
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("POST /v1/access/communities/list integration", () => {
  const runtime = loadRuntime();
  const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const kms = createLocalKmsPort();
  const mail = new MemoryMail();
  // The injected clock: a test moves it to expire a session, then puts it back.
  const clock = { now: BASE_NOW };
  const captured: string[] = [];
  const spies: { mockRestore(): void }[] = [];
  let server: Server;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  // Organisations A and B; communities A1 in A, B1 and B2 in B. The slugs sort B2, A1, B1, so the
  // expected order is neither the order they were made in nor the order of their organisations.
  const suffix = newId().replace(/-/g, "").slice(-10);
  const orgA = newId();
  const orgB = newId();
  const commA1 = newId();
  const commB1 = newId();
  const commB2 = newId();
  const slugA1 = `mmm-${suffix}`;
  const slugB1 = `zzz-${suffix}`;
  const slugB2 = `aaa-${suffix}`;
  const fixtureIds = [orgA, orgB, commA1, commB1, commB2];
  const fixtureSlugs = [slugA1, slugB1, slugB2];

  type Signed = { userId: string; bearer: string; accessToken: string; email: string };
  let userU: Signed;
  let userV: Signed;
  let userW: Signed;
  const userEmail = (prefix: string): string => `${prefix}-${suffix}@example.test`;

  async function createSession(email: string): Promise<Signed> {
    const session = await signInWithTotp(fetch, email, {
      origin: `http://127.0.0.1:${PORT}`,
      hostname: AUTH_HOSTNAME,
      readEmailCode: () => mail.last?.code ?? "",
      now: () => clock.now,
    });
    return {
      userId: session.userId,
      accessToken: session.accessToken,
      bearer: `Bearer ${session.accessToken}`,
      email,
    };
  }

  async function seedTenants(): Promise<void> {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind) values
          (${orgA}, ${`org-a-${suffix}`}, 'au', 'implicit'),
          (${orgB}, ${`org-b-${suffix}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region) values
          (${commA1}, ${orgA}, ${slugA1}, 'au'),
          (${commB1}, ${orgB}, ${slugB1}, 'au'),
          (${commB2}, ${orgB}, ${slugB2}, 'au')
      `;
    });

    // The three people sign in first, so each has a real user id.
    userU = await createSession(userEmail("u"));
    userV = await createSession(userEmail("v"));
    userW = await createSession(userEmail("w"));
    const owner = await createSession(userEmail("owner-a"));

    // A: U holds a community role in A1; V holds one under a different role; W is only a member
    // with a link and no role.
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
        await bootstrapOwner(tx, {
          now: BASE_NOW,
          userId: owner.userId,
          actorUserId: owner.userId,
        });
        await addMember(tx, userU.userId);
        await addMember(tx, userV.userId);
        await addMember(tx, userW.userId);
        await tx`
          insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
          values
            (${newId()}::uuid, ${orgA}::uuid, ${commA1}::uuid, ${userU.userId}::uuid, 'staff'),
            (${newId()}::uuid, ${orgA}::uuid, ${commA1}::uuid, ${userV.userId}::uuid, 'content_editor')
        `;
        const personId = newId();
        await tx`
          insert into app.persons (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
          values (${personId}::uuid, ${orgA}::uuid, ${commA1}::uuid, 1, false, 'declared_adult', 'Alex', 'Linked')
        `;
        await tx`
          insert into app.user_links (id, org_id, community_id, user_id, person_id)
          values (${newId()}::uuid, ${orgA}::uuid, ${commA1}::uuid, ${userW.userId}::uuid, ${personId}::uuid)
        `;
      }),
    );

    // B: V holds an organisation role, which covers B1 and B2.
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, { orgId: orgB, communityId: commB1 }, async (tx) => {
        await addMember(tx, userV.userId);
        await tx`
          insert into app.organisation_role_grants (id, org_id, user_id, role_key)
          values (${newId()}::uuid, ${orgB}::uuid, ${userV.userId}::uuid, 'org_admin')
        `;
      }),
    );
  }

  beforeAll(async () => {
    // Every line the gate and the routes log is kept, and none is printed.
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          captured.push(args.map((arg) => String(arg)).join(" "));
        }),
      );
    }
    const logFn = (message: string, fields?: unknown): void => {
      captured.push(JSON.stringify({ message, fields }));
    };

    await cleanIdentity(identity);
    server = startServer({
      env: envFor(PORT),
      routes: [
        ...authRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          mail,
          notice: rejectingSecondFactorNotice,
          now: () => clock.now,
          authHostname: AUTH_HOSTNAME,
          log: logFn,
        }),
        ...secondFactorRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          mail,
          notice: rejectingSecondFactorNotice,
          now: () => clock.now,
          authHostname: AUTH_HOSTNAME,
          log: logFn,
        }),
        ...accessRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          now: () => clock.now,
          apiHostname: API_HOSTNAME,
          log: logFn,
          guardLog: logFn,
        }),
      ],
    });

    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });

    await seedTenants();
  }, 120_000);

  afterAll(async () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await cleanIdentity(identity);
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function secondFactorBearer(email: string): Promise<string> {
    const started = await post(AUTH_HOSTNAME, "/v1/auth/email-otp/start", { email });
    expect(started.status).toBe(204);
    const verified = await post(AUTH_HOSTNAME, "/v1/auth/email-otp/verify", {
      email,
      code: mail.last?.code ?? "",
    });
    expect(verified.status).toBe(200);
    const body = (await verified.json()) as { accessToken: string };
    return `Bearer ${body.accessToken}`;
  }

  it("U gets exactly A1, V gets A1, B1 and B2 sorted by label, and label equals slug", async () => {
    const u = await post(API_HOSTNAME, ROUTE, {}, userU.bearer);
    expect(u.status).toBe(200);
    expect(u.headers.get("cache-control")).toBe("no-store");
    const uBody: unknown = await u.json();
    expect(listCommunitiesResponse.safeParse(uBody).success).toBe(true);
    expect(uBody).toEqual({ communities: [{ id: commA1, slug: slugA1, label: slugA1 }] });

    const v = await post(API_HOSTNAME, ROUTE, {}, userV.bearer);
    expect(v.status).toBe(200);
    const vBody: unknown = await v.json();
    expect(listCommunitiesResponse.safeParse(vBody).success).toBe(true);
    expect(vBody).toEqual({
      communities: [
        { id: commB2, slug: slugB2, label: slugB2 },
        { id: commA1, slug: slugA1, label: slugA1 },
        { id: commB1, slug: slugB1, label: slugB1 },
      ],
    });
  });

  it("labels a community by its Site Title, else its ops name, else its slug, and sorts by that label", async () => {
    await platform`update platform.communities set name = 'Should Not Show' where id = ${commA1}::uuid`;
    await platform`update platform.communities set name = 'Bravo Name' where id = ${commB1}::uuid`;
    await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
        await tx`
          insert into app.community_profiles (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
          values (${orgA}::uuid, ${commA1}::uuid, 'Alpha Title', 'Australia/Sydney', 1, now(), ${userU.userId}::uuid)
        `;
      }),
    );
    try {
      const v = await post(API_HOSTNAME, ROUTE, {}, userV.bearer);
      expect(v.status).toBe(200);
      expect(await v.json()).toEqual({
        communities: [
          { id: commB2, slug: slugB2, label: slugB2 },
          { id: commA1, slug: slugA1, label: "Alpha Title" },
          { id: commB1, slug: slugB1, label: "Bravo Name" },
        ],
      });
    } finally {
      await platform`update platform.communities set name = null where id in (${commA1}::uuid, ${commB1}::uuid)`;
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(app, { orgId: orgA, communityId: commA1 }, async (tx) => {
          await tx`delete from app.community_profiles where community_id = ${commA1}::uuid`;
        }),
      );
    }
  });

  it("W, who has only a user link and no role, gets an empty list", async () => {
    const response = await post(API_HOSTNAME, ROUTE, {}, userW.bearer);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ communities: [] });
  });

  it("b2 pin 19: V's session sending a userId in the body gets 400, not U's communities", async () => {
    const response = await post(API_HOSTNAME, ROUTE, { userId: userU.userId }, userV.bearer);
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  it("b2 pin 24: the body is strict, so any field gives 400", async () => {
    for (const body of [
      { communitySlug: slugA1 },
      { extra: true },
      { userId: userV.userId, communitySlug: slugB1 },
    ]) {
      const response = await post(API_HOSTNAME, ROUTE, body, userV.bearer);
      expect(response.status, JSON.stringify(Object.keys(body))).toBe(400);
      expect(await response.text()).toBe("");
    }
    // An empty object is the only body that answers.
    expect((await post(API_HOSTNAME, ROUTE, {}, userV.bearer)).status).toBe(200);
  });

  it("answers 401 with an empty body when there is no bearer or the token is unknown", async () => {
    const missing = await post(API_HOSTNAME, ROUTE, {});
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe("");

    const unknown = await post(API_HOSTNAME, ROUTE, {}, `Bearer ${"A".repeat(43)}`);
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).toBe("");
  });

  it("answers 401 with an empty body once the session has expired on the injected clock", async () => {
    expect((await post(API_HOSTNAME, ROUTE, {}, userU.bearer)).status).toBe(200);
    clock.now = new Date(BASE_NOW.getTime() + 121 * 60 * 1000);
    try {
      const response = await post(API_HOSTNAME, ROUTE, {}, userU.bearer);
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
    } finally {
      clock.now = BASE_NOW;
    }
  });

  it("b2 pin 25: a second_factor session gets 401 with an empty body", async () => {
    const bearer = await secondFactorBearer(userV.email);
    const response = await post(API_HOSTNAME, ROUTE, {}, bearer);
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
  });

  it("b2 pin 28a: 200, 400 and 401 all carry Cache-Control: no-store", async () => {
    const ok = await post(API_HOSTNAME, ROUTE, {}, userV.bearer);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");

    const refused = await post(API_HOSTNAME, ROUTE, { userId: userU.userId }, userV.bearer);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("cache-control")).toBe("no-store");

    const unauthenticated = await post(API_HOSTNAME, ROUTE, {});
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("cache-control")).toBe("no-store");
  });

  it("answers the existing foreign-host answer, with no session read, for another hostname", async () => {
    expect((await post(API_HOSTNAME, ROUTE, {}, userV.bearer)).status).toBe(200);
    const response = await post("other.api.example.test", ROUTE, {}, userV.bearer);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  it("answers 404 with an empty body on the auth hostname, which the gate lets through", async () => {
    const response = await post(AUTH_HOSTNAME, ROUTE, {}, userV.bearer);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  it("still answers 200 while V's organisation is billing read-only", async () => {
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgB}::uuid, 'self_serve', ${`cus_${suffix}`}, ${`sub_${suffix}`}, 'canceled')
    `;
    const response = await post(API_HOSTNAME, ROUTE, {}, userV.bearer);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { communities: { id: string }[] };
    expect(body.communities.map((item) => item.id)).toEqual([commB2, commA1, commB1]);
  });

  it("b2 pin 27: no captured log line contains a slug or a community id", async () => {
    // Every answer the route can give, so a log line on any path is in the capture.
    await post(API_HOSTNAME, ROUTE, {}, userV.bearer);
    await post(API_HOSTNAME, ROUTE, {}, userU.bearer);
    await post(API_HOSTNAME, ROUTE, {}, userW.bearer);
    await post(API_HOSTNAME, ROUTE, { userId: userU.userId }, userV.bearer);
    await post(API_HOSTNAME, ROUTE, {});

    // The capture works: the gate logs each request.
    expect(captured.length).toBeGreaterThan(0);
    const leaks = captured.filter((line) =>
      [...fixtureIds, ...fixtureSlugs].some((secret) => line.includes(secret)),
    );
    expect(leaks).toEqual([]);
  });
});
