import {
  openShopOrderIn,
  type BasketLine,
  type BuyerDetails,
  type ChangedLine,
  type ResolveBuyerContact,
  type ShopSealer,
} from "@community-hub/commerce";
import type { KmsPort } from "@community-hub/crypto";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FormsRateLimiter } from "@community-hub/forms";
import {
  CheckoutRefusal,
  openOrderPaymentIn,
  paymentsReadyIn,
  type PaymentsRepository,
} from "@community-hub/giving";
import { PaymentError, type PaymentProvider } from "@community-hub/payments";
import { openCommunityKeySession } from "@community-hub/people";

import { resolveContactIn } from "./forms-contact-port.js";
import { resolveGivingCommunity, type GivingCommunityDeps } from "./giving-checkout.js";
import type { PublicScope } from "./public-submit-kit.js";

/** The limits per caller and community, counted as the public forms count theirs. */
export const SHOP_LIMITS = {
  checkout: { name: "shop.checkout", windowSeconds: 60, limit: 10 },
  read: { name: "shop.read", windowSeconds: 60, limit: 60 },
} as const;

/**
 * The contact of a buyer, found or made as the other public forms do (`resolveContactIn`): one
 * visible adult is linked and never changed; a deleted contact and two matches are none. A child's
 * contact is never matched: the buyer gets a contact of their own.
 */
export function createBuyerContactResolver(options: {
  readonly kms: () => KmsPort;
  readonly keyArn: string;
  readonly now: () => Date;
}): ResolveBuyerContact {
  return async (tx, input) => {
    const session = await openCommunityKeySession(tx, options.kms(), options.keyArn, {
      create: true,
    });
    const { emailBidx, phoneBidx } = await session.contactIndexes({
      email: input.email,
      phone: input.phone ?? "",
    });
    // A typed email the people rules refused never links by phone.
    if (emailBidx === null) {
      return null;
    }
    const resolved = await resolveContactIn(options, tx, {
      names: { given: input.givenName, family: input.familyName },
      email: input.email,
      phone: phoneBidx === null ? null : input.phone,
      address: null,
      emailBidx,
      phoneBidx,
      source: "shop",
      submissionId: input.orderId,
    });
    return resolved.kind === "person" ? resolved.personId : null;
  };
}

export type ShopAccountDeps = GivingCommunityDeps & {
  /** `SHOP_PAYMENTS_ENABLED`. */
  readonly paymentsEnabled: boolean;
};

export type BuyDeps = ShopAccountDeps & {
  readonly sealer: ShopSealer;
  readonly provider: Pick<PaymentProvider, "createCheckout">;
  /** `origin` of the site buyers come back to, as for a gift. */
  readonly returnOrigin: () => Promise<string>;
  readonly limiter: (sql: unknown) => FormsRateLimiter;
  readonly payments: (sql: unknown) => Pick<PaymentsRepository, "attachSession" | "markFailed">;
};

export type BuyInput = {
  readonly lines: readonly BasketLine[];
  readonly expectedTotalCents: number;
  readonly buyer: BuyerDetails;
  readonly returnPath: string;
};

export type BuyResult =
  | { readonly kind: "pay"; readonly url: string }
  /** The switch, the package, the account, its emails or the pick-up text. Never which. */
  | { readonly kind: "not_taking_orders" }
  | {
      readonly kind: "basket_changed";
      readonly items: ChangedLine[];
      readonly totalCents: number;
    }
  | { readonly kind: "too_much" }
  | { readonly kind: "provider_unavailable" };

/** The community's account, when the switch is on and the package has Giving. */
export async function shopAccount(deps: ShopAccountDeps, communityId: string) {
  const giving = deps.paymentsEnabled ? await resolveGivingCommunity(deps, communityId) : null;
  return giving?.account ?? null;
}

/**
 * One order, after the route has found a community that may be written to. The order, its lines,
 * the buyer's sealed details and the pending payment are written together, and only then is
 * GivingJar asked for the payment page. When it won't open one, the payment is failed and the
 * order stays as any unpaid order does: its buyer is erased after 7 days.
 */
export async function buyFromShop(
  deps: BuyDeps,
  scope: PublicScope,
  input: BuyInput,
): Promise<BuyResult> {
  const account = await shopAccount(deps, scope.communityId);
  if (account === null) {
    return { kind: "not_taking_orders" };
  }
  // Read before any row is written, so that a failure leaves nothing pending.
  const origin = await deps.returnOrigin();
  const now = deps.now();
  const stripeEmailsOff = account.stripeEmailsOffConfirmedAt !== null;

  const made = await deps.checkout("app", (sql) =>
    withAppTransaction(sql as never, scope, async (tx: AppTransaction) => {
      if (!(await paymentsReadyIn(tx, scope, stripeEmailsOff))) {
        return { kind: "closed" as const };
      }
      return openShopOrderIn(tx, { sealer: deps.sealer, now }, scope, input, (order) =>
        openOrderPaymentIn(tx, scope, { ...order, stripeEmailsOff }, now),
      );
    }).catch((error: unknown) => {
      // The account stopped being ready between the check and the write.
      if (error instanceof CheckoutRefusal && error.code === "payments_not_ready") {
        return { kind: "closed" as const };
      }
      throw error;
    }),
  );
  if (made.kind === "closed") {
    return { kind: "not_taking_orders" };
  }
  if (made.kind !== "order") {
    return made;
  }

  const { payment } = made;
  const base = `${origin}${input.returnPath}`;
  try {
    const session = await deps.provider.createCheckout(payment.providerAccountId, {
      // Nothing about the buyer or the products goes to GivingJar: our reference, the total and
      // the order's number.
      reference: payment.reference,
      amountMinor: made.totalCents,
      frequency: "once",
      description: `Order ${made.number}`,
      successUrl: `${base}?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: base,
      collectBillingAddress: false,
      kind: "order",
    });
    await deps.checkout("app", (sql) =>
      deps.payments(sql).attachSession(scope, payment.paymentId, session.providerRef),
    );
    return { kind: "pay", url: session.url };
  } catch (error) {
    await deps.checkout("app", (sql) => deps.payments(sql).markFailed(scope, payment.paymentId));
    if (!(error instanceof PaymentError)) {
      throw error;
    }
    return error.code === "fee_not_supported" || error.code === "account_not_ready"
      ? { kind: "not_taking_orders" }
      : { kind: "provider_unavailable" };
  }
}
