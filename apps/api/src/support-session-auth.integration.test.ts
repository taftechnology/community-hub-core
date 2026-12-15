import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  findOrCreateUserByEmail,
  readSupportSession,
  startSupportSession,
  type OtpMail,
  type SecondFactorNotice,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { authRoutes, type AuthDeps } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { supportSessionPorts } from "./support-session-ports.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const AUTH_HOSTNAME = "auth.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888866";
const CLAIM = "/v1/auth/support-session/claim";
const END = "/v1/auth/session/end";
const baseNow = new Date("2026-12-14T12:00:00Z");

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

const mail: OtpMail = { send: () => Promise.resolve() } as unknown as OtpMail;
const notice = {
  send: () => Promise.resolve(),
} as unknown as SecondFactorNotice;

describe("the support session on the auth host", () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let now = baseNow;
  const userIds: string[] = [];
  const orgIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    const sql = role === "identity" ? identity : role === "platform" ? platform : app;
    return run(sql as never);
  };

  async function post(
    pattern: string,
    body: unknown,
    token?: string,
    at: Date = baseNow,
  ): Promise<{ status: number; text: string; cacheControl: string | null }> {
    now = at;
    const route = routes.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error("route missing");
    }
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": AUTH_HOSTNAME,
    });
    if (token !== undefined) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        route.handle(
          new Request(`http://127.0.0.1${pattern}`, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
          }),
          { billing: route.billing, pattern: route.pattern },
        ),
      ),
    );
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
    };
  }

  async function seed(): Promise<{
    operatorUserId: string;
    operatorToken: string;
    orgId: string;
    communityId: string;
    slug: string;
    family: string;
  }> {
    const slug = `sa-${newId().replaceAll("-", "").slice(-8)}`;
    const org = await createImplicitOrganisation(platform, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    orgIds.push(org.organisationId);
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `op-${slug}@ops.example.test`,
    });
    userIds.push(userId);
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(baseNow.getTime() - 2 * hour)}, ${new Date(baseNow.getTime() - hour)},
        ${new Date(baseNow.getTime() - hour)}, ${null}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: baseNow,
      kind: "operator",
      absoluteExpiresAt: new Date(baseNow.getTime() + 8 * hour),
    });
    const fam = await direct<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    return {
      operatorUserId: userId,
      operatorToken: session.accessToken,
      orgId: org.organisationId,
      communityId: org.communityId,
      slug,
      family: fam[0]!.refresh_family,
    };
  }

  async function startFor(s: Awaited<ReturnType<typeof seed>>): Promise<string> {
    const started = await startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: s.family,
      operatorUserId: s.operatorUserId,
      orgId: s.orgId,
      communityId: s.communityId,
      now: baseNow,
    });
    return started.handoffCode;
  }

  let raceAfter: number | null = null;

  async function auditActions(s: { orgId: string; communityId: string }): Promise<string[]> {
    return withAppTransaction(app, { orgId: s.orgId, communityId: s.communityId }, async (tx) =>
      (
        await tx<{ action: string; actor_kind: string }[]>`
            select action, actor_kind from app.audit_events
            where action like 'support.session.%' order by seq
          `
      ).map((r) => `${r.action}:${r.actor_kind}`),
    );
  }

  beforeAll(async () => {
    const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;
    const deps: AuthDeps = {
      checkout: checkout as AuthDeps["checkout"],
      support: (() => {
        const real = supportSessionPorts(checkout as never);
        return {
          ...real,
          // `raceAfter` lets that many lookups through, then reports the community as closed.
          findCommunity: async (input) => {
            const found = await real.findCommunity(input);
            if (raceAfter === null) {
              return found;
            }
            raceAfter -= 1;
            return raceAfter < 0 && found !== null ? { ...found, suspended: true } : found;
          },
        } satisfies NonNullable<AuthDeps["support"]>;
      })(),
      kms,
      keyArn: KEY_ARN,
      mail,
      notice,
      now: () => now,
      authHostname: AUTH_HOSTNAME,
      log: () => undefined,
    };
    routes = authRoutes(deps);
  });

  afterAll(async () => {
    await direct.unsafe("delete from identity.support_handoffs");
    if (userIds.length > 0) {
      await direct.unsafe("delete from identity.operator_events where user_id = any($1::uuid[])", [
        userIds,
      ]);
      for (const table of ["operator_grants", "sessions"]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
          userIds,
        ]);
      }
    }
    for (const orgId of orgIds) {
      await platform`delete from platform.communities where organisation_id = ${orgId}::uuid`;
      await platform`delete from platform.organisations where id = ${orgId}::uuid`;
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("claims a code for a token and the community, with no-store", async () => {
    const s = await seed();
    const code = await startFor(s);
    const answer = await post(CLAIM, { code });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    const body = JSON.parse(answer.text) as {
      accessToken: string;
      community: { slug: string; name: string | null };
    };
    expect(body.community.slug).toBe(s.slug);
    const read = await readSupportSession(identity, kms, KEY_ARN, {
      accessToken: body.accessToken,
      now: baseNow,
    });
    expect(read).toMatchObject({ orgId: s.orgId, communityId: s.communityId });
  });

  it("answers 401 invalid_code for a second claim, an expired code and a signed-out operator", async () => {
    const s = await seed();
    const code = await startFor(s);
    expect((await post(CLAIM, { code })).status).toBe(200);
    const again = await post(CLAIM, { code });
    expect(again.status).toBe(401);
    expect(JSON.parse(again.text)).toEqual({ error: "invalid_code" });

    const late = await startFor(s);
    const expired = await post(
      CLAIM,
      { code: late },
      undefined,
      new Date(baseNow.getTime() + 61_000),
    );
    expect(expired.status).toBe(401);
    expect(JSON.parse(expired.text)).toEqual({ error: "invalid_code" });

    const t = await seed();
    const out = await startFor(t);
    await direct`update identity.sessions set revoked_at = ${baseNow.toISOString()}::timestamptz where user_id = ${t.operatorUserId}::uuid and kind = 'operator'`;
    const signedOut = await post(CLAIM, { code: out });
    expect(signedOut.status).toBe(401);
    expect(JSON.parse(signedOut.text)).toEqual({ error: "invalid_code" });
  });

  it("refuses a claim for a missing or suspended community and leaves the code unused", async () => {
    async function unused(communityId: string): Promise<boolean[]> {
      const rows = await direct<{ used: boolean }[]>`
        select h.used_at is not null as used
        from identity.support_handoffs h
        join identity.sessions s on s.id = h.session_id
        where s.support_community_id = ${communityId}::uuid
      `;
      return rows.map((r) => !r.used);
    }
    const missing = await seed();
    const missingCode = await startFor(missing);
    await platform`delete from platform.communities where id = ${missing.communityId}::uuid`;
    const gone = await post(CLAIM, { code: missingCode });
    expect(gone.status).toBe(401);
    expect(JSON.parse(gone.text)).toEqual({ error: "invalid_code" });
    expect(await unused(missing.communityId)).toEqual([true]);

    const closed = await seed();
    const closedCode = await startFor(closed);
    await direct`update platform.communities set suspended_at = ${baseNow.toISOString()}::timestamptz, suspended_reason = 'other' where id = ${closed.communityId}::uuid`;
    const refused = await post(CLAIM, { code: closedCode });
    expect(refused.status).toBe(401);
    expect(JSON.parse(refused.text)).toEqual({ error: "invalid_code" });
    expect(await unused(closed.communityId)).toEqual([true]);
  });

  it("ends the session and records an incomplete end when the community closes between peek and claim", async () => {
    const s = await seed();
    const code = await startFor(s);
    raceAfter = 1;
    try {
      const answer = await post(CLAIM, { code });
      expect(answer.status).toBe(401);
    } finally {
      raceAfter = null;
    }
    const rows = await direct<{ revoked: boolean }[]>`
      select revoked_at is not null as revoked from identity.sessions
      where kind = 'support' and support_community_id = ${s.communityId}::uuid
    `;
    expect(rows).toEqual([{ revoked: true }]);
    const events = await direct<{ action: string; subject_key: string | null }[]>`
      select action, subject_key from identity.operator_events
      where target_organisation_id = ${s.orgId}::uuid
    `;
    expect(events).toEqual([{ action: "admin_session_ended", subject_key: "incomplete" }]);
    expect(await auditActions(s)).toEqual(["support.session.ended:support"]);
  });

  it("ends a support session: both rows are written and the token then answers 401", async () => {
    const s = await seed();
    const claim = JSON.parse((await post(CLAIM, { code: await startFor(s) })).text) as {
      accessToken: string;
    };
    const ended = await post(END, {}, claim.accessToken);
    expect(ended.status).toBe(204);
    expect(
      await readSupportSession(identity, kms, KEY_ARN, {
        accessToken: claim.accessToken,
        now: baseNow,
      }),
    ).toBeNull();
    expect(await auditActions(s)).toEqual(["support.session.ended:support"]);
    const events = await direct<
      { action: string; subject_key: string | null; ticket_reference: string | null }[]
    >`
      select action, subject_key, ticket_reference from identity.operator_events
      where target_organisation_id = ${s.orgId}::uuid
    `;
    expect(events).toEqual([
      { action: "admin_session_ended", subject_key: "ended_by_admin", ticket_reference: null },
    ]);
    // A second end finds nothing and writes nothing more.
    expect((await post(END, {}, claim.accessToken)).status).toBe(204);
    expect(await auditActions(s)).toHaveLength(1);
  });
});
