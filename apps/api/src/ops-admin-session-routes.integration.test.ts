import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StripeBilling } from "@community-hub/billing";
import { opsPasskeyAuthenticateOptionsResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createImplicitOrganisation, resolveOrCreateCommunity } from "@community-hub/tenancy";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  type OtpMail,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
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
const ADMIN_ORIGIN = "https://admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888877";
const COOKIE = "__Host-ops_at";
const TICKET = "ADM-7301";
const SEAM_TEXT = "test seam forced failure";
const START = "/v1/ops/admin-sessions/start";
const OPTIONS = "/v1/ops/admin-sessions/options";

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

describe("the ops admin session routes against Postgres", () => {
  const baseNow = new Date("2026-12-14T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let logged: string[] = [];
  let failAppCheckouts = 0;
  // The role map is read on every check. `strip` empties it after that many reads (null: never).
  let stripAfter: number | null = null;
  let reads = 0;
  const userIds: string[] = [];
  const challengeIds: string[] = [];
  const orgIds: string[] = [];
  const tag = newId().replaceAll("-", "").slice(-8);
  let admin: Operator;
  let support: Operator;
  let security: Operator;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    if (failAppCheckouts > 0) {
      failAppCheckouts -= 1;
      throw new Error(`app checkout failed: ${SEAM_TEXT}`);
    }
    return run(app as never);
  };

  function depsWith(): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      stripe: {} as unknown as StripeBilling,
      kms,
      keyArn: KEY_ARN,
      mail: new MemoryOtpMail(),
      now: () => baseNow,
      opsHostname: OPS_HOSTNAME,
      log: (message: string) => {
        logged.push(message);
      },
      adminOrigin: ADMIN_ORIGIN,
      get permissions() {
        reads += 1;
        return stripAfter !== null && reads > stripAfter ? new Map() : DEFAULT_OPS_PERMISSIONS;
      },
    };
  }

  function routeFor(pattern: string): GateRoute {
    const route = routes.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${pattern} is not registered`);
    }
    return route;
  }

  async function post(
    pattern: string,
    token: string | null,
    body: unknown,
    origin: string = OPS_ORIGIN,
  ): Promise<Answer> {
    const route = routeFor(pattern);
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": OPS_HOSTNAME,
      origin,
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
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
    };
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

  type Target = { organisationId: string; communityId: string };

  async function freshAssertion(
    operator: Operator,
    target: Target,
    ticketReference: string = TICKET,
  ): Promise<AssertionBody> {
    const answer = await post(OPTIONS, operator.token, { ...target, ticketReference });
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  async function start(operator: Operator, target: Target): Promise<Answer> {
    const assertion = await freshAssertion(operator, target);
    return post(START, operator.token, { ...target, ticketReference: TICKET, assertion });
  }

  async function seedOrganisation(
    label: string,
  ): Promise<{ organisationId: string; one: string; two: string }> {
    const suffix = newId().replaceAll("-", "").slice(-6);
    const slug = `as-${label}-${tag}-${suffix}`;
    const first = await createImplicitOrganisation(platform, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    orgIds.push(first.organisationId);
    const second = await resolveOrCreateCommunity(platform, {
      organisation: { existingId: first.organisationId },
      community: { id: newId(), name: "Second", slug: `${slug}-2`, typeKey: "church" },
    });
    if (!second.ok) {
      throw new Error("seed failed");
    }
    return {
      organisationId: first.organisationId,
      one: first.communityId,
      two: second.communityId,
    };
  }

  async function sessionRows(userId: string): Promise<
    {
      id: string;
      kind: string;
      revoked: boolean;
      support_org_id: string;
      support_community_id: string;
    }[]
  > {
    return direct`
      select id::text as id, kind, revoked_at is not null as revoked,
             support_org_id::text as support_org_id, support_community_id::text as support_community_id
      from identity.sessions where user_id = ${userId}::uuid and kind = 'support' order by id
    `;
  }

  async function eventsOf(organisationId: string): Promise<
    {
      user_id: string;
      action: string;
      ticket_reference: string | null;
      target_community_id: string | null;
      subject_key: string | null;
    }[]
  > {
    return direct`
      select user_id::text as user_id, action, ticket_reference,
             target_community_id::text as target_community_id, subject_key
      from identity.operator_events
      where target_organisation_id = ${organisationId}::uuid and action like 'admin_session_%'
      order by occurred_at, id
    `;
  }

  async function auditOf(scope: Scope): Promise<
    {
      action: string;
      actor_kind: string;
      actor_id: string | null;
      target_ids: string[];
      purpose: string;
    }[]
  > {
    return withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<
          {
            action: string;
            actor_kind: string;
            actor_id: string | null;
            target_ids: string[];
            purpose: string;
          }[]
        >`
          select action, actor_kind, actor_id::text as actor_id,
                 target_ids::text[] as target_ids, purpose
          from app.audit_events where action like 'support.session.%' order by seq
        `,
    );
  }

  async function dropSeam(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_as_fail_event on identity.operator_events");
    await direct.unsafe("drop function if exists identity.test_as_fail_event()");
  }

  async function failEventsFor(action: string): Promise<void> {
    await dropSeam();
    await direct.unsafe(`
      create function identity.test_as_fail_event() returns trigger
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
      create trigger test_as_fail_event
      before insert on identity.operator_events
      for each row execute function identity.test_as_fail_event()
    `);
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
    routes = opsRoutes(depsWith());
    admin = await newOperator("as-admin", "platform_admin");
    support = await newOperator("as-support", "platform_support");
    security = await newOperator("as-security", "platform_security");
  });

  beforeEach(() => {
    logged = [];
    failAppCheckouts = 0;
    stripAfter = null;
    reads = 0;
  });

  afterEach(async () => {
    await dropSeam();
  });

  afterAll(async () => {
    await dropSeam();
    await direct.unsafe("delete from identity.support_handoffs");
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
    for (const orgId of orgIds) {
      await direct`delete from platform.community_suspension_events where community_id in (select id from platform.communities where organisation_id = ${orgId}::uuid)`;
      await platform`delete from platform.communities where organisation_id = ${orgId}::uuid`;
      await platform`delete from platform.organisations where id = ${orgId}::uuid`;
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("starts a session: the event with the ticket, the session, the tenant audit row without it, then the code", async () => {
    const org = await seedOrganisation("happy");
    const answer = await start(support, {
      organisationId: org.organisationId,
      communityId: org.one,
    });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    const { handoffCode } = JSON.parse(answer.text) as { handoffCode: string };
    expect(handoffCode).toMatch(/^[A-Za-z0-9_-]{43}$/);

    expect(await eventsOf(org.organisationId)).toEqual([
      {
        user_id: support.userId,
        action: "admin_session_started",
        ticket_reference: TICKET,
        target_community_id: org.one,
        subject_key: null,
      },
    ]);
    const sessions = await sessionRows(support.userId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      kind: "support",
      revoked: false,
      support_org_id: org.organisationId,
      support_community_id: org.one,
    });
    const audit = await auditOf({ orgId: org.organisationId, communityId: org.one });
    expect(audit).toEqual([
      {
        action: "support.session.started",
        actor_kind: "support",
        actor_id: support.userId,
        target_ids: [org.one],
        purpose: "support.session.started",
      },
    ]);

    // The code is the one the session was made for, and works once.
    const claim = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: handoffCode,
      now: baseNow,
    });
    expect(claim).toMatchObject({ orgId: org.organisationId, communityId: org.one });
  });

  it("never puts the ticket in the tenant audit log", async () => {
    const org = await seedOrganisation("noticket");
    const answer = await start(admin, { organisationId: org.organisationId, communityId: org.one });
    expect(answer.status).toBe(200);
    const rows = await withAppTransaction(
      app,
      { orgId: org.organisationId, communityId: org.one },
      (tx) => tx<{ row: string }[]>`select a::text as row from app.audit_events a`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.row).not.toContain(TICKET);
    }
  });

  it("lets all three operator roles start", async () => {
    const org = await seedOrganisation("roles");
    for (const operator of [admin, support, security]) {
      const answer = await start(operator, {
        organisationId: org.organisationId,
        communityId: org.two,
      });
      expect(answer.status).toBe(200);
    }
  });

  it("answers 404 for a community of another organisation, and 409 for a closed one", async () => {
    const mine = await seedOrganisation("mine");
    const other = await seedOrganisation("other");
    const wrong = await start(support, {
      organisationId: mine.organisationId,
      communityId: other.one,
    });
    expect(wrong.status).toBe(404);
    expect(JSON.parse(wrong.text)).toEqual({ error: "community_not_found" });
    expect(await eventsOf(mine.organisationId)).toEqual([]);

    await direct`
      update platform.communities
      set suspended_at = ${baseNow.toISOString()}::timestamptz, suspended_reason = 'client_request'
      where id = ${mine.two}::uuid
    `;
    const closed = await start(support, {
      organisationId: mine.organisationId,
      communityId: mine.two,
    });
    expect(closed.status).toBe(409);
    expect(JSON.parse(closed.text)).toEqual({ error: "community_closed" });
    expect(await eventsOf(mine.organisationId)).toEqual([]);
  });

  it("refuses with no assertion, with no session, from another origin, and writes nothing", async () => {
    const org = await seedOrganisation("refuse");
    const target = { organisationId: org.organisationId, communityId: org.one };
    expect((await post(START, support.token, { ...target, ticketReference: TICKET })).status).toBe(
      400,
    );
    const assertion = await freshAssertion(support, target);
    const body = { ...target, ticketReference: TICKET, assertion };
    // A well-formed assertion that no challenge was issued for is refused by the passkey check.
    const forged = await post(START, support.token, {
      ...target,
      ticketReference: TICKET,
      assertion: { ...assertion, signature: Buffer.from("not a signature").toString("base64url") },
    });
    expect(forged.status).toBe(403);
    expect(JSON.parse(forged.text)).toEqual({ error: "fresh_required" });
    expect((await post(START, null, body)).status).toBe(401);
    expect((await post(START, support.token, body, "https://evil.example.test")).status).toBe(403);
    expect(await eventsOf(org.organisationId)).toEqual([]);
    expect(
      (await sessionRows(support.userId)).filter((r) => r.support_org_id === org.organisationId),
    ).toEqual([]);
  });

  it("refuses when the role is taken away between the checks", async () => {
    const org = await seedOrganisation("role");
    const target = { organisationId: org.organisationId, communityId: org.one };
    const assertion = await freshAssertion(support, target);
    reads = 0;
    stripAfter = 1;
    const answer = await post(START, support.token, {
      ...target,
      ticketReference: TICKET,
      assertion,
    });
    expect(answer.status).toBe(403);
    expect(await eventsOf(org.organisationId)).toEqual([]);
  });

  it("refuses an assertion whose challenge was issued for another community or ticket", async () => {
    const org = await seedOrganisation("bind");
    const target = { organisationId: org.organisationId, communityId: org.one };
    const forOther = await freshAssertion(support, { ...target, communityId: org.two });
    const wrongCommunity = await post(START, support.token, {
      ...target,
      ticketReference: TICKET,
      assertion: forOther,
    });
    expect(wrongCommunity.status).toBe(403);
    const forTicket = await freshAssertion(support, target, "OTHER-1");
    const wrongTicket = await post(START, support.token, {
      ...target,
      ticketReference: TICKET,
      assertion: forTicket,
    });
    expect(wrongTicket.status).toBe(403);
    expect(await eventsOf(org.organisationId)).toEqual([]);
  });

  it("answers 503 and makes nothing when the operator event cannot be written", async () => {
    const org = await seedOrganisation("event");
    await failEventsFor("admin_session_started");
    const answer = await start(support, {
      organisationId: org.organisationId,
      communityId: org.one,
    });
    expect(answer.status).toBe(503);
    await dropSeam();
    expect(
      (await sessionRows(support.userId)).filter((r) => r.support_org_id === org.organisationId),
    ).toEqual([]);
    expect(await auditOf({ orgId: org.organisationId, communityId: org.one })).toEqual([]);
  });

  it("ends the session and answers 500 incomplete when the tenant audit row cannot be written", async () => {
    const org = await seedOrganisation("audit");
    const target = { organisationId: org.organisationId, communityId: org.one };
    const assertion = await freshAssertion(support, target);
    failAppCheckouts = 1;
    const answer = await post(START, support.token, {
      ...target,
      ticketReference: TICKET,
      assertion,
    });
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.text)).toEqual({ error: "incomplete" });
    const mine = (await sessionRows(support.userId)).filter(
      (r) => r.support_org_id === org.organisationId,
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]?.revoked).toBe(true);
    const events = await eventsOf(org.organisationId);
    expect(events.map((e) => [e.action, e.subject_key])).toEqual([
      ["admin_session_started", null],
      ["admin_session_ended", "incomplete"],
    ]);
    expect(events[1]?.ticket_reference).toBeNull();
  });

  it("records an incomplete end when the session cannot be created after the started event", async () => {
    const org = await seedOrganisation("nosession");
    const target = { organisationId: org.organisationId, communityId: org.one };
    await direct.unsafe("drop trigger if exists test_as_fail_session on identity.sessions");
    await direct.unsafe("drop function if exists identity.test_as_fail_session()");
    await direct.unsafe(`
      create function identity.test_as_fail_session() returns trigger
      language plpgsql security definer as $$
      begin
        if new.kind = 'support' and new.support_org_id = '${org.organisationId}'::uuid then
          raise exception '${SEAM_TEXT}';
        end if;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_as_fail_session
      before insert on identity.sessions
      for each row execute function identity.test_as_fail_session()
    `);
    try {
      const answer = await start(support, target);
      expect(answer.status).toBe(500);
    } finally {
      await direct.unsafe("drop trigger if exists test_as_fail_session on identity.sessions");
      await direct.unsafe("drop function if exists identity.test_as_fail_session()");
    }
    const events = await eventsOf(org.organisationId);
    expect(events.map((e) => [e.action, e.subject_key])).toEqual([
      ["admin_session_started", null],
      ["admin_session_ended", "incomplete"],
    ]);
  });

  it("lists and ends only the operator's own sessions", async () => {
    const org = await seedOrganisation("own");
    const target = { organisationId: org.organisationId, communityId: org.one };
    expect((await start(support, target)).status).toBe(200);
    const mine = await post("/v1/ops/admin-sessions/list", support.token, {});
    const listed = JSON.parse(mine.text) as {
      sessions: { sessionId: string; organisationId: string; communityId: string }[];
    };
    const ours = listed.sessions.filter((s) => s.organisationId === org.organisationId);
    expect(ours).toHaveLength(1);

    const theirs = await post("/v1/ops/admin-sessions/list", admin.token, {});
    expect(
      (JSON.parse(theirs.text) as { sessions: { organisationId: string }[] }).sessions.filter(
        (s) => s.organisationId === org.organisationId,
      ),
    ).toEqual([]);

    const sessionId = ours[0]!.sessionId;
    const refused = await post("/v1/ops/admin-sessions/end", admin.token, { sessionId });
    expect(refused.status).toBe(404);
    expect((await sessionRows(support.userId)).find((r) => r.id === sessionId)?.revoked).toBe(
      false,
    );

    const ended = await post("/v1/ops/admin-sessions/end", support.token, { sessionId });
    expect(ended.status).toBe(204);
    expect((await sessionRows(support.userId)).find((r) => r.id === sessionId)?.revoked).toBe(true);
    const events = await eventsOf(org.organisationId);
    expect(events.map((e) => [e.action, e.subject_key])).toEqual([
      ["admin_session_started", null],
      ["admin_session_ended", "ops_ended"],
    ]);
    const audit = await auditOf({ orgId: org.organisationId, communityId: org.one });
    expect(audit.map((r) => [r.action, r.actor_kind, r.actor_id])).toEqual([
      ["support.session.started", "support", support.userId],
      ["support.session.ended", "support", support.userId],
    ]);
  });
});
