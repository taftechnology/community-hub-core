import { withAppTransaction } from "@community-hub/db";
import { isAllowedOriginIn } from "@community-hub/forms";
import {
  CheckoutRefusal,
  type CheckoutRefusalCode,
  type OpenCheckoutInput,
  type PaymentsRepository,
  type RateLimiter,
} from "@community-hub/giving";
import { PaymentError, type PaymentProvider } from "@community-hub/payments";
import { findCommunityOrganisationId, findGivingAccountByCommunity } from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import { checkEntitlement } from "./entitlement-guard.js";
import { GIVING_ENTITLEMENT, type GivingSql } from "./giving-route-kit.js";
import type { BillingLogFields } from "./index.js";
import { limiterHash } from "./public-submit-kit.js";
import type { TurnstileVerifier } from "./turnstile.js";

export type GivingCheckoutPorts = {
  readonly payments: PaymentsRepository;
  readonly limiter: RateLimiter;
};

export type GivingCommunityDeps = {
  checkout: Checkout<GivingSql>;
  now: () => Date;
  guardLog: (message: string, fields: BillingLogFields) => void;
};

export type StartGivingCheckoutDeps = GivingCommunityDeps & {
  ports: (sql: GivingSql) => GivingCheckoutPorts;
  provider: PaymentProvider;
  verifyTurnstile: TurnstileVerifier;
  /** The key the address is hashed under. Rejects when the giving secret cannot be read. */
  rateLimitKey: () => Promise<Uint8Array>;
};

export type StartGivingCheckoutInput = Pick<
  OpenCheckoutInput,
  "campaign" | "amountCents" | "frequency" | "splits" | "anonymous"
> & {
  readonly turnstileToken: string;
  readonly communityId: string;
  /** The website page's `Origin`, which must be one of the parish's websites. The app sends none. */
  readonly origin?: string | undefined;
  /** The caller's address. It goes into the limiter's keyed hash and nowhere else. */
  readonly address: string;
  /**
   * The full addresses Stripe sends the donor back to. Called after the limit and before any row is
   * written, so a failure to build them leaves nothing pending.
   */
  readonly returnUrls: () => Promise<{ readonly successUrl: string; readonly cancelUrl: string }>;
};

export type StartGivingCheckoutResult =
  | { readonly kind: "started"; readonly url: string }
  | { readonly kind: "turnstile_unavailable" }
  | { readonly kind: "turnstile_failed" }
  | { readonly kind: "community_not_found" }
  | { readonly kind: "rate_limited" }
  | { readonly kind: "refused"; readonly code: CheckoutRefusalCode }
  | { readonly kind: "recurring_not_available" }
  | { readonly kind: "payments_not_ready" }
  | { readonly kind: "provider_unavailable" }
  | { readonly kind: "unexpected" };

/** The community's scope and giving account, or null when it is unknown or has no giving. */
export async function resolveGivingCommunity(deps: GivingCommunityDeps, communityId: string) {
  const found = await deps.checkout("platform", async (sql) => {
    const orgId = await findCommunityOrganisationId(sql as never, communityId);
    if (orgId === null) {
      return null;
    }
    return { orgId, account: await findGivingAccountByCommunity(sql as never, communityId) };
  });
  if (found === null) {
    return null;
  }
  const { account } = found;
  const scope = { orgId: found.orgId, communityId };
  const entitled = await checkEntitlement(
    { checkout: deps.checkout as Checkout<unknown>, now: deps.now, guardLog: deps.guardLog },
    scope,
    GIVING_ENTITLEMENT,
  );
  return entitled ? { scope, account } : null;
}

/** One public checkout, for the website and the app. Never throws: the result says what happened. */
export async function startGivingCheckout(
  deps: StartGivingCheckoutDeps,
  input: StartGivingCheckoutInput,
): Promise<StartGivingCheckoutResult> {
  try {
    // 1. Turnstile. A missing secret or an unreachable Cloudflare takes no gift.
    const verdict = await deps.verifyTurnstile(input.turnstileToken);
    if (verdict === "unavailable") {
      return { kind: "turnstile_unavailable" };
    }
    if (verdict === "failed") {
      return { kind: "turnstile_failed" };
    }
    const found = await resolveGivingCommunity(deps, input.communityId);
    if (found === null) {
      return { kind: "community_not_found" };
    }
    const { scope, account } = found;
    const { origin } = input;
    if (origin !== undefined) {
      const listed = await deps.checkout("app", (sql) =>
        withAppTransaction(sql as never, scope, (tx) => isAllowedOriginIn(tx, origin)),
      );
      // The unknown community's answer, before anything is counted or written.
      if (!listed) {
        return { kind: "community_not_found" };
      }
    }
    // 2. Rate limit, per address and community, counted in the database.
    const key = await deps.rateLimitKey();
    const within = await deps.checkout("app", (sql) =>
      deps.ports(sql).limiter.hit(scope, limiterHash(key, scope.communityId, input.address)),
    );
    if (!within) {
      return { kind: "rate_limited" };
    }
    const { successUrl, cancelUrl } = await input.returnUrls();
    // 3 to 7. Campaign, payments, amount, frequency and splits; then the pending rows.
    const pending = await deps.checkout("app", (sql) =>
      deps.ports(sql).payments.openCheckout(scope, {
        campaign: input.campaign,
        amountCents: input.amountCents,
        frequency: input.frequency,
        splits: input.splits,
        anonymous: input.anonymous,
        stripeEmailsOff: account?.stripeEmailsOffConfirmedAt != null,
      }),
    );
    try {
      const session = await deps.provider.createCheckout(pending.providerAccountId, {
        reference: pending.reference,
        amountMinor: input.amountCents,
        frequency: input.frequency,
        description: pending.campaignTitle,
        successUrl,
        cancelUrl,
        collectBillingAddress: false,
      });
      await deps.checkout("app", (sql) =>
        deps.ports(sql).payments.attachSession(scope, pending.paymentId, session.providerRef),
      );
      return { kind: "started", url: session.url };
    } catch (error) {
      await deps.checkout("app", (sql) =>
        deps.ports(sql).payments.markFailed(scope, pending.paymentId),
      );
      throw error;
    }
  } catch (error) {
    if (error instanceof CheckoutRefusal) {
      return { kind: "refused", code: error.code };
    }
    if (error instanceof PaymentError) {
      if (error.code === "fee_not_supported") {
        return { kind: "recurring_not_available" };
      }
      if (error.code === "account_not_ready") {
        return { kind: "payments_not_ready" };
      }
      return { kind: "provider_unavailable" };
    }
    return { kind: "unexpected" };
  }
}
