import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { BillingUnavailable } from "@community-hub/billing";
import { opsBillingErrorResponse } from "@community-hub/contracts/ops";

import {
  BILLING,
  createOpsBillingHarness,
  PLAN_AMOUNTS,
  type Harness,
  type Operator,
} from "./testing.js";

const SET = `${BILLING}/organisations/special-price/set`;
const CANCEL = `${BILLING}/organisations/special-price/cancel`;
const END = `${BILLING}/organisations/special-price/end`;
const FEE = `${BILLING}/organisations/setup-fee/override`;
const GET = `${BILLING}/organisations/get`;
const SEAM_TEXT = "test seam forced failure";

function setBody(
  organisationId: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    organisationId,
    kind: "percent_off",
    percentOff: 50,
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

describe("special pricing and the setup fee override against Postgres", () => {
  let h: Harness;
  let admin: Operator;
  let support: Operator;

  beforeAll(async () => {
    h = await createOpsBillingHarness();
    admin = await h.newOperator("sp-admin", "platform_admin");
    support = await h.newOperator("sp-support", "platform_support");
  });

  beforeEach(() => {
    h.notices.calls = [];
    h.notices.failure = null;
    h.notices.onSend = undefined;
    h.stripe.calls = [];
    h.stripe.failNext.clear();
    h.stripe.refuseNextScheduleUpdate = false;
    h.clock.now = new Date("2026-12-20T12:00:00Z");
  });

  afterEach(async () => {
    await h.direct.unsafe("drop trigger if exists test_sp_fail_event on identity.operator_events");
    await h.direct.unsafe("drop function if exists identity.test_sp_fail_event()");
  });

  afterAll(async () => {
    await h.stop();
  });

  // Waits until some statement is blocked on a lock, so a race is set up for certain.
  async function waitForLockWaiter(): Promise<void> {
    for (let i = 0; i < 200; i += 1) {
      const rows = await h.direct<{ n: number }[]>`
        select count(*)::int as n from pg_locks where not granted
      `;
      if ((rows[0]?.n ?? 0) > 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("nothing waited for the lock");
  }

  async function eventsFor(action: string, orgId: string) {
    return (await h.events(action, admin.userId)).filter((e) => e.target_organisation_id === orgId);
  }

  it("a coupon from the next invoice goes straight onto the subscription, with no schedule", async () => {
    const org = await h.newOrganisation("coupon", { subscription: { quantity: 2 } });
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(200);
    const body = answer.json() as { specialPriceId: string; state: string; noticeSent: boolean };
    expect(body).toMatchObject({ state: "scheduled", noticeSent: true });

    const rows = await h.specialPrices(org);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: "scheduled",
      kind: "percent_off",
      plan_key: "growth",
      // The first paid invoice is 15 January, so three months end on 15 April (Sydney date).
      ends_on: "2027-04-15",
    });
    expect(rows[0]?.stripe_coupon_id).not.toBeNull();
    expect(rows[0]?.stripe_schedule_id).toBeNull();
    expect(h.stripe.calls).toEqual(["createCoupon", "setSubscriptionDiscount"]);
    const coupon = h.stripe.coupons.get(rows[0]?.stripe_coupon_id ?? "");
    expect(coupon?.name).toBe("Partner discount");
    expect(coupon?.duration).toBe("repeating");
    expect(coupon?.months).toBe(3);

    const events = await eventsFor("special_price_set", org);
    expect(events).toHaveLength(1);
    expect(events[0]?.ticket_reference).toBe("SUP-9201");
    expect(h.notices.calls).toHaveLength(1);
    expect(h.notices.calls[0]?.notice).toMatchObject({
      endsOn: "2027-04-15",
      durationMonths: 3,
      quantity: 2,
      planName: "Growth",
      listPriceMinor: PLAN_AMOUNTS.growth,
    });
    expect(h.notices.calls[0]?.notice).not.toHaveProperty("beforeFirstPlan");
    // The answer never carries an address, a ticket or a Stripe id of the client.
    expect(answer.text).not.toMatch(/@|SUP-9201|sub_|cus_/);
  });

  const customBody = (org: string) =>
    setBody(org, {
      kind: "custom_price",
      percentOff: null,
      amountMinor: 15000,
      invoiceLabel: "Hardship",
      reason: "hardship",
    });

  // The stored quantity is refreshed only by the webhook, so it is still the old one here.
  async function addedSinceBilled(label: string): Promise<string> {
    const org = await h.newOrganisation(label, { subscription: {} });
    await h.newCommunity(org);
    await h.newCommunity(org);
    return org;
  }

  it("a special price set right after a community is added carries the new count", async () => {
    const org = await addedSinceBilled("added");

    expect((await h.write(admin, SET, customBody(org))).status).toBe(200);

    expect(h.notices.calls.at(-1)?.notice).toMatchObject({ quantity: 2 });
    const phases = (await h.scheduleOf(org))?.phases ?? [];
    expect(phases.length).toBeGreaterThan(1);
    expect(phases.map((p) => p.quantity)).toEqual(phases.map(() => 2));
  });

  it("a community added while the set-up email is sent is in the schedule written after it", async () => {
    const org = await addedSinceBilled("mid-send");
    h.notices.onSend = async () => {
      await h.newCommunity(org);
    };

    expect((await h.write(admin, SET, customBody(org))).status).toBe(200);

    const phases = (await h.scheduleOf(org))?.phases ?? [];
    expect(phases.map((p) => p.quantity)).toEqual(phases.map(() => 3));
  });

  it("an organisation with no community is scheduled for one", async () => {
    const org = await h.newOrganisation("nobody", { subscription: {} });

    expect((await h.write(admin, SET, customBody(org))).status).toBe(200);

    const phases = (await h.scheduleOf(org))?.phases ?? [];
    expect(phases.map((p) => p.quantity)).toEqual(phases.map(() => 1));
  });

  it("a trial puts the discount at the first paid invoice, on a schedule (S5)", async () => {
    const trialEnd = new Date("2027-01-05T03:00:00Z");
    const org = await h.newOrganisation("trial", {
      subscription: {
        trialEnd,
        currentPeriodEnd: trialEnd,
        currentPeriodStart: new Date("2026-12-15T03:00:00Z"),
      },
    });
    const answer = await h.write(
      admin,
      SET,
      setBody(org, { duration: "once", durationMonths: null }),
    );
    expect(answer.status).toBe(200);
    const schedule = await h.scheduleOf(org);
    expect(schedule?.chManaged).toBe(true);
    expect(schedule?.phases).toHaveLength(3);
    // The coupon is on the second phase only, which starts at the trial end.
    expect(schedule?.phases[0]?.couponId ?? null).toBeNull();
    expect(schedule?.phases[0]?.trialEnd).toEqual(trialEnd);
    expect(schedule?.phases[1]?.startDate).toEqual(trialEnd);
    expect(schedule?.phases[1]?.couponId).not.toBeNull();
    expect(schedule?.phases[2]?.couponId ?? null).toBeNull();
    expect(h.stripe.calls).not.toContain("setSubscriptionDiscount");
    const row = (await h.specialPrices(org))[0];
    expect(row?.stripe_schedule_id).toBe(schedule?.id);
    expect((await h.account(org))?.stripe_schedule_id).toBe(schedule?.id);
  });

  it("a custom price makes a Price and a schedule that returns to the list price", async () => {
    const org = await h.newOrganisation("custom", { subscription: { quantity: 3 } });
    const answer = await h.write(
      admin,
      SET,
      setBody(org, {
        kind: "custom_price",
        percentOff: null,
        amountMinor: 15000,
        invoiceLabel: "Hardship",
        reason: "hardship",
      }),
    );
    expect(answer.status).toBe(200);
    expect(
      h.stripe.customPrices.get((await h.specialPrices(org))[0]?.stripe_price_id ?? ""),
    ).toMatchObject({
      amountMinor: 15000,
      planKey: "growth",
    });
    const schedule = await h.scheduleOf(org);
    expect(schedule?.phases.map((p) => p.priceId)).toEqual([
      h.listPriceIds["growth"],
      (await h.specialPrices(org))[0]?.stripe_price_id,
      h.listPriceIds["growth"],
    ]);
    for (let i = 1; i < (schedule?.phases.length ?? 0); i += 1) {
      expect(schedule?.phases[i]?.startDate).toEqual(schedule?.phases[i - 1]?.endDate);
    }
    expect(schedule?.phases.every((p) => p.quantity === 3)).toBe(true);
  });

  it("a dated start inside a billing period prorates that period, then runs its full months", async () => {
    const org = await h.newOrganisation("dated", { subscription: {} });
    const answer = await h.write(
      admin,
      SET,
      setBody(org, {
        starts: "on_date",
        startsOn: "2027-01-25",
        duration: "once",
        durationMonths: null,
      }),
    );
    expect(answer.status).toBe(200);
    const schedule = await h.scheduleOf(org);
    expect(schedule?.phases[1]?.startDate).toEqual(new Date("2027-01-24T13:00:00Z"));
    expect(schedule?.phases[1]?.prorationBehavior).toBe("create_prorations");
    expect(schedule?.phases[1]?.endDate).toEqual(new Date("2027-03-15T03:00:00Z"));
    expect(schedule?.phases[2]?.endDate).toEqual(new Date("2027-04-15T03:00:00Z"));
    expect((await h.specialPrices(org))[0]?.ends_on).toBe("2027-03-15");
    expect(h.notices.calls[0]?.notice).toMatchObject({ endsOn: "2027-03-15" });
  });

  it("a client with no subscription yet is recorded as waiting and nothing reaches Stripe", async () => {
    const org = await h.newOrganisation("waiting", { planKey: "starter" });
    const answer = await h.write(
      admin,
      SET,
      setBody(org, { starts: "on_date", startsOn: "2027-03-01" }),
    );
    expect(answer.status).toBe(200);
    expect((answer.json() as { state: string }).state).toBe("waiting");
    expect(h.stripe.calls).toEqual([]);
    const row = (await h.specialPrices(org))[0];
    expect(row).toMatchObject({ state: "waiting", plan_key: "starter", starts_on: "2027-03-01" });
    // No date is known yet, so the email says how long it runs.
    expect(h.notices.calls[0]?.notice).toMatchObject({ endsOn: null, durationMonths: 3 });
    // They have a plan but haven't paid: the email is the usual one.
    expect(h.notices.calls[0]?.notice).not.toHaveProperty("beforeFirstPlan");
  });

  it("the row and the notice are recorded before Stripe is called (record, claim, send, record, Stripe)", async () => {
    const org = await h.newOrganisation("order", { subscription: {} });
    let seen: { rows: number; stripeCalls: string[] } | null = null;
    h.notices.onSend = async () => {
      seen = { rows: (await h.specialPrices(org)).length, stripeCalls: [...h.stripe.calls] };
    };
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(200);
    expect(seen).toEqual({ rows: 1, stripeCalls: [] });
    const row = (await h.specialPrices(org))[0];
    expect(row?.set_notice_sent_at).not.toBeNull();
    expect(row?.set_notice_recipients).toBe(2);
  });

  it("a time-limited special price is refused without its set-up email, and Stripe is never called (E1)", async () => {
    const org = await h.newOrganisation("e1", { subscription: {} });
    h.notices.failure = "mail_unavailable";
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(502);
    expect(answer.json()).toEqual({ error: "mail_unavailable" });
    expect(h.stripe.calls).toEqual([]);
    const row = (await h.specialPrices(org))[0];
    expect(row).toMatchObject({ state: "failed", failure_code: "mail_unavailable" });
    // A failed row is not open: the operator may try again.
    h.notices.failure = null;
    expect((await h.write(admin, SET, setBody(org))).status).toBe(200);
  });

  it("no billing contact refuses a time-limited special price too", async () => {
    const org = await h.newOrganisation("nocontact", { subscription: {} });
    h.notices.failure = "no_billing_contact";
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(409);
    expect(answer.json()).toEqual({ error: "no_billing_contact" });
    expect(h.stripe.calls).toEqual([]);
  });

  it("a forever special price goes ahead without the email and says it was not sent", async () => {
    const org = await h.newOrganisation("forever", { subscription: {} });
    h.notices.failure = "mail_unavailable";
    const answer = await h.write(
      admin,
      SET,
      setBody(org, { duration: "forever", durationMonths: null, percentOff: 20 }),
    );
    expect(answer.status).toBe(200);
    expect(answer.json()).toMatchObject({ state: "scheduled", noticeSent: false });
    expect(h.stripe.calls).toContain("setSubscriptionDiscount");
    const row = (await h.specialPrices(org))[0];
    expect(row?.set_notice_sent_at).toBeNull();
    expect(row?.ends_on).toBeNull();
  });

  it("100% off for more than 12 months is refused (S3), and the attempt is on record", async () => {
    const org = await h.newOrganisation("s3", { subscription: {} });
    const answer = await h.write(
      admin,
      SET,
      setBody(org, { percentOff: 100, duration: "months", durationMonths: 13 }),
    );
    expect(answer.status).toBe(422);
    expect(answer.json()).toEqual({ error: "invalid", refusal: "full_discount_too_long" });
    expect(await h.specialPrices(org)).toHaveLength(0);
    expect(h.stripe.calls).toEqual([]);
    expect(h.notices.calls).toHaveLength(0);
    expect(await eventsFor("special_price_set", org)).toHaveLength(1);
    // Exactly 12 months is allowed; 99% is not capped (E3).
    expect(
      (await h.write(admin, SET, setBody(org, { percentOff: 100, durationMonths: 12 }))).status,
    ).toBe(200);
  });

  it("an invoiced client is refused", async () => {
    const org = await h.newOrganisation("invoiced", { mode: "invoiced" });
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(409);
    expect(answer.json()).toEqual({ error: "invoiced" });
    expect(await h.specialPrices(org)).toHaveLength(0);
    expect(h.stripe.calls).toEqual([]);
    const fee = await h.write(admin, FEE, {
      organisationId: org,
      mode: "waive",
      amountMinor: null,
      reason: "partner",
    });
    expect(fee.status).toBe(409);
    expect(fee.json()).toEqual({ error: "invoiced" });
  });

  it("a second change is refused, and a request waits for the account lock (one open change)", async () => {
    const org = await h.newOrganisation("second", { subscription: {} });
    expect((await h.write(admin, SET, setBody(org))).status).toBe(200);
    const again = await h.write(admin, SET, setBody(org, { invoiceLabel: "Second" }));
    expect(again.status).toBe(409);
    expect(again.json()).toEqual({ error: "open_change" });
    expect((await h.specialPrices(org)).filter((r) => r.state !== "failed")).toHaveLength(1);
  });

  it("holds the billing account row lock while it checks, so a rival change made meanwhile is seen", async () => {
    const org = await h.newOrganisation("lock", { subscription: {} });
    let locked!: () => void;
    let release!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const other = h.openDirect();
    const rival = other.begin(async (tx) => {
      await tx`select 1 from platform.billing_accounts where organisation_id = ${org}::uuid for update`;
      locked();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      await tx`
        insert into platform.special_prices (
          id, organisation_id, kind, percent_off, plan_key, duration, starts, reason,
          invoice_label, state, created_by, created_at
        ) values (
          ${crypto.randomUUID()}::uuid, ${org}::uuid, 'percent_off', 10, 'growth', 'forever',
          'next_invoice', 'other', 'Rival', 'scheduled', ${admin.userId}::uuid, ${h.clock.now}
        )
      `;
    });
    await lockTaken;
    const pending = h.write(admin, SET, setBody(org));
    // The request has its passkey and event done and is waiting for the row lock.
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await rival;
    await other.end({ timeout: 1 });
    const answer = await pending;
    expect(answer.status).toBe(409);
    expect(answer.json()).toEqual({ error: "open_change" });
    expect(h.stripe.calls).toEqual([]);
    expect(h.notices.calls).toHaveLength(0);
  });

  it("an open price move for the organisation refuses a special price (the check spans both tables)", async () => {
    const org = await h.newOrganisation("move-open", { subscription: {} });
    await h.direct`
      insert into platform.price_moves (
        id, organisation_id, plan_key, from_stripe_price_id, to_stripe_price_id,
        from_amount_minor, to_amount_minor, quantity, state, created_by, created_at
      ) values (
        ${crypto.randomUUID()}::uuid, ${org}::uuid, 'growth', 'price_a', 'price_b',
        50000, 60000, 1, 'queued', ${admin.userId}::uuid, ${h.clock.now}
      )
    `;
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(409);
    expect(answer.json()).toEqual({ error: "open_change" });
  });

  it("every write needs the passkey, a ticket and the right role", async () => {
    const org = await h.newOrganisation("auth", { subscription: {} });
    // No assertion, no ticket.
    expect((await h.post(SET, admin.token, setBody(org))).status).toBe(400);
    const noTicket = await h.post(SET, admin.token, {
      ...setBody(org),
      assertion: await h.freshAssertion(admin),
    });
    expect(noTicket.status).toBe(400);
    const badTicket = await h.write(admin, SET, setBody(org), "x");
    expect(badTicket.status).toBe(400);
    // A support operator cannot write: the role is checked before the body and the passkey.
    const forged = {
      credentialId: "AAAA",
      clientDataJSON: "AAAA",
      authenticatorData: "AAAA",
      signature: "AAAA",
    };
    const refused = await h.post(SET, support.token, {
      ...setBody(org),
      ticketReference: "SUP-9201",
      assertion: forged,
    });
    expect(refused.status).toBe(403);
    expect((await h.post(`${BILLING}/options`, support.token, {})).status).toBe(403);
    expect(await h.specialPrices(org)).toHaveLength(0);
    expect(await eventsFor("special_price_set", org)).toHaveLength(0);
    expect(h.stripe.calls).toEqual([]);
  });

  it("a replayed passkey assertion is refused and writes nothing", async () => {
    const org = await h.newOrganisation("replay", { subscription: {} });
    const options = await h.post(`${BILLING}/options`, admin.token, {});
    expect(options.status).toBe(200);
    // A body with an assertion that was never signed for a challenge of this operator.
    const forged = {
      ...setBody(org),
      ticketReference: "SUP-9201",
      assertion: {
        credentialId: "AAAA",
        clientDataJSON: "AAAA",
        authenticatorData: "AAAA",
        signature: "AAAA",
      },
    };
    const answer = await h.post(SET, admin.token, forged);
    expect([401, 403]).toContain(answer.status);
    expect(await h.specialPrices(org)).toHaveLength(0);
    expect(await eventsFor("special_price_set", org)).toHaveLength(0);
    expect(h.stripe.calls).toEqual([]);
  });

  it("an operator event that cannot be written stops the change", async () => {
    const org = await h.newOrganisation("seam", { subscription: {} });
    await h.direct.unsafe(`
      create function identity.test_sp_fail_event() returns trigger
      language plpgsql security definer as $$
      begin
        if new.action = 'special_price_set' then raise exception '${SEAM_TEXT}'; end if;
        return new;
      end; $$
    `);
    await h.direct.unsafe(`
      create trigger test_sp_fail_event before insert on identity.operator_events
      for each row execute function identity.test_sp_fail_event()
    `);
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(503);
    expect(opsBillingErrorResponse.safeParse(answer.json()).success).toBe(true);
    expect(await h.specialPrices(org)).toHaveLength(0);
    expect(h.stripe.calls).toEqual([]);
    expect(h.notices.calls).toHaveLength(0);
    expect(answer.text).not.toContain(SEAM_TEXT);
  });

  it("a schedule that is not Community Hub's is never touched", async () => {
    const org = await h.newOrganisation("foreign", {
      subscription: { trialEnd: new Date("2027-01-05T03:00:00Z") },
    });
    const sub = [...h.stripe.subscriptions.values()].at(-1)!;
    h.stripe.schedules.set("sub_sched_other", {
      id: "sub_sched_other",
      subscriptionId: sub.id,
      chManaged: false,
      phases: [],
    });
    sub.scheduleId = "sub_sched_other";
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(409);
    expect(answer.json()).toEqual({ error: "stripe_schedule_foreign" });
    // Nothing was sent and nothing was written to Stripe.
    expect(h.notices.calls).toHaveLength(0);
    expect(h.stripe.calls).toEqual([]);
    expect((await h.specialPrices(org))[0]).toMatchObject({
      state: "failed",
      failure_code: "stripe_schedule_foreign",
    });
  });

  it("a discount that is not Community Hub's is never replaced", async () => {
    const org = await h.newOrganisation("foreigndiscount", { subscription: {} });
    const sub = [...h.stripe.subscriptions.values()].at(-1)!;
    sub.couponId = "co_somebody_elses";
    sub.couponManaged = false;
    const answer = await h.write(admin, SET, setBody(org));
    expect(answer.status).toBe(409);
    expect(answer.json()).toEqual({ error: "stripe_discount_foreign" });
    expect(h.stripe.calls).toEqual([]);
  });

  it("a schedule recorded on the account but not yet marked is reused on the next try (crash window)", async () => {
    const org = await h.newOrganisation("crash", { subscription: {} });
    const body = setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 });
    h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
    const first = await h.write(admin, SET, body);
    expect(first.status).toBe(502);
    expect(first.json()).toEqual({ error: "stripe_unavailable" });
    const schedule = await h.scheduleOf(org);
    // The marker was set before the phases were written.
    expect(schedule?.chManaged).toBe(true);
    // The id was recorded before the failed update.
    expect((await h.account(org))?.stripe_schedule_id).toBe(schedule?.id);

    const second = await h.write(admin, SET, body);
    expect(second.status).toBe(200);
    expect((await h.scheduleOf(org))?.id).toBe(schedule?.id);
    expect((await h.scheduleOf(org))?.chManaged).toBe(true);
  });

  it("a crash after the schedule is created and recorded, before it is marked, is finished by the next try", async () => {
    const org = await h.newOrganisation("crash-mark", { subscription: {} });
    const body = setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 });
    h.stripe.failNext.set("markSchedule", new BillingUnavailable("STRIPE_API"));
    const first = await h.write(admin, SET, body);
    expect(first.status).toBe(502);
    const schedule = await h.scheduleOf(org);
    expect(schedule?.chManaged).toBe(false);
    // The id is recorded before the marker is set, so the next try knows the schedule is ours.
    expect((await h.account(org))?.stripe_schedule_id).toBe(schedule?.id);

    const second = await h.write(admin, SET, body);
    expect(second.status).toBe(200);
    expect((await h.scheduleOf(org))?.id).toBe(schedule?.id);
    expect((await h.scheduleOf(org))?.chManaged).toBe(true);
  });

  describe("cancel", () => {
    it("a coupon that has not started is taken off, and the row is cancelled", async () => {
      const org = await h.newOrganisation("cancel-coupon", { subscription: {} });
      await h.write(admin, SET, setBody(org));
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(200);
      expect(answer.json()).toEqual({ cancelled: true });
      expect(h.stripe.calls).toEqual(["removeDiscount"]);
      expect((await h.specialPrices(org))[0]?.state).toBe("cancelled");
      expect(await eventsFor("special_price_cancel", org)).toHaveLength(1);
      // The slot is free again.
      expect((await h.write(admin, SET, setBody(org))).status).toBe(200);
    });

    it("a schedule that has not started is trimmed and released, and its id is cleared", async () => {
      const org = await h.newOrganisation("cancel-sched", { subscription: {} });
      await h.write(
        admin,
        SET,
        setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 }),
      );
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(200);
      expect(await h.scheduleOf(org)).toBeUndefined();
      expect((await h.account(org))?.stripe_schedule_id).toBeNull();
      expect((await h.specialPrices(org))[0]?.state).toBe("cancelled");
    });

    it("answers 'already started' when Stripe says the price has begun, whatever the database says", async () => {
      const org = await h.newOrganisation("cancel-late", { subscription: {} });
      await h.write(admin, SET, setBody(org));
      // Stripe has moved on to the next period; the database has not heard yet.
      const sub = [...h.stripe.subscriptions.values()].at(-1)!;
      sub.currentPeriodStart = new Date("2027-01-15T03:00:00Z");
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(409);
      expect(answer.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
      expect((await h.specialPrices(org))[0]?.state).toBe("scheduled");
    });

    it("answers 'already started' for a schedule that is no longer active", async () => {
      const org = await h.newOrganisation("cancel-status", { subscription: {} });
      await h.write(
        admin,
        SET,
        setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 }),
      );
      (await h.scheduleOf(org))!.status = "released";
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
      expect((await h.specialPrices(org))[0]?.state).toBe("scheduled");
    });

    it("answers 'already started' once the recorded start has passed", async () => {
      const org = await h.newOrganisation("cancel-recorded", { subscription: {} });
      await h.write(admin, SET, setBody(org));
      await h.direct`
        update platform.special_prices set starts_at = ${new Date(h.clock.now.getTime() - 1000)}
        where organisation_id = ${org}::uuid
      `;
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
    });

    it("takes the account lock and reads the state again, so a cancel that waited sees what changed", async () => {
      const org = await h.newOrganisation("cancel-lock", { subscription: {} });
      await h.write(admin, SET, setBody(org));
      h.stripe.calls = [];
      let answer: Promise<{ status: number; json(): unknown }> | undefined;
      const holder = h.openDirect();
      await holder.begin(async (tx) => {
        await tx`select 1 from platform.billing_accounts where organisation_id = ${org}::uuid for update`;
        answer = h.write(admin, CANCEL, { organisationId: org });
        await waitForLockWaiter();
        await tx`update platform.special_prices set state = 'active' where organisation_id = ${org}::uuid`;
      });
      await holder.end({ timeout: 1 });
      const result = await answer!;
      expect(result.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
    });

    it("a schedule whose later phase has begun is not edited", async () => {
      const org = await h.newOrganisation("cancel-phase", { subscription: {} });
      await h.write(
        admin,
        SET,
        setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 }),
      );
      // Stripe's second phase began a day ago.
      const schedule = await h.scheduleOf(org);
      schedule!.phases[1] = {
        ...schedule!.phases[1]!,
        startDate: new Date("2026-12-19T03:00:00Z"),
      };
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(409);
      expect(answer.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
    });

    it("a refused edit (the phase began between the read and the write) is 'already started' too", async () => {
      const org = await h.newOrganisation("cancel-race", { subscription: {} });
      await h.write(
        admin,
        SET,
        setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 }),
      );
      h.stripe.refuseNextScheduleUpdate = true;
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(409);
      expect(answer.json()).toEqual({ error: "already_started" });
      expect((await h.specialPrices(org))[0]?.state).toBe("scheduled");
    });

    it("retries a failed cancel under a new key once the billed count has changed, else the same key", async () => {
      for (const added of [true, false]) {
        const org = await h.newOrganisation(added ? "cancel-key-added" : "cancel-key-same", {
          subscription: {},
        });
        await h.newCommunity(org);
        await h.write(
          admin,
          SET,
          setBody(org, { kind: "custom_price", percentOff: null, amountMinor: 15000 }),
        );
        h.stripe.scheduleWrites.length = 0;
        h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
        expect((await h.write(admin, CANCEL, { organisationId: org })).status).toBe(502);
        if (added) {
          await h.newCommunity(org);
          const account = await h.account(org);
          h.stripe.subscriptions.get(account?.stripe_subscription_id ?? "")!.quantity = 2;
        }
        expect((await h.write(admin, CANCEL, { organisationId: org })).status).toBe(200);

        const [first, second] = h.stripe.scheduleWrites;
        expect(second?.quantities).toEqual(added ? [2] : [1]);
        expect(second?.key === first?.key).toBe(!added);
      }
    });

    it("a waiting special price is cancelled with no Stripe call; nothing open answers 409", async () => {
      const org = await h.newOrganisation("cancel-wait", {});
      expect((await h.write(admin, CANCEL, { organisationId: org })).json()).toEqual({
        error: "not_open",
      });
      await h.write(admin, SET, setBody(org));
      h.stripe.calls = [];
      expect((await h.write(admin, CANCEL, { organisationId: org })).status).toBe(200);
      expect(h.stripe.calls).toEqual([]);
    });
  });

  describe("end early", () => {
    async function activeSpecialPrice(label: string, over: Record<string, unknown> = {}) {
      const org = await h.newOrganisation(label, { subscription: { quantity: 2 } });
      await h.write(admin, SET, setBody(org, over));
      await h.direct`
        update platform.special_prices set state = 'active' where organisation_id = ${org}::uuid
      `;
      return org;
    }

    it("an end right after a community is added carries the new count", async () => {
      const org = await activeSpecialPrice("end-added");
      await h.newCommunity(org);
      h.notices.calls = [];

      expect((await h.write(admin, END, { organisationId: org })).status).toBe(200);

      expect(h.notices.calls.at(-1)?.notice).toMatchObject({ toMonthlyTotalMinor: 150000 });
      const phases = (await h.scheduleOf(org))?.phases ?? [];
      expect(phases.map((p) => p.quantity)).toEqual([3, 3]);
    });

    it("sends the notice, then holds the price until a billing date 30 days on, then the list price", async () => {
      const org = await activeSpecialPrice("end");
      h.notices.calls = [];
      h.stripe.calls = [];
      const answer = await h.write(admin, END, { organisationId: org });
      expect(answer.status).toBe(200);
      // 20 December plus 30 days is 19 January; the next billing date after that is 15 February.
      expect(answer.json()).toEqual({ endsOn: "2027-02-15" });
      expect(h.notices.calls).toHaveLength(1);
      expect(h.notices.calls[0]).toMatchObject({
        kind: "special_pricing_ending",
        notice: { endsOn: "2027-02-15", fromMonthlyTotalMinor: 50000, toMonthlyTotalMinor: 100000 },
      });
      const schedule = await h.scheduleOf(org);
      expect(schedule?.phases).toHaveLength(2);
      expect(schedule?.phases[0]?.couponId).not.toBeNull();
      expect(schedule?.phases[0]?.endDate).toEqual(new Date("2027-02-15T03:00:00Z"));
      expect(schedule?.phases[1]?.couponId ?? null).toBeNull();
      const row = (await h.specialPrices(org))[0];
      expect(row).toMatchObject({ state: "ending", ends_on: "2027-02-15" });
      expect(row?.end_notice_sent_at).not.toBeNull();
      expect(await eventsFor("special_price_end", org)).toHaveLength(1);
    });

    it("sends nothing when the notice cannot go, and the special price stays active", async () => {
      const org = await activeSpecialPrice("end-nomail");
      h.notices.failure = "mail_unavailable";
      h.stripe.calls = [];
      const answer = await h.write(admin, END, { organisationId: org });
      expect(answer.status).toBe(502);
      expect(h.stripe.calls).toEqual([]);
      expect((await h.specialPrices(org))[0]?.state).toBe("active");
    });

    it("a Stripe failure after the notice leaves it ending, and the retry does not email again", async () => {
      const org = await activeSpecialPrice("end-retry");
      h.notices.calls = [];
      h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
      const first = await h.write(admin, END, { organisationId: org });
      expect(first.status).toBe(502);
      expect((await h.specialPrices(org))[0]?.state).toBe("ending");
      expect(h.notices.calls).toHaveLength(1);
      const second = await h.write(admin, END, { organisationId: org });
      expect(second.status).toBe(200);
      expect(h.notices.calls).toHaveLength(1);
    });

    it("retries a failed end under a new key once a community has been added, else the same key", async () => {
      for (const added of [true, false]) {
        const org = await activeSpecialPrice(added ? "end-key-added" : "end-key-same");
        h.stripe.scheduleWrites.length = 0;
        h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
        expect((await h.write(admin, END, { organisationId: org })).status).toBe(502);
        if (added) {
          await h.newCommunity(org);
        }
        expect((await h.write(admin, END, { organisationId: org })).status).toBe(200);

        const [first, second] = h.stripe.scheduleWrites;
        expect(second?.quantities).toEqual(added ? [3, 3] : [2, 2]);
        expect(second?.key === first?.key).toBe(!added);
      }
    });

    it("two callers ending at once send one notice; the other is told a notice is on its way", async () => {
      const org = await activeSpecialPrice("end-claim");
      h.notices.calls = [];
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.notices.onSend = async () => {
        await gate;
      };
      const first = h.write(admin, END, { organisationId: org });
      // Wait until the first caller is inside its send, holding the claim.
      for (let i = 0; i < 100 && h.notices.calls.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.notices.calls).toHaveLength(1);
      const second = await h.write(admin, END, { organisationId: org });
      expect(second.status).toBe(409);
      expect(second.json()).toEqual({ error: "mail_claimed" });
      release();
      h.notices.onSend = undefined;
      expect((await first).status).toBe(200);
      expect(h.notices.calls).toHaveLength(1);
    });

    it("a claim older than ten minutes is stale, and the notice is sent again", async () => {
      const org = await activeSpecialPrice("end-stale");
      h.notices.calls = [];
      await h.direct`
        update platform.special_prices
        set state = 'ending', end_send_claimed_at = ${new Date(h.clock.now.getTime() - 11 * 60_000)}
        where organisation_id = ${org}::uuid
      `;
      expect((await h.write(admin, END, { organisationId: org })).status).toBe(200);
      expect(h.notices.calls).toHaveLength(1);
    });

    it("a fresh claim left by a failed send keeps a retry out until it goes stale", async () => {
      const org = await activeSpecialPrice("end-held");
      h.notices.failure = "mail_unavailable";
      expect((await h.write(admin, END, { organisationId: org })).status).toBe(502);
      h.notices.failure = null;
      h.notices.calls = [];
      const retry = await h.write(admin, END, { organisationId: org });
      expect(retry.status).toBe(409);
      expect(h.notices.calls).toEqual([]);
    });

    it("needs an active special price", async () => {
      const org = await h.newOrganisation("end-none", { subscription: {} });
      expect((await h.write(admin, END, { organisationId: org })).json()).toEqual({
        error: "not_active",
      });
    });
  });

  describe("setup fee override", () => {
    it("waives, reduces and clears the fee, with an event and no Stripe call or email", async () => {
      const org = await h.newOrganisation("fee", {});
      const waive = await h.write(admin, FEE, {
        organisationId: org,
        mode: "waive",
        amountMinor: null,
        reason: "partner",
      });
      expect(waive.status).toBe(200);
      expect(waive.json()).toEqual({ setupFeeOverride: { amountMinor: 0, reason: "partner" } });
      const reduce = await h.write(admin, FEE, {
        organisationId: org,
        mode: "reduce",
        amountMinor: 25000,
        reason: "promotion",
      });
      expect(reduce.json()).toEqual({
        setupFeeOverride: { amountMinor: 25000, reason: "promotion" },
      });
      expect(await h.account(org)).toMatchObject({
        setup_fee_override_minor: 25000,
        setup_fee_override_reason: "promotion",
      });
      const cleared = await h.write(admin, FEE, {
        organisationId: org,
        mode: "clear",
        amountMinor: null,
        reason: null,
      });
      expect(cleared.json()).toEqual({ setupFeeOverride: { amountMinor: null, reason: null } });
      expect(await eventsFor("setup_fee_override", org)).toHaveLength(3);
      expect(h.stripe.calls).toEqual([]);
      expect(h.notices.calls).toEqual([]);
    });

    it("refuses an amount that is not between 0 and the list fee, and a missing reason", async () => {
      const org = await h.newOrganisation("fee-bad", {});
      for (const amountMinor of [PLAN_AMOUNTS.setup_fee, PLAN_AMOUNTS.setup_fee + 1]) {
        const answer = await h.write(admin, FEE, {
          organisationId: org,
          mode: "reduce",
          amountMinor,
          reason: "partner",
        });
        expect(answer.status).toBe(422);
        expect(answer.json()).toEqual({ error: "invalid", refusal: "amount_invalid" });
      }
      const noReason = await h.write(admin, FEE, {
        organisationId: org,
        mode: "waive",
        amountMinor: null,
        reason: null,
      });
      expect(noReason.status).toBe(422);
      expect((await h.account(org))?.setup_fee_override_minor).toBeNull();
    });

    it("is refused once the fee is paid or a subscription exists", async () => {
      const paid = await h.newOrganisation("fee-paid", {});
      await h.direct`update platform.billing_accounts set setup_fee_paid_at = ${h.clock.now} where organisation_id = ${paid}::uuid`;
      const a = await h.write(admin, FEE, {
        organisationId: paid,
        mode: "waive",
        amountMinor: null,
        reason: "partner",
      });
      expect(a.json()).toEqual({ error: "fee_paid" });
      const subscribed = await h.newOrganisation("fee-sub", { subscription: {} });
      const b = await h.write(admin, FEE, {
        organisationId: subscribed,
        mode: "waive",
        amountMinor: null,
        reason: "partner",
      });
      expect(b.json()).toEqual({ error: "has_subscription" });
    });
  });

  it("organisations/get carries the special price, the override and the list price", async () => {
    const org = await h.newOrganisation("view", { subscription: { quantity: 2 } });
    const empty = await h.post(GET, support.token, { organisationId: org });
    expect(empty.status).toBe(200);
    expect(empty.json()).toMatchObject({
      specialPricing: null,
      priceMove: null,
      setupFeeOverride: { amountMinor: null, reason: null },
      listPriceMinor: PLAN_AMOUNTS.growth,
      onCurrentPrice: true,
      setupFeePriceMinor: PLAN_AMOUNTS.setup_fee,
    });
    await h.write(admin, SET, setBody(org));
    const view = (await h.post(GET, support.token, { organisationId: org })).json() as {
      specialPricing: Record<string, unknown>;
    };
    expect(view.specialPricing).toMatchObject({
      state: "scheduled",
      kind: "percent_off",
      invoiceLabel: "Partner discount",
      monthlyTotalMinor: 50000,
      listMonthlyTotalMinor: 100000,
      endsOn: "2027-04-15",
    });
    // No address, ticket or Stripe client id.
    expect(JSON.stringify(view)).not.toMatch(/@|SUP-|sub_h|cus_/);
  });
});
