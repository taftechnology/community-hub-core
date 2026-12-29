import { addMember } from "@community-hub/access/testing";
import {
  acceptOrderIn,
  changeOrderStatusIn,
  claimShopEmailIn,
  createOrderPayments,
  deleteOrderIn,
  eraseOldOrderDetailsIn,
  eraseUnpaidOrdersIn,
  openShopOrderIn,
  resendOrderReceiptIn,
  saveOrderAlertIn,
  type OrderStatus,
  type ShopSealer,
} from "@community-hub/commerce";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, type AppTransaction } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createLedgerRepository,
  openOrderPaymentIn,
  type DonorSealer,
  type LedgerEvent,
} from "@community-hub/giving";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createFormSealer } from "./forms-sealer.js";
import type { MembershipMessage } from "./mail/ses-membership.js";
import { runDueShop } from "./shop-timer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type Scope } from "./test-support/forms-public-harness.js";

// Task 9 of the commerce plan: the shop's emails and cleaning up, over real Postgres through the
// roles, with the real ledger and community key and mail fakes. Everything here is synthetic.

const PORT = 18808;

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

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Every made-up word about a buyer or a product, none of which may reach a log. */
const PRIVATE = ["Buyer", "Synthbuyer", "Ordernote", "Secretcandle", "@example.com", "0411"];
const ADMIN = "https://admin.example.test";

const intentId = () => `pi_synth${newId().replaceAll("-", "").slice(-16)}`;
const eventId = () => `evt_synth_${newId().replaceAll("-", "").slice(-16)}`;
const later = (ms: number) => new Date(CLOCK.getTime() + ms);
const minutes = (n: number) => later(n * 60_000);

interface Shop {
  readonly scope: Scope;
  readonly account: string;
}

interface Placed {
  readonly id: string;
  readonly number: number;
  readonly paymentId: string;
  readonly reference: string;
  readonly email: string;
  readonly total: number;
  readonly productId: string;
}

type Staff = { to: string; subject: string; text: string };

describe("the shop's emails and cleaning up", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let checkout: never;
  let w: Shop;
  /** Another community of the same organisation. */
  let sibling: Shop;
  let admin: Session;
  let manager: Session;
  let helper: Session;
  let sealer: ShopSealer;
  let sent: MembershipMessage[];
  let toStaff: Staff[];
  let logged: unknown[];
  let held: boolean;
  let counted: number;
  let seq = 0;

  const address = (userId: string) => `${userId}@staff.example.test`;
  const brake = { holds: async () => held, sent: () => void (counted += 1) };
  const unused = async (): Promise<never> => {
    throw new Error("never called for an order payment");
  };
  const donorSealer: DonorSealer = { seal: unused, open: unused, index: unused };

  const ledger = () =>
    createLedgerRepository({
      sql: t.app,
      now: () => CLOCK,
      sealer: donorSealer,
      provider: { getPayment: unused, refundPlatformFee: async () => {}, getAccountStatus: unused },
      order: createOrderPayments({ sealer, resolveContact: async () => null, now: () => CLOCK }),
    });

  const apply = (shop: Shop, event: LedgerEvent) =>
    withRequest({ requestId: newId() }, () =>
      ledger().apply(
        shop.scope,
        { eventId: eventId(), type: "synthetic.event", accountId: shop.account },
        event,
      ),
    );

  function pass(
    now: Date = CLOCK,
    options: {
      off?: boolean;
      send?: (message: MembershipMessage) => Promise<void>;
      staff?: (message: Staff) => Promise<void>;
      pageSize?: number;
      perCommunity?: number;
      sleep?: (ms: number) => Promise<void>;
    } = {},
  ): Promise<boolean> {
    return runDueShop({
      checkout,
      sealer,
      now: () => now,
      mail:
        options.off === true
          ? undefined
          : {
              buyer: { send: options.send ?? (async (message) => void sent.push(message)) },
              staff: { send: options.staff ?? (async (message) => void toStaff.push(message)) },
            },
      brake,
      mailPerSecond: 1,
      sleep: options.sleep ?? (async () => {}),
      readEmails: async (userIds) => new Map(userIds.map((id) => [id, address(id)])),
      adminOrigin: ADMIN,
      log: (message, fields) => logged.push({ message, ...fields }),
      ...(options.pageSize === undefined ? {} : { pageSize: options.pageSize }),
      ...(options.perCommunity === undefined ? {} : { perCommunity: options.perCommunity }),
    });
  }

  async function newShop(scope: Scope): Promise<Shop> {
    const account = `acct_synth${newId().replaceAll("-", "").slice(-16)}`;
    await t.direct`
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status,
        legal_name, abn)
      values (${scope.orgId}, ${scope.communityId}, ${account}, 'ready', 'Synth Parish Trust',
        '12345678901')
    `;
    await t.direct`
      insert into app.shop_settings (org_id, community_id, pickup_text, prices_include_gst)
      values (${scope.orgId}, ${scope.communityId}, 'At the office', true)
    `;
    await t.direct`
      insert into app.community_profiles (org_id, community_id, site_title, time_zone,
        general_email, version, updated_at, updated_by_user_id)
      values (${scope.orgId}, ${scope.communityId}, 'Sample Parish', 'Australia/Sydney',
        'office@example.test', 1, now(), ${newId()})
    `;
    return { scope, account };
  }

  async function world(label: string, entitled = true): Promise<Shop> {
    const made = await t.h.newWorld(label);
    if (entitled) {
      await entitle(made.scope);
    }
    return newShop(made.scope);
  }

  async function entitle(where: Scope) {
    const planKey = `synth_shoptimer_${where.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.commerce", limit: null },
        { key: "people.directory", limit: null },
      ],
    });
    await assignPlan(t.platform, { organisationId: where.orgId, planKey, now: CLOCK });
  }

  async function open(
    options: { shop?: Shop; price?: number; quantity?: number } = {},
  ): Promise<Placed> {
    const shop = options.shop ?? w;
    const price = options.price ?? 1500;
    const quantity = options.quantity ?? 2;
    const productId = newId();
    seq += 1;
    await t.direct`
      insert into app.shop_products
        (org_id, community_id, id, version, status, name, price_cents, featured, gst_free,
         created_by, created_at, updated_at)
      values (${shop.scope.orgId}, ${shop.scope.communityId}, ${productId}, 1, 'active',
        ${`Secretcandle ${seq}`}, ${price}, false, false, ${newId()}, now(), now())
    `;
    const email = `synthbuyer${seq}@example.com`;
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
      productId,
    };
  }

  async function pay(order: Placed, taken = order.total, shop = w) {
    await apply(shop, {
      kind: "session_completed",
      reference: order.reference,
      mode: "payment",
      paid: true,
      amountCents: taken,
      paymentIntentId: intentId(),
      subscriptionId: null,
      donor: { name: null, email: null },
    });
  }

  async function place(options: Parameters<typeof open>[0] & { taken?: number } = {}) {
    const order = await open(options);
    await pay(order, options.taken ?? order.total, options.shop ?? w);
    return order;
  }

  async function row(id: string) {
    const [found] = await t.direct<
      {
        version: number;
        state: string;
        status: string;
        name: Buffer | null;
        email: Buffer | null;
        email_bidx: Buffer | null;
        phone: Buffer | null;
        note: Buffer | null;
        receipt_status: string | null;
        receipt_attempts: number;
        email_kind: string | null;
        email_status: string | null;
        email_attempts: number;
        alert_status: string | null;
        alert_attempts: number;
        kept: string;
      }[]
    >`
      select *, concat_ws(' ', id, number, payment_id, total_cents, gst_cents, gst_included,
        item_count, state, status, version, created_at, updated_at, paid_at) as kept
      from app.shop_orders where id = ${id}
    `;
    return found!;
  }

  const items = (id: string) => t.direct`
    select * from app.shop_order_items where order_id = ${id} order by position
  `;

  const move = async (id: string, status: OrderStatus, now = CLOCK, emailBuyer = true) => {
    const { version } = await row(id);
    return t.inScope(w.scope, (tx) =>
      changeOrderStatusIn(tx, w.scope, {
        actorUserId: manager.userId,
        now,
        id,
        version,
        status,
        emailBuyer,
      }),
    );
  };

  const alerts = (session: Session, on: boolean, shop = w) =>
    t.inScope(shop.scope, (tx) =>
      saveOrderAlertIn(tx, shop.scope, { userId: session.userId, now: CLOCK, on }),
    );

  const to = () => sent.map((message) => message.to).sort();
  const subjects = () => sent.map((message) => message.subject).sort();

  /** Places an order and sends what that owes, so that a test sees only what follows. */
  async function settled(options: Parameters<typeof place>[0] = {}) {
    const order = await place(options);
    await pass();
    sent = [];
    toStaff = [];
    return order;
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) => {
      checkout = staffDeps.checkout as never;
      return [];
    });
    await t.start();
    sealer = createFormSealer({ kms: () => t.kms, keyArn: arn() });
    w = await world("shoptimer");
    const siblingScope = { orgId: w.scope.orgId, communityId: newId() };
    await t.platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${siblingScope.communityId}::uuid, ${siblingScope.orgId}::uuid,
        ${`shoptimer-sib-${siblingScope.communityId.slice(-12)}`}, 'au')
    `;
    sibling = await newShop(siblingScope);
    admin = await t.owner(w.scope);
    manager = await t.withRole(w.scope, admin, "manager", { permissions: ["commerce.manage"] });
    helper = await t.withRole(w.scope, admin, "helper", { permissions: ["commerce.manage"] });
  }, 300_000);

  beforeEach(async () => {
    // Other files' orders would list their communities in the pass too.
    await t.direct`delete from app.shop_order_items`;
    await t.direct`delete from app.shop_order_changes`;
    await t.direct`delete from app.shop_orders`;
    await t.direct`delete from app.shop_order_alerts`;
    sent = [];
    toStaff = [];
    logged = [];
    held = false;
    counted = 0;
  });

  afterAll(async () => {
    await t?.stop();
  });

  // ---- The receipt --------------------------------------------------------------------------

  it("sends the receipt and the alert once, over two timers at once and later passes", async () => {
    await alerts(manager, true);
    const order = await place();
    await Promise.all([pass(), pass()]);
    await pass(minutes(20));
    expect(to()).toEqual([order.email]);
    expect(sent[0]).toMatchObject({
      fromName: "Sample Parish",
      replyTo: "office@example.test",
      subject: `Tax invoice for order ${order.number}, Sample Parish`,
    });
    for (const words of [
      "Synth Parish Trust",
      "ABN 12 345 678 901",
      "Date paid: 14 December 2026",
      "2 x A$15.00 = A$30.00",
      "Total: A$30.00",
      "GST included in the total: A$2.73",
      "At the office",
      "This is a purchase, not a donation.",
    ]) {
      expect(sent[0]!.text).toContain(words);
    }
    expect(sent[0]!.text).not.toMatch(/Buyer|Ordernote|0411/);
    expect(toStaff).toEqual([
      {
        to: address(manager.userId),
        subject: `New order ${order.number}, Sample Parish`,
        text: [
          `New order ${order.number}, Sample Parish`,
          "",
          `${ADMIN}/shop/orders/${order.id}`,
        ].join("\n"),
      },
    ]);
    expect(await row(order.id)).toMatchObject({
      receipt_status: "sent",
      receipt_attempts: 1,
      alert_status: "sent",
    });
    expect(counted).toBe(1);
  });

  it("takes the lines from the order, not from today's products", async () => {
    const order = await place();
    await t.direct`
      update app.shop_products
      set name = 'Renamed', price_cents = 9900, deleted_at = now()
      where id = ${order.productId}
    `;
    await pass();
    expect(sent[0]!.text).toContain("Secretcandle");
    expect(sent[0]!.text).toContain("2 x A$15.00 = A$30.00");
    expect(sent[0]!.text).not.toMatch(/Renamed|99\.00/);
  });

  it("shows the amount paid apart from the products when staff accepted another amount", async () => {
    const order = await place({ taken: 2000 });
    await pass();
    expect(sent).toEqual([]);
    await t.inScope(w.scope, (tx) =>
      acceptOrderIn(tx, w.scope, { actorUserId: manager.userId, now: CLOCK, id: order.id }),
    );
    await pass();
    expect(sent[0]!.text).toContain("Products: A$30.00\nAmount paid: A$20.00");
    expect(sent[0]!.text).toContain("GST included in the amount paid: A$1.82");
  });

  it("tries the receipt 5 times, 15 minutes apart, then fails it", async () => {
    const order = await place();
    let tries = 0;
    const send = async () => {
      tries += 1;
      throw new Error(`${order.email} refused Secretcandle`);
    };
    for (let i = 0; i < 5; i += 1) {
      await pass(minutes(15 * i), { send });
      await pass(minutes(15 * i + 14), { send });
      expect(tries).toBe(i + 1);
    }
    expect((await row(order.id)).receipt_status).toBe("failed");
    await pass(minutes(200), { send });
    expect(tries).toBe(5);
    expect(logged).toEqual(Array(5).fill({ message: "shop_receipt_failed", errorClass: "Error" }));
  });

  it("takes a claim that was never finished again after 15 minutes", async () => {
    const order = await place();
    const claim = await t.inScope(w.scope, (tx) =>
      claimShopEmailIn(tx, w.scope, { email: "receipt", now: CLOCK }),
    );
    expect(claim).toMatchObject({ id: order.id, attempts: 1 });
    await pass(minutes(14));
    expect(sent).toEqual([]);
    await pass(minutes(15));
    expect(to()).toEqual([order.email]);
    expect(await row(order.id)).toMatchObject({ receipt_status: "sent", receipt_attempts: 2 });
  });

  it("sends the receipt again when staff ask", async () => {
    const order = await settled();
    await t.inScope(w.scope, (tx) =>
      resendOrderReceiptIn(tx, w.scope, { actorUserId: manager.userId, now: CLOCK, id: order.id }),
    );
    await pass();
    expect(to()).toEqual([order.email]);
  });

  // ---- The status emails and the brake ------------------------------------------------------

  it("sends only the latest status, and nothing for a move back to New", async () => {
    const two = await settled();
    const back = await settled();
    const quiet = await settled();
    await move(two.id, "ready");
    await move(two.id, "completed");
    await move(back.id, "cancelled");
    await move(back.id, "new");
    await move(quiet.id, "ready", CLOCK, false);
    await pass();
    await pass(minutes(20));
    expect(subjects()).toEqual([`Order ${two.number} is completed, Sample Parish`]);
    expect(await row(two.id)).toMatchObject({ email_status: "sent", email_attempts: 1 });
  });

  it("says ready to collect with the pick-up text, and cancelled without promising money", async () => {
    const ready = await settled();
    const cancelled = await settled();
    await move(ready.id, "ready");
    await move(cancelled.id, "cancelled");
    await pass();
    const text = (number: number) =>
      sent.find((message) => message.subject.startsWith(`Order ${number} `))!.text;
    expect(text(ready.number)).toContain("How to collect your order:\nAt the office");
    expect(text(cancelled.number)).toContain("This email does not confirm one.");
  });

  it("does not mark a newer status as sent when it changed while the older one went", async () => {
    const order = await settled();
    await move(order.id, "ready");
    await pass(CLOCK, {
      send: async (message) => {
        sent.push(message);
        await move(order.id, "completed", minutes(1));
      },
      perCommunity: 1,
    });
    expect(await row(order.id)).toMatchObject({
      email_kind: "completed",
      email_status: "pending",
      email_attempts: 0,
    });
    await pass(minutes(2));
    expect(sent.map((message) => message.subject.split(",")[0])).toEqual([
      `Order ${order.number} is ready to collect`,
      `Order ${order.number} is completed`,
    ]);
  });

  it("sends nothing for a deleted order", async () => {
    await alerts(manager, true);
    const order = await place();
    await move(order.id, "completed");
    await t.inScope(w.scope, (tx) =>
      deleteOrderIn(tx, w.scope, { actorUserId: manager.userId, now: CLOCK, id: order.id }),
    );
    await pass();
    expect(sent).toEqual([]);
    expect(toStaff).toEqual([]);
  });

  it("holds status emails and alerts under the brake, and sends the receipt anyway", async () => {
    await alerts(manager, true);
    const order = await place();
    await move(order.id, "ready");
    held = true;
    await pass();
    expect(subjects()).toEqual([`Tax invoice for order ${order.number}, Sample Parish`]);
    expect(toStaff).toEqual([]);
    expect(await row(order.id)).toMatchObject({
      email_status: "pending",
      email_attempts: 0,
      alert_status: "pending",
      alert_attempts: 0,
    });
    expect(counted).toBe(0);
    held = false;
    await pass();
    expect(sent).toHaveLength(2);
    expect(toStaff).toHaveLength(1);
    expect(counted).toBe(2);
  });

  it("paces the emails a second apart and takes the rest at once", async () => {
    const orders = [await settled(), await settled(), await settled()];
    for (const order of orders) {
      await move(order.id, "ready");
    }
    const slept: number[] = [];
    const sleep = async (ms: number) => void slept.push(ms);
    expect(await pass(CLOCK, { perCommunity: 2, sleep })).toBe(true);
    expect(sent).toHaveLength(2);
    expect(slept).toContain(1000);
    expect(await pass(CLOCK, { perCommunity: 2, sleep })).toBe(false);
    expect(sent).toHaveLength(3);
  });

  // ---- The switch ---------------------------------------------------------------------------

  it("sends and marks nothing while emails are off, and cleans all the same", async () => {
    await alerts(manager, true);
    const order = await place();
    await move(order.id, "ready");
    const unpaid = await open();
    await t.direct`
      update app.shop_orders set created_at = ${later(-8 * DAY)} where id = ${unpaid.id}
    `;
    await pass(CLOCK, { off: true });
    await pass(later(30 * DAY), { off: true });
    expect([sent, toStaff]).toEqual([[], []]);
    expect(await row(order.id)).toMatchObject({
      receipt_status: "pending",
      receipt_attempts: 0,
      email_status: "pending",
      email_attempts: 0,
      alert_status: "pending",
      alert_attempts: 0,
    });
    expect((await row(unpaid.id)).name).toBeNull();
  });

  it("when emails come back, sends every receipt and drops what waited over 48 hours", async () => {
    await alerts(manager, true);
    const old = await place();
    await move(old.id, "ready");
    await pass(CLOCK, { off: true });
    await pass(later(48 * HOUR + 1));
    expect(to()).toEqual([old.email]);
    expect(sent[0]!.subject).toContain("Tax invoice");
    expect(toStaff).toEqual([]);
    expect(await row(old.id)).toMatchObject({
      receipt_status: "sent",
      email_kind: null,
      email_status: null,
      alert_status: null,
    });
  });

  it("still sends a status email and an alert that waited under 48 hours", async () => {
    await alerts(manager, true);
    const order = await place();
    await move(order.id, "ready");
    await pass(later(47 * HOUR));
    expect(sent).toHaveLength(2);
    expect(toStaff).toHaveLength(1);
  });

  // ---- The staff alert ----------------------------------------------------------------------

  it("tells staff to check the payment of a held order, and of one paid too late", async () => {
    await alerts(manager, true);
    const short = await place({ taken: 500 });
    const late = await open();
    await t.direct`
      update app.shop_orders set created_at = ${later(-8 * DAY)} where id = ${late.id}
    `;
    await pass();
    await pay(late);
    await pass();
    expect(toStaff.map((mail) => mail.subject).sort()).toEqual(
      [short.number, late.number].map((n) => `Order ${n}: check the payment, Sample Parish`).sort(),
    );
    expect(toStaff[0]!.text).not.toMatch(/Buyer|Secretcandle|\$|@/);
    expect(sent).toEqual([]);
  });

  it("alerts only those who asked and still hold commerce.manage", async () => {
    const taken = await t.withRole(w.scope, admin, "taken", { permissions: ["commerce.manage"] });
    const gone = await t.withRole(w.scope, admin, "gone", { permissions: ["commerce.manage"] });
    for (const session of [manager, taken, gone]) {
      await alerts(session, true);
    }
    await t.direct`delete from app.community_role_grants where user_id = ${taken.userId}`;
    await t.direct`
      update app.organisation_members set status = 'deactivated'
      where user_id = ${gone.userId}
    `;
    await place();
    await pass();
    expect(toStaff.map((mail) => mail.to)).toEqual([address(manager.userId)]);
  });

  it("finishes an alert that has nobody to tell", async () => {
    const order = await place();
    await pass();
    await alerts(manager, true);
    await pass(minutes(20));
    expect(toStaff).toEqual([]);
    expect(await row(order.id)).toMatchObject({ alert_status: null, alert_attempts: 0 });
  });

  it("finishes an alert one of two people got, and tries again when nobody did", async () => {
    await alerts(manager, true);
    await alerts(helper, true);
    const one = await place();
    await pass(CLOCK, {
      staff: async (mail) => {
        if (mail.to === address(helper.userId)) {
          throw new Error(mail.to);
        }
        toStaff.push(mail);
      },
    });
    await pass(minutes(20));
    expect(toStaff.map((mail) => mail.to)).toEqual([address(manager.userId)]);
    expect((await row(one.id)).alert_status).toBe("sent");

    const none = await place();
    let tries = 0;
    const staff = async () => {
      tries += 1;
      throw new Error("synthetic");
    };
    for (let i = 0; i < 6; i += 1) {
      await pass(minutes(15 * i), { staff });
    }
    expect(tries).toBe(10);
    expect((await row(none.id)).alert_status).toBe("failed");
    expect(logged).toEqual(Array(11).fill({ message: "shop_alert_failed", errorClass: "Error" }));
  });

  // ---- Communities that can't send ----------------------------------------------------------

  it("sends a blocked community's receipt, and holds its other emails until it is back", async () => {
    const suspended = await world("shoptimersus");
    const unentitled = await world("shoptimerplain");
    const made = [];
    for (const shop of [suspended, unentitled]) {
      const person = await t.owner(shop.scope);
      await alerts(person, true, shop);
      const order = await place({ shop });
      const { version } = await row(order.id);
      await t.inScope(shop.scope, (tx) =>
        changeOrderStatusIn(tx, shop.scope, {
          actorUserId: person.userId,
          now: CLOCK,
          id: order.id,
          version,
          status: "ready",
          emailBuyer: true,
        }),
      );
      made.push(order);
    }
    await t.direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.scope.communityId}
    `;
    await t.direct`
      delete from platform.organisation_plans where organisation_id = ${unentitled.scope.orgId}
    `;
    await pass(CLOCK, { pageSize: 1 });
    expect(to()).toEqual(made.map((order) => order.email).sort());
    expect(sent.every((message) => message.subject.startsWith("Tax invoice"))).toBe(true);
    expect(toStaff).toEqual([]);
    for (const order of made) {
      expect(await row(order.id)).toMatchObject({ email_attempts: 0, alert_attempts: 0 });
    }
    await t.direct`
      update platform.communities set suspended_at = null, suspended_reason = null
      where id = ${suspended.scope.communityId}
    `;
    await entitle(unentitled.scope);
    sent = [];
    await pass(CLOCK, { pageSize: 1 });
    expect(sent).toHaveLength(2);
    expect(toStaff).toHaveLength(2);
  });

  it("does not let one community's failure stop another's", async () => {
    const mine = await place();
    const theirs = await place({ shop: sibling });
    // A sealed email that doesn't open.
    await t.direct`update app.shop_orders set email = ${Buffer.alloc(64, 1)} where id = ${mine.id}`;
    await pass(CLOCK, { pageSize: 1 });
    expect(to()).toEqual([theirs.email]);
    expect(logged).toHaveLength(1);
    expect((await row(mine.id)).receipt_status).toBe("pending");
  });

  // ---- Cleaning up --------------------------------------------------------------------------

  const made = async (order: Placed, age: number) => {
    await t.direct`
      update app.shop_orders set created_at = ${later(-age)} where id = ${order.id}
    `;
  };

  it("erases an unpaid order's buyer after 7 days and keeps the rest in place", async () => {
    const young = await open();
    const old = await open();
    await made(young, 7 * DAY - HOUR);
    await made(old, 7 * DAY + HOUR);
    const before = await row(old.id);
    const lines = await items(old.id);
    await pass();
    expect((await row(young.id)).name).not.toBeNull();
    const after = await row(old.id);
    expect(after).toMatchObject({
      name: null,
      email: null,
      email_bidx: null,
      phone: null,
      note: null,
      kept: before.kept,
    });
    expect(await items(old.id)).toEqual(lines);
    await pass();
    expect((await row(old.id)).kept).toBe(before.kept);
  });

  it("leaves an unpaid order whose payment an event holds, which then places it", async () => {
    const order = await open();
    await made(order, 8 * DAY);
    await t.direct.begin(async (tx) => {
      await tx`select 1 from app.payments where id = ${order.paymentId} for update`;
      await pass();
    });
    expect((await row(order.id)).name).not.toBeNull();
    await pay(order);
    await pass(later(30 * DAY), { off: true });
    expect(await row(order.id)).toMatchObject({ state: "placed" });
    expect((await row(order.id)).name).not.toBeNull();
    expect((await row(order.id)).email).not.toBeNull();
  });

  it("erases phone and note 90 days after the end, and keeps name and email", async () => {
    const young = await settled();
    const old = await settled();
    await move(young.id, "completed", later(-90 * DAY + HOUR), false);
    await move(old.id, "cancelled", later(-90 * DAY - HOUR), false);
    await pass();
    expect((await row(young.id)).phone).not.toBeNull();
    expect((await row(young.id)).note).not.toBeNull();
    const after = await row(old.id);
    expect([after.phone, after.note]).toEqual([null, null]);
    expect(after.name).not.toBeNull();
    expect(after.email).not.toBeNull();
  });

  it("erases phone and note a year after payment, whatever the status", async () => {
    const young = await settled();
    const old = await settled();
    await t.direct`
      update app.shop_orders set paid_at = ${later(-365 * DAY + HOUR)} where id = ${young.id}
    `;
    await t.direct`
      update app.shop_orders set paid_at = ${later(-365 * DAY - HOUR)} where id = ${old.id}
    `;
    await pass();
    expect((await row(young.id)).phone).not.toBeNull();
    expect(await row(old.id)).toMatchObject({ phone: null, note: null, status: "new" });
    expect((await row(old.id)).name).not.toBeNull();
  });

  it("cleans only the community it was asked for, without row level security", async () => {
    const order = await open({ shop: sibling });
    await made(order, 8 * DAY);
    const finished = await place({ shop: sibling });
    await t.direct`
      update app.shop_orders set paid_at = ${later(-400 * DAY)} where id = ${finished.id}
    `;
    const asOwner = (work: (tx: AppTransaction) => Promise<number>) =>
      withRequest({ requestId: newId() }, () =>
        t.direct.begin(async (tx) => {
          await tx`
            select set_config('app.org_id', ${w.scope.orgId}, true),
              set_config('app.community_id', ${w.scope.communityId}, true)
          `;
          return work(tx as unknown as AppTransaction);
        }),
      );
    expect(await asOwner((tx) => eraseUnpaidOrdersIn(tx, w.scope, CLOCK))).toBe(0);
    expect(await asOwner((tx) => eraseOldOrderDetailsIn(tx, w.scope, CLOCK))).toBe(0);
    expect((await row(order.id)).name).not.toBeNull();
    expect((await row(finished.id)).phone).not.toBeNull();
  });

  it("logs nothing about a buyer or a product", async () => {
    await alerts(manager, true);
    const order = await place();
    await move(order.id, "ready");
    const fail = async () => {
      throw new Error(`${order.email} Buyer Synthbuyer Ordernote Secretcandle 0411`);
    };
    await pass(CLOCK, { send: fail, staff: fail });
    expect(logged.length).toBeGreaterThan(0);
    for (const word of PRIVATE) {
      expect(JSON.stringify(logged)).not.toContain(word);
    }
  });
});
