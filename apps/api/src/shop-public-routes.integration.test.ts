import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ORDER_LABELS, createOrderPayments, type ShopSealer } from "@community-hub/commerce";
import {
  publicShopBasketChanged,
  publicShopOrderResponse,
  publicShopProductResponse,
  publicShopProductsResponse,
} from "@community-hub/contracts/shop";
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
  type DonorSealer,
  type LedgerPaymentRead,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import type { CheckoutInput } from "@community-hub/payments";
import { PaymentError } from "@community-hub/payments";
import {
  recordStripeEmailsOff,
  registerGivingAccount,
  suspendCommunity,
} from "@community-hub/tenancy";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { createFormSealer } from "./forms-sealer.js";
import { GIVING_WEBHOOK_PATH, givingWebhookRoutes } from "./giving-webhook.js";
import { startServer } from "./server.js";
import { createBuyerContactResolver } from "./shop-checkout.js";
import { shopPublicRoutes } from "./shop-public-routes.js";
import * as fx from "./test-support/giving-stripe-events.js";
import type { TurnstileResult } from "./turnstile.js";

// Buying from the parish shop (spec 2026-12-28-commerce, "Buying"): the public routes, the real
// contact lookup and the signed webhook, over real Postgres. Everything here is synthetic.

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
const FILES_BASE = "https://files.example.test";
const PORT = 18805;
const WEBHOOK_SECRET = "whsec_synthetic_" + "test_secret_000000000000";
const CLOCK = new Date("2027-03-10T01:00:00Z");
/** Prices no id or time is likely to hold, so a log can be searched for them. */
const PRICE = 73_913;
const GST_FREE_PRICE = 2_417;
const COST = 61_111;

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
  readonly category: string;
  /** A$739.13, with GST. */
  readonly candle: string;
  /** A$24.17, without GST. */
  readonly card: string;
  readonly soldOut: string;
  readonly draft: string;
  readonly inactive: string;
  readonly deleted: string;
};
type Answer = { status: number; text: string; headers: Headers };
type Line = { productId: string; quantity: number };

describe("buying from the parish shop", { timeout: 180_000 }, () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server;

  const kmsPort = createLocalKmsPort();
  const kms = () => kmsPort;
  const sealer: ShopSealer = createFormSealer({ kms, keyArn: KEY_ARN });

  const state = {
    turnstile: "passed" as TurnstileResult,
    paymentsEnabled: true,
    refusal: null as
      "provider_unavailable" | "account_not_ready" | "fee_not_supported" | "other" | null,
  };
  const now = () => CLOCK;
  const resolveContact = createBuyerContactResolver({ kms, keyArn: KEY_ARN, now });
  const logs: unknown[] = [];
  const checkouts: { account: string; input: CheckoutInput; session: string }[] = [];
  const reads = new Map<string, LedgerPaymentRead>();

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> =>
    role === "platform" ? run(platform as never) : run(app as never);

  const unused = async (): Promise<never> => {
    throw new Error("never called for an order payment");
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
        ...shopPublicRoutes({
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
          publicBaseUrl: FILES_BASE,
          provider: {
            createCheckout: async (account, input) => {
              if (state.refusal === "other") {
                throw new Error("synthetic failure");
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
              order: createOrderPayments({ sealer, resolveContact, now }),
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
    state.refusal = null;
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

  type WorldOptions = {
    entitlements?: readonly string[];
    billing?: "active" | "canceled";
    account?: boolean;
    emailsOff?: boolean;
    accountStatus?: "ready" | "in_progress";
    pickup?: string | null;
    gst?: boolean;
  };

  async function newProduct(
    scope: Scope,
    fields: {
      name: string;
      price?: number;
      status?: string;
      gstFree?: boolean;
      category?: string | null;
      deleted?: boolean;
      at?: number;
    },
  ): Promise<string> {
    const id = newId();
    const at = new Date(CLOCK.getTime() - (fields.at ?? 0) * 60_000).toISOString();
    await direct`
      insert into app.shop_products
        (org_id, community_id, id, version, status, name, sku, category_id, description,
         price_cents, cost_cents, featured, gst_free, created_by, created_at, updated_at, deleted_at)
      values (${scope.orgId}, ${scope.communityId}, ${id}, 1, ${fields.status ?? "active"},
        ${fields.name}, ${`sku-${id.slice(-12)}`}, ${fields.category ?? null}, 'Synthetic thing',
        ${fields.price ?? PRICE}, ${COST}, false, ${fields.gstFree ?? false}, ${newId()}, ${at},
        ${at}, ${fields.deleted === true ? at : null})
    `;
    return id;
  }

  async function newWorld(options: WorldOptions = {}): Promise<World> {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.replaceAll("-", "").slice(-12);
    const scope = { orgId, communityId };
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`shp-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`shp-${tag}`}, 'au')
      `;
    });
    await setPackage(scope, options.entitlements ?? ["module.commerce", "module.giving"]);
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
      if (options.emailsOff !== false) {
        await recordStripeEmailsOff(platform as never, {
          communityId,
          operatorUserId: newId(),
          now: CLOCK,
        });
      }
      await direct`
        insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
        values (${orgId}::uuid, ${communityId}::uuid, ${account},
          ${options.accountStatus ?? "ready"})
      `;
    }
    await direct`
      insert into app.shop_settings (org_id, community_id, pickup_text, prices_include_gst)
      values (${orgId}, ${communityId},
        ${options.pickup === undefined ? "Collect at the office" : options.pickup},
        ${options.gst ?? false})
    `;
    const category = newId();
    const hidden = newId();
    for (const [id, name] of [
      [category, "Candles"],
      [hidden, "Secretcategory"],
    ] as const) {
      await direct`
        insert into app.shop_categories
          (org_id, community_id, id, version, name, description, colour, created_by, created_at,
           updated_at)
        values (${orgId}, ${communityId}, ${id}, 1, ${name}, 'Synthetic', 'blue', ${newId()},
          now(), now())
      `;
    }
    return {
      scope,
      account,
      category,
      candle: await newProduct(scope, { name: "Sentinelcandle", category, at: 1 }),
      card: await newProduct(scope, {
        name: "Sentinelcard",
        price: GST_FREE_PRICE,
        gstFree: true,
        at: 2,
      }),
      soldOut: await newProduct(scope, { name: "Gonething", status: "sold_out", at: 3 }),
      draft: await newProduct(scope, { name: "Secretdraft", status: "draft", category: hidden }),
      inactive: await newProduct(scope, { name: "Secretinactive", status: "inactive" }),
      deleted: await newProduct(scope, { name: "Secretdeleted", deleted: true }),
    };
  }

  /** A main and a gallery picture of a product, with their public copies. */
  async function pictures(world: World, productId: string): Promise<string[]> {
    const keys: string[] = [];
    for (const [role, position] of [
      ["gallery", 1],
      ["main", 0],
    ] as const) {
      const fileId = newId();
      const key = `public/shop/${fileId}.jpg`;
      await direct`
        insert into app.files
          (org_id, community_id, id, purpose, content_type, size_bytes, status, etag, object_key,
           created_by, created_at, updated_at)
        values (${world.scope.orgId}, ${world.scope.communityId}, ${fileId}, 'product_picture',
          'image/jpeg', 10, 'ready', 'etag', ${`private/${fileId}`}, ${newId()}, now(), now())
      `;
      await direct`
        insert into app.shop_product_pictures
          (org_id, community_id, id, product_id, role, position, file_id, alt, public_object_key,
           no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
        values (${world.scope.orgId}, ${world.scope.communityId}, ${newId()}, ${productId},
          ${role}, ${position}, ${fileId}, ${`A ${role}`}, ${key}, now(), ${newId()}, now())
      `;
      keys.push(key);
    }
    return [keys[1]!, keys[0]!];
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

  const body = (world: World, over: Record<string, unknown> = {}) => ({
    community: world.scope.communityId,
    items: [
      { productId: world.candle, quantity: 2 },
      { productId: world.card, quantity: 3 },
    ] as Line[],
    expectedTotalCents: 2 * PRICE + 3 * GST_FREE_PRICE,
    name: "Sentinelgiven Sentinelfamily",
    email: `sentinel.${unique()}@example.org`,
    phone: `0491 570 ${String(100 + (caller % 800))}`,
    note: "sentinelnote",
    adult: true,
    return_path: "/shop/thanks",
    turnstile_token: "synthetic-token",
    ...over,
  });
  const TOTAL = 2 * PRICE + 3 * GST_FREE_PRICE;

  const post = (input: unknown, headers: Record<string, string | null> = {}) => {
    const all: Record<string, string | null> = {
      "content-type": "application/json",
      "x-community-hub-hostname": API_HOSTNAME,
      "x-community-hub-client-ip": address(),
      origin: ORIGIN,
      ...headers,
    };
    return send("/v1/public/shop/checkout", {
      method: "POST",
      headers: Object.fromEntries(
        Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null),
      ),
      body: JSON.stringify(input),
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

  const listOf = (communityId: string, headers: Record<string, string> = {}) =>
    get(`/v1/public/shop/products?community=${communityId}`, headers);
  const productOf = (communityId: string, id: string, headers: Record<string, string> = {}) =>
    get(`/v1/public/shop/products/${id}?community=${communityId}`, headers);
  const orderOf = (communityId: string, session: string, headers: Record<string, string> = {}) =>
    get(`/v1/public/shop/orders/${session}?community=${communityId}`, headers);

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

  const paidSession = (world: World, made: (typeof checkouts)[number], amount?: number) =>
    webhook(
      "checkout.session.completed",
      fx.checkoutSession({
        id: made.session,
        reference: made.input.reference,
        amount: amount ?? made.input.amountMinor,
        paymentIntent: `pi_${made.session}`,
      }),
      world.account,
    );

  /** Buys through the route and answers what reached the provider. */
  async function opened(world: World, over: Record<string, unknown> = {}) {
    const before = checkouts.length;
    const sent = body(world, over);
    const answer = await post(sent);
    expect(answer.status).toBe(201);
    expect(checkouts).toHaveLength(before + 1);
    return { sent, answer, made: checkouts[before]! };
  }

  // ---- What is stored ----------------------------------------------------------------------

  async function counts(scope: Scope) {
    const [row] = await direct<
      { persons: number; orders: number; lines: number; payments: number; next: number }[]
    >`
      select
        (select count(*)::int from app.persons where org_id = ${scope.orgId}) as persons,
        (select count(*)::int from app.shop_orders where org_id = ${scope.orgId}) as orders,
        (select count(*)::int from app.shop_order_items where org_id = ${scope.orgId}) as lines,
        (select count(*)::int from app.payments where org_id = ${scope.orgId}) as payments,
        (select next_number from app.shop_settings where org_id = ${scope.orgId}) as next
    `;
    return { ...row };
  }

  const NOTHING = { persons: 0, orders: 0, lines: 0, payments: 0, next: 1 };

  const orders = (scope: Scope) =>
    direct<
      {
        id: string;
        state: string;
        number: number;
        total_cents: number;
        gst_cents: number;
        gst_included: boolean;
        item_count: number;
        person_id: string | null;
        name: Buffer;
        email: Buffer;
        email_bidx: Buffer;
        phone: Buffer;
        note: Buffer;
        receipt_status: string | null;
        alert_status: string | null;
      }[]
    >`
      select id::text as id, state, number, total_cents, gst_cents, gst_included, item_count,
        person_id::text as person_id, name, email, email_bidx, phone, note, receipt_status,
        alert_status
      from app.shop_orders where org_id = ${scope.orgId} order by number
    `;

  const payments = (scope: Scope) =>
    direct<{ status: string; purpose: string; checkout_session_id: string | null }[]>`
      select status, purpose, checkout_session_id from app.payments
      where org_id = ${scope.orgId} order by created_at, id
    `;

  const personRow = async (id: string) =>
    JSON.stringify((await direct`select * from app.persons where id = ${id}`)[0]);

  /** A contact made as a member of the public makes one: by the real lookup. */
  async function contact(scope: Scope, email: string, phone: string | null, name = "Known") {
    const id = await withRequest({ requestId: newId() }, () =>
      withAppTransaction(app, scope, (tx) =>
        resolveContact(tx, {
          ...scope,
          orderId: newId(),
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

  // ---- The public list ---------------------------------------------------------------------

  describe("the public products", () => {
    it("shows Active and Sold out products by an allow-list, with their public pictures", async () => {
      const world = await newWorld();
      const keys = await pictures(world, world.candle);
      const answer = await listOf(world.scope.communityId);
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      const list = publicShopProductsResponse.parse(JSON.parse(answer.text));
      expect(list.products.map((p) => p.id)).toEqual([world.candle, world.card, world.soldOut]);
      expect(Object.keys(list.products[0]!).sort()).toEqual([
        "categoryId",
        "description",
        "featured",
        "id",
        "name",
        "pictures",
        "priceCents",
        "soldOut",
      ]);
      expect(list.products.map((p) => p.soldOut)).toEqual([false, false, true]);
      expect(list.products[0]!.pictures).toEqual([
        { url: `${FILES_BASE}/${keys[0]}`, alt: "A main" },
        { url: `${FILES_BASE}/${keys[1]}`, alt: "A gallery" },
      ]);
      expect(list.categories).toEqual([
        { id: world.category, name: "Candles", description: "Synthetic", colour: "blue" },
      ]);
      expect([list.pickupText, list.buying]).toEqual(["Collect at the office", true]);
      for (const never of [
        String(COST),
        "Secretdraft",
        "Secretinactive",
        "Secretdeleted",
        "Secretcategory",
        "private/",
        "sku-",
        world.draft,
        world.scope.orgId,
      ]) {
        expect(answer.text).not.toContain(never);
      }
    });

    it("shows one product, and nothing of a product the website doesn't show", async () => {
      const world = await newWorld();
      const other = await newWorld();
      const answer = await productOf(world.scope.communityId, world.candle);
      expect(answer.status).toBe(200);
      const one = publicShopProductResponse.parse(JSON.parse(answer.text));
      expect(one.product.id).toBe(world.candle);
      expect(one.categories.map((c) => c.id)).toEqual([world.category]);
      for (const id of [world.draft, world.inactive, world.deleted, other.candle, newId(), "x"]) {
        const refused = await productOf(world.scope.communityId, id);
        expect([refused.status, refused.text]).toEqual([404, ""]);
      }
    });

    it("answers a listed website with its origin, and an unlisted one with nothing", async () => {
      const world = await newWorld();
      const listed = await listOf(world.scope.communityId, { origin: ORIGIN });
      expect(listed.status).toBe(200);
      expect(listed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      for (const unlisted of [
        await listOf(world.scope.communityId, { origin: OTHER_ORIGIN }),
        await productOf(world.scope.communityId, world.candle, { origin: OTHER_ORIGIN }),
      ]) {
        expect(unlisted.status).toBe(404);
        expect(unlisted.headers.get("access-control-allow-origin")).toBeNull();
      }
      expect(
        (await get(`/v1/public/shop/products?community=${world.scope.communityId}&x=1`)).status,
      ).toBe(400);
    });

    it("limits the reads of one caller", async () => {
      const world = await newWorld();
      const headers = { "x-community-hub-client-ip": "203.0.113.20" };
      for (let i = 0; i < 60; i += 1) {
        expect((await listOf(world.scope.communityId, headers)).status).toBe(200);
      }
      expect((await listOf(world.scope.communityId, headers)).status).toBe(429);
    });

    it("needs module.commerce and a community that is not suspended", async () => {
      const without = await newWorld({ entitlements: ["module.giving"] });
      expect((await listOf(without.scope.communityId)).status).toBe(404);
      const suspended = await newWorld();
      await suspendCommunity(platform as never, {
        communityId: suspended.scope.communityId,
        reason: "other",
        operatorUserId: newId(),
        now: CLOCK,
      });
      expect((await listOf(suspended.scope.communityId)).status).toBe(404);
      expect((await listOf(newId())).status).toBe(404);
    });
  });

  // ---- Not taking orders -------------------------------------------------------------------

  describe("a shop that isn't taking orders", () => {
    it.each<[string, WorldOptions, boolean]>([
      ["with the switch off", {}, false],
      ["without module.giving", { entitlements: ["module.commerce"] }, true],
      ["with no payment account", { account: false }, true],
      ["with an account that isn't ready", { accountStatus: "in_progress" }, true],
      ["with Stripe's emails still on", { emailsOff: false }, true],
      ["with no pick-up text", { pickup: null }, true],
    ])("shows its products and refuses an order %s", async (_name, options, enabled) => {
      state.paymentsEnabled = enabled;
      const world = await newWorld(options);
      const list = publicShopProductsResponse.parse(
        JSON.parse((await listOf(world.scope.communityId)).text),
      );
      expect([list.products.length, list.buying]).toEqual([3, false]);
      const before = checkouts.length;
      const answer = await post(body(world));
      expect([answer.status, answer.text]).toEqual([
        409,
        JSON.stringify({ error: "not_taking_orders" }),
      ]);
      expect(await counts(world.scope)).toEqual(NOTHING);
      expect(checkouts).toHaveLength(before);
    });

    it("shows a read-only community's products and takes no order", async () => {
      const world = await newWorld({ billing: "canceled" });
      const list = JSON.parse((await listOf(world.scope.communityId)).text) as { buying: boolean };
      expect(list.buying).toBe(false);
      const answer = await post(body(world));
      expect([answer.status, answer.text]).toEqual([404, ""]);
      expect(await counts(world.scope)).toEqual(NOTHING);
    });

    it("answers a suspended community, one without the module and an unknown one alike", async () => {
      const without = await newWorld({ entitlements: ["module.giving"] });
      const suspended = await newWorld();
      await suspendCommunity(platform as never, {
        communityId: suspended.scope.communityId,
        reason: "other",
        operatorUserId: newId(),
        now: CLOCK,
      });
      for (const input of [
        body(without),
        body(suspended),
        body(suspended, { community: newId() }),
      ]) {
        const answer = await post(input);
        expect([answer.status, answer.text]).toEqual([404, ""]);
      }
      expect(await counts(without.scope)).toEqual(NOTHING);
      expect(await counts(suspended.scope)).toEqual(NOTHING);
    });
  });

  // ---- Refusals ----------------------------------------------------------------------------

  describe("checkout", () => {
    it("is refused without the 18 tick, with a price or another field, and writes nothing", async () => {
      const world = await newWorld();
      for (const over of [
        { adult: false },
        { adult: undefined },
        { totalCents: 100 },
        { items: [{ productId: world.candle, quantity: 1, priceCents: 1 }] },
        {
          items: [
            { productId: world.candle, quantity: 1 },
            { productId: world.candle, quantity: 1 },
          ],
        },
        { items: [{ productId: world.candle, quantity: 100 }] },
      ]) {
        const answer = await post(body(world, over));
        expect([answer.status, answer.text]).toEqual([400, ""]);
      }
      expect(await counts(world.scope)).toEqual(NOTHING);
    });

    it("needs Turnstile and a listed website, and writes nothing without them", async () => {
      const world = await newWorld();
      const before = checkouts.length;
      state.turnstile = "failed";
      expect((await post(body(world))).status).toBe(403);
      state.turnstile = "unavailable";
      expect((await post(body(world))).status).toBe(503);
      state.turnstile = "passed";
      const absent = await post(body(world), { origin: null });
      const unlisted = await post(body(world), { origin: OTHER_ORIGIN });
      expect([absent.status, absent.text]).toEqual([404, ""]);
      expect([unlisted.status, unlisted.text]).toEqual([404, ""]);
      expect(absent.headers.get("access-control-allow-origin")).toBeNull();
      expect((await post(body(world), { "x-community-hub-client-ip": "" })).status).toBe(503);
      expect(await counts(world.scope)).toEqual(NOTHING);
      expect(checkouts).toHaveLength(before);
    });

    it("is limited per caller", async () => {
      const world = await newWorld();
      const headers = { "x-community-hub-client-ip": "203.0.113.9" };
      for (let i = 0; i < 10; i += 1) {
        expect((await post(body(world, { name: "One" }), headers)).status).toBe(422);
      }
      const limited = await post(body(world), headers);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("60");
      expect(await counts(world.scope)).toEqual(NOTHING);
    });

    it("names the fields the rules refuse, and never a value", async () => {
      const world = await newWorld();
      const answer = await post(
        body(world, { name: "Single", email: "nobody", phone: "ring", note: "x".repeat(501) }),
      );
      expect([answer.status, JSON.parse(answer.text)]).toEqual([
        422,
        { error: "invalid_answers", fields: ["name", "email", "phone", "note"] },
      ]);
      expect(await counts(world.scope)).toEqual(NOTHING);
    });

    it("answers a basket that changed with today's prices, and saves nothing", async () => {
      const world = await newWorld();
      const other = await newWorld();
      const before = checkouts.length;
      for (const expectedTotalCents of [TOTAL - 1, TOTAL + 1, 100]) {
        const answer = await post(body(world, { expectedTotalCents }));
        expect(answer.status).toBe(409);
        expect(publicShopBasketChanged.parse(JSON.parse(answer.text))).toEqual({
          error: "basket_changed",
          items: [
            { productId: world.candle, name: "Sentinelcandle", priceCents: PRICE, available: true },
            {
              productId: world.card,
              name: "Sentinelcard",
              priceCents: GST_FREE_PRICE,
              available: true,
            },
          ],
          totalCents: TOTAL,
        });
      }
      // A product that can't be bought: its name and price only when the website shows it.
      for (const [productId, name] of [
        [world.soldOut, "Gonething"],
        [world.draft, null],
        [world.inactive, null],
        [world.deleted, null],
        [other.candle, null],
        [newId(), null],
      ] as const) {
        const answer = await post(
          body(world, {
            items: [{ productId, quantity: 1 }],
            expectedTotalCents: PRICE,
          }),
        );
        expect([answer.status, JSON.parse(answer.text)]).toEqual([
          409,
          {
            error: "basket_changed",
            items: [
              { productId, name, priceCents: name === null ? null : PRICE, available: false },
            ],
            totalCents: 0,
          },
        ]);
      }
      // A price changed while somebody shopped.
      await direct`update app.shop_products set price_cents = ${PRICE + 1} where id = ${world.candle}`;
      expect((await post(body(world))).status).toBe(409);
      expect(await counts(world.scope)).toEqual(NOTHING);
      expect(checkouts).toHaveLength(before);
    });

    it("takes no more than A$10,000 in one order", async () => {
      const world = await newWorld();
      const dear = await newProduct(world.scope, { name: "Dear", price: 500_000 });
      const over = await post(
        body(world, {
          items: [
            { productId: dear, quantity: 2 },
            { productId: world.card, quantity: 1 },
          ],
          expectedTotalCents: 1_000_000 + GST_FREE_PRICE,
        }),
      );
      expect([over.status, JSON.parse(over.text)]).toEqual([
        422,
        { error: "invalid_answers", fields: ["items"] },
      ]);
      expect(await counts(world.scope)).toEqual(NOTHING);
      await opened(world, {
        items: [{ productId: dear, quantity: 2 }],
        expectedTotalCents: 1_000_000,
      });
    });
  });

  // ---- The order ---------------------------------------------------------------------------

  describe("an order", () => {
    it("is written before GivingJar is asked, which gets a number and a total only", async () => {
      const world = await newWorld({ gst: true });
      const { sent, answer, made } = await opened(world);
      expect(answer.text).toBe(
        JSON.stringify({ url: `https://checkout.example.test/${made.session}` }),
      );
      expect(answer.headers.get("access-control-allow-origin")).toBe(ORIGIN);
      expect(made.account).toBe(world.account);
      expect(made.input).toEqual({
        reference: made.input.reference,
        amountMinor: TOTAL,
        frequency: "once",
        description: "Order 1",
        successUrl: `${RETURN_ORIGIN}/shop/thanks?session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${RETURN_ORIGIN}/shop/thanks`,
        collectBillingAddress: false,
        kind: "order",
      });
      const [order] = await orders(world.scope);
      expect(order).toMatchObject({
        state: "waiting",
        number: 1,
        total_cents: TOTAL,
        // One eleventh of the two candles; the card has no GST.
        gst_cents: Math.floor((2 * (2 * PRICE) + 11) / 22),
        gst_included: true,
        item_count: 5,
        person_id: null,
        receipt_status: null,
        alert_status: null,
      });
      expect(
        await direct`
          select position, product_id::text as product_id, name, sku, price_cents, quantity, gst_free
          from app.shop_order_items where order_id = ${order!.id} order by position
        `,
      ).toMatchObject([
        {
          position: 0,
          product_id: world.candle,
          name: "Sentinelcandle",
          sku: `sku-${world.candle.slice(-12)}`,
          price_cents: PRICE,
          quantity: 2,
          gst_free: false,
        },
        { position: 1, product_id: world.card, quantity: 3, gst_free: true },
      ]);
      expect(await payments(world.scope)).toEqual([
        { status: "pending", purpose: "order", checkout_session_id: made.session },
      ]);
      expect(await counts(world.scope)).toMatchObject({ persons: 0, next: 2 });

      // Encrypted: no column holds what was typed, and each opens under its own label.
      const stored = [order!.name, order!.email, order!.phone, order!.note, order!.email_bidx];
      for (const bytes of stored) {
        for (const typed of [sent.name, sent.email, sent.phone, sent.note]) {
          expect(Buffer.from(bytes).includes(Buffer.from(typed))).toBe(false);
        }
      }
      expect(order!.email_bidx).toHaveLength(32);
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(app, world.scope, async (tx) => {
          const session = await sealer.openExisting(tx);
          const open = (label: string, bytes: Buffer) =>
            session!.open({ label, rowId: order!.id, bytes: new Uint8Array(bytes) });
          expect([
            await open(ORDER_LABELS.name, order!.name),
            await open(ORDER_LABELS.email, order!.email),
            await open(ORDER_LABELS.phone, order!.phone),
            await open(ORDER_LABELS.note, order!.note),
          ]).toEqual([sent.name, sent.email, sent.phone, sent.note]);
          expect(
            Buffer.from(
              await session!.blind({ purpose: ORDER_LABELS.email, value: sent.email }),
            ).equals(order!.email_bidx),
          ).toBe(true);
        }),
      );
    });

    it("needs no phone and no note, and saves no GST for prices without it", async () => {
      const world = await newWorld();
      await opened(world, { phone: undefined, note: undefined });
      expect((await orders(world.scope))[0]).toMatchObject({
        phone: null,
        note: null,
        gst_cents: 0,
        gst_included: false,
      });
    });

    it.each([
      ["provider_unavailable", 502, { error: "provider_unavailable" }],
      ["account_not_ready", 409, { error: "not_taking_orders" }],
      ["fee_not_supported", 409, { error: "not_taking_orders" }],
      ["other", 500, null],
    ] as const)(
      "fails the payment when GivingJar answers %s, and leaves the order unpaid",
      async (refusal, status, answered) => {
        const world = await newWorld();
        state.refusal = refusal;
        const answer = await post(body(world));
        expect([answer.status, answer.text]).toEqual([
          status,
          answered === null ? "" : JSON.stringify(answered),
        ]);
        expect((await payments(world.scope)).map((p) => p.status)).toEqual(["failed"]);
        expect((await orders(world.scope)).map((o) => o.state)).toEqual(["waiting"]);
      },
    );
  });

  // ---- Paid --------------------------------------------------------------------------------

  describe("Stripe's payment", () => {
    it("places the order once, under two deliveries, with a new contact", async () => {
      const world = await newWorld();
      const { sent, made } = await opened(world);
      expect(await Promise.all([paidSession(world, made), paidSession(world, made)])).toEqual([
        200, 200,
      ]);
      expect(await paidSession(world, made)).toBe(200);
      const [order] = await orders(world.scope);
      expect(order).toMatchObject({
        state: "placed",
        receipt_status: "pending",
        alert_status: "pending",
      });
      expect(order!.person_id).not.toBeNull();
      const people = await direct<{ id: string; source: string }[]>`
        select id::text as id, source from app.persons where org_id = ${world.scope.orgId}
      `;
      expect(people).toEqual([{ id: order!.person_id, source: "shop" }]);
      const activity = await direct<{ kind: string; detail: unknown }[]>`
        select kind, detail from app.person_activity
        where person_id = ${order!.person_id} and kind = 'order_placed'
      `;
      expect(activity).toEqual([
        { kind: "order_placed", detail: { orderId: order!.id, number: 1 } },
      ]);
      expect(sent.email).toContain("@");
    });

    it("links the adult with that email, also when a child shares it", async () => {
      const world = await newWorld();
      const email = `family.${unique()}@example.org`;
      const child = await contact(world.scope, email, null, "Young");
      await makeChild(world.scope, child);
      const adult = await contact(world.scope, email, null);
      const before = await personRow(adult);
      const { made } = await opened(world, { email, phone: undefined });
      await paidSession(world, made);
      expect((await orders(world.scope))[0]!.person_id).toBe(adult);
      expect(await personRow(adult)).toBe(before);
    });

    it("never matches a child's contact", async () => {
      const world = await newWorld();
      const email = `child.${unique()}@example.org`;
      const child = await contact(world.scope, email, null);
      await makeChild(world.scope, child);
      const before = await personRow(child);
      const { made } = await opened(world, { email, phone: undefined });
      expect(await paidSession(world, made)).toBe(200);
      expect((await orders(world.scope))[0]!.person_id).not.toBe(child);
      expect(await personRow(child)).toBe(before);
      expect(
        await direct`select 1 from app.person_activity where person_id = ${child} and kind = 'order_placed'`,
      ).toHaveLength(0);
    });

    it.each([
      [
        "when the email is one contact's and the phone another's",
        async (scope: Scope, email: string) => {
          await contact(scope, email, null);
          await contact(scope, `other.${unique()}@example.org`, "0491 570 006");
        },
      ],
      [
        "when the only contact with the email was deleted",
        async (scope: Scope, email: string) => {
          await hide(await contact(scope, email, null));
        },
      ],
    ])("leaves the order unlinked %s", async (_name, make) => {
      const world = await newWorld();
      const email = `two.${unique()}@example.org`;
      await make(world.scope, email);
      const { made } = await opened(world, { email, phone: "0491 570 006" });
      expect(await paidSession(world, made)).toBe(200);
      expect((await orders(world.scope))[0]).toMatchObject({
        state: "placed",
        person_id: null,
        receipt_status: "pending",
      });
    });

    it("holds a payment of another amount", async () => {
      const world = await newWorld();
      const { made } = await opened(world);
      expect(await paidSession(world, made, TOTAL - 100)).toBe(200);
      expect((await orders(world.scope))[0]).toMatchObject({
        state: "attention",
        receipt_status: null,
        alert_status: "pending",
      });
      const page = JSON.parse((await orderOf(world.scope.communityId, made.session)).text) as {
        state: string;
      };
      expect(page.state).toBe("confirming");
    });

    it("honours the order whatever changed since the page", async () => {
      const world = await newWorld();
      const { made } = await opened(world);
      await direct`
        update app.shop_products
        set status = 'inactive', name = 'Renamed', price_cents = 100, deleted_at = now()
        where org_id = ${world.scope.orgId}
      `;
      await direct`update app.shop_settings set pickup_text = null where org_id = ${world.scope.orgId}`;
      await setPackage(world.scope, []);
      await platform`
        update platform.billing_accounts set stripe_status = 'canceled'
        where organisation_id = ${world.scope.orgId}::uuid
      `;
      state.paymentsEnabled = false;
      expect(await paidSession(world, made)).toBe(200);
      expect((await orders(world.scope))[0]).toMatchObject({ state: "placed", total_cents: TOTAL });
    });
  });

  // ---- The page they come back to ----------------------------------------------------------

  describe("the return page", () => {
    it("says being confirmed, then paid, with nothing about the person", async () => {
      const world = await newWorld();
      const { sent, made } = await opened(world);
      const waiting = await orderOf(world.scope.communityId, made.session, { origin: ORIGIN });
      expect(waiting.status).toBe(200);
      expect(waiting.headers.get("cache-control")).toBe("no-store");
      expect(publicShopOrderResponse.parse(JSON.parse(waiting.text))).toEqual({
        number: 1,
        items: [
          { name: "Sentinelcandle", priceCents: PRICE, quantity: 2 },
          { name: "Sentinelcard", priceCents: GST_FREE_PRICE, quantity: 3 },
        ],
        totalCents: TOTAL,
        pickupText: "Collect at the office",
        state: "confirming",
      });
      // Reading the page confirms nothing.
      expect((await orders(world.scope))[0]!.state).toBe("waiting");
      await paidSession(world, made);
      const paid = await orderOf(world.scope.communityId, made.session);
      expect(JSON.parse(paid.text)).toMatchObject({ state: "paid" });
      for (const answer of [waiting, paid]) {
        for (const typed of [sent.email, sent.phone, sent.note, "Sentinelfamily"]) {
          expect(answer.text).not.toContain(typed);
        }
      }
    });

    it("says not paid for a payment that ended with nothing taken", async () => {
      const world = await newWorld();
      const { made } = await opened(world);
      expect(
        await webhook(
          "checkout.session.expired",
          fx.checkoutSession({
            id: made.session,
            reference: made.input.reference,
            amount: TOTAL,
            paymentIntent: `pi_${unique()}`,
          }),
          world.account,
        ),
      ).toBe(200);
      expect(JSON.parse((await orderOf(world.scope.communityId, made.session)).text)).toMatchObject(
        { state: "not_paid" },
      );
    });

    it("finds no other community's session, no deleted order and no unlisted website", async () => {
      const world = await newWorld();
      const other = await newWorld();
      const { made } = await opened(world);
      for (const answer of [
        await orderOf(other.scope.communityId, made.session),
        await orderOf(newId(), made.session),
        await orderOf(world.scope.communityId, "cs_test_unknown"),
        await orderOf(world.scope.communityId, "nonsense"),
        await orderOf(world.scope.communityId, made.session, { origin: OTHER_ORIGIN }),
      ]) {
        expect([answer.status, answer.text]).toEqual([404, ""]);
      }
      await direct`update app.shop_orders set deleted_at = now(), phone = null, note = null where org_id = ${world.scope.orgId}`;
      expect((await orderOf(world.scope.communityId, made.session)).status).toBe(404);
    });
  });

  it("puts nothing about the buyer in a log, an audit row, or what GivingJar receives", async () => {
    const world = await newWorld();
    const { sent, made } = await opened(world);
    await paidSession(world, made);
    await orderOf(world.scope.communityId, made.session);
    await post(body(world, { expectedTotalCents: 100 }));
    const audit = await direct<{ row: unknown }[]>`
      select to_jsonb(e) as row from app.audit_events e where org_id = ${world.scope.orgId}
    `;
    expect(audit.length).toBeGreaterThan(0);
    const activity = await direct`
      select detail from app.person_activity where org_id = ${world.scope.orgId}
    `;
    const seen = JSON.stringify([logs, audit, activity, made.input]);
    for (const personal of [
      sent.email,
      sent.phone,
      sent.note,
      "Sentinelgiven",
      "Sentinelfamily",
      "Sentinelcandle",
      "synthetic-token",
    ]) {
      expect(seen).not.toContain(personal);
    }
  });
});
