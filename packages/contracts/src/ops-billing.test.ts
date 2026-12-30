import { describe, expect, it } from "vitest";

import {
  opsBillingOrganisationDetailResponse,
  opsSetupFeeOverrideBody,
  opsSpecialPriceCancelBody,
  opsSpecialPriceSetBody,
} from "./ops-billing.js";

const assertion = {
  credentialId: "AAAA",
  clientDataJSON: "AAAA",
  authenticatorData: "AAAA",
  signature: "AAAA",
};
const organisationId = "11111111-1111-4111-8111-111111111111";
const setBody = {
  organisationId,
  kind: "percent_off",
  percentOff: 50,
  amountMinor: null,
  duration: "months",
  durationMonths: 3,
  starts: "next_invoice",
  startsOn: null,
  reason: "partner",
  invoiceLabel: "Partner discount",
  ticketReference: "SUP-1234",
  assertion,
};

describe("the special pricing bodies", () => {
  it("accepts a well-formed set body", () => {
    expect(opsSpecialPriceSetBody.safeParse(setBody).success).toBe(true);
  });

  it("refuses an unknown key, a bad reason, a bad label and a missing ticket (S7, S11)", () => {
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, extra: 1 }).success).toBe(false);
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, reason: "because" }).success).toBe(false);
    expect(
      opsSpecialPriceSetBody.safeParse({ ...setBody, invoiceLabel: "Mate's rate!" }).success,
    ).toBe(false);
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, invoiceLabel: "" }).success).toBe(false);
    expect(
      opsSpecialPriceSetBody.safeParse({ ...setBody, invoiceLabel: "a".repeat(41) }).success,
    ).toBe(false);
    const noTicket: Record<string, unknown> = { ...setBody };
    delete noTicket.ticketReference;
    expect(opsSpecialPriceSetBody.safeParse(noTicket).success).toBe(false);
  });

  it("refuses a fraction of a cent, a percentage over 100 and months outside 2 to 36", () => {
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, percentOff: 101 }).success).toBe(false);
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, percentOff: 12.5 }).success).toBe(false);
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, durationMonths: 1 }).success).toBe(false);
    expect(opsSpecialPriceSetBody.safeParse({ ...setBody, durationMonths: 37 }).success).toBe(
      false,
    );
    expect(
      opsSpecialPriceSetBody.safeParse({
        ...setBody,
        kind: "amount_off",
        percentOff: null,
        amountMinor: 10.5,
      }).success,
    ).toBe(false);
  });

  it("cancel and the fee override need a passkey and a ticket", () => {
    expect(
      opsSpecialPriceCancelBody.safeParse({
        organisationId,
        ticketReference: "SUP-1234",
        assertion,
      }).success,
    ).toBe(true);
    expect(
      opsSpecialPriceCancelBody.safeParse({ organisationId, ticketReference: "SUP-1234" }).success,
    ).toBe(false);
    expect(
      opsSetupFeeOverrideBody.safeParse({
        organisationId,
        mode: "waive",
        amountMinor: null,
        reason: "hardship",
        ticketReference: "SUP-1234",
        assertion,
      }).success,
    ).toBe(true);
    expect(
      opsSetupFeeOverrideBody.safeParse({
        organisationId,
        mode: "free",
        amountMinor: null,
        reason: null,
        ticketReference: "SUP-1234",
        assertion,
      }).success,
    ).toBe(false);
  });

  it("a special price may name a plan, and only one that can be bought", () => {
    const body = {
      organisationId,
      kind: "percent_off",
      percentOff: 20,
      amountMinor: null,
      duration: "forever",
      durationMonths: null,
      starts: "next_invoice",
      startsOn: null,
      reason: "partner",
      invoiceLabel: "Partner discount",
      ticketReference: "SUP-1234",
      assertion: {
        credentialId: "AQ",
        clientDataJSON: "AQ",
        authenticatorData: "AQ",
        signature: "AQ",
      },
    };
    expect(opsSpecialPriceSetBody.safeParse(body).success).toBe(true);
    expect(opsSpecialPriceSetBody.safeParse({ ...body, planKey: "starter" }).success).toBe(true);
    expect(opsSpecialPriceSetBody.safeParse({ ...body, planKey: "enterprise" }).success).toBe(
      false,
    );
  });

  it("the organisation answer keeps the old keys and adds the new ones, and is strict", () => {
    const base = {
      organisationId,
      state: "ok",
      mode: "self_serve",
      planKey: "growth",
      quantity: 1,
      stripePriceId: "price_x",
      priceAmountMinor: 50000,
      taxRateCurrent: true,
      setupFeePaidAt: null,
      currentPeriodEnd: null,
      specialPricing: null,
      setupFeeOverride: { amountMinor: null, reason: null },
      priceMove: null,
      listPriceMinor: 50000,
      onCurrentPrice: true,
      setupFeePriceMinor: 100000,
      hasBillingRecord: true,
      planChoices: [],
    };
    expect(opsBillingOrganisationDetailResponse.safeParse(base).success).toBe(true);
    const choices = [{ planKey: "starter", listPriceMinor: null }];
    expect(
      opsBillingOrganisationDetailResponse.safeParse({ ...base, planChoices: choices }).success,
    ).toBe(true);
    expect(
      opsBillingOrganisationDetailResponse.safeParse({ ...base, email: "x@example.test" }).success,
    ).toBe(false);
  });
});
