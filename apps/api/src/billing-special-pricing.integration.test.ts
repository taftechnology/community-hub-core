// Special pricing at Checkout and in the webhook, the setup fee override at Checkout, the portal
// configuration, the status fields, the state moves in apply, and the reconcile of a released
// schedule. Stripe is the in-memory fake from the harness; nothing here touches the network.
import {
  applySubscription,
  BillingUnavailable,
  insertSettings,
  readCollectionState,
  reconcileCollection,
  sydneyDate,
  sydneyStartOfDay,
} from "@community-hub/billing";
import { currentPlan, setPlanBilling } from "@community-hub/entitlements";
import { newId } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { billingRoutes } from "./billing-routes.js";
import { billingWebhookRoutes } from "./billing-webhook.js";
import type { GateRoute } from "./gate.js";
import { BILLING, createOpsBillingHarness, type Harness, type Operator } from "./testing.js";

const SET = `${BILLING}/organisations/special-price/set`;
const FEE = `${BILLING}/organisations/setup-fee/override`;
const API_HOSTNAME = "au.api.example.test";
const WEBHOOKS_HOSTNAME = "au.webhooks.example.test";

function setBody(organisationId: string, over: Record<string, unknown> = {}) {
  return {
    organisationId,
    kind: "percent_off",
    percentOff: 20,
    amountMinor: null,
    duration: "months",
    durationMonths: 3,
    starts: "next_invoice",
    startsOn: null,
    reason: "partner",
    invoiceLabel: "Partner discount",
    ...over,
  };
}

describe("special pricing at Checkout and in the webhook", () => {
  let h: Harness;
  let admin: Operator;

  beforeAll(async () => {
    h = await createOpsBillingHarness();
    admin = await h.newOperator("cs-admin", "platform_admin");
    await insertSettings(h.platform, {
      gstRateBps: 1000,
      pricesIncludeGst: false,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_h_special",
      note: "special pricing checkout tests",
    });
    // Starter has a trial; Growth does not.
    await setPlanBilling(h.platform, "starter", {
      stripeLookupKey: "starter_monthly",
      trialEligible: true,
    });
  });

  afterAll(async () => {
    await h.stop();
  });

  beforeEach(() => {
    h.stripe.calls = [];
    h.stripe.failNext.clear();
    h.notices.calls = [];
    h.notices.failure = null;
  });

  function tenantRoutes(): GateRoute[] {
    return billingRoutes({
      checkout: h.checkout,
      kms: h.kms,
      keyArn: h.keyArn,
      now: () => h.clock.now,
      apiHostname: API_HOSTNAME,
      adminOrigin: h.adminOrigin,
      port: h.stripe.asStripe,
      log: () => undefined,
      guardLog: () => undefined,
    });
  }

  function webhookRoute(): GateRoute {
    const routes = billingWebhookRoutes({
      checkout: h.checkout,
      port: h.stripe.asStripe,
      now: () => h.clock.now,
      webhooksHostname: WEBHOOKS_HOSTNAME,
      log: () => undefined,
    });
    return routes[0]!;
  }

  async function call(
    route: GateRoute | undefined,
    pattern: string,
    body: unknown,
    token: string,
  ): Promise<{ status: number; json: () => Promise<Record<string, unknown>> }> {
    if (route === undefined) {
      throw new Error(`no route ${pattern}`);
    }
    const response = await withRequest({ requestId: newId() }, () =>
      Promise.resolve(
        route.handle(
          new Request(`http://127.0.0.1${pattern}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": API_HOSTNAME,
              authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
          }),
          { billing: "exempt", pattern },
        ),
      ),
    );
    const text = await response.text();
    return {
      status: response.status,
      json: () => Promise.resolve(text === "" ? {} : (JSON.parse(text) as Record<string, unknown>)),
    };
  }

  const checkoutOf = (routes: GateRoute[], slug: string, planKey: string, token: string) =>
    call(
      routes.find((r) => r.pattern === "/v1/billing/checkout"),
      "/v1/billing/checkout",
      { communitySlug: slug, planKey },
      token,
    );

  async function deliver(event: object): Promise<number> {
    h.stripe.nextEvent = event as never;
    const response = await withRequest({ requestId: newId() }, () =>
      Promise.resolve(
        webhookRoute().handle(
          new Request("http://127.0.0.1/v1/stripe/webhook", {
            method: "POST",
            headers: {
              "x-community-hub-hostname": WEBHOOKS_HOSTNAME,
              "stripe-signature": "t=1,v1=fake",
            },
            body: "{}",
          }),
          { billing: "exempt", pattern: "/v1/stripe/webhook" },
        ),
      ),
    );
    return response.status;
  }

  // A self-serve organisation with a community and an owner, still waiting for Checkout.
  async function tenant(label: string, planKey: "starter" | "growth") {
    const orgId = await h.newOrganisation(label, { planKey });
    const community = await h.newCommunity(orgId);
    const owner = await h.newTenantUser(orgId, community.communityId, "owner");
    return { orgId, slug: community.slug, token: owner.accessToken, owner };
  }

  // Checkout, then the customer pays, then the two events Stripe sends.
  async function payAndDeliver(orgId: string, sessionId: string, paid = true) {
    h.clock.now = new Date(h.clock.now.getTime() + 60_000);
    const { subscription } = h.stripe.completeCheckout(sessionId, h.clock.now);
    const status = await deliver({
      id: `evt_${newId()}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          client_reference_id: orgId,
          customer: subscription.customerId,
          subscription: subscription.id,
          payment_status: paid ? "paid" : "unpaid",
        },
      },
    });
    return { subscription, status };
  }

  const lastSession = () => h.stripe.checkoutSessions[h.stripe.checkoutSessions.length - 1]!;

  it("puts a waiting coupon on the session, and the webhook records it as applied then active", async () => {
    const t = await tenant("coupon", "growth");
    expect((await h.write(admin, SET, setBody(t.orgId))).status).toBe(200);
    // The coupon or custom Price is made at Checkout, so the row is read after it.
    const readSpecial = async () => (await h.specialPrices(t.orgId))[0];
    expect((await readSpecial())?.state).toBe("waiting");

    const answer = await checkoutOf(tenantRoutes(), t.slug, "growth", t.token);
    expect(answer.status).toBe(200);
    const session = lastSession();
    expect(session.discountCouponId).toBe((await readSpecial())?.stripe_coupon_id);
    expect(session.priceId).toBe(h.listPriceIds.growth);

    h.stripe.calls = [];
    const { status, subscription } = await payAndDeliver(t.orgId, session.id);
    expect(status).toBe(200);
    // Checkout applied the coupon, so nothing is written to Stripe.
    expect(h.stripe.calls).toEqual([]);
    const [after] = await h.specialPrices(t.orgId);
    expect(after).toMatchObject({ state: "active", ends_on: "2027-03-20" });
    expect(subscription.scheduleId).toBeNull();
    expect((await h.account(t.orgId))?.stripe_schedule_id).toBeNull();
  });

  it("corrects the quantity when a community is added while its Checkout session is unpaid", async () => {
    const t = await tenant("added-mid-checkout", "growth");
    expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
    const session = lastSession();
    expect(session.quantity).toBe(1);

    await h.newCommunity(t.orgId);
    h.stripe.calls = [];
    const { status, subscription } = await payAndDeliver(t.orgId, session.id);

    expect(status).toBe(200);
    expect(h.stripe.calls).toEqual(["updateQuantity:2"]);
    expect(subscription.quantity).toBe(2);
  });

  it("schedules a waiting custom price for the communities there are, not a stored count", async () => {
    const t = await tenant("stale-attach", "growth");
    expect(
      (
        await h.write(
          admin,
          SET,
          setBody(t.orgId, {
            kind: "custom_price",
            percentOff: null,
            amountMinor: 9000,
            duration: "months",
            durationMonths: 6,
            invoiceLabel: "Partner price",
          }),
        )
      ).status,
    ).toBe(200);
    expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
    const session = lastSession();
    await h.newCommunity(t.orgId);
    // As a subscription that ended earlier leaves it.
    await h.direct`
      update platform.billing_accounts set quantity = 1 where organisation_id = ${t.orgId}::uuid
    `;

    expect((await payAndDeliver(t.orgId, session.id)).status).toBe(200);

    const phases = (await h.scheduleOf(t.orgId))?.phases ?? [];
    expect(phases.length).toBeGreaterThan(1);
    expect(phases.map((p) => p.quantity)).toEqual(phases.map(() => 2));
  });

  it("puts no coupon on a trialing session, then the webhook attaches a schedule that adds it at the trial end (S5)", async () => {
    const t = await tenant("trial", "starter");
    expect((await h.write(admin, SET, setBody(t.orgId))).status).toBe(200);
    // The coupon or custom Price is made at Checkout, so the row is read after it.
    const readSpecial = async () => (await h.specialPrices(t.orgId))[0];

    expect((await checkoutOf(tenantRoutes(), t.slug, "starter", t.token)).status).toBe(200);
    const session = lastSession();
    expect(session.trialDays).toBe(14);
    expect(session.discountCouponId).toBeUndefined();

    const { status, subscription } = await payAndDeliver(t.orgId, session.id);
    expect(status).toBe(200);
    const schedule = await h.scheduleOf(t.orgId);
    expect(schedule).toBeDefined();
    expect(schedule?.chManaged).toBe(true);
    const [trial, discounted, back] = schedule!.phases;
    expect(trial?.couponId ?? null).toBeNull();
    expect(discounted?.couponId).toBe((await readSpecial())?.stripe_coupon_id);
    expect(discounted?.startDate.toISOString()).toBe(subscription.trialEnd?.toISOString());
    expect(back?.priceId).toBe(h.listPriceIds.starter);
    const [after] = await h.specialPrices(t.orgId);
    expect(after?.state).toBe("scheduled");
    expect((await h.account(t.orgId))?.stripe_schedule_id).toBe(schedule?.id);
  });

  it("a replayed webhook makes no second schedule, from the database and not only the key", async () => {
    const t = await tenant("replay", "starter");
    expect((await h.write(admin, SET, setBody(t.orgId))).status).toBe(200);
    expect((await checkoutOf(tenantRoutes(), t.slug, "starter", t.token)).status).toBe(200);
    const { subscription } = await payAndDeliver(t.orgId, lastSession().id);
    const writes = h.stripe.calls.filter((c) => c === "updateSchedulePhases").length;
    expect(writes).toBe(1);

    // Stripe sends `customer.subscription.created` too, and retries; the event ids differ.
    for (let i = 0; i < 2; i += 1) {
      const status = await deliver({
        id: `evt_${newId()}`,
        type: "customer.subscription.created",
        data: { object: { id: subscription.id } },
      });
      expect(status).toBe(200);
    }
    expect(h.stripe.calls.filter((c) => c === "updateSchedulePhases")).toHaveLength(writes);
    expect(h.stripe.calls.filter((c) => c === "createScheduleFromSubscription")).toHaveLength(1);
    expect(h.stripe.schedules.size).toBeGreaterThanOrEqual(1);
  });

  it("a custom price forever goes on the session in place of the list Price, and the plan still resolves", async () => {
    const t = await tenant("custom", "growth");
    expect(
      (
        await h.write(
          admin,
          SET,
          setBody(t.orgId, {
            kind: "custom_price",
            percentOff: null,
            amountMinor: 9000,
            duration: "forever",
            durationMonths: null,
            invoiceLabel: "Partner price",
          }),
        )
      ).status,
    ).toBe(200);
    // The coupon or custom Price is made at Checkout, so the row is read after it.
    const readSpecial = async () => (await h.specialPrices(t.orgId))[0];

    expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
    const session = lastSession();
    expect(session.priceId).toBe((await readSpecial())?.stripe_price_id);
    expect(session.priceId).not.toBe(h.listPriceIds.growth);
    expect(session.discountCouponId).toBeUndefined();

    h.stripe.calls = [];
    const { status } = await payAndDeliver(t.orgId, session.id);
    expect(status).toBe(200);
    // No schedule is needed for a price with no end.
    expect(h.stripe.calls).toEqual([]);
    const [after] = await h.specialPrices(t.orgId);
    expect(after?.state).toBe("active");
    // The custom Price's tag resolves the plan: no `unknown_price`, and the plan is assigned.
    expect((await currentPlan(h.platform, t.orgId))?.key).toBe("growth");
    const account = await h.direct<{ plan_lookup_key: string | null }[]>`
      select plan_lookup_key from platform.billing_accounts where organisation_id = ${t.orgId}::uuid
    `;
    expect(account[0]?.plan_lookup_key).toBe("growth_monthly");
  });

  it("a custom price for a set number of months gets a schedule that returns to the list Price", async () => {
    const t = await tenant("custom-months", "growth");
    expect(
      (
        await h.write(
          admin,
          SET,
          setBody(t.orgId, {
            kind: "custom_price",
            percentOff: null,
            amountMinor: 9000,
            duration: "months",
            durationMonths: 6,
            invoiceLabel: "Partner price",
          }),
        )
      ).status,
    ).toBe(200);
    // The coupon or custom Price is made at Checkout, so the row is read after it.
    const readSpecial = async () => (await h.specialPrices(t.orgId))[0];
    expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
    const { status } = await payAndDeliver(t.orgId, lastSession().id);
    expect(status).toBe(200);

    const schedule = await h.scheduleOf(t.orgId);
    const [custom, list] = schedule!.phases;
    expect(custom?.priceId).toBe((await readSpecial())?.stripe_price_id);
    expect(list?.priceId).toBe(h.listPriceIds.growth);
    expect(custom?.endDate.toISOString()).toBe(list?.startDate.toISOString());
    const [after] = await h.specialPrices(t.orgId);
    expect(after?.ends_on).toBe("2027-06-20");
    expect(after?.state).toBe("active");
  });

  it("a special price with a start date is not applied at Checkout; the webhook schedules it", async () => {
    const t = await tenant("dated", "growth");
    expect(
      (
        await h.write(
          admin,
          SET,
          setBody(t.orgId, {
            starts: "on_date",
            startsOn: "2027-02-10",
            duration: "forever",
            durationMonths: null,
          }),
        )
      ).status,
    ).toBe(200);
    expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
    const session = lastSession();
    expect(session.discountCouponId).toBeUndefined();
    expect(session.priceId).toBe(h.listPriceIds.growth);

    const { status } = await payAndDeliver(t.orgId, session.id);
    expect(status).toBe(200);
    const schedule = await h.scheduleOf(t.orgId);
    expect(schedule?.phases[1]?.couponId).toBeTruthy();
    expect((await h.specialPrices(t.orgId))[0]?.state).toBe("scheduled");
  });

  describe("a price with a start date", () => {
    // Payments move the clock on; the operator's session only lasts so long.
    let startedAt: Date;
    beforeEach(() => {
      startedAt = h.clock.now;
    });
    afterEach(() => {
      h.clock.now = startedAt;
    });

    const kinds = [
      ["a percentage", { kind: "percent_off", percentOff: 20, amountMinor: null }],
      ["an amount off", { kind: "amount_off", percentOff: null, amountMinor: 5000 }],
      ["a custom price", { kind: "custom_price", percentOff: null, amountMinor: 9000 }],
    ] as const;

    const dayFrom = (days: number) =>
      sydneyDate(new Date(h.clock.now.getTime() + days * 86_400_000));

    // A waiting price for three months from tomorrow, on a client who has not paid.
    async function dated(label: string, planKey: "starter" | "growth", price: object) {
      const t = await tenant(label, planKey);
      const startsOn = dayFrom(1);
      const set = await h.write(
        admin,
        SET,
        setBody(t.orgId, { ...price, starts: "on_date", startsOn }),
      );
      expect(set.status).toBe(200);
      return { ...t, startsOn };
    }

    // The date arrives, without the operator's and the client's sessions running out.
    const dateBegins = (orgId: string) => h.direct`
      update platform.special_prices set starts_on = ${dayFrom(0)}::date
      where organisation_id = ${orgId}::uuid
    `;

    const row = async (orgId: string) => (await h.specialPrices(orgId))[0]!;

    async function replayWritesNothing(subscriptionId: string) {
      const calls = [...h.stripe.calls];
      const writes = h.stripe.scheduleWrites.length;
      for (let i = 0; i < 2; i += 1) {
        const status = await deliver({
          id: `evt_${newId()}`,
          type: "customer.subscription.created",
          data: { object: { id: subscriptionId } },
        });
        expect(status).toBe(200);
      }
      expect(h.stripe.calls).toEqual(calls);
      expect(h.stripe.scheduleWrites).toHaveLength(writes);
    }

    it.each(kinds)(
      "%s whose date passed before Checkout is on the first invoice, for its full length",
      async (_name, price) => {
        const t = await dated("date-passed", "growth", price);
        await dateBegins(t.orgId);
        expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
        const session = lastSession();
        const custom = price.kind === "custom_price";
        expect(session.priceId).toBe(
          custom ? (await row(t.orgId)).stripe_price_id : h.listPriceIds.growth,
        );
        expect(session.discountCouponId ?? null).toBe(
          custom ? null : (await row(t.orgId)).stripe_coupon_id,
        );

        h.stripe.calls = [];
        const { status, subscription } = await payAndDeliver(t.orgId, session.id);
        expect(status).toBe(200);
        const after = await row(t.orgId);
        expect(after).toMatchObject({ state: "active", starts_on: dayFrom(0) });
        // Three months from the invoice just paid.
        const end = new Date(h.clock.now);
        end.setUTCMonth(end.getUTCMonth() + 3);
        expect(after.ends_on).toBe(sydneyDate(end));
        if (custom) {
          // Only the return to the list Price is scheduled.
          const phases = (await h.scheduleOf(t.orgId))!.phases;
          expect(phases[0]?.priceId).toBe(after.stripe_price_id);
          expect(phases[1]?.priceId).toBe(h.listPriceIds.growth);
        } else {
          expect(h.stripe.calls).toEqual([]);
        }
        await replayWritesNothing(subscription.id);
      },
    );

    it.each(kinds)("%s with its date still ahead waits for it", async (_name, price) => {
      const t = await dated("date-ahead", "growth", price);
      expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
      const session = lastSession();
      expect(session.discountCouponId).toBeUndefined();
      expect(session.priceId).toBe(h.listPriceIds.growth);

      h.stripe.calls = [];
      const { status, subscription } = await payAndDeliver(t.orgId, session.id);
      expect(status).toBe(200);
      const phases = (await h.scheduleOf(t.orgId))!.phases;
      expect(phases[1]?.startDate.toISOString()).toBe(sydneyStartOfDay(t.startsOn).toISOString());
      expect((await row(t.orgId)).state).toBe("scheduled");
      await replayWritesNothing(subscription.id);
    });

    it.each(kinds)(
      "%s whose date passes between Checkout and payment starts at the next invoice",
      async (_name, price) => {
        const t = await dated("date-between", "growth", price);
        expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
        const session = lastSession();
        expect(session.discountCouponId).toBeUndefined();
        expect(session.priceId).toBe(h.listPriceIds.growth);

        h.clock.now = new Date(startedAt.getTime() + 2 * 86_400_000);
        h.stripe.calls = [];
        const { status, subscription } = await payAndDeliver(t.orgId, session.id);
        expect(status).toBe(200);
        const after = await row(t.orgId);
        expect(after.state).toBe("scheduled");
        if (price.kind === "custom_price") {
          const phases = (await h.scheduleOf(t.orgId))!.phases;
          expect(phases[0]?.priceId).toBe(h.listPriceIds.growth);
          expect(phases[1]?.priceId).toBe(after.stripe_price_id);
          expect(phases[1]?.startDate.toISOString()).toBe(
            subscription.currentPeriodEnd.toISOString(),
          );
        } else {
          expect(h.stripe.calls).toContain("setSubscriptionDiscount");
          expect(subscription.couponId).toBe(after.stripe_coupon_id);
          expect(subscription.scheduleId).toBeNull();
        }
        await replayWritesNothing(subscription.id);
      },
    );

    it.each(kinds)(
      "%s whose date passes between Checkout and payment, on a trial, starts when the trial ends",
      async (_name, price) => {
        const t = await dated("date-between-trial", "starter", price);
        expect((await checkoutOf(tenantRoutes(), t.slug, "starter", t.token)).status).toBe(200);
        const session = lastSession();
        expect(session.trialDays).toBe(14);
        expect(session.discountCouponId).toBeUndefined();
        expect(session.priceId).toBe(h.listPriceIds.starter);

        h.clock.now = new Date(h.clock.now.getTime() + 2 * 86_400_000);
        const { status, subscription } = await payAndDeliver(t.orgId, session.id);
        expect(status).toBe(200);
        const after = await row(t.orgId);
        expect(after.state).toBe("scheduled");
        // The trial is kept, and the first paid invoice, at its end, has the special price.
        const [trial, special] = (await h.scheduleOf(t.orgId))!.phases;
        expect(trial?.couponId ?? null).toBeNull();
        expect(trial?.trialEnd?.toISOString()).toBe(subscription.trialEnd?.toISOString());
        expect(special?.startDate.toISOString()).toBe(subscription.trialEnd?.toISOString());
        if (price.kind === "custom_price") {
          expect(special?.priceId).toBe(after.stripe_price_id);
        } else {
          expect(special?.priceId).toBe(h.listPriceIds.starter);
          expect(special?.couponId).toBe(after.stripe_coupon_id);
        }
        await replayWritesNothing(subscription.id);
      },
    );

    it.each(kinds)("%s whose date passed starts when the trial ends", async (_name, price) => {
      const t = await dated("date-trial", "starter", price);
      await dateBegins(t.orgId);
      expect((await checkoutOf(tenantRoutes(), t.slug, "starter", t.token)).status).toBe(200);
      const session = lastSession();
      const custom = price.kind === "custom_price";
      expect(session.trialDays).toBe(14);
      expect(session.discountCouponId).toBeUndefined();
      expect(session.priceId).toBe(
        custom ? (await row(t.orgId)).stripe_price_id : h.listPriceIds.starter,
      );

      const { status, subscription } = await payAndDeliver(t.orgId, session.id);
      expect(status).toBe(200);
      const after = await row(t.orgId);
      expect(after.state).toBe("scheduled");
      const end = new Date(subscription.trialEnd!);
      end.setUTCMonth(end.getUTCMonth() + 3);
      expect(after.ends_on).toBe(sydneyDate(end));
      if (!custom) {
        const phases = (await h.scheduleOf(t.orgId))!.phases;
        expect(phases[1]?.couponId).toBe(after.stripe_coupon_id);
        expect(phases[1]?.startDate.toISOString()).toBe(subscription.trialEnd?.toISOString());
      }
      await replayWritesNothing(subscription.id);
    });
  });

  // A webhook whose schedule write fails, then Stripe delivering again.
  async function payThenRedeliver(
    label: string,
    price: Record<string, unknown>,
    addBetween: boolean,
  ) {
    const startedAt = h.clock.now;
    const t = await tenant(label, "growth");
    expect((await h.write(admin, SET, setBody(t.orgId, price))).status).toBe(200);
    expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
    const sessionId = lastSession().id;
    h.stripe.scheduleWrites.length = 0;
    h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
    const { subscription } = await payAndDeliver(t.orgId, sessionId);
    if (addBetween) {
      await h.newCommunity(t.orgId);
    }
    expect(
      await deliver({
        id: `evt_${newId()}`,
        type: "checkout.session.completed",
        data: {
          object: {
            id: sessionId,
            client_reference_id: t.orgId,
            customer: subscription.customerId,
            subscription: subscription.id,
            payment_status: "paid",
          },
        },
      }),
    ).toBe(200);
    const [first, second] = h.stripe.scheduleWrites;
    // Each payment moves the clock on; later tests keep their operator's session.
    h.clock.now = startedAt;
    return { first: first!, second: second! };
  }

  it.each([
    [
      "a start date",
      { starts: "on_date", startsOn: "2027-02-10", duration: "forever", durationMonths: null },
    ],
    [
      "a custom price that returns to the list Price",
      {
        kind: "custom_price",
        percentOff: null,
        amountMinor: 9000,
        duration: "months",
        durationMonths: 6,
        invoiceLabel: "Partner price",
      },
    ],
  ])(
    "retries the schedule for %s under a new key once a community has been added, else the same key",
    async (_name, price) => {
      const added = await payThenRedeliver("key-added", price, true);
      expect(new Set(added.first.quantities)).toEqual(new Set([1]));
      expect(new Set(added.second.quantities)).toEqual(new Set([2]));
      expect(added.second.key).not.toBe(added.first.key);

      const same = await payThenRedeliver("key-same", price, false);
      expect(same.second).toEqual(same.first);
    },
  );

  it("a special price set against another plan is not applied, and is marked failed", async () => {
    const t = await tenant("mismatch", "growth");
    expect((await h.write(admin, SET, setBody(t.orgId))).status).toBe(200);
    // The client chooses Starter at Checkout.
    expect((await checkoutOf(tenantRoutes(), t.slug, "starter", t.token)).status).toBe(200);
    const session = lastSession();
    expect(session.discountCouponId).toBeUndefined();
    const { status } = await payAndDeliver(t.orgId, session.id);
    expect(status).toBe(200);
    const [after] = await h.specialPrices(t.orgId);
    expect(after).toMatchObject({ state: "failed", failure_code: "plan_changed" });
  });

  describe("the setup fee at Checkout", () => {
    const asFeeBody = (orgId: string, mode: string, amountMinor: number | null) => ({
      organisationId: orgId,
      mode,
      amountMinor,
      reason: "partner",
    });

    it("charges the list fee when there is no override", async () => {
      const t = await tenant("fee-list", "growth");
      expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
      expect(lastSession().extraLineItems).toEqual([
        { priceId: h.listPriceIds.setup_fee, taxRateId: "txr_h_special" },
      ]);
    });

    it("a waived fee adds no fee line, is never recorded as paid, and keeps applying", async () => {
      const t = await tenant("fee-waived", "growth");
      expect((await h.write(admin, FEE, asFeeBody(t.orgId, "waive", null))).status).toBe(200);
      expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
      expect(lastSession().extraLineItems).toBeUndefined();
      await payAndDeliver(t.orgId, lastSession().id);
      const account = await h.account(t.orgId);
      expect(account?.setup_fee_paid_at).toBeNull();
      expect(account?.setup_fee_override_minor).toBe(0);
    });

    it("a reduced fee uses an organisation Price tagged setup_fee, so the fee is recorded as paid", async () => {
      const t = await tenant("fee-reduced", "growth");
      expect((await h.write(admin, FEE, asFeeBody(t.orgId, "reduce", 25000))).status).toBe(200);
      expect((await checkoutOf(tenantRoutes(), t.slug, "growth", t.token)).status).toBe(200);
      const line = lastSession().extraLineItems?.[0];
      const created = [...h.stripe.setupFeePrices.values()].find((p) => p.id === line?.priceId);
      expect(created).toMatchObject({ organisationId: t.orgId, amountMinor: 25000 });
      expect(line?.priceId).not.toBe(h.listPriceIds.setup_fee);
      await payAndDeliver(t.orgId, lastSession().id);
      expect((await h.account(t.orgId))?.setup_fee_paid_at).not.toBeNull();
    });
  });

  describe("the Billing portal", () => {
    async function liveTenant(label: string) {
      const orgId = await h.newOrganisation(label, { subscription: {} });
      const community = await h.newCommunity(orgId);
      const owner = await h.newTenantUser(orgId, community.communityId, "owner");
      return { orgId, slug: community.slug, token: owner.accessToken };
    }
    const portalOf = (routes: GateRoute[], slug: string, token: string) =>
      call(
        routes.find((r) => r.pattern === "/v1/billing/portal"),
        "/v1/billing/portal",
        { communitySlug: slug },
        token,
      );

    it("uses Stripe's default configuration when no schedule is attached", async () => {
      const t = await liveTenant("portal-plain");
      h.stripe.portalSessions.length = 0;
      expect((await portalOf(tenantRoutes(), t.slug, t.token)).status).toBe(200);
      expect(h.stripe.portalSessions[0]).not.toHaveProperty("configurationId");
    });

    it("opens the portal normally, with the default configuration, while a schedule is attached", async () => {
      const t = await liveTenant("portal-scheduled");
      await h.direct`
        update platform.billing_accounts set stripe_schedule_id = 'sub_sched_portal'
        where organisation_id = ${t.orgId}::uuid
      `;
      h.stripe.portalSessions.length = 0;
      expect((await portalOf(tenantRoutes(), t.slug, t.token)).status).toBe(200);
      expect(h.stripe.portalSessions).toHaveLength(1);
      expect(h.stripe.portalSessions[0]).not.toHaveProperty("configurationId");
    });
  });

  describe("the status fields", () => {
    const statusOf = (slug: string, token: string) =>
      call(
        tenantRoutes().find((r) => r.pattern === "/v1/billing/status"),
        "/v1/billing/status",
        { communitySlug: slug },
        token,
      );

    it("shows the special price and the price change to billing.view only", async () => {
      const orgId = await h.newOrganisation("status", { subscription: {} });
      const community = await h.newCommunity(orgId);
      const owner = await h.newTenantUser(orgId, community.communityId, "owner");
      const member = await h.newTenantUser(orgId, community.communityId, "member", owner);
      expect((await h.write(admin, SET, setBody(orgId))).status).toBe(200);
      const sentAt = new Date(h.clock.now.getTime() - 86_400_000);
      await h.direct`
        insert into platform.price_moves (
          id, organisation_id, plan_key, from_stripe_price_id, to_stripe_price_id,
          from_amount_minor, to_amount_minor, quantity, state, notice_sent_at, notice_recipients,
          starts_on, created_by, created_at
        ) values (
          ${newId()}::uuid, ${orgId}::uuid, 'growth', 'price_old', 'price_new', 50000, 55000, 1,
          'scheduled', ${sentAt}, 1, '2027-02-20', ${admin.userId}::uuid, ${sentAt}
        )
      `;

      const seen = await (await statusOf(community.slug, owner.accessToken)).json();
      expect(seen.specialPricing).toEqual({
        invoiceLabel: "Partner discount",
        kind: "percent_off",
        percentOff: 20,
        amountMinor: null,
        endsOn: "2027-04-15",
      });
      expect(seen.priceChange).toEqual({
        newPricePerCommunityMinor: 55000,
        startsOn: "2027-02-20",
      });
      // Nothing about the operator, the reason or the ticket.
      expect(JSON.stringify(seen)).not.toMatch(/reason|ticket|createdBy|partner"/i);

      const hidden = await (await statusOf(community.slug, member.accessToken)).json();
      expect("specialPricing" in hidden).toBe(false);
      expect("priceChange" in hidden).toBe(false);
    });
  });
});

describe("the state moves and the schedule id in apply and reconcile", () => {
  let h: Harness;
  let admin: Operator;

  beforeAll(async () => {
    h = await createOpsBillingHarness();
    admin = await h.newOperator("st-admin", "platform_admin");
    await insertSettings(h.platform, {
      gstRateBps: 1000,
      pricesIncludeGst: false,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_h_state",
      note: "special pricing state tests",
    });
  });

  afterAll(async () => {
    await h.stop();
  });

  async function apply(orgId: string): Promise<void> {
    const account = await h.account(orgId);
    await applySubscription(
      h.platform,
      h.stripe.asStripe,
      account!.stripe_subscription_id!,
      h.clock.now,
    );
  }

  const DAY = 86_400_000;
  const T0 = new Date("2026-12-20T12:00:00Z");
  // The operator's session is tied to the clock, so each test puts it back.
  afterEach(() => {
    h.clock.now = T0;
  });

  async function windowOf(orgId: string) {
    const [row] = await h.direct<{ state: string; starts_at: Date | null; ends_at: Date | null }[]>`
      select state, starts_at, ends_at from platform.special_prices
      where organisation_id = ${orgId}::uuid order by created_at desc limit 1
    `;
    return row!;
  }

  // Stripe moves the subscription on to the next period at the billing date.
  function rollTo(sub: { currentPeriodStart: Date; currentPeriodEnd: Date }, at: Date) {
    sub.currentPeriodStart = at;
    sub.currentPeriodEnd = new Date(at.getTime() + 30 * DAY);
  }

  it("moves a forever special price from scheduled to active to ended", async () => {
    const orgId = await h.newOrganisation("states", { subscription: {} });
    const set = await h.write(
      admin,
      SET,
      setBody(orgId, { duration: "forever", durationMonths: null }),
    );
    expect(set.status).toBe(200);
    const subId = (await h.account(orgId))!.stripe_subscription_id!;
    const sub = h.stripe.subscriptions.get(subId)!;
    const win = await windowOf(orgId);
    expect(win.state).toBe("scheduled");
    expect(win.ends_at).toBeNull();

    // The period that began before it was set is not discounted: still scheduled.
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("scheduled");

    // The next period begins with the coupon on it: active.
    h.clock.now = new Date(win.starts_at!.getTime() + 60_000);
    rollTo(sub, win.starts_at!);
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("active");

    // The coupon is gone from the subscription (removed in the Dashboard): ended.
    sub.couponId = null;
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("ended");
  });

  it("moves a once special price scheduled, active, ended, though Stripe drops its coupon at the first invoice", async () => {
    const orgId = await h.newOrganisation("states-once", { subscription: {} });
    expect(
      (await h.write(admin, SET, setBody(orgId, { duration: "once", durationMonths: null })))
        .status,
    ).toBe(200);
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    const win = await windowOf(orgId);
    expect(win.state).toBe("scheduled");
    expect(win.ends_at!.getTime()).toBeGreaterThan(win.starts_at!.getTime());

    // The discounted invoice is raised at the billing date, and the coupon goes with it.
    h.clock.now = new Date(win.starts_at!.getTime() + 60_000);
    rollTo(sub, win.starts_at!);
    sub.couponId = null;
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("active");

    // The period ends: the special price is over.
    h.clock.now = new Date(win.ends_at!.getTime() + 60_000);
    rollTo(sub, win.ends_at!);
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("ended");
  });

  it("moves an on-date special price that starts mid-period through the same states", async () => {
    const orgId = await h.newOrganisation("states-ondate", { subscription: {} });
    expect(
      (
        await h.write(
          admin,
          SET,
          setBody(orgId, {
            duration: "once",
            durationMonths: null,
            starts: "on_date",
            startsOn: "2026-12-28",
          }),
        )
      ).status,
    ).toBe(200);
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    const win = await windowOf(orgId);
    expect(win.state).toBe("scheduled");
    // Its phase starts on the date, inside the period. The client is first charged less on the next
    // paid bill.
    expect(win.starts_at!.toISOString()).toBe("2026-12-27T13:00:00.000Z");

    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("scheduled");

    h.clock.now = new Date(win.starts_at!.getTime() + 60_000);
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("active");

    // The coupon is consumed at the invoice, but the special price runs to its end date.
    sub.couponId = null;
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("active");

    h.clock.now = new Date(win.ends_at!.getTime() + 60_000);
    rollTo(sub, win.ends_at!);
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("ended");
  });

  it("an on-date price starting mid-period goes active and ended on its recorded dates, by the webhook or reconcile, with the period start unchanged", async () => {
    for (const how of ["webhook", "reconcile"] as const) {
      const orgId = await h.newOrganisation(`ondate-${how}`, { subscription: {} });
      expect(
        (
          await h.write(
            admin,
            SET,
            setBody(orgId, {
              duration: "once",
              durationMonths: null,
              starts: "on_date",
              startsOn: "2026-12-28",
            }),
          )
        ).status,
      ).toBe(200);
      const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
      const periodStart = sub.currentPeriodStart;
      const win = await windowOf(orgId);
      const run = async () => {
        if (how === "webhook") {
          await apply(orgId);
        } else {
          await reconcileCollection({ sql: h.platform, port: h.stripe.asStripe }, orgId, {
            eventId: newId(),
            now: h.clock.now,
          });
        }
      };
      h.clock.now = new Date(win.starts_at!.getTime() + 60_000);
      await run();
      expect((await windowOf(orgId)).state).toBe("active");
      // Stripe has not moved to a new period: the start is judged by the recorded date.
      expect(sub.currentPeriodStart).toBe(periodStart);
      sub.couponId = null;
      h.clock.now = new Date(win.ends_at!.getTime() + 60_000);
      await run();
      expect((await windowOf(orgId)).state).toBe("ended");
      expect(sub.currentPeriodStart).toBe(periodStart);
      // The operator's session is tied to the clock.
      h.clock.now = T0;
    }
  });

  it("moves an N-month special price through the states, and allows a later change once it has ended", async () => {
    const orgId = await h.newOrganisation("states-months", { subscription: {} });
    expect((await h.write(admin, SET, setBody(orgId))).status).toBe(200);
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    const win = await windowOf(orgId);
    expect(win.ends_at!.getTime() - win.starts_at!.getTime()).toBeGreaterThan(80 * DAY);

    h.clock.now = new Date(win.starts_at!.getTime() + 60_000);
    rollTo(sub, win.starts_at!);
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("active");

    // Another change is refused while it is open.
    h.clock.now = T0;
    const refused = await h.write(admin, SET, setBody(orgId, { percentOff: 30 }));
    expect(refused.status).toBe(409);

    // Mid-way, with the coupon still on: stays active.
    h.clock.now = new Date(win.starts_at!.getTime() + 40 * DAY);
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("active");

    // The last discounted period ends and Stripe takes the coupon off.
    h.clock.now = new Date(win.ends_at!.getTime() + 60_000);
    rollTo(sub, win.ends_at!);
    sub.couponId = null;
    await apply(orgId);
    expect((await windowOf(orgId)).state).toBe("ended");

    h.clock.now = T0;
    const later = await h.write(admin, SET, setBody(orgId, { percentOff: 30 }));
    expect(later.status).toBe(200);
  });

  it("settles the states from reconcile as well as the webhook", async () => {
    const orgId = await h.newOrganisation("states-reconcile", { subscription: {} });
    expect(
      (await h.write(admin, SET, setBody(orgId, { duration: "once", durationMonths: null })))
        .status,
    ).toBe(200);
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    const win = await windowOf(orgId);
    h.clock.now = new Date(win.starts_at!.getTime() + 60_000);
    rollTo(sub, win.starts_at!);
    sub.couponId = null;
    await reconcileCollection({ sql: h.platform, port: h.stripe.asStripe }, orgId, {
      eventId: newId(),
      now: h.clock.now,
    });
    expect((await windowOf(orgId)).state).toBe("active");
    h.clock.now = new Date(win.ends_at!.getTime() + 60_000);
    rollTo(sub, win.ends_at!);
    await reconcileCollection({ sql: h.platform, port: h.stripe.asStripe }, orgId, {
      eventId: newId(),
      now: h.clock.now,
    });
    expect((await windowOf(orgId)).state).toBe("ended");
  });

  it("does not make a special price active while the client is on a trial", async () => {
    const orgId = await h.newOrganisation("states-trial", { subscription: {} });
    expect(
      (await h.write(admin, SET, setBody(orgId, { duration: "forever", durationMonths: null })))
        .status,
    ).toBe(200);
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    sub.currentPeriodStart = new Date(h.clock.now.getTime() + 60_000);
    sub.trialEnd = new Date(h.clock.now.getTime() + 10 * 86_400_000);
    sub.status = "trialing";
    await apply(orgId);
    expect((await h.specialPrices(orgId))[0]?.state).toBe("scheduled");
  });

  it("marks a scheduled price move applied when the subscription is on the target Price", async () => {
    const orgId = await h.newOrganisation("states-move", { subscription: {} });
    const sentAt = new Date(h.clock.now.getTime() - 40 * 86_400_000);
    await h.direct`
      insert into platform.price_moves (
        id, organisation_id, plan_key, from_stripe_price_id, to_stripe_price_id,
        from_amount_minor, to_amount_minor, quantity, state, notice_sent_at, notice_recipients,
        starts_on, created_by, created_at
      ) values (
        ${newId()}::uuid, ${orgId}::uuid, 'growth', ${h.listPriceIds.growth!}, 'price_target_h',
        50000, 55000, 1, 'scheduled', ${sentAt}, 1, '2026-12-25', ${admin.userId}::uuid, ${sentAt}
      )
    `;
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    await apply(orgId);
    const state = async () =>
      (
        await h.direct<{ state: string }[]>`
          select state from platform.price_moves where organisation_id = ${orgId}::uuid
        `
      )[0]?.state;
    expect(await state()).toBe("scheduled");
    sub.priceId = "price_target_h";
    await apply(orgId);
    expect(await state()).toBe("applied");
  });

  it("clears a schedule id Stripe has released, in apply and in reconcile, and reports drift", async () => {
    const orgId = await h.newOrganisation("states-schedule", { subscription: {} });
    const sub = h.stripe.subscriptions.get((await h.account(orgId))!.stripe_subscription_id!)!;
    const record = (id: string | null) =>
      h.direct`
        update platform.billing_accounts set stripe_schedule_id = ${id}
        where organisation_id = ${orgId}::uuid
      `;

    // We hold an id, Stripe holds none: drift, then apply clears it.
    await record("sub_sched_released");
    const collection = () =>
      readCollectionState({ sql: h.platform, port: h.stripe.asStripe }, orgId);
    expect((await collection())?.scheduleDrift).toBe("released_in_stripe");
    await apply(orgId);
    expect((await h.account(orgId))?.stripe_schedule_id).toBeNull();

    // Reconcile clears it too.
    await record("sub_sched_released");
    await reconcileCollection({ sql: h.platform, port: h.stripe.asStripe }, orgId, {
      eventId: newId(),
    });
    expect((await h.account(orgId))?.stripe_schedule_id).toBeNull();

    // Stripe holds a schedule we hold no id for: drift, and nothing is cleared or recorded.
    sub.scheduleId = "sub_sched_unrecorded";
    expect((await collection())?.scheduleDrift).toBe("unrecorded");
    await apply(orgId);
    expect((await h.account(orgId))?.stripe_schedule_id).toBeNull();

    // Both agree: no drift, and the id stays.
    await record("sub_sched_unrecorded");
    expect((await collection())?.scheduleDrift).toBe("none");
    await apply(orgId);
    expect((await h.account(orgId))?.stripe_schedule_id).toBe("sub_sched_unrecorded");
  });
});
