import { addMember } from "@community-hub/access/testing";
import {
  ORDER_PAGE,
  createOrderPayments,
  listOrdersIn,
  openShopOrderIn,
  readOrderIn,
  type ShopSealer,
} from "@community-hub/commerce";
import {
  shopOrdersListResponse,
  shopOrdersReadResponse,
  shopOrdersRefundResponse,
  shopOrdersStatusResponse,
} from "@community-hub/contracts/shop";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createLedgerRepository,
  openOrderPaymentIn,
  type DonorSealer,
  type LedgerEvent,
  type OrderPayments,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { PaymentError, type PaymentErrorCode } from "@community-hub/payments";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createFormSealer } from "./forms-sealer.js";
import { shopRoutes } from "./shop-routes.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type Scope, type World } from "./test-support/forms-public-harness.js";

// Task 8 of the commerce plan: what staff do with orders, over a real server, the real ledger, the
// real community key and real Postgres. The provider is a double. Everything here is synthetic.

const PORT = 18807;
const BASE = "/v1/shop/orders";

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => createLocalKmsPort(),
};

const ZERO = "00000000-0000-4000-8000-000000000000";
const ROUTES: [string, Record<string, unknown>][] = [
  ["/list", {}],
  ["/read", { id: ZERO }],
  ["/status", { id: ZERO, version: 1, status: "ready", emailBuyer: true }],
  ["/refund", { id: ZERO }],
  ["/accept", { id: ZERO }],
  ["/delete", { id: ZERO }],
  ["/resend-receipt", { id: ZERO }],
  ["/alert/read", {}],
  ["/alert/save", { on: true }],
];
const BY_ID = ROUTES.filter(([, body]) => "id" in body);

const intentId = () => `pi_synth${newId().replaceAll("-", "").slice(-16)}`;
const eventId = () => `evt_synth_${newId().replaceAll("-", "").slice(-16)}`;

interface Placed {
  readonly id: string;
  readonly number: number;
  readonly paymentId: string;
  readonly reference: string;
  readonly intent: string;
  readonly email: string;
  readonly total: number;
}

interface Shop {
  readonly scope: Scope;
  readonly slug: string;
  readonly account: string;
}

describe("the shop's orders, what staff do", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: Shop;
  /** Another community of the same organisation, and one of another. */
  let sibling: Shop;
  let other: Shop;
  let bare: World;
  let admin: Session;
  let treasurer: Session;
  let manager: Session;
  let outsider: Session;
  let refundOnly: Session;
  let siblingStaff: Session;
  let stranger: Session;
  let seq = 0;
  let sealer: ShopSealer;
  const now = () => CLOCK;

  const refunds: unknown[][] = [];
  let providerError: PaymentErrorCode | null = null;
  /** What Stripe says is refunded, when a waiting refund is checked. */
  let stripeRefunded = 0;
  let lookupError: PaymentErrorCode | null = null;
  /** Set, the lookup throws it before it ever returns a promise. */
  let lookupThrows: Error | null = null;
  const provider = {
    getPayment() {
      if (lookupThrows !== null) {
        throw lookupThrows;
      }
      return lookedUp();
    },
    async refund(account: string, intent: string, refundId: string, amount?: number) {
      refunds.push([account, intent, refundId, amount]);
      if (providerError !== null) {
        throw new PaymentError(providerError);
      }
      return {
        refundId: `re_synth${refundId.slice(-12)}`,
        status: "succeeded",
        amountMinor: amount!,
      };
    },
  };
  async function lookedUp() {
    if (lookupError !== null) {
      throw new PaymentError(lookupError);
    }
    return {
      status: "succeeded",
      amountMinor: stripeRefunded,
      amountRefundedMinor: stripeRefunded,
      currency: "aud",
      feeMinor: 0,
      stripeFeeMinor: null,
      stripeGstMinor: null,
      netMinor: null,
      created: CLOCK.toISOString(),
      reference: null,
      subscriptionId: null,
    };
  }

  /** Set, it holds the next money event in its transaction, with the payment locked. */
  let atMoney: (() => Promise<void>) | null = null;
  const unused = async (): Promise<never> => {
    throw new Error("never called for an order payment");
  };
  const donorSealer: DonorSealer = { seal: unused, open: unused, index: unused };

  const ledger = () => {
    const port = createOrderPayments({ sealer, resolveContact: async () => null, now });
    const order: OrderPayments = {
      ...port,
      moneyChanged: async (tx, scope, change) => {
        const hold = atMoney;
        atMoney = null;
        await hold?.();
        await port.moneyChanged(tx, scope, change);
      },
    };
    return createLedgerRepository({
      sql: t.app,
      now,
      sealer: donorSealer,
      provider: { getPayment: unused, refundPlatformFee: async () => {}, getAccountStatus: unused },
      order,
    });
  };

  const apply = (shop: Shop, event: LedgerEvent) =>
    withRequest({ requestId: newId() }, () =>
      ledger().apply(
        shop.scope,
        { eventId: eventId(), type: "synthetic.event", accountId: shop.account },
        event,
      ),
    );

  const call = (route: string, session: Session | undefined, body: object, shop = w) =>
    t.post(`${BASE}${route}`, { communitySlug: shop.slug, ...body }, session?.accessToken);

  async function ok(route: string, body: object, session = manager, shop = w) {
    const answer = await call(route, session, body, shop);
    expect(answer.status, `${route} ${answer.text}`).toBe(200);
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
    return JSON.parse(answer.text);
  }

  async function refused(
    route: string,
    body: object,
    status: number,
    text: object | "" = "",
    session = manager,
    shop = w,
  ) {
    const answer = await call(route, session, body, shop);
    expect(answer.status, `${route} ${answer.text}`).toBe(status);
    expect(answer.text, route).toBe(text === "" ? "" : JSON.stringify(text));
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
  }

  const list = async (body: object = {}, shop = w, session = manager) =>
    shopOrdersListResponse.parse(await ok("/list", body, session, shop));
  const read = async (id: string, session = manager) =>
    shopOrdersReadResponse.parse(await ok("/read", { id }, session)).order;
  const status = async (id: string, to: string, emailBuyer = true, version?: number) =>
    shopOrdersStatusResponse.parse(
      await ok("/status", {
        id,
        version: version ?? (await row(id)).version,
        status: to,
        emailBuyer,
      }),
    );
  async function refund(body: object, session = treasurer) {
    await t.setFresh(session.userId, t.h.now());
    return shopOrdersRefundResponse.parse(await ok("/refund", body, session));
  }
  async function refundRefused(body: object, code: string, session = treasurer) {
    await t.setFresh(session.userId, t.h.now());
    await refused("/refund", body, 409, { error: code }, session);
  }

  async function newShop(scope: Scope): Promise<Shop> {
    const account = `acct_synth${newId().replaceAll("-", "").slice(-16)}`;
    await t.direct`
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
      values (${scope.orgId}, ${scope.communityId}, ${account}, 'ready')
    `;
    await t.direct`
      insert into app.shop_settings (org_id, community_id, pickup_text, prices_include_gst)
      values (${scope.orgId}, ${scope.communityId}, 'At the office', true)
    `;
    return { scope, slug: await t.slugOf(scope), account };
  }

  async function product(shop: Shop, priceCents: number): Promise<string> {
    const id = newId();
    seq += 1;
    await t.direct`
      insert into app.shop_products
        (org_id, community_id, id, version, status, name, price_cents, featured, gst_free,
         created_by, created_at, updated_at)
      values (${shop.scope.orgId}, ${shop.scope.communityId}, ${id}, 1, 'active',
        ${`Thing ${seq}`}, ${priceCents}, false, false, ${newId()}, now(), now())
    `;
    return id;
  }

  /** An order as the checkout writes it, not yet paid. */
  async function open(
    options: { shop?: Shop; price?: number; email?: string; quantity?: number } = {},
  ): Promise<Omit<Placed, "intent">> {
    const shop = options.shop ?? w;
    const price = options.price ?? 1500;
    const quantity = options.quantity ?? 2;
    const productId = await product(shop, price);
    seq += 1;
    const email = options.email ?? `buyer.synth${seq}@example.com`;
    const made = await t.inScope(shop.scope, (tx) =>
      openShopOrderIn(
        tx,
        { sealer, now: CLOCK },
        shop.scope,
        {
          lines: [{ productId, quantity }],
          expectedTotalCents: price * quantity,
          buyer: { name: `Buyer Synth${seq}`, email, phone: "0411000000", note: "Ordernote" },
        },
        ({ orderId, amountCents }) =>
          openOrderPaymentIn(
            tx,
            shop.scope,
            { orderId, amountCents, stripeEmailsOff: true },
            CLOCK,
          ),
      ),
    );
    if (made.kind !== "order") {
      throw new Error(made.kind);
    }
    return {
      id: made.orderId,
      number: made.number,
      paymentId: made.payment.paymentId,
      reference: made.payment.reference,
      email,
      total: made.totalCents,
    };
  }

  async function pay(order: Omit<Placed, "intent">, taken = order.total, shop = w) {
    const intent = intentId();
    await apply(shop, {
      kind: "session_completed",
      reference: order.reference,
      mode: "payment",
      paid: true,
      amountCents: taken,
      paymentIntentId: intent,
      subscriptionId: null,
      donor: { name: null, email: null },
    });
    return intent;
  }

  async function place(options: Parameters<typeof open>[0] & { taken?: number } = {}) {
    const order = await open(options);
    const intent = await pay(order, options.taken ?? order.total, options.shop ?? w);
    return { ...order, intent };
  }

  /** Paid after the 7 days: the buyer was erased, so the order names nobody. */
  async function late(taken?: number) {
    const order = await open();
    await t.direct`
      update app.shop_orders
      set name = null, email = null, email_bidx = null, phone = null, note = null
      where id = ${order.id}
    `;
    const intent = await pay(order, taken ?? order.total);
    return { ...order, intent };
  }

  async function row(id: string) {
    const [found] = await t.direct<
      {
        version: number;
        state: string;
        status: string;
        total_cents: number;
        gst_cents: number;
        name: Buffer | null;
        email: Buffer | null;
        phone: Buffer | null;
        note: Buffer | null;
        receipt_status: string | null;
        receipt_attempts: number;
        email_kind: string | null;
        email_status: string | null;
        alert_status: string | null;
        finished: boolean;
        deleted: boolean;
        updated: string;
      }[]
    >`
      select *, finished_at is not null as finished, deleted_at is not null as deleted,
        updated_at::text as updated
      from app.shop_orders where id = ${id}
    `;
    return found!;
  }

  const paymentRow = async (id: string) =>
    (
      await t.direct<{ status: string; refunded_cents: number }[]>`
        select status, refunded_cents from app.payments where id = ${id}
      `
    )[0]!;
  const changes = (id: string) => t.direct<
    { status: string; changed_by: string | null; email_requested: boolean }[]
  >`
    select status, changed_by::text as changed_by, email_requested from app.shop_order_changes
    where order_id = ${id} order by changed_at, id
  `;
  const audits = async () => t.auditRows(w.scope.orgId, "commerce.order.%");
  const auditsOf = async (id: string) =>
    (await audits()).filter((a) => a.target_ids.includes(id)).map((a) => a.action);

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      shopRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        sealer: createFormSealer({ kms: () => staffDeps.kms, keyArn: staffDeps.keyArn }),
        provider,
      }),
    );
    await t.start();
    sealer = createFormSealer({ kms: () => t.kms, keyArn: arn() });
    const first = await t.h.newWorld("shoporders");
    const third = await t.h.newWorld("shopordersother");
    bare = await t.h.newWorld("shopordersbare");
    const planKey = `synth_orders_plan_${first.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.commerce", limit: null },
        { key: "people.directory", limit: null },
      ],
    });
    const siblingScope = { orgId: first.scope.orgId, communityId: newId() };
    await t.direct`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${siblingScope.communityId}, ${siblingScope.orgId},
        ${`sib-${siblingScope.communityId.slice(-12)}`}, 'au')
    `;
    for (const world of [first, third]) {
      await assignPlan(t.platform, { organisationId: world.scope.orgId, planKey, now: CLOCK });
    }
    w = await newShop(first.scope);
    other = await newShop(third.scope);
    sibling = await newShop(siblingScope);
    admin = await t.owner(w.scope);
    stranger = await t.owner(other.scope);
    const role = (label: string, permissions: string[], scope = w.scope) =>
      t.withRole(scope, admin, label, { permissions });
    manager = await role("manager", ["commerce.manage"]);
    treasurer = await role("treasurer", ["commerce.manage", "giving.refund", "people.view"]);
    outsider = await role("outsider", ["records.manage", "giving.refund", "people.view"]);
    refundOnly = await role("refundonly", ["giving.refund"]);
    siblingStaff = await role("sibling", ["commerce.manage", "giving.refund"], sibling.scope);
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  beforeEach(() => {
    refunds.length = 0;
    providerError = null;
    stripeRefunded = 0;
    lookupError = null;
    lookupThrows = null;
    atMoney = null;
  });

  // ---- Who may ------------------------------------------------------------------------------

  it("needs a session, module.commerce and commerce.manage on every route", async () => {
    const owner = await t.owner(bare.scope);
    const bareSlug = await t.slugOf(bare.scope);
    for (const [route, body] of ROUTES) {
      expect((await call(route, undefined, body)).status, route).toBe(401);
      await refused(route, body, 403, "", outsider);
      await refused(route, body, 403, "", refundOnly);
      const answer = await t.post(
        `${BASE}${route}`,
        { communitySlug: bareSlug, ...body },
        owner.accessToken,
      );
      expect(answer.status, route).toBe(403);
      expect((await call(route, stranger, body)).status, route).toBe(403);
    }
  });

  it("is on no support session route list", () => {
    for (const [route] of ROUTES) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
    }
  });

  it("takes no body that names another user, or anything extra", async () => {
    await refused("/alert/save", { on: true, userId: admin.userId }, 400);
    await refused("/alert/read", { userId: admin.userId }, 400);
    await refused("/status", { id: newId(), version: 1, status: "ready" }, 400);
    await refused("/list", { cursor: "x" }, 400);
  });

  it("finds nothing of another community's, in the same organisation or another", async () => {
    const order = await place();
    await status(order.id, "completed", false);
    for (const [shop, session] of [
      [sibling, siblingStaff],
      [other, stranger],
    ] as const) {
      await t.setFresh(session.userId, t.h.now());
      expect(await list({}, shop, session)).toEqual({
        orders: [],
        nextCursor: null,
        cards: { new: 0, ready: 0, completed: 0, cancelled: 0, needsCheck: 0 },
      });
      expect((await list({ search: order.email }, shop, session)).orders).toEqual([]);
      for (const [route, body] of BY_ID) {
        await t.setFresh(session.userId, t.h.now());
        await refused(route, { ...body, id: order.id }, 404, "", session, shop);
      }
    }
    expect(refunds).toEqual([]);
    expect(await row(order.id)).toMatchObject({ status: "completed", deleted: false });
  });

  it("names the community in its own queries, not only through row level security", async () => {
    const order = await place();
    // As the owner of the tables, so that only the query's own words hold it to the community.
    const asked = async <T>(run: (tx: never) => Promise<T>) =>
      t.direct.begin((tx) => run(tx as never)) as Promise<T>;
    for (const search of [undefined, `${order.number}`]) {
      const found = await asked((tx) => listOrdersIn(tx, { sealer }, sibling.scope, { search }));
      expect(found).toMatchObject({ orders: [], cards: { new: 0, needsCheck: 0 } });
    }
    await expect(
      asked((tx) => readOrderIn(tx, { sealer }, sibling.scope, order.id)),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("never accepts a held payment under A$1: the ledger records its amount as unknown", async () => {
    const order = await place({ taken: 99 });
    expect((await read(order.id)).actions).toMatchObject({ accept: false });
    await refused("/accept", { id: order.id }, 409, { code: "amount_unknown" });
    expect(await row(order.id)).toMatchObject({ state: "attention", total_cents: order.total });
    expect((await paymentRow(order.paymentId)).status).toBe("review");
    // A$1 itself is accepted.
    const least = await place({ taken: 100 });
    await ok("/accept", { id: least.id });
    expect(await row(least.id)).toMatchObject({ state: "placed", total_cents: 100 });
  });

  // ---- The list and one order ---------------------------------------------------------------

  it("lists paid orders only, finds them by number or whole email, and counts them", async () => {
    const before = (await list()).cards;
    const paid = await place();
    const held = await place({ taken: 500 });
    const unpaid = await open();
    const listed = await list();
    expect(listed.orders.map((o) => o.id)).toContain(paid.id);
    expect(listed.orders.map((o) => o.id)).toContain(held.id);
    expect(listed.orders.map((o) => o.id)).not.toContain(unpaid.id);
    expect(listed.cards).toEqual({
      ...before,
      new: before.new + 1,
      needsCheck: before.needsCheck + 1,
    });
    const expected = {
      id: paid.id,
      number: paid.number,
      name: expect.stringContaining("Buyer "),
      paidAt: CLOCK.toISOString(),
      itemCount: 2,
      totalCents: 3000,
      status: "new",
      needsCheck: false,
      refunded: false,
      disputed: false,
    };
    for (const search of [`${paid.number}`, `#${paid.number}`, paid.email, ` ${paid.email} `]) {
      expect((await list({ search })).orders, search).toEqual([expected]);
    }
    expect((await list({ search: paid.email.toUpperCase() })).orders).toHaveLength(1);
    for (const search of [
      "Buyer",
      "buyer.synth",
      "@example.com",
      "#",
      "12345678901234567890",
      "a b@c",
      `${unpaid.number}`,
      unpaid.email,
    ]) {
      expect(await list({ search }), search).toMatchObject({ orders: [], nextCursor: null });
    }
    // A status filter shows placed orders only; the held one is under no card's status.
    const filtered = (await list({ status: "new" })).orders;
    expect(filtered.map((o) => o.id)).toContain(paid.id);
    expect(filtered.map((o) => o.id)).not.toContain(held.id);
    expect((await list({ status: "completed", search: paid.email })).orders).toEqual([]);
    for (const [route, body] of BY_ID) {
      await t.setFresh(treasurer.userId, t.h.now());
      await refused(route, { ...body, id: unpaid.id }, 404, "", treasurer);
    }
  });

  it("lists only the orders waiting on a check of their payment", async () => {
    const paid = await place();
    const held = await place({ taken: 500 });
    const unpaid = await open();
    const checking = await list({ status: "check" });
    const ids = checking.orders.map((o) => o.id);
    expect(ids).toContain(held.id);
    expect(ids).not.toContain(paid.id);
    expect(ids).not.toContain(unpaid.id);
    expect(checking.orders.every((o) => o.needsCheck)).toBe(true);
    expect((await list({ status: "check", search: paid.email })).orders).toEqual([]);
    expect((await list({ status: "check", search: held.email })).orders).toHaveLength(1);
    // Deleted, it is listed no more.
    await t.direct`
      update app.shop_orders set deleted_at = now(), phone = null, note = null where id = ${held.id}
    `;
    expect((await list({ status: "check" })).orders.map((o) => o.id)).not.toContain(held.id);
  });

  it("pages 25 at a time, newest paid first", async () => {
    const before = await list({ status: "new" });
    for (let i = before.cards.new; i < ORDER_PAGE + 2; i += 1) {
      await place();
    }
    const first = await list();
    expect(first.orders).toHaveLength(ORDER_PAGE);
    const second = await list({ cursor: first.nextCursor! });
    const ids = [...first.orders, ...second.orders].map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    const keys = [...first.orders, ...second.orders].map((o) => `${o.paidAt}_${o.id}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it("reads one order as saved, and the contact only for who may see people", async () => {
    const order = await place();
    const made = await t.inScope(w.scope, (tx) =>
      createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: "Staff",
        familyName: "Sentinel",
        email: `staff.${order.number}@example.com`,
        phone: null,
        actorUserId: null,
      }),
    );
    await t.direct`update app.shop_orders set person_id = ${made.personId} where id = ${order.id}`;
    const found = await read(order.id, treasurer);
    expect(found).toMatchObject({
      number: order.number,
      status: "new",
      needsCheck: false,
      email: order.email,
      phone: "0411000000",
      note: "Ordernote",
      personId: made.personId,
      paidAt: CLOCK.toISOString(),
      totalCents: 3000,
      gstCents: 273,
      gstIncluded: true,
      items: [{ sku: null, priceCents: 1500, quantity: 2, gstFree: false }],
      payment: {
        takenCents: 3000,
        refundedCents: 0,
        refundableCents: 3000,
        pendingRefundCents: null,
        dispute: "none",
      },
      receipt: { status: "pending", sentAt: null },
      changes: [],
      actions: {
        changeStatus: true,
        accept: false,
        refund: true,
        delete: false,
        resendReceipt: false,
      },
    });
    const limited = await read(order.id, manager);
    expect(limited.personId).toBeNull();
    expect(limited.actions.refund).toBe(false);
    await t.direct`
      update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${made.personId}
    `;
    expect((await read(order.id, treasurer)).personId).toBeNull();
  });

  it("reads an order whose buyer is gone as nulls", async () => {
    const order = await late();
    expect(await read(order.id)).toMatchObject({
      name: null,
      email: null,
      phone: null,
      note: null,
      personId: null,
    });
    const [listed] = (await list({ search: `${order.number}` })).orders;
    expect(listed).toMatchObject({ name: null, needsCheck: true });
  });

  it("names a change's staff by their linked adult contact, and nobody else", async () => {
    const order = await place();
    await status(order.id, "ready", false);
    const person = (child: boolean) =>
      t.inScope(w.scope, async (tx) => {
        const household = child
          ? await createHousehold(tx, t.kms, arn(), {
              now: CLOCK,
              label: "Synthetic Household",
              actorUserId: manager.userId,
            })
          : null;
        const made = await createPerson(tx, t.kms, arn(), {
          now: CLOCK,
          declaredAdult: !child,
          householdId: household?.householdId ?? null,
          dateOfBirth: child ? "2022-05-01" : null,
          givenName: child ? "Testchild" : "Linked",
          familyName: child ? "Minor" : "Sentinel",
          email: null,
          phone: null,
          actorUserId: manager.userId,
        });
        return made.personId;
      });
    const linkId = newId();
    const change = async () => (await read(order.id)).changes[0];
    const adult = await person(false);
    const child = await person(true);
    await t.direct`
      insert into app.user_links (id, org_id, community_id, user_id, person_id)
      values (${linkId}, ${w.scope.orgId}, ${w.scope.communityId}, ${manager.userId}, ${adult})
    `;
    try {
      expect(await change()).toMatchObject({ by: "staff", byName: "Linked Sentinel" });
      await t.direct`update app.user_links set person_id = ${child} where id = ${linkId}`;
      expect(await change()).toMatchObject({ by: "staff", byName: null });
    } finally {
      await t.direct`delete from app.user_links where id = ${linkId}`;
    }
    expect(await change()).toMatchObject({ by: "staff", byName: null });
  });

  // ---- Status -------------------------------------------------------------------------------

  const STATUSES = ["new", "ready", "completed", "cancelled"] as const;

  it("moves between every status and every other, and records each", async () => {
    const order = await place();
    let version = (await row(order.id)).version;
    let count = 0;
    for (const from of STATUSES) {
      for (const to of STATUSES.filter((s) => s !== from)) {
        if ((await row(order.id)).status !== from) {
          const moved = await status(order.id, from, false);
          version = moved.version;
          count += 1;
        }
        const answer = await status(order.id, to, false, version);
        version += 1;
        count += 1;
        expect(answer).toEqual({ changed: true, version, email: "none" });
        expect(await row(order.id), `${from} to ${to}`).toMatchObject({
          status: to,
          version,
          finished: to === "completed" || to === "cancelled",
        });
      }
    }
    expect(await changes(order.id)).toHaveLength(count);
    expect((await auditsOf(order.id)).filter((a) => a.endsWith("status_changed"))).toHaveLength(
      count,
    );
    const found = await read(order.id);
    expect(found.changes.at(-1)).toMatchObject({ by: "staff", emailRequested: false });
    expect(refunds).toEqual([]);
    expect((await paymentRow(order.paymentId)).status).toBe("paid");
  });

  it("writes nothing for the status it has, and refuses an old version", async () => {
    const order = await place();
    const { version } = await status(order.id, "ready");
    const before = await row(order.id);
    expect(await status(order.id, "ready", true, 1)).toEqual({
      changed: false,
      version,
      email: "none",
    });
    expect(await row(order.id)).toEqual(before);
    expect(await changes(order.id)).toHaveLength(1);
    await refused(
      "/status",
      { id: order.id, version: version - 1, status: "completed", emailBuyer: true },
      409,
      { code: "conflict" },
    );
    expect(await row(order.id)).toEqual(before);
  });

  it("queues only the latest email, and drops a waiting one with the tick off or back to New", async () => {
    const order = await place();
    const email = async () => {
      const { email_kind, email_status } = await row(order.id);
      return [email_kind, email_status];
    };
    expect((await status(order.id, "ready")).email).toBe("queued");
    expect(await email()).toEqual(["ready", "pending"]);
    expect((await status(order.id, "completed")).email).toBe("queued");
    expect(await email()).toEqual(["completed", "pending"]);
    expect((await status(order.id, "cancelled", false)).email).toBe("none");
    expect(await email()).toEqual([null, null]);
    await status(order.id, "ready");
    expect((await status(order.id, "new", true)).email).toBe("none");
    expect(await email()).toEqual([null, null]);
    expect((await changes(order.id)).map((c) => c.email_requested)).toEqual([
      true,
      true,
      false,
      true,
      false,
    ]);
    // One that was already sent is history: a change without email leaves it.
    await status(order.id, "ready");
    await t.direct`update app.shop_orders set email_status = 'sent' where id = ${order.id}`;
    await status(order.id, "new");
    expect(await email()).toEqual(["ready", "sent"]);
  });

  it("says when there is no address to email, and moves no held order", async () => {
    const gone = await late();
    await refused("/status", { id: gone.id, version: 2, status: "ready", emailBuyer: true }, 409, {
      code: "needs_checking",
    });
    await ok("/accept", { id: gone.id });
    expect((await status(gone.id, "ready")).email).toBe("no_address");
    expect(await row(gone.id)).toMatchObject({ email_kind: null, email_status: null });
    expect((await changes(gone.id)).at(-1)!.email_requested).toBe(true);
  });

  // ---- Refund -------------------------------------------------------------------------------

  it("needs giving.refund and a fresh second factor to refund", async () => {
    const order = await place();
    await t.setFresh(manager.userId, t.h.now());
    await refused("/refund", { id: order.id }, 403, "", manager);
    await t.setFresh(treasurer.userId, null);
    await refused("/refund", { id: order.id }, 403, { error: "fresh_required" }, treasurer);
    expect(refunds).toEqual([]);
    await refund({ id: order.id, amountCents: 100 });
    // The factor was spent.
    await refused("/refund", { id: order.id }, 403, { error: "fresh_required" }, treasurer);
    expect(refunds).toHaveLength(1);
  });

  it("refunds a part, then the rest, never more, and leaves the status", async () => {
    const order = await place();
    await refundRefused({ id: order.id, amountCents: 3001 }, "amount_too_large");
    expect(await refund({ id: order.id, amountCents: 1000 })).toEqual({
      refundedCents: 1000,
      status: "partly_refunded",
    });
    expect((await list({ search: order.email })).orders[0]!.refunded).toBe(true);
    expect(await refund({ id: order.id })).toEqual({ refundedCents: 3000, status: "refunded" });
    await refundRefused({ id: order.id }, "already_refunded");
    expect(await row(order.id)).toMatchObject({ state: "placed", status: "new", version: 2 });
    expect(await changes(order.id)).toEqual([]);
    expect((await auditsOf(order.id)).filter((a) => a.endsWith(".refunded"))).toHaveLength(2);
  });

  it("refuses a refund in dispute, and another amount while one is on its way", async () => {
    const disputed = await place();
    await apply(w, { kind: "dispute_created", paymentIntentId: disputed.intent });
    await refundRefused({ id: disputed.id }, "not_refundable");
    expect((await read(disputed.id, treasurer)).actions.refund).toBe(false);

    const order = await place();
    providerError = "provider_unavailable";
    await t.setFresh(treasurer.userId, t.h.now());
    await refused(
      "/refund",
      { id: order.id, amountCents: 500 },
      502,
      { error: "provider_unavailable" },
      treasurer,
    );
    providerError = null;
    await refundRefused({ id: order.id, amountCents: 700 }, "refund_pending");
    expect((await read(order.id)).payment!.pendingRefundCents).toBe(500);
  });

  it("cancels a held order refunded whole, leaving it for Delete; a part changes nothing", async () => {
    const order = await place({ taken: 500 });
    const before = await row(order.id);
    await refund({ id: order.id, amountCents: 200 });
    expect(await row(order.id)).toEqual(before);
    await refund({ id: order.id });
    expect(await row(order.id)).toMatchObject({
      state: "placed",
      status: "cancelled",
      finished: true,
      receipt_status: null,
      email_status: null,
    });
    expect(await changes(order.id)).toEqual([
      { status: "cancelled", changed_by: treasurer.userId, email_requested: false },
    ]);
    await refused("/accept", { id: order.id }, 409, { code: "not_held" });
    await ok("/delete", { id: order.id });
  });

  it("cancels a held order whose day-old waiting refund the check closes", async () => {
    const order = await place({ taken: 500 });
    providerError = "provider_unavailable";
    await t.setFresh(treasurer.userId, t.h.now());
    await refused("/refund", { id: order.id }, 502, { error: "provider_unavailable" }, treasurer);
    providerError = null;
    await t.direct`
      update app.payment_refunds set created_at = created_at - interval '23 hours'
      where payment_id = (select payment_id from app.shop_orders where id = ${order.id})
    `;
    const lastLine = () =>
      (t.log as { message: string; fields: Record<string, unknown> }[])
        .filter((line) => line.message === "request")
        .at(-1)!.fields;
    lookupError = "account_not_ready";
    await t.setFresh(treasurer.userId, t.h.now());
    await refused("/refund", { id: order.id }, 502, { error: "provider_unavailable" }, treasurer);
    expect(lastLine()).toMatchObject({ status: 502, errorCode: "ACCOUNT_NOT_READY" });
    lookupError = null;
    // An error of no known kind, thrown before any promise: its own words stay out of the log.
    lookupThrows = new TypeError("synthetic acct_secret words");
    await t.setFresh(treasurer.userId, t.h.now());
    await refused("/refund", { id: order.id }, 502, { error: "provider_unavailable" }, treasurer);
    expect(lastLine()).toMatchObject({ status: 502, errorCode: "PROVIDER_UNKNOWN" });
    expect(JSON.stringify(lastLine())).not.toContain("synthetic");
    lookupThrows = null;
    stripeRefunded = 500;
    expect(await refund({ id: order.id })).toEqual({ refundedCents: 500, status: "refunded" });
    expect(refunds).toHaveLength(1);
    expect(await row(order.id)).toMatchObject({ status: "cancelled", finished: true });
  });

  it("does the same when the whole refund is made in Stripe", async () => {
    const order = await place({ taken: 500 });
    await apply(w, { kind: "charge_refunded", paymentIntentId: order.intent, refundedCents: 500 });
    expect(await row(order.id)).toMatchObject({ state: "placed", status: "cancelled" });
    expect((await changes(order.id))[0]!.changed_by).toBeNull();
    expect((await read(order.id)).changes[0]).toMatchObject({ by: "system", byName: null });
    // A placed order's status is left to staff.
    const placed = await place();
    await apply(w, {
      kind: "charge_refunded",
      paymentIntentId: placed.intent,
      refundedCents: 3000,
    });
    expect(await row(placed.id)).toMatchObject({ state: "placed", status: "new" });
  });

  // ---- Accept -------------------------------------------------------------------------------

  it("accepts another amount: the total becomes it, the GST in proportion, with a receipt", async () => {
    const order = await place({ taken: 1000 });
    expect(await row(order.id)).toMatchObject({
      state: "attention",
      alert_status: "pending",
      receipt_status: null,
    });
    expect((await read(order.id)).actions).toMatchObject({ accept: true, changeStatus: false });
    await t.direct`update app.shop_orders set alert_status = 'sent' where id = ${order.id}`;
    expect(await ok("/accept", { id: order.id })).toEqual({ accepted: true });
    expect(await row(order.id)).toMatchObject({
      state: "placed",
      status: "new",
      total_cents: 1000,
      // 273 of 3000 is 91 of 1000.
      gst_cents: 91,
      receipt_status: "pending",
      // No second alert.
      alert_status: "sent",
    });
    expect((await paymentRow(order.paymentId)).status).toBe("paid");
    expect(await auditsOf(order.id)).toContain("commerce.order.accepted");
    await refused("/accept", { id: order.id }, 409, { code: "not_held" });
  });

  it("accepts an order paid after its buyer was erased, with no receipt", async () => {
    const order = await late();
    await ok("/accept", { id: order.id });
    expect(await row(order.id)).toMatchObject({
      state: "placed",
      status: "new",
      total_cents: 3000,
      gst_cents: 273,
      receipt_status: null,
    });
  });

  it("can't accept an unknown amount, a disputed or a refunded payment", async () => {
    // Under the smallest amount the ledger keeps: what was taken is unknown.
    const unknown = await place({ taken: 50 });
    await refused("/accept", { id: unknown.id }, 409, { code: "amount_unknown" });
    expect((await read(unknown.id)).payment!.takenCents).toBeNull();
    const disputed = await late();
    await apply(w, { kind: "dispute_created", paymentIntentId: disputed.intent });
    await refused("/accept", { id: disputed.id }, 409, { code: "disputed" });
    const lost = await late();
    await apply(w, { kind: "dispute_closed", paymentIntentId: lost.intent, outcome: "lost" });
    expect(await row(lost.id)).toMatchObject({ state: "placed", status: "cancelled" });
    await refused("/accept", { id: lost.id }, 409, { code: "not_held" });
    const placed = await place();
    await refused("/accept", { id: placed.id }, 409, { code: "not_held" });
  });

  it("takes the payment before the order, as Stripe's events do, so neither deadlocks", async () => {
    const order = await place({ taken: 500 });
    let release!: () => void;
    let arrived!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    atMoney = async () => {
      arrived();
      await held;
    };
    const event = apply(w, {
      kind: "charge_refunded",
      paymentIntentId: order.intent,
      refundedCents: 500,
    });
    await reached;
    // The event holds the payment and has not reached the order.
    const accepting = call("/accept", manager, { id: order.id });
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await event;
    const answer = await accepting;
    expect([answer.status, answer.text]).toEqual([409, JSON.stringify({ code: "not_held" })]);
    expect(await row(order.id)).toMatchObject({ state: "placed", status: "cancelled" });
  });

  // ---- Delete and the receipt ---------------------------------------------------------------

  it("deletes a finished order only, and keeps its payment and the buyer's name and email", async () => {
    const order = await place();
    await refused("/delete", { id: order.id }, 409, { code: "not_finished" });
    await status(order.id, "ready");
    await refused("/delete", { id: order.id }, 409, { code: "not_finished" });
    const held = await place({ taken: 500 });
    await refused("/delete", { id: held.id }, 409, { code: "not_finished" });
    await status(order.id, "completed");
    await t.setFresh(treasurer.userId, t.h.now());
    providerError = "provider_unavailable";
    await refused("/refund", { id: order.id }, 502, { error: "provider_unavailable" }, treasurer);
    providerError = null;
    expect((await read(order.id)).actions.delete).toBe(false);
    await refused("/delete", { id: order.id }, 409, { code: "refund_pending" });
    await refund({ id: order.id });
    await apply(w, { kind: "dispute_created", paymentIntentId: order.intent });
    expect((await read(order.id)).actions.delete).toBe(false);
    await refused("/delete", { id: order.id }, 409, { code: "disputed" });
    await apply(w, { kind: "dispute_closed", paymentIntentId: order.intent, outcome: "won" });

    const before = await row(order.id);
    expect(await ok("/delete", { id: order.id })).toEqual({ deleted: true });
    expect(await row(order.id)).toMatchObject({
      deleted: true,
      phone: null,
      note: null,
      name: before.name,
      email: before.email,
      receipt_status: null,
      email_status: null,
      alert_status: null,
    });
    expect(await paymentRow(order.paymentId)).toEqual({ status: "paid", refunded_cents: 3000 });
    const [lines] = await t.direct`
      select count(*)::int as n from app.shop_order_items where order_id = ${order.id}
    `;
    expect(lines!.n).toBe(1);
    expect((await list({ search: order.email })).orders).toEqual([]);
    for (const [route, body] of BY_ID) {
      await t.setFresh(treasurer.userId, t.h.now());
      await refused(route, { ...body, id: order.id }, 404, "", treasurer);
    }
    expect(await auditsOf(order.id)).toContain("commerce.order.deleted");
  });

  it("queues the receipt again once it was sent or failed, and not while it waits", async () => {
    const order = await place();
    await refused("/resend-receipt", { id: order.id }, 409, { code: "receipt_pending" });
    for (const [state, sentAt] of [
      ["sent", CLOCK],
      ["failed", null],
    ] as const) {
      await t.direct`
        update app.shop_orders
        set receipt_status = ${state}, receipt_sent_at = ${sentAt}, receipt_attempts = 5
        where id = ${order.id}
      `;
      expect((await read(order.id)).actions.resendReceipt).toBe(true);
      expect(await ok("/resend-receipt", { id: order.id })).toEqual({ queued: true });
      expect(await row(order.id)).toMatchObject({
        receipt_status: "pending",
        receipt_attempts: 0,
        version: 2,
      });
      await refused("/resend-receipt", { id: order.id }, 409, { code: "receipt_pending" });
    }
    const held = await place({ taken: 500 });
    await refused("/resend-receipt", { id: held.id }, 409, { code: "no_receipt" });
    const gone = await late();
    await ok("/accept", { id: gone.id });
    await refused("/resend-receipt", { id: gone.id }, 409, { code: "no_buyer_email" });
    expect(await auditsOf(order.id)).toContain("commerce.order.receipt_resent");
  });

  // ---- The setting and what is written down -------------------------------------------------

  it("keeps each person's own new-order setting, off at first", async () => {
    expect(await ok("/alert/read", {})).toEqual({ on: false });
    expect(await ok("/alert/save", { on: true })).toEqual({ saved: true });
    await ok("/alert/save", { on: true });
    expect(await ok("/alert/read", {})).toEqual({ on: true });
    expect(await ok("/alert/read", {}, treasurer)).toEqual({ on: false });
    expect(await ok("/alert/read", {}, siblingStaff, sibling)).toEqual({ on: false });
    const users = await t.direct<{ user_id: string }[]>`
      select user_id::text as user_id from app.shop_order_alerts
      where community_id = ${w.scope.communityId}
    `;
    expect(users).toEqual([{ user_id: manager.userId }]);
    await ok("/alert/save", { on: false });
    expect(await ok("/alert/read", {})).toEqual({ on: false });
  });

  it("writes no buyer's detail or amount into a log line or an audit row", async () => {
    const order = await place();
    await read(order.id);
    await status(order.id, "cancelled");
    const written = JSON.stringify([await t.auditRows(w.scope.orgId, "commerce.%"), t.log]);
    for (const secret of [order.email, "Ordernote", "0411000000", "Buyer Synth", "Sentinel"]) {
      expect(written, secret).not.toContain(secret);
    }
    const stored = await row(order.id);
    expect(stored.email!.toString()).not.toContain("example.com");
  });
});
