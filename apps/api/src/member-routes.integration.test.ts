import { randomUUID } from "node:crypto";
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
import { createEventsRepository } from "@community-hub/engagement";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService, uploadKey } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn, jpeg } from "@community-hub/files/test-support";
import {
  createFormFiles,
  createFormsRateLimiter,
  createFormsRepository,
} from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { acceptInvitation, bootstrapOwner, createInvitation } from "@community-hub/access";
import { closedAccountAddress, startMemberSignIn } from "@community-hub/identity";
import {
  addFamilyMemberIn,
  createHousehold,
  createLifeEvent,
  prepareLifeEventPhotos,
  createPerson,
  hideHousehold,
  hidePerson,
  openCommunityKeySession,
} from "@community-hub/people";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createDeferredTracker, type DeferredJob, type DeferredTracker } from "./deferred.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { MemoryInvitationAddresses } from "../../../modules/core/access/infrastructure/testing.js";
import { createSessionWithoutRecord } from "../../../modules/core/identity/infrastructure/session.js";
import {
  memberHandlers,
  memberRoutes,
  splitAtLastSpace,
  type MemberRouteDeps,
} from "./member-routes.js";
import { createLifeEventFilesPort } from "./life-event-files-port.js";
import { createRecordsSealer } from "./records-sealer.js";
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
  let accountMailMode: "ok" | "fail" = "ok";
  const deleted: { to: string; siteTitle: string }[] = [];
  let identityCalls = 0;
  let failIdentityCall: number | null = null;
  let failAppCalls = false;
  let beforeAppCheckout: (() => Promise<void>) | null = null;
  let handlers: Map<string, (request: Request) => Promise<Response> | Response>;
  let counter = 0;

  async function world(label: string, entitled = true, engagement = true): Promise<World> {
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
      entitlements: [
        ...(entitled ? [{ key: "mobile.listing", limit: null }] : []),
        ...(engagement ? [{ key: "module.engagement", limit: null }] : []),
      ],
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
    options: {
      headers?: Record<string, string>;
      host?: string;
      use?: typeof handlers;
    } = {},
  ): Promise<{ status: number; headers: Headers; json: Record<string, unknown> | null }> {
    identityCalls = 0;
    const handle = (options.use ?? handlers).get(pattern);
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
  // The contact is saved after the answer, so the helper waits for the deferred work to settle.
  const register = async (w: World, body: Record<string, unknown>) => {
    const answer = await post("/v1/member/register", { community: w.communityId, ...body });
    await drain();
    return answer;
  };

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

  function memberDeps(tracker: DeferredTracker): MemberRouteDeps {
    return {
      checkout: async (role, run) => {
        checkouts.push(role);
        if (role === "app" && beforeAppCheckout !== null) {
          await beforeAppCheckout();
        }
        if (role === "app" && failAppCalls) {
          throw new RangeError("synthetic app failure");
        }
        if (role === "identity") {
          identityCalls += 1;
          if (failIdentityCall === identityCalls) {
            throw new RangeError("synthetic identity failure");
          }
        }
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
      accountMail: {
        sendDeleted(message) {
          if (accountMailMode === "fail") {
            return Promise.reject(new TypeError("synthetic account mail failure"));
          }
          deleted.push(message);
          return Promise.resolve();
        },
        sendPasskeyAdded: () => Promise.resolve(),
        sendPasskeyReset: () => Promise.resolve(),
      },
      now: () => new Date(),
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        logs.push({ message, fields });
      },
      report: (message, fields) => {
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
      deferred: tracker,
    };
  }

  function buildHandlers(
    tracker: DeferredTracker,
  ): Map<string, (request: Request) => Promise<Response> | Response> {
    const routes = memberRoutes(memberDeps(tracker));
    return new Map(routes.map((r) => [r.pattern, r.handle as never]));
  }

  beforeAll(async () => {
    await applyProductMigrations(direct);
    await direct`delete from identity.identity_keys`;
    handlers = buildHandlers(deferred);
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

  it("start and register answer 204 before any deferred work runs, the same for a known and an unknown address", async () => {
    const w = await world("held");
    const known = address();
    await contact(w, { email: known });
    const unknown = address();
    const held: DeferredJob[] = [];
    const holding: DeferredTracker = {
      run: (job) => {
        held.push(job);
      },
      drain: () => Promise.resolve(),
      size: () => ({ running: 0, waiting: held.length }),
    };
    const blocked = buildHandlers(holding);
    const challenges = async () =>
      (
        await direct`
          select count(*)::int as n from identity.otp_challenges
          where community_id = ${w.communityId}::uuid and purpose = 'member_sign_in'
        `
      )[0]?.n;

    sent.length = 0;
    const answers = [];
    for (const email of [known, unknown]) {
      answers.push(
        await post("/v1/member/auth/start", { community: w.communityId, email }, { use: blocked }),
      );
    }
    // Both answered, the same, and nothing was stored or sent yet.
    expect(answers.map((a) => a.status)).toEqual([204, 204]);
    expect(answers.map((a) => a.headers.get("cache-control"))).toEqual(["no-store", "no-store"]);
    expect(await challenges()).toBe(0);
    expect(sent).toHaveLength(0);

    const created = [];
    for (const email of [known, address()]) {
      created.push(
        await post(
          "/v1/member/register",
          { community: w.communityId, name: "Ada Lovelace", email },
          { use: blocked },
        ),
      );
    }
    expect(created.map((a) => a.status)).toEqual([204, 204]);
    expect(await personsOf(w)).toHaveLength(1);

    // The held work then runs, as the tracker would have run it.
    for (const job of held.splice(0)) {
      await withRequest({ requestId: REQUEST_ID }, job);
    }
    expect(await challenges()).toBe(1);
    expect(sent.map((m) => m.to)).toEqual([known]);
    expect(await personsOf(w)).toHaveLength(2);
  });

  it("start and register still answered 204 when their deferred work fails, and log the class only", async () => {
    const w = await world("deferfail");
    const email = address();
    await contact(w, { email });
    const held: DeferredJob[] = [];
    const blocked = buildHandlers({
      run: (job) => {
        held.push(job);
      },
      drain: () => Promise.resolve(),
      size: () => ({ running: 0, waiting: held.length }),
    });
    expect(
      (await post("/v1/member/auth/start", { community: w.communityId, email }, { use: blocked }))
        .status,
    ).toBe(204);
    expect(
      (
        await post(
          "/v1/member/register",
          { community: w.communityId, name: "Ada Lovelace", email: address() },
          { use: blocked },
        )
      ).status,
    ).toBe(204);
    expect(held).toHaveLength(2);
    logs.length = 0;
    const [startJob, registerJob] = held;
    // Start's deferred work reads the account through identity first.
    failIdentityCall = 1;
    try {
      await withRequest({ requestId: REQUEST_ID }, () => startJob?.() ?? Promise.resolve());
    } finally {
      failIdentityCall = null;
    }
    failAppCalls = true;
    try {
      await withRequest({ requestId: REQUEST_ID }, () => registerJob?.() ?? Promise.resolve());
    } finally {
      failAppCalls = false;
    }
    expect(logs.find((l) => l.message === "member_start_failed")?.fields).toEqual({
      errorClass: "RangeError",
    });
    expect(logs.find((l) => l.message === "member_register_failed")?.fields).toEqual({
      errorClass: "RangeError",
    });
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

  // ---- delete my account ---------------------------------------------------------------------

  async function signIn(w: World, email: string): Promise<{ token: string; userId: string }> {
    const answer = await verify(w, email, await codeFor(w, email));
    expect(answer.status).toBe(200);
    const body = answer.json as { token: string; user: { id: string } };
    return { token: body.token, userId: body.user.id };
  }

  const remove = (w: World, token: string) =>
    post(
      "/v1/member/account/delete",
      { community: w.communityId },
      {
        headers: { authorization: `Bearer ${token}` },
      },
    );

  async function drain(): Promise<void> {
    await deferred.drain(2_000, (ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async function countPersons(w: World, email: string): Promise<number> {
    const keys = await withAppTransaction(app, w, async (tx) => {
      const session = await openCommunityKeySession(tx, kms, KEY_ARN, { create: true });
      return (await session.contactIndexes({ email, phone: null })).emailBidx as Uint8Array;
    });
    const rows = await withAppTransaction(
      direct,
      w,
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n from app.persons where org_id = ${w.orgId}::uuid and email_bidx = ${keys}
      `,
    );
    return rows[0]?.n ?? 0;
  }

  it("delete removes the contact and its membership, closes the account, ends the token, mails the address and audits ids only", async () => {
    const w = await world("del");
    const email = address();
    const personId = await contact(w, { email });
    const { token, userId } = await signIn(w, email);
    deleted.length = 0;
    logs.length = 0;
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({ deleted: true });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await countPersons(w, email)).toBe(0);
    const left = await direct`
      select (
        (select count(*) from app.user_links where user_id = ${userId}::uuid) +
        (select count(*) from app.organisation_members where user_id = ${userId}::uuid)
      )::int as n
    `;
    expect(left[0]?.n).toBe(0);
    // The account is closed: no name, every session ended, and it no longer matches the address.
    const user = await direct`select name from identity.users where id = ${userId}::uuid`;
    expect(user[0]?.name).toBeNull();
    const live = await direct`
      select count(*)::int as n from identity.sessions where user_id = ${userId}::uuid and revoked_at is null
    `;
    expect(live[0]?.n).toBe(0);
    expect(closedAccountAddress(userId)).toBe(`deleted-${userId}@invalid`);
    // The token is refused from now on.
    expect((await remove(w, token)).status).toBe(401);
    // The confirmation went to the address the account had.
    expect(deleted).toEqual([{ to: email, siteTitle: "your parish" }]);
    // One audit row, with the account id and the contact id only.
    const audit = await direct`
      select actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events where action = 'access.member.self_deleted' and actor_id = ${userId}::uuid
    `;
    expect(audit).toHaveLength(1);
    expect([...(audit[0]?.target_ids as string[])].sort()).toEqual([personId, userId].sort());
    // The logs name no address, token or community.
    const text = JSON.stringify(logs);
    for (const secret of [email, token, w.communityId]) {
      expect(text).not.toContain(secret);
    }
  });

  it("delete removes the account's enquiry and attachment from a deleted form (ADR 0056)", async () => {
    const w = await world("del-form");
    const email = address();
    const personId = await contact(w, { email });
    const forms = createFormsRepository({ sql: app as never, clock: { now: () => CLOCK } });
    const form = await withRequest({ requestId: REQUEST_ID }, async () => {
      const made = await forms.createForm(w, {
        actorUserId: newId(),
        title: "Deleted before the account",
        definition: {
          confirmationMessage: "Thank you.",
          fields: [
            { key: newId(), type: "name", label: "Your name", required: true, width: "full" },
          ] as never,
        },
        settings: { saveContacts: false, confirmationFieldKey: null },
      });
      return forms.publish(w, { formId: made.id, expectedRowVersion: made.rowVersion });
    });
    const submissionId = newId();
    const fileId = newId();
    await direct`
      insert into app.form_submissions (
        org_id, community_id, id, form_id, version_id, reference, token, is_minor, submitted_at,
        person_id, answers
      ) values (
        ${w.orgId}::uuid, ${w.communityId}::uuid, ${submissionId}::uuid, ${form.id}::uuid,
        ${form.published!.id}::uuid, '20261214-ABCDEF', ${newId()}::uuid, false, ${CLOCK.toISOString()},
        ${personId}::uuid, ${Buffer.from([1, 2, 3])}
      )
    `;
    await direct`
      insert into app.files (
        org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
        created_by, created_at, updated_at
      ) values (
        ${w.orgId}::uuid, ${w.communityId}::uuid, ${fileId}::uuid, 'form_attachment',
        'application/pdf', 10, 'ready', ${`files/${fileId}`}, null, ${CLOCK.toISOString()}, ${CLOCK.toISOString()}
      )
    `;
    await direct`
      insert into app.form_submission_files (
        org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
        created_at, expires_at, claimed_at
      ) values (
        ${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${form.id}::uuid,
        ${form.published!.id}::uuid, ${newId()}::uuid, ${fileId}::uuid, ${submissionId}::uuid,
        ${CLOCK.toISOString()}, ${CLOCK.toISOString()}, ${CLOCK.toISOString()}
      )
    `;
    await withRequest({ requestId: REQUEST_ID }, () =>
      forms.deleteForm(w, { formId: form.id, actorUserId: newId() }),
    );

    const { token } = await signIn(w, email);
    expect((await remove(w, token)).status).toBe(200);
    await drain();

    const left = await direct`
      select 1 from app.form_submissions where id = ${submissionId}::uuid
    `;
    expect(left).toHaveLength(0);
    // The file lost its enquiry, and the release sees it on the deleted form.
    const released: string[] = [];
    const port = {
      discard: async (_tx: unknown, _scope: unknown, id: string) => {
        released.push(id);
      },
      sweepStale: async () => 0,
    };
    await createFormFiles({
      sql: app as never,
      port: port as never,
      clock: { now: () => CLOCK },
    }).releaseFiles(w, { limit: 10 });
    expect(released).toEqual([fileId]);
  });

  it("delete removes the objects of the photos on the contact's life events", async () => {
    const w = await world("del-photo");
    const email = address();
    const personId = await contact(w, { email });
    const store = new FakeObjectStore();
    const cdn = new FakePublicFileCdn();
    const filesFor = (sql: unknown) => createFilesService({ sql: sql as typeof app, store, cdn });

    const staff = {
      userId: randomUUID(),
      permissions: ["people.manage", "people.restricted.read"],
    };
    const picture = jpeg();
    const files = filesFor(app);
    const created = await files.createUpload(w, staff, {
      purpose: "life_event_photo",
      contentType: "image/jpeg",
      size: picture.length,
      sweep: false,
    });
    store.put(uploadKey(w, created.uploadId), picture, "image/jpeg");
    await files.completeUpload(w, staff, created.uploadId);
    const photos = {
      files: createLifeEventFilesPort(files),
      fileIds: [created.uploadId],
      noChildrenConfirmed: true,
      childView: "admin" as const,
    };
    await prepareLifeEventPhotos(app, w, { personId, photos });
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, (tx) =>
        createLifeEvent(tx, kms, KEY_ARN, {
          personId,
          title: "Wedding",
          type: "marriage",
          date: "2020-02-02",
          photos,
          actorUserId: staff.userId,
          now: CLOCK,
        }),
      ),
    );
    expect(store.objects.size).toBeGreaterThan(0);

    const withFiles = new Map(
      memberRoutes({
        ...memberDeps(deferred),
        records: {
          sealer: createRecordsSealer({ kms: () => kms, keyArn: KEY_ARN }),
          files: filesFor,
        },
      }).map((route) => [route.pattern, route.handle as never]),
    );
    const { token } = await signIn(w, email);
    const answer = await post(
      "/v1/member/account/delete",
      { community: w.communityId },
      { headers: { authorization: `Bearer ${token}` }, use: withFiles },
    );
    await drain();
    expect(answer.status).toBe(200);
    expect([...store.objects.keys()]).toEqual([]);
    const left = await withAppTransaction(
      app,
      w,
      (tx) => tx<{ n: number }[]>`select count(*)::int as n from app.files`,
    );
    expect(left[0]?.n).toBe(0);
  });

  it("delete leaves an account that another organisation uses open, and ends only this community's sessions", async () => {
    const a = await world("del-a");
    const b = await world("del-b");
    const email = address();
    await contact(a, { email });
    await contact(b, { email });
    const first = await signIn(a, email);
    const second = await signIn(b, email);
    expect(second.userId).toBe(first.userId);
    expect((await remove(a, first.token)).status).toBe(200);
    await drain();
    const sessions = await direct`
      select member_community_id::text as community, (revoked_at is null) as live
      from identity.sessions where user_id = ${first.userId}::uuid and kind = 'member'
    `;
    expect(sessions.find((s) => s.community === a.communityId)?.live).toBe(false);
    expect(sessions.find((s) => s.community === b.communityId)?.live).toBe(true);
    // The account still signs in to the other community: its other contact and membership stay.
    expect(await countPersons(b, email)).toBe(1);
    const stillThere = await direct`
      select count(*)::int as n from app.organisation_members
      where org_id = ${b.orgId}::uuid and user_id = ${first.userId}::uuid
    `;
    expect(stillThere[0]?.n).toBe(1);
    const open = await direct`select name from identity.users where id = ${first.userId}::uuid`;
    expect(open).toHaveLength(1);
  });

  it("delete refuses a community admin with 403 staff_account and deletes nothing", async () => {
    const w = await world("del-staff");
    const email = address();
    await contact(w, { email });
    const { token, userId } = await signIn(w, email);
    const owner = newId();
    const inWorld = <T>(run: Parameters<typeof withAppTransaction<T>>[2]) =>
      withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, w, run));
    await inWorld((tx) => bootstrapOwner(tx, { now: CLOCK, userId: owner, actorUserId: owner }));
    // A role reaches an app member only through an invitation they accept.
    const stub = new MemoryInvitationAddresses(() => CLOCK);
    const invitationId = newId();
    const created = await inWorld((tx) =>
      createInvitation(tx, stub, {
        invitationId,
        actorUserId: owner,
        address: email,
        roleKey: "community_admin",
        now: CLOCK,
      }),
    );
    stub.userAddresses.set(userId, email);
    await inWorld((tx) =>
      acceptInvitation(tx, stub, {
        token: created.token,
        code: created.code,
        userId,
        now: CLOCK,
      }),
    );
    deleted.length = 0;
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(403);
    expect(answer.json).toEqual({ error: "staff_account" });
    expect(await countPersons(w, email)).toBe(1);
    expect(deleted).toHaveLength(0);
  });

  it("delete refuses a platform operator with 403 staff_account and deletes nothing", async () => {
    const w = await world("del-op");
    const email = address();
    await contact(w, { email });
    const { token, userId } = await signIn(w, email);
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at, enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        now() - interval '2 hours', now() - interval '1 hour', now() - interval '1 hour', ${null}
      )
    `;
    try {
      deleted.length = 0;
      const answer = await remove(w, token);
      await drain();
      expect(answer.status).toBe(403);
      expect(answer.json).toEqual({ error: "staff_account" });
      expect(await countPersons(w, email)).toBe(1);
      expect(deleted).toHaveLength(0);
    } finally {
      await direct`delete from identity.operator_events where user_id = ${userId}::uuid`;
      await direct`delete from identity.operator_grants where user_id = ${userId}::uuid`;
    }
  });

  it("delete refuses a sole guardian with 409 sole_guardian, deletes nothing and sends nothing", async () => {
    const w = await world("del-guard");
    const email = address();
    const { personId } = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now: CLOCK,
          label: null,
          actorUserId: null,
        });
        const parent = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: true,
          householdId: household.householdId,
          dateOfBirth: null,
          givenName: "Pat",
          familyName: "Parent",
          email,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
        const child = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId: household.householdId,
          dateOfBirth: "2018-03-02",
          givenName: "Kid",
          familyName: "Parent",
          email: `kid.${sfx}.${counter}@example.test`,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
        await tx`
          insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
          values (${newId()}, ${w.orgId}, ${w.communityId}, ${household.householdId}, ${parent.personId}, ${child.personId}, true, false, true, false)
        `;
        return { personId: parent.personId };
      }),
    );
    void personId;
    const { token } = await signIn(w, email);
    deleted.length = 0;
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(409);
    expect(answer.json).toEqual({ error: "sole_guardian" });
    expect(await countPersons(w, email)).toBe(1);
    expect(deleted).toHaveLength(0);
    // The token still works: nothing was ended.
    expect((await remove(w, token)).status).toBe(409);
  });

  // A parent in a family, with the sign-in the delete route needs.
  async function familyParent(
    w: World,
  ): Promise<{ personId: string; householdId: string; email: string }> {
    const email = address();
    const made = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now: CLOCK,
          label: "Pat Family",
          actorUserId: null,
        });
        const parent = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: true,
          householdId: household.householdId,
          dateOfBirth: null,
          givenName: "Pat",
          familyName: "Parent",
          email,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
        return { personId: parent.personId, householdId: household.householdId };
      }),
    );
    return { ...made, email };
  }

  // What the app's add does, for the signed-in account's contact.
  function addInApp(
    w: World,
    who: { personId: string; userId: string },
    fields: { relationship: string; givenName: string; birthYear?: number },
  ): Promise<string> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const added = await addFamilyMemberIn(tx, kms, KEY_ARN, {
          now: CLOCK,
          actorUserId: who.userId,
          callerPersonId: who.personId,
          familyName: "Parent",
          ...fields,
        });
        return added.personId;
      }),
    );
  }

  async function stillThere(w: World, ids: string[]): Promise<string[]> {
    const found = await direct`
      select id::text as id from app.persons
      where org_id = ${w.orgId}::uuid and id = any(${ids}::uuid[])
    `;
    return found.map((row) => row.id as string).sort();
  }

  it("delete also deletes the child and the adult the parent added in the app, and audits exactly the ids that went", async () => {
    const w = await world("del-added");
    const parent = await familyParent(w);
    const { token, userId } = await signIn(w, parent.email);
    const who = { personId: parent.personId, userId };
    const son = await addInApp(w, who, { relationship: "Son", givenName: "Pip", birthYear: 2015 });
    const spouse = await addInApp(w, who, { relationship: "Spouse", givenName: "Sam" });
    // Kept: a child the parent added who has a second visible guardian, and a person someone else
    // added to the family.
    const shared = await addInApp(w, who, {
      relationship: "Daughter",
      givenName: "Dot",
      birthYear: 2016,
    });
    const other = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const second = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: true,
          householdId: parent.householdId,
          dateOfBirth: null,
          givenName: "Una",
          familyName: "Other",
          email: null,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
        await tx`
          insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
          values (${newId()}, ${w.orgId}, ${w.communityId}, ${parent.householdId}, ${second.personId}, ${shared}, true, false, true, false)
        `;
        return second.personId;
      }),
    );
    deleted.length = 0;
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual({ deleted: true });
    // The parent, the child and the spouse are gone. The shared child and the other adult stay.
    expect(await stillThere(w, [parent.personId, son, spouse, shared, other])).toEqual(
      [shared, other].sort(),
    );
    const audit = await direct`
      select target_ids::text[] as target_ids
      from app.audit_events where action = 'access.member.self_deleted' and actor_id = ${userId}::uuid
    `;
    expect(audit).toHaveLength(1);
    expect([...(audit[0]?.target_ids as string[])].sort()).toEqual(
      [userId, parent.personId, son, spouse].sort(),
    );
  });

  it("delete still works for a parishioner whose family staff have deleted, and takes what they added", async () => {
    const w = await world("del-gone");
    const parent = await familyParent(w);
    const { token, userId } = await signIn(w, parent.email);
    const spouse = await addInApp(
      w,
      { personId: parent.personId, userId },
      { relationship: "Spouse", givenName: "Sam" },
    );
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const home = await tx<{ version: number }[]>`
          select version from app.households where id = ${parent.householdId}::uuid
        `;
        await hideHousehold(tx, {
          householdId: parent.householdId,
          version: home[0]?.version ?? 1,
          actorUserId: newId(),
        });
      }),
    );
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(200);
    expect(await stillThere(w, [parent.personId, spouse])).toEqual([]);
  });

  it("delete refuses a parent who is the only guardian of a child staff added, and deletes none of their additions", async () => {
    const w = await world("delsk");
    const parent = await familyParent(w);
    const { token, userId } = await signIn(w, parent.email);
    const spouse = await addInApp(
      w,
      { personId: parent.personId, userId },
      { relationship: "Spouse", givenName: "Sam" },
    );
    const staffChild = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const child = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId: parent.householdId,
          dateOfBirth: "2018-03-02",
          givenName: "Kid",
          familyName: "Parent",
          email: null,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
        await tx`
          insert into app.guardian_links (id, org_id, community_id, household_id, guardian_person_id, child_person_id, consent, pickup, view, manage)
          values (${newId()}, ${w.orgId}, ${w.communityId}, ${parent.householdId}, ${parent.personId}, ${child.personId}, true, false, true, false)
        `;
        return child.personId;
      }),
    );
    deleted.length = 0;
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(409);
    expect(answer.json).toEqual({ error: "sole_guardian" });
    expect(await stillThere(w, [parent.personId, spouse, staffChild])).toEqual(
      [parent.personId, spouse, staffChild].sort(),
    );
    const audit = await direct`
      select count(*)::int as n from app.audit_events
      where action = 'access.member.self_deleted' and actor_id = ${userId}::uuid
    `;
    expect(audit[0]?.n).toBe(0);
    expect(deleted).toHaveLength(0);
  });

  it("start gives a minor contact's address no code, and a code forced for it enrols no one", async () => {
    const w = await world("minor");
    const email = address();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const household = await createHousehold(tx, kms, KEY_ARN, {
          now: CLOCK,
          label: null,
          actorUserId: null,
        });
        await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId: household.householdId,
          dateOfBirth: "2012-05-06",
          givenName: "Kid",
          familyName: "Minor",
          email,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
      }),
    );
    sent.length = 0;
    expect((await start(w, email)).status).toBe(204);
    await drain();
    expect(sent).toHaveLength(0);
    const challenges = await direct`
      select count(*)::int as n from identity.otp_challenges where community_id = ${w.communityId}::uuid
    `;
    expect(challenges[0]?.n).toBe(0);

    // A code made for the address anyway (here past the eligibility check) still enrols no one:
    // the contact is not a visible adult, so verify answers as it does for a wrong code.
    let forced = "";
    const started = await startMemberSignIn(
      identity as never,
      kms,
      KEY_ARN,
      {
        send: (message: { code: string }) => {
          forced = message.code;
          return Promise.resolve();
        },
      } as never,
      {
        email,
        communityId: w.communityId,
        eligible: true,
        siteTitle: "Synthetic parish",
        now: new Date(),
      },
    );
    await started.send?.();
    expect(forced).toMatch(/^\d{6}$/);
    const answer = await verify(w, email, forced);
    expect(answer.status).toBe(422);
    expect(answer.json).toEqual({ error: "code_invalid" });
    const enrolled = await direct`
      select
        (select count(*)::int from app.organisation_members where org_id = ${w.orgId}::uuid) +
        (select count(*)::int from app.user_links where org_id = ${w.orgId}::uuid) as n
    `;
    expect(enrolled[0]?.n).toBe(0);
  });

  it("delete answers 401 and deletes nothing when staff make the signed-in contact a minor", async () => {
    const w = await world("del-minor");
    const email = address();
    const personId = await contact(w, { email });
    const { token, userId } = await signIn(w, email);
    // The staff edit, as the database sees it: the contact is now a minor.
    const householdId = newId();
    const blob = Buffer.from("0123456789abcdef0123456789abcdef");
    await direct`insert into app.households (id, org_id, community_id) values (${householdId}, ${w.orgId}, ${w.communityId})`;
    await direct`
      update app.persons
      set is_minor = true, age_basis = 'unknown', household_id = ${householdId}::uuid,
          given_name = null, family_name = null,
          given_name_restricted = ${blob}, family_name_restricted = ${blob}
      where id = ${personId}::uuid and org_id = ${w.orgId}::uuid
    `;
    deleted.length = 0;
    const answer = await remove(w, token);
    await drain();
    expect(answer.status).toBe(401);
    expect(deleted).toHaveLength(0);
    const persons = await direct`
      select count(*)::int as n from app.persons where id = ${personId}::uuid
    `;
    expect(persons[0]?.n).toBe(1);
    const links = await direct`
      select count(*)::int as n from app.user_links where user_id = ${userId}::uuid
    `;
    expect(links[0]?.n).toBe(1);
    const user = await direct`select name from identity.users where id = ${userId}::uuid`;
    expect(user).toHaveLength(1);
    const live = await direct`
      select count(*)::int as n from identity.sessions where user_id = ${userId}::uuid and revoked_at is null
    `;
    expect(live[0]?.n).toBe(1);
  });

  it("delete still answers 200 when the confirmation email fails, and logs the class only", async () => {
    const w = await world("del-mail");
    const email = address();
    await contact(w, { email });
    const { token } = await signIn(w, email);
    accountMailMode = "fail";
    logs.length = 0;
    try {
      const answer = await remove(w, token);
      await drain();
      expect(answer.status).toBe(200);
    } finally {
      accountMailMode = "ok";
    }
    const failed = logs.find((l) => l.message === "member_account_mail_failed");
    expect(failed?.fields).toEqual({ errorClass: "TypeError" });
    expect(await countPersons(w, email)).toBe(0);
  });

  it("delete still answers 200 when the close fails, logs member_close_failed with the account id, and the token is then refused", async () => {
    const w = await world("del-close");
    const email = address();
    await contact(w, { email });
    const { token, userId } = await signIn(w, email);
    logs.length = 0;
    // The identity calls of one delete: the session read, the address and operator read, the close.
    failIdentityCall = 3;
    let answer: { status: number };
    try {
      answer = await remove(w, token);
    } finally {
      failIdentityCall = null;
    }
    await drain();
    expect(answer.status).toBe(200);
    const failed = logs.find((l) => l.message === "member_close_failed");
    expect(failed?.fields).toEqual({ accountId: userId, errorClass: "RangeError" });
    expect(await countPersons(w, email)).toBe(0);
    expect((await remove(w, token)).status).toBe(401);
  });

  // ---- RSVPs through the handlers (A10d3a) ---------------------------------------------------

  // The app route runs inside a request context, which the audit row needs for its request id.
  const rsvpHandlers = () => {
    const handlers = memberHandlers(memberDeps(deferred));
    return {
      ...handlers,
      rsvp: (input: Parameters<typeof handlers.rsvp>[0]) =>
        withRequest({ requestId: randomUUID() }, () => handlers.rsvp(input)),
    };
  };
  const day = (offset: number): string =>
    new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  async function seedOpenEvent(
    w: World,
    over: {
      capacity?: number | null;
      status?: "draft" | "published";
      publishAt?: Date | null;
      requireRsvp?: boolean;
      startOffset?: number;
      title?: string;
    } = {},
  ): Promise<string> {
    const id = newId();
    const status = over.status ?? "published";
    const publishAt =
      status === "published" ? (over.publishAt ?? new Date(Date.now() - 3_600_000)) : null;
    const offset = over.startOffset ?? 3;
    await withAppTransaction(direct, w, async (tx) => {
      await tx`
        insert into app.events (
          org_id, community_id, id, title, description, categories, tags,
          start_date, start_time, end_date, end_time, location_type,
          address, city, state, postcode, capacity, require_rsvp,
          status, publish_at, views, author_user_id, created_at, updated_at
        ) values (
          ${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid,
          ${over.title ?? "Synthetic Event"}, 'Seeded event.', ${["Community"]}::text[], ${[]}::text[],
          ${day(offset)}::date, '11:30'::time, ${day(offset)}::date, '14:30'::time,
          'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
          ${over.capacity ?? null}, ${over.requireRsvp ?? true},
          ${status}, ${publishAt?.toISOString() ?? null}::timestamptz, 0, ${newId()}::uuid, now(), now()
        )
      `;
    });
    return id;
  }

  async function member(w: World): Promise<{ token: string; userId: string; personId: string }> {
    const email = address();
    const personId = await contact(w, { email });
    const { token, userId } = await signIn(w, email);
    return { token, userId, personId };
  }

  const call = (w: World, token: string | undefined) => ({
    communityId: w.communityId,
    accessToken: token,
    address: IP_SENTINEL as string | undefined,
  });

  /** Holds an event's delete open until `run` is waiting for it, then lets it commit. */
  async function behindDelete<T>(
    scope: { orgId: string; communityId: string },
    eventId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    let holding = () => {};
    let open = () => {};
    const held = new Promise<void>((resolve) => (holding = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    const repo = createEventsRepository({
      sql: app as never,
      people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
      now: () => new Date(),
    });
    const deleting = withRequest({ requestId: newId() }, () =>
      repo.delete(
        { orgId: scope.orgId, communityId: scope.communityId },
        { id: eventId, actorUserId: newId() },
        {
          onCommitting: async () => {
            holding();
            await gate;
          },
        },
      ),
    );
    await held;
    const racing = run();
    for (let turn = 0; ; turn += 1) {
      const [waiting] = await direct<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `;
      if (waiting!.n > 0) break;
      expect(turn, "the write never waited for the delete").toBeLessThan(500);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    open();
    await deleting;
    return racing;
  }

  async function rsvpRows(eventId: string) {
    return direct<{ person_id: string; status: string; source: string }[]>`
      select person_id::text, status, source from app.event_rsvps
      where event_id = ${eventId}::uuid order by created_at, id
    `;
  }

  it("rsvp, my RSVPs and status: each member sees and changes only their own RSVP", async () => {
    const w = await world("rsvp-own");
    const a = await member(w);
    const b = await member(w);
    const ev = await seedOpenEvent(w, { title: "Parish Fete" });
    const h = rsvpHandlers();
    // A caller-supplied person id, naming the other member, is never read.
    const first = await h.rsvp({
      ...call(w, a.token),
      eventId: ev,
      status: "attending",
      personId: b.personId,
    } as never);
    expect(first).toEqual({ kind: "done" });
    expect(await h.rsvp({ ...call(w, b.token), eventId: ev, status: "declined" })).toEqual({
      kind: "done",
    });
    expect(await rsvpRows(ev)).toEqual([
      { person_id: a.personId, status: "attending", source: "member" },
      { person_id: b.personId, status: "declined", source: "member" },
    ]);
    const mineA = await h.myRsvps(call(w, a.token));
    const mineB = await h.myRsvps(call(w, b.token));
    expect(mineA).toMatchObject({ kind: "list", items: [{ eventId: ev, status: "attending" }] });
    expect(mineB).toMatchObject({ kind: "list", items: [{ eventId: ev, status: "declined" }] });
    expect(await h.rsvpStatus({ ...call(w, a.token), eventId: ev })).toEqual({
      kind: "status",
      rsvp: "attending",
    });
    // A changes the status; B's RSVP is untouched.
    expect(await h.rsvp({ ...call(w, a.token), eventId: ev, status: "maybe" })).toEqual({
      kind: "done",
    });
    expect(await h.rsvpStatus({ ...call(w, b.token), eventId: ev })).toEqual({
      kind: "status",
      rsvp: "declined",
    });
    expect(await h.rsvpStatus({ ...call(w, a.token), eventId: ev })).toEqual({
      kind: "status",
      rsvp: "maybe",
    });
  });

  it("refuses a token for another community with unauthenticated, for all three", async () => {
    const a = await world("rs-two-a");
    const b = await world("rs-two-b");
    const email = address();
    await contact(a, { email });
    await contact(b, { email });
    const inA = await signIn(a, email);
    // The same account is also linked and active in B, so only the token's own binding stops it.
    const inB = await signIn(b, email);
    expect(inB.userId).toBe(inA.userId);
    const ev = await seedOpenEvent(b);
    const h = rsvpHandlers();
    expect(await h.rsvp({ ...call(b, inA.token), eventId: ev, status: "attending" })).toEqual({
      kind: "unauthenticated",
    });
    expect(await h.myRsvps(call(b, inA.token))).toEqual({ kind: "unauthenticated" });
    expect(await h.rsvpStatus({ ...call(b, inA.token), eventId: ev })).toEqual({
      kind: "unauthenticated",
    });
    expect(await rsvpRows(ev)).toEqual([]);
  });

  it("refuses no token, a dead token and a staff token with unauthenticated", async () => {
    const w = await world("rsvp-auth");
    const ev = await seedOpenEvent(w);
    const { userId } = await member(w);
    const hour = 3_600_000;
    const tenant = (
      await createSessionWithoutRecord(identity, kms, KEY_ARN, {
        userId,
        now: new Date(),
        kind: "tenant",
        factor: "otp_totp",
      } as never)
    ).accessToken;
    const h = rsvpHandlers();
    void hour;
    for (const token of [undefined, "not-a-token", tenant]) {
      expect(await h.rsvp({ ...call(w, token), eventId: ev, status: "attending" })).toEqual({
        kind: "unauthenticated",
      });
      expect(await h.myRsvps(call(w, token))).toEqual({ kind: "unauthenticated" });
      expect(await h.rsvpStatus({ ...call(w, token), eventId: ev })).toEqual({
        kind: "unauthenticated",
      });
    }
  });

  it("answers blocked for a deactivated member", async () => {
    const w = await world("rs-block");
    const m = await member(w);
    const ev = await seedOpenEvent(w);
    await direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${m.userId}::uuid
    `;
    const h = rsvpHandlers();
    expect(await h.rsvp({ ...call(w, m.token), eventId: ev, status: "attending" })).toEqual({
      kind: "blocked",
    });
    expect(await h.myRsvps(call(w, m.token))).toEqual({ kind: "blocked" });
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: ev })).toEqual({ kind: "blocked" });
    expect(await rsvpRows(ev)).toEqual([]);
  });

  it("answers not_available for a community without module.engagement", async () => {
    const w = await world("rs-noeng", true, false);
    const m = await member(w);
    const ev = await seedOpenEvent(w);
    const h = rsvpHandlers();
    expect(await h.rsvp({ ...call(w, m.token), eventId: ev, status: "attending" })).toEqual({
      kind: "not_available",
    });
    expect(await h.myRsvps(call(w, m.token))).toEqual({ kind: "not_available" });
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: ev })).toEqual({
      kind: "not_available",
    });
  });

  it("answers rate_limited for the 21st RSVP in a minute, with and without a client address", async () => {
    const h = rsvpHandlers();
    for (const withAddress of [true, false]) {
      const w = await world(withAddress ? "rsvp-rl-a" : "rsvp-rl-b");
      const m = await member(w);
      const ev = await seedOpenEvent(w);
      const input = {
        ...call(w, m.token),
        address: withAddress ? IP_SENTINEL : undefined,
        eventId: ev,
      };
      for (let n = 0; n < 20; n += 1) {
        expect((await h.rsvp({ ...input, status: "attending" })).kind).toBe("done");
      }
      expect(await h.rsvp({ ...input, status: "attending" })).toEqual({ kind: "rate_limited" });
    }
  });

  it("answers unauthenticated, not unavailable, when the contact is hidden between the access check and the write", async () => {
    const h = rsvpHandlers();
    const w = await world("rs-gone");
    const m = await member(w);
    const ev = await seedOpenEvent(w);
    const args = (status: string) => ({ ...call(w, m.token), eventId: ev, status });
    expect(await h.rsvp(args("attending"))).toEqual({ kind: "done" });
    // The next RSVP call makes app checkouts for the target, the limiter, the access check and the
    // write. The contact is hidden just before the last one.
    let seen = 0;
    const APP_CHECKOUTS_BEFORE_WRITE = 3;
    beforeAppCheckout = async () => {
      seen += 1;
      if (seen === APP_CHECKOUTS_BEFORE_WRITE + 1) {
        await direct`update app.persons set deleted_at = now(), deleted_by = ${m.userId}::uuid where id = ${m.personId}::uuid`;
      }
    };
    try {
      expect(await h.rsvp(args("declined"))).toEqual({ kind: "unauthenticated" });
    } finally {
      beforeAppCheckout = null;
    }
    expect((await rsvpRows(ev)).map((r) => r.status)).toEqual(["attending"]);
  });

  it("answers not_found for an RSVP made while the event is being deleted", async () => {
    const h = rsvpHandlers();
    const w = await world("rs-race");
    const m = await member(w);
    const ev = await seedOpenEvent(w);
    const answer = await behindDelete(w, ev, () =>
      h.rsvp({ ...call(w, m.token), eventId: ev, status: "attending" }),
    );
    expect(answer).toEqual({ kind: "not_found" });
    expect(await rsvpRows(ev)).toEqual([]);
  });

  it("hides a deleted event's RSVP from the app, and account deletion still removes it", async () => {
    const h = rsvpHandlers();
    const w = await world("rs-del");
    const m = await member(w);
    const ev = await seedOpenEvent(w);
    expect(await h.rsvp({ ...call(w, m.token), eventId: ev, status: "attending" })).toEqual({
      kind: "done",
    });
    await withRequest({ requestId: randomUUID() }, () =>
      createEventsRepository({
        sql: app as never,
        people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
        now: () => new Date(),
      }).delete({ orgId: w.orgId, communityId: w.communityId }, { id: ev, actorUserId: newId() }),
    );
    expect(await h.myRsvps(call(w, m.token))).toMatchObject({ kind: "list", items: [] });
    for (const answer of [
      await h.rsvpStatus({ ...call(w, m.token), eventId: ev }),
      await h.rsvp({ ...call(w, m.token), eventId: ev, status: "declined" }),
    ]) {
      expect(answer).toEqual({ kind: "not_found" });
    }
    expect((await rsvpRows(ev)).map((r) => r.status)).toEqual(["attending"]);
    expect((await remove(w, m.token)).status).toBe(200);
    await drain();
    expect(await rsvpRows(ev)).toEqual([]);
  });

  it("writes one audit row when an app RSVP adds a row, and none for a status change or a repeat", async () => {
    const h = rsvpHandlers();
    const w = await world("rs-audit");
    const m = await member(w);
    const ev = await seedOpenEvent(w);
    const args = (status: string) => ({ ...call(w, m.token), eventId: ev, status });
    const audit = () =>
      direct<{ action: string; purpose: string; actor_kind: string; target_ids: string[] }[]>`
        select action, purpose, actor_kind, target_ids::text[] as target_ids
        from app.audit_events
        where org_id = ${w.orgId}::uuid and action = 'engagement.event.rsvp_added'
      `;
    expect(await audit()).toEqual([]);
    expect(await h.rsvp(args("maybe"))).toEqual({ kind: "done" });
    const [row] = await rsvpRows(ev);
    expect(await audit()).toEqual([
      {
        action: "engagement.event.rsvp_added",
        purpose: "engagement.event.rsvp_added",
        actor_kind: "system",
        target_ids: [ev, expect.any(String)],
      },
    ]);
    expect(row?.source).toBe("member");
    expect(await h.rsvp(args("attending"))).toEqual({ kind: "done" });
    expect(await h.rsvp(args("attending"))).toEqual({ kind: "done" });
    expect(await audit()).toHaveLength(1);
  });

  it("counts the RSVP limit per account, so a second member at the same address is not limited", async () => {
    const h = rsvpHandlers();
    const w = await world("rs-rl-two");
    const first = await member(w);
    const second = await member(w);
    const ev = await seedOpenEvent(w);
    const same = (token: string) => ({ ...call(w, token), eventId: ev, status: "attending" });
    expect(same(first.token).address).toBe(same(second.token).address);
    for (let n = 0; n < 20; n += 1) {
      expect((await h.rsvp(same(first.token))).kind).toBe("done");
    }
    expect(await h.rsvp(same(first.token))).toEqual({ kind: "rate_limited" });
    expect(await h.rsvp(same(second.token))).toEqual({ kind: "done" });
  });

  it("answers not_found for a closed event, one without RSVPs, an unknown id and a non-UUID id", async () => {
    const w = await world("rs-close");
    const m = await member(w);
    const ended = await seedOpenEvent(w, { startOffset: -3 });
    const noRsvp = await seedOpenEvent(w, { requireRsvp: false });
    const draft = await seedOpenEvent(w, { status: "draft" });
    const h = rsvpHandlers();
    for (const eventId of [ended, noRsvp, draft, newId(), "not-a-uuid", "../x"]) {
      expect(await h.rsvp({ ...call(w, m.token), eventId, status: "attending" })).toEqual({
        kind: "not_found",
      });
    }
    expect(await rsvpRows(ended)).toEqual([]);
  });

  it("answers invalid_status for a status core does not know, and full for a full event", async () => {
    const w = await world("rs-stat");
    const a = await member(w);
    const b = await member(w);
    const ev = await seedOpenEvent(w, { capacity: 1 });
    const h = rsvpHandlers();
    for (const status of ["Going", "Attending", "not going", ""]) {
      expect(await h.rsvp({ ...call(w, a.token), eventId: ev, status })).toEqual({
        kind: "invalid_status",
      });
    }
    expect(await h.rsvp({ ...call(w, a.token), eventId: ev, status: "attending" })).toEqual({
      kind: "done",
    });
    expect(await h.rsvp({ ...call(w, b.token), eventId: ev, status: "attending" })).toEqual({
      kind: "full",
    });
    expect(await rsvpRows(ev)).toHaveLength(1);
  });

  it("my-status: a draft or not-yet-published event is not_found, an ended event answers", async () => {
    const w = await world("rs-mystat");
    const m = await member(w);
    const draft = await seedOpenEvent(w, { status: "draft" });
    const future = await seedOpenEvent(w, { publishAt: new Date(Date.now() + 3_600_000) });
    const ended = await seedOpenEvent(w, { startOffset: -3 });
    await withAppTransaction(direct, w, async (tx) => {
      await tx`
        insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
        values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${ended}::uuid,
          ${m.personId}::uuid, 'maybe', 'member', null, now())
      `;
    });
    const h = rsvpHandlers();
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: draft })).toEqual({
      kind: "not_found",
    });
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: future })).toEqual({
      kind: "not_found",
    });
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: "nope" })).toEqual({
      kind: "not_found",
    });
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: ended })).toEqual({
      kind: "status",
      rsvp: "maybe",
    });
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: newId() })).toEqual({
      kind: "not_found",
    });
    const plain = await seedOpenEvent(w);
    expect(await h.rsvpStatus({ ...call(w, m.token), eventId: plain })).toEqual({
      kind: "status",
      rsvp: null,
    });
  });
});
