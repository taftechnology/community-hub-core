import type { LedgerEvent, LedgerOutcome, LedgerRepository } from "@community-hub/giving";
import { findGivingAccount } from "@community-hub/tenancy";
import Stripe from "stripe";

import type { Checkout } from "./checkout.js";
import { presentedHostname, type GateRoute } from "./gate.js";
import type { BillingLogFields } from "./index.js";

/** The Stripe API version the Connect endpoint is created with, as GivingJar's own calls use. */
export const GIVING_STRIPE_API_VERSION = "2026-11-18.endive" as const;

export const GIVING_WEBHOOK_PATH = "/v1/webhooks/giving/stripe";

/**
 * Every event type the Connect endpoint handles. The Stripe dashboard subscription for the
 * endpoint is compared with this list at each apply (the staging runbook).
 */
export const STRIPE_CONNECT_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "payment_intent.payment_failed",
  "payment_intent.succeeded",
  "invoice.payment_failed",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "charge.refunded",
  "charge.dispute.created",
  "charge.dispute.closed",
  "account.updated",
] as const;

export type ConnectEventType = (typeof STRIPE_CONNECT_EVENTS)[number];

function isConnectEvent(type: string): type is ConnectEventType {
  return (STRIPE_CONNECT_EVENTS as readonly string[]).includes(type);
}

const TOLERANCE_SECONDS = 300;

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : undefined;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

function listedRefunds(value: unknown): { id: string; amountCents: number }[] {
  const data = rec(value)?.data;
  if (!Array.isArray(data)) {
    return [];
  }
  const out: { id: string; amountCents: number }[] = [];
  for (const item of data) {
    const id = str(rec(item)?.id);
    const amount = int(rec(item)?.amount);
    if (id !== null && amount !== null) {
      out.push({ id, amountCents: amount });
    }
  }
  return out;
}

function reference(metadata: unknown): string | null {
  return str(rec(metadata)?.reference);
}

/**
 * Reduces an event's object to the fields the ledger reads. No Stripe status is parsed for an
 * account: `account.updated` only says to read the account again. A shape the ledger cannot use
 * gives null, and the endpoint answers 200 and ignores the event.
 */
export function toLedgerEvent(type: ConnectEventType, object: Rec): LedgerEvent | null {
  switch (type) {
    case "checkout.session.completed": {
      const ref = reference(object.metadata);
      const mode = object.mode;
      const amount = int(object.amount_total);
      if (ref === null || (mode !== "payment" && mode !== "subscription") || amount === null) {
        return null;
      }
      const details = rec(object.customer_details);
      return {
        kind: "session_completed",
        reference: ref,
        mode,
        paid: object.payment_status === "paid",
        amountCents: amount,
        paymentIntentId: str(object.payment_intent),
        subscriptionId: str(object.subscription),
        donor: { name: str(details?.name), email: str(details?.email) },
      };
    }
    case "checkout.session.expired": {
      const ref = reference(object.metadata);
      return ref === null ? null : { kind: "session_expired", reference: ref };
    }
    case "payment_intent.payment_failed": {
      // A recurring payment carries no reference: its failure arrives as invoice.payment_failed.
      const ref = reference(object.metadata);
      return ref === null ? null : { kind: "payment_failed", reference: ref };
    }
    case "payment_intent.succeeded": {
      const id = str(object.id);
      const amount = int(object.amount_received) ?? int(object.amount);
      if (id === null || amount === null) {
        return null;
      }
      return {
        kind: "payment_succeeded",
        paymentIntentId: id,
        reference: reference(object.metadata),
        amountCents: amount,
      };
    }
    case "invoice.payment_failed": {
      const details = rec(rec(object.parent)?.subscription_details);
      const ref = reference(details?.metadata);
      return ref === null
        ? null
        : { kind: "invoice_failed", reference: ref, subscriptionId: str(details?.subscription) };
    }
    case "customer.subscription.updated": {
      const id = str(object.id);
      const status = str(object.status);
      if (id === null || status === null) {
        return null;
      }
      const items = rec(object.items);
      const first = Array.isArray(items?.data) ? rec(items.data[0]) : undefined;
      const end = int(first?.current_period_end);
      return {
        kind: "subscription_updated",
        subscriptionId: id,
        reference: reference(object.metadata),
        status,
        nextPaymentAt: end === null ? null : new Date(end * 1000),
      };
    }
    case "customer.subscription.deleted": {
      const id = str(object.id);
      return id === null
        ? null
        : {
            kind: "subscription_deleted",
            subscriptionId: id,
            reference: reference(object.metadata),
          };
    }
    case "charge.refunded": {
      const intent = str(object.payment_intent);
      const refunded = int(object.amount_refunded);
      return intent === null || refunded === null
        ? null
        : {
            kind: "charge_refunded",
            paymentIntentId: intent,
            refundedCents: refunded,
            chargeId: str(object.id),
            refunds: listedRefunds(object.refunds),
          };
    }
    case "charge.dispute.created": {
      const intent = str(object.payment_intent);
      return intent === null ? null : { kind: "dispute_created", paymentIntentId: intent };
    }
    case "charge.dispute.closed": {
      const intent = str(object.payment_intent);
      if (intent === null) {
        return null;
      }
      const status = object.status;
      const outcome =
        status === "won" || status === "warning_closed"
          ? "won"
          : status === "lost"
            ? "lost"
            : "other";
      return { kind: "dispute_closed", paymentIntentId: intent, outcome };
    }
    case "account.updated":
      return { kind: "account_updated" };
  }
}

export type GivingWebhookDeps = {
  readonly checkout: Checkout<unknown>;
  readonly webhooksHostname: string;
  /** The Connect endpoint's signing secret. Rejects when the giving secret cannot be read. */
  readonly webhookSecret: () => Promise<string>;
  readonly ledger: (sql: unknown) => LedgerRepository;
  /**
   * Runs after an event has committed, for work that must not sit inside the event's transaction,
   * such as sending receipts. A failure here never fails the event: what it left undone stays
   * pending and the next event picks it up.
   */
  readonly afterProcessed?: (
    sql: unknown,
    scope: { orgId: string; communityId: string },
  ) => Promise<void>;
  readonly log: (message: string, fields?: BillingLogFields) => void;
};

type LogOutcomeName = "processed" | "ignored" | "failed" | "rejected";

export function givingWebhookRoutes(deps: GivingWebhookDeps): GateRoute[] {
  const host = deps.webhooksHostname.toLowerCase();

  // Fixed fields only: the event id and type, an outcome. Never a name, an email, an amount or an
  // account id.
  function record(
    message: string,
    outcome: LogOutcomeName,
    event?: { id: string; type: string },
  ): void {
    deps.log(message, {
      operation: "stripe_webhook",
      outcome,
      ...(event === undefined ? {} : { stripeEventId: event.id, stripeEventType: event.type }),
    });
  }

  const handle: GateRoute["handle"] = async (request) => {
    // 1. Only the webhooks hostname answers.
    if (presentedHostname(request) !== host) {
      return new Response(null, { status: 404 });
    }

    // 2. The signature is checked over the exact bytes.
    const rawBody = Buffer.from(await request.arrayBuffer());
    const header = request.headers.get("stripe-signature") ?? "";
    let secret: string;
    try {
      secret = await deps.webhookSecret();
    } catch {
      record("giving_webhook", "failed");
      return new Response(null, { status: 503 });
    }
    let event: Stripe.Event;
    try {
      event = Stripe.webhooks.constructEvent(rawBody, header, secret, TOLERANCE_SECONDS);
    } catch {
      record("giving_webhook", "rejected");
      return new Response(null, { status: 400 });
    }
    const info = { id: event.id, type: event.type };

    // A payload in another API version has a shape this endpoint was not written for. It fails
    // loudly in Stripe's dashboard rather than being read wrongly.
    if (typeof event.api_version === "string" && event.api_version !== GIVING_STRIPE_API_VERSION) {
      record("giving_webhook", "rejected", info);
      return new Response(null, { status: 400 });
    }

    // 3. Other event types, and events that are not from a connected account, are ignored.
    const accountId = typeof event.account === "string" ? event.account : null;
    const object = rec(event.data.object);
    if (!isConnectEvent(event.type) || accountId === null || object === undefined) {
      record("giving_webhook", "ignored", info);
      return new Response(null, { status: 200 });
    }

    try {
      // 4. The community comes from the connected account, never from the payload.
      const found = await deps.checkout("platform", (sql) =>
        findGivingAccount(sql as never, accountId),
      );
      if (found === null) {
        record("giving_webhook_unknown_account", "ignored", info);
        return new Response(null, { status: 200 });
      }
      const ledgerEvent = toLedgerEvent(event.type, object);
      if (ledgerEvent === null) {
        record("giving_webhook_unusable", "ignored", info);
        return new Response(null, { status: 200 });
      }

      // 5. The event row and the effect are one transaction in the community's scope.
      const scope = { orgId: found.organisationId, communityId: found.communityId };
      const outcome: LedgerOutcome = await deps.checkout("app", (sql) =>
        deps
          .ledger(sql)
          .apply(scope, { eventId: event.id, type: event.type, accountId }, ledgerEvent),
      );
      if (outcome === "processed" && deps.afterProcessed !== undefined) {
        const after = deps.afterProcessed;
        try {
          await deps.checkout("app", (sql) => after(sql, scope));
        } catch {
          record("giving_webhook_after", "failed", info);
        }
      }
      if (outcome === "unmatched") {
        record("giving_webhook_unmatched", "ignored", info);
      } else {
        record("giving_webhook", outcome === "processed" ? "processed" : "ignored", info);
      }
      return new Response(null, { status: 200 });
    } catch {
      // Nothing about the failure is logged beyond the event: Stripe retries.
      record("giving_webhook", "failed", info);
      return new Response(null, { status: 500 });
    }
  };

  return [
    {
      method: "POST",
      pattern: GIVING_WEBHOOK_PATH,
      surface: "tenant",
      billing: "exempt",
      largeBody: "webhooks",
      handle,
    },
  ];
}
