import { holdsAnyGrant, holdsPermission } from "@community-hub/access";
import { checkoutBody, portalBody, statusBody, plansBody } from "@community-hub/contracts/billing";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import {
  BillingUnavailable,
  checkoutDecision,
  checkoutSetupFeePrice,
  checkoutSpecialPricing,
  claimCheckoutSlot,
  classifyStripeError,
  clearCheckoutSlot,
  currentSettings,
  deriveState,
  isPendingClaim,
  readAccount,
  readHeldSession,
  readOpenSpecialPrice,
  readPriceMove,
  releasePendingClaim,
  restoreCheckoutSlot,
  setupFeePaid,
  storeCheckoutSession,
  trialDaysFor,
  type CheckoutSlotClaim,
  type StripeBilling,
} from "@community-hub/billing";
import {
  currentPlan,
  listCheckoutPlans,
  planBilling,
  planByLookupKey,
} from "@community-hub/entitlements";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug, listCommunityIds } from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import { presentedHostname, type GateRoute, type RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { guardWrite } from "./billing-guard.js";

const DENIED = "billing.permission.denied";
const VIEW = "billing.view";
const MANAGE = "billing.manage";
const SETUP_FEE_KEY = "setup_fee";

type Scope = { orgId: string; communityId: string };

type BillingSql = Parameters<typeof readSession>[0];

function asSql(sql: unknown): BillingSql {
  return sql as BillingSql;
}

export type BillingRouteLog = (message: string, fields?: Record<string, unknown>) => void;

export type BillingRoutesDeps = {
  readonly checkout: Checkout<unknown>;
  readonly kms: Parameters<typeof readSession>[1];
  readonly keyArn: string;
  readonly now: () => Date;
  readonly apiHostname: string;
  readonly adminOrigin?: string | undefined;
  // The Billing portal configuration without plan switching, for an organisation whose subscription
  // has a Community Hub schedule. Without it such a portal session is refused.
  readonly portalNoSwitchConfigurationId?: string | undefined;
  readonly port: StripeBilling;
  readonly log: BillingRouteLog;
  readonly guardLog: (message: string, fields: BillingLogFields) => void;
};

function empty(status: number): Response {
  return new Response(null, { status });
}

// A 409 with a body: a sign-up is open (`checkout_open`: it has just finished) or in progress
// (`checkout_busy`). An empty 409 stays the answer for an existing subscription.
function checkoutConflict(error: "checkout_open" | "checkout_busy"): Response {
  return Response.json({ error }, { status: 409 });
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (raw === null) {
    return false;
  }
  return raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

async function parse<T>(
  request: Request,
  schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
): Promise<T | undefined> {
  if (!jsonMediaType(request)) {
    return undefined;
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

function bearer(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  const match = /^Bearer (\S+)$/i.exec(raw);
  return match?.[1];
}

export function billingRoutes(deps: BillingRoutesDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  function foreignHost(request: Request): Response | undefined {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return empty(404);
    }
    return undefined;
  }

  async function sessionUser(request: Request): Promise<{ userId: string } | Response> {
    const token = bearer(request);
    if (token === undefined) {
      return empty(401);
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(asSql(sql), deps.kms, deps.keyArn, {
        accessToken: token,
        now: deps.now(),
      }),
    );
    if (session === null) {
      return empty(401);
    }
    return { userId: session.userId };
  }

  async function communityScope(
    slug: string,
    context: RouteContext,
    userId: string,
  ): Promise<Scope | Response | null> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(asSql(sql), slug));
    if (found === null) {
      return null;
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const blocked = await guardWrite(
      {
        checkout: deps.checkout,
        now: deps.now,
        guardLog: deps.guardLog,
      },
      scope,
      userId,
      context,
    );
    if (blocked !== null) {
      return blocked;
    }
    return scope;
  }

  async function authorise(
    scope: Scope,
    userId: string,
    permission: "billing.manage",
  ): Promise<boolean> {
    return deps.checkout("app", (sql) =>
      withAppTransaction(
        asSql(sql),
        { orgId: scope.orgId, communityId: scope.communityId },
        async (tx) => {
          const allowed = await holdsPermission(tx, userId, permission);
          if (!allowed) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: userId,
              action: DENIED,
              purpose: DENIED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return false;
          }
          return true;
        },
      ),
    );
  }

  async function handleCheckout(request: Request, context: RouteContext): Promise<Response> {
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return finish(request, hidden);
    }
    const body = await parse(request, checkoutBody);
    if (body === undefined) {
      return finish(request, empty(400));
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return finish(request, actor);
    }
    const scope = await communityScope(body.communitySlug, context, actor.userId);
    if (scope === null) {
      return finish(request, empty(403));
    }
    if (scope instanceof Response) {
      return finish(request, scope);
    }
    const allowed = await authorise(scope, actor.userId, MANAGE);
    if (!allowed) {
      return finish(request, empty(403));
    }

    try {
      const account = await deps.checkout("platform", (sql) =>
        readAccount(asSql(sql), scope.orgId),
      );
      const decision = checkoutDecision(account);
      if (decision === "conflict") {
        return finish(request, empty(409));
      }

      const planInfo = await deps.checkout("platform", (sql) =>
        planBilling(asSql(sql), body.planKey),
      );
      if (planInfo === null || planInfo.stripeLookupKey === null) {
        return finish(request, empty(422));
      }

      const settings = await deps.checkout("platform", (sql) => currentSettings(asSql(sql)));
      if (settings === null || settings.stripeTaxRateId === null) {
        return finish(request, empty(503));
      }

      const price = await deps.port.findPriceByLookupKey(planInfo.stripeLookupKey);
      // A plan is billed every one month. A one-time Price under the plan's key would make a
      // payment, not a subscription, and a yearly one would bill the customer yearly while the
      // history and the pages show the monthly price.
      if (
        price === null ||
        !price.recurring ||
        price.interval !== "month" ||
        price.intervalCount !== 1
      ) {
        deps.log("billing", {
          errorCode: "BILLING_UNKNOWN_PRICE",
        });
        return finish(request, empty(503));
      }

      // The setup fee is charged once. A fee Price that is not tagged `setup_fee` would be charged
      // but never recorded as paid, so it stops the sign-up here. An operator's override replaces
      // the list fee while the fee is unpaid: a waiver adds no fee line, a reduction uses a Price
      // for this organisation (tagged `setup_fee`, so the fee is still recorded as paid).
      let feePriceId: string | undefined;
      const feePaid = await deps.checkout("platform", (sql) =>
        setupFeePaid(asSql(sql), scope.orgId),
      );
      if (!feePaid) {
        const override = await deps.checkout("platform", (sql) =>
          checkoutSetupFeePrice({ sql: asSql(sql), stripe: deps.port }, scope.orgId),
        );
        if (override.kind === "priced") {
          feePriceId = override.priceId;
        } else if (override.kind === "list") {
          const feePrice = await deps.port.findPriceByLookupKey(SETUP_FEE_KEY);
          // The fee is charged once. A recurring Price under its key would bill it every month.
          if (feePrice === null || feePrice.planKeyTag !== SETUP_FEE_KEY || feePrice.recurring) {
            deps.log("billing", {
              errorCode: "BILLING_UNKNOWN_PRICE",
            });
            return finish(request, empty(503));
          }
          feePriceId = feePrice.id;
        }
      }

      const communityIds = await deps.checkout("platform", (sql) =>
        listCommunityIds(asSql(sql), scope.orgId),
      );
      const quantity = communityIds.length;

      const trialDays = trialDaysFor(planInfo, account, settings);

      // A waiting special price for this plan: its coupon (never during a trial, S5) or custom Price.
      const special = await deps.checkout("platform", (sql) =>
        checkoutSpecialPricing(
          { sql: asSql(sql), stripe: deps.port },
          { organisationId: scope.orgId, planKey: body.planKey, trialing: trialDays !== undefined },
        ),
      );

      if (deps.adminOrigin === undefined) {
        return finish(request, empty(503));
      }
      const adminBase = deps.adminOrigin.replace(/\/+$/, "");
      const requestId = getRequestContext().requestId;
      const idempotencyKey = `checkout:${scope.orgId}:${requestId}`;

      // Everything Stripe is sent, built before the claim so nothing can throw between the claim
      // and the create.
      const baseInput = {
        priceId: special.recurringPriceId ?? price.id,
        ...(special.discountCouponId !== undefined
          ? { discountCouponId: special.discountCouponId }
          : {}),
        quantity,
        taxRateId: settings.stripeTaxRateId,
        ...(feePriceId !== undefined
          ? { extraLineItems: [{ priceId: feePriceId, taxRateId: settings.stripeTaxRateId }] }
          : {}),
        ...(trialDays !== undefined ? { trialDays } : {}),
        ...(account?.stripeCustomerId ? { customerId: account.stripeCustomerId } : {}),
        organisationId: scope.orgId,
        successUrl: `${adminBase}/?billing=done`,
        cancelUrl: `${adminBase}/?billing=cancelled`,
        idempotencyKey,
      };

      // The claim is the last step before Stripe. It lasts as long as the session it may create
      // (35 minutes), so it is released at once only when no session can exist.
      const claim = await acquireSlot(scope.orgId, requestId);
      if (claim instanceof Response) {
        return finish(request, claim);
      }

      let session: Awaited<ReturnType<StripeBilling["createCheckoutSession"]>>;
      try {
        session = await deps.port.createCheckoutSession({
          ...baseInput,
          expiresAt: claim.sessionExpiresAt,
        });
      } catch (error) {
        if (error instanceof BillingUnavailable && classifyStripeError(error) === "stripe_failed") {
          // A definite refusal: Stripe made nothing, so the slot is free again.
          await releaseClaim(scope.orgId, requestId);
          return finish(request, empty(503));
        }
        // A timeout, a lost connection or any other failure: Stripe may have made the session. The
        // claim stays until the session's own expiry, so two payable sessions never exist.
        deps.log("billing", { errorCode: "BILLING_CHECKOUT_OUTCOME_UNKNOWN" });
        return finish(request, empty(503));
      }

      let stored = false;
      let storeFailed = false;
      try {
        stored = await deps.checkout("platform", (sql) =>
          storeCheckoutSession(
            asSql(sql),
            scope.orgId,
            requestId,
            session.id,
            claim.sessionExpiresAt,
          ),
        );
      } catch {
        storeFailed = true;
      }
      if (!stored) {
        // Stripe made a session this request cannot record. Expire it, so two payable
        // sessions never exist for one organisation.
        let expired = false;
        try {
          expired = (await deps.port.expireCheckoutSession(session.id)).expired;
        } catch {
          // Handled below with the refusal.
        }
        if (!expired) {
          // The session may still be payable: the claim stays until it would expire anyway.
          deps.log("billing", { errorCode: "BILLING_CHECKOUT_ORPHAN_EXPIRE_FAILED" });
        } else if (storeFailed) {
          // The session is dead and the claim is still ours (the store never replaced it).
          await releaseClaim(scope.orgId, requestId);
        }
        return finish(request, checkoutConflict("checkout_busy"));
      }

      return finish(request, Response.json({ url: session.url }));
    } catch (error) {
      if (error instanceof BillingUnavailable) {
        return finish(request, empty(503));
      }
      throw error;
    }
  }

  async function releaseClaim(orgId: string, requestId: string): Promise<void> {
    try {
      await deps.checkout("platform", (sql) => releasePendingClaim(asSql(sql), orgId, requestId));
    } catch {
      // The claim lapses by itself when its session would have expired (35 minutes).
      deps.log("billing", { errorCode: "BILLING_CHECKOUT_RELEASE_FAILED" });
    }
  }

  // Takes the one checkout slot. A session left open by an earlier request is expired first.
  async function acquireSlot(
    orgId: string,
    requestId: string,
  ): Promise<CheckoutSlotClaim | Response> {
    const claimOnce = () =>
      deps.checkout("platform", (sql) => claimCheckoutSlot(asSql(sql), orgId, requestId));
    const first = await claimOnce();
    if (first !== null) {
      return settleReplaced(orgId, requestId, first);
    }
    const held = await deps.checkout("platform", (sql) => readHeldSession(asSql(sql), orgId));
    if (held !== null && isPendingClaim(held)) {
      return checkoutConflict("checkout_busy");
    }
    if (held !== null) {
      const expiry = await deps.port.expireCheckoutSession(held);
      if (!expiry.expired) {
        const status = await deps.port.checkoutSessionStatus(held);
        if (status === "complete") {
          return checkoutConflict("checkout_open");
        }
        if (status === "open") {
          return checkoutConflict("checkout_busy");
        }
      }
      await deps.checkout("platform", (sql) => clearCheckoutSlot(asSql(sql), orgId, held));
    }
    const second = await claimOnce();
    return second === null
      ? checkoutConflict("checkout_busy")
      : settleReplaced(orgId, requestId, second);
  }

  // A claim can take over a slot whose expiry has passed while it still holds a real session: one
  // the customer paid with its webhook late, or one Stripe still has open because its clock is
  // behind ours. The claim reports what it replaced; that session is expired before ours is made.
  // When it cannot be, the slot goes back as it was (no session was made under our claim), so
  // the next request meets the same check instead of an empty slot.
  async function settleReplaced(
    orgId: string,
    requestId: string,
    claim: CheckoutSlotClaim,
  ): Promise<CheckoutSlotClaim | Response> {
    const replaced = claim.replaced;
    if (replaced === null || isPendingClaim(replaced.sessionId)) {
      return claim;
    }
    const giveBack = async (): Promise<void> => {
      try {
        await deps.checkout("platform", (sql) =>
          restoreCheckoutSlot(asSql(sql), orgId, requestId, replaced.sessionId, replaced.expiresAt),
        );
      } catch {
        // The claim lapses by itself when its session would have expired (35 minutes).
        deps.log("billing", { errorCode: "BILLING_CHECKOUT_RELEASE_FAILED" });
      }
    };
    try {
      const expiry = await deps.port.expireCheckoutSession(replaced.sessionId);
      if (!expiry.expired) {
        const status = await deps.port.checkoutSessionStatus(replaced.sessionId);
        if (status === "complete") {
          await giveBack();
          return checkoutConflict("checkout_open");
        }
        if (status === "open") {
          await giveBack();
          return checkoutConflict("checkout_busy");
        }
      }
    } catch {
      // Not knowing whether it was paid is not a reason to risk a second charge.
      deps.log("billing", { errorCode: "BILLING_CHECKOUT_REPLACED_UNREADABLE" });
      await giveBack();
      return empty(503);
    }
    return claim;
  }

  async function handlePortal(request: Request, context: RouteContext): Promise<Response> {
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return finish(request, hidden);
    }
    const body = await parse(request, portalBody);
    if (body === undefined) {
      return finish(request, empty(400));
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return finish(request, actor);
    }
    const scope = await communityScope(body.communitySlug, context, actor.userId);
    if (scope === null) {
      return finish(request, empty(403));
    }
    if (scope instanceof Response) {
      return finish(request, scope);
    }
    const allowed = await authorise(scope, actor.userId, MANAGE);
    if (!allowed) {
      return finish(request, empty(403));
    }

    try {
      const account = await deps.checkout("platform", (sql) =>
        readAccount(asSql(sql), scope.orgId),
      );
      if (account === null || account.stripeCustomerId === null) {
        return finish(request, empty(409));
      }

      if (deps.adminOrigin === undefined) {
        return finish(request, empty(503));
      }
      const adminBase = deps.adminOrigin.replace(/\/+$/, "");
      const requestId = getRequestContext().requestId;
      const idempotencyKey = `portal:${scope.orgId}:${requestId}`;

      // While a Community Hub schedule manages the subscription, the portal must not offer a plan
      // switch (Stripe would not apply it). No configuration to use means no portal: the default
      // configuration is never the fallback.
      const scheduled = (account.stripeScheduleId ?? null) !== null;
      if (scheduled && deps.portalNoSwitchConfigurationId === undefined) {
        deps.log("billing", { errorCode: "BILLING_PORTAL_CONFIGURATION_MISSING" });
        return finish(request, empty(503));
      }
      const session = await deps.port.createPortalSession({
        customerId: account.stripeCustomerId,
        returnUrl: `${adminBase}/?billing=portal`,
        idempotencyKey,
        ...(scheduled && deps.portalNoSwitchConfigurationId !== undefined
          ? { configurationId: deps.portalNoSwitchConfigurationId }
          : {}),
      });

      return finish(request, Response.json({ url: session.url }));
    } catch (error) {
      if (error instanceof BillingUnavailable) {
        return finish(request, empty(503));
      }
      throw error;
    }
  }

  async function handleStatus(request: Request, context: RouteContext): Promise<Response> {
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return finish(request, hidden);
    }
    const body = await parse(request, statusBody);
    if (body === undefined) {
      return finish(request, empty(400));
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return finish(request, actor);
    }
    const scope = await communityScope(body.communitySlug, context, actor.userId);
    if (scope === null) {
      return finish(request, empty(403));
    }
    if (scope instanceof Response) {
      return finish(request, scope);
    }

    const auth = await deps.checkout("app", (sql) =>
      withAppTransaction(
        asSql(sql),
        { orgId: scope.orgId, communityId: scope.communityId },
        async (tx) => {
          const canView = await holdsPermission(tx, actor.userId, VIEW);
          const canManage = await holdsPermission(tx, actor.userId, MANAGE);
          if (canView) {
            return { allowed: true, canView, canManage, bannerOnly: false };
          }
          const anyGrant = await holdsAnyGrant(tx, actor.userId);
          if (!anyGrant) {
            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: DENIED,
              purpose: DENIED,
              targetIds: [scope.orgId, scope.communityId],
            });
            return { allowed: false, canView: false, canManage: false, bannerOnly: false };
          }
          return { allowed: true, canView: false, canManage: false, bannerOnly: true };
        },
      ),
    );

    if (!auth.allowed) {
      return finish(request, empty(403));
    }

    const account = await deps.checkout("platform", (sql) => readAccount(asSql(sql), scope.orgId));
    const state = deriveState(account, deps.now());

    if (auth.bannerOnly) {
      return finish(
        request,
        Response.json({
          state,
          trial_end: account?.trialEnd ? account.trialEnd.toISOString() : null,
          grace_until: account?.graceUntil ? account.graceUntil.toISOString() : null,
          canView: auth.canView,
          canManage: auth.canManage,
        }),
      );
    }

    let planKey: string | null = null;
    if (account?.planLookupKey) {
      const byLookup = await deps.checkout("platform", (sql) =>
        planByLookupKey(asSql(sql), account.planLookupKey!),
      );
      planKey = byLookup?.key ?? null;
    }
    if (planKey === null) {
      const current = await deps.checkout("platform", (sql) =>
        currentPlan(asSql(sql), scope.orgId),
      );
      planKey = current?.key ?? null;
    }

    // What the client is told about special pricing and a scheduled price change. Only holders of
    // `billing.view` reach here, and nothing in it names the operator, the reason or the ticket.
    const special = await deps.checkout("platform", (sql) =>
      readOpenSpecialPrice(asSql(sql), scope.orgId),
    );
    const move = await deps.checkout("platform", (sql) => readPriceMove(asSql(sql), scope.orgId));

    return finish(
      request,
      Response.json({
        state,
        planKey,
        quantity: account?.quantity ?? null,
        current_period_end: account?.currentPeriodEnd
          ? account.currentPeriodEnd.toISOString()
          : null,
        trial_end: account?.trialEnd ? account.trialEnd.toISOString() : null,
        grace_until: account?.graceUntil ? account.graceUntil.toISOString() : null,
        canView: auth.canView,
        canManage: auth.canManage,
        ...(special !== null && special.state !== "waiting"
          ? {
              specialPricing: {
                invoiceLabel: special.invoiceLabel,
                kind: special.kind,
                percentOff: special.percentOff,
                amountMinor: special.amountMinor,
                endsOn: special.endsOn,
              },
            }
          : {}),
        ...(move !== null && move.state === "scheduled" && move.startsOn !== null
          ? {
              priceChange: {
                newPricePerCommunityMinor: move.toAmountMinor,
                startsOn: move.startsOn,
              },
            }
          : {}),
      }),
    );
  }

  async function handlePlans(request: Request, context: RouteContext): Promise<Response> {
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return finish(request, hidden);
    }
    const body = await parse(request, plansBody);
    if (body === undefined) {
      return finish(request, empty(400));
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return finish(request, actor);
    }
    const scope = await communityScope(body.communitySlug, context, actor.userId);
    if (scope === null) {
      return finish(request, empty(403));
    }
    if (scope instanceof Response) {
      return finish(request, scope);
    }
    const allowed = await authorise(scope, actor.userId, MANAGE);
    if (!allowed) {
      return finish(request, empty(403));
    }

    const plans = await deps.checkout("platform", (sql) => listCheckoutPlans(asSql(sql)));
    const settings = await deps.checkout("platform", (sql) => currentSettings(asSql(sql)));
    const account = await deps.checkout("platform", (sql) => readAccount(asSql(sql), scope.orgId));

    const planItems = plans.map((plan) => {
      const trialAvailable =
        settings !== null &&
        trialDaysFor({ trialEligible: plan.trialEligible }, account, settings) !== undefined;
      return {
        key: plan.key,
        trialAvailable,
      };
    });

    return finish(request, Response.json({ plans: planItems }));
  }

  return [
    {
      method: "POST",
      pattern: "/v1/billing/checkout",
      surface: "tenant",
      billing: "exempt",
      handle: handleCheckout,
    },
    {
      method: "POST",
      pattern: "/v1/billing/portal",
      surface: "tenant",
      billing: "exempt",
      handle: handlePortal,
    },
    {
      method: "POST",
      pattern: "/v1/billing/status",
      surface: "tenant",
      billing: "exempt",
      handle: handleStatus,
    },
    {
      method: "POST",
      pattern: "/v1/billing/plans",
      surface: "tenant",
      billing: "exempt",
      handle: handlePlans,
    },
  ];
}
