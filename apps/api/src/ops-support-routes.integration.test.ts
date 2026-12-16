import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  opsSupportCountsResponse,
  opsSupportAnswerResponse,
  opsSupportFindResponse,
  opsSupportListResponse,
  opsSupportOpenResponse,
} from "@community-hub/contracts/ops-support";
import { opsPasskeyAuthenticateOptionsResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { findOrCreateUserByEmail, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import {
  closeRequest,
  createRequest,
  type CreatedRequest,
  type SupportReceiptMail,
} from "@community-hub/support";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { DEFAULT_OPS_PERMISSIONS, opsRoutes, type OpsDeps } from "./ops-routes.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const OPS_HOSTNAME = "ops.au.example.test";
const OPS_ORIGIN = `https://${OPS_HOSTNAME}`;
const REQUEST_ID = "88888888-8888-4888-8888-888888888866";
const COOKIE = "__Host-ops_at";
const SEAM_TEXT = "test seam forced failure";

// Split literals, so a secret scanner never matches a sentinel.
const SUBJECT = "OPSSUBJECT-" + "SENTINEL-4";
const FIRST_MESSAGE = "OPSFIRST-" + "SENTINEL-4";
const ANSWER = "OPSANSWER-" + "SENTINEL-4";
const ORG_NAME = "Parish of Saint " + "Sentinel";
const COMMUNITY_NAME = "Sentinel " + "Hall";

const P = "/v1/ops/support/requests";
const ALL_ROUTES = [
  `${P}/list`,
  `${P}/counts`,
  `${P}/find`,
  `${P}/options`,
  `${P}/open`,
  `${P}/answer`,
  `${P}/close`,
  `${P}/remove-text`,
] as const;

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

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

type Signer = { cose: Uint8Array; sign: (data: Uint8Array) => Uint8Array };

function newSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  return {
    cose,
    sign: (data) =>
      new Uint8Array(signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" })),
  };
}

type AssertionBody = {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};

function assertionFor(
  credential: { id: Uint8Array; signer: Signer },
  challenge: string,
): AssertionBody {
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin: OPS_ORIGIN }),
  );
  const authData = concat([
    sha256(new TextEncoder().encode(OPS_HOSTNAME)),
    Uint8Array.of(0x05),
    new Uint8Array(4),
  ]);
  const signature = credential.signer.sign(concat([authData, sha256(clientData)]));
  return {
    credentialId: b64(credential.id),
    clientDataJSON: b64(clientData),
    authenticatorData: b64(authData),
    signature: b64(signature),
  };
}

class MemoryOtpMail implements OtpMail {
  send(): Promise<void> {
    return Promise.resolve();
  }
}

type Credential = { id: Uint8Array; signer: Signer };
type Operator = { userId: string; token: string; credential: Credential };
type Answer = { status: number; text: string; cacheControl: string | null };
type Scope = { orgId: string; communityId: string };
type Mailed = { to: string; reference: string; kind: string };

describe("the ops support request routes against Postgres", () => {
  const baseNow = new Date("2026-12-12T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let offRoutes: GateRoute[];
  let logged: string[] = [];
  let mailed: Mailed[] = [];
  let failMail = false;
  const userIds: string[] = [];
  const challengeIds: string[] = [];
  const orgIds: string[] = [];
  let admin: Operator;
  let support: Operator;
  let security: Operator;

  const mail: SupportReceiptMail = {
    send: (input) => {
      if (failMail) {
        return Promise.reject(new Error(`mail down: ${SEAM_TEXT}`));
      }
      mailed.push(input);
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

  function depsWith(enabled: boolean): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      kms,
      keyArn: KEY_ARN,
      mail: new MemoryOtpMail(),
      now: () => baseNow,
      opsHostname: OPS_HOSTNAME,
      log: (message: string) => {
        logged.push(message);
      },
      supportRequestsEnabled: enabled,
      supportMail: mail,
    };
  }

  function routeFor(set: GateRoute[], pattern: string): GateRoute {
    const route = set.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${pattern} is not registered`);
    }
    return route;
  }

  async function send(
    set: GateRoute[],
    pattern: string,
    token: string | null,
    body: unknown,
    options: { origin?: string } = {},
  ): Promise<Answer> {
    const route = routeFor(set, pattern);
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": OPS_HOSTNAME,
      origin: options.origin ?? OPS_ORIGIN,
    });
    if (token !== null) {
      headers.set("cookie", `${COOKIE}=${token}`);
    }
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    // Every ops support answer is private and never cached, errors and empty answers included.
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
    };
  }

  function post(pattern: string, operator: Operator, body: unknown): Promise<Answer> {
    return send(routes, pattern, operator.token, body);
  }

  async function newOperator(label: string, roleKey: string): Promise<Operator> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${new Date(baseNow.getTime() - 2 * hour)}, ${new Date(baseNow.getTime() - hour)},
        ${new Date(baseNow.getTime() - hour)}, ${null}
      )
    `;
    const credential: Credential = {
      id: new Uint8Array(Buffer.from(newId())),
      signer: newSigner(),
    };
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(credential.id)}, ${Buffer.from(credential.signer.cose)},
        0, ${OPS_HOSTNAME}, true, ${baseNow}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: baseNow,
      kind: "operator",
      absoluteExpiresAt: new Date(baseNow.getTime() + 8 * 3_600_000),
    });
    return { userId, token: session.accessToken, credential };
  }

  // One challenge per assertion: each is used once.
  async function fresh(operator: Operator): Promise<AssertionBody> {
    const answer = await post(`${P}/options`, operator, {});
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  // Signed over a challenge the service never issued, so the check refuses it.
  function unissuedAssertion(operator: Operator): AssertionBody {
    return assertionFor(operator.credential, b64(new Uint8Array(32).fill(7)));
  }

  async function newOrg(label: string): Promise<Scope> {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-8);
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, name, region, kind)
        values (${orgId}, ${`osr-${label}-${tag}-org`}, ${ORG_NAME}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, name, region)
        values (${communityId}, ${orgId}, ${`osr-${label}-${tag}-com`}, ${COMMUNITY_NAME}, 'au')
      `;
    });
    orgIds.push(orgId);
    return { orgId, communityId };
  }

  async function newCommunityIn(orgId: string, label: string): Promise<Scope> {
    const communityId = newId();
    await platform`
      insert into platform.communities (id, organisation_id, slug, name, region)
      values (${communityId}, ${orgId}, ${`osr-${label}-${communityId.slice(-8)}-com`},
              ${COMMUNITY_NAME}, 'au')
    `;
    return { orgId, communityId };
  }

  async function staffUser(label: string): Promise<{ userId: string; email: string }> {
    const email = `staff-${label}-${newId().slice(-8)}@staff.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    return { userId, email };
  }

  async function seed(
    scope: Scope,
    userId: string,
    options: { random?: (length: number) => Uint8Array; now?: Date } = {},
  ): Promise<CreatedRequest> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scope, (tx) =>
        createRequest(
          tx,
          {
            orgId: scope.orgId,
            communityId: scope.communityId,
            userId,
            kms,
            keyArn: KEY_ARN,
            now: options.now ?? baseNow,
            ...(options.random === undefined ? {} : { random: options.random }),
          },
          { category: "problem", subject: SUBJECT, message: FIRST_MESSAGE },
        ),
      ),
    );
  }

  async function operatorEvents(action: string, operatorUserId: string) {
    return direct<
      {
        action: string;
        target_organisation_id: string | null;
        target_community_id: string | null;
        ticket_reference: string | null;
        request_id: string | null;
      }[]
    >`
      select action, target_organisation_id::text as target_organisation_id,
             target_community_id::text as target_community_id, ticket_reference,
             request_id::text as request_id
      from identity.operator_events
      where action = ${action} and user_id = ${operatorUserId}::uuid
      order by occurred_at, id
    `;
  }

  async function auditRows(orgId: string) {
    return direct<
      { action: string; actor_kind: string; actor_id: string | null; target_ids: string[] }[]
    >`
      select action, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events where org_id = ${orgId}::uuid order by seq
    `;
  }

  // The rows an operator action leaves (actor kind "support"); the staff member's own are left out.
  async function supportAuditRows(orgId: string) {
    return (await auditRows(orgId)).filter((row) => row.actor_kind === "support");
  }

  async function messageRows(orgId: string, requestId: string) {
    return direct<
      {
        id: string;
        author_kind: string;
        body: Uint8Array | null;
        removed_at: Date | null;
        removed_by_kind: string | null;
      }[]
    >`
      select id::text as id, author_kind, body, removed_at, removed_by_kind
      from app.support_request_messages
      where org_id = ${orgId}::uuid and request_id = ${requestId}::uuid
      order by created_at, id
    `;
  }

  async function statusOf(orgId: string, requestId: string): Promise<string> {
    const rows = await direct<{ status: string }[]>`
      select status from app.support_requests
      where org_id = ${orgId}::uuid and id = ${requestId}::uuid
    `;
    return rows[0]?.status ?? "missing";
  }

  async function openAs(operator: Operator, scope: Scope, requestId: string): Promise<Answer> {
    return post(`${P}/open`, operator, {
      orgId: scope.orgId,
      requestId,
      assertion: await fresh(operator),
    });
  }

  async function answerAs(
    operator: Operator,
    scope: Scope,
    requestId: string,
    message: string,
  ): Promise<Answer> {
    return post(`${P}/answer`, operator, {
      orgId: scope.orgId,
      requestId,
      message,
      assertion: await fresh(operator),
    });
  }

  async function dropSeams(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_osr_fail_event on identity.operator_events");
    await direct.unsafe("drop function if exists identity.test_osr_fail_event()");
    await direct.unsafe("drop trigger if exists test_osr_fail_audit on app.audit_events");
    await direct.unsafe("drop function if exists app.test_osr_fail_audit()");
  }

  async function failEventsFor(action: string): Promise<void> {
    await dropSeams();
    await direct.unsafe(`
      create function identity.test_osr_fail_event() returns trigger
      language plpgsql security definer as $$
      begin
        if new.action = '${action}' then
          raise exception '${SEAM_TEXT}';
        end if;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_osr_fail_event
      before insert on identity.operator_events
      for each row execute function identity.test_osr_fail_event()
    `);
  }

  async function failAuditFor(action: string): Promise<void> {
    await dropSeams();
    await direct.unsafe(`
      create function app.test_osr_fail_audit() returns trigger
      language plpgsql security definer as $$
      begin
        if new.action = '${action}' then
          raise exception '${SEAM_TEXT}';
        end if;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_osr_fail_audit
      before insert on app.audit_events
      for each row execute function app.test_osr_fail_audit()
    `);
  }

  // Nothing the operator typed or the staff member wrote, and no name or address, may sit in a
  // log line, an audit row or an operator event.
  async function expectNoPersonalText(scope: Scope, extra: string[] = []): Promise<void> {
    const events = await direct`
      select * from identity.operator_events where user_id = any(${userIds}::uuid[])
    `;
    const audit = await auditRows(scope.orgId);
    const haystack = JSON.stringify([logged, events, audit]);
    for (const needle of [
      SUBJECT,
      FIRST_MESSAGE,
      ANSWER,
      ORG_NAME,
      COMMUNITY_NAME,
      "@staff.example.test",
      ...extra,
    ]) {
      expect(haystack).not.toContain(needle);
    }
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
    routes = opsRoutes(depsWith(true));
    offRoutes = opsRoutes(depsWith(false));
    admin = await newOperator("osr-admin", "platform_admin");
    support = await newOperator("osr-support", "platform_support");
    security = await newOperator("osr-security", "platform_security");
  });

  beforeEach(() => {
    logged = [];
    mailed = [];
    failMail = false;
  });

  afterEach(async () => {
    await dropSeams();
  });

  afterAll(async () => {
    await dropSeams();
    const clean = async (statement: Promise<unknown>) => {
      await statement.catch(() => {});
    };
    for (const orgId of orgIds) {
      await clean(direct`delete from app.support_request_messages where org_id = ${orgId}::uuid`);
      await clean(direct`delete from app.support_requests where org_id = ${orgId}::uuid`);
      await clean(direct`delete from app.community_keys where org_id = ${orgId}::uuid`);
      await clean(direct`delete from app.organisation_keys where org_id = ${orgId}::uuid`);
      await clean(direct`delete from app.audit_events where org_id = ${orgId}::uuid`);
      await clean(direct`delete from platform.communities where organisation_id = ${orgId}::uuid`);
      await clean(direct`delete from platform.organisations where id = ${orgId}::uuid`);
    }
    if (userIds.length > 0) {
      await direct.unsafe("delete from identity.operator_events where user_id = any($1::uuid[])", [
        userIds,
      ]);
      for (const table of [
        "operator_grants",
        "passkey_credentials",
        "passkey_challenges",
        "sessions",
      ]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
          userIds,
        ]);
      }
    }
    if (challengeIds.length > 0) {
      await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
        challengeIds.filter((id) => id !== ""),
      ]);
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  describe("permissions", () => {
    it("gives the two permissions to platform_support and platform_admin only", () => {
      const holders = (permission: string) =>
        [...DEFAULT_OPS_PERMISSIONS.entries()]
          .filter(([, held]) => held.includes(permission))
          .map(([role]) => role)
          .sort();
      expect(holders("ops.support.view")).toEqual(["platform_admin", "platform_support"]);
      expect(holders("ops.support.answer")).toEqual(["platform_admin", "platform_support"]);
    });

    it("platform_security gets 403 on every one of the eight routes", async () => {
      for (const pattern of ALL_ROUTES) {
        const answer = await post(pattern, security, {});
        expect(answer.status, pattern).toBe(403);
        expect(answer.text).toBe("");
      }
    });

    it("platform_security cannot open a request, even with a body and an assertion", async () => {
      const scope = await newOrg("sec");
      const staff = await staffUser("sec");
      const created = await seed(scope, staff.userId);
      const answer = await post(`${P}/open`, security, {
        orgId: scope.orgId,
        requestId: created.id,
        assertion: unissuedAssertion(security),
      });
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
      expect(await operatorEvents("support_request_open", security.userId)).toEqual([]);
    });

    it("platform_support and platform_admin may list, find and ask for a challenge", async () => {
      for (const operator of [support, admin]) {
        expect((await post(`${P}/list`, operator, {})).status).toBe(200);
        expect((await post(`${P}/find`, operator, { reference: "SR-0000-0000-0000" })).status).toBe(
          200,
        );
        expect((await post(`${P}/options`, operator, {})).status).toBe(200);
      }
    });
  });

  describe("the switch", () => {
    it("answers 404 with an empty body on every route while off, before Origin, session and body", async () => {
      for (const pattern of ALL_ROUTES) {
        const badOrigin = await send(offRoutes, pattern, null, "not json", {
          origin: "https://elsewhere.example.test",
        });
        expect(badOrigin.status, pattern).toBe(404);
        expect(badOrigin.text).toBe("");
        const noSession = await send(offRoutes, pattern, null, {});
        expect(noSession.status, pattern).toBe(404);
        const withSession = await send(offRoutes, pattern, admin.token, {});
        expect(withSession.status, pattern).toBe(404);
      }
    });

    it("answers 403 for a bad Origin once the switch is on", async () => {
      for (const pattern of ALL_ROUTES) {
        const answer = await send(
          routes,
          pattern,
          admin.token,
          {},
          {
            origin: "https://elsewhere.example.test",
          },
        );
        expect(answer.status, pattern).toBe(403);
      }
    });

    it("GET /v1/ops/me carries supportRequests from the switch", async () => {
      const me = async (set: GateRoute[], token: string) => {
        const route = set.find((r) => r.method === "GET" && r.pattern === "/v1/ops/me");
        const response = await route!.handle(
          new Request("http://127.0.0.1/v1/ops/me", {
            headers: new Headers({
              "x-community-hub-hostname": OPS_HOSTNAME,
              cookie: `${COOKIE}=${token}`,
            }),
          }),
          { billing: "exempt", pattern: "/v1/ops/me" },
        );
        return (await response.json()) as unknown;
      };
      expect(await me(routes, support.token)).toEqual({
        roles: ["platform_support"],
        supportRequests: true,
      });
      expect(await me(offRoutes, support.token)).toEqual({
        roles: ["platform_support"],
        supportRequests: false,
      });
    });
  });

  describe("list and find", () => {
    it("pages 25 at a time through every organisation and community", async () => {
      const first = await newOrg("page-a");
      const second = await newOrg("page-b");
      const mine = new Set<string>();
      for (let i = 0; i < 26; i += 1) {
        const created = await seed(i % 2 === 0 ? first : second, newId(), {
          now: new Date(baseNow.getTime() + i * 1000),
        });
        mine.add(created.id);
      }
      const seen = new Set<string>();
      let cursor: string | undefined;
      let pages = 0;
      do {
        const answer = await post(`${P}/list`, support, cursor === undefined ? {} : { cursor });
        expect(answer.status).toBe(200);
        const parsed = opsSupportListResponse.parse(JSON.parse(answer.text));
        expect(parsed.requests.length).toBeLessThanOrEqual(25);
        if (pages === 0) {
          expect(parsed.requests).toHaveLength(25);
          expect(parsed.nextCursor).not.toBeNull();
        }
        for (const row of parsed.requests) {
          seen.add(row.id);
        }
        cursor = parsed.nextCursor ?? undefined;
        pages += 1;
      } while (cursor !== undefined && pages < 50);
      expect(pages).toBeGreaterThanOrEqual(2);
      for (const id of mine) {
        expect(seen.has(id)).toBe(true);
      }
    });

    it("shows names and slugs but no text, and filters by status", async () => {
      const scope = await newOrg("meta");
      const staff = await staffUser("meta");
      const created = await seed(scope, staff.userId);
      const answer = await post(`${P}/find`, support, { reference: created.reference });
      expect(answer.status).toBe(200);
      const parsed = opsSupportFindResponse.parse(JSON.parse(answer.text));
      expect(parsed.requests).toHaveLength(1);
      expect(parsed.requests[0]).toMatchObject({
        orgId: scope.orgId,
        communityId: scope.communityId,
        id: created.id,
        reference: created.reference,
        organisationName: ORG_NAME,
        communityName: COMMUNITY_NAME,
        status: "open",
      });
      expect(answer.text).not.toContain(SUBJECT);
      expect(answer.text).not.toContain(FIRST_MESSAGE);

      const answered = await post(`${P}/list`, support, { status: "answered" });
      expect(answered.status).toBe(200);
      expect(
        opsSupportListResponse.parse(JSON.parse(answered.text)).requests.map((r) => r.id),
      ).not.toContain(created.id);
    });

    it("counts requests by status across organisations: every status present, zero included, and no row data", async () => {
      const read = async () => {
        const answer = await post(`${P}/counts`, support, {});
        expect(answer.status).toBe(200);
        expect(answer.cacheControl).toBe("private, no-store");
        expect(Object.keys(JSON.parse(answer.text) as object)).toEqual(["counts"]);
        const { counts } = opsSupportCountsResponse.parse(JSON.parse(answer.text));
        expect(Object.keys(counts).sort()).toEqual(["answered", "closed", "open"]);
        expect(answer.text).not.toContain(SUBJECT);
        expect(answer.text).not.toContain(ORG_NAME);
        return counts;
      };
      const before = await read();
      const first = await newOrg("count-a");
      const second = await newOrg("count-b");
      const staff = await staffUser("count");
      await seed(first, staff.userId);
      await seed(first, staff.userId);
      await seed(second, staff.userId);
      const after = await read();
      expect(after.open - before.open).toBe(3);
      expect(after.answered).toBe(before.answered);
      expect(after.closed).toBe(before.closed);
      expect((await post(`${P}/counts`, admin, {})).status).toBe(200);
      expect((await post(`${P}/counts`, support, { status: "open" })).status).toBe(400);
    });

    it("finds a reference held by two organisations in both, whatever the case and spacing", async () => {
      const a = await newOrg("dup-a");
      const b = await newOrg("dup-b");
      const same = (length: number) => new Uint8Array(length).fill(9);
      const one = await seed(a, newId(), { random: same });
      const two = await seed(b, newId(), { random: same });
      expect(one.reference).toBe(two.reference);
      const answer = await post(`${P}/find`, support, {
        reference: one.reference.toLowerCase().replaceAll("-", " "),
      });
      expect(answer.status).toBe(200);
      const parsed = opsSupportFindResponse.parse(JSON.parse(answer.text));
      expect(parsed.requests.map((r) => r.orgId).sort()).toEqual([a.orgId, b.orgId].sort());
    });

    it("refuses a malformed status, cursor and reference with 400", async () => {
      expect((await post(`${P}/list`, support, { status: "nope" })).status).toBe(400);
      expect((await post(`${P}/list`, support, { cursor: "!!!" })).status).toBe(400);
      expect((await post(`${P}/find`, support, { reference: "SR-12" })).status).toBe(400);
      expect((await post(`${P}/find`, support, { reference: "x", extra: 1 })).status).toBe(400);
    });
  });

  describe("open", () => {
    it("opens a request: the text, one operator event, one tenant audit row, and no text anywhere else", async () => {
      const scope = await newOrg("open");
      const staff = await staffUser("open");
      const created = await seed(scope, staff.userId);
      const answer = await openAs(support, scope, created.id);
      expect(answer.status).toBe(200);
      const parsed = opsSupportOpenResponse.parse(JSON.parse(answer.text));
      expect(parsed.request).toMatchObject({
        orgId: scope.orgId,
        communityId: scope.communityId,
        id: created.id,
        reference: created.reference,
        organisationName: ORG_NAME,
        communityName: COMMUNITY_NAME,
        subject: SUBJECT,
        subjectRemoved: null,
        status: "open",
        closedAt: null,
      });
      expect(parsed.messages).toHaveLength(1);
      expect(parsed.messages[0]).toMatchObject({
        author: "staff",
        body: FIRST_MESSAGE,
        removed: null,
      });
      // No operator or staff user id anywhere in the answer.
      expect(answer.text).not.toContain(staff.userId);
      expect(answer.text).not.toContain(support.userId);

      const events = await operatorEvents("support_request_open", support.userId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        target_organisation_id: scope.orgId,
        target_community_id: scope.communityId,
        ticket_reference: created.reference,
      });
      const opened = (await auditRows(scope.orgId)).filter(
        (row) => row.action === "support.request.opened_by_support",
      );
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatchObject({
        actor_kind: "support",
        actor_id: support.userId,
        target_ids: [scope.orgId, scope.communityId, created.id],
      });
      await expectNoPersonalText(scope);
    });

    it("finds a request in the organisation's second community and reads it in that community's scope", async () => {
      const first = await newOrg("two");
      const second = await newCommunityIn(first.orgId, "two");
      const staff = await staffUser("two");
      const created = await seed(second, staff.userId);
      const answer = await openAs(admin, first, created.id);
      expect(answer.status).toBe(200);
      const parsed = opsSupportOpenResponse.parse(JSON.parse(answer.text));
      expect(parsed.request.communityId).toBe(second.communityId);
      const events = await operatorEvents("support_request_open", admin.userId);
      expect(events.at(-1)).toMatchObject({ target_community_id: second.communityId });
    });

    it("answers 404 for a request id paired with another organisation's id, and writes no operator event", async () => {
      const mine = await newOrg("cross-a");
      const other = await newOrg("cross-b");
      const staff = await staffUser("cross");
      const created = await seed(mine, staff.userId);
      const before = await operatorEvents("support_request_open", support.userId);
      const answer = await post(`${P}/open`, support, {
        orgId: other.orgId,
        requestId: created.id,
        assertion: await fresh(support),
      });
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      expect(await operatorEvents("support_request_open", support.userId)).toHaveLength(
        before.length,
      );
      expect(await supportAuditRows(other.orgId)).toEqual([]);
      // An unknown request and an unknown organisation answer the same.
      const unknown = await post(`${P}/open`, support, {
        orgId: mine.orgId,
        requestId: newId(),
        assertion: await fresh(support),
      });
      expect(unknown.status).toBe(404);
      expect(unknown.text).toBe("");
      const noOrg = await post(`${P}/open`, support, {
        orgId: newId(),
        requestId: created.id,
        assertion: await fresh(support),
      });
      expect(noOrg.status).toBe(404);
      expect(noOrg.text).toBe("");
    });

    it("without a valid assertion is 403 fresh_required, with no operator event, no audit row and no text", async () => {
      const scope = await newOrg("noauth");
      const staff = await staffUser("noauth");
      const created = await seed(scope, staff.userId);
      const answer = await post(`${P}/open`, support, {
        orgId: scope.orgId,
        requestId: created.id,
        assertion: unissuedAssertion(support),
      });
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      expect(answer.text).not.toContain(SUBJECT);
      expect(
        (await operatorEvents("support_request_open", support.userId)).filter(
          (e) => e.target_community_id === scope.communityId,
        ),
      ).toEqual([]);
      expect(await supportAuditRows(scope.orgId)).toEqual([]);
    });

    it("returns 500 and no text when the tenant audit row cannot be written", async () => {
      const scope = await newOrg("auditfail");
      const staff = await staffUser("auditfail");
      const created = await seed(scope, staff.userId);
      await failAuditFor("support.request.opened_by_support");
      const answer = await openAs(support, scope, created.id);
      expect(answer.status).toBe(500);
      expect(answer.text).not.toContain(SUBJECT);
      expect(answer.text).not.toContain(FIRST_MESSAGE);
      expect(JSON.stringify(logged)).not.toContain(SEAM_TEXT);
      expect(
        (await auditRows(scope.orgId)).filter(
          (r) => r.action === "support.request.opened_by_support",
        ),
      ).toEqual([]);
    });

    it("returns 500 with nothing read when the operator event cannot be written", async () => {
      const scope = await newOrg("eventfail");
      const staff = await staffUser("eventfail");
      const created = await seed(scope, staff.userId);
      await failEventsFor("support_request_open");
      const answer = await openAs(support, scope, created.id);
      expect(answer.status).toBe(500);
      expect(answer.text).not.toContain(SUBJECT);
      expect(await supportAuditRows(scope.orgId)).toEqual([]);
    });
  });

  describe("answer", () => {
    it("sets answered, writes both records, sends one reference-only email, and a thread read shows it", async () => {
      const scope = await newOrg("answer");
      const staff = await staffUser("answer");
      const created = await seed(scope, staff.userId);
      const answer = await answerAs(support, scope, created.id, `  ${ANSWER}\r\nline two  `);
      expect(answer.status).toBe(201);
      const parsed = opsSupportAnswerResponse.parse(JSON.parse(answer.text));
      expect(await statusOf(scope.orgId, created.id)).toBe("answered");

      const events = await operatorEvents("support_request_answer", support.userId);
      expect(events.at(-1)).toMatchObject({
        target_organisation_id: scope.orgId,
        target_community_id: scope.communityId,
        ticket_reference: created.reference,
      });
      const rows = await messageRows(scope.orgId, created.id);
      expect(rows.map((r) => r.author_kind)).toEqual(["staff", "operator"]);
      expect(rows[1]?.id).toBe(parsed.id);
      const audit = (await auditRows(scope.orgId)).filter(
        (r) => r.action === "support.request.answered",
      );
      expect(audit).toEqual([
        expect.objectContaining({
          actor_kind: "support",
          actor_id: support.userId,
          target_ids: [scope.orgId, scope.communityId, created.id],
        }),
      ]);

      // Exactly one email, to the sender, with the reference and nothing else.
      expect(mailed).toEqual([{ to: staff.email, reference: created.reference, kind: "answered" }]);

      // The text round-trips with the line break stored as "\n" and the ends trimmed.
      const opened = opsSupportOpenResponse.parse(
        JSON.parse((await openAs(admin, scope, created.id)).text),
      );
      expect(opened.request.status).toBe("answered");
      expect(opened.messages.map((m) => m.author)).toEqual(["staff", "support"]);
      expect(opened.messages[1]?.body).toBe(`${ANSWER}\nline two`);
      await expectNoPersonalText(scope);
    });

    it("still answers 201 when the mail adapter throws, and logs the kind only", async () => {
      const scope = await newOrg("mailfail");
      const staff = await staffUser("mailfail");
      const created = await seed(scope, staff.userId);
      failMail = true;
      const answer = await answerAs(support, scope, created.id, ANSWER);
      expect(answer.status).toBe(201);
      expect(await statusOf(scope.orgId, created.id)).toBe("answered");
      expect(mailed).toEqual([]);
      const lines = logged.filter((l) => l.includes("mail"));
      expect(lines).toEqual(["ops_support_mail_failed:answered"]);
      expect(JSON.stringify(logged)).not.toContain(SEAM_TEXT);
    });

    it("accepts 5,000 code points counted as code points, and refuses 5,001, a control character and an empty message", async () => {
      const scope = await newOrg("caps");
      const staff = await staffUser("caps");
      const created = await seed(scope, staff.userId);
      const astral = "\u{1F600}".repeat(5000);
      expect((await answerAs(support, scope, created.id, astral)).status).toBe(201);
      for (const message of ["\u{1F600}".repeat(5001), "bad\u0007bell", "   "]) {
        expect((await answerAs(support, scope, created.id, message)).status).toBe(400);
      }
    });

    it("answers 409 request_closed on a closed request, keeps the attempt's event and writes no message", async () => {
      const scope = await newOrg("closed");
      const staff = await staffUser("closed");
      const created = await seed(scope, staff.userId);
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, (tx) =>
          closeRequest(
            tx,
            {
              orgId: scope.orgId,
              communityId: scope.communityId,
              userId: staff.userId,
              kms,
              keyArn: KEY_ARN,
              now: baseNow,
            },
            { requestId: created.id },
          ),
        ),
      );
      const eventsBefore = await operatorEvents("support_request_answer", support.userId);
      const auditBefore = (await auditRows(scope.orgId)).length;
      const answer = await answerAs(support, scope, created.id, ANSWER);
      expect(answer.status).toBe(409);
      expect(JSON.parse(answer.text)).toEqual({ code: "request_closed" });
      expect(await operatorEvents("support_request_answer", support.userId)).toHaveLength(
        eventsBefore.length + 1,
      );
      expect(await messageRows(scope.orgId, created.id)).toHaveLength(1);
      expect(await statusOf(scope.orgId, created.id)).toBe("closed");
      expect((await auditRows(scope.orgId)).length).toBe(auditBefore);
      expect(mailed).toEqual([]);
    });

    it("without a valid assertion is 403 fresh_required and nothing is written", async () => {
      const scope = await newOrg("answer-noauth");
      const staff = await staffUser("answer-noauth");
      const created = await seed(scope, staff.userId);
      const eventsBefore = await operatorEvents("support_request_answer", support.userId);
      const answer = await post(`${P}/answer`, support, {
        orgId: scope.orgId,
        requestId: created.id,
        message: ANSWER,
        assertion: unissuedAssertion(support),
      });
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      expect(await operatorEvents("support_request_answer", support.userId)).toHaveLength(
        eventsBefore.length,
      );
      expect(await messageRows(scope.orgId, created.id)).toHaveLength(1);
      expect(await statusOf(scope.orgId, created.id)).toBe("open");
      expect(mailed).toEqual([]);
    });

    it("changes nothing and sends nothing when the operator event cannot be written", async () => {
      const scope = await newOrg("answer-eventfail");
      const staff = await staffUser("answer-eventfail");
      const created = await seed(scope, staff.userId);
      await failEventsFor("support_request_answer");
      const answer = await answerAs(support, scope, created.id, ANSWER);
      expect(answer.status).toBe(500);
      expect(await messageRows(scope.orgId, created.id)).toHaveLength(1);
      expect(await statusOf(scope.orgId, created.id)).toBe("open");
      expect(mailed).toEqual([]);
    });
  });

  describe("close", () => {
    it("closes once, audits once, answers 204 again for a closed request, and sends no email", async () => {
      const scope = await newOrg("close");
      const staff = await staffUser("close");
      const created = await seed(scope, staff.userId);
      const closeAs = async () =>
        post(`${P}/close`, support, {
          orgId: scope.orgId,
          requestId: created.id,
          assertion: await fresh(support),
        });
      const first = await closeAs();
      expect(first.status).toBe(204);
      expect(first.text).toBe("");
      expect(await statusOf(scope.orgId, created.id)).toBe("closed");
      const second = await closeAs();
      expect(second.status).toBe(204);
      const closedRows = (await auditRows(scope.orgId)).filter(
        (r) => r.action === "support.request.closed",
      );
      expect(closedRows).toEqual([
        expect.objectContaining({ actor_kind: "support", actor_id: support.userId }),
      ]);
      const events = await operatorEvents("support_request_close", support.userId);
      expect(events.filter((e) => e.target_community_id === scope.communityId)).toHaveLength(2);
      expect(events.at(-1)).toMatchObject({ ticket_reference: created.reference });
      expect(mailed).toEqual([]);
    });

    it("without a valid assertion is 403 fresh_required and nothing is written", async () => {
      const scope = await newOrg("close-noauth");
      const staff = await staffUser("close-noauth");
      const created = await seed(scope, staff.userId);
      const answer = await post(`${P}/close`, support, {
        orgId: scope.orgId,
        requestId: created.id,
        assertion: unissuedAssertion(support),
      });
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      expect(await statusOf(scope.orgId, created.id)).toBe("open");
      expect(
        (await operatorEvents("support_request_close", support.userId)).filter(
          (e) => e.target_community_id === scope.communityId,
        ),
      ).toEqual([]);
    });
  });

  describe("remove text", () => {
    it("purges the subject and a message once, audits each once, and answers 204 with no new row the second time", async () => {
      const scope = await newOrg("remove");
      const staff = await staffUser("remove");
      const created = await seed(scope, staff.userId);
      const [firstMessage] = await messageRows(scope.orgId, created.id);
      // Removing text needs the request opened first, by this operator.
      expect((await openAs(support, scope, created.id)).status).toBe(200);
      const removeAs = async (target: unknown) =>
        post(`${P}/remove-text`, support, {
          orgId: scope.orgId,
          requestId: created.id,
          target,
          assertion: await fresh(support),
        });

      const subject = await removeAs({ kind: "subject" });
      expect(subject.status).toBe(204);
      expect(subject.text).toBe("");
      const message = await removeAs({ kind: "message", messageId: firstMessage?.id });
      expect(message.status).toBe(204);
      const removedRows = (await auditRows(scope.orgId)).filter(
        (r) => r.action === "support.text.removed",
      );
      expect(removedRows).toHaveLength(2);
      expect(removedRows[0]).toMatchObject({ actor_kind: "support", actor_id: support.userId });

      const again = await removeAs({ kind: "subject" });
      const againMessage = await removeAs({ kind: "message", messageId: firstMessage?.id });
      expect(again.status).toBe(204);
      expect(againMessage.status).toBe(204);
      expect(
        (await auditRows(scope.orgId)).filter((r) => r.action === "support.text.removed"),
      ).toHaveLength(2);
      // Each attempt still left its operator event.
      const events = await operatorEvents("support_text_remove", support.userId);
      expect(events.filter((e) => e.target_community_id === scope.communityId)).toHaveLength(4);

      const [stored] = await messageRows(scope.orgId, created.id);
      expect(stored?.body).toBeNull();
      expect(stored?.removed_by_kind).toBe("operator");
      const opened = opsSupportOpenResponse.parse(
        JSON.parse((await openAs(support, scope, created.id)).text),
      );
      expect(opened.request.subject).toBeNull();
      expect(opened.request.subjectRemoved?.by).toBe("support");
      expect(opened.messages[0]?.body).toBeNull();
      expect(opened.messages[0]?.removed?.by).toBe("support");
    });

    it("answers 404 for a message of another request in the same community and writes no tenant row", async () => {
      const scope = await newOrg("remove-cross");
      const staff = await staffUser("remove-cross");
      const one = await seed(scope, staff.userId);
      const two = await seed(scope, staff.userId);
      const [otherMessage] = await messageRows(scope.orgId, two.id);
      expect((await openAs(support, scope, one.id)).status).toBe(200);
      const answer = await post(`${P}/remove-text`, support, {
        orgId: scope.orgId,
        requestId: one.id,
        target: { kind: "message", messageId: otherMessage?.id },
        assertion: await fresh(support),
      });
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
      const [untouched] = await messageRows(scope.orgId, two.id);
      expect(untouched?.body).not.toBeNull();
      expect(untouched?.removed_at).toBeNull();
      expect(
        (await auditRows(scope.orgId)).filter((r) => r.action === "support.text.removed"),
      ).toEqual([]);
    });

    it("without a valid assertion is 403 fresh_required and the text stays", async () => {
      const scope = await newOrg("remove-noauth");
      const staff = await staffUser("remove-noauth");
      const created = await seed(scope, staff.userId);
      const answer = await post(`${P}/remove-text`, support, {
        orgId: scope.orgId,
        requestId: created.id,
        target: { kind: "subject" },
        assertion: unissuedAssertion(support),
      });
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      const opened = opsSupportOpenResponse.parse(
        JSON.parse((await openAs(support, scope, created.id)).text),
      );
      expect(opened.request.subject).toBe(SUBJECT);
      expect(
        (await operatorEvents("support_text_remove", support.userId)).filter(
          (e) => e.target_community_id === scope.communityId,
        ),
      ).toEqual([]);
    });

    describe("needs the request opened by this operator", () => {
      const removeSubject = async (operator: Operator, scope: Scope, requestId: string) =>
        post(`${P}/remove-text`, operator, {
          orgId: scope.orgId,
          requestId,
          target: { kind: "subject" },
          assertion: await fresh(operator),
        });

      async function expectRefused(answer: Answer, scope: Scope, requestId: string, by: Operator) {
        expect(answer.status).toBe(403);
        expect(JSON.parse(answer.text)).toEqual({ code: "not_opened" });
        // Nothing written: no remove event, no tenant audit row, the subject still stored.
        expect(
          (await operatorEvents("support_text_remove", by.userId)).filter(
            (e) => e.target_community_id === scope.communityId,
          ),
        ).toEqual([]);
        expect(
          (await auditRows(scope.orgId)).filter((r) => r.action === "support.text.removed"),
        ).toEqual([]);
        const [row] = await direct<{ subject_removed_at: Date | null }[]>`
          select subject_removed_at from app.support_requests where id = ${requestId}::uuid`;
        expect(row?.subject_removed_at).toBeNull();
      }

      it("is 403 not_opened when the operator never opened the request", async () => {
        const scope = await newOrg("remove-unopened");
        const staff = await staffUser("remove-unopened");
        const created = await seed(scope, staff.userId);
        await expectRefused(
          await removeSubject(support, scope, created.id),
          scope,
          created.id,
          support,
        );
      });

      it("does not count another operator's open", async () => {
        const scope = await newOrg("remove-other-open");
        const staff = await staffUser("remove-other-open");
        const created = await seed(scope, staff.userId);
        expect((await openAs(admin, scope, created.id)).status).toBe(200);
        await expectRefused(
          await removeSubject(support, scope, created.id),
          scope,
          created.id,
          support,
        );
      });

      it("does not count this operator's open of a different request", async () => {
        const scope = await newOrg("remove-other-request");
        const staff = await staffUser("remove-other-request");
        const opened = await seed(scope, staff.userId);
        const other = await seed(scope, staff.userId);
        expect((await openAs(support, scope, opened.id)).status).toBe(200);
        await expectRefused(
          await removeSubject(support, scope, other.id),
          scope,
          other.id,
          support,
        );
      });

      it("works once this operator has opened the request", async () => {
        const scope = await newOrg("remove-opened");
        const staff = await staffUser("remove-opened");
        const created = await seed(scope, staff.userId);
        expect((await openAs(support, scope, created.id)).status).toBe(200);
        expect((await removeSubject(support, scope, created.id)).status).toBe(204);
      });
    });

    it("refuses a body that names a community or has an unknown field", async () => {
      const scope = await newOrg("strict");
      const staff = await staffUser("strict");
      const created = await seed(scope, staff.userId);
      const answer = await post(`${P}/open`, support, {
        orgId: scope.orgId,
        requestId: created.id,
        communityId: scope.communityId,
        assertion: await fresh(support),
      });
      expect(answer.status).toBe(400);
    });
  });
});
