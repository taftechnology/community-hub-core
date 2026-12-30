// Changing how a client pays from the ops console (New-client readiness, task 1): the mode route,
// what it closes and refuses, the answer for a client with no billing record, and special pricing
// for a client with no plan. Stripe is the in-memory fake from the harness.
import { insertSettings, setMode } from "@community-hub/billing";
import { newId } from "@community-hub/db";
import { currentPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { billingRoutes } from "./billing-routes.js";
import { billingWebhookRoutes } from "./billing-webhook.js";
import type { GateRoute } from "./gate.js";
import {
  BILLING,
  createOpsBillingHarness,
  PLAN_AMOUNTS,
  TICKET,
  type Answer,
  type Harness,
  type Operator,
} from "./testing.js";

const MODE = `${BILLING}/organisations/mode/set`;
const GET = `${BILLING}/organisations/get`;
const SPECIAL = `${BILLING}/organisations/special-price/set`;
const API_HOSTNAME = "au.api.example.test";
const WEBHOOKS_HOSTNAME = "au.webhooks.example.test";

function specialBody(organisationId: string, over: Record<string, unknown> = {}) {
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

describe("changing how a client pays", () => {
  let h: Harness;
  let admin: Operator;
  let support: Operator;

  beforeAll(async () => {
    h = await createOpsBillingHarness();
    admin = await h.newOperator("mode-admin", "platform_admin");
    support = await h.newOperator("mode-support", "platform_support");
    await insertSettings(h.platform, {
      gstRateBps: 1000,
      pricesIncludeGst: false,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_h_mode",
      note: "billing mode tests",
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // An organisation with no billing record and no plan.
  async function bareOrganisation(label: string): Promise<string> {
    const orgId = await h.newOrganisation(label);
    await h.direct`delete from platform.billing_accounts where organisation_id = ${orgId}::uuid`;
    return orgId;
  }

  // A client who pays by card and has no plan yet, with a community and its owner.
  async function cardClient(label: string) {
    const orgId = await bareOrganisation(label);
    await setMode(h.platform, orgId, "self_serve");
    const community = await h.newCommunity(orgId);
    const owner = await h.newTenantUser(orgId, community.communityId, "owner");
    return { orgId, slug: community.slug, token: owner.accessToken };
  }

  const changeMode = (organisationId: string, mode: string) =>
    h.write(admin, MODE, { organisationId, mode });

  const detail = async (organisationId: string) => {
    const answer = await h.post(GET, admin.token, { organisationId });
    expect(answer.status).toBe(200);
    return answer.json() as Record<string, unknown>;
  };

  async function account(orgId: string) {
    const rows = await h.direct<
      {
        mode: string;
        checkout_session_id: string | null;
        stripe_subscription_id: string | null;
        plan_lookup_key: string | null;
      }[]
    >`
      select mode, checkout_session_id, stripe_subscription_id, plan_lookup_key
      from platform.billing_accounts where organisation_id = ${orgId}::uuid
    `;
    return rows[0];
  }

  async function eventsFor(organisationId: string) {
    const rows = await h.direct<{ action: string; ticket_reference: string | null }[]>`
      select action, ticket_reference from identity.operator_events
      where target_organisation_id = ${organisationId}::uuid
        and action in ('billing_to_card', 'billing_to_invoice')
      order by occurred_at, id
    `;
    return rows.map((row) => ({ ...row }));
  }

  const expectAnswer = (answer: Answer, status: number, body: unknown) => {
    expect([answer.status, answer.json()]).toEqual([status, body]);
  };

  function tenantRoutes(checkout: Harness["checkout"] = h.checkout): GateRoute[] {
    return billingRoutes({
      checkout,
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

  async function startPayment(
    client: { slug: string; token: string },
    planKey: "starter" | "growth",
    routes: GateRoute[] = tenantRoutes(),
  ) {
    const pattern = "/v1/billing/checkout";
    const route = routes.find((r) => r.pattern === pattern)!;
    const response = await withRequest({ requestId: newId() }, () =>
      Promise.resolve(
        route.handle(
          new Request(`http://127.0.0.1${pattern}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-community-hub-hostname": API_HOSTNAME,
              authorization: `Bearer ${client.token}`,
            },
            body: JSON.stringify({ communitySlug: client.slug, planKey }),
          }),
          { billing: "exempt", pattern },
        ),
      ),
    );
    return { status: response.status, text: await response.text() };
  }

  const lastSession = () => h.stripe.checkoutSessions[h.stripe.checkoutSessions.length - 1]!;

  // The customer pays the session, and Stripe says so.
  async function pay(orgId: string, sessionId: string): Promise<string> {
    h.clock.now = new Date(h.clock.now.getTime() + 60_000);
    const { subscription } = h.stripe.completeCheckout(sessionId, h.clock.now);
    h.stripe.nextEvent = {
      id: `evt_${newId()}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          client_reference_id: orgId,
          customer: subscription.customerId,
          subscription: subscription.id,
          payment_status: "paid",
        },
      },
    } as never;
    const route = billingWebhookRoutes({
      checkout: h.checkout,
      port: h.stripe.asStripe,
      now: () => h.clock.now,
      webhooksHostname: WEBHOOKS_HOSTNAME,
      log: () => undefined,
    })[0]!;
    const response = await withRequest({ requestId: newId() }, () =>
      Promise.resolve(
        route.handle(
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
    expect(response.status).toBe(200);
    return subscription.id;
  }

  it("changes a client with no record to card and back, with an event for each", async () => {
    const orgId = await bareOrganisation("both-ways");
    expectAnswer(await changeMode(orgId, "self_serve"), 200, { mode: "self_serve", state: "none" });
    expect((await account(orgId))?.mode).toBe("self_serve");
    expectAnswer(await changeMode(orgId, "invoiced"), 200, {
      mode: "invoiced",
      state: "invoiced",
    });
    expect((await account(orgId))?.mode).toBe("invoiced");
    expect(await eventsFor(orgId)).toEqual([
      { action: "billing_to_card", ticket_reference: TICKET },
      { action: "billing_to_invoice", ticket_reference: TICKET },
    ]);
  });

  it("refuses a change that changes nothing, or is refused by the client's billing", async () => {
    const bare = await bareOrganisation("unchanged");
    expectAnswer(await changeMode(bare, "invoiced"), 409, { error: "unchanged" });

    const paying = await h.newOrganisation("live", { subscription: {} });
    expectAnswer(await changeMode(paying, "invoiced"), 409, { error: "live_subscription" });
    expect((await account(paying))?.mode).toBe("self_serve");

    const special = await h.newOrganisation("open");
    expect((await h.write(admin, SPECIAL, specialBody(special))).status).toBe(200);
    expectAnswer(await changeMode(special, "invoiced"), 409, { error: "open_change" });
    expect((await account(special))?.mode).toBe("self_serve");
  });

  it("answers 404 for an organisation that does not exist, and records nothing", async () => {
    const orgId = newId();
    expectAnswer(await changeMode(orgId, "self_serve"), 404, { error: "not_found" });
    expect(await eventsFor(orgId)).toEqual([]);
    expect(await account(orgId)).toBeUndefined();
  });

  it("needs billing's edit permission", async () => {
    const orgId = await bareOrganisation("viewer");
    // Refused for the permission before the passkey is looked at: the role cannot ask for one.
    const answer = await h.post(MODE, support.token, {
      organisationId: orgId,
      mode: "self_serve",
      ticketReference: TICKET,
      assertion: {
        credentialId: "AQ",
        clientDataJSON: "AQ",
        authenticatorData: "AQ",
        signature: "AQ",
      },
    });
    expect(answer.status).toBe(403);
    expect(await account(orgId)).toBeUndefined();
    expect(await eventsFor(orgId)).toEqual([]);
  });

  it("changes nothing when the operator event cannot be recorded", async () => {
    const orgId = await bareOrganisation("event-fails");
    await h.direct.unsafe(`
      create function identity.test_mode_fail_event() returns trigger language plpgsql as
      $$ begin raise exception 'test seam'; end $$;
      create trigger test_mode_fail_event before insert on identity.operator_events
      for each row when (new.action = 'billing_to_card')
      execute function identity.test_mode_fail_event();
    `);
    try {
      expectAnswer(await changeMode(orgId, "self_serve"), 503, { error: "unavailable" });
    } finally {
      await h.direct.unsafe(`
        drop trigger test_mode_fail_event on identity.operator_events;
        drop function identity.test_mode_fail_event();
      `);
    }
    expect(await account(orgId)).toBeUndefined();
  });

  it("closes an unpaid payment page, then changes the client to invoice", async () => {
    const client = await cardClient("open-page");
    expect((await startPayment(client, "growth")).status).toBe(200);
    const session = lastSession();
    const expire = vi.spyOn(h.stripe.port, "expireCheckoutSession");

    expectAnswer(await changeMode(client.orgId, "invoiced"), 200, {
      mode: "invoiced",
      state: "invoiced",
    });
    expect(expire.mock.calls as unknown[][]).toEqual([[session.id]]);
    expect((await account(client.orgId))?.checkout_session_id).toBeNull();
  });

  it("refuses when the page was just paid, and the subscription then links", async () => {
    const client = await cardClient("just-paid");
    expect((await startPayment(client, "growth")).status).toBe(200);
    const session = lastSession();
    vi.spyOn(h.stripe.port, "expireCheckoutSession").mockResolvedValueOnce({ expired: false });
    vi.spyOn(h.stripe.port, "checkoutSessionStatus").mockResolvedValueOnce("complete");

    expectAnswer(await changeMode(client.orgId, "invoiced"), 409, { error: "checkout_open" });
    expect(await account(client.orgId)).toMatchObject({
      mode: "self_serve",
      checkout_session_id: session.id,
    });

    const subscriptionId = await pay(client.orgId, session.id);
    expect((await account(client.orgId))?.stripe_subscription_id).toBe(subscriptionId);
  });

  it("refuses while a payment is being started", async () => {
    const client = await cardClient("starting");
    await h.direct`
      update platform.billing_accounts
      set checkout_session_id = ${`pending:${newId()}`},
          checkout_session_expires_at = now() + interval '35 minutes'
      where organisation_id = ${client.orgId}::uuid
    `;
    expectAnswer(await changeMode(client.orgId, "invoiced"), 409, { error: "checkout_open" });
  });

  it("makes no payment page when the client moves to invoice after the account was read", async () => {
    const client = await cardClient("between");
    let moved = false;
    const checkout: Harness["checkout"] = async (role, run) => {
      const result = await h.checkout(role, run);
      const isAccount =
        typeof result === "object" && result !== null && "stripeCustomerId" in result;
      if (isAccount && !moved) {
        moved = true;
        await setMode(h.platform, client.orgId, "invoiced");
      }
      return result;
    };
    const sessions = h.stripe.checkoutSessions.length;

    const answer = await startPayment(client, "growth", tenantRoutes(checkout));

    expect(moved).toBe(true);
    // The same answer a client who pays by invoice gets.
    expect(answer).toEqual({ status: 409, text: "" });
    expect(h.stripe.checkoutSessions).toHaveLength(sessions);
    expect((await account(client.orgId))?.checkout_session_id).toBeNull();
  });

  it("answers for a client with no record, and gives the plans to choose from", async () => {
    const orgId = await bareOrganisation("no-record");
    expect(await detail(orgId)).toEqual({
      organisationId: orgId,
      hasBillingRecord: false,
      mode: "invoiced",
      state: "invoiced",
      planKey: null,
      planChoices: [
        { planKey: "starter", listPriceMinor: PLAN_AMOUNTS.starter },
        { planKey: "growth", listPriceMinor: PLAN_AMOUNTS.growth },
      ],
      quantity: null,
      stripePriceId: null,
      priceAmountMinor: null,
      taxRateCurrent: false,
      setupFeePaidAt: null,
      currentPeriodEnd: null,
      specialPricing: null,
      setupFeeOverride: { amountMinor: null, reason: null },
      priceMove: null,
      listPriceMinor: null,
      onCurrentPrice: true,
      setupFeePriceMinor: PLAN_AMOUNTS.setup_fee,
    });
    const withPlan = await h.newOrganisation("has-plan", { planKey: "starter" });
    expect(await detail(withPlan)).toMatchObject({
      hasBillingRecord: true,
      planKey: "starter",
      planChoices: [],
    });
    const unknown = await h.post(GET, admin.token, { organisationId: newId() });
    expectAnswer(unknown, 404, { error: "not_found" });
  });

  it("refuses a plan for a client who has one", async () => {
    const orgId = await h.newOrganisation("named-plan", { planKey: "growth" });
    const answer = await h.write(admin, SPECIAL, specialBody(orgId, { planKey: "starter" }));
    expectAnswer(answer, 422, { error: "invalid" });
    expect(await h.specialPrices(orgId)).toEqual([]);
  });

  it("holds a special price for a client with no plan, and gives nothing before payment", async () => {
    const client = await cardClient("waiting");
    expectAnswer(await h.write(admin, SPECIAL, specialBody(client.orgId)), 409, {
      error: "no_plan",
    });

    const answer = await h.write(admin, SPECIAL, specialBody(client.orgId, { planKey: "growth" }));
    expect(answer.status).toBe(200);
    expect(await h.specialPrices(client.orgId)).toMatchObject([
      { plan_key: "growth", state: "waiting" },
    ]);
    expect(h.notices.calls[0]?.notice).toMatchObject({
      planName: "Growth",
      listPriceMinor: PLAN_AMOUNTS.growth,
      beforeFirstPlan: true,
    });
    expect(await currentPlan(h.platform, client.orgId)).toBeNull();
    expect((await account(client.orgId))?.plan_lookup_key).toBeNull();
    expect(await detail(client.orgId)).toMatchObject({
      planKey: null,
      listPriceMinor: null,
      specialPricing: {
        planKey: "growth",
        state: "waiting",
        monthlyTotalMinor: PLAN_AMOUNTS.growth * 0.8,
        listMonthlyTotalMinor: PLAN_AMOUNTS.growth,
      },
    });
  });

  it("uses the waiting price when they buy that plan, and fails it when they buy the other", async () => {
    for (const bought of ["growth", "starter"] as const) {
      const client = await cardClient(`buys-${bought}`);
      const set = await h.write(admin, SPECIAL, specialBody(client.orgId, { planKey: "growth" }));
      expect(set.status).toBe(200);
      expect((await startPayment(client, bought)).status).toBe(200);
      const session = lastSession();
      await pay(client.orgId, session.id);
      const [row] = await h.specialPrices(client.orgId);
      if (bought === "growth") {
        expect(session.discountCouponId).toBe(row?.stripe_coupon_id);
        expect(row?.state).toBe("active");
      } else {
        expect(session.discountCouponId).toBeUndefined();
        expect(row).toMatchObject({ state: "failed", failure_code: "plan_changed" });
      }
    }
  });
});
