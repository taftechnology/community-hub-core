import { createHash } from "node:crypto";

import { applyProductMigrations, newId, type AppTransaction } from "@community-hub/db";
import type { OrderPaid } from "@community-hub/giving";
import { PeopleError } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  connect,
  inScope,
  inScopeWithoutRls,
  makeScope,
  type Scope,
} from "../test/fixtures/support.js";
import { openShopOrderIn, readReturnOrderIn, type ShopSealer } from "./checkout.js";
import { createOrderPayments, type ResolveBuyerContact } from "./payments.js";
import { readPublicShopIn } from "./public-shop.js";

// The order as the checkout writes it and as Stripe's payment finishes it. Sealing here only marks
// the bytes: what the columns hold under the community key is proved over the real route.

const NOW = new Date("2027-03-10T01:00:00Z");

const session = {
  seal: async (input: { value: string }) => Buffer.from(`sealed:${input.value}`),
  open: async (input: { bytes: Uint8Array }) => Buffer.from(input.bytes).toString().slice(7),
  blind: async (input: { value: string }) => createHash("sha256").update(input.value).digest(),
};
const sealer: ShopSealer = {
  openOrCreate: async () => session,
  openExisting: async () => session,
};

describe("buying", () => {
  const { direct, app, owner } = connect();
  let scope: Scope;
  let other: Scope;

  async function product(at: Scope, name: string, status = "active", price = 1500) {
    const id = newId();
    await direct`
      insert into app.shop_products
        (org_id, community_id, id, version, status, name, sku, price_cents, cost_cents, featured,
         gst_free, created_by, created_at, updated_at)
      values (${at.orgId}, ${at.communityId}, ${id}, 1, ${status}, ${name},
        ${`sku-${id.slice(-12)}`}, ${price}, 1, false, false, ${newId()}, now(), now())
    `;
    return id;
  }

  async function pickup(at: Scope) {
    await direct`
      insert into app.shop_settings (org_id, community_id, pickup_text)
      values (${at.orgId}, ${at.communityId}, 'At the office')
    `;
  }

  async function payment(tx: AppTransaction, at: Scope, orderId: string, amountCents: number) {
    const paymentId = newId();
    const reference = `ref_${newId().replaceAll("-", "")}`;
    await tx`
      insert into app.payments
        (org_id, community_id, id, reference, purpose, purpose_id, amount_cents,
         provider_account_id, status, created_at)
      values (${at.orgId}, ${at.communityId}, ${paymentId}, ${reference}, 'order', ${orderId},
        ${amountCents}, 'acct_synthetic', 'pending', ${NOW})
    `;
    return { paymentId, reference, providerAccountId: "acct_synthetic" };
  }

  async function placeOrder(at: Scope = scope) {
    const productId = await product(at, "Candle");
    const result = await inScope(app, at, (tx) =>
      openShopOrderIn(
        tx,
        { sealer, now: NOW },
        at,
        {
          lines: [{ productId, quantity: 1 }],
          expectedTotalCents: 1500,
          buyer: {
            name: "Given Family",
            email: "buyer@example.org",
            phone: null,
            note: null,
          },
        },
        ({ orderId, amountCents }) => payment(tx, at, orderId, amountCents),
      ),
    );
    if (result.kind !== "order") {
      throw new Error(result.kind);
    }
    const paid: OrderPaid = {
      paymentId: result.payment.paymentId,
      orderId: result.orderId,
      amountCents: result.totalCents,
      held: false,
      paidAt: NOW,
    };
    return { ...result, paid, productId };
  }

  async function person(at: Scope, hidden = false): Promise<string> {
    const id = newId();
    await direct`
      insert into app.persons
        (id, org_id, community_id, version, is_minor, age_basis, given_name, family_name)
      values (${id}, ${at.orgId}, ${at.communityId}, 1, false, 'declared_adult', 'Synthetic',
        'Adult')
    `;
    if (hidden) {
      await direct`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${id}`;
    }
    return id;
  }

  async function child(at: Scope): Promise<string> {
    const id = await person(at);
    const household = newId();
    await direct`insert into app.households (id, org_id, community_id) values (${household}, ${at.orgId}, ${at.communityId})`;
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
    return id;
  }

  const row = async (orderId: string) =>
    (
      await direct<
        {
          state: string;
          person_id: string | null;
          version: number;
          paid: boolean;
          receipt_status: string | null;
          alert_status: string | null;
        }[]
      >`
        select state, person_id::text as person_id, version, paid_at = ${NOW.toISOString()}::timestamptz as paid, receipt_status, alert_status
        from app.shop_orders where id = ${orderId}
      `
    )[0]!;
  const activity = (personId: string) =>
    direct<{ kind: string }[]>`
      select kind from app.person_activity where person_id = ${personId}
    `;
  const deliver = (paid: OrderPaid, resolve: ResolveBuyerContact, at: Scope = scope) =>
    inScope(app, at, (tx) =>
      createOrderPayments({ sealer, resolveContact: resolve, now: () => NOW }).paid(tx, at, paid),
    );

  beforeAll(async () => {
    await applyProductMigrations(direct);
    scope = await makeScope(direct);
    // The same organisation: only the community keeps them apart.
    other = await makeScope(direct, scope.orgId);
    await pickup(scope);
    await pickup(other);
  });

  afterAll(async () => {
    await direct.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await owner.end({ timeout: 1 });
  });

  it("places a paid order once, under two deliveries at once, and notes it on the contact", async () => {
    const order = await placeOrder();
    const personId = await person(scope);
    let asked = 0;
    const resolve: ResolveBuyerContact = async () => {
      asked += 1;
      return personId;
    };
    await Promise.all([deliver(order.paid, resolve), deliver(order.paid, resolve)]);
    expect(await row(order.orderId)).toEqual({
      state: "placed",
      person_id: personId,
      version: 2,
      paid: true,
      receipt_status: "pending",
      alert_status: "pending",
    });
    expect(asked).toBe(1);
    expect(await activity(personId)).toEqual([{ kind: "order_placed" }]);
  });

  it("holds a payment of another amount: linked, staff alerted, with no receipt", async () => {
    const order = await placeOrder();
    const personId = await person(scope);
    await deliver({ ...order.paid, held: true }, async () => personId);
    expect(await row(order.orderId)).toMatchObject({
      state: "attention",
      person_id: personId,
      receipt_status: null,
      alert_status: "pending",
    });
  });

  it("lists an order whose buyer was erased, linked to nobody", async () => {
    const order = await placeOrder();
    await direct`
      update app.shop_orders set name = null, email = null, email_bidx = null
      where id = ${order.orderId}
    `;
    await deliver(order.paid, async () => {
      throw new Error("never asked");
    });
    expect(await row(order.orderId)).toMatchObject({
      state: "attention",
      person_id: null,
      receipt_status: null,
      alert_status: "pending",
    });
  });

  it.each([
    ["a child's", async () => child(scope)],
    ["a deleted", async () => person(scope, true)],
  ])("never links %s contact", async (_name, make) => {
    const order = await placeOrder();
    const personId = await make();
    await deliver(order.paid, async () => personId);
    expect(await row(order.orderId)).toMatchObject({ state: "placed", person_id: null });
    expect(await activity(personId)).toEqual([]);
  });

  it("keeps the payment when the people rules refuse the contact", async () => {
    const order = await placeOrder();
    await deliver(order.paid, async () => {
      throw new PeopleError("duplicate_deleted");
    });
    expect(await row(order.orderId)).toMatchObject({ state: "placed", person_id: null });
  });

  it("keeps nothing when anything else fails, so that the event is sent again", async () => {
    const order = await placeOrder();
    await expect(
      deliver(order.paid, async () => {
        throw new Error("synthetic key failure");
      }),
    ).rejects.toThrow("synthetic key failure");
    expect(await row(order.orderId)).toMatchObject({ state: "waiting", version: 1 });
  });

  it("refuses a payment of no order, or of another community's", async () => {
    const order = await placeOrder();
    const resolve: ResolveBuyerContact = async () => null;
    await expect(deliver({ ...order.paid, orderId: newId() }, resolve)).rejects.toThrow(
      "not_found",
    );
    await expect(deliver({ ...order.paid, paymentId: newId() }, resolve)).rejects.toThrow(
      "not_found",
    );
    await expect(
      inScopeWithoutRls(owner, other, (tx) =>
        createOrderPayments({ sealer, resolveContact: resolve, now: () => NOW }).paid(
          tx,
          other,
          order.paid,
        ),
      ),
    ).rejects.toThrow("not_found");
    expect((await row(order.orderId)).state).toBe("waiting");
  });

  it("gives two checkouts at once their own numbers, and an unpaid one leaves a gap", async () => {
    const at = await makeScope(direct);
    await pickup(at);
    const both = await Promise.all([placeOrder(at), placeOrder(at)]);
    expect(both.map((o) => o.number).sort()).toEqual([1, 2]);
    await deliver(both.find((o) => o.number === 2)!.paid, async () => null, at);
    expect((await placeOrder(at)).number).toBe(3);
  });

  it("reads and sells only the community's own, without row-level security", async () => {
    const theirs = await product(other, "Theirs");
    const order = await placeOrder(other);
    const catalogue = await inScopeWithoutRls(owner, scope, (tx) => readPublicShopIn(tx));
    expect(catalogue!.products.map((p) => p.id)).not.toContain(theirs);
    expect(
      await inScopeWithoutRls(owner, scope, (tx) => readPublicShopIn(tx, { productId: theirs })),
    ).toBeNull();
    const result = await inScopeWithoutRls(owner, scope, (tx) =>
      openShopOrderIn(
        tx,
        { sealer, now: NOW },
        scope,
        {
          lines: [{ productId: theirs, quantity: 1 }],
          expectedTotalCents: 1500,
          buyer: { name: "Given Family", email: "a@example.org", phone: null, note: null },
        },
        async () => {
          throw new Error("never paid");
        },
      ),
    );
    expect(result).toEqual({
      kind: "basket_changed",
      items: [{ productId: theirs, name: null, priceCents: null, available: false }],
      totalCents: 0,
    });
    expect(
      await inScopeWithoutRls(owner, scope, (tx) => readReturnOrderIn(tx, scope, order.orderId)),
    ).toBeNull();
  });
});
