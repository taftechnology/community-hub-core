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
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createPerson, hidePerson } from "@community-hub/people";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDeferredTracker } from "./deferred.js";
import { memberRoutes, splitAtLastSpace } from "./member-routes.js";
import { API_HOSTNAME, CLOCK, IP_SENTINEL } from "./test-support/forms-public-harness.js";

// Task 4 of the member sign-in plan: start, verify and register through the real routes, over a real
// database and a local KMS. Everything here is synthetic.

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "identity" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

type World = { orgId: string; communityId: string };
type Sent = { to: string; code: string; purpose: string; siteTitle?: string | undefined };

describe("member start, verify and register routes, real database", { timeout: 120_000 }, () => {
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const app = createPlaintextAppSql(roleUrl("app"));
  const identity = createPlaintextIdentitySql(roleUrl("identity"));
  const platform = createPlaintextPlatformSql(roleUrl("platform"));
  const kms = createLocalKmsPort();
  const sfx = newId().slice(-8);
  const sent: Sent[] = [];
  const logs: { message: string; fields: unknown }[] = [];
  const checkouts: string[] = [];
  const deferred = createDeferredTracker();
  let mailMode: "ok" | "hang" | "fail" = "ok";
  let handlers: Map<string, (request: Request) => Promise<Response> | Response>;
  let counter = 0;

  async function world(label: string, entitled = true): Promise<World> {
    const orgId = newId();
    const communityId = newId();
    const tag = `${label}-${sfx}`;
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`mr-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`mr-${tag}`}, 'au')
      `;
    });
    const planKey = `synth_mr_plan_${tag.replace(/-/g, "_")}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: entitled ? [{ key: "mobile.listing", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, 'active')
    `;
    return { orgId, communityId };
  }

  async function contact(
    w: World,
    options: { email: string; phone?: string | null; hidden?: boolean },
  ): Promise<string> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const made = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Pat",
          familyName: "Parishioner",
          email: options.email,
          phone: options.phone ?? null,
          actorUserId: null,
          source: "manual",
        });
        if (options.hidden === true) {
          await hidePerson(tx, { personId: made.personId, actorUserId: newId() });
        }
        return made.personId;
      }),
    );
  }

  function address(): string {
    counter += 1;
    return `mr.${counter}.${sfx}@example.test`;
  }

  async function post(
    pattern: string,
    body: unknown,
    options: { headers?: Record<string, string>; host?: string } = {},
  ): Promise<{ status: number; headers: Headers; json: Record<string, unknown> | null }> {
    const handle = handlers.get(pattern);
    if (handle === undefined) {
      throw new Error(`no route ${pattern}`);
    }
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        handle(
          new Request(`http://127.0.0.1${pattern}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": options.host ?? API_HOSTNAME,
              "x-community-hub-client-ip": IP_SENTINEL,
              ...options.headers,
            },
            body: JSON.stringify(body),
          }),
        ),
      ),
    );
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      json: text === "" ? null : (JSON.parse(text) as Record<string, unknown>),
    };
  }

  const start = (w: World, email: string) =>
    post("/v1/member/auth/start", { community: w.communityId, email });
  const verify = (w: World, email: string, code: string) =>
    post("/v1/member/auth/verify", { community: w.communityId, email, code });
  const register = (w: World, body: Record<string, unknown>) =>
    post("/v1/member/register", { community: w.communityId, ...body });

  async function codeFor(w: World, email: string): Promise<string> {
    sent.length = 0;
    expect((await start(w, email)).status).toBe(204);
    await deferred.drain(2_000, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const mail = sent.find((s) => s.to === email.toLowerCase());
    expect(mail, "a code was sent").toBeDefined();
    return mail!.code;
  }

  async function personsOf(
    w: World,
  ): Promise<
    { given_name: string | null; family_name: string | null; source: string; deleted: boolean }[]
  > {
    return withAppTransaction(
      direct,
      w,
      async (tx) =>
        tx<
          {
            given_name: string | null;
            family_name: string | null;
            source: string;
            deleted: boolean;
          }[]
        >`
        select given_name, family_name, source, (deleted_at is not null) as deleted
        from app.persons where org_id = ${w.orgId}::uuid order by created_at
      `,
    );
  }

  beforeAll(async () => {
    await applyProductMigrations(direct);
    await direct`delete from identity.identity_keys`;
    const routes = memberRoutes({
      checkout: async (role, run) => {
        checkouts.push(role);
        const db = role === "app" ? app : role === "identity" ? identity : platform;
        return run(db as never);
      },
      kms: () => kms,
      keyArn: KEY_ARN,
      mail: {
        send(message) {
          if (mailMode === "hang") {
            return new Promise<void>(() => undefined);
          }
          if (mailMode === "fail") {
            return Promise.reject(new TypeError("synthetic send failure"));
          }
          sent.push({
            to: message.to,
            code: message.code,
            purpose: message.purpose,
            siteTitle: message.siteTitle,
          });
          return Promise.resolve();
        },
      },
      now: () => new Date(),
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        logs.push({ message, fields });
      },
      guardLog: (message, fields) => {
        logs.push({ message, fields });
      },
      config: { limiterKey: new Uint8Array(32).fill(7) },
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: () => new Date(),
        }),
      deferred,
    });
    handlers = new Map(routes.map((r) => [r.pattern, r.handle as never]));
  });

  afterAll(async () => {
    await app.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("splits a name at the last space", () => {
    expect(splitAtLastSpace("Mary Ann Smith")).toEqual({ given: "Mary Ann", family: "Smith" });
    expect(splitAtLastSpace("Ada Lovelace")).toEqual({ given: "Ada", family: "Lovelace" });
    expect(splitAtLastSpace("Cher")).toEqual({ given: "Cher", family: "-" });
  });

  it("start answers 204 for a known and an unknown address, makes one code for the known one, and does the same reads", async () => {
    const w = await world("start");
    const known = address();
    await contact(w, { email: known });
    const unknown = address();

    checkouts.length = 0;
    sent.length = 0;
    const a = await start(w, known);
    await deferred.drain(2_000, (ms) => new Promise((r) => setTimeout(r, ms)));
    const knownChecks = [...checkouts];

    checkouts.length = 0;
    const b = await start(w, unknown);
    await deferred.drain(2_000, (ms) => new Promise((r) => setTimeout(r, ms)));
    const unknownChecks = [...checkouts];

    expect(a.status).toBe(204);
    expect(b.status).toBe(204);
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(b.headers.get("cache-control")).toBe("no-store");
    expect(knownChecks).toEqual(unknownChecks);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(known);
    expect(sent[0]?.purpose).toBe("member_sign_in");
    expect(sent[0]?.code).toMatch(/^\d{6}$/);
    const challenges = await direct`
      select count(*)::int as n from identity.otp_challenges
      where community_id = ${w.communityId}::uuid and purpose = 'member_sign_in'
    `;
    expect(challenges[0]?.n).toBe(1);
  });

  it("start answers 204 at once even when the send never resolves", async () => {
    const w = await world("hang");
    const email = address();
    await contact(w, { email });
    mailMode = "hang";
    try {
      const answered = await Promise.race([
        start(w, email).then((r) => r.status),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed out"), 5_000)),
      ]);
      expect(answered).toBe(204);
    } finally {
      mailMode = "ok";
    }
  });

  it("start answers 204 when the send fails and logs the class only", async () => {
    const w = await world("fail");
    const email = address();
    await contact(w, { email });
    mailMode = "fail";
    logs.length = 0;
    try {
      expect((await start(w, email)).status).toBe(204);
      await deferred.drain(2_000, (ms) => new Promise((r) => setTimeout(r, ms)));
    } finally {
      mailMode = "ok";
    }
    const failed = logs.find((l) => l.message === "member_send_failed");
    expect(failed?.fields).toEqual({ errorClass: "TypeError" });
  });

  it("verify answers 400 for a code that is not six digits, and that is not a try", async () => {
    const w = await world("six");
    const email = address();
    await contact(w, { email });
    const code = await codeFor(w, email);
    for (const bad of ["12345", "1234567", "abcdef", "12 456"]) {
      expect((await verify(w, email, bad)).status, bad).toBe(400);
    }
    const tries = await direct`
      select coalesce(sum(attempts), 0)::int as n from identity.otp_challenges
      where community_id = ${w.communityId}::uuid
    `;
    expect(tries[0]?.n).toBe(0);
    expect((await verify(w, email, code)).status).toBe(200);
  });

  it("verify answers 422 code_invalid for a wrong code and for an address with no code", async () => {
    const w = await world("wrong");
    const email = address();
    await contact(w, { email });
    const code = await codeFor(w, email);
    const wrong = code === "000000" ? "111111" : "000000";
    const a = await verify(w, email, wrong);
    expect(a.status).toBe(422);
    expect(a.json).toEqual({ error: "code_invalid" });
    const b = await verify(w, address(), "123456");
    expect(b.status).toBe(422);
    expect(b.json).toEqual({ error: "code_invalid" });
  });

  it("verify signs a known parishioner in: token, name, normalised address, membership, link, no role", async () => {
    const w = await world("ok");
    const email = address();
    const personId = await contact(w, { email });
    const code = await codeFor(w, email);
    const answer = await verify(w, email.toUpperCase(), code);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    const body = answer.json as {
      token: string;
      expiresIn: number;
      user: { id: string; name: string; email: string };
    };
    expect(body.expiresIn).toBe(2_592_000);
    expect(body.user.name).toBe("Pat Parishioner");
    expect(body.user.email).toBe(email);
    expect(body.token.length).toBeGreaterThan(20);
    const sessions = await direct`
      select kind, member_community_id::text as community
      from identity.sessions where user_id = ${body.user.id}::uuid
    `;
    expect(sessions).toEqual([{ kind: "member", community: w.communityId }]);
    const members = await direct`
      select source from app.organisation_members
      where org_id = ${w.orgId}::uuid and user_id = ${body.user.id}::uuid
    `;
    expect(members).toEqual([{ source: "mobile_app" }]);
    const links = await direct`
      select person_id::text as person from app.user_links
      where org_id = ${w.orgId}::uuid and user_id = ${body.user.id}::uuid
    `;
    expect(links).toEqual([{ person: personId }]);
    const roles = await direct`
      select
        (select count(*)::int from app.organisation_role_grants where org_id = ${w.orgId}::uuid) +
        (select count(*)::int from app.community_role_grants where org_id = ${w.orgId}::uuid) as n
    `;
    expect(roles[0]?.n).toBe(0);
  });

  it("verify checks the block only after a correct code: a wrong code is 422, a right one is 403 with no session", async () => {
    const w = await world("block");
    const email = address();
    await contact(w, { email });
    const first = await verify(w, email, await codeFor(w, email));
    const userId = (first.json as { user: { id: string } }).user.id;
    await direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${userId}::uuid
    `;
    // A blocked member's code still sends.
    const code = await codeFor(w, email);
    const wrong = code === "000000" ? "111111" : "000000";
    const a = await verify(w, email, wrong);
    expect(a.status).toBe(422);
    expect(a.json).toEqual({ error: "code_invalid" });
    const before =
      await direct`select count(*)::int as n from identity.sessions where user_id = ${userId}::uuid`;
    const b = await verify(w, email, code);
    expect(b.status).toBe(403);
    expect(b.json).toEqual({ error: "account_blocked" });
    const after =
      await direct`select count(*)::int as n from identity.sessions where user_id = ${userId}::uuid`;
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it("answers a bare 404 for an unknown, unentitled or suspended community, and for another hostname", async () => {
    const email = address();
    const unknown = { orgId: newId(), communityId: newId() };
    expect((await start(unknown, email)).status).toBe(404);
    const unentitled = await world("noent", false);
    expect((await start(unentitled, email)).status).toBe(404);
    expect((await verify(unentitled, email, "123456")).status).toBe(404);
    expect((await register(unentitled, { name: "Ada Lovelace", email })).status).toBe(404);
    const suspended = await world("susp");
    const result = await suspendCommunity(platform as never, {
      communityId: suspended.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(result.ok).toBe(true);
    expect((await start(suspended, email)).status).toBe(404);
    const live = await world("host");
    const other = await post(
      "/v1/member/auth/start",
      { community: live.communityId, email },
      { host: "auth.au.example.test" },
    );
    expect(other.status).toBe(404);
  });

  it("answers 400 for a malformed body and 415 for another content type", async () => {
    const w = await world("shape");
    expect(
      (await post("/v1/member/auth/start", { community: w.communityId, email: "no-at-sign" }))
        .status,
    ).toBe(400);
    expect(
      (await post("/v1/member/auth/start", { community: "nope", email: address() })).status,
    ).toBe(400);
    expect(
      (
        await post("/v1/member/auth/start", {
          community: w.communityId,
          email: address(),
          extra: 1,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await post(
          "/v1/member/auth/start",
          { community: w.communityId, email: address() },
          { headers: { "content-type": "text/plain" } },
        )
      ).status,
    ).toBe(415);
  });

  it("register creates the contact once, with source mobile_app, and never overwrites it", async () => {
    const w = await world("reg");
    const email = address();
    const first = await register(w, { name: "Mary Ann Smith", email });
    expect(first.status).toBe(204);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await personsOf(w)).toEqual([
      { given_name: "Mary Ann", family_name: "Smith", source: "mobile_app", deleted: false },
    ]);
    const second = await register(w, { name: "Someone Else", email, phone: "0491570111" });
    expect(second.status).toBe(204);
    expect(await personsOf(w)).toEqual([
      { given_name: "Mary Ann", family_name: "Smith", source: "mobile_app", deleted: false },
    ]);
  });

  it("register makes nothing for an address held by a hidden contact, and does not bring it back", async () => {
    const w = await world("hidden");
    const email = address();
    await contact(w, { email, hidden: true });
    expect((await register(w, { name: "Ada Lovelace", email })).status).toBe(204);
    const rows = await personsOf(w);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deleted).toBe(true);
  });

  it("register makes a contact for a new address whose phone another contact holds", async () => {
    const w = await world("phone");
    await contact(w, { email: address(), phone: "0491570222" });
    const email = address();
    expect((await register(w, { name: "Grace Hopper", email, phone: "0491570222" })).status).toBe(
      204,
    );
    const rows = await personsOf(w);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({
      given_name: "Grace",
      family_name: "Hopper",
      source: "mobile_app",
      deleted: false,
    });
  });

  it("answers 429 over the register limit", async () => {
    const w = await world("limit");
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      statuses.push((await register(w, { name: "Ada Lovelace", email: address() })).status);
    }
    expect(statuses.slice(0, 6)).toEqual([204, 204, 204, 204, 204, 204]);
    expect(statuses[6]).toBe(429);
  });

  it("logs the pattern, the status and the request id only", async () => {
    const w = await world("logs");
    const email = address();
    await contact(w, { email });
    logs.length = 0;
    const code = await codeFor(w, email);
    const signedIn = await verify(w, email, code);
    const token = (signedIn.json as { token: string }).token;
    await register(w, { name: "Ada Lovelace", email: address(), phone: "0491570333" });
    const text = JSON.stringify(logs);
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [email, code, token, w.communityId, w.orgId, "0491570333", "Lovelace"]) {
      expect(text).not.toContain(secret);
    }
    for (const entry of logs.filter((l) => l.message === "request")) {
      expect(Object.keys(entry.fields as object).sort()).toEqual(["path", "requestId", "status"]);
    }
  });
});
