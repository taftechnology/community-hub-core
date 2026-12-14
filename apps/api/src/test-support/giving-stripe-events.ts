// Synthetic Stripe Connect events, shaped as GivingJar's docs/api.md "Webhook guidance for core" and
// "Recurring gifts" describe them: snapshot events with `account` set, the reference on the
// Checkout Session and on a one-off PaymentIntent, and for a recurring gift only on the
// subscription (reached through `invoice.parent.subscription_details`). Every value is made up.

export const SYNTHETIC_API_VERSION = "2026-11-18.endive";

type Rec = Record<string, unknown>;

export type SyntheticEvent = {
  id: string;
  object: "event";
  api_version: string;
  created: number;
  livemode: false;
  type: string;
  account: string;
  data: { object: Rec };
};

export function stripeEvent(
  type: string,
  object: Rec,
  options: { id: string; account: string; apiVersion?: string },
): SyntheticEvent {
  return {
    id: options.id,
    object: "event",
    api_version: options.apiVersion ?? SYNTHETIC_API_VERSION,
    created: 1_797_217_200,
    livemode: false,
    type,
    account: options.account,
    data: { object },
  };
}

export function checkoutSession(input: {
  id?: string;
  reference: string;
  mode?: "payment" | "subscription";
  amount?: number;
  paymentStatus?: "paid" | "unpaid";
  paymentIntent?: string | null;
  subscription?: string | null;
  name?: string | null;
  email?: string | null;
  /** What GivingJar stored as `client_ref`: a community id, which the endpoint must not trust. */
  clientRef?: string;
}): Rec {
  const mode = input.mode ?? "payment";
  return {
    id: input.id ?? "cs_test_synthetic1",
    object: "checkout.session",
    mode,
    status: "complete",
    payment_status: input.paymentStatus ?? "paid",
    amount_total: input.amount ?? 5000,
    currency: "aud",
    payment_intent: mode === "payment" ? (input.paymentIntent ?? "pi_synthetic1") : null,
    subscription: mode === "subscription" ? (input.subscription ?? "sub_synthetic1") : null,
    customer_details: {
      name: input.name === undefined ? "Synthetic Donor" : input.name,
      email: input.email === undefined ? "synthetic.donor@example.test" : input.email,
    },
    metadata: { reference: input.reference, client_ref: input.clientRef ?? "synthetic-community" },
  };
}

export function paymentIntent(input: {
  id?: string;
  amount?: number;
  /** Set for a one-off gift. A recurring payment's PaymentIntent has no metadata. */
  reference?: string;
}): Rec {
  const amount = input.amount ?? 5000;
  return {
    id: input.id ?? "pi_synthetic1",
    object: "payment_intent",
    amount,
    amount_received: amount,
    currency: "aud",
    status: "succeeded",
    metadata:
      input.reference === undefined
        ? {}
        : { reference: input.reference, client_ref: "synthetic-community" },
  };
}

export function invoiceFailed(input: { reference: string; subscription?: string }): Rec {
  return {
    id: "in_synthetic1",
    object: "invoice",
    metadata: {},
    parent: {
      type: "subscription_details",
      subscription_details: {
        subscription: input.subscription ?? "sub_synthetic1",
        metadata: { reference: input.reference, client_ref: "synthetic-community" },
      },
    },
  };
}

export function subscription(input: {
  id?: string;
  status: string;
  reference?: string;
  /** Epoch seconds. */
  periodEnd?: number;
}): Rec {
  return {
    id: input.id ?? "sub_synthetic1",
    object: "subscription",
    status: input.status,
    metadata:
      input.reference === undefined
        ? {}
        : { reference: input.reference, client_ref: "synthetic-community" },
    items: {
      object: "list",
      data: [{ id: "si_synthetic1", current_period_end: input.periodEnd ?? 1_799_809_200 }],
    },
  };
}

export function charge(input: {
  paymentIntent?: string;
  amount?: number;
  amountRefunded: number;
  /** The refunds the charge lists, oldest first. */
  refunds?: { id: string; amount: number }[];
}): Rec {
  return {
    ...(input.refunds === undefined ? {} : { refunds: { object: "list", data: input.refunds } }),
    id: "ch_synthetic1",
    object: "charge",
    amount: input.amount ?? 5000,
    amount_refunded: input.amountRefunded,
    payment_intent: input.paymentIntent ?? "pi_synthetic1",
    metadata: {},
  };
}

export function dispute(input: { paymentIntent?: string; status: string }): Rec {
  return {
    id: "dp_synthetic1",
    object: "dispute",
    status: input.status,
    payment_intent: input.paymentIntent ?? "pi_synthetic1",
    charge: "ch_synthetic1",
    metadata: {},
  };
}

export function account(input: { id: string }): Rec {
  return { id: input.id, object: "account" };
}
