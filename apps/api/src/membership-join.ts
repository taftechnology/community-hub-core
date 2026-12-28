import type { KmsPort } from "@community-hub/crypto";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import type { FormsRateLimiter } from "@community-hub/forms";
import {
  CheckoutRefusal,
  openMembershipPaymentIn,
  paymentsReadyIn,
  type PaymentsRepository,
} from "@community-hub/giving";
import {
  DEFAULT_MEMBERSHIP_ZONE,
  forgetRefusedRequestIn,
  joinWithoutPaymentIn,
  openJoinRequestIn,
  parseJoinDetails,
  quoteJoinIn,
  todayIn,
  type JoinDetails,
  type MembershipSealer,
  type RawJoinDetails,
  type ResolveMemberContact,
} from "@community-hub/membership";
import { PaymentError, type PaymentProvider } from "@community-hub/payments";
import { openCommunityKeySession } from "@community-hub/people";

import { storedZone } from "./community-zone.js";
import { resolveContactIn } from "./forms-contact-port.js";
import { resolveGivingCommunity, type GivingCommunityDeps } from "./giving-checkout.js";
import type { PublicScope } from "./public-submit-kit.js";

/** The limits per caller and community, counted as the public forms count theirs. */
export const MEMBERSHIP_LIMITS = {
  join: { name: "membership.join", windowSeconds: 60, limit: 10 },
  read: { name: "membership.read", windowSeconds: 60, limit: 60 },
} as const;

/** The smallest payment the ledger takes: A$1. */
const SMALLEST_PAYMENT_CENTS = 100;

/**
 * The contact of a payer, found or made as the other public forms do (`resolveContactIn`): one
 * visible adult is linked and never changed; a deleted contact and two matches are none. A child's
 * contact is never matched: the payer gets a contact of their own.
 */
export function createMemberContactResolver(options: {
  readonly kms: () => KmsPort;
  readonly keyArn: string;
  readonly now: () => Date;
}): ResolveMemberContact {
  return async (tx, input) => {
    const session = await openCommunityKeySession(tx, options.kms(), options.keyArn, {
      create: true,
    });
    const { emailBidx, phoneBidx } = await session.contactIndexes({
      email: input.email,
      phone: input.phone,
    });
    // A typed email the people rules refused never links by phone.
    if (input.email.trim() !== "" && emailBidx === null) {
      return null;
    }
    const resolved = await resolveContactIn(options, tx, {
      names: { given: input.givenName, family: input.familyName },
      email: emailBidx === null ? null : input.email,
      phone: phoneBidx === null ? null : input.phone,
      address: null,
      emailBidx,
      phoneBidx,
      source: "membership",
      submissionId: input.requestId,
    });
    return resolved.kind === "person" ? resolved.personId : null;
  };
}

// Values the rules accept, to ask them about one typed field at a time.
const ACCEPTED: RawJoinDetails = {
  name: "Given Family",
  email: "a@example.org",
  phone: "0400000000",
  notes: null,
};

function accepted(input: RawJoinDetails): JoinDetails | null {
  try {
    return parseJoinDetails(input);
  } catch {
    return null;
  }
}

/** The details as they are kept, or the names of the fields the rules refuse. Never a value. */
export function judgeJoinDetails(
  input: RawJoinDetails,
): { ok: true; details: JoinDetails } | { ok: false; fields: string[] } {
  const details = accepted(input);
  if (details !== null) {
    return { ok: true, details };
  }
  const fields = (["name", "email", "phone", "notes"] as const).filter(
    (field) => accepted({ ...ACCEPTED, [field]: input[field] }) === null,
  );
  return { ok: false, fields };
}

export type JoinDeps = GivingCommunityDeps & {
  /** `MEMBERSHIP_PAYMENTS_ENABLED`. */
  readonly paymentsEnabled: boolean;
  readonly sealer: MembershipSealer;
  readonly resolveContact: ResolveMemberContact;
  readonly provider: Pick<PaymentProvider, "createCheckout">;
  /** `origin` of the site payers come back to, as for a gift. */
  readonly returnOrigin: () => Promise<string>;
  readonly limiter: (sql: unknown) => FormsRateLimiter;
  readonly payments: (sql: unknown) => Pick<PaymentsRepository, "attachSession" | "markFailed">;
};

export type JoinInput = {
  readonly planId: string;
  readonly startsOn: string | undefined;
  readonly details: JoinDetails;
  readonly returnPath: string;
};

export type JoinResult =
  | { readonly kind: "pay"; readonly url: string }
  | { readonly kind: "saved" }
  | { readonly kind: "provider_unavailable" };

/**
 * One joining, after the route has found a published plan in a community that may be written to.
 * Payment is offered when the service switch is on, the package has Giving, the parish can take a
 * payment and the price is at least A$1; otherwise the person is saved as Pending, and the answer
 * does not say which of those it was. The same happens when the account stops being ready, or
 * GivingJar refuses to open the payment page for this account or its fee. Throws
 * `MembershipError` for a start date or a plan the rules refuse.
 */
export async function joinParish(
  deps: JoinDeps,
  scope: PublicScope,
  input: JoinInput,
): Promise<JoinResult> {
  const giving = deps.paymentsEnabled
    ? await resolveGivingCommunity(deps, scope.communityId)
    : null;
  const account = giving?.account ?? null;
  // Read before any row is written, so that a failure leaves nothing pending.
  const origin = account === null ? null : await deps.returnOrigin();
  const zone = await deps.checkout("app", (sql) => storedZone(sql as never, scope));
  const now = deps.now();
  const asked = {
    planId: input.planId,
    startsOn: input.startsOn,
    today: todayIn(now, zone ?? DEFAULT_MEMBERSHIP_ZONE),
    details: input.details,
  };

  // A Pending member, for every way payment can't be offered. After a refused payment page, the
  // attempt's request first loses the payer's details, so the person is kept once.
  const saveWithoutPayment = (refused?: { requestId: string; paymentId: string }) =>
    deps.checkout("app", (sql) =>
      withAppTransaction(sql as never, scope, async (tx: AppTransaction) => {
        if (refused !== undefined && !(await forgetRefusedRequestIn(tx, scope, refused))) {
          // Never answer "saved" when nothing was.
          throw new Error("the refused request could not be cleared");
        }
        await joinWithoutPaymentIn(
          tx,
          { sealer: deps.sealer, now: () => now, resolveContact: deps.resolveContact },
          scope,
          asked,
        );
      }),
    );

  const made = await deps.checkout("app", (sql) =>
    withAppTransaction(sql as never, scope, async (tx: AppTransaction) => {
      const quote = await quoteJoinIn(tx, asked);
      const stripeEmailsOff = account !== null && account.stripeEmailsOffConfirmedAt !== null;
      const offered =
        account !== null &&
        quote.amountCents >= SMALLEST_PAYMENT_CENTS &&
        (await paymentsReadyIn(tx, scope, stripeEmailsOff));
      if (!offered) {
        await joinWithoutPaymentIn(
          tx,
          { sealer: deps.sealer, now: () => now, resolveContact: deps.resolveContact },
          scope,
          asked,
        );
        return null;
      }
      return openJoinRequestIn(
        tx,
        { sealer: deps.sealer, now: () => now },
        asked,
        ({ requestId, amountCents }) =>
          openMembershipPaymentIn(tx, scope, { requestId, amountCents, stripeEmailsOff }, now),
      );
    }).catch((error: unknown) => {
      // The account stopped being ready between the check and the write.
      if (error instanceof CheckoutRefusal && error.code === "payments_not_ready") {
        return "not_ready" as const;
      }
      throw error;
    }),
  );
  if (made === "not_ready") {
    await saveWithoutPayment();
  }
  if (made === null || made === "not_ready") {
    return { kind: "saved" };
  }

  const { requestId, payment, quote } = made;
  const base = `${origin}${input.returnPath}`;
  try {
    const session = await deps.provider.createCheckout(payment.providerAccountId, {
      // Nothing about the person goes to GivingJar: the plan's name, the price and our reference.
      reference: payment.reference,
      amountMinor: quote.amountCents,
      frequency: quote.planType === "monthly" ? "month" : "once",
      description: quote.planName,
      successUrl: `${base}?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: base,
      collectBillingAddress: false,
      kind: "membership",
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
    if (error.code === "fee_not_supported" || error.code === "account_not_ready") {
      await saveWithoutPayment({ requestId, paymentId: payment.paymentId });
      return { kind: "saved" };
    }
    return { kind: "provider_unavailable" };
  }
}
