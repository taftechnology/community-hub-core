import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  opsAuditEventsResponse,
  opsOperatorErrorResponse,
  opsOperatorFindResponse,
  opsOperatorGrantResponse,
  opsOperatorsListResponse,
  opsOperatorRecoverResponse,
  opsPasskeyAuthenticateOptionsResponse,
} from "@community-hub/contracts/ops";
import type { SendEmailCommand } from "@aws-sdk/client-sesv2";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
} from "@community-hub/db/plaintext";
import { findOrCreateUserByEmail, findUserByEmail, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { createSesOperatorEnrolmentLink } from "./mail/ses-operator-enrolment-link.js";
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

const OPTIONS = "/v1/ops/operators/options";
const GRANT = "/v1/ops/operators/grant";
const REVOKE = "/v1/ops/operators/revoke";
const RECOVER = "/v1/ops/operators/recover";
const ROLES = "/v1/ops/operators/roles";
const LINK = "/v1/ops/operators/enrolment-link";
const WRITES = [GRANT, REVOKE, RECOVER, ROLES, LINK] as const;
const LIST = "/v1/ops/operators/list";
const FIND = "/v1/ops/operators/find";
const AUDIT = "/v1/ops/audit/events";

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

function roleUrl(runtime: Runtime, role: "app" | "identity"): string {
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

// The OTP mail the enrolment start sends, kept so the test can finish an enrolment.
class MemoryOtpMail implements OtpMail {
  readonly sent: { to: string; code: string }[] = [];
  send(input: { to: string; code: string }): Promise<void> {
    this.sent.push(input);
    return Promise.resolve();
  }
}

type Credential = { id: Uint8Array; signer: Signer };
type Operator = { userId: string; token: string; credential: Credential };
type Answer = {
  status: number;
  text: string;
  cacheControl: string | null;
  setCookie: string | null;
};
type RoleKey = "platform_admin" | "platform_support" | "platform_security";

describe("the ops operator write routes (options, grant, revoke, recover) against Postgres", () => {
  const baseNow = new Date("2026-12-08T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let strictRoutes: GateRoute[];
  const mail = new MemoryOtpMail();
  // The enrolment link goes through the real SES adapter, with a fake client that keeps the emails.
  const sesCommands: SendEmailCommand[] = [];
  let sesFails = false;
  const enrolmentLinkMail = createSesOperatorEnrolmentLink({
    client: () => ({
      send: async (command: SendEmailCommand) => {
        if (sesFails) {
          throw new Error("ses down");
        }
        sesCommands.push(command);
        return {};
      },
    }),
    from: "no-reply@mail.example.test",
    configurationSet: "community-hub-test",
    opsOrigin: OPS_ORIGIN,
  });
  // Every log line of the whole suite, and every secret-like value the suite put through a route.
  const everyLog: string[] = [];
  const everyCacheControl: (string | null)[] = [];
  const secrets: string[] = [];
  const challengeIds: string[] = [];
  const userIds = new Set<string>();
  // The address each seeded user was made with, so a test can name it in a grant.
  const addresses = new Map<string, string>();
  const tag = newId().replaceAll("-", "").slice(-8);
  const ticket = `OPS-${tag}`.slice(0, 32);
  let logged: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    return run(app as never);
  };

  function depsWith(permissions?: ReadonlyMap<string, readonly string[]>): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      kms,
      keyArn: KEY_ARN,
      mail,
      enrolmentLinkMail,
      now: () => baseNow,
      opsHostname: OPS_HOSTNAME,
      permissions,
      log: (message: string) => {
        logged.push(message);
        everyLog.push(message);
      },
    };
  }

  function routeFor(set: GateRoute[], method: string, pattern: string): GateRoute {
    const route = set.find((r) => r.method === method && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${method} ${pattern} is not registered`);
    }
    return route;
  }

  async function send(
    set: GateRoute[],
    method: "GET" | "POST",
    pattern: string,
    init: {
      token?: string | null;
      body?: unknown;
      origin?: string | null;
      headers?: Record<string, string>;
    },
  ): Promise<Answer> {
    const route = routeFor(set, method, pattern);
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": OPS_HOSTNAME,
    });
    if (init.origin !== null) {
      headers.set("origin", init.origin ?? OPS_ORIGIN);
    }
    if (init.token !== null && init.token !== undefined) {
      headers.set("cookie", `${COOKIE}=${init.token}`);
    }
    for (const [name, value] of Object.entries(init.headers ?? {})) {
      headers.set(name, value);
    }
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method,
      headers,
      ...(method === "POST" ? { body: JSON.stringify(init.body ?? {}) } : {}),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    const answer: Answer = {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
      setCookie: response.headers.get("set-cookie"),
    };
    everyCacheControl.push(answer.cacheControl);
    return answer;
  }

  const post = (pattern: string, token: string | null, body: unknown, set = routes) =>
    send(set, "POST", pattern, { token, body });

  async function seedOperator(
    label: string,
    roleKeys: RoleKey[],
    options: { activated?: boolean } = {},
  ): Promise<Operator> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.add(userId);
    addresses.set(userId, email);
    const hour = 3_600_000;
    const activated = options.activated ?? true;
    for (const roleKey of roleKeys) {
      await direct`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at,
          enrolment_expires_at, activated_at, revoked_at
        ) values (
          ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
          ${new Date(baseNow.getTime() - 2 * hour)},
          ${new Date(baseNow.getTime() + (activated ? -hour : 12 * hour))},
          ${activated ? new Date(baseNow.getTime() - hour) : null}, ${null}
        )
      `;
    }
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

  async function seedUser(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@people.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.add(userId);
    addresses.set(userId, email);
    return { userId, email };
  }

  async function freshAssertion(operator: Operator): Promise<AssertionBody> {
    const answer = await post(OPTIONS, operator.token, {});
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  // A real challenge answered with a signature that does not verify.
  async function wrongAssertion(operator: Operator): Promise<AssertionBody> {
    const good = await freshAssertion(operator);
    const sig = Buffer.from(good.signature, "base64url");
    sig[sig.length - 1] = (sig[sig.length - 1] ?? 0) ^ 0xff;
    return { ...good, signature: b64(new Uint8Array(sig)) };
  }

  async function grant(
    operator: Operator,
    email: string,
    roleKeys: RoleKey[],
    set = routes,
  ): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(
      GRANT,
      operator.token,
      { email, roleKeys, ticketReference: ticket, assertion },
      set,
    );
  }

  async function revoke(operator: Operator, userId: string): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(REVOKE, operator.token, { userId, ticketReference: ticket, assertion });
  }

  async function changeRoles(
    operator: Operator,
    userId: string,
    roleKeys: RoleKey[],
  ): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(ROLES, operator.token, { userId, roleKeys, ticketReference: ticket, assertion });
  }

  async function recover(
    operator: Operator,
    userId: string,
    roleKeys: RoleKey[],
    set = routes,
  ): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(
      RECOVER,
      operator.token,
      { userId, roleKeys, ticketReference: ticket, assertion },
      set,
    );
  }

  function remember(answer: Answer): { enrolmentCode: string } {
    const parsed = JSON.parse(answer.text) as { enrolmentCode: string; userId?: string };
    secrets.push(parsed.enrolmentCode);
    if (parsed.userId !== undefined) {
      userIds.add(parsed.userId);
    }
    return parsed;
  }

  async function waitUntil(done: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !done(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(done()).toBe(true);
  }

  async function userCount(): Promise<number> {
    const [row] = await direct<{ n: number }[]>`select count(*)::int as n from identity.users`;
    return row?.n ?? 0;
  }

  async function events(userId: string): Promise<
    {
      action: string;
      actor_user_id: string | null;
      ticket_reference: string | null;
    }[]
  > {
    return direct`
      select action, actor_user_id::text as actor_user_id, ticket_reference
      from identity.operator_events where user_id = ${userId}::uuid order by occurred_at, id
    `;
  }

  async function liveRoles(userId: string): Promise<{ role: string; activated: boolean }[]> {
    return direct`
      select role_key as role, activated_at is not null as activated
      from identity.operator_grants
      where user_id = ${userId}::uuid and revoked_at is null order by role_key
    `;
  }

  async function dropSeam(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_oo_fail_event on identity.operator_events");
    await direct.unsafe("drop function if exists identity.test_oo_fail_event()");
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
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;
    routes = opsRoutes(depsWith());
    // platform_admin also holds the recover permission here, so only the role check can refuse it.
    strictRoutes = opsRoutes(
      depsWith(
        new Map([
          ...DEFAULT_OPS_PERMISSIONS,
          [
            "platform_admin",
            [...(DEFAULT_OPS_PERMISSIONS.get("platform_admin") ?? []), "ops.operators.recover"],
          ],
        ]),
      ),
    );
  });

  // The roster is the whole database for D5, so every test starts from an empty one. Files run
  // one after another, and each file removes its own rows.
  beforeEach(async () => {
    logged = [];
    mail.sent.length = 0;
    await direct`delete from identity.operator_events`;
    await direct`delete from identity.operator_grants`;
  });

  afterEach(async () => {
    await dropSeam();
  });

  afterAll(async () => {
    await dropSeam();
    await direct`delete from identity.operator_events`;
    await direct`delete from identity.operator_grants`;
    if (userIds.size > 0) {
      const ids = [...userIds];
      for (const table of ["passkey_credentials", "passkey_challenges", "sessions"]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [ids]);
      }
    }
    if (challengeIds.length > 0) {
      await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
        challengeIds.filter((id) => id !== ""),
      ]);
    }
    await identity.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  describe("who may call", () => {
    it("platform_support gets an empty 403 on every operator write route", async () => {
      const support = await seedOperator("support", ["platform_support"]);
      // A body that would pass the shape check, so only the permission refuses it. The assertion is
      // another operator's: a route that got past the permission would answer fresh_required.
      const assertion = await freshAssertion(await seedOperator("admin", ["platform_admin"]));
      for (const pattern of [OPTIONS, ...WRITES]) {
        const answer = await post(pattern, support.token, {
          email: "someone@people.example.test",
          userId: newId(),
          roleKeys: ["platform_support"],
          ticketReference: ticket,
          assertion,
        });
        expect(answer.status).toBe(403);
        expect(answer.text).toBe("");
      }
    });

    it("a bad Origin gets 403 and no cookie gets 401, on every route", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      for (const pattern of [OPTIONS, ...WRITES]) {
        const foreign = await send(routes, "POST", pattern, {
          token: admin.token,
          body: {},
          origin: "https://evil.example.test",
        });
        expect(foreign.status).toBe(403);
        const missing = await send(routes, "POST", pattern, {
          token: admin.token,
          body: {},
          origin: null,
        });
        expect(missing.status).toBe(403);
        const noCookie = await post(pattern, null, {});
        expect(noCookie.status).toBe(401);
      }
    });

    it("a malformed body gets 400 before any passkey check", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const answer = await post(GRANT, admin.token, { email: "x@y.example.test", roleKeys: [] });
      expect(answer.status).toBe(400);
      expect(answer.text).toBe("");
    });

    it("options answers a challenge to platform_admin", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const answer = await post(OPTIONS, admin.token, {});
      expect(answer.status).toBe(200);
      opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
      expect(answer.cacheControl).toBe("no-store");
    });

    it("recover needs the platform_security role, not only the permission", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      // A wrong assertion: a route that passed the role check would answer fresh_required.
      const answer = await post(
        RECOVER,
        admin.token,
        {
          userId: target.userId,
          roleKeys: ["platform_support"],
          ticketReference: ticket,
          assertion: await wrongAssertion(admin),
        },
        strictRoutes,
      );
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
      expect((await liveRoles(target.userId)).every((g) => g.activated)).toBe(true);
    });

    it("recover by platform_admin is refused with the default map too", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      const answer = await recover(admin, target.userId, ["platform_support"]);
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
    });
  });

  describe("the check order", () => {
    it("a wrong assertion answers fresh_required for a plain user, an operator, the actor's own address and an unknown address, and changes nothing", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const operator = await seedOperator("operator", ["platform_support"]);
      const known = await seedUser("known");
      const unknownEmail = `unknown-${newId().slice(-8)}@people.example.test`;
      const addresses = [
        known.email,
        await emailOf(operator.userId),
        await emailOf(admin.userId),
        unknownEmail,
      ];
      const before = await userCount();

      for (const email of addresses) {
        const answer = await post(GRANT, admin.token, {
          email,
          roleKeys: ["platform_support"],
          ticketReference: ticket,
          assertion: await wrongAssertion(admin),
        });
        expect(answer.status).toBe(403);
        expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({
          error: "fresh_required",
        });
      }
      expect(await userCount()).toBe(before);
      expect(await findUserByEmail(identity, kms, KEY_ARN, { email: unknownEmail })).toBeNull();
      expect(await liveRoles(operator.userId)).toEqual([
        { role: "platform_support", activated: true },
      ]);
      expect(await liveRoles(admin.userId)).toEqual([{ role: "platform_admin", activated: true }]);
      expect(await liveRoles(known.userId)).toEqual([]);
    });

    it("the same wrong assertion on revoke and recover changes nothing", async () => {
      const security = await seedOperator("security", ["platform_security"]);
      const target = await seedOperator("target", ["platform_support"]);
      for (const [pattern, extra] of [
        [REVOKE, {}],
        [RECOVER, { roleKeys: ["platform_admin"] }],
      ] as const) {
        const answer = await post(pattern, security.token, {
          userId: target.userId,
          ticketReference: ticket,
          ...extra,
          assertion: await wrongAssertion(security),
        });
        expect(answer.status).toBe(403);
        expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      }
      expect(await liveRoles(target.userId)).toEqual([
        { role: "platform_support", activated: true },
      ]);
    });
  });

  describe("grant", () => {
    it("answers the code once, records the actor and ticket, and the code enrols the new operator", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const email = `fresh-${newId().slice(-8)}@people.example.test`;
      secrets.push(email);

      const answer = await grant(admin, email, ["platform_support"]);
      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      const body = opsOperatorGrantResponse.parse(JSON.parse(answer.text));
      remember(answer);
      expect(body.enrolmentExpiresAt).toBe(new Date(baseNow.getTime() + 86_400_000).toISOString());
      expect(answer.text).not.toContain(email);

      expect(await liveRoles(body.userId)).toEqual([
        { role: "platform_support", activated: false },
      ]);
      expect(await events(body.userId)).toEqual([
        { action: "granted", actor_user_id: admin.userId, ticket_reference: ticket },
      ]);

      // The existing enrolment routes: start sends an email code, verify takes it with the code.
      const start = await post("/v1/ops/enrolment/start", null, { email });
      expect(start.status).toBe(204);
      await waitUntil(() => mail.sent.length > 0);
      const emailCode = mail.sent[0]?.code ?? "";
      secrets.push(emailCode);
      const verify = await post("/v1/ops/enrolment/verify", null, {
        email,
        emailCode,
        enrolmentCode: body.enrolmentCode,
      });
      expect(verify.status).toBe(200);
      expect(JSON.parse(verify.text)).toEqual({ status: "enrolment" });
      expect(verify.setCookie).toContain(COOKIE);
    });

    it("adds a role to an active operator and keeps theirs", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedUser("target");
      await direct`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at
        ) values (
          ${newId()}, ${target.userId}, 'platform_support', ${Buffer.from(newId())},
          ${new Date(baseNow.getTime() - 3_600_000)}, ${new Date(baseNow.getTime() - 1_800_000)},
          ${new Date(baseNow.getTime() - 1_800_000)}
        )
      `;
      const answer = await grant(admin, target.email, ["platform_admin"]);
      expect(answer.status).toBe(200);
      remember(answer);
      expect(await liveRoles(target.userId)).toEqual([
        { role: "platform_admin", activated: false },
        { role: "platform_support", activated: true },
      ]);
    });

    it("refuses an address that is the acting operator's own", async () => {
      const own = await seedOperator("own", ["platform_admin"]);
      const answer = await grant(own, await emailOf(own.userId), ["platform_support"]);
      expect(answer.status).toBe(403);
      expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({ error: "self" });
    });

    it("refuses a role the person already holds, active or waiting", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const active = await seedOperator("active", ["platform_support"]);
      const waiting = await seedOperator("waiting", ["platform_support"], { activated: false });
      for (const person of [active, waiting]) {
        const answer = await grant(admin, await emailOf(person.userId), ["platform_support"]);
        expect(answer.status).toBe(409);
        expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({
          error: "already_operator",
        });
      }
    });

    it("refuses another role while an enrolment is open", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const waiting = await seedOperator("waiting", ["platform_support"], { activated: false });
      const answer = await grant(admin, await emailOf(waiting.userId), ["platform_admin"]);
      expect(answer.status).toBe(409);
      expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({
        error: "enrolment_open",
      });
      expect(await liveRoles(waiting.userId)).toEqual([
        { role: "platform_support", activated: false },
      ]);
    });

    it("D1: a platform_admin cannot grant platform_security, and gets an empty 403", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedUser("target");
      const answer = await grant(admin, target.email, ["platform_security"]);
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
      expect(await liveRoles(target.userId)).toEqual([]);
    });

    it("a platform_security operator may grant platform_security", async () => {
      const security = await seedOperator("security", ["platform_security"]);
      const target = await seedUser("target");
      const answer = await grant(security, target.email, ["platform_security"]);
      expect(answer.status).toBe(200);
      remember(answer);
    });
  });

  describe("revoke", () => {
    it("answers 204, ends the sessions, and the revoked operator's next request is 401", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_admin"]);
      expect((await send(routes, "GET", "/v1/ops/me", { token: target.token })).status).toBe(200);

      const answer = await revoke(admin, target.userId);
      expect(answer.status).toBe(204);
      expect(answer.text).toBe("");
      expect(answer.cacheControl).toBe("no-store");
      expect((await send(routes, "GET", "/v1/ops/me", { token: target.token })).status).toBe(401);
      expect(await liveRoles(target.userId)).toEqual([]);
      expect(await events(target.userId)).toEqual([
        { action: "revoked", actor_user_id: admin.userId, ticket_reference: ticket },
      ]);
    });

    it("refuses your own row", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      await seedOperator("other", ["platform_admin"]);
      const answer = await revoke(admin, admin.userId);
      expect(answer.status).toBe(403);
      expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({ error: "self" });
      const upper = await revoke(admin, admin.userId.toUpperCase());
      expect(upper.status).toBe(403);
      expect(JSON.parse(upper.text)).toEqual({ error: "self" });
    });

    it("refuses the last active platform_admin", async () => {
      const security = await seedOperator("security", ["platform_security"]);
      const target = await seedOperator("target", ["platform_admin"]);
      const answer = await revoke(security, target.userId);
      expect(answer.status).toBe(409);
      expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({
        error: "last_holder",
      });
      expect(await liveRoles(target.userId)).toEqual([{ role: "platform_admin", activated: true }]);
    });

    it("D1: a platform_admin cannot revoke a platform_security holder, and gets an empty 403", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      await seedOperator("security-1", ["platform_security"]);
      const target = await seedOperator("security-2", ["platform_security"]);
      const answer = await revoke(admin, target.userId);
      expect(answer.status).toBe(403);
      expect(answer.text).toBe("");
      expect(await liveRoles(target.userId)).toEqual([
        { role: "platform_security", activated: true },
      ]);
    });

    it("answers an empty 404 for a user with no live grant", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const nobody = await seedUser("nobody");
      const answer = await revoke(admin, nobody.userId);
      expect(answer.status).toBe(404);
      expect(answer.text).toBe("");
    });
  });

  describe("change roles", () => {
    it("answers 204, applies on the target's next request without ending their session, and records the actor and ticket", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_admin", "platform_support"]);
      expect((await post(LIST, target.token, {})).status).toBe(200);

      const answer = await changeRoles(admin, target.userId, ["platform_support"]);
      expect(answer.status).toBe(204);
      expect(answer.text).toBe("");
      expect(answer.cacheControl).toBe("no-store");
      // The session still stands; the removed role's permission is gone.
      expect((await send(routes, "GET", "/v1/ops/me", { token: target.token })).status).toBe(200);
      const refused = await post(LIST, target.token, {});
      expect(refused.status).toBe(403);
      expect(await liveRoles(target.userId)).toEqual([
        { role: "platform_support", activated: true },
      ]);
      expect(await events(target.userId)).toEqual([
        { action: "revoked", actor_user_id: admin.userId, ticket_reference: ticket },
      ]);

      const added = await changeRoles(admin, target.userId, ["platform_support", "platform_admin"]);
      expect(added.status).toBe(204);
      expect((await post(LIST, target.token, {})).status).toBe(200);
    });

    it("a wrong assertion answers fresh_required and changes nothing", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      const answer = await post(ROLES, admin.token, {
        userId: target.userId,
        roleKeys: ["platform_support", "platform_admin"],
        ticketReference: ticket,
        assertion: await wrongAssertion(admin),
      });
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      expect(await liveRoles(target.userId)).toEqual([
        { role: "platform_support", activated: true },
      ]);
      expect(await events(target.userId)).toEqual([]);
    });

    it("refuses a bad ticket and an unknown or repeated role with an empty 400", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      const assertion = await freshAssertion(admin);
      for (const bad of [
        { roleKeys: ["platform_admin"], ticketReference: "a b" },
        { roleKeys: ["nonsense"], ticketReference: ticket },
        { roleKeys: ["platform_admin", "platform_admin"], ticketReference: ticket },
      ]) {
        const answer = await post(ROLES, admin.token, { userId: target.userId, ...bad, assertion });
        expect(answer.status).toBe(400);
        expect(answer.text).toBe("");
      }
    });

    it("refuses removing the last active platform_admin with last_holder", async () => {
      const security = await seedOperator("security", ["platform_security"]);
      const lastAdmin = await seedOperator("last-admin", ["platform_admin", "platform_support"]);
      const last = await changeRoles(security, lastAdmin.userId, ["platform_support"]);
      expect(last.status).toBe(409);
      expect(JSON.parse(last.text)).toEqual({ error: "last_holder" });
      expect(await liveRoles(lastAdmin.userId)).toEqual([
        { role: "platform_admin", activated: true },
        { role: "platform_support", activated: true },
      ]);
    });

    it("answers each refusal in its word", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      const pending = await seedOperator("pending", ["platform_support"], { activated: false });
      const holder = await seedOperator("holder", ["platform_security"]);
      const cases: [Operator, string, RoleKey[], number, string][] = [
        [admin, admin.userId, ["platform_admin", "platform_support"], 403, "self"],
        [admin, target.userId, [], 409, "empty"],
        [admin, target.userId, ["platform_support"], 409, "unchanged"],
        [admin, pending.userId, ["platform_admin"], 409, "not_active"],
        [admin, target.userId, ["platform_support", "platform_security"], 403, "forbidden_role"],
        [admin, holder.userId, ["platform_security", "platform_support"], 403, "forbidden_role"],
        [admin, target.userId, ["platform_support"], 409, "unchanged"],
      ];
      for (const [actor, userId, roleKeys, status, word] of cases) {
        const answer = await changeRoles(actor, userId, roleKeys);
        expect(answer.status, word).toBe(status);
        expect(opsOperatorErrorResponse.parse(JSON.parse(answer.text))).toEqual({ error: word });
      }
      const gone = await changeRoles(admin, newId(), ["platform_support"]);
      expect(gone.status).toBe(404);
      expect(gone.text).toBe("");
    });
  });

  describe("enrolment link", () => {
    async function codeHash(userId: string): Promise<string> {
      const rows = await direct<{ hash: string }[]>`
        select encode(enrolment_code_hash, 'hex') as hash from identity.operator_grants
        where user_id = ${userId}::uuid and revoked_at is null order by role_key
      `;
      return rows.map((r) => r.hash).join(",");
    }

    function linkIn(command: SendEmailCommand): string {
      return command.input.Content?.Simple?.Body?.Text?.Data?.match(/https:\/\/\S+/)?.[0] ?? "";
    }

    it("answers 204 with nothing in it, emails the operator's own address a link on the configured origin, and records the event", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"], { activated: false });
      const before = await codeHash(target.userId);
      sesCommands.length = 0;
      const assertion = await freshAssertion(admin);
      // A Host header that names another origin must not reach the link.
      const answer = await send(routes, "POST", LINK, {
        token: admin.token,
        body: { userId: target.userId, ticketReference: ticket, assertion },
        headers: { host: "evil.example.test", "x-forwarded-host": "evil.example.test" },
      });
      expect(answer.status).toBe(204);
      expect(answer.text).toBe("");
      expect(answer.cacheControl).toBe("no-store");
      expect(sesCommands).toHaveLength(1);
      const command = sesCommands[0]!;
      expect(command.input.Destination?.ToAddresses).toEqual([await emailOf(target.userId)]);
      const link = linkIn(command);
      expect(link.startsWith(`${OPS_ORIGIN}/#/enrol?code=`)).toBe(true);
      expect(link).not.toContain("evil");
      expect(link.split("?")).toHaveLength(2);
      const code = link.split("code=")[1]!;
      secrets.push(code);
      expect(answer.text).not.toContain(code);
      expect(await codeHash(target.userId)).not.toBe(before);
      expect(await events(target.userId)).toEqual([
        { action: "enrolment_link_sent", actor_user_id: admin.userId, ticket_reference: ticket },
      ]);
      // The log lines hold neither the code nor the address.
      for (const line of everyLog) {
        expect(line).not.toContain(code);
        expect(line).not.toContain(await emailOf(target.userId));
      }
    });

    it("a wrong assertion answers fresh_required and sends nothing", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"], { activated: false });
      const before = await codeHash(target.userId);
      sesCommands.length = 0;
      const answer = await post(LINK, admin.token, {
        userId: target.userId,
        ticketReference: ticket,
        assertion: await wrongAssertion(admin),
      });
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      expect(sesCommands).toEqual([]);
      expect(await codeHash(target.userId)).toBe(before);
      expect(await events(target.userId)).toEqual([]);
    });

    it("answers each refusal in its word and sends nothing", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const active = await seedOperator("active", ["platform_support"]);
      const security = await seedOperator("security", ["platform_security"], { activated: false });
      sesCommands.length = 0;
      const send = async (userId: string) => {
        const assertion = await freshAssertion(admin);
        return post(LINK, admin.token, { userId, ticketReference: ticket, assertion });
      };
      const enrolled = await send(active.userId);
      expect(enrolled.status).toBe(409);
      expect(JSON.parse(enrolled.text)).toEqual({ error: "already_enrolled" });
      const own = await send(admin.userId);
      expect(own.status).toBe(403);
      expect(JSON.parse(own.text)).toEqual({ error: "self" });
      const d1 = await send(security.userId);
      expect(d1.status).toBe(403);
      expect(JSON.parse(d1.text)).toEqual({ error: "forbidden_role" });
      const gone = await send(newId());
      expect(gone.status).toBe(404);
      expect(gone.text).toBe("");
      expect(sesCommands).toEqual([]);
    });

    it("answers email_failed when the email cannot be sent, and keeps the old code with no event", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"], { activated: false });
      const before = await codeHash(target.userId);
      sesFails = true;
      try {
        const assertion = await freshAssertion(admin);
        const answer = await post(LINK, admin.token, {
          userId: target.userId,
          ticketReference: ticket,
          assertion,
        });
        expect(answer.status).toBe(502);
        expect(JSON.parse(answer.text)).toEqual({ error: "email_failed" });
      } finally {
        sesFails = false;
      }
      expect(await codeHash(target.userId)).toBe(before);
      expect(await events(target.userId)).toEqual([]);
    });
  });

  describe("recover", () => {
    it("answers a new code without a user id and puts the roles back to waiting", async () => {
      const security = await seedOperator("security", ["platform_security"]);
      const target = await seedOperator("target", ["platform_support"]);
      const answer = await recover(security, target.userId, ["platform_support", "platform_admin"]);
      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      const body = opsOperatorRecoverResponse.parse(JSON.parse(answer.text));
      secrets.push(body.enrolmentCode);
      expect(Object.keys(JSON.parse(answer.text) as object).sort()).toEqual([
        "enrolmentCode",
        "enrolmentExpiresAt",
      ]);
      expect(body.enrolmentExpiresAt).toBe(new Date(baseNow.getTime() + 86_400_000).toISOString());
      expect(await liveRoles(target.userId)).toEqual([
        { role: "platform_admin", activated: false },
        { role: "platform_support", activated: false },
      ]);
      // Written in one transaction at one instant, so compared as a set.
      expect((await events(target.userId)).map((e) => e.action).sort()).toEqual([
        "granted",
        "granted",
        "recovery_regrant",
        "revoked",
      ]);
      expect((await send(routes, "GET", "/v1/ops/me", { token: target.token })).status).toBe(401);
    });

    it("refuses your own row, a user with no live grant, and the last platform_admin", async () => {
      const security = await seedOperator("security", ["platform_security"]);
      const self = await recover(security, security.userId, ["platform_support"]);
      expect(self.status).toBe(403);
      expect(JSON.parse(self.text)).toEqual({ error: "self" });
      const upper = await recover(security, security.userId.toUpperCase(), ["platform_support"]);
      expect(upper.status).toBe(403);
      expect(JSON.parse(upper.text)).toEqual({ error: "self" });

      const nobody = await seedUser("nobody");
      const missing = await recover(security, nobody.userId, ["platform_support"]);
      expect(missing.status).toBe(404);
      expect(missing.text).toBe("");

      const sole = await seedOperator("sole", ["platform_admin"]);
      const last = await recover(security, sole.userId, ["platform_admin"]);
      expect(last.status).toBe(409);
      expect(JSON.parse(last.text)).toEqual({ error: "last_holder" });
    });
  });

  describe("read routes (list, find, audit events)", () => {
    it("platform_support gets an empty 403 on list and find, and 200 on audit events", async () => {
      const support = await seedOperator("support", ["platform_support"]);
      for (const pattern of [LIST, FIND]) {
        const answer = await post(pattern, support.token, { email: "someone@people.example.test" });
        expect(answer.status).toBe(403);
        expect(answer.text).toBe("");
      }
      const audit = await post(AUDIT, support.token, {});
      expect(audit.status).toBe(200);
      opsAuditEventsResponse.parse(JSON.parse(audit.text));
    });

    it("a bad Origin gets 403 and no cookie gets 401, on every read route", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      for (const pattern of [LIST, FIND, AUDIT]) {
        const foreign = await send(routes, "POST", pattern, {
          token: admin.token,
          body: {},
          origin: "https://evil.example.test",
        });
        expect(foreign.status).toBe(403);
        const missing = await send(routes, "POST", pattern, {
          token: admin.token,
          body: {},
          origin: null,
        });
        expect(missing.status).toBe(403);
        expect((await post(pattern, null, {})).status).toBe(401);
      }
    });

    it("list answers the roster by IDs, marks your own row, and holds no address", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const pending = await seedOperator("pending", ["platform_support"], { activated: false });
      const answer = await post(LIST, admin.token, {});
      expect(answer.status).toBe(200);
      expect(answer.cacheControl).toBe("no-store");
      expect(answer.text).not.toContain("@");
      const body = opsOperatorsListResponse.parse(JSON.parse(answer.text));
      expect(body.operators.map((row) => row.userId).sort()).toEqual(
        [admin.userId, pending.userId].sort(),
      );
      const mine = body.operators.find((row) => row.userId === admin.userId);
      expect(mine?.isYou).toBe(true);
      expect(mine?.roles).toEqual([
        { roleKey: "platform_admin", status: "active", enrolmentExpiresAt: null },
      ]);
      const other = body.operators.find((row) => row.userId === pending.userId);
      expect(other?.isYou).toBe(false);
      expect(other?.roles[0]?.status).toBe("pending");
      expect(other?.roles[0]?.enrolmentExpiresAt).toBe(
        new Date(baseNow.getTime() + 12 * 3_600_000).toISOString(),
      );
      expect(other?.passkeyCount).toBe(1);
      expect(mine?.revokedAt).toBeNull();
      // A body with a stray key is refused by the contract.
      expect((await post(LIST, admin.token, { extra: 1 })).status).toBe(400);

      // A revoked operator shows only when asked for, with the date and the Revoked status.
      const gone = await seedOperator("gone", ["platform_support"]);
      await direct`
        update identity.operator_grants set revoked_at = ${new Date(baseNow.getTime() - 3_600_000)}
        where user_id = ${gone.userId}::uuid
      `;
      const plain = opsOperatorsListResponse.parse(
        JSON.parse((await post(LIST, admin.token, {})).text),
      );
      expect(plain.operators.some((row) => row.userId === gone.userId)).toBe(false);
      const withRevoked = opsOperatorsListResponse.parse(
        JSON.parse((await post(LIST, admin.token, { includeRevoked: true })).text),
      );
      const revoked = withRevoked.operators.find((row) => row.userId === gone.userId);
      expect(revoked?.revokedAt).toBe(new Date(baseNow.getTime() - 3_600_000).toISOString());
      expect(revoked?.roles.map((role) => role.status)).toEqual(["revoked"]);
    });

    it("find answers the ID of an operator, and the same empty 404 for an unknown address and a non-operator", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedOperator("target", ["platform_support"]);
      const person = await seedUser("person");
      const unknownEmail = `unknown-${newId().slice(-8)}@people.example.test`;
      secrets.push(person.email, unknownEmail);

      const found = await post(FIND, admin.token, { email: await emailOf(target.userId) });
      expect(found.status).toBe(200);
      expect(found.cacheControl).toBe("no-store");
      expect(found.text).not.toContain("@");
      expect(opsOperatorFindResponse.parse(JSON.parse(found.text))).toEqual({
        userId: target.userId,
      });

      const nonOperator = await post(FIND, admin.token, { email: person.email });
      const unknown = await post(FIND, admin.token, { email: unknownEmail });
      for (const answer of [nonOperator, unknown]) {
        expect(answer.status).toBe(404);
        expect(answer.text).toBe("");
        expect(answer.cacheControl).toBe("no-store");
      }
      // The lookup made no user for the unknown address.
      expect(await findUserByEmail(identity, kms, KEY_ARN, { email: unknownEmail })).toBeNull();
      // A revoked operator is a non-operator.
      const revoked = await revoke(admin, target.userId);
      expect(revoked.status).toBe(204);
      const after = await post(FIND, admin.token, { email: await emailOf(target.userId) });
      expect(after.status).toBe(404);
      expect(after.text).toBe("");
    });

    it("find with a malformed body gets an empty 400", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      for (const body of [{}, { email: "" }, { email: "a@b.example.test", more: 1 }]) {
        const answer = await post(FIND, admin.token, body);
        expect(answer.status).toBe(400);
        expect(answer.text).toBe("");
      }
    });

    it("audit events hide routine sign-ins by default, show them on request, and page by cursor", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const email = `audited-${newId().slice(-8)}@people.example.test`;
      secrets.push(email);
      const granted = await grant(admin, email, ["platform_support"]);
      expect(granted.status).toBe(200);
      const target = (JSON.parse(granted.text) as { userId: string }).userId;
      remember(granted);
      await direct`
        insert into identity.operator_events (id, user_id, action, occurred_at)
        values (${newId()}, ${admin.userId}, 'signed_in', ${new Date(baseNow.getTime() - 1000)})
      `;

      const quiet = await post(AUDIT, admin.token, { subjectId: admin.userId });
      expect(quiet.status).toBe(200);
      expect(quiet.cacheControl).toBe("no-store");
      expect(quiet.text).not.toContain("@");
      const quietBody = opsAuditEventsResponse.parse(JSON.parse(quiet.text));
      expect(quietBody.events.map((e) => e.action)).toEqual(["granted"]);
      expect(quietBody.events[0]?.actorUserId).toBe(admin.userId);
      // A grant is recorded against the user who got the role; the admin is the actor.
      expect(quietBody.events[0]?.userId).toBe(target);
      expect(quietBody.events[0]?.ticketReference).toBe(ticket);
      expect(quietBody.nextCursor).toBeNull();

      const loud = await post(AUDIT, admin.token, {
        subjectId: admin.userId,
        includeRoutine: true,
      });
      const loudBody = opsAuditEventsResponse.parse(JSON.parse(loud.text));
      expect(loudBody.events.map((e) => e.action).sort()).toEqual(["granted", "signed_in"]);

      const first = opsAuditEventsResponse.parse(
        JSON.parse((await post(AUDIT, admin.token, { includeRoutine: true, limit: 1 })).text),
      );
      expect(first.events).toHaveLength(1);
      expect(first.nextCursor).not.toBeNull();
      const second = opsAuditEventsResponse.parse(
        JSON.parse(
          (
            await post(AUDIT, admin.token, {
              includeRoutine: true,
              limit: 1,
              cursor: first.nextCursor,
            })
          ).text,
        ),
      );
      expect(second.events).toHaveLength(1);
      expect(second.events[0]?.id).not.toBe(first.events[0]?.id);
    });

    it("audit events filter by organisation and by action", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const orgId = newId();
      const otherOrgId = newId();
      for (const [org, offset] of [
        [orgId, 3000],
        [otherOrgId, 2000],
        [orgId, 1000],
      ] as const) {
        await direct`
          insert into identity.operator_events (id, user_id, action, target_organisation_id, occurred_at)
          values (${newId()}, ${admin.userId}, 'organisation_update', ${org}, ${new Date(baseNow.getTime() - offset)})
        `;
      }
      await direct`
        insert into identity.operator_events (id, user_id, action, occurred_at)
        values (${newId()}, ${admin.userId}, 'signed_in', ${new Date(baseNow.getTime() - 500)})
      `;

      const forOrg = opsAuditEventsResponse.parse(
        JSON.parse((await post(AUDIT, admin.token, { organisationId: orgId })).text),
      );
      expect(forOrg.events).toHaveLength(2);
      expect(forOrg.events.every((e) => e.targetOrganisationId === orgId)).toBe(true);
      expect(forOrg.events[0]!.occurredAt > forOrg.events[1]!.occurredAt).toBe(true);

      // Naming sign-ins returns them even though routine events are off.
      const signIns = opsAuditEventsResponse.parse(
        JSON.parse((await post(AUDIT, admin.token, { action: "signed_in" })).text),
      );
      expect(signIns.events.map((e) => e.action)).toEqual(["signed_in"]);

      // The same permission as the unfiltered read: a request with no session is refused.
      const refused = await post(AUDIT, "not-a-session", { organisationId: orgId });
      expect(refused.status).toBe(401);
    });

    it("audit events refuses limit 500 and a bad cursor with an empty 400", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      for (const body of [
        { limit: 500 },
        { limit: 0 },
        { cursor: "not-a-cursor" },
        {
          // A well-formed timestamp that is not a date: month 13.
          cursor: Buffer.from(
            JSON.stringify({ t: "2026-13-01T00:00:00.000000Z", i: newId() }),
            "utf8",
          ).toString("base64url"),
        },
        { subjectId: "x" },
        { organisationId: "x" },
        { action: "not_a_real_action" },
      ]) {
        const answer = await post(AUDIT, admin.token, body);
        expect(answer.status).toBe(400);
        expect(answer.text).toBe("");
        expect(answer.cacheControl).toBe("no-store");
      }
    });

    it("a failed read answers an empty 503 and logs a fixed word only", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const address = `leaky-${newId().slice(-8)}@people.example.test`;
      secrets.push(address);
      // The session read passes; the next database call fails with the address in its message.
      let calls = 0;
      const failing = opsRoutes({
        ...depsWith(),
        checkout: async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
          calls += 1;
          if (calls % 2 === 0) {
            throw new Error(`forced read failure for ${address}`);
          }
          return checkout(role, run);
        },
      });
      for (const [pattern, body, word] of [
        [LIST, {}, "ops_operator_list_failed"],
        [FIND, { email: address }, "ops_operator_find_failed"],
        [AUDIT, {}, "ops_audit_events_failed"],
      ] as const) {
        logged = [];
        const answer = await post(pattern, admin.token, body, failing);
        expect(answer.status).toBe(503);
        expect(answer.text).toBe("");
        expect(logged).toEqual([word]);
      }
    });
  });

  describe("failures and logs", () => {
    it("a failed write answers an empty 503 and logs a fixed stage word only", async () => {
      const admin = await seedOperator("admin", ["platform_admin"]);
      const target = await seedUser("target");
      secrets.push(target.email);
      await direct.unsafe(`
        create function identity.test_oo_fail_event() returns trigger
        language plpgsql security definer as $$
        begin
          if new.action = 'granted' then
            raise exception '${SEAM_TEXT} %', new.user_id;
          end if;
          return new;
        end;
        $$
      `);
      await direct.unsafe(`
        create trigger test_oo_fail_event
        before insert on identity.operator_events
        for each row execute function identity.test_oo_fail_event()
      `);
      const answer = await grant(admin, target.email, ["platform_support"]);
      expect(answer.status).toBe(503);
      expect(answer.text).toBe("");
      expect(logged).toEqual(["ops_operator_grant_failed:grant"]);
      expect(await liveRoles(target.userId)).toEqual([]);
    });

    it("every log line of the suite is a fixed word and holds no address, code or ticket", () => {
      expect(everyLog.length).toBeGreaterThan(0);
      for (const line of everyLog) {
        expect(line).toMatch(/^[a-z_]+(:[a-z_]+)?$/);
        for (const secret of secrets) {
          expect(line).not.toContain(secret);
        }
        expect(line).not.toContain(ticket);
      }
      expect(secrets.length).toBeGreaterThan(2);
    });

    it("every answer of the suite carries cache-control: no-store", () => {
      expect(everyCacheControl.length).toBeGreaterThan(20);
      for (const value of everyCacheControl) {
        expect(value).toBe("no-store");
      }
    });
  });

  async function emailOf(userId: string): Promise<string> {
    const email = addresses.get(userId);
    if (email === undefined) {
      throw new Error("no address recorded for this user");
    }
    return email;
  }
});
