import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { BillingUnavailable } from "@community-hub/billing";
import { newId } from "@community-hub/db";

import {
  BILLING,
  createOpsBillingHarness,
  PLAN_AMOUNTS,
  type Harness,
  type Operator,
} from "./testing.js";

const ORGS = `${BILLING}/organisations`;
const START = `${ORGS}/price-move/start`;
const CANCEL = `${ORGS}/price-move/cancel`;
const SPECIAL = `${ORGS}/special-price/set`;
const PREVIEW = `${BILLING}/price-moves/preview`;
const RUN = `${BILLING}/price-moves/run`;
const CANCEL_RUN = `${BILLING}/price-moves/cancel-run`;
const RUNS = `${BILLING}/price-moves/runs/list`;
const STALE_MS = 11 * 60_000;
const FORGED = {
  credentialId: "AAAA",
  clientDataJSON: "AAAA",
  authenticatorData: "AAAA",
  signature: "AAAA",
};

// Five minutes before midnight in Sydney, so that a short wait moves to the next Sydney day.
const T0 = new Date("2026-12-20T12:55:00Z");

describe("price moves against Postgres", () => {
  let h: Harness;
  let admin: Operator;
  let admin2: Operator;
  let support: Operator;
  let newGrowth: string;
  let newStarter: string;

  beforeAll(async () => {
    h = await createOpsBillingHarness();
    h.clock.now = T0;
    admin = await h.newOperator("pm-admin", "platform_admin");
    admin2 = await h.newOperator("pm-admin2", "platform_admin");
    support = await h.newOperator("pm-support", "platform_support");
    // Both plans have gone up: what the seeded subscriptions are on is now the older Price.
    newGrowth = await h.raiseListPrice("growth", 55000);
    newStarter = await h.raiseListPrice("starter", 24000);
  });

  beforeEach(async () => {
    h.notices.calls = [];
    h.notices.failure = null;
    h.notices.onSend = undefined;
    h.stripe.calls = [];
    h.stripe.failNext.clear();
    h.stripe.refuseNextScheduleUpdate = false;
    h.clock.now = T0;
    // The run tests count a whole plan, so each starts with no organisation on Starter.
    await h.direct`
      update platform.billing_accounts set plan_lookup_key = null
      where plan_lookup_key = 'starter_monthly'
    `;
  });

  afterEach(async () => {
    await h.direct.unsafe("drop trigger if exists test_pm_fail_event on identity.operator_events");
    await h.direct.unsafe("drop function if exists identity.test_pm_fail_event()");
  });

  afterAll(async () => {
    await h.stop();
  });

  async function eventsFor(action: string, orgId: string, operator: Operator = admin) {
    return (await h.events(action, operator.userId)).filter(
      (e) => e.target_organisation_id === orgId,
    );
  }

  const growthOrg = (label: string, subscription: Record<string, unknown> = {}) =>
    h.newOrganisation(label, { subscription: { planKey: "growth", ...subscription } });
  const starterOrg = (label: string) =>
    h.newOrganisation(label, { subscription: { planKey: "starter" } });

  function continueRun(operator: Operator, runId: string) {
    return h.post(RUN, operator.token, { action: "continue", runId });
  }

  async function startRun(operator: Operator, planKey = "starter", ticket?: string) {
    return h.write(operator, RUN, { action: "start", planKey }, ticket);
  }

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

  const noticesOf = (kind: string) => h.notices.calls.filter((call) => call.kind === kind);

  describe("one organisation", () => {
    it("moves a client to the current price: record, claim, send, record, then Stripe", async () => {
      const org = await growthOrg("single", { quantity: 2 });
      let seen: { state?: string | undefined; claimed: boolean; stripeCalls: string[] } | null =
        null;
      h.notices.onSend = async () => {
        const row = (await h.priceMoves(org))[0];
        seen = {
          state: row?.state,
          claimed: row?.send_claimed_at != null,
          stripeCalls: [...h.stripe.calls],
        };
      };
      const answer = await h.write(admin, START, { organisationId: org });
      expect(answer.status).toBe(200);
      // Notice on 20 December, 30 days on is 19 January; the billing dates are the 15th: 15 February.
      expect(answer.json()).toMatchObject({ startsOn: "2027-02-15" });
      expect(seen).toEqual({ state: "noticing", claimed: true, stripeCalls: [] });

      const row = (await h.priceMoves(org))[0];
      expect(row).toMatchObject({
        state: "scheduled",
        failure_code: null,
        notice_recipients: 2,
        starts_on: "2027-02-15",
        from_amount_minor: PLAN_AMOUNTS.growth,
        to_amount_minor: 55000,
        to_stripe_price_id: newGrowth,
        quantity: 2,
      });
      expect(row?.notice_sent_at?.toISOString()).toBe(T0.toISOString());
      expect(h.notices.calls).toHaveLength(1);
      expect(h.notices.calls[0]).toMatchObject({
        kind: "price_move_notice",
        organisationId: org,
        notice: {
          planName: "Growth",
          fromAmountMinor: PLAN_AMOUNTS.growth,
          toAmountMinor: 55000,
          quantity: 2,
          startsOn: "2027-02-15",
        },
      });
      expect(h.stripe.calls).toEqual(["createScheduleFromSubscription", "updateSchedulePhases"]);
      const schedule = await h.scheduleOf(org);
      expect(schedule?.phases).toHaveLength(2);
      expect(schedule?.phases[0]).toMatchObject({ priceId: h.listPriceIds.growth });
      expect(schedule?.phases[0]?.endDate.toISOString()).toBe("2027-02-15T03:00:00.000Z");
      expect(schedule?.phases[1]).toMatchObject({ priceId: newGrowth, prorationBehavior: "none" });
      expect((await h.account(org))?.stripe_schedule_id).toBe(schedule?.id);

      const events = await eventsFor("price_move", org);
      expect(events).toHaveLength(1);
      expect(events[0]?.ticket_reference).toBe("SUP-9201");
      // No address, ticket or Stripe id of the client in the answer.
      expect(answer.text).not.toMatch(/@|SUP-9201|sub_|cus_/);
    });

    it("a move started right after a community is added carries the new count", async () => {
      // The stored quantity is refreshed only by the webhook, so it is still one here.
      const org = await growthOrg("added");
      await h.newCommunity(org);
      await h.newCommunity(org);

      expect((await h.write(admin, START, { organisationId: org })).status).toBe(200);

      expect((await h.priceMoves(org))[0]).toMatchObject({ quantity: 2 });
      expect(h.notices.calls.at(-1)?.notice).toMatchObject({ quantity: 2 });
      const phases = (await h.scheduleOf(org))?.phases ?? [];
      expect(phases.map((p) => p.quantity)).toEqual([2, 2]);
    });

    it("a community added while the notice is sent is in the schedule written after it", async () => {
      const org = await growthOrg("mid-send");
      await h.newCommunity(org);
      await h.newCommunity(org);
      h.notices.onSend = async () => {
        await h.newCommunity(org);
      };

      expect((await h.write(admin, START, { organisationId: org })).status).toBe(200);

      const phases = (await h.scheduleOf(org))?.phases ?? [];
      expect(phases.map((p) => p.quantity)).toEqual([3, 3]);
      expect((await h.priceMoves(org))[0]).toMatchObject({ quantity: 3 });
    });

    // The two keys and counts of a write that failed and its retry.
    async function failThenRetry(path: string, org: string, between: () => Promise<void>) {
      h.stripe.scheduleWrites.length = 0;
      h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
      expect((await h.write(admin, path, { organisationId: org })).status).toBe(502);
      await between();
      h.clock.now = new Date(h.clock.now.getTime() + STALE_MS);
      expect((await h.write(admin, path, { organisationId: org })).status).toBe(200);
      const [first, second] = h.stripe.scheduleWrites;
      return { first: first!, second: second! };
    }

    async function addAndBill(org: string): Promise<void> {
      await h.newCommunity(org);
      const account = await h.account(org);
      h.stripe.subscriptions.get(account?.stripe_subscription_id ?? "")!.quantity = 2;
    }

    it("retries a failed move under a new key once a community has been added", async () => {
      const org = await growthOrg("key-added");
      await h.newCommunity(org);

      const { first, second } = await failThenRetry(START, org, async () => {
        await h.newCommunity(org);
      });

      expect(first.quantities).toEqual([1, 1]);
      expect(second.quantities).toEqual([2, 2]);
      expect(second.key).not.toBe(first.key);
    });

    it("retries a failed move under the same key when the count has not changed", async () => {
      const org = await growthOrg("key-same");

      const { first, second } = await failThenRetry(START, org, async () => undefined);

      expect(second).toEqual(first);
    });

    it("retries a failed cancel under a new key once the billed count has changed", async () => {
      const org = await growthOrg("key-cancel");
      await h.newCommunity(org);
      expect((await h.write(admin, START, { organisationId: org })).status).toBe(200);

      const { first, second } = await failThenRetry(CANCEL, org, () => addAndBill(org));

      expect(first.quantities).toEqual([1]);
      expect(second.quantities).toEqual([2]);
      expect(second.key).not.toBe(first.key);
    });

    it.each([
      ["special pricing", "open_change"],
      ["an invoiced client", "invoiced"],
      ["no subscription", "no_subscription"],
      ["a client already on the current price", "already_current"],
      ["another open move", "open_change"],
    ] as const)("is refused for %s", async (name, error) => {
      let org: string;
      if (name === "special pricing") {
        org = await growthOrg("r-special");
        const set = await h.write(admin, SPECIAL, {
          organisationId: org,
          kind: "percent_off",
          percentOff: 10,
          amountMinor: null,
          duration: "forever",
          durationMonths: null,
          starts: "next_invoice",
          startsOn: null,
          reason: "partner",
          invoiceLabel: "Partner discount",
        });
        expect(set.status).toBe(200);
      } else if (name === "an invoiced client") {
        org = await h.newOrganisation("r-invoiced", { mode: "invoiced", subscription: {} });
      } else if (name === "no subscription") {
        org = await h.newOrganisation("r-nosub");
      } else if (name === "a client already on the current price") {
        org = await growthOrg("r-current", { priceId: newGrowth });
      } else {
        org = await growthOrg("r-open");
        expect((await h.write(admin, START, { organisationId: org })).status).toBe(200);
      }
      h.notices.calls = [];
      h.stripe.calls = [];
      const answer = await h.write(admin, START, { organisationId: org });
      expect(answer.status).toBe(409);
      expect(answer.json()).toEqual({ error });
      expect(h.notices.calls).toEqual([]);
      expect(h.stripe.calls).toEqual([]);
    });

    it("a failed notice leaves the move noticing with no schedule, and a stale claim sends again", async () => {
      const org = await growthOrg("mail");
      h.notices.failure = "mail_unavailable";
      const first = await h.write(admin, START, { organisationId: org });
      expect(first.status).toBe(502);
      expect(first.json()).toEqual({ error: "mail_unavailable" });
      let row = (await h.priceMoves(org))[0];
      expect(row).toMatchObject({
        state: "noticing",
        failure_code: "mail_unavailable",
        notice_sent_at: null,
      });
      expect(row?.send_claimed_at).not.toBeNull();
      expect(h.stripe.calls).toEqual([]);
      expect(await h.scheduleOf(org)).toBeUndefined();

      // A send that may have gone out keeps its claim, so an immediate retry does not send again.
      h.notices.failure = null;
      const early = await h.write(admin, START, { organisationId: org });
      expect(early.status).toBe(409);
      expect(early.json()).toEqual({ error: "mail_claimed" });
      expect(h.notices.calls).toHaveLength(1);

      // The claim goes stale after 10 minutes: the retry sends again (the accepted duplicate).
      h.clock.now = new Date(h.clock.now.getTime() + STALE_MS);
      const retry = await h.write(admin, START, { organisationId: org });
      expect(retry.status).toBe(200);
      expect(h.notices.calls).toHaveLength(2);
      row = (await h.priceMoves(org))[0];
      expect(row).toMatchObject({ state: "scheduled", failure_code: null });
    });

    it("no billing contact sends nothing, and the retry may go at once", async () => {
      const org = await growthOrg("nocontact");
      h.notices.failure = "no_billing_contact";
      const first = await h.write(admin, START, { organisationId: org });
      expect(first.status).toBe(409);
      expect(first.json()).toEqual({ error: "no_billing_contact" });
      expect((await h.priceMoves(org))[0]).toMatchObject({
        state: "noticing",
        failure_code: "no_billing_contact",
        send_claimed_at: null,
      });
      h.notices.failure = null;
      const retry = await h.write(admin, START, { organisationId: org });
      expect(retry.status).toBe(200);
    });

    it("a Stripe failure after the mail leaves the move noticed; the retry keeps the date and sends no second email", async () => {
      // The billing date is exactly 30 days after the notice day, so one more day changes it.
      const org = await growthOrg("stripe", {
        currentPeriodStart: new Date("2026-12-19T03:00:00Z"),
        currentPeriodEnd: new Date("2027-01-19T03:00:00Z"),
        billingCycleAnchor: new Date("2026-12-19T03:00:00Z"),
      });
      h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
      const first = await h.write(admin, START, { organisationId: org });
      expect(first.status).toBe(502);
      expect(first.json()).toEqual({ error: "stripe_unavailable" });
      const stopped = (await h.priceMoves(org))[0];
      expect(stopped).toMatchObject({ state: "noticed", failure_code: "stripe_unavailable" });
      expect(stopped?.notice_sent_at).not.toBeNull();
      expect(stopped?.stripe_schedule_id).not.toBeNull();
      expect(h.notices.calls).toHaveLength(1);

      // Eleven minutes on it is the next Sydney day: from today the date would be 19 February. It
      // comes from the notice.
      h.clock.now = new Date(T0.getTime() + STALE_MS);
      const retry = await h.write(admin, START, { organisationId: org });
      expect(retry.status).toBe(200);
      expect(retry.json()).toMatchObject({ startsOn: "2027-01-19" });
      expect(h.notices.calls).toHaveLength(1);
      expect((await h.priceMoves(org))[0]).toMatchObject({
        state: "scheduled",
        starts_on: "2027-01-19",
      });
    });

    it("a rerun after a cancel queues the same move again and notices afresh", async () => {
      const org = await growthOrg("again");
      await h.write(admin, START, { organisationId: org });
      expect((await h.write(admin, CANCEL, { organisationId: org })).status).toBe(200);
      const again = await h.write(admin, START, { organisationId: org });
      expect(again.status).toBe(200);
      const rows = await h.priceMoves(org);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.state).toBe("scheduled");
      expect(noticesOf("price_move_notice")).toHaveLength(2);
    });
  });

  describe("cancel", () => {
    it("takes the new price out of the schedule, releases it and sends the cancelled email", async () => {
      const org = await growthOrg("cancel");
      await h.write(admin, START, { organisationId: org });
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(200);
      expect(answer.json()).toEqual({ cancelled: true, noticeSent: true });
      expect(h.stripe.calls).toEqual(["updateSchedulePhases", "releaseSchedule"]);
      expect(await h.scheduleOf(org)).toBeUndefined();
      expect((await h.account(org))?.stripe_schedule_id).toBeNull();
      expect((await h.priceMoves(org))[0]?.state).toBe("cancelled");
      expect(noticesOf("price_move_cancelled")).toHaveLength(1);
      expect(await eventsFor("price_move_cancel", org)).toHaveLength(1);
    });

    it("answers already started when the new price has begun, and changes nothing", async () => {
      const org = await growthOrg("cancel-late");
      await h.write(admin, START, { organisationId: org });
      const schedule = await h.scheduleOf(org);
      (schedule!.phases[1] as { startDate: Date }).startDate = new Date("2026-12-19T00:00:00Z");
      h.stripe.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(409);
      expect(answer.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
      expect((await h.priceMoves(org))[0]?.state).toBe("scheduled");
      expect(noticesOf("price_move_cancelled")).toHaveLength(0);
    });

    it("answers already started for a schedule that is no longer active, or any phase on the new price that has begun", async () => {
      const done = await growthOrg("cancel-status");
      await h.write(admin, START, { organisationId: done });
      (await h.scheduleOf(done))!.status = "completed";
      h.stripe.calls = [];
      const a = await h.write(admin, CANCEL, { organisationId: done });
      expect(a.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);

      const phased = await growthOrg("cancel-newprice");
      await h.write(admin, START, { organisationId: phased });
      const schedule = (await h.scheduleOf(phased))!;
      // The new Price is on the first phase and has begun: not only a second phase is looked at.
      (schedule.phases[0] as { priceId: string }).priceId = newGrowth;
      h.stripe.calls = [];
      const b = await h.write(admin, CANCEL, { organisationId: phased });
      expect(b.json()).toEqual({ error: "already_started" });
      expect(h.stripe.calls).toEqual([]);
    });

    it("a refused edit (the phase began between the read and the write) is already started too", async () => {
      const org = await growthOrg("cancel-race");
      await h.write(admin, START, { organisationId: org });
      h.stripe.refuseNextScheduleUpdate = true;
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.status).toBe(409);
      expect(answer.json()).toEqual({ error: "already_started" });
      expect((await h.priceMoves(org))[0]?.state).toBe("scheduled");
    });

    it("refuses a move whose notice is being sent (notice_in_progress), until the claim is stale", async () => {
      const org = await growthOrg("cancel-claimed");
      h.notices.failure = "mail_unavailable";
      await h.write(admin, START, { organisationId: org });
      expect((await h.priceMoves(org))[0]).toMatchObject({ state: "noticing" });
      const refused = await h.write(admin, CANCEL, { organisationId: org });
      expect(refused.status).toBe(409);
      expect(refused.json()).toEqual({ error: "notice_in_progress" });
      expect((await h.priceMoves(org))[0]?.state).toBe("noticing");
      h.clock.now = new Date(h.clock.now.getTime() + STALE_MS);
      const later = await h.write(admin, CANCEL, { organisationId: org });
      expect(later.status).toBe(200);
      expect((await h.priceMoves(org))[0]?.state).toBe("cancelled");
    });

    it("a run's cancel leaves a move whose notice is being sent, and says it remains", async () => {
      const org = await starterOrg("cancel-run-claimed");
      const { runId } = (await startRun(admin2)).json() as { runId: string };
      h.notices.failure = "mail_unavailable";
      await continueRun(admin2, runId);
      h.notices.failure = null;
      const answer = await h.write(admin2, CANCEL_RUN, { runId }, "SUP-9610");
      expect(answer.status).toBe(200);
      expect(answer.json()).toMatchObject({ cancelled: 0, remaining: 1 });
      expect((await h.priceMoves(org))[0]?.state).toBe("noticing");
    });

    it("takes the account lock and reads the state again: a cancel that waits for the lock sees what changed", async () => {
      const org = await growthOrg("cancel-lock");
      await h.write(admin, START, { organisationId: org });
      h.stripe.calls = [];
      let answer: Promise<{ status: number; json(): unknown }> | undefined;
      const holder = h.openDirect();
      await holder.begin(async (tx) => {
        await tx`select 1 from platform.billing_accounts where organisation_id = ${org}::uuid for update`;
        answer = h.write(admin, CANCEL, { organisationId: org });
        await waitForLockWaiter();
        // While the cancel waits, the move is cancelled by someone else.
        await tx`update platform.price_moves set state = 'cancelled' where organisation_id = ${org}::uuid`;
      });
      await holder.end({ timeout: 1 });
      const result = await answer!;
      expect(result.status).toBe(409);
      expect(result.json()).toEqual({ error: "not_open" });
      expect(h.stripe.calls).toEqual([]);
    });

    it("a move cancelled while its notice goes out writes nothing to Stripe", async () => {
      const org = await growthOrg("advance-reread");
      let finish: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        finish = resolve;
      });
      h.notices.onSend = async () => {
        h.notices.onSend = undefined;
        // Another caller takes the account lock and, once the notice is recorded and this advance
        // waits for the lock, cancels the move.
        let locked: () => void = () => undefined;
        const ready = new Promise<void>((resolve) => {
          locked = resolve;
        });
        void h.openDirect().begin(async (tx) => {
          await tx`select 1 from platform.billing_accounts where organisation_id = ${org}::uuid for update`;
          locked();
          await held;
          await tx`update platform.price_moves set state = 'cancelled' where organisation_id = ${org}::uuid`;
        });
        await ready;
        void waitForLockWaiter().then(finish);
      };
      const result = await h.write(admin, START, { organisationId: org });
      expect(result.json()).toEqual({ error: "not_open" });
      expect(h.stripe.calls).toEqual([]);
      expect(await h.scheduleOf(org)).toBeUndefined();
      expect((await h.priceMoves(org))[0]?.state).toBe("cancelled");
    });

    it("a cancel that lands after the re-read: the schedule it wrote is released and the move stays cancelled", async () => {
      const org = await growthOrg("advance-late-cancel");
      h.stripe.before.set("createScheduleFromSubscription", async () => {
        h.stripe.before.delete("createScheduleFromSubscription");
        // The move has no schedule recorded yet, so this cancel needs no Stripe call.
        await h.direct`
          update platform.price_moves set state = 'cancelled', cancelled_at = now()
          where organisation_id = ${org}::uuid
        `;
      });
      const answer = await h.write(admin, START, { organisationId: org });
      expect(answer.json()).toEqual({ error: "not_open" });
      expect((await h.priceMoves(org))[0]?.state).toBe("cancelled");
      expect(await h.scheduleOf(org)).toBeUndefined();
      expect((await h.account(org))?.stripe_schedule_id).toBeNull();
      expect(h.stripe.calls).toContain("releaseSchedule");
    });

    it("cancels a move that never sent its notice with no email, and answers 409 when none is open", async () => {
      const org = await growthOrg("cancel-quiet");
      // No address: nothing was sent and the claim is given back, so a cancel may go at once.
      h.notices.failure = "no_billing_contact";
      await h.write(admin, START, { organisationId: org });
      h.notices.calls = [];
      const answer = await h.write(admin, CANCEL, { organisationId: org });
      expect(answer.json()).toEqual({ cancelled: true, noticeSent: false });
      expect(h.notices.calls).toEqual([]);
      const none = await h.write(admin, CANCEL, { organisationId: org });
      expect(none.status).toBe(409);
      expect(none.json()).toEqual({ error: "not_open" });
    });
  });

  describe("runs", () => {
    it("previews counts only, never an organisation, and needs the edit role", async () => {
      const eligible = [await starterOrg("p1"), await starterOrg("p2"), await starterOrg("p3")];
      const special = await starterOrg("p-special");
      await h.direct`
        insert into platform.special_prices (
          id, organisation_id, kind, percent_off, plan_key, duration, starts, reason, invoice_label,
          state, created_by, created_at
        ) values (
          ${newId()}::uuid, ${special}::uuid, 'percent_off', 10, 'starter', 'forever',
          'next_invoice', 'partner', 'Partner discount', 'waiting', ${admin.userId}::uuid, now()
        )
      `;
      const invoiced = await h.newOrganisation("p-inv", {
        mode: "invoiced",
        subscription: { planKey: "starter" },
      });
      const open = await starterOrg("p-open");
      expect((await h.write(admin, START, { organisationId: open })).status).toBe(200);
      const noSub = await h.newOrganisation("p-nosub", { planKey: "starter" });
      const current = await h.newOrganisation("p-current", {
        subscription: { planKey: "starter", priceId: newStarter },
      });
      const unknown = await h.newOrganisation("p-unknown", {
        subscription: { planKey: "starter", priceId: "price_not_recorded_x" },
      });
      void invoiced;
      void noSub;
      void current;
      void unknown;

      const answer = await h.post(PREVIEW, admin.token, { planKey: "starter" });
      expect(answer.status).toBe(200);
      expect(answer.json()).toEqual({
        planKey: "starter",
        targetAmountMinor: 24000,
        toMove: eligible.length,
        skipped: {
          specialPricing: 1,
          invoiced: 1,
          openChange: 1,
          noSubscription: 1,
          alreadyCurrent: 1,
          priceUnknown: 1,
        },
      });
      for (const id of [...eligible, special, open]) {
        expect(answer.text).not.toContain(id);
      }
      expect((await h.post(PREVIEW, support.token, { planKey: "starter" })).status).toBe(403);
      // It writes nothing: no event, no row, no email, no Stripe call.
      expect(h.notices.calls.length).toBe(1);
    });

    it("moves 60 organisations over three calls, skipping 10 that changed since the start, and a rerun makes nothing new", async () => {
      const orgs: string[] = [];
      for (let i = 0; i < 60; i += 1) {
        orgs.push(await starterOrg(`run${i}`));
      }
      const started = await startRun(admin, "starter", "SUP-9301");
      expect(started.status).toBe(200);
      const { runId, progress } = started.json() as {
        runId: string;
        progress: { total: number; remaining: number; done: boolean };
      };
      expect(progress).toMatchObject({ total: 60, remaining: 60, done: false });
      expect(h.notices.calls).toHaveLength(0);
      expect(h.stripe.calls).toEqual([]);
      expect((await h.events("price_move_run", admin.userId))[0]?.ticket_reference).toBe(
        "SUP-9301",
      );

      // The run's members are frozen, but ten of them change before their turn.
      const idsOf = (from: number, to: number) => orgs.slice(from, to);
      await h.direct`
        update platform.billing_accounts set mode = 'invoiced'
        where organisation_id = any(${idsOf(0, 3)}::uuid[])
      `;
      await h.direct`
        update platform.billing_accounts set stripe_status = 'canceled'
        where organisation_id = any(${idsOf(3, 6)}::uuid[])
      `;
      await h.direct`
        update platform.billing_accounts set stripe_price_id = ${newStarter}
        where organisation_id = any(${idsOf(6, 8)}::uuid[])
      `;
      for (const org of idsOf(8, 10)) {
        await h.direct`
          insert into platform.special_prices (
            id, organisation_id, kind, percent_off, plan_key, duration, starts, reason,
            invoice_label, state, created_by, created_at
          ) values (
            ${newId()}::uuid, ${org}::uuid, 'percent_off', 10, 'starter', 'forever',
            'next_invoice', 'partner', 'Partner discount', 'waiting', ${admin.userId}::uuid, now()
          )
        `;
      }

      const results: { processed: number; remaining: number; done: boolean }[] = [];
      for (let call = 0; call < 3; call += 1) {
        const answer = await continueRun(admin, runId);
        expect(answer.status).toBe(200);
        const body = answer.json() as {
          processed: number;
          stopped: boolean;
          progress: { remaining: number; done: boolean };
        };
        expect(body.stopped).toBe(false);
        results.push({
          processed: body.processed,
          remaining: body.progress.remaining,
          done: body.progress.done,
        });
      }
      expect(results).toEqual([
        { processed: 25, remaining: 35, done: false },
        { processed: 25, remaining: 10, done: false },
        { processed: 10, remaining: 0, done: true },
      ]);

      const listed = await h.post(RUNS, admin.token, {});
      const run = (
        listed.json() as {
          runs: {
            id: string;
            planKey: string;
            toAmountMinor: number;
            finishedAt: string | null;
            progress: object;
          }[];
        }
      ).runs.find((r) => r.id === runId);
      expect(run).toMatchObject({
        planKey: "starter",
        toAmountMinor: 24000,
        progress: {
          total: 60,
          moved: 50,
          skipped: 10,
          failed: 0,
          cancelled: 0,
          remaining: 0,
          done: true,
        },
      });
      expect(run?.finishedAt).not.toBeNull();

      const reasons = await h.direct<{ failure_code: string; n: string }[]>`
        select failure_code, count(*)::text as n from platform.price_moves
        where run_id = ${runId}::uuid and state = 'failed' group by failure_code order by failure_code
      `;
      expect(reasons.map((r) => [r.failure_code, r.n])).toEqual([
        ["already_current", "2"],
        ["invoiced", "3"],
        ["no_subscription", "3"],
        ["open_change", "2"],
      ]);

      // One notice and one operator event for each of the 50 moves, with the run's ticket.
      expect(noticesOf("price_move_notice")).toHaveLength(50);
      expect(new Set(noticesOf("price_move_notice").map((c) => c.organisationId)).size).toBe(50);
      const moved = orgs.slice(10);
      let events = 0;
      for (const org of moved) {
        const written = await eventsFor("price_move", org);
        events += written.length;
        expect(written[0]?.ticket_reference).toBe("SUP-9301");
      }
      expect(events).toBe(50);

      // A rerun finds each organisation's move already there: nothing queued, nothing noticed.
      const runsBefore = await h.direct<{ n: string }[]>`
        select count(*)::text as n from platform.price_move_runs where plan_key = 'starter'
      `;
      const rerun = await startRun(admin, "starter");
      expect(rerun.status).toBe(409);
      expect(rerun.json()).toEqual({ error: "nothing_to_move" });
      expect(noticesOf("price_move_notice")).toHaveLength(50);
      const runsAfter = await h.direct<{ n: string }[]>`
        select count(*)::text as n from platform.price_move_runs where plan_key = 'starter'
      `;
      expect(runsAfter[0]?.n).toBe(runsBefore[0]?.n);
    }, 120_000);

    it("freezes the membership at the start: an organisation that falls out of date later is not in the run", async () => {
      const first = [await starterOrg("f1"), await starterOrg("f2"), await starterOrg("f3")];
      const { runId } = (await startRun(admin)).json() as { runId: string };
      const later = [await starterOrg("f4"), await starterOrg("f5")];
      const answer = await continueRun(admin, runId);
      expect(answer.json()).toMatchObject({
        processed: 3,
        progress: { total: 3, moved: 3, done: true },
      });
      for (const org of first) {
        expect((await h.priceMoves(org))[0]?.state).toBe("scheduled");
      }
      for (const org of later) {
        expect(await h.priceMoves(org)).toHaveLength(0);
      }
      expect(noticesOf("price_move_notice")).toHaveLength(3);
    });

    it("two continue calls at once send each notice once", async () => {
      const orgs: string[] = [];
      for (let i = 0; i < 10; i += 1) {
        orgs.push(await starterOrg(`c${i}`));
      }
      const { runId } = (await startRun(admin)).json() as { runId: string };
      h.notices.onSend = () => new Promise((resolve) => setTimeout(resolve, 3));
      const [a, b] = await Promise.all([continueRun(admin, runId), continueRun(admin, runId)]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      const handled =
        (a.json() as { processed: number }).processed +
        (b.json() as { processed: number }).processed;
      expect(handled).toBe(10);
      expect(noticesOf("price_move_notice")).toHaveLength(10);
      expect(new Set(noticesOf("price_move_notice").map((c) => c.organisationId)).size).toBe(10);
      for (const org of orgs) {
        expect((await h.priceMoves(org))[0]?.state).toBe("scheduled");
        expect(await eventsFor("price_move", org)).toHaveLength(1);
      }
    });

    it("continue needs the same operator and a live session, and resume needs a fresh passkey", async () => {
      const orgs = [await starterOrg("a1"), await starterOrg("a2")];
      const { runId } = (await startRun(admin)).json() as { runId: string };

      const other = await continueRun(admin2, runId);
      expect(other.status).toBe(403);
      expect(other.json()).toEqual({ error: "not_run_operator" });
      expect((await continueRun({ ...admin, token: "nope" }, runId)).status).toBe(401);
      expect((await continueRun(support, runId)).status).toBe(403);
      expect((await continueRun(admin, newId())).status).toBe(404);
      expect(h.notices.calls).toEqual([]);

      // Resume with no real passkey assertion does nothing.
      const forged = await h.post(RUN, admin2.token, {
        action: "resume",
        runId,
        ticketReference: "SUP-9400",
        assertion: FORGED,
      });
      expect([401, 403]).toContain(forged.status);
      expect(h.notices.calls).toEqual([]);
      expect((await h.priceMoves(orgs[0]!))[0]?.state).toBe("queued");

      // A resume with one takes the run over: the other operator can no longer continue it.
      const resumed = await h.write(admin2, RUN, { action: "resume", runId }, "SUP-9401");
      expect(resumed.status).toBe(200);
      expect(resumed.json()).toMatchObject({ processed: 2, progress: { moved: 2, done: true } });
      expect((await continueRun(admin, runId)).status).toBe(403);
      expect((await continueRun(admin2, runId)).status).toBe(200);
      const events = await eventsFor("price_move", orgs[0]!, admin2);
      expect(events[0]?.ticket_reference).toBe("SUP-9401");
    });

    it("a resume leaves who started the run and its ticket alone, and only the resumer may continue", async () => {
      await starterOrg("d1");
      const started = await startRun(admin, "starter", "SUP-9100");
      const { runId } = started.json() as { runId: string };
      const read = async () =>
        (
          await h.direct<{ ticket_reference: string; created_by: string; driven_by: string }[]>`
            select ticket_reference, created_by::text as created_by, driven_by::text as driven_by
            from platform.price_move_runs where id = ${runId}::uuid
          `
        )[0];
      expect(await read()).toEqual({
        ticket_reference: "SUP-9100",
        created_by: admin.userId,
        driven_by: admin.userId,
      });

      const resumed = await h.write(admin2, RUN, { action: "resume", runId }, "SUP-9101");
      expect(resumed.status).toBe(200);
      // Who started it and the ticket are unchanged; who drives it is the resumer.
      expect(await read()).toEqual({
        ticket_reference: "SUP-9100",
        created_by: admin.userId,
        driven_by: admin2.userId,
      });
      // The resume, with its ticket, is in the operator event.
      const events = await h.events("price_move_run", admin2.userId);
      expect(events.map((e) => e.ticket_reference)).toContain("SUP-9101");

      expect((await continueRun(admin2, runId)).status).toBe(200);
      const refused = await continueRun(admin, runId);
      expect(refused.status).toBe(403);
      expect(refused.json()).toEqual({ error: "not_run_operator" });
    });

    it("resume takes up moves that stopped: a failed mail sends again once stale, a recorded notice is not sent again", async () => {
      const orgs = [await starterOrg("s1"), await starterOrg("s2"), await starterOrg("s3")];
      const { runId } = (await startRun(admin)).json() as { runId: string };
      h.notices.failure = "mail_unavailable";
      const failed = await continueRun(admin, runId);
      expect(failed.json()).toMatchObject({
        processed: 3,
        progress: { moved: 0, failed: 3, remaining: 0, done: true },
      });
      h.notices.failure = null;
      // Nothing is queued, so continue does nothing more.
      expect((await continueRun(admin, runId)).json()).toMatchObject({ processed: 0 });
      // The claims are fresh: a resume leaves them alone until they go stale.
      const tooSoon = await h.write(admin, RUN, { action: "resume", runId }, "SUP-9500");
      expect(tooSoon.json()).toMatchObject({ processed: 0, progress: { failed: 3 } });

      h.clock.now = new Date(h.clock.now.getTime() + STALE_MS);
      const resumed = await h.write(admin, RUN, { action: "resume", runId }, "SUP-9501");
      expect(resumed.json()).toMatchObject({ processed: 3, progress: { moved: 3, failed: 0 } });
      // Three failed sends and three that went out.
      expect(noticesOf("price_move_notice")).toHaveLength(6);
      const events = await eventsFor("price_move", orgs[0]!);
      expect(events.at(-1)?.ticket_reference).toBe("SUP-9501");
      const row = (
        await h.direct<{ ticket_reference: string; created_by: string; driven_by: string }[]>`
        select ticket_reference, created_by::text as created_by, driven_by::text as driven_by
        from platform.price_move_runs where id = ${runId}::uuid
      `
      )[0];
      // The record of who started the run and with which ticket is not overwritten by a resume.
      expect(row?.created_by).toBe(admin.userId);
      expect(row?.driven_by).toBe(admin.userId);
      expect(row?.ticket_reference).not.toBe("SUP-9501");
    });

    it("a move whose Stripe write failed after the mail is written on resume, with no second email", async () => {
      const orgs = [await starterOrg("n1"), await starterOrg("n2")];
      const { runId } = (await startRun(admin)).json() as { runId: string };
      h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
      const first = await continueRun(admin, runId);
      expect(first.json()).toMatchObject({ processed: 2, progress: { moved: 1, failed: 1 } });
      const states = await Promise.all(
        orgs.map(async (org) => (await h.priceMoves(org))[0]?.state),
      );
      expect([...states].sort()).toEqual(["noticed", "scheduled"]);
      const resumed = await h.write(admin, RUN, { action: "resume", runId }, "SUP-9502");
      expect(resumed.json()).toMatchObject({ processed: 1, progress: { moved: 2, failed: 0 } });
      expect(noticesOf("price_move_notice")).toHaveLength(2);
    });

    describe("a noticed move whose subscription is gone", () => {
      async function noticedThenGone(label: string) {
        const org = await starterOrg(label);
        const { runId } = (await startRun(admin)).json() as { runId: string };
        h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
        await continueRun(admin, runId);
        expect((await h.priceMoves(org))[0]).toMatchObject({ state: "noticed" });
        await h.direct`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${org}::uuid
        `;
        h.notices.calls = [];
        return { org, runId };
      }

      it("is cancelled with no_subscription, tells the client, and frees the organisation", async () => {
        const { org, runId } = await noticedThenGone("gone");
        const resumed = await h.write(admin, RUN, { action: "resume", runId }, "SUP-9511");
        expect(resumed.status).toBe(200);
        expect((await h.priceMoves(org))[0]).toMatchObject({
          state: "cancelled",
          failure_code: "no_subscription",
        });
        expect(noticesOf("price_move_cancelled")).toHaveLength(1);
        // The slot is free: a later special price or move is no longer refused as an open change.
        await h.direct`
          update platform.billing_accounts set stripe_status = 'active'
          where organisation_id = ${org}::uuid
        `;
        const again = await h.write(admin, START, { organisationId: org });
        expect(again.status).toBe(200);
      });

      it("is still cancelled when the cancelled email cannot be sent", async () => {
        const { org, runId } = await noticedThenGone("gone-mail");
        h.notices.failure = "mail_unavailable";
        const resumed = await h.write(admin, RUN, { action: "resume", runId }, "SUP-9512");
        expect(resumed.status).toBe(200);
        expect((await h.priceMoves(org))[0]).toMatchObject({
          state: "cancelled",
          failure_code: "no_subscription",
        });
      });
    });

    it("a move that was noticed never becomes failed, and a new run does not notice it again", async () => {
      const org = await starterOrg("sticky");
      const { runId } = (await startRun(admin)).json() as { runId: string };
      h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
      await continueRun(admin, runId);
      expect((await h.priceMoves(org))[0]).toMatchObject({ state: "noticed" });
      // The client goes onto an invoice after the notice: the move is skipped, but it is not failed.
      await h.direct`
        update platform.billing_accounts set mode = 'invoiced' where organisation_id = ${org}::uuid
      `;
      const resumed = await h.write(admin, RUN, { action: "resume", runId }, "SUP-9503");
      expect(resumed.status).toBe(200);
      expect((await h.priceMoves(org))[0]).toMatchObject({
        state: "noticed",
        failure_code: "invoiced",
      });
      await h.direct`
        update platform.billing_accounts set mode = 'self_serve' where organisation_id = ${org}::uuid
      `;
      h.notices.calls = [];
      const second = (await startRun(admin, "starter", "SUP-9504")).json() as { runId: string };
      await continueRun(admin, second.runId);
      expect(noticesOf("price_move_notice")).toHaveLength(0);
      const rows = await h.priceMoves(org);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ state: "noticed", run_id: runId });
    });

    it("a start that is under a day away when the Stripe write is retried rolls to the next billing date", async () => {
      const org = await growthOrg("stale-start");
      h.stripe.failNext.set("updateSchedulePhases", new BillingUnavailable("STRIPE_API"));
      const first = await h.write(admin, START, { organisationId: org });
      expect(first.status).toBe(502);
      expect((await h.priceMoves(org))[0]?.state).toBe("noticed");
      // Weeks on, the billing date that suited the notice is twelve hours away.
      const now = h.clock.now;
      await h.direct`
        update platform.price_moves set notice_sent_at = ${new Date(now.getTime() - 40 * 86_400_000)}
        where organisation_id = ${org}::uuid
      `;
      const sub = h.stripe.subscriptions.get((await h.account(org))!.stripe_subscription_id!)!;
      sub.currentPeriodEnd = new Date(now.getTime() + 12 * 3_600_000);
      // A monthly cycle that ends in twelve hours began one month before that.
      sub.billingCycleAnchor = new Date(sub.currentPeriodEnd);
      sub.billingCycleAnchor.setUTCMonth(sub.billingCycleAnchor.getUTCMonth() - 1);
      const again = await h.write(admin, START, { organisationId: org });
      expect(again.status).toBe(200);
      const move = (await h.priceMoves(org))[0];
      expect(move?.state).toBe("scheduled");
      const phase = (await h.scheduleOf(org))!.phases[0]!;
      expect(phase.endDate.getTime()).toBeGreaterThanOrEqual(now.getTime() + 86_400_000);
      expect(noticesOf("price_move_notice")).toHaveLength(1);
    });

    it("an operator event that cannot be written stops the batch, gives the claim back and sends nothing", async () => {
      const orgs = [await starterOrg("e1"), await starterOrg("e2")];
      const { runId } = (await startRun(admin)).json() as { runId: string };
      await h.direct.unsafe(`
        create function identity.test_pm_fail_event() returns trigger
        language plpgsql security definer as $$
        begin
          if new.action = 'price_move' then raise exception 'test seam forced failure'; end if;
          return new;
        end; $$
      `);
      await h.direct.unsafe(`
        create trigger test_pm_fail_event before insert on identity.operator_events
        for each row execute function identity.test_pm_fail_event()
      `);
      const answer = await continueRun(admin, runId);
      expect(answer.status).toBe(200);
      expect(answer.json()).toMatchObject({
        processed: 0,
        stopped: true,
        progress: { remaining: 2 },
      });
      expect(h.notices.calls).toEqual([]);
      expect(h.stripe.calls).toEqual([]);
      for (const org of orgs) {
        expect((await h.priceMoves(org))[0]).toMatchObject({
          state: "queued",
          send_claimed_at: null,
        });
      }
    });

    it("cancels a run: the moves not yet noticed with no email, the rest one by one", async () => {
      const orgs: string[] = [];
      for (let i = 0; i < 30; i += 1) {
        orgs.push(await starterOrg(`x${i}`));
      }
      const { runId } = (await startRun(admin)).json() as { runId: string };
      // One call handles 25: five stay queued.
      expect((await continueRun(admin, runId)).json()).toMatchObject({
        processed: 25,
        progress: { moved: 25, remaining: 5 },
      });
      h.notices.calls = [];
      const answer = await h.write(admin, CANCEL_RUN, { runId }, "SUP-9600");
      expect(answer.status).toBe(200);
      expect(answer.json()).toMatchObject({
        runId,
        cancelled: 30,
        remaining: 0,
        progress: { cancelled: 30, moved: 0 },
      });
      expect(noticesOf("price_move_cancelled")).toHaveLength(25);
      for (const org of orgs) {
        expect((await h.priceMoves(org))[0]?.state).toBe("cancelled");
        expect(await h.scheduleOf(org)).toBeUndefined();
      }
      expect(
        (await h.events("price_move_run", admin.userId)).map((e) => e.ticket_reference),
      ).toContain("SUP-9600");
    });

    it("lists runs for the view role, and starting one needs the edit role and a passkey", async () => {
      await starterOrg("l1");
      const { runId } = (await startRun(admin)).json() as { runId: string };
      const seen = await h.post(RUNS, support.token, {});
      expect(seen.status).toBe(200);
      expect((seen.json() as { runs: { id: string }[] }).runs.some((run) => run.id === runId)).toBe(
        true,
      );
      expect(seen.text).not.toMatch(/@|SUP-|sub_|cus_/);
      const refused = await h.post(RUN, support.token, {
        action: "start",
        planKey: "starter",
        ticketReference: "SUP-9700",
        assertion: FORGED,
      });
      expect(refused.status).toBe(403);
      const noPasskey = await h.post(RUN, admin.token, { action: "start", planKey: "starter" });
      expect(noPasskey.status).toBe(400);
    });
  });
});
