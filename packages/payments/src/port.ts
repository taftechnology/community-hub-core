/**
 * The payment port (architecture §14.2). Core sends the provider references, amounts, ids and URLs
 * only. A donor's name, email, phone or address never crosses this port (ADR 0033).
 *
 * `verifyWebhook` is in the architecture's interface but stays in core: the Stripe Connect webhook
 * is checked in `apps/api` (`giving-webhook.ts`), not by the provider adapter.
 */

export type CommunityRef = {
  /** The community's opaque id. GivingJar stores it as `client_ref`. */
  readonly clientRef: string;
  /** Public text, 1 to 120 characters. No `@`, no web address, no run of digits. */
  readonly displayName: string;
};

export type CapabilityStatus = "active" | "pending" | "inactive";

export type PlatformFee = {
  readonly type: "none" | "percent" | "fixed";
  readonly percentBasisPoints: number | null;
  readonly fixedMinor: number | null;
  readonly gstInclusive: boolean;
};

export type AccountStatus = {
  readonly charges: CapabilityStatus;
  readonly payouts: CapabilityStatus;
  /** A count. The requirements' descriptions name identity fields, so they are never returned. */
  readonly requirementsDue: number;
  /** `YYYY-MM-DD` of the earliest deadline, or null. */
  readonly requirementsDeadline: string | null;
  readonly fee: PlatformFee;
};

export type Frequency = "once" | "week" | "month" | "year";

export type CheckoutInput = {
  /** Core's ledger reference. It is also the idempotency id, so a retry is one checkout. */
  readonly reference: string;
  /** Integer cents. The donor pays exactly this. */
  readonly amountMinor: number;
  /** Public text shown on Stripe's page. */
  readonly description: string;
  readonly successUrl: string;
  readonly cancelUrl: string;
  /** Asks Stripe to require a billing address, for tax receipts. */
  readonly collectBillingAddress?: boolean;
} & (
  | {
      readonly frequency: Frequency;
      /** Says the payment is a membership fee. Absent for a gift, and then not sent at all. */
      readonly kind?: "membership";
    }
  | {
      /** A shop order is paid once, never by a repeat. */
      readonly frequency: "once";
      readonly kind: "order";
    }
);

export type CheckoutResult = {
  /** Stripe's Checkout Session id. */
  readonly providerRef: string;
  readonly url: string;
  readonly expiresAt: string;
};

export type RefundResult = {
  readonly refundId: string;
  readonly status: string;
  readonly amountMinor: number;
};

export type NormalisedPayment = {
  readonly status: string;
  readonly amountMinor: number;
  readonly amountRefundedMinor: number;
  readonly currency: string;
  readonly feeMinor: number;
  /** Null until Stripe's balance transaction exists. */
  readonly stripeFeeMinor: number | null;
  readonly stripeGstMinor: number | null;
  readonly netMinor: number | null;
  readonly created: string;
  readonly reference: string | null;
  readonly subscriptionId: string | null;
};

export interface PaymentProvider {
  readonly key: string;

  /** Creates the connected account once per community (the provider returns the same one on a repeat). */
  onboardCommunity(community: CommunityRef): Promise<{ accountRef: string }>;
  /** A single-use link that expires after 5 minutes. Create it only when the parish clicks. */
  onboardingLink(
    accountRef: string,
    returnUrl: string,
    refreshUrl: string,
  ): Promise<{ url: string }>;
  dashboardLink(accountRef: string): Promise<{ url: string }>;
  getAccountStatus(accountRef: string): Promise<AccountStatus>;

  /** One-off or recurring, by `frequency`. */
  createCheckout(accountRef: string, input: CheckoutInput): Promise<CheckoutResult>;
  /**
   * Cancels a recurring gift now. `recurringId` is the recurring row's id, used for the idempotency
   * key.
   */
  cancelRecurring(accountRef: string, providerRef: string, recurringId: string): Promise<void>;
  /**
   * `providerRef` is the PaymentIntent id and `refundId` the refund row's id, used for the
   * idempotency key. Two refund ids give two keys; a retry of one refund reuses its key.
   * Omit `amountMinor` for a full refund.
   */
  refund(
    accountRef: string,
    providerRef: string,
    refundId: string,
    amountMinor?: number,
  ): Promise<RefundResult>;
  getPayment(accountRef: string, providerRef: string): Promise<NormalisedPayment>;
  /** Returns the platform fee on a payment whose dispute was lost. A second call returns nothing more. */
  refundPlatformFee(accountRef: string, paymentIntentId: string): Promise<void>;
}
