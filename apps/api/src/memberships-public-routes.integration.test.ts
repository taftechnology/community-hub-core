import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  publicMembershipJoinReadResponse,
  publicMembershipPlansResponse,
} from "@community-hub/contracts/memberships";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter, createOriginsRepository } from "@community-hub/forms";
import {
  createLedgerRepository,
  createPaymentsRepository,
  readMembershipPaymentBySessionIn,
  type DonorSealer,
  type LedgerPaymentRead,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { createMembershipPayments, createPlanIn, parsePlan } from "@community-hub/membership";
import type { CheckoutInput } from "@community-hub/payments";
import { PaymentError } from "@community-hub/payments";
import {
  recordStripeEmailsOff,
  registerGivingAccount,
  suspendCommunity,
} from "@community-hub/tenancy";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Role } from "./checkout.js";
import { storedZoneIn } from "./community-zone.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { GIVING_WEBHOOK_PATH, givingWebhookRoutes } from "./giving-webhook.js";
import { createMemberContactResolver } from "./membership-join.js";
import { membershipsPublicRoutes } from "./memberships-public-routes.js";
import { createMembershipsSealer } from "./memberships-sealer.js";
import { startServer } from "./server.js";
import * as fx from "./test-support/giving-stripe-events.js";
import type { TurnstileResult } from "./turnstile.js";

// Joining a parish online (spec "Joining and paying online"): the public routes, the real contact
// lookup and the signed webhook, over real Postgres. Everything here is synthetic.

/** Failures no real input can time: each is thrown once by the named module function. */
const faults = vi.hoisted(() => ({ accountNotReady: false, savingFails: false }));

vi.mock("@community-hub/giving", async (importOriginal) => {
  const real = await importOriginal<typeof import("@community-hub/giving")>();
  return {
    ...real,
    openMembershipPaymentIn: (...args: Parameters<typeof real.openMembershipPaymentIn>) => {
      if (faults.accountNotReady) {
        faults.accountNotReady = false;
        throw new real.CheckoutRefusal("payments_not_ready");
      }
      return real.openMembershipPaymentIn(...args);
    },
  };
});

vi.mock("@community-hub/membership", async (importOriginal) => {
  const real = await importOriginal<typeof import("@community-hub/membership")>();
  return {
    ...real,
    joinWithoutPaymentIn: (...args: Parameters<typeof real.joinWithoutPaymentIn>) => {
      if (faults.savingFails) {
        faults.savingFails = false;
        throw new Error("synthetic failure");
      }
      return real.joinWithoutPaymentIn(...args);
    },
  };
});

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const WEBHOOKS_HOSTNAME = "webhooks.au.example.test";
const ORIGIN = "https://parish.example.org";
const OTHER_ORIGIN = "https://elsewhere.example.org";
const RETURN_ORIGIN = "https://sites.example.org";
const PORT = 18799;
const WEBHOOK_SECRET = "whsec_synthetic_" + "test_secret_000000000000";
/** 13:00 on 14 December 2026 in Sydney. */
const CLOCK = new Date("2026-12-14T02:00:00Z");
const TODAY = "2026-12-14";
/** A price no id or time is likely to hold, so a log can be searched for it. */
const ANNUAL = 73_913;
const MONTHLY = 2_417;

const here = path.dirname(fileURLToPath(import.meta.url));
const runtime = JSON.parse(
  readFileSync(path.resolve(here, "../../../packages/db/test/.runtime.json"), "utf8"),
) as { productOnlyUrl: string; passwords: { app: string; platform: string } };
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
}

function envFor(port: number): ServiceEnv {
  const pem = readFileSync(path.join(here, "../certs/rds-ap-southeast-2-bundle.pem"), "utf8");
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME,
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
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

type Scope = { orgId: string; communityId: string };
type World = {
  readonly scope: Scope;
  readonly account: string;
  readonly annual: string;
  readonly monthly: string;
  readonly draft: string;
  readonly cheap: string;
};
type Answer = { status: number; text: string; headers: Headers };

describe("joining a parish online", { timeout: 180_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server;

  const kmsPort = createLocalKmsPort();
  const kms = () => kmsPort;
  const sealer = createMembershipsSealer({ kms, keyArn: KEY_ARN });

  const state = {
    turnstile: "passed" as TurnstileResult,
    paymentsEnabled: true,
    providerFails: false,
    refusal: null as "account_not_ready" | "fee_not_supported" | null,
    now: CLOCK,
    /** Hold the new payment's row from another connection while the provider refuses. */
    holdPayment: false,
  };
  let releasePayment: (() => Promise<void>) | null = null;

  /**
   * A key-share lock: `markFailed` can still update the row, while the `for update skip locked`
   * read that follows passes over it.
   */
  async function hold(reference: string): Promise<void> {
    const other = await direct.reserve();
    await other`begin`;
    const held = await other`
      select 1 from app.payments where reference = ${reference} for key share
    `;
    expect(held).toHaveLength(1);
    releasePayment = async () => {
      await other`rollback`;
      other.release();
    };
  }
  const now = () => state.now;
  const resolveContact = createMemberContactResolver({ kms, keyArn: KEY_ARN, now });
  const logs: unknown[] = [];
  const checkouts: { account: string; input: CheckoutInput; session: string }[] = [];
  const reads = new Map<string, LedgerPaymentRead>();

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    role === "platform" ? run(platform as never) : run(app as never);

  const unused = async (): Promise<never> => {
    throw new Error("never called for a membership payment");
  };
  const donorSealer: DonorSealer = { seal: unused, open: unused, index: unused };
  const log = (message: string, fields?: unknown) => {
    logs.push({ message, fields });
  };

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    platform = createPlaintextPlatformSql(roleUrl("platform"));
    app = createPlaintextAppSql(roleUrl("app"));
    server = startServer({
      env: envFor(PORT),
      routes: [
        ...membershipsPublicRoutes({
          checkout: checkout as never,
          now,
          apiHostname: API_HOSTNAME,
          log,
          guardLog: log,
          config: {
            turnstileSecret: "synthetic-secret-value",
            limiterKey: new Uint8Array(32).fill(7),
          },
          verifyTurnstile: () => Promise.resolve(state.turnstile),
          get paymentsEnabled() {
            return state.paymentsEnabled;
          },
          sealer,
          resolveContact,
          provider: {
            createCheckout: async (account, input) => {
              if (state.providerFails) {
                throw new PaymentError("provider_unavailable");
              }
              if (state.holdPayment) {
                await hold(input.reference);
              }
              if (state.refusal !== null) {
                throw new PaymentError(state.refusal);
              }
              const session = `cs_test_${newId().replaceAll("-", "")}`;
              checkouts.push({ account, input, session });
              return {
                url: `https://checkout.example.test/${session}`,
                providerRef: session,
              } as never;
            },
          },
          returnOrigin: () => Promise.resolve(RETURN_ORIGIN),
          limiter: (sql) => createFormsRateLimiter({ sql: sql as never, now }),
          payments: (sql) => createPaymentsRepository({ sql: sql as never, now }),
        }),
        ...givingWebhookRoutes({
          checkout: checkout as never,
          webhooksHostname: WEBHOOKS_HOSTNAME,
          webhookSecret: async () => WEBHOOK_SECRET,
          log,
          ledger: (sql) =>
            createLedgerRepository({
              sql: sql as never,
              now,
              sealer: donorSealer,
              provider: {
                getPayment: async (_account, intent) => {
                  const read = reads.get(intent);
                  if (read === undefined) {
                    throw new Error("unknown intent");
                  }
                  return read as never;
                },
                refundPlatformFee: unused,
                getAccountStatus: unused,
              },
              membership: createMembershipPayments({
                sealer,
                now,
                resolveContact,
                timeZone: storedZoneIn,
              }),
            }),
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
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    await direct?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await app?.end({ timeout: 1 });
  });

  beforeEach(() => {
    state.turnstile = "passed";
    state.paymentsEnabled = true;
    state.providerFails = false;
    state.refusal = null;
    state.holdPayment = false;
    faults.accountNotReady = false;
    faults.savingFails = false;
    state.now = CLOCK;
    logs.length = 0;
  });

  // ---- The community -----------------------------------------------------------------------

  async function setPackage(scope: Scope, keys: readonly string[]) {
    const planKey = `synth_join_${newId().slice(-12)}`;
    await upsertPlan(platform as never, {
      key: planKey,
      entitlements: keys.map((key) => ({ key, limit: null })),
    });
    await assignPlan(platform as never, { organisationId: scope.orgId, planKey, now: CLOCK });
  }

  async function newWorld(
    options: {
      entitlements?: readonly string[];
      billing?: "active" | "canceled";
      account?: boolean;
    } = {},
  ): Promise<World> {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.replaceAll("-", "").slice(-12);
    const scope = { orgId, communityId };
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`mpj-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`mpj-${tag}`}, 'au')
      `;
    });
    await setPackage(scope, options.entitlements ?? ["module.membership", "module.giving"]);
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, ${options.billing ?? "active"})
    `;
    await createOriginsRepository({ sql: app as never }).save(scope, [ORIGIN], CLOCK);
    const account = `acct_synth${tag}`;
    if (options.account !== false) {
      await registerGivingAccount(platform as never, {
        providerAccountId: account,
        communityId,
        now: CLOCK,
      });
      await recordStripeEmailsOff(platform as never, {
        communityId,
        operatorUserId: newId(),
        now: CLOCK,
      });
      await direct`
        insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
        values (${orgId}::uuid, ${communityId}::uuid, ${account}, 'ready')
      `;
    }
    const addPlan = async (over: Record<string, unknown>) => {
      const fields = parsePlan({
        // Digits become letters: an id in a plan name must not collide or look like an amount.
        name: `Plan ${newId()
          .slice(-12)
          .replace(/\d/g, (digit) => "ghijklmnop"[Number(digit)]!)}`,
        type: "annual",
        priceCents: ANNUAL,
        partYearPrice: false,
        status: "published",
        description: "Synthetic plan",
        features: ["One"],
        ...over,
      } as Parameters<typeof parsePlan>[0]);
      const made = await withRequest({ requestId: newId() }, () =>
        withAppTransaction(app, scope, (tx) =>
          createPlanIn(tx, { actorUserId: newId(), now: CLOCK, fields }),
        ),
      );
      return made.id;
    };
    return {
      scope,
      account,
      annual: await addPlan({}),
      monthly: await addPlan({ type: "monthly", priceCents: MONTHLY }),
      draft: await addPlan({ status: "draft" }),
      cheap: await addPlan({ priceCents: 99 }),
    };
  }

  // ---- Requests ----------------------------------------------------------------------------

  let caller = 0;
  const address = () => {
    caller += 1;
    return `198.51.100.${caller % 250}`;
  };

  async function send(
    pathName: string,
    init: { method?: string; headers?: Record<string, string>; body?: string } = {},
  ): Promise<Answer> {
    const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, init);
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  const unique = () => newId().replaceAll("-", "").slice(-10);

  const joinBody = (world: World, over: Record<string, unknown> = {}) => ({
    community: world.scope.communityId,
    plan_id: world.annual,
    name: "Sentinelgiven Sentinelfamily",
    email: `sentinel.${unique()}@example.org`,
    phone: `0491 570 ${String(100 + (caller % 800))}`,
    notes: "sentinelnote",
    adult: true,
    starts_on: TODAY,
    return_path: "/membership/thanks",
    turnstile_token: "synthetic-token",
    ...over,
  });

  const post = (body: unknown, headers: Record<string, string | null> = {}) => {
    const all: Record<string, string | null> = {
      "content-type": "application/json",
      "x-community-hub-hostname": API_HOSTNAME,
      "x-community-hub-client-ip": address(),
      origin: ORIGIN,
      ...headers,
    };
    return send("/v1/public/memberships/join", {
      method: "POST",
      headers: Object.fromEntries(
        Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
      ),
      body: JSON.stringify(body),
    });
  };

  const get = (pathName: string, headers: Record<string, string> = {}) =>
    send(pathName, {
      headers: {
        "x-community-hub-hostname": API_HOSTNAME,
        "x-community-hub-client-ip": address(),
        ...headers,
      },
    });

  const plansOf = (communityId: string, headers: Record<string, string> = {}) =>
    get(`/v1/public/memberships/plans?community=${communityId}`, headers);
  const readOf = (communityId: string, session: string) =>
    get(`/v1/public/memberships/join/${session}?community=${communityId}`);

  async function webhook(
    type: string,
    object: Record<string, unknown>,
    account: string,
  ): Promise<number> {
    const event = fx.stripeEvent(type, object, { id: `evt_synth_${unique()}`, account });
    const payload = JSON.stringify(event);
    const answer = await send(GIVING_WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": WEBHOOKS_HOSTNAME,
        "stripe-signature": Stripe.webhooks.generateTestHeaderString({
          payload,
          secret: WEBHOOK_SECRET,
        }),
      },
      body: payload,
    });
    return answer.status;
  }

  const paidSession = (world: World, made: (typeof checkouts)[number]) =>
    webhook(
      "checkout.session.completed",
      fx.checkoutSession({
        id: made.session,
        reference: made.input.reference,
        amount: made.input.amountMinor,
        paymentIntent: `pi_${unique()}`,
      }),
      world.account,
    );

  /** Opens a payment through the route and answers what reached the provider. */
  async function opened(world: World, over: Record<string, unknown> = {}) {
    const before = checkouts.length;
    const body = joinBody(world, over);
    const answer = await post(body);
    expect(answer.status).toBe(201);
    expect(checkouts).toHaveLength(before + 1);
    return { body, answer, made: checkouts[before]! };
  }

  // ---- What is stored ----------------------------------------------------------------------

  async function counts(scope: Scope) {
    const [row] = await direct<
      { persons: number; memberships: number; requests: number; payments: number }[]
    >`
      select
        (select count(*)::int from app.persons where org_id = ${scope.orgId}) as persons,
        (select count(*)::int from app.memberships where org_id = ${scope.orgId}) as memberships,
        (select count(*)::int from app.membership_payments where org_id = ${scope.orgId}) as requests,
        (select count(*)::int from app.payments where org_id = ${scope.orgId}) as payments
    `;
    return { ...row };
  }

  const NOTHING = { persons: 0, memberships: 0, requests: 0, payments: 0 };

  const members = (scope: Scope) =>
    direct<{ person_id: string; status: string; starts_on: string; ends_on: string }[]>`
      select m.person_id::text as person_id, m.status,
        t.starts_on::text as starts_on, t.ends_on::text as ends_on
      from app.memberships m
      join app.membership_terms t on t.org_id = m.org_id and t.membership_id = m.id
      where m.org_id = ${scope.orgId}
      order by t.starts_on
    `;

  const requests = (scope: Scope) =>
    direct<{ state: string; attention_reason: string | null; amount_cents: number }[]>`
      select state, attention_reason, amount_cents from app.membership_payments
      where org_id = ${scope.orgId} order by created_at, id
    `;

  const paymentStatuses = async (scope: Scope) =>
    (
      await direct<{ status: string }[]>`
        select status from app.payments where org_id = ${scope.orgId}
      `
    ).map((row) => row.status);

  const personRow = async (id: string) =>
    JSON.stringify((await direct`select * from app.persons where id = ${id}`)[0]);

  /** A contact made as a member of the public makes one: by the real lookup. */
  async function contact(scope: Scope, email: string, phone: string | null, name = "Known") {
    const id = await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, scope, (tx) =>
        resolveContact(tx, {
          ...scope,
          requestId: newId(),
          givenName: name,
          familyName: "Contact",
          email,
          phone,
        }),
      ),
    );
    expect(id).not.toBeNull();
    return id!;
  }

  async function hide(id: string) {
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid where id = ${id}`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }

  /**
   * Turns a contact into a child's who still holds the address: the lookup must never answer it.
   */
  async function makeChild(scope: Scope, id: string) {
    const household = newId();
    await direct`insert into app.households (id, org_id, community_id) values (${household}, ${scope.orgId}, ${scope.communityId})`;
    const sealed = Buffer.from("0123456789abcdef0123456789abcdef");
    await direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`
        update app.persons
        set is_minor = true, age_basis = 'unknown', household_id = ${household},
          given_name = null, family_name = null,
          given_name_restricted = ${sealed}, family_name_restricted = ${sealed}
        where id = ${id}
      `;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
  }

  // ---- The list of plans -------------------------------------------------------------------

  describe("the public list of plans", () => {
    it("shows published plans only, by an allow-list of fields", async () => {
      const world = await newWorld();
      const answer = await plansOf(world.scope.communityId);
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      const body = JSON.parse(answer.text) as { plans: Record<string, unknown>[] };
      expect(publicMembershipPlansResponse.safeParse(body).success).toBe(true);
      expect(body.plans.map((plan) => plan["id"])).toEqual([
        world.annual,
        world.monthly,
        world.cheap,
      ]);
      expect(Object.keys(body.plans[0]!).sort()).toEqual([
        "description",
        "features",
        "id",
        "name",
        "partYearPrice",
        "priceCents",
        "termStartMonth",
        "type",
      ]);
    });

    it("needs module.membership and a community that is not suspended, and serves a read-only one", async () => {
      const without = await newWorld({ entitlements: ["module.giving"] });
      expect((await plansOf(without.scope.communityId)).status).toBe(404);
      const readOnly = await newWorld({ billing: "canceled" });
      expect((await plansOf(readOnly.scope.communityId)).status).toBe(200);
      const suspended = await newWorld();
      await suspendCommunity(platform as never, {
        communityId: suspended.scope.communityId,
        reason: "other",
        operatorUserId: newId(),
        now: CLOCK,
      });
      expect((await plansOf(suspended.scope.communityId)).status).toBe(404);
      expect((await plansOf(newId())).status).toBe(404);
    });

    it("answers a listed website with its origin, and an unlisted one with nothing", async () => {
      const world = await newWorld();
      const listed = await plansOf(world.scope.communityId, { origin: ORIGIN });
      expect(listed.status).toBe(200);
      expect(listed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      const unlisted = await plansOf(world.scope.communityId, { origin: OTHER_ORIGIN });
      expect(unlisted.status).toBe(404);
      expect(unlisted.headers.get("access-control-allow-origin")).toBeNull();
      expect(
        (await get(`/v1/public/memberships/plans?community=${world.scope.communityId}&x=1`)).status,
      ).toBe(400);
    });
  });

  // ---- Refusals ----------------------------------------------------------------------------

  describe("joining", () => {
    it("is refused without the 18 tick, with an amount or another field, and writes nothing", async () => {
      const world = await newWorld();
      for (const over of [
        { adult: false },
        { adult: undefined },
        { amount_cents: 100 },
        { amount: 1 },
      ]) {
        const answer = await post(joinBody(world, over));
        expect([answer.status, answer.text]).toEqual([400, ""]);
      }
      expect(await counts(world.scope)).toEqual(NOTHING);
    });

    it("needs Turnstile and a listed website, and writes nothing without them", async () => {
      const world = await newWorld();
      const before = checkouts.length;
      state.turnstile = "failed";
      expect((await post(joinBody(world))).status).toBe(403);
      state.turnstile = "unavailable";
      expect((await post(joinBody(world))).status).toBe(503);
      state.turnstile = "passed";
      const absent = await post(joinBody(world), { origin: null });
      const unlisted = await post(joinBody(world), { origin: OTHER_ORIGIN });
      expect([absent.status, absent.text]).toEqual([404, ""]);
      expect([unlisted.status, unlisted.text]).toEqual([404, ""]);
      expect(absent.headers.get("access-control-allow-origin")).toBeNull();
      expect((await post(joinBody(world), { "x-community-hub-client-ip": "" })).status).toBe(503);
      expect(await counts(world.scope)).toEqual(NOTHING);
      expect(checkouts).toHaveLength(before);
    });

    it("is limited per caller", async () => {
      const world = await newWorld();
      const headers = { "x-community-hub-client-ip": "203.0.113.9" };
      for (let i = 0; i < 10; i += 1) {
        expect((await post(joinBody(world, { name: "One" }), headers)).status).toBe(422);
      }
      const limited = await post(joinBody(world), headers);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("60");
      expect(await counts(world.scope)).toEqual(NOTHING);
    });

    it("needs a writable, unsuspended community with module.membership, and a published plan", async () => {
      const before = checkouts.length;
      const without = await newWorld({ entitlements: ["module.giving"] });
      const readOnly = await newWorld({ billing: "canceled" });
      const suspended = await newWorld();
      await suspendCommunity(platform as never, {
        communityId: suspended.scope.communityId,
        reason: "other",
        operatorUserId: newId(),
        now: CLOCK,
      });
      const world = await newWorld();
      for (const [w, over] of [
        [without, {}],
        [readOnly, {}],
        [suspended, {}],
        [world, { plan_id: world.draft }],
        [world, { plan_id: newId() }],
      ] as const) {
        const answer = await post(joinBody(w, over));
        expect([answer.status, answer.text]).toEqual([404, ""]);
        expect(await counts(w.scope)).toEqual(NOTHING);
      }
      expect(checkouts).toHaveLength(before);
    });

    it("names a wrong field and never repeats its value", async () => {
      const world = await newWorld();
      for (const [over, fields] of [
        [{ name: "Sentinelmononym" }, ["name"]],
        [{ email: "sentinel-not-an-address" }, ["email"]],
        [{ phone: "sentinel-phone" }, ["phone"]],
        [{ notes: "sentinel".repeat(300) }, ["notes"]],
        [{ starts_on: "2026-12-13" }, ["starts_on"]],
        [{ starts_on: undefined }, ["starts_on"]],
        [{ name: "x", email: "y" }, ["name", "email"]],
      ] as const) {
        const answer = await post(joinBody(world, over));
        expect(answer.status).toBe(422);
        expect(JSON.parse(answer.text)).toEqual({ error: "invalid_answers", fields });
        expect(answer.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      }
      expect(await counts(world.scope)).toEqual(NOTHING);
    });
  });

  // ---- Payment not offered -----------------------------------------------------------------

  describe("where payment is not offered", () => {
    it("saves a Pending member and makes no payment, whichever reason it is", async () => {
      const before = checkouts.length;
      const switched = await newWorld();
      const noGiving = await newWorld({ entitlements: ["module.membership"] });
      const noAccount = await newWorld({ account: false });
      const cheap = await newWorld();
      for (const [world, over, enabled] of [
        [switched, {}, false],
        [noGiving, {}, true],
        [noAccount, {}, true],
        [cheap, { plan_id: cheap.cheap }, true],
      ] as const) {
        state.paymentsEnabled = enabled;
        const answer = await post(joinBody(world, over));
        expect([answer.status, JSON.parse(answer.text)]).toEqual([201, { saved: true }]);
        // The contact was found or made, so there is no request for staff to look at.
        expect(await counts(world.scope)).toEqual({
          persons: 1,
          memberships: 1,
          requests: 0,
          payments: 0,
        });
        expect((await members(world.scope))[0]!.status).toBe("pending");
      }
      expect(checkouts).toHaveLength(before);
    });

    it("answers a stranger, a member, a child's email and an unmatched payer the same", async () => {
      state.paymentsEnabled = false;
      const world = await newWorld();
      const member = `member.${unique()}@example.org`;
      await contact(world.scope, member, null);
      expect((await post(joinBody(world, { email: member }))).status).toBe(201);
      // Two people: the email is one's and the phone another's.
      const byEmail = `two.${unique()}@example.org`;
      await contact(world.scope, byEmail, null);
      await contact(world.scope, `other.${unique()}@example.org`, "0491 570 006");
      const deleted = `gone.${unique()}@example.org`;
      await hide(await contact(world.scope, deleted, null));
      const child = `child.${unique()}@example.org`;
      await makeChild(world.scope, await contact(world.scope, child, null));

      const answers = [];
      for (const [email, phone] of [
        [`stranger.${unique()}@example.org`, "0491 570 156"],
        [member, "0491 570 157"],
        [child, "0491 570 158"],
        [byEmail, "0491 570 006"],
        [deleted, "0491 570 159"],
      ]) {
        const answer = await post(joinBody(world, { email, phone }));
        const headers = Object.fromEntries(answer.headers);
        delete headers["date"];
        answers.push({ status: answer.status, text: answer.text, headers });
      }
      expect(answers[0]).toMatchObject({ status: 201, text: JSON.stringify({ saved: true }) });
      for (const answer of answers) {
        expect(answer).toEqual(answers[0]);
      }
    });

    it("never changes an existing contact's details", async () => {
      state.paymentsEnabled = false;
      const world = await newWorld();
      const email = `keep.${unique()}@example.org`;
      const id = await contact(world.scope, email, "0491 570 110");
      const before = await personRow(id);
      expect(
        (await post(joinBody(world, { email, phone: "0491 570 110", name: "Another Name" })))
          .status,
      ).toBe(201);
      expect(await personRow(id)).toBe(before);
      expect((await members(world.scope))[0]!.person_id).toBe(id);
    });

    it("never links by phone when the typed email's index is refused", async () => {
      const world = await newWorld();
      await contact(world.scope, `has.${unique()}@example.org`, "0491 570 111");
      const found = await withRequest({ requestId: newId() }, () =>
        withAppTransaction(app, world.scope, (tx) =>
          resolveContact(tx, {
            ...world.scope,
            requestId: newId(),
            givenName: "Pat",
            familyName: "Sample",
            email: "not-an-address",
            phone: "0491 570 111",
          }),
        ),
      );
      expect(found).toBeNull();
    });
  });

  // ---- Paying ------------------------------------------------------------------------------

  describe("where payment is offered", () => {
    it("sends the provider nothing about the person, at the server's own amount", async () => {
      const world = await newWorld();
      const { body, answer, made } = await opened(world);
      expect(JSON.parse(answer.text)).toEqual({
        url: `https://checkout.example.test/${made.session}`,
      });
      expect(made.account).toBe(world.account);
      const [plan] = await direct<{ name: string }[]>`
        select name from app.membership_plans where id = ${world.annual}
      `;
      expect(made.input).toEqual({
        reference: expect.any(String),
        amountMinor: ANNUAL,
        frequency: "once",
        description: plan!.name,
        successUrl: `${RETURN_ORIGIN}/membership/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${RETURN_ORIGIN}/membership/thanks`,
        collectBillingAddress: false,
        kind: "membership",
      });
      const sent = JSON.stringify(made);
      for (const value of [body.email, body.phone, "Sentinel", "sentinelnote"]) {
        expect(sent).not.toContain(value);
      }
      const monthly = await opened(world, { plan_id: world.monthly, starts_on: undefined });
      expect(monthly.made.input).toMatchObject({ frequency: "month", amountMinor: MONTHLY });
    });

    it("works out a part-year price itself", async () => {
      const world = await newWorld();
      await direct`
        update app.membership_plans set part_year_price = true, term_start_month = 7
        where id = ${world.annual}
      `;
      const { made } = await opened(world);
      expect(made.input.amountMinor).toBeLessThan(ANNUAL);
      expect((await requests(world.scope))[0]!.amount_cents).toBe(made.input.amountMinor);
    });

    it("makes a member only on Stripe's confirmation: the return page changes nothing", async () => {
      const world = await newWorld();
      const { made } = await opened(world);
      const waiting = { persons: 0, memberships: 0, requests: 1, payments: 1 };
      for (let i = 0; i < 2; i += 1) {
        const read = await readOf(world.scope.communityId, made.session);
        expect(read.status).toBe(200);
        expect(JSON.parse(read.text)).toEqual({
          status: "pending",
          amountCents: ANNUAL,
          planName: made.input.description,
        });
      }
      expect(await counts(world.scope)).toEqual(waiting);

      expect(await paidSession(world, made)).toBe(200);
      expect(await counts(world.scope)).toEqual({ ...waiting, persons: 1, memberships: 1 });
      const [member] = await members(world.scope);
      expect(member).toMatchObject({ status: "active", starts_on: TODAY });
      const [person] = await direct<{ source: string }[]>`
        select source from app.persons where id = ${member!.person_id}
      `;
      expect(person).toEqual({ source: "membership" });
      const paid = await readOf(world.scope.communityId, made.session);
      expect(publicMembershipJoinReadResponse.safeParse(JSON.parse(paid.text)).success).toBe(true);
      expect(JSON.parse(paid.text)).toEqual({
        status: "paid",
        amountCents: ANNUAL,
        planName: made.input.description,
      });
    });

    it("answers the read for a membership payment of this community only", async () => {
      const world = await newWorld();
      const other = await newWorld();
      const { made } = await opened(world);
      expect((await readOf(other.scope.communityId, made.session)).status).toBe(404);
      expect((await readOf(world.scope.communityId, "cs_test_unknown")).status).toBe(404);
      expect((await readOf(world.scope.communityId, "bad%20id")).status).toBe(404);
      // The community is in the query itself: as a superuser, past row security, another
      // community of the same organisation still finds nothing.
      const found = (communityId: string) =>
        direct.begin((tx) =>
          readMembershipPaymentBySessionIn(
            tx as never,
            { orgId: world.scope.orgId, communityId },
            made.session,
          ),
        );
      expect(await found(world.scope.communityId)).not.toBeNull();
      expect(await found(newId())).toBeNull();
      await direct`update app.payments set purpose = 'donation' where org_id = ${world.scope.orgId}`;
      expect((await readOf(world.scope.communityId, made.session)).status).toBe(404);
    });

    it("links a known contact without changing it", async () => {
      const world = await newWorld();
      const email = `known.${unique()}@example.org`;
      const id = await contact(world.scope, email, "0491 570 112");
      const before = await personRow(id);
      const { made } = await opened(world, {
        email,
        phone: "0491 570 112",
        name: "Another Name",
      });
      expect(await paidSession(world, made)).toBe(200);
      expect((await members(world.scope))[0]).toMatchObject({ person_id: id, status: "active" });
      expect(await personRow(id)).toBe(before);
      expect((await counts(world.scope)).persons).toBe(1);
    });

    it("keeps the money for staff where there is no single contact to use", async () => {
      for (const kind of ["deleted", "two"] as const) {
        const world = await newWorld();
        const email = `${kind}.${unique()}@example.org`;
        let phone = "0491 570 113";
        const id = await contact(world.scope, email, null);
        if (kind === "deleted") {
          await hide(id);
        } else {
          phone = "0491 570 114";
          await contact(world.scope, `second.${unique()}@example.org`, phone);
        }
        const persons = (await counts(world.scope)).persons;
        const { made } = await opened(world, { email, phone });
        expect(await paidSession(world, made), kind).toBe(200);
        expect(await counts(world.scope), kind).toMatchObject({ persons, memberships: 0 });
        expect((await requests(world.scope))[0], kind).toMatchObject({
          state: "attention",
          attention_reason: "no_single_contact",
        });
        expect(await paymentStatuses(world.scope)).toEqual(["paid"]);
        expect(
          JSON.parse((await readOf(world.scope.communityId, made.session)).text),
        ).toMatchObject({ status: "paid" });
      }
    });

    it("never matches a child's contact: the payer gets one of their own", async () => {
      const world = await newWorld();
      const email = `child.${unique()}@example.org`;
      const child = await contact(world.scope, email, null);
      await makeChild(world.scope, child);
      const before = await personRow(child);
      const { made } = await opened(world, { email });
      expect(await paidSession(world, made)).toBe(200);
      expect(await counts(world.scope)).toMatchObject({ persons: 2, memberships: 1 });
      expect((await members(world.scope))[0]!.person_id).not.toBe(child);
      expect(await personRow(child)).toBe(before);
    });

    it("honours a payment whatever was turned off after it was opened", async () => {
      const cases: Record<string, (world: World) => Promise<unknown>> = {
        switch: async () => {
          state.paymentsEnabled = false;
        },
        package: (world) => setPackage(world.scope, []),
        readOnly: (world) => platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${world.scope.orgId}::uuid
        `,
        suspension: (world) =>
          suspendCommunity(platform as never, {
            communityId: world.scope.communityId,
            reason: "other",
            operatorUserId: newId(),
            now: CLOCK,
          }),
      };
      for (const [name, turnOff] of Object.entries(cases)) {
        state.paymentsEnabled = true;
        const world = await newWorld();
        const { made } = await opened(world);
        await turnOff(world);
        expect(await paidSession(world, made), name).toBe(200);
        expect((await members(world.scope))[0], name).toMatchObject({ status: "active" });
      }
    });

    it("leaves the payment failed and no member when the provider fails", async () => {
      const world = await newWorld();
      state.providerFails = true;
      const answer = await post(joinBody(world));
      expect([answer.status, JSON.parse(answer.text)]).toEqual([
        502,
        { error: "provider_unavailable" },
      ]);
      expect(await paymentStatuses(world.scope)).toEqual(["failed"]);
      expect(await counts(world.scope)).toMatchObject({ persons: 0, memberships: 0 });
    });

    /** Request rows that still hold anything about the payer. */
    const named = async (scope: Scope) =>
      (
        await direct`
          select 1 from app.membership_payments
          where org_id = ${scope.orgId}
            and (name is not null or email is not null or phone is not null or notes is not null)
        `
      ).length;

    it("saves a Pending member when the account stops being ready before the write", async () => {
      const world = await newWorld();
      faults.accountNotReady = true;
      const answer = await post(joinBody(world));
      expect([answer.status, JSON.parse(answer.text)]).toEqual([201, { saved: true }]);
      expect(await counts(world.scope)).toEqual({
        persons: 1,
        memberships: 1,
        requests: 0,
        payments: 0,
      });
      expect((await members(world.scope))[0]!.status).toBe("pending");
    });

    it.each([
      ["account_not_ready", "annual"],
      ["fee_not_supported", "monthly"],
    ] as const)(
      "saves a Pending member once when GivingJar answers %s, naming nobody in the attempt",
      async (refusal, plan) => {
        const world = await newWorld();
        state.refusal = refusal;
        const answer = await post(joinBody(world, { plan_id: world[plan] }));
        expect([answer.status, JSON.parse(answer.text)]).toEqual([201, { saved: true }]);
        expect(await counts(world.scope)).toMatchObject({
          persons: 1,
          memberships: 1,
          payments: 1,
        });
        expect((await members(world.scope))[0]!.status).toBe("pending");
        expect(await paymentStatuses(world.scope)).toEqual(["failed"]);
        expect(await named(world.scope)).toBe(0);
        // What is left is the unpaid stub, so a late payment would still be listed.
        expect(await requests(world.scope)).toMatchObject([
          { state: "waiting", attention_reason: null },
        ]);
      },
    );

    it("lists a second try by the same person under Needs attention", async () => {
      const world = await newWorld();
      state.refusal = "fee_not_supported";
      const again = { plan_id: world.monthly, email: `twice.${unique()}@example.org` };
      const first = await post(joinBody(world, again));
      const second = await post(joinBody(world, again));
      expect([second.status, second.text]).toEqual([first.status, first.text]);
      expect(await counts(world.scope)).toMatchObject({ persons: 1, memberships: 1 });
      expect(
        (await requests(world.scope)).filter((row) => row.state === "attention"),
      ).toMatchObject([{ attention_reason: "already_has_plan" }]);
      expect(await named(world.scope)).toBe(1);
    });

    it("leaves the payment failed when saving the Pending member fails too", async () => {
      const world = await newWorld();
      state.refusal = "account_not_ready";
      faults.savingFails = true;
      expect((await post(joinBody(world))).status).toBe(500);
      expect(await paymentStatuses(world.scope)).toEqual(["failed"]);
      expect(await counts(world.scope)).toMatchObject({ persons: 0, memberships: 0 });
    });

    it("never answers saved when the payment's row is held and nothing was saved", async () => {
      const world = await newWorld();
      state.refusal = "account_not_ready";
      state.holdPayment = true;
      try {
        const answer = await post(joinBody(world));
        expect([answer.status, answer.text]).toEqual([500, ""]);
      } finally {
        await releasePayment?.();
        releasePayment = null;
      }
      expect(await paymentStatuses(world.scope)).toEqual(["failed"]);
      expect(await counts(world.scope)).toEqual({
        persons: 0,
        memberships: 0,
        requests: 1,
        payments: 1,
      });
    });

    it("takes a later monthly payment, in the community's own day", async () => {
      const world = await newWorld();
      await direct`
        insert into app.community_profiles
          (org_id, community_id, site_title, time_zone, updated_at, updated_by_user_id)
        values (${world.scope.orgId}, ${world.scope.communityId}, 'Synthetic parish',
          'Australia/Perth', ${CLOCK.toISOString()}, ${newId()})
      `;
      // 01:00 on the 14th in Sydney, 22:00 on the 13th in Perth.
      state.now = new Date("2026-12-13T14:00:00Z");
      const { made } = await opened(world, { plan_id: world.monthly, starts_on: undefined });
      const subscription = `sub_${unique()}`;
      const month = async (at: Date) => {
        state.now = at;
        const intent = `pi_${unique()}`;
        reads.set(intent, {
          status: "succeeded",
          subscriptionId: subscription,
          reference: made.input.reference,
          amountMinor: MONTHLY,
        } as LedgerPaymentRead);
        return webhook(
          "payment_intent.succeeded",
          fx.paymentIntent({ id: intent, amount: MONTHLY }),
          world.account,
        );
      };
      expect(
        await webhook(
          "checkout.session.completed",
          fx.checkoutSession({
            id: made.session,
            reference: made.input.reference,
            mode: "subscription",
            amount: MONTHLY,
            subscription,
          }),
          world.account,
        ),
      ).toBe(200);
      expect((await counts(world.scope)).memberships).toBe(0);
      expect(await month(state.now)).toBe(200);
      expect(await members(world.scope)).toEqual([
        expect.objectContaining({
          status: "active",
          starts_on: "2026-12-13",
          ends_on: "2027-01-12",
        }),
      ]);
      expect(await month(new Date("2027-01-13T02:00:00Z"))).toBe(200);
      expect((await members(world.scope)).map((row) => [row.starts_on, row.ends_on])).toEqual([
        ["2026-12-13", "2027-01-12"],
        ["2027-01-13", "2027-02-12"],
      ]);
      expect(await paymentStatuses(world.scope)).toEqual(["paid", "paid"]);
    });

    it("logs no name, email, phone, note, session id or amount", async () => {
      const world = await newWorld();
      const written: string[] = [];
      const spies = [process.stdout, process.stderr].map((stream) => {
        const real = stream.write.bind(stream);
        return vi.spyOn(stream, "write").mockImplementation(((chunk: unknown, ...rest: never[]) => {
          written.push(String(chunk));
          return real(chunk as string, ...rest);
        }) as typeof stream.write);
      });
      let body;
      let made;
      try {
        ({ body, made } = await opened(world));
        await readOf(world.scope.communityId, made.session);
        expect(await paidSession(world, made)).toBe(200);
        await readOf(world.scope.communityId, made.session);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
      const seen = JSON.stringify([logs, written]);
      expect(logs.length).toBeGreaterThan(3);
      for (const value of [
        "Sentinel",
        "sentinel",
        body.phone,
        made.session,
        String(ANNUAL),
        world.scope.communityId,
      ]) {
        expect(seen).not.toContain(value);
      }
    });
  });
});
