import {
  applySubscription,
  attachWaitingSpecialPrice,
  clearCheckoutSlot,
  isReplayOutcome,
  linkSubscription,
  markOutcome,
  markSetupFeePaid,
  readAccount,
  reconcileCollection,
  recordReceived,
  BillingUnavailable,
  type ApplySubscriptionResult,
  type BillingErrorCode,
  type BillingEventOutcome,
  type StripeBilling,
  type StripeSubscription,
  type StripeWebhookEvent,
} from "@community-hub/billing";
import type { LogFields } from "@community-hub/observability";

import type { Checkout } from "./checkout.js";
import { presentedHostname, type GateRoute } from "./gate.js";

type BillingSql = Parameters<typeof recordReceived>[0];

type WebhookErrorCode =
  BillingErrorCode | "BILLING_ORGANISATION_MISMATCH" | "BILLING_INVOICED_SUBSCRIPTION";

function outcomeFromApplyResult(applyResult: ApplySubscriptionResult): {
  outcome: "processed" | "ignored";
  errorCode?: BillingErrorCode;
} {
  if (applyResult === "applied") {
    return { outcome: "processed" };
  }
  if (applyResult === "unknown_price") {
    return { outcome: "processed", errorCode: "BILLING_UNKNOWN_PRICE" };
  }
  return { outcome: "ignored" };
}

export type BillingLogFields = Pick<
  LogFields,
  | "operation"
  | "outcome"
  | "organisationId"
  | "stripeEventId"
  | "stripeEventType"
  | "errorCode"
  | "errorClass"
  | "status"
  | "duration"
  | "requestId"
  | "gatewayRequestId"
  | "hostname"
  | "reason"
>;

export type BillingWebhookDeps = {
  readonly checkout: Checkout<unknown>;
  readonly port: StripeBilling;
  readonly now: () => Date;
  readonly webhooksHostname: string;
  readonly log: (message: string, fields?: BillingLogFields) => void;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Every event type the endpoint handles. The Stripe Dashboard subscription for the webhook
 * endpoint is compared with this list after each apply (docs/runbooks/apply-staging-au.md).
 */
export const STRIPE_WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.expired",
  "checkout.session.async_payment_succeeded",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "invoice.payment_failed",
] as const;

export type HandledEventType = (typeof STRIPE_WEBHOOK_EVENTS)[number];

function isHandledEventType(type: string): type is HandledEventType {
  return (STRIPE_WEBHOOK_EVENTS as readonly string[]).includes(type);
}

type HandlerResult = {
  readonly outcome: "processed" | "ignored";
  readonly errorCode?: WebhookErrorCode | undefined;
};

type HandlerContext = {
  readonly event: StripeWebhookEvent;
  readonly deps: BillingWebhookDeps;
  // Tells the route which organisation the event is about, so a later failure is logged with it.
  readonly setOrganisation: (organisationId: string) => void;
};

type Handler = (context: HandlerContext) => Promise<HandlerResult>;

function organisationReference(event: StripeWebhookEvent): string | undefined {
  const reference = event.data.object.client_reference_id;
  return typeof reference === "string" && UUID_RE.test(reference) ? reference : undefined;
}

/**
 * Records the setup fee as paid when the session was paid and one of its lines is the fee
 * (tagged `setup_fee`). The write keeps the first time, so a replay changes nothing. A failed
 * line-item call throws, so the event stays received and Stripe's retry runs this again.
 */
async function recordSetupFee(
  { event, deps }: HandlerContext,
  organisationId: string,
): Promise<void> {
  if (event.data.object.payment_status !== "paid") {
    return;
  }
  const lines = await deps.port.checkoutSessionLineItems(event.data.object.id);
  if (!lines.some((line) => line.planKeyTag === "setup_fee")) {
    return;
  }
  await deps.checkout("platform", (sql) =>
    markSetupFeePaid(sql as BillingSql, organisationId, deps.now()),
  );
}

async function isSelfServe(context: HandlerContext, organisationId: string): Promise<boolean> {
  const account = await context.deps.checkout("platform", (sql) =>
    readAccount(sql as BillingSql, organisationId),
  );
  return account?.mode === "self_serve";
}

async function applyAndMap(
  { deps }: HandlerContext,
  subscriptionId: string,
): Promise<HandlerResult> {
  const applyResult = await deps.checkout("platform", (sql) =>
    applySubscription(sql as BillingSql, deps.port, subscriptionId, deps.now()),
  );
  return outcomeFromApplyResult(applyResult);
}

// Writes a waiting special price to Stripe where Checkout did not apply it (a trial, a start date, a
// custom price that returns to the list Price). Runs before the subscription is applied, so the
// state moves follow from what Stripe then shows. A Stripe failure throws, which answers 500 and
// leaves the event received for Stripe's retry; the retry finds the recorded schedule.
async function attachSpecialPrice(
  { deps }: HandlerContext,
  subscriptionId: string,
  sub: StripeSubscription,
): Promise<void> {
  const result = await deps.checkout("platform", (sql) =>
    attachWaitingSpecialPrice(
      { sql: sql as BillingSql, stripe: deps.port, now: deps.now() },
      subscriptionId,
      sub,
    ),
  );
  if (result === "retry") {
    throw new Error("BILLING_SPECIAL_PRICE_ATTACH_RETRY");
  }
  if (result === "failed" || result === "plan_changed") {
    deps.log("webhook_special_price", { operation: "stripe_webhook", outcome: "failed" });
  }
}

const handleCompleted: Handler = async (context) => {
  const { event, deps } = context;
  const obj = event.data.object;
  const orgId = organisationReference(event);
  if (orgId === undefined) {
    return { outcome: "ignored" };
  }
  context.setOrganisation(orgId);

  const customerId = typeof obj.customer === "string" ? obj.customer : undefined;
  const subscriptionId = typeof obj.subscription === "string" ? obj.subscription : undefined;
  if (customerId === undefined || subscriptionId === undefined) {
    // No subscription to link. The session is finished all the same.
    if (await isSelfServe(context, orgId)) {
      await deps.checkout("platform", (sql) => clearCheckoutSlot(sql as BillingSql, orgId, obj.id));
    }
    return { outcome: "ignored" };
  }

  // Re-read subscription from port to obtain current status and customer
  const sub = await deps.port.retrieveSubscription(subscriptionId);
  if (sub.organisationIdMetadata !== orgId || sub.customerId.length === 0) {
    return { outcome: "ignored", errorCode: "BILLING_ORGANISATION_MISMATCH" };
  }

  const linkResult = await deps.checkout("platform", (sql) =>
    linkSubscription(sql as BillingSql, orgId, sub.customerId, subscriptionId, sub.status),
  );

  let result: HandlerResult = { outcome: "ignored" };
  if (linkResult === "duplicate") {
    result = { outcome: "ignored", errorCode: "BILLING_DUPLICATE_SUBSCRIPTION" };
  } else if (linkResult === "invoiced") {
    // Stripe made a subscription for a client who pays by invoice. Nothing is cancelled here: the
    // code is for a person to look at.
    result = { outcome: "ignored", errorCode: "BILLING_INVOICED_SUBSCRIPTION" };
  } else if (linkResult === "linked") {
    await attachSpecialPrice(context, subscriptionId, sub);
    result = await applyAndMap(context, subscriptionId);

    // The subscription is linked now. When every community of the organisation
    // is suspended, collection is paused. A failure never changes this answer:
    // it is logged by kind and the ops organisation page shows the mismatch.
    let reconciled: string = "failed";
    try {
      reconciled = await deps.checkout("platform", (sql) =>
        reconcileCollection({ sql: sql as BillingSql, port: deps.port }, orgId, {
          eventId: event.id,
          now: deps.now(),
        }),
      );
    } catch {
      // The stage is the message; no ID, error text or personal data is logged.
      deps.log("webhook_reconcile_threw", {
        operation: "stripe_webhook",
        outcome: "failed",
      });
      reconciled = "threw";
    }
    if (reconciled === "failed") {
      deps.log("webhook_reconcile", {
        operation: "stripe_webhook",
        stripeEventId: event.id,
        stripeEventType: event.type,
        organisationId: orgId,
        outcome: "failed",
      });
    }
  }

  // The session is finished: free the organisation's slot (only if it still holds this
  // session), then record the fee. A paid session charged the fee whatever the link answered,
  // so a duplicate records it too. Invoiced and missing accounts are not self-serve and set
  // nothing.
  if (await isSelfServe(context, orgId)) {
    await deps.checkout("platform", (sql) => clearCheckoutSlot(sql as BillingSql, orgId, obj.id));
    await recordSetupFee(context, orgId);
  }
  return result;
};

const handleAsyncPaymentSucceeded: Handler = async (context) => {
  const orgId = organisationReference(context.event);
  if (orgId === undefined) {
    return { outcome: "ignored" };
  }
  context.setOrganisation(orgId);
  if (!(await isSelfServe(context, orgId))) {
    return { outcome: "ignored" };
  }
  await recordSetupFee(context, orgId);
  return { outcome: "processed" };
};

const handleExpired: Handler = async (context) => {
  const { event, deps } = context;
  const orgId = organisationReference(event);
  if (orgId === undefined) {
    return { outcome: "ignored" };
  }
  context.setOrganisation(orgId);
  await deps.checkout("platform", (sql) =>
    clearCheckoutSlot(sql as BillingSql, orgId, event.data.object.id),
  );
  return { outcome: "processed" };
};

const handleSubscriptionEvent: Handler = (context) =>
  applyAndMap(context, context.event.data.object.id);

// A new subscription: attach a waiting special price first (when it is linked already; otherwise the
// checkout event does it), then apply.
const handleSubscriptionCreated: Handler = async (context) => {
  const subscriptionId = context.event.data.object.id;
  const sub = await context.deps.port.retrieveSubscription(subscriptionId);
  await attachSpecialPrice(context, subscriptionId, sub);
  return applyAndMap(context, subscriptionId);
};

const handleInvoiceEvent: Handler = async (context) => {
  const { event, deps } = context;
  const subscriptionId = await deps.port.subscriptionForInvoice(event.data.object.id);
  if (subscriptionId === null || subscriptionId === undefined || subscriptionId === "") {
    return { outcome: "ignored" };
  }
  return applyAndMap(context, subscriptionId);
};

// A type cannot be handled without being listed, and a listed type cannot lack a handler.
export const webhookHandlers: Record<HandledEventType, Handler> = {
  "checkout.session.completed": handleCompleted,
  "checkout.session.expired": handleExpired,
  "checkout.session.async_payment_succeeded": handleAsyncPaymentSucceeded,
  "customer.subscription.created": handleSubscriptionCreated,
  "customer.subscription.updated": handleSubscriptionEvent,
  "customer.subscription.deleted": handleSubscriptionEvent,
  "invoice.paid": handleInvoiceEvent,
  "invoice.payment_failed": handleInvoiceEvent,
};

export function billingWebhookRoutes(deps: BillingWebhookDeps): GateRoute[] {
  return [
    {
      method: "POST",
      pattern: "/v1/stripe/webhook",
      surface: "tenant",
      billing: "exempt",
      largeBody: "webhooks",
      handle: async (request: Request): Promise<Response> => {
        // 1. Answer 404 unless the presented hostname is the webhooks hostname.
        const presented = presentedHostname(request);
        if (presented !== deps.webhooksHostname.toLowerCase()) {
          return new Response(null, { status: 404 });
        }

        // 2. Read the bytes with request.arrayBuffer().
        const buffer = await request.arrayBuffer();
        const rawBody = new Uint8Array(buffer);
        const header = request.headers.get("stripe-signature") ?? "";

        // 3. port.verifyEvent. Failure answers 400, and nothing is recorded; BillingUnavailable answers 503.
        let event: StripeWebhookEvent;
        try {
          event = await deps.port.verifyEvent(rawBody, header);
        } catch (error) {
          if (error instanceof BillingUnavailable) {
            return new Response(null, { status: 503 });
          }
          return new Response(null, { status: 400 });
        }

        // 4. recordReceived. For processed or ignored, answer 200.
        let initialOutcome: BillingEventOutcome;
        try {
          initialOutcome = await deps.checkout("platform", (sql) =>
            recordReceived(sql as BillingSql, event.id, event.type),
          );
        } catch {
          deps.log("webhook", {
            operation: "stripe_webhook",
            stripeEventId: event.id,
            stripeEventType: event.type,
            outcome: "failed",
          });
          return new Response(null, { status: 500 });
        }

        if (isReplayOutcome(initialOutcome)) {
          const replayOutcome = initialOutcome as "processed" | "ignored";
          deps.log("webhook", {
            operation: "stripe_webhook",
            stripeEventId: event.id,
            stripeEventType: event.type,
            outcome: replayOutcome,
          });
          return new Response(null, { status: 200 });
        }

        // 5. Dispatch
        let orgId: string | undefined;
        try {
          let outcome: "processed" | "ignored" = "ignored";
          let errorCode: WebhookErrorCode | undefined;

          if (isHandledEventType(event.type)) {
            const result = await webhookHandlers[event.type]({
              event,
              deps,
              setOrganisation: (id) => {
                orgId = id;
              },
            });
            outcome = result.outcome;
            errorCode = result.errorCode;
          }

          // 6. markOutcome, then answer 200.
          await deps.checkout("platform", (sql) =>
            markOutcome(sql as BillingSql, event.id, outcome),
          );

          const logFields: BillingLogFields = {
            operation: "stripe_webhook",
            stripeEventId: event.id,
            stripeEventType: event.type,
            outcome,
          };
          if (orgId !== undefined && UUID_RE.test(orgId)) {
            logFields.organisationId = orgId;
          }
          if (errorCode !== undefined) {
            logFields.errorCode = errorCode;
          }
          deps.log("webhook", logFields);

          return new Response(null, { status: 200 });
        } catch {
          // A thrown error answers 500 with an empty body and leaves the row received.
          const logFields: BillingLogFields = {
            operation: "stripe_webhook",
            stripeEventId: event.id,
            stripeEventType: event.type,
            outcome: "failed",
          };
          if (orgId !== undefined && UUID_RE.test(orgId)) {
            logFields.organisationId = orgId;
          }
          deps.log("webhook", logFields);
          return new Response(null, { status: 500 });
        }
      },
    },
  ];
}
