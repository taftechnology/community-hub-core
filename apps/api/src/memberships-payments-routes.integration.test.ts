import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  membershipsAttentionListResponse,
  membershipsPaymentsRefundResponse,
  membershipsReadResponse,
} from "@community-hub/contracts/memberships";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import {
  createDonationsRepository,
  createLedgerRepository,
  lockMembershipPaymentIn,
  openMembershipPaymentIn,
  readMembershipPaymentsIn,
  settleReviewedMembershipPaymentIn,
  type DonorSealer,
  type LedgerEvent,
  type LedgerPaymentRead,
} from "@community-hub/giving";
import {
  createMembershipPayments,
  joinWithoutPaymentIn,
  listAttentionIn,
  markRepeatCancelledIn,
  onlinePaymentsIn,
  openJoinRequestIn,
  prepareEndIn,
  removeRequestIn,
  repeatsToCancelIn,
  requestPaymentIn,
  resolveRequestIn,
  uncancelledRepeatsIn,
  type MembershipSealer,
} from "@community-hub/membership";
import { PaymentError, type PaymentErrorCode } from "@community-hub/payments";
import { createHousehold, createPerson } from "@community-hub/people";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { sendDueMembershipCancels, createCancelMemory } from "./membership-cancel-timer.js";
import { createMemberContactResolver } from "./membership-join.js";
import { membershipsRoutes } from "./memberships-routes.js";
import { createMembershipsSealer } from "./memberships-sealer.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  kmsCalls,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type World } from "./test-support/forms-public-harness.js";

// Task 12 of the membership plan, the first half: what staff do with membership payments (finish,
// remove, refund, cancel) and the repeated cancel, over a real server, the real ledger and real
// Postgres. The provider is a double that records its calls. Everything here is synthetic.

const PORT = 18801;
const BASE = "/v1/memberships";
const NOW = CLOCK;
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(CLOCK);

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

const PAYMENT_ROUTES = [
  "/attention/list",
  "/attention/resolve",
  "/attention/remove",
  "/payments/refund",
  "/payments/cancel-repeat",
];

interface World12 {
  readonly world: World;
  readonly slug: string;
  readonly account: string;
  admin: Session;
  /** membership.manage, people.view and giving.refund. */
  treasurer: Session;
}

interface Opened {
  readonly requestId: string;
  readonly paymentId: string;
  readonly reference: string;
  readonly amountCents: number;
  readonly email: string;
}

const intentId = () => `pi_synth${newId().replaceAll("-", "").slice(-16)}`;
const eventId = () => `evt_synth_${newId().replaceAll("-", "").slice(-16)}`;
const subId = () => `sub_synth${newId().replaceAll("-", "").slice(-16)}`;

describe("membership payments, what staff do", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World12;
  let other: World12;
  let managerNoRefund: Session;
  let refundOnly: Session;
  let noContacts: Session;
  let seq = 0;
  let now = NOW;
  /** Whether the payer is matched to a contact, or held for staff. */
  let matching = true;

  const calls: { kind: "cancel" | "refund"; args: unknown[] }[] = [];
  let providerError: PaymentErrorCode | null = null;
  const fail = () => {
    if (providerError !== null) {
      throw new PaymentError(providerError);
    }
  };
  const provider = {
    async cancelRecurring(account: string, subscription: string, id: string) {
      calls.push({ kind: "cancel", args: [account, subscription, id] });
      fail();
    },
    async refund(account: string, intent: string, refundId: string, amount?: number) {
      calls.push({ kind: "refund", args: [account, intent, refundId, amount] });
      fail();
      return {
        refundId: `re_synth${refundId.slice(-12)}`,
        status: "succeeded",
        amountMinor: amount!,
      };
    },
  };
  const cancels = () => calls.filter((c) => c.kind === "cancel");
  const refunds = () => calls.filter((c) => c.kind === "refund");

  const reads = new Map<string, LedgerPaymentRead>();
  const unused = async (): Promise<never> => {
    throw new Error("never called for a membership payment");
  };
  const donorSealer: DonorSealer = { seal: unused, open: unused, index: unused };
  let sealer: MembershipSealer;

  const ledger = () => {
    const resolve = createMemberContactResolver({
      kms: () => t.kms,
      keyArn: arn(),
      now: () => now,
    });
    return createLedgerRepository({
      sql: t.app,
      now: () => now,
      sealer: donorSealer,
      provider: {
        getPayment: async (_account, intent) => reads.get(intent)!,
        refundPlatformFee: unused,
        getAccountStatus: unused,
      },
      membership: createMembershipPayments({
        sealer,
        now: () => now,
        resolveContact: async (tx, input) => (matching ? resolve(tx, input) : null),
      }),
    });
  };

  const apply = (world: World12, event: LedgerEvent) =>
    withRequest({ requestId: newId() }, () =>
      ledger().apply(
        world.world.scope,
        { eventId: eventId(), type: "synthetic.event", accountId: world.account },
        event,
      ),
    );

  const call = (route: string, session: Session | undefined, body: object, at = w) =>
    t.post(`${BASE}${route}`, { communitySlug: at.slug, ...body }, session?.accessToken);

  async function ok(route: string, body: object, session = w.treasurer, at = w) {
    const answer = await call(route, session, body, at);
    expect(answer.status, `${route} ${answer.text}`).toBe(200);
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
    return JSON.parse(answer.text);
  }

  async function refused(
    route: string,
    body: object,
    status: number,
    text: object | "",
    session = w.treasurer,
    at = w,
  ) {
    const answer = await call(route, session, body, at);
    expect(answer.status, `${route} ${answer.text}`).toBe(status);
    expect(answer.text, route).toBe(text === "" ? "" : JSON.stringify(text));
  }

  /** A fresh second factor, then the call. */
  async function fresh(session: Session) {
    await t.setFresh(session.userId, t.h.now());
  }

  async function refund(body: object, session = w.treasurer) {
    await fresh(session);
    return membershipsPaymentsRefundResponse.parse(await ok("/payments/refund", body, session));
  }

  async function contact(at: World12 = w, child = false, email?: string) {
    seq += 1;
    return t.inScope(at.world.scope, async (tx) => {
      const householdId = child
        ? (
            await createHousehold(tx, t.kms, arn(), {
              now: CLOCK,
              label: null,
              actorUserId: null,
            })
          ).householdId
        : null;
      const made = await createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: !child,
        householdId,
        dateOfBirth: child ? "2018-01-01" : null,
        givenName: "Robin",
        familyName: `Contact${seq}`,
        email: child ? null : (email ?? `robin.contact${seq}@example.com`),
        phone: child ? null : `04110000${String(seq).padStart(2, "0")}`,
        actorUserId: null,
      });
      return made.personId;
    });
  }

  async function newPlan(at: World12 = w, over: Record<string, unknown> = {}): Promise<string> {
    seq += 1;
    return (
      await ok(
        "/plans/create",
        {
          name: `Planpay ${seq}`,
          type: "annual",
          priceCents: 12000,
          partYearPrice: false,
          status: "published",
          ...over,
        },
        at.treasurer,
        at,
      )
    ).id;
  }

  /** A request opened on the website, waiting for its payment. */
  async function open(
    planId: string,
    at: World12 = w,
    over: { email?: string; startsOn?: string } = {},
  ): Promise<Opened> {
    seq += 1;
    const email = over.email ?? `payer.synth${seq}@example.com`;
    const made = await t.inScope(at.world.scope, (tx) =>
      openJoinRequestIn(
        tx,
        { sealer, now: () => now },
        {
          planId,
          startsOn: over.startsOn ?? TODAY,
          today: TODAY,
          details: {
            name: "Payer Synth",
            email,
            phone: `0412 ${String(seq).padStart(6, "0")}`,
            notes: "Paynote",
          },
        },
        ({ requestId, amountCents }) =>
          openMembershipPaymentIn(
            tx,
            at.world.scope,
            {
              requestId,
              amountCents,
              stripeEmailsOff: true,
            },
            now,
          ),
      ),
    );
    return {
      requestId: made.requestId,
      paymentId: made.payment.paymentId,
      reference: made.payment.reference,
      amountCents: made.quote.amountCents,
      email,
    };
  }

  /** The one-off payment, taking `taken` cents. */
  async function payOnce(opened: Opened, taken = opened.amountCents, at: World12 = w) {
    const intent = intentId();
    await apply(at, {
      kind: "session_completed",
      reference: opened.reference,
      mode: "payment",
      paid: true,
      amountCents: taken,
      paymentIntentId: intent,
      subscriptionId: null,
      donor: { name: null, email: null },
    });
    return intent;
  }

  /** One payment of a repeat: the first when the request is still waiting, a later one after. */
  async function invoice(
    opened: Opened,
    subscriptionId: string,
    taken = opened.amountCents,
    at = w,
  ) {
    const intent = intentId();
    reads.set(intent, {
      status: "succeeded",
      amountMinor: taken,
      reference: opened.reference,
      subscriptionId,
    });
    await apply(at, {
      kind: "payment_succeeded",
      paymentIntentId: intent,
      reference: null,
      amountCents: taken,
    });
    return intent;
  }

  /** A paid request held for staff, because its payer matched nobody. */
  async function held(at: World12 = w, planId?: string) {
    const opened = await open(planId ?? (await newPlan(at)), at);
    matching = false;
    const intent = await payOnce(opened, opened.amountCents, at);
    matching = true;
    return { ...opened, intent };
  }

  /** A member who joined online and pays monthly. */
  // One monthly plan a community: it may only have so many.
  const monthly = new Map<string, string>();

  async function repeating(at: World12 = w) {
    const planId =
      monthly.get(at.slug) ?? (await newPlan(at, { type: "monthly", priceCents: 1500 }));
    monthly.set(at.slug, planId);
    const opened = await open(planId, at);
    const subscriptionId = subId();
    const intent = await invoice(opened, subscriptionId, opened.amountCents, at);
    const row = await requestRow(opened.requestId);
    expect(row.state).toBe("done");
    return { ...opened, planId, subscriptionId, intent, membershipId: row.membership_id! };
  }

  /** A request from the form without online payment, held because its payer matched nobody. */
  async function unpaid(planId: string, at: World12 = w) {
    seq += 1;
    const email = `form.synth${seq}@example.com`;
    await t.inScope(at.world.scope, (tx) =>
      joinWithoutPaymentIn(
        tx,
        { sealer, now: () => now, resolveContact: async () => null },
        at.world.scope,
        {
          planId,
          startsOn: TODAY,
          today: TODAY,
          details: {
            name: "Payer Synth",
            email,
            phone: `0413 ${String(seq).padStart(6, "0")}`,
            notes: "Formnote",
          },
        },
      ),
    );
    let cursor: string | undefined;
    do {
      const page = await attention(at, cursor);
      const found = page.requests.find((r) => r.email === email);
      if (found !== undefined) {
        return found;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    throw new Error("the form's request is not listed");
  }

  async function requestRow(id: string) {
    const [row] = await t.direct<
      {
        state: string;
        attention_reason: string | null;
        membership_id: string | null;
        term_id: string | null;
        invoice_number: number | null;
        phone: Buffer | null;
        notes: Buffer | null;
        receipt_status: string | null;
        amount_cents: number;
        payment_id: string | null;
      }[]
    >`select * from app.membership_payments where id = ${id}`;
    return row!;
  }

  async function paymentRow(id: string) {
    const [row] = await t.direct<
      {
        status: string;
        review_reason: string | null;
        amount_cents: number;
        refunded_cents: number;
      }[]
    >`select status, review_reason, amount_cents, refunded_cents from app.payments where id = ${id}`;
    return row!;
  }

  const repeatRows = (subscriptionId: string) => t.direct<
    {
      id: string;
      membership_id: string | null;
      status: string;
      marked: boolean;
      cancelled: boolean;
    }[]
  >`
    select id::text as id, membership_id::text as membership_id, status,
      cancel_requested_at is not null as marked, cancelled_at is not null as cancelled
    from app.membership_subscriptions where provider_subscription_id = ${subscriptionId}
  `;

  const termsOf = (membershipId: string) => t.direct<
    { id: string; starts_on: string; ends_on: string; amount_cents: number }[]
  >`
    select id::text as id, starts_on::text as starts_on, ends_on::text as ends_on, amount_cents
    from app.membership_terms where membership_id = ${membershipId} order by starts_on
  `;

  const membershipsOf = (personId: string) => t.direct<{ id: string; status: string }[]>`
    select id::text as id, status from app.memberships where person_id = ${personId}
  `;

  async function attention(at: World12 = w, cursor?: string) {
    return membershipsAttentionListResponse.parse(
      await ok("/attention/list", cursor === undefined ? {} : { cursor }, at.treasurer, at),
    );
  }

  async function listed(requestId: string) {
    let cursor: string | undefined;
    do {
      const page = await attention(w, cursor);
      const found = page.requests.find((r) => r.id === requestId);
      if (found !== undefined) {
        return found;
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return undefined;
  }

  const read = async (id: string) =>
    membershipsReadResponse.parse(await ok("/read", { id })).membership;

  const resolve = (id: string, personId: string) => ok("/attention/resolve", { id, personId });

  const sweep = (memory = createCancelMemory(), log: unknown[] = []) =>
    sendDueMembershipCancels(
      {
        checkout: (async (role: string, run: (sql: never) => Promise<unknown>) =>
          run((role === "app" ? t.app : t.platform) as never)) as never,
        now: () => now,
        provider,
        log: (message, fields) => {
          log.push({ message, fields });
        },
      },
      memory,
    );

  async function newWorld12(label: string): Promise<World12> {
    const world = await t.h.newWorld(label);
    const planKey = `synth_pay_plan_${world.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.membership", limit: null },
        { key: "module.giving", limit: null },
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(t.platform, { organisationId: world.scope.orgId, planKey, now: CLOCK });
    const account = `acct_synth${world.scope.orgId.slice(-12)}`;
    await t.direct`
      insert into app.giving_settings (org_id, community_id, provider_account_id, account_status)
      values (${world.scope.orgId}, ${world.scope.communityId}, ${account}, 'ready')
    `;
    const admin = await t.owner(world.scope);
    const treasurer = await t.withRole(world.scope, admin, `treasurer-${label}`, {
      permissions: ["membership.manage", "people.view", "giving.refund"],
    });
    return { world, slug: await t.slugOf(world.scope), account, admin, treasurer };
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      membershipsRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        sealer: createMembershipsSealer({ kms: () => t.kms, keyArn: arn() }),
        provider,
        testEmail: {
          mail: undefined,
          brake: { holds: async () => false, sent: () => undefined },
          readEmails: async () => new Map(),
          limiter: (sql) => createFormsRateLimiter({ sql: sql as never, now: () => CLOCK }),
        },
      }),
    );
    await t.start();
    sealer = createMembershipsSealer({ kms: () => t.kms, keyArn: arn() });
    w = await newWorld12("pay");
    other = await newWorld12("payother");
    managerNoRefund = await t.withRole(w.world.scope, w.admin, "norefund", {
      permissions: ["membership.manage", "people.view"],
    });
    refundOnly = await t.withRole(w.world.scope, w.admin, "refundonly", {
      permissions: ["giving.refund", "people.view"],
    });
    noContacts = await t.withRole(w.world.scope, w.admin, "nocontacts", {
      permissions: ["membership.manage", "giving.refund"],
    });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  beforeEach(() => {
    calls.length = 0;
    providerError = null;
    matching = true;
    now = NOW;
  });

  // ---- The list ----------------------------------------------------------------------------

  describe("Needs attention", () => {
    it("lists held requests oldest first, with what was paid, and costs no key when empty", async () => {
      const empty = await newWorld12("payempty");
      t.resetKms();
      const none = await attention(empty);
      expect(none).toMatchObject({ requests: [], total: 0, nextCursor: null });
      const emptyCost = kmsCalls.decrypt;
      const opened = await held();
      const later = await held();
      const page = await attention();
      const ids = page.requests.map((r) => r.id);
      expect(ids.indexOf(opened.requestId)).toBeLessThan(ids.indexOf(later.requestId));
      expect(page.total).toBeGreaterThanOrEqual(2);
      expect(await listed(opened.requestId)).toEqual({
        id: opened.requestId,
        name: "Payer Synth",
        email: opened.email,
        phone: expect.stringMatching(/^0412 /),
        planName: expect.stringMatching(/^Planpay/),
        planType: "annual",
        startsOn: TODAY,
        endsOn: expect.any(String),
        amountCents: 12000,
        takenCents: 12000,
        paidAt: NOW.toISOString(),
        refundedCents: 0,
        reason: "no_single_contact",
        repeats: false,
        canRefund: true,
        canFinish: true,
        canRemove: false,
      });
      t.resetKms();
      await attention(empty);
      expect(kmsCalls.decrypt).toBe(emptyCost);
    });

    it("pages 50 at a time, oldest first", async () => {
      const at = await newWorld12("paypage");
      const planId = await newPlan(at);
      const ids: string[] = [];
      for (let n = 0; n < 51; n += 1) {
        ids.push((await held(at, planId)).requestId);
      }
      const first = await attention(at);
      const second = await attention(at, first.nextCursor!);
      expect([first.total, first.requests.length, second.requests.length]).toEqual([51, 50, 1]);
      expect(second.nextCursor).toBeNull();
      expect([...first.requests, ...second.requests].map((r) => r.id)).toEqual(ids);
    });

    it("says a contact cannot be matched and never why", async () => {
      const personId = await contact(w, false, "hidden.payer@example.com");
      await t.direct.begin(async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${personId}`;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
      const opened = await open(await newPlan(), w, { email: "hidden.payer@example.com" });
      await payOnce(opened);
      expect(await listed(opened.requestId)).toMatchObject({ reason: "no_single_contact" });
      expect(JSON.stringify(await attention())).not.toMatch(/deleted|child|minor/i);
    });
  });

  // ---- Who may ------------------------------------------------------------------------------

  describe("who may", () => {
    it("needs membership.manage on every route", async () => {
      const bodies: Record<string, object> = {
        "/attention/list": {},
        "/attention/resolve": { id: newId(), personId: newId() },
        "/attention/remove": { id: newId() },
        "/payments/refund": { id: newId() },
        "/payments/cancel-repeat": { id: newId() },
      };
      for (const route of PAYMENT_ROUTES) {
        await fresh(refundOnly);
        await refused(route, bodies[route]!, 403, "", refundOnly);
        expect((await call(route, undefined, bodies[route]!)).status, route).toBe(401);
        expect((await call(route, other.admin, bodies[route]!)).status, route).toBe(403);
        expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
      }
      expect(calls).toEqual([]);
    });

    it("needs people.view to finish a request, and giving.refund to refund", async () => {
      const request = await held();
      const personId = await contact();
      await refused("/attention/resolve", { id: request.requestId, personId }, 403, "", noContacts);
      await fresh(managerNoRefund);
      await refused("/payments/refund", { id: request.requestId }, 403, "", managerNoRefund);
      expect(calls).toEqual([]);
      expect((await requestRow(request.requestId)).state).toBe("attention");
    });

    it("needs a fresh second factor to refund and to cancel, and spends it", async () => {
      const request = await held();
      const member = await repeating();
      for (const [route, body] of [
        ["/payments/refund", { id: request.requestId, amountCents: 100 }],
        ["/payments/cancel-repeat", { id: member.membershipId }],
      ] as const) {
        await t.setFresh(w.treasurer.userId, null);
        await refused(route, body, 403, { error: "fresh_required" });
        expect(calls).toEqual([]);
        await fresh(w.treasurer);
        await ok(route, body);
        expect(await t.freshAt(w.treasurer.userId), route).toBeNull();
        calls.length = 0;
      }
    });

    it("answers 404 for another community's ids, and changes nothing", async () => {
      const request = await held(other);
      const theirs = await repeating(other);
      const mine = await contact();
      await refused("/attention/resolve", { id: request.requestId, personId: mine }, 404, "");
      await refused("/attention/remove", { id: request.requestId }, 404, "");
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: request.requestId }, 404, "");
      await fresh(w.treasurer);
      await refused("/payments/cancel-repeat", { id: theirs.membershipId }, 404, "");
      expect(calls).toEqual([]);
      expect(await listed(request.requestId)).toBeUndefined();
      expect((await requestRow(request.requestId)).state).toBe("attention");
      const theirContact = await contact(other);
      const own = await held();
      await refused("/attention/resolve", { id: own.requestId, personId: theirContact }, 409, {
        code: "contact_gone",
      });
    });

    it("lets a read-only community read and not write, and a suspended one neither refund", async () => {
      const at = await newWorld12("payro");
      const request = await held(at);
      await t.platform`
        update platform.billing_accounts set stripe_status = 'canceled'
        where organisation_id = ${at.world.scope.orgId}::uuid
      `;
      expect((await attention(at)).requests.map((r) => r.id)).toEqual([request.requestId]);
      for (const suspended of [false, true]) {
        if (suspended) {
          await suspendCommunity(t.platform as never, {
            communityId: at.world.scope.communityId,
            operatorUserId: newId(),
            reason: "other",
            now: CLOCK,
          });
        }
        await fresh(at.treasurer);
        expect(
          (await call("/payments/refund", at.treasurer, { id: request.requestId }, at)).status,
        ).not.toBe(200);
        expect(
          (await call("/attention/remove", at.treasurer, { id: request.requestId }, at)).status,
        ).not.toBe(200);
      }
      expect(calls).toEqual([]);
      expect((await requestRow(request.requestId)).state).toBe("attention");
    });
  });

  describe("naming the community in every query", () => {
    it.each([
      ["another organisation's community", false],
      ["another community of the same organisation", true],
    ])("finds and changes nothing of %s, with row-level security bypassed", async (_n, sameOrg) => {
      const theirs = await held(other);
      const theirMember = await repeating(other);
      await t.direct`
        update app.membership_subscriptions set cancel_requested_at = now()
        where provider_subscription_id = ${theirMember.subscriptionId}
      `;
      const [repeat] = await repeatRows(theirMember.subscriptionId);
      const before = [await requestRow(theirs.requestId), await paymentRow(theirs.paymentId)];
      const personId = await contact();
      const actor = { actorUserId: newId(), now: NOW };
      // In their organisation, only the community tells the rows apart.
      const scope = sameOrg
        ? { orgId: other.world.scope.orgId, communityId: w.world.scope.communityId }
        : w.world.scope;
      /** The work, as this community, on a connection that row-level security does not bind. */
      const bypassed = <T>(work: (tx: never) => Promise<T>) =>
        withRequest({ requestId: newId() }, () =>
          t.direct.begin(async (tx) => {
            await tx`select set_config('app.org_id', ${scope.orgId}, true), set_config('app.community_id', ${scope.communityId}, true)`;
            return work(tx as never);
          }),
        ) as Promise<T>;

      const listedIds = (
        await bypassed((tx) => listAttentionIn(tx, { sealer }, scope, {}))
      ).requests.map((r) => r.id);
      expect(listedIds).not.toContain(theirs.requestId);
      expect(
        await bypassed((tx) => readMembershipPaymentsIn(tx, scope, [theirs.paymentId])),
      ).toEqual(new Map());
      expect(
        await bypassed((tx) => lockMembershipPaymentIn(tx, scope, theirs.paymentId)),
      ).toBeUndefined();
      await bypassed((tx) => settleReviewedMembershipPaymentIn(tx, scope, theirs.paymentId));
      for (const work of [
        (tx: never) =>
          resolveRequestIn(tx, { sealer }, scope, {
            ...actor,
            today: TODAY,
            timeZone: "Australia/Sydney",
            id: theirs.requestId,
            personId,
          }),
        (tx: never) => removeRequestIn(tx, scope, { ...actor, id: theirs.requestId }),
        (tx: never) => requestPaymentIn(tx, theirs.requestId),
        (tx: never) => repeatsToCancelIn(tx, theirMember.membershipId),
        (tx: never) =>
          prepareEndIn(tx, { id: theirMember.membershipId, today: TODAY, end: "delete" }),
      ]) {
        await expect(bypassed(work as never)).rejects.toMatchObject({ code: "not_found" });
      }
      expect(await bypassed((tx) => uncancelledRepeatsIn(tx, { asked: true }))).not.toContainEqual(
        expect.objectContaining({ id: repeat!.id }),
      );
      await bypassed((tx) =>
        markRepeatCancelledIn(tx, { id: repeat!.id, actorUserId: null, now: NOW }),
      );
      const online = await bypassed((tx) => onlinePaymentsIn(tx, scope, theirMember.membershipId));
      expect([online.terms.size, online.repeat]).toEqual([0, null]);
      expect([await requestRow(theirs.requestId), await paymentRow(theirs.paymentId)]).toEqual(
        before,
      );
      expect(await repeatRows(theirMember.subscriptionId)).toMatchObject([{ cancelled: false }]);
    });
  });

  // ---- Refunds -----------------------------------------------------------------------------

  describe("a refund", () => {
    it("takes a part, then the rest, and never more, without touching the term", async () => {
      const member = await repeating();
      const before = await termsOf(member.membershipId);
      expect(await refund({ id: member.requestId, amountCents: 500 })).toEqual({
        refundedCents: 500,
        status: "partly_refunded",
      });
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: member.requestId, amountCents: 1001 }, 409, {
        error: "amount_too_large",
      });
      expect(await refund({ id: member.requestId })).toEqual({
        refundedCents: 1500,
        status: "refunded",
      });
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: member.requestId }, 409, {
        error: "already_refunded",
      });
      expect(refunds().map((c) => c.args[3])).toEqual([500, 1000]);
      expect(await termsOf(member.membershipId)).toEqual(before);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([{ marked: false }]);
      expect(cancels()).toEqual([]);
    });

    it("finishes a held request refunded whole, linked to nobody, and stops its repeat", async () => {
      const planId = await newPlan(w, { type: "monthly", priceCents: 1500 });
      const opened = await open(planId);
      const subscriptionId = subId();
      matching = false;
      await invoice(opened, subscriptionId);
      matching = true;
      await refund({ id: opened.requestId, amountCents: 500 });
      expect((await requestRow(opened.requestId)).state).toBe("attention");
      expect(await repeatRows(subscriptionId)).toMatchObject([{ marked: false }]);
      await refund({ id: opened.requestId });
      expect(await requestRow(opened.requestId)).toMatchObject({
        state: "done",
        attention_reason: null,
        membership_id: null,
        term_id: null,
        phone: null,
        notes: null,
        receipt_status: null,
      });
      expect(await repeatRows(subscriptionId)).toMatchObject([
        { membership_id: null, marked: true },
      ]);
    });

    it("keeps one pending refund through a failure, and reuses its key", async () => {
      const request = await held();
      providerError = "provider_unavailable";
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: request.requestId }, 502, {
        error: "provider_unavailable",
      });
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: request.requestId, amountCents: 100 }, 409, {
        error: "refund_pending",
      });
      providerError = null;
      await refund({ id: request.requestId });
      expect(refunds().map((c) => c.args[2])).toEqual([
        refunds()[0]!.args[2],
        refunds()[0]!.args[2],
      ]);
      expect((await paymentRow(request.paymentId)).refunded_cents).toBe(12000);
    });

    it("sends one refund of two asked at once, or the same one twice", async () => {
      const request = await held();
      const second = await t.withRole(w.world.scope, w.admin, "second", {
        permissions: ["membership.manage", "giving.refund"],
      });
      await fresh(w.treasurer);
      const answers = await Promise.all(
        [w.treasurer, second].map((session) =>
          call("/payments/refund", session, { id: request.requestId }),
        ),
      );
      expect(answers.map((a) => a.status).filter((s) => s === 200).length).toBeGreaterThan(0);
      expect(new Set(refunds().map((c) => c.args[2])).size).toBe(1);
      expect((await paymentRow(request.paymentId)).refunded_cents).toBe(12000);
    });

    it("refunds what was taken when it differs from the price", async () => {
      const opened = await open(await newPlan());
      await payOnce(opened, 4000);
      expect(await listed(opened.requestId)).toMatchObject({
        reason: "amount_differs",
        amountCents: 12000,
        takenCents: 4000,
        canRefund: true,
        canFinish: true,
      });
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: opened.requestId, amountCents: 4001 }, 409, {
        error: "amount_too_large",
      });
      expect(await refund({ id: opened.requestId })).toEqual({
        refundedCents: 4000,
        status: "refunded",
      });
    });

    it("leaves a payment of an unknown amount to Stripe", async () => {
      const opened = await open(await newPlan());
      await payOnce(opened, 50);
      expect(await listed(opened.requestId)).toMatchObject({
        takenCents: null,
        paidAt: null,
        canRefund: false,
        canFinish: false,
        canRemove: false,
      });
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: opened.requestId }, 409, { error: "not_refundable" });
      await refused("/attention/remove", { id: opened.requestId }, 409, { code: "conflict" });
      await refused(
        "/attention/resolve",
        { id: opened.requestId, personId: await contact() },
        409,
        { code: "conflict" },
      );
      expect(calls).toEqual([]);
    });

    it("refunds no gift through a membership, and no membership through a gift", async () => {
      const gift = newId();
      await t.direct`
        insert into app.payments (org_id, community_id, id, reference, purpose, purpose_id,
          amount_cents, currency, provider, provider_account_id, payment_intent_id, status,
          created_at, settled_at)
        values (${w.world.scope.orgId}, ${w.world.scope.communityId}, ${gift},
          ${`gift${gift.slice(-12)}`}, 'donation', ${newId()}, 5000, 'aud', 'givingjar',
          ${w.account}, ${intentId()}, 'paid', now(), now())
      `;
      await fresh(w.treasurer);
      await refused("/payments/refund", { id: gift }, 404, "");
      const member = await repeating();
      const donations = createDonationsRepository({
        sql: t.app,
        now: () => now,
        sealer: donorSealer,
        provider,
      });
      await expect(
        withRequest({ requestId: newId() }, () =>
          donations.refund(w.world.scope, {
            donationId: member.requestId,
            amountCents: 100,
            requestedBy: newId(),
          }),
        ),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(calls).toEqual([]);
    });
  });

  // ---- Finishing by hand -------------------------------------------------------------------

  describe("finishing a request by hand", () => {
    it("makes a new member as a first payment does", async () => {
      const opened = await open(await newPlan());
      await payOnce(opened, 4000);
      const personId = await contact();
      expect(await resolve(opened.requestId, personId)).toEqual({ finished: true });
      const [membership] = await membershipsOf(personId);
      expect(membership!.status).toBe("active");
      expect(await termsOf(membership!.id)).toMatchObject([
        { starts_on: TODAY, amount_cents: 4000 },
      ]);
      expect(await requestRow(opened.requestId)).toMatchObject({
        state: "done",
        attention_reason: null,
        membership_id: membership!.id,
        phone: null,
        notes: null,
        receipt_status: "pending",
        amount_cents: 12000,
        invoice_number: expect.any(Number),
      });
      expect(await paymentRow(opened.paymentId)).toMatchObject({
        status: "paid",
        review_reason: null,
        amount_cents: 4000,
      });
      const emails = await t.direct`
        select kind from app.membership_emails where membership_id = ${membership!.id}
      `;
      expect(emails.map((e) => e.kind)).toEqual(["welcome"]);
      const activity = await t.direct`
        select kind from app.person_activity where person_id = ${personId} and kind like 'membership%'
      `;
      expect(activity.map((a) => a.kind)).toEqual(["membership_added"]);
      const audits = await t.auditRows(w.world.scope.orgId, "membership.request.finished");
      expect(audits.at(-1)).toMatchObject({
        actor_id: w.treasurer.userId,
        target_ids: [opened.requestId, membership!.id],
      });
      expect(audits.at(-1)!.text).not.toMatch(/Synth|example\.com|0412|4000/);
      await refused("/attention/resolve", { id: opened.requestId, personId }, 409, {
        code: "conflict",
      });
      expect((await read(membership!.id)).terms[0]!.payment).toEqual({
        requestId: opened.requestId,
        paidAt: NOW.toISOString(),
        takenCents: 4000,
        refundedCents: 0,
        disputed: false,
        refundableCents: 4000,
        receiptStatus: "pending",
      });
    });

    it("answers the same for a child, a deleted and an unknown contact", async () => {
      const request = await held();
      const deleted = await contact();
      await t.direct`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${deleted}`;
      for (const personId of [await contact(w, true), deleted, newId()]) {
        await refused("/attention/resolve", { id: request.requestId, personId }, 409, {
          code: "contact_gone",
        });
      }
      expect((await requestRow(request.requestId)).state).toBe("attention");
    });

    async function memberOf(planId: string, over: Record<string, unknown> = {}) {
      const personId = await contact();
      const made = await ok("/create", {
        personId,
        planId,
        startsOn: TODAY,
        status: "active",
        ...over,
      });
      return { personId, id: made.id as string };
    }

    it("adds the term following the last one, to an Active and to an Inactive member", async () => {
      for (const status of ["active", "inactive"]) {
        const planId = await newPlan();
        const member = await memberOf(planId);
        if (status === "inactive") {
          await ok("/status", { id: member.id, status: "inactive" });
        }
        const request = await held(w, planId);
        await resolve(request.requestId, member.personId);
        const terms = await termsOf(member.id);
        expect(terms).toHaveLength(2);
        expect(terms[1]!.starts_on > terms[0]!.ends_on).toBe(true);
        expect(await membershipsOf(member.personId)).toEqual([{ id: member.id, status: "active" }]);
        const activity = await t.direct`
          select kind from app.person_activity where person_id = ${member.personId}
            and kind = 'membership_renewed'
        `;
        expect(activity).toHaveLength(1);
      }
    });

    it("adds the term on its own dates to an Expired member", async () => {
      const planId = await newPlan();
      const member = await memberOf(planId, { startsOn: "2024-01-01" });
      const request = await held(w, planId);
      await resolve(request.requestId, member.personId);
      expect((await termsOf(member.id))[1]).toMatchObject({ starts_on: TODAY });
    });

    it("refuses a Pending member, a term not started and a part-year overlap", async () => {
      const planId = await newPlan();
      const pending = await memberOf(planId, { status: "pending" });
      const ahead = await memberOf(planId, { startsOn: "2027-03-01" });
      const request = await held(w, planId);
      await refused(
        "/attention/resolve",
        { id: request.requestId, personId: pending.personId },
        409,
        { code: "invalid_status" },
      );
      await refused(
        "/attention/resolve",
        { id: request.requestId, personId: ahead.personId },
        409,
        {
          code: "term_not_started",
        },
      );
      const partPlan = await newPlan(w, { partYearPrice: true, termStartMonth: 7 });
      const full = await memberOf(partPlan);
      const part = await held(w, partPlan);
      await refused("/attention/resolve", { id: part.requestId, personId: full.personId }, 409, {
        code: "overlaps_term",
      });
      for (const id of [request.requestId, part.requestId]) {
        expect((await requestRow(id)).state).toBe("attention");
      }
    });

    it("lets one of two staff finish it", async () => {
      const request = await held();
      const people = [await contact(), await contact()];
      const second = await t.withRole(w.world.scope, w.admin, "resolver", {
        permissions: ["membership.manage", "people.view"],
      });
      const answers = await Promise.all(
        [w.treasurer, second].map((session, index) =>
          call("/attention/resolve", session, {
            id: request.requestId,
            personId: people[index]!,
          }),
        ),
      );
      expect(answers.map((a) => a.status).sort()).toEqual([200, 409]);
      const made = (await membershipsOf(people[0]!)).concat(await membershipsOf(people[1]!));
      expect(made).toHaveLength(1);
    });

    it("refuses a request refunded whole in Stripe, which staff can then remove", async () => {
      const request = await held();
      await apply(w, {
        kind: "charge_refunded",
        paymentIntentId: request.intent,
        refundedCents: 12000,
      });
      expect(await listed(request.requestId)).toMatchObject({
        refundedCents: 12000,
        canRefund: false,
        canFinish: false,
        canRemove: true,
      });
      await refused(
        "/attention/resolve",
        { id: request.requestId, personId: await contact() },
        409,
        { code: "conflict" },
      );
      expect(await ok("/attention/remove", { id: request.requestId })).toEqual({ removed: true });
      expect(await requestRow(request.requestId)).toMatchObject({
        state: "done",
        membership_id: null,
        phone: null,
        notes: null,
        receipt_status: null,
      });
      expect((await paymentRow(request.paymentId)).refunded_cents).toBe(12000);
      expect(await listed(request.requestId)).toBeUndefined();
    });

    it("refuses to remove while money is held, and deletes one with no payment", async () => {
      const request = await held();
      await refused("/attention/remove", { id: request.requestId }, 409, { code: "conflict" });
      const form = await unpaid(await newPlan());
      expect(form).toMatchObject({ takenCents: 0, canRefund: false, canRemove: true });
      await ok("/attention/remove", { id: form.id });
      expect(await requestRow(form.id)).toBeUndefined();
    });

    it("keeps a later payment's repeat when a member has it", async () => {
      const member = await repeating();
      const intent = await invoice(member, member.subscriptionId, 1600);
      const later = (await attention()).requests.filter((r) => r.takenCents === 1600).at(-1)!;
      await apply(w, { kind: "charge_refunded", paymentIntentId: intent, refundedCents: 1600 });
      await ok("/attention/remove", { id: later.id });
      expect(await repeatRows(member.subscriptionId)).toMatchObject([
        { membership_id: member.membershipId, status: "active", marked: false },
      ]);
    });

    it("links the repeat and places its later payments in order", async () => {
      const planId = await newPlan(w, { type: "monthly", priceCents: 1500 });
      const opened = await open(planId);
      const subscriptionId = subId();
      matching = false;
      await invoice(opened, subscriptionId);
      matching = true;
      await invoice(opened, subscriptionId);
      await invoice(opened, subscriptionId);
      const [repeat] = await repeatRows(subscriptionId);
      const later = async () =>
        t.direct<{ state: string }[]>`
          select state from app.membership_payments where subscription_id = ${repeat!.id}
          order by created_at, id
        `;
      expect((await later()).map((r) => r.state)).toEqual(["attention", "attention", "attention"]);
      const personId = await contact();
      await resolve(opened.requestId, personId);
      const [membership] = await membershipsOf(personId);
      expect((await later()).map((r) => r.state)).toEqual(["done", "done", "done"]);
      const terms = await termsOf(membership!.id);
      expect(terms).toHaveLength(3);
      expect(terms.map((term) => term.amount_cents)).toEqual([1500, 1500, 1500]);
      expect(terms[1]!.starts_on > terms[0]!.ends_on).toBe(true);
      expect(terms[2]!.starts_on > terms[1]!.ends_on).toBe(true);
      expect(await repeatRows(subscriptionId)).toMatchObject([
        { membership_id: membership!.id, marked: false },
      ]);
      await invoice(opened, subscriptionId);
      expect(await termsOf(membership!.id)).toHaveLength(4);
    });

    it("marks a second repeat of a member who has one", async () => {
      const member = await repeating();
      const personId = (
        await t.direct<{ person_id: string }[]>`
          select person_id::text as person_id from app.memberships where id = ${member.membershipId}
        `
      )[0]!.person_id;
      const opened = await open(member.planId);
      const subscriptionId = subId();
      matching = false;
      await invoice(opened, subscriptionId);
      matching = true;
      await resolve(opened.requestId, personId);
      expect(await repeatRows(subscriptionId)).toMatchObject([
        { membership_id: member.membershipId, marked: true },
      ]);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([{ marked: false }]);
    });

    it("loses no later payment that arrives while it is finished", async () => {
      const planId = await newPlan(w, { type: "monthly", priceCents: 1500 });
      const opened = await open(planId);
      const subscriptionId = subId();
      matching = false;
      await invoice(opened, subscriptionId);
      matching = true;
      const personId = await contact();
      await Promise.all([resolve(opened.requestId, personId), invoice(opened, subscriptionId)]);
      const [membership] = await membershipsOf(personId);
      expect(await termsOf(membership!.id)).toHaveLength(2);
    });
  });

  describe("finishing a request that was never to be paid", () => {
    const emailsOf = (membershipId: string) => t.direct`
      select kind from app.membership_emails where membership_id = ${membershipId}
    `;

    it("makes a Pending member with the request's dates, price and notes", async () => {
      const form = await unpaid(await newPlan());
      expect(form).toMatchObject({ reason: "no_single_contact", canFinish: true });
      const personId = await contact();
      expect(await resolve(form.id, personId)).toEqual({ finished: true });
      const [membership] = await membershipsOf(personId);
      expect(membership!.status).toBe("pending");
      expect(await termsOf(membership!.id)).toMatchObject([
        { starts_on: form.startsOn, ends_on: form.endsOn, amount_cents: 12000 },
      ]);
      expect((await read(membership!.id)).notes).toBe("Formnote");
      expect(await emailsOf(membership!.id)).toEqual([]);
      expect(await requestRow(form.id)).toBeUndefined();
      const audits = await t.auditRows(w.world.scope.orgId, "membership.request.finished");
      expect(audits.at(-1)).toMatchObject({
        actor_id: w.treasurer.userId,
        target_ids: [form.id, membership!.id],
      });
      await refused("/attention/resolve", { id: form.id, personId }, 404, "");
    });

    it.each(["pending", "active", "expired"])(
      "refuses a contact with a membership of the plan that is %s",
      async (status) => {
        const planId = await newPlan();
        const form = await unpaid(planId);
        const personId = await contact();
        await ok("/create", {
          personId,
          planId,
          startsOn: status === "expired" ? "2024-01-01" : TODAY,
          status: status === "pending" ? "pending" : "active",
        });
        await refused("/attention/resolve", { id: form.id, personId }, 409, {
          code: "already_member",
        });
        expect(await membershipsOf(personId)).toHaveLength(1);
        expect((await requestRow(form.id)).state).toBe("attention");
      },
    );

    it("makes a second membership for a contact whose only one is Inactive", async () => {
      const planId = await newPlan();
      const form = await unpaid(planId);
      const personId = await contact();
      const made = await ok("/create", { personId, planId, startsOn: TODAY, status: "active" });
      await ok("/status", { id: made.id, status: "inactive" });
      await resolve(form.id, personId);
      expect((await membershipsOf(personId)).map((m) => m.status).sort()).toEqual([
        "inactive",
        "pending",
      ]);
    });

    it("lets one of two staff finish it", async () => {
      const form = await unpaid(await newPlan());
      const people = [await contact(), await contact()];
      const second = await t.withRole(w.world.scope, w.admin, "formresolver", {
        permissions: ["membership.manage", "people.view"],
      });
      const answers = await Promise.all(
        [w.treasurer, second].map((session, index) =>
          call("/attention/resolve", session, { id: form.id, personId: people[index]! }),
        ),
      );
      expect(answers.map((a) => a.status).sort()).toEqual([200, 404]);
      const made = (await membershipsOf(people[0]!)).concat(await membershipsOf(people[1]!));
      expect(made).toHaveLength(1);
    });

    it("answers the same for a child, a deleted and an unknown contact", async () => {
      const form = await unpaid(await newPlan());
      const deleted = await contact();
      await t.direct`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${deleted}`;
      for (const personId of [await contact(w, true), deleted, newId()]) {
        await refused("/attention/resolve", { id: form.id, personId }, 409, {
          code: "contact_gone",
        });
      }
      expect((await requestRow(form.id)).state).toBe("attention");
    });
  });

  // ---- Cancelling --------------------------------------------------------------------------

  describe("cancelling a repeating payment", () => {
    async function personOf(membershipId: string) {
      const [row] = await t.direct<{ person_id: string }[]>`
        select person_id::text as person_id from app.memberships where id = ${membershipId}
      `;
      return row!.person_id;
    }

    /** One call, naming the account, the subscription and core's own id, and no person. */
    async function calledOnce(subscriptionId: string) {
      const [repeat] = await t.direct<{ id: string }[]>`
        select id::text as id from app.membership_subscriptions
        where provider_subscription_id = ${subscriptionId}
      `;
      expect(cancels().filter((c) => c.args[1] === subscriptionId)).toEqual([
        { kind: "cancel", args: [w.account, subscriptionId, repeat!.id] },
      ]);
    }

    const ways: [string, (id: string) => Promise<unknown>][] = [
      [
        "staff",
        async (id) => {
          await fresh(w.treasurer);
          return call("/payments/cancel-repeat", w.treasurer, { id });
        },
      ],
      ["Make inactive", (id) => call("/status", w.treasurer, { id, status: "inactive" })],
      ["Delete", (id) => call("/delete", w.treasurer, { id })],
    ];

    it.each(ways)("by %s asks the provider once, then writes", async (_name, way) => {
      const member = await repeating();
      const answer = (await way(member.membershipId)) as { status: number };
      expect(answer.status).toBe(200);
      await calledOnce(member.subscriptionId);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([
        { status: "cancelled", cancelled: true },
      ]);
      await sweep();
      await calledOnce(member.subscriptionId);
    });

    it.each(ways)("by %s changes nothing when the provider fails", async (_name, way) => {
      const member = await repeating();
      providerError = "provider_unavailable";
      const answer = (await way(member.membershipId)) as { status: number; text: string };
      expect([answer.status, answer.text]).toEqual([502, '{"error":"provider_unavailable"}']);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([
        { membership_id: member.membershipId, status: "active", marked: false },
      ]);
      expect((await read(member.membershipId)).status).toBe("active");
    });

    it("answers as done for one already cancelled", async () => {
      const member = await repeating();
      await fresh(w.treasurer);
      await ok("/payments/cancel-repeat", { id: member.membershipId });
      await fresh(w.treasurer);
      await ok("/payments/cancel-repeat", { id: member.membershipId });
      expect(cancels()).toHaveLength(1);
      expect((await read(member.membershipId)).repeat).toMatchObject({
        amountCents: 1500,
        status: "cancelled",
        cancelPending: false,
      });
    });

    /** The provider's own event that the subscription is gone. */
    const gone = (subscriptionId: string) =>
      apply(w, { kind: "subscription_deleted", subscriptionId, reference: null });

    it.each(ways)(
      "by %s takes not_found as a failure, until the provider's event confirms it",
      async (_name, way) => {
        const member = await repeating();
        providerError = "not_found";
        const answer = (await way(member.membershipId)) as { status: number; text: string };
        expect([answer.status, answer.text]).toEqual([502, '{"error":"provider_unavailable"}']);
        expect(await repeatRows(member.subscriptionId)).toMatchObject([
          { membership_id: member.membershipId, status: "active", cancelled: false },
        ]);
        expect((await read(member.membershipId)).status).toBe("active");
        await gone(member.subscriptionId);
        expect(await repeatRows(member.subscriptionId)).toMatchObject([
          { status: "cancelled", cancelled: true },
        ]);
        calls.length = 0;
        expect(((await way(member.membershipId)) as { status: number }).status).toBe(200);
        expect(cancels()).toEqual([]);
      },
    );

    it("by the timer keeps asking after not_found, until the event confirms it", async () => {
      const member = await repeating();
      await t.direct`
        update app.membership_subscriptions set cancel_requested_at = now()
        where provider_subscription_id = ${member.subscriptionId}
      `;
      const memory = createCancelMemory();
      const mine = () => cancels().filter((c) => c.args[1] === member.subscriptionId).length;
      providerError = "not_found";
      await sweep(memory);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([{ cancelled: false }]);
      now = new Date(NOW.getTime() + 15 * 60_000);
      await sweep(memory);
      expect(mine()).toBe(2);
      await gone(member.subscriptionId);
      now = new Date(NOW.getTime() + 30 * 60_000);
      await sweep(memory);
      expect(mine()).toBe(2);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([{ cancelled: true }]);
    });

    it.each([
      ["a deleted contact", "delete"],
      ["the purge of a deleted contact", "purge"],
      ["the parishioner closing their account", "close"],
    ])("by %s is left to the timer, which asks once", async (_name, how) => {
      const member = await repeating();
      const personId = await personOf(member.membershipId);
      const scoped = async (run: (tx: never) => Promise<unknown>) =>
        t.inScope(w.world.scope, run as never);
      if (how === "delete") {
        await scoped(
          (tx: never) =>
            (tx as unknown as typeof t.direct)`update app.persons set deleted_at = now(), deleted_by = ${newId()} where id = ${personId}`,
        );
      } else if (how === "purge") {
        // Hidden with the triggers off, so that the sweep's own erasure is what stops the repeat.
        await t.direct.begin(async (tx) => {
          await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
          await tx`update app.persons set deleted_at = now() - interval '800 hours', deleted_by = ${newId()} where id = ${personId}`;
          await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
        });
        await scoped(
          (tx: never) => (tx as unknown as typeof t.direct)`select app.purge_deleted_persons(50)`,
        );
        expect(await t.direct`select 1 from app.persons where id = ${personId}`).toHaveLength(0);
      } else {
        const userId = newId();
        const { orgId, communityId } = w.world.scope;
        await scoped(async (tx: never) => {
          const sql = tx as unknown as typeof t.direct;
          await sql`
            insert into app.organisation_members (org_id, user_id, source, created_at)
            values (${orgId}, ${userId}, 'mobile_app', now())
          `;
          await sql`
            insert into app.user_links (id, org_id, community_id, user_id, person_id)
            values (${newId()}, ${orgId}, ${communityId}, ${userId}, ${personId})
          `;
          await sql`select app.self_delete_member(${userId}::uuid)`;
        });
        expect(await t.direct`select 1 from app.persons where id = ${personId}`).toHaveLength(0);
      }
      expect(cancels()).toEqual([]);
      await sweep();
      await calledOnce(member.subscriptionId);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([{ cancelled: true }]);
    });

    it("by the timer is tried again after 15 minutes and not sooner, logging a class only", async () => {
      const member = await repeating();
      await t.direct`
        update app.membership_subscriptions set cancel_requested_at = now()
        where provider_subscription_id = ${member.subscriptionId}
      `;
      const memory = createCancelMemory();
      const log: unknown[] = [];
      providerError = "provider_unavailable";
      const mine = () => cancels().filter((c) => c.args[1] === member.subscriptionId).length;
      await sweep(memory, log);
      expect(mine()).toBe(1);
      now = new Date(NOW.getTime() + 15 * 60_000 - 1);
      await sweep(memory, log);
      expect(mine()).toBe(1);
      now = new Date(NOW.getTime() + 15 * 60_000);
      providerError = null;
      await sweep(memory, log);
      expect(mine()).toBe(2);
      expect(await repeatRows(member.subscriptionId)).toMatchObject([{ cancelled: true }]);
      expect(log).toContainEqual({
        message: "membership_cancel_failed",
        fields: { errorClass: "PaymentError" },
      });
    });

    it("by the timer runs for a suspended community, and one failure stops no other", async () => {
      const at = await newWorld12("paysusp");
      const theirs = await repeating(at);
      const mine = await repeating();
      for (const member of [theirs, mine]) {
        await t.direct`
          update app.membership_subscriptions set cancel_requested_at = now()
          where provider_subscription_id = ${member.subscriptionId}
        `;
      }
      await suspendCommunity(t.platform as never, {
        communityId: at.world.scope.communityId,
        operatorUserId: newId(),
        reason: "other",
        now: CLOCK,
      });
      const original = provider.cancelRecurring;
      provider.cancelRecurring = async (account, subscription, id) => {
        await original(account, subscription, id);
        if (subscription === mine.subscriptionId) {
          throw new PaymentError("provider_unavailable");
        }
      };
      try {
        await sweep();
      } finally {
        provider.cancelRecurring = original;
      }
      expect(await repeatRows(theirs.subscriptionId)).toMatchObject([{ cancelled: true }]);
      expect(await repeatRows(mine.subscriptionId)).toMatchObject([{ cancelled: false }]);
    });

    it("lists a payment that slips through before it is confirmed, and adds no term", async () => {
      const member = await repeating();
      await t.direct`
        update app.membership_subscriptions set cancel_requested_at = now()
        where provider_subscription_id = ${member.subscriptionId}
      `;
      await invoice(member, member.subscriptionId);
      expect(await termsOf(member.membershipId)).toHaveLength(1);
      expect((await attention()).requests.map((r) => r.reason)).toContain("membership_gone");
    });

    it("refuses Make inactive on an inactive member without calling the provider", async () => {
      const member = await repeating();
      await ok("/status", { id: member.membershipId, status: "inactive" });
      calls.length = 0;
      await refused("/status", { id: member.membershipId, status: "inactive" }, 409, {
        code: "invalid_status",
      });
      expect(calls).toEqual([]);
    });
  });
});
