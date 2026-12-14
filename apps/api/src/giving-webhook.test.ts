import { describe, expect, it } from "vitest";

import {
  GIVING_STRIPE_API_VERSION,
  STRIPE_CONNECT_EVENTS,
  toLedgerEvent,
  type ConnectEventType,
} from "./giving-webhook.js";
import * as fx from "./test-support/giving-stripe-events.js";

describe("the Connect event list", () => {
  it("is exactly the eleven types of the spec, and the endpoint's API version is pinned", () => {
    expect([...STRIPE_CONNECT_EVENTS]).toEqual([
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
    ]);
    expect(GIVING_STRIPE_API_VERSION).toBe("2026-11-18.endive");
    expect(fx.SYNTHETIC_API_VERSION).toBe(GIVING_STRIPE_API_VERSION);
  });

  it("maps a fixture of every type to a ledger event", () => {
    const fixtures: Record<ConnectEventType, Record<string, unknown>> = {
      "checkout.session.completed": fx.checkoutSession({ reference: "gv_synthetic1" }),
      "checkout.session.expired": fx.checkoutSession({ reference: "gv_synthetic1" }),
      "payment_intent.payment_failed": fx.paymentIntent({ reference: "gv_synthetic1" }),
      "payment_intent.succeeded": fx.paymentIntent({}),
      "invoice.payment_failed": fx.invoiceFailed({ reference: "gv_synthetic1" }),
      "customer.subscription.updated": fx.subscription({ status: "active" }),
      "customer.subscription.deleted": fx.subscription({ status: "canceled" }),
      "charge.refunded": fx.charge({ amountRefunded: 100 }),
      "charge.dispute.created": fx.dispute({ status: "needs_response" }),
      "charge.dispute.closed": fx.dispute({ status: "lost" }),
      "account.updated": fx.account({ id: "acct_synthetic1" }),
    };
    for (const type of STRIPE_CONNECT_EVENTS) {
      expect(toLedgerEvent(type, fixtures[type]), type).not.toBeNull();
    }
  });
});

describe("toLedgerEvent", () => {
  it("reads a one-off payment's reference and a recurring payment's lack of one", () => {
    expect(
      toLedgerEvent(
        "payment_intent.succeeded",
        fx.paymentIntent({ id: "pi_a", reference: "gv_x1234567" }),
      ),
    ).toMatchObject({ reference: "gv_x1234567", paymentIntentId: "pi_a" });
    expect(
      toLedgerEvent("payment_intent.succeeded", fx.paymentIntent({ id: "pi_b" })),
    ).toMatchObject({
      reference: null,
    });
  });

  it("takes a recurring failure's reference from the invoice's subscription details", () => {
    expect(
      toLedgerEvent(
        "invoice.payment_failed",
        fx.invoiceFailed({ reference: "gv_x1234567", subscription: "sub_a" }),
      ),
    ).toEqual({ kind: "invoice_failed", reference: "gv_x1234567", subscriptionId: "sub_a" });
  });

  it("reads the period end from the subscription's first item", () => {
    expect(
      toLedgerEvent(
        "customer.subscription.updated",
        fx.subscription({ status: "active", periodEnd: 1_800_000_000 }),
      ),
    ).toMatchObject({ nextPaymentAt: new Date(1_800_000_000 * 1000) });
  });

  it("maps dispute closings, and reads no account status from account.updated", () => {
    expect(toLedgerEvent("charge.dispute.closed", fx.dispute({ status: "won" }))).toMatchObject({
      outcome: "won",
    });
    expect(
      toLedgerEvent("charge.dispute.closed", fx.dispute({ status: "warning_closed" })),
    ).toMatchObject({ outcome: "won" });
    expect(toLedgerEvent("charge.dispute.closed", fx.dispute({ status: "lost" }))).toMatchObject({
      outcome: "lost",
    });
    expect(
      toLedgerEvent("charge.dispute.closed", fx.dispute({ status: "charge_refunded" })),
    ).toMatchObject({ outcome: "other" });
    expect(
      toLedgerEvent("account.updated", { ...fx.account({ id: "acct_x" }), charges_enabled: true }),
    ).toEqual({ kind: "account_updated" });
  });

  it("ignores events that cannot be matched: no reference, no intent, an odd mode", () => {
    expect(toLedgerEvent("payment_intent.payment_failed", fx.paymentIntent({}))).toBeNull();
    expect(toLedgerEvent("checkout.session.expired", { id: "cs_a", metadata: {} })).toBeNull();
    expect(toLedgerEvent("charge.refunded", { amount_refunded: 5 })).toBeNull();
    expect(
      toLedgerEvent("checkout.session.completed", {
        ...fx.checkoutSession({ reference: "gv_x1234567" }),
        mode: "setup",
      }),
    ).toBeNull();
  });

  it("carries the donor from customer_details and nothing else about them", () => {
    const event = toLedgerEvent(
      "checkout.session.completed",
      fx.checkoutSession({
        reference: "gv_x1234567",
        name: "Synthetic Name",
        email: "s@example.test",
      }),
    );
    expect(event).toMatchObject({ donor: { name: "Synthetic Name", email: "s@example.test" } });
  });
});
