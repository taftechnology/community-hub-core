import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  BillingUnavailable,
  claimCheckoutSlot,
  insertSettings,
  setMode,
  type CreateCheckoutSessionInput,
  type CreatePortalSessionInput,
  type StripeBilling,
  type StripePrice,
} from "@community-hub/billing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { bannerStatusResponse, fullStatusResponse } from "@community-hub/contracts/billing";
import { assignPlan, setPlanBilling, upsertPlan } from "@community-hub/entitlements";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";
import { withRequest } from "@community-hub/kernel";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { billingRoutes } from "./billing-routes.js";
import type { Role } from "./checkout.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function request(pathName: string, body: unknown, authorization: string): Request {
  return new Request(`http://127.0.0.1${pathName}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-community-hub-hostname": API_HOSTNAME,
      authorization: `Bearer ${authorization}`,
    },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("billing flow (two organisations)", () => {
  it("enforces tenant boundary across two organisations and reports status", async () => {
    const now = new Date("2026-10-18T10:00:00.000Z");
    const runtime = loadRuntime();
    const identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const kms = createLocalKmsPort();

    const orgAId = newId();
    const commAId = newId();
    const slugA = `flow-a-${orgAId.slice(-8)}`;

    const orgBId = newId();
    const commBId = newId();
    const slugB = `flow-b-${orgBId.slice(-8)}`;

    const planKey = `plan${orgAId.slice(-8)}`;
    const lookupKey = `price_${planKey}_monthly`;

    const userIds: string[] = [];
    const checkoutCalls: { role: Role }[] = [];

    const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
      checkoutCalls.push({ role });
      if (role === "identity") {
        return run(identity as never);
      }
      if (role === "platform") {
        return run(platform as never);
      }
      return run(app as never);
    };

    const checkoutSessionCalls: CreateCheckoutSessionInput[] = [];
    const portalSessionCalls: CreatePortalSessionInput[] = [];

    // A test can hold a create call (a barrier) or make it fail, by setting this.
    let createHook: ((input: CreateCheckoutSessionInput) => Promise<void>) | null = null;
    const expireCalls: string[] = [];
    let expireAnswer: { expired: boolean } = { expired: true };
    let statusAnswer: "open" | "complete" | "expired" = "expired";
    const sessionIdFor = (input: CreateCheckoutSessionInput) =>
      `cs_${input.idempotencyKey.split(":").pop()}`;

    const fakePort: StripeBilling = {
      createCheckoutSession: vi.fn(async (input: CreateCheckoutSessionInput) => {
        checkoutSessionCalls.push(input);
        if (createHook !== null) {
          await createHook(input);
        }
        return { id: sessionIdFor(input), url: "https://checkout.stripe.com/pay/cs_test_two_org" };
      }),
      createPortalSession: vi.fn(async (input: CreatePortalSessionInput) => {
        portalSessionCalls.push(input);
        return { url: "https://billing.stripe.com/p/session/portal_test_two_org" };
      }),
      findPriceByLookupKey: vi.fn(async (priceKey: string): Promise<StripePrice | null> => {
        if (priceKey === "setup_fee") {
          return {
            id: "price_setup_fee",
            lookupKey: priceKey,
            productId: "prod_fee",
            currency: "aud",
            planKeyTag: "setup_fee",
            unitAmount: 5000,
            recurring: false,
            interval: null,
            intervalCount: null,
            taxBehavior: "exclusive",
          };
        }
        if (priceKey === lookupKey) {
          return {
            id: "price_two_org_123",
            lookupKey: priceKey,
            productId: "prod_two_org",
            currency: "aud",
            planKeyTag: null,
            unitAmount: 1000,
            recurring: true,
            interval: "month",
            intervalCount: 1,
            taxBehavior: "exclusive",
          };
        }
        return null;
      }),
      createTaxRate: vi.fn(),
      updateDefaultTaxRate: vi.fn(),
      setPauseCollection: vi.fn(),
      updateQuantity: vi.fn(),
      retrieveSubscription: vi.fn(),
      subscriptionForInvoice: vi.fn(),
      ensureProduct: vi.fn(),
      ensurePrice: vi.fn(),
      createPlatformPrice: vi.fn(),
      updatePriceMetadata: vi.fn(),
      createPlatformProduct: vi.fn(),
      checkoutSessionLineItems: vi.fn(),
      expireCheckoutSession: vi.fn(async (sessionId: string) => {
        expireCalls.push(sessionId);
        return expireAnswer;
      }),
      checkoutSessionStatus: vi.fn(async () => statusAnswer),
      createCoupon: vi.fn(),
      createCustomPrice: vi.fn(),
      createSetupFeePrice: vi.fn(),
      createScheduleFromSubscription: vi.fn(),
      markSchedule: vi.fn(),
      updateSchedulePhases: vi.fn(),
      releaseSchedule: vi.fn(),
      setSubscriptionDiscount: vi.fn(),
      readSchedule: vi.fn(),
      verifyEvent: vi.fn(),
    };

    const routes = billingRoutes({
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => now,
      apiHostname: API_HOSTNAME,
      adminOrigin: ADMIN_ORIGIN,
      port: fakePort,
      log: () => undefined,
      guardLog: () => undefined,
    });

    const checkoutRoute = routes.find((item) => item.pattern === "/v1/billing/checkout");
    const portalRoute = routes.find((item) => item.pattern === "/v1/billing/portal");
    const statusRoute = routes.find((item) => item.pattern === "/v1/billing/status");

    if (checkoutRoute === undefined || portalRoute === undefined || statusRoute === undefined) {
      throw new Error("Missing billing routes");
    }

    async function signIn(email: string): Promise<{ userId: string; accessToken: string }> {
      const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, now);
      userIds.push(session.userId);
      return session;
    }

    async function call(
      handler: (
        request: Request,
        context: { billing: "exempt"; pattern: string },
      ) => Response | Promise<Response>,
      pathName: string,
      body: unknown,
      token: string,
      requestId = REQUEST_ID,
    ): Promise<Response> {
      return withRequest({ requestId }, async () =>
        handler(request(pathName, body, token), { billing: "exempt", pattern: pathName }),
      );
    }

    async function slotOf(
      orgId: string,
    ): Promise<{ checkout_session_id: string | null; checkout_session_expires_at: Date | null }> {
      const rows = await platform<
        { checkout_session_id: string | null; checkout_session_expires_at: Date | null }[]
      >`
        select checkout_session_id, checkout_session_expires_at
        from platform.billing_accounts
        where organisation_id = ${orgId}::uuid
      `;
      return rows[0]!;
    }

    async function checkoutAs(token: string, slug: string, requestId: string): Promise<Response> {
      return call(
        checkoutRoute!.handle,
        checkoutRoute!.pattern,
        { communitySlug: slug, planKey },
        token,
        requestId,
      );
    }

    try {
      // 1. Setup Organisation A and Community A
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgAId}, ${slugA}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${commAId}, ${orgAId}, ${slugA}, 'au')
        `;
      });

      // 2. Setup Organisation B and Community B
      await platform.begin(async (tx) => {
        await tx`
          insert into platform.organisations (id, slug, region, kind)
          values (${orgBId}, ${slugB}, 'au', 'implicit')
        `;
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${commBId}, ${orgBId}, ${slugB}, 'au')
        `;
      });

      // 3. Setup plan & settings
      await upsertPlan(platform, {
        key: planKey,
        entitlements: [{ key: "people.directory", limit: null }],
      });
      await setPlanBilling(platform, planKey, {
        stripeLookupKey: lookupKey,
        trialEligible: true,
      });
      await assignPlan(platform, { organisationId: orgAId, planKey, now });
      await assignPlan(platform, { organisationId: orgBId, planKey, now });

      await insertSettings(platform, {
        gstRateBps: 1000,
        pricesIncludeGst: true,
        trialDays: 14,
        graceDays: 7,
        stripeTaxRateId: "txr_test_flow",
        note: "integration test settings",
      });

      // Set org A to self_serve (no subscription yet -> state none)
      await setMode(platform, orgAId, "self_serve");
      // Set org B to self_serve
      await setMode(platform, orgBId, "self_serve");

      // 4. Setup users
      await identity`delete from identity.identity_keys`;
      const ownerA = await signIn(`owner-a-${orgAId.slice(-8)}@example.com`);
      const memberA = await signIn(`member-a-${orgAId.slice(-8)}@example.com`);
      const ownerB = await signIn(`owner-b-${orgBId.slice(-8)}@example.com`);

      // Bootstrap owner of Org A
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgAId, communityId: commAId }, (tx) =>
          bootstrapOwner(tx, { now, userId: ownerA.userId, actorUserId: ownerA.userId }),
        ),
      );

      // Grant member role in Org A
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgAId, communityId: commAId }, async (tx) => {
          await addMember(tx, memberA.userId);
          await grantRole(tx, {
            now,
            userId: memberA.userId,
            roleKey: "member",
            customRoleId: null,
            actorUserId: ownerA.userId,
          });
        }),
      );

      // Bootstrap owner of Org B
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, { orgId: orgBId, communityId: commBId }, (tx) =>
          bootstrapOwner(tx, { now, userId: ownerB.userId, actorUserId: ownerB.userId }),
        ),
      );

      // --- TEST SUITE ---

      // Test 1: User of A calls Checkout with B's slug -> 403
      const crossCheckoutRes = await call(
        checkoutRoute.handle,
        checkoutRoute.pattern,
        { communitySlug: slugB, planKey },
        ownerA.accessToken,
      );
      expect(crossCheckoutRes.status).toBe(403);
      expect(await crossCheckoutRes.text()).toBe("");
      expect(fakePort.createCheckoutSession).not.toHaveBeenCalled();

      // Test 2: User of A calls Portal with B's slug -> 403
      const crossPortalRes = await call(
        portalRoute.handle,
        portalRoute.pattern,
        { communitySlug: slugB },
        ownerA.accessToken,
      );
      expect(crossPortalRes.status).toBe(403);
      expect(await crossPortalRes.text()).toBe("");
      expect(fakePort.createPortalSession).not.toHaveBeenCalled();

      // Test 3: User of A calls Status with B's slug -> 403
      const crossStatusRes = await call(
        statusRoute.handle,
        statusRoute.pattern,
        { communitySlug: slugB },
        ownerA.accessToken,
      );
      expect(crossStatusRes.status).toBe(403);
      expect(await crossStatusRes.text()).toBe("");

      // Test 4: Unknown slug -> 403 for Checkout, Portal, Status
      const unknownSlug = "unknown-slug-xyz123";
      const unknownCheckout = await call(
        checkoutRoute.handle,
        checkoutRoute.pattern,
        { communitySlug: unknownSlug, planKey },
        ownerA.accessToken,
      );
      expect(unknownCheckout.status).toBe(403);
      expect(await unknownCheckout.text()).toBe("");

      const unknownPortal = await call(
        portalRoute.handle,
        portalRoute.pattern,
        { communitySlug: unknownSlug },
        ownerA.accessToken,
      );
      expect(unknownPortal.status).toBe(403);
      expect(await unknownPortal.text()).toBe("");

      const unknownStatus = await call(
        statusRoute.handle,
        statusRoute.pattern,
        { communitySlug: unknownSlug },
        ownerA.accessToken,
      );
      expect(unknownStatus.status).toBe(403);
      expect(await unknownStatus.text()).toBe("");

      // Test 5: Checkout for A passes A's id as client_reference_id / organisationId
      const checkoutARes = await call(
        checkoutRoute.handle,
        checkoutRoute.pattern,
        { communitySlug: slugA, planKey },
        ownerA.accessToken,
      );
      expect(checkoutARes.status).toBe(200);
      expect(await checkoutARes.json()).toEqual({
        url: "https://checkout.stripe.com/pay/cs_test_two_org",
      });
      expect(fakePort.createCheckoutSession).toHaveBeenCalledTimes(1);
      const checkoutArg = checkoutSessionCalls[0];
      expect(checkoutArg?.organisationId).toBe(orgAId);
      expect(checkoutArg?.idempotencyKey).toBe(`checkout:${orgAId}:${REQUEST_ID}`);
      // The setup fee is unpaid, so it rides along with its own tax rate.
      expect(checkoutArg?.extraLineItems).toEqual([
        { priceId: "price_setup_fee", taxRateId: "txr_test_flow" },
      ]);
      const slotA = await slotOf(orgAId);
      expect(slotA.checkout_session_id).toBe(`cs_${REQUEST_ID}`);

      // Test 6: Status for A called by User A (owner) -> full object with billing.view
      const statusARes = await call(
        statusRoute.handle,
        statusRoute.pattern,
        { communitySlug: slugA },
        ownerA.accessToken,
      );
      expect(statusARes.status).toBe(200);
      const statusAData = await statusARes.json();
      const parsedFull = fullStatusResponse.parse(statusAData);
      expect(parsedFull).toEqual({
        state: "none",
        planKey,
        quantity: null,
        current_period_end: null,
        trial_end: null,
        grace_until: null,
        canView: true,
        canManage: true,
      });

      // Test 7: Status for A called by Member of A -> banner fields only (no planKey, quantity, current_period_end)
      const statusMemberRes = await call(
        statusRoute.handle,
        statusRoute.pattern,
        { communitySlug: slugA },
        memberA.accessToken,
      );
      expect(statusMemberRes.status).toBe(200);
      const statusMemberData = await statusMemberRes.json();
      const parsedBanner = bannerStatusResponse.parse(statusMemberData);
      expect(parsedBanner).toEqual({
        state: "none",
        trial_end: null,
        grace_until: null,
        canView: false,
        canManage: false,
      });
      expect(statusMemberData).not.toHaveProperty("planKey");
      expect(statusMemberData).not.toHaveProperty("quantity");
      expect(statusMemberData).not.toHaveProperty("current_period_end");

      // Test 8: Member of A calls Status with slug B -> 403
      const memberCrossRes = await call(
        statusRoute.handle,
        statusRoute.pattern,
        { communitySlug: slugB },
        memberA.accessToken,
      );
      expect(memberCrossRes.status).toBe(403);
      expect(await memberCrossRes.text()).toBe("");

      // --- One open Checkout Session per organisation (organisation B) ---
      const slotRequest = () => newId();

      // S1: two requests at once. One session is created; the other is told it is busy.
      {
        const r1 = slotRequest();
        const r2 = slotRequest();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        createHook = async () => {
          await gate;
        };
        const before = checkoutSessionCalls.length;
        const p1 = checkoutAs(ownerB.accessToken, slugB, r1);
        const p2 = checkoutAs(ownerB.accessToken, slugB, r2);
        const loser = await Promise.race([
          p1.then((response) => ({ response, id: r1 })),
          p2.then((response) => ({ response, id: r2 })),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
        ]);
        release();
        const [res1, res2] = await Promise.all([p1, p2]);
        createHook = null;

        expect(loser).not.toBeNull();
        expect(checkoutSessionCalls.length - before).toBe(1);
        const statuses = [res1.status, res2.status].sort();
        expect(statuses).toEqual([200, 409]);
        const busy = res1.status === 409 ? res1 : res2;
        expect(await busy.json()).toEqual({ error: "checkout_busy" });

        // The stored expiry is the one sent to Stripe, and both come from the database clock.
        const winner = checkoutSessionCalls[checkoutSessionCalls.length - 1]!;
        const slot = await slotOf(orgBId);
        expect(slot.checkout_session_id).toBe(sessionIdFor(winner));
        expect(winner.expiresAt).toBeInstanceOf(Date);
        expect(slot.checkout_session_expires_at!.getTime()).toBe(winner.expiresAt!.getTime());
        const [minutesRow] = await platform<{ minutes: number }[]>`
          select extract(epoch from (checkout_session_expires_at - now())) / 60 as minutes
          from platform.billing_accounts where organisation_id = ${orgBId}::uuid
        `;
        expect(Number(minutesRow!.minutes)).toBeGreaterThan(34);
        expect(Number(minutesRow!.minutes)).toBeLessThanOrEqual(35);
      }

      // S2: an open session from an earlier request is expired, then a new one is created.
      {
        const held = (await slotOf(orgBId)).checkout_session_id!;
        const r = slotRequest();
        expireCalls.length = 0;
        expireAnswer = { expired: true };
        const res = await checkoutAs(ownerB.accessToken, slugB, r);
        expect(res.status).toBe(200);
        expect(expireCalls).toEqual([held]);
        expect((await slotOf(orgBId)).checkout_session_id).toBe(`cs_${r}`);
      }

      // S3: expiry refused and the old session is complete: 409 checkout_open, nothing created.
      {
        const held = (await slotOf(orgBId)).checkout_session_id!;
        const before = checkoutSessionCalls.length;
        expireAnswer = { expired: false };
        statusAnswer = "complete";
        const res = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "checkout_open" });
        expect(checkoutSessionCalls.length).toBe(before);
        expect((await slotOf(orgBId)).checkout_session_id).toBe(held);
        expireAnswer = { expired: true };
        statusAnswer = "expired";
      }

      // S4: a definite Stripe refusal clears the slot, and the next request succeeds.
      {
        createHook = async () => {
          throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
        };
        const res = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        createHook = null;
        expect(res.status).toBe(503);
        const slot = await slotOf(orgBId);
        expect(slot.checkout_session_id).toBeNull();
        expect(slot.checkout_session_expires_at).toBeNull();
        const next = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(next.status).toBe(200);
      }

      // S4b: a create whose outcome is unknown (Stripe may have made the session) keeps the claim
      // for as long as that session could be paid, and the next request is told it is busy.
      {
        const stuck = slotRequest();
        createHook = async () => {
          throw new BillingUnavailable("STRIPE_CONNECTION");
        };
        const before = checkoutSessionCalls.length;
        const res = await checkoutAs(ownerB.accessToken, slugB, stuck);
        createHook = null;
        expect(res.status).toBe(503);
        const slot = await slotOf(orgBId);
        expect(slot.checkout_session_id).toBe(`pending:${stuck}`);
        const sent = checkoutSessionCalls[checkoutSessionCalls.length - 1]!;
        expect(checkoutSessionCalls.length - before).toBe(1);
        expect(slot.checkout_session_expires_at!.getTime()).toBe(sent.expiresAt!.getTime());
        const [minutesRow] = await platform<{ minutes: number }[]>`
          select extract(epoch from (checkout_session_expires_at - now())) / 60 as minutes
          from platform.billing_accounts where organisation_id = ${orgBId}::uuid
        `;
        expect(Number(minutesRow!.minutes)).toBeGreaterThan(34);
        expect(Number(minutesRow!.minutes)).toBeLessThanOrEqual(35);

        const second = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(second.status).toBe(409);
        expect(await second.json()).toEqual({ error: "checkout_busy" });
        expect(checkoutSessionCalls.length - before).toBe(1);

        // Once the 35 minutes have passed (here: by hand), the slot can be taken again.
        await platform`
          update platform.billing_accounts
          set checkout_session_expires_at = now() - interval '1 second'
          where organisation_id = ${orgBId}::uuid
        `;
        const later = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(later.status).toBe(200);
      }

      // S5: a pending claim that has lapsed is taken over. When the stalled request then creates
      // its session, its store matches no row and it expires its own session.
      {
        await platform`
          update platform.billing_accounts
          set checkout_session_id = null, checkout_session_expires_at = null
          where organisation_id = ${orgBId}::uuid
        `;
        const stalled = slotRequest();
        const taker = slotRequest();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let stalledInCreate!: () => void;
        const inCreate = new Promise<void>((resolve) => {
          stalledInCreate = resolve;
        });
        createHook = async (input) => {
          if (input.idempotencyKey.endsWith(`:${stalled}`)) {
            stalledInCreate();
            await gate;
          }
        };
        expireCalls.length = 0;
        const stalledResponse = checkoutAs(ownerB.accessToken, slugB, stalled);
        await inCreate;
        expect((await slotOf(orgBId)).checkout_session_id).toBe(`pending:${stalled}`);
        // The 35-minute claim lapses (here: by moving its expiry into the past by hand).
        await platform`
          update platform.billing_accounts
          set checkout_session_expires_at = now() - interval '1 second'
          where organisation_id = ${orgBId}::uuid
        `;
        const takerResponse = await checkoutAs(ownerB.accessToken, slugB, taker);
        expect(takerResponse.status).toBe(200);
        expect((await slotOf(orgBId)).checkout_session_id).toBe(`cs_${taker}`);

        release();
        const late = await stalledResponse;
        createHook = null;
        expect(late.status).toBe(409);
        expect(await late.json()).toEqual({ error: "checkout_busy" });
        expect(expireCalls).toEqual([`cs_${stalled}`]);
        expect((await slotOf(orgBId)).checkout_session_id).toBe(`cs_${taker}`);
      }

      // S5b: a slot past its expiry that still holds a real session. The claim takes it over in
      // one statement and returns what it replaced; the handler then expires that session. If it
      // cannot (the customer paid and the webhook is late, or Stripe still has it open), the
      // slot goes back as it was, so a retry meets the same check and no second session is made.
      {
        const lapse = (sessionId: string) => platform`
          update platform.billing_accounts
          set checkout_session_id = ${sessionId},
              checkout_session_expires_at = now() - interval '1 second'
          where organisation_id = ${orgBId}::uuid
        `;

        // The claim itself returns the replaced session and its old expiry.
        await lapse("cs_replaced_probe");
        const probed = await claimCheckoutSlot(platform, orgBId, slotRequest());
        expect(probed?.replaced?.sessionId).toBe("cs_replaced_probe");
        expect(probed?.replaced?.expiresAt.getTime()).toBeLessThan(Date.now());
        await platform`
          update platform.billing_accounts
          set checkout_session_id = null, checkout_session_expires_at = null
          where organisation_id = ${orgBId}::uuid
        `;
        const fresh = await claimCheckoutSlot(platform, orgBId, slotRequest());
        expect(fresh?.replaced).toBeNull();

        const before = checkoutSessionCalls.length;
        expireCalls.length = 0;

        await lapse("cs_paid_late");
        expireAnswer = { expired: false };
        statusAnswer = "complete";
        const refused = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(refused.status).toBe(409);
        expect(await refused.json()).toEqual({ error: "checkout_open" });
        expect(checkoutSessionCalls.length).toBe(before);
        expect(expireCalls).toEqual(["cs_paid_late"]);
        expect((await slotOf(orgBId)).checkout_session_id).toBe("cs_paid_late");

        // The retry meets the same answer, because the slot was given back as it was.
        const again = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(again.status).toBe(409);
        expect(checkoutSessionCalls.length).toBe(before);

        statusAnswer = "open";
        const busy = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(busy.status).toBe(409);
        expect(await busy.json()).toEqual({ error: "checkout_busy" });
        expect(checkoutSessionCalls.length).toBe(before);
        expect((await slotOf(orgBId)).checkout_session_id).toBe("cs_paid_late");

        // Stripe expires it (its clock was behind ours): the slot is taken over.
        expireAnswer = { expired: true };
        const skewed = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(skewed.status).toBe(200);
        expect(checkoutSessionCalls.length - before).toBe(1);
        expect(expireCalls).toContain("cs_paid_late");

        // Stripe says it had already expired.
        await lapse("cs_gone");
        expireAnswer = { expired: false };
        statusAnswer = "expired";
        const retaken = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(retaken.status).toBe(200);
        expect(checkoutSessionCalls.length - before).toBe(2);
        expireAnswer = { expired: true };
      }

      // S6: once the fee is paid the session has one line item.
      {
        await platform`
          update platform.billing_accounts
          set setup_fee_paid_at = now(),
              checkout_session_id = null,
              checkout_session_expires_at = null
          where organisation_id = ${orgBId}::uuid
        `;
        const before = checkoutSessionCalls.length;
        const res = await checkoutAs(ownerB.accessToken, slugB, slotRequest());
        expect(res.status).toBe(200);
        expect(checkoutSessionCalls.length - before).toBe(1);
        expect(checkoutSessionCalls[checkoutSessionCalls.length - 1]).not.toHaveProperty(
          "extraLineItems",
        );
      }

      // Test 9: Audits:
      // In Org A: no audit event for the member's banner fallback;
      const auditsA = await withAppTransaction(
        app,
        { orgId: orgAId, communityId: commAId },
        (tx) =>
          tx<{ action: string }[]>`
            select action
            from app.audit_events
            where action = 'billing.permission.denied'
          `,
      );
      expect(auditsA).toEqual([]);

      // In Org B: cross-tenant attempts from User A and Member A each generated one audit event in B
      const auditsB = await withAppTransaction(
        app,
        { orgId: orgBId, communityId: commBId },
        (tx) =>
          tx<{ action: string; purpose: string; target_ids: string[] }[]>`
            select action, purpose, target_ids::text[] as target_ids
            from app.audit_events
            where action = 'billing.permission.denied'
          `,
      );
      // Cross calls to Org B:
      // 1: ownerA checkout -> 1 audit
      // 2: ownerA portal -> 1 audit
      // 3: ownerA status -> 1 audit
      // 4: memberA status -> 1 audit
      expect(auditsB).toHaveLength(4);
      for (const row of auditsB) {
        expect(row.action).toBe("billing.permission.denied");
        expect(row.purpose).toBe("billing.permission.denied");
        expect(row.target_ids).toEqual([orgBId, commBId]);
      }
    } finally {
      for (const userId of userIds) {
        await identity`delete from identity.backup_codes where user_id = ${userId}::uuid`;
        await identity`delete from identity.totp_credentials where user_id = ${userId}::uuid`;
        await identity`delete from identity.sessions where user_id = ${userId}::uuid`;
        await identity`delete from identity.users where id = ${userId}::uuid`;
      }
      await identity`delete from identity.identity_keys`;
      await identity.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });
});
