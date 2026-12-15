import { act, cleanup, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BillingStatus } from "./api";
import {
  audText,
  calendarDateText,
  plansPausedLine,
  priceChangeLine,
  specialPricingLine,
  timestampDateText,
} from "./billing-price-lines";
import { BillingStatusContext } from "./billing-status";
import { CommunityProvider } from "./community";
import { GeneralSettingsPage } from "./general-settings";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

const base: BillingStatus = {
  state: "ok",
  planKey: "starter",
  quantity: 2,
  trial_end: null,
  grace_until: null,
  canView: true,
  canManage: false,
};

const special = {
  invoiceLabel: "Partner discount",
  kind: "percent_off" as const,
  percentOff: 20,
  amountMinor: null,
  endsOn: "2027-06-30",
};
const change = { newPricePerCommunityMinor: 22_000, startsOn: "2027-03-01" };

async function renderPage(status: BillingStatus) {
  sessionStorage.setItem("community-hub.community", "parish");
  installCommunitiesList(["parish"]);
  const view = render(
    <MemoryRouter>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status,
            readiness: "ready",
            refresh: vi.fn().mockResolvedValue(undefined),
            returnMessage: null,
          }}
        >
          <GeneralSettingsPage />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </MemoryRouter>,
  );
  await communitiesLoaded();
  await act(async () => {});
  return view;
}

describe("the billing panel's special pricing and price change lines", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "token-test-1");
  });
  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("writes each line in Australian English", () => {
    expect(calendarDateText("2027-06-30")).toBe("30 June 2027");
    expect(calendarDateText("2027-03-01")).toBe("1 March 2027");
    expect(calendarDateText("nonsense")).toBe("nonsense");
    expect(audText(22_000)).toBe("AUD 220.00");
    expect(audText(22_050)).toBe("AUD 220.50");
    expect(audText(150_000)).toBe("AUD 1,500.00");
    expect(specialPricingLine(special)).toBe("Partner discount, 20% off until 30 June 2027.");
    expect(specialPricingLine({ ...special, endsOn: null })).toBe(
      "Partner discount, 20% off with no end date.",
    );
    expect(
      specialPricingLine({
        ...special,
        kind: "amount_off",
        percentOff: null,
        amountMinor: 5_000,
      }),
    ).toBe("Partner discount, AUD 50.00 off per community per month until 30 June 2027.");
    expect(
      specialPricingLine({
        ...special,
        kind: "custom_price",
        percentOff: null,
        amountMinor: 15_050,
      }),
    ).toBe("Partner discount, AUD 150.50 per community per month until 30 June 2027.");
    expect(priceChangeLine(change)).toBe(
      "Your price changes on 1 March 2027 to AUD 220.00 per community per month, plus GST.",
    );
    expect(plansPausedLine(change)).toBe(
      "Plan changes are paused until your price change on 1 March 2027.",
    );
  });

  it("prints a period end as the Sydney day it falls on, in words, and money with two decimals", () => {
    // 13:00 UTC on 13 Jan is 00:00 on 14 Jan in Sydney.
    expect(timestampDateText("2027-01-13T13:00:00.000Z")).toBe("14 January 2027");
    expect(timestampDateText("2027-01-13T12:59:00.000Z")).toBe("13 January 2027");
    expect(timestampDateText("not a date")).toBe("not a date");
    expect(audText(123_456_700)).toBe("AUD 1,234,567.00");
  });

  it("shows both lines, read-only, from the status fields", async () => {
    await renderPage({ ...base, specialPricing: special, priceChange: change });
    expect(screen.getByText("Special pricing")).not.toBeNull();
    expect(screen.getByText("Partner discount, 20% off until 30 June 2027.")).not.toBeNull();
    expect(screen.getByText("Price change")).not.toBeNull();
    expect(
      screen.getByText(
        "Your price changes on 1 March 2027 to AUD 220.00 per community per month, plus GST.",
      ),
    ).not.toBeNull();
    // Read-only: no control, and the pause line is for the people who manage billing.
    expect(screen.queryByText(/Plan changes are paused/)).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows nothing about either when the fields are absent", async () => {
    await renderPage(base);
    expect(screen.queryByText("Special pricing")).toBeNull();
    expect(screen.queryByText("Price change")).toBeNull();
    expect(screen.queryByText(/paused/)).toBeNull();
  });

  it("shows one line when only one field is present", async () => {
    await renderPage({ ...base, priceChange: change });
    expect(screen.queryByText("Special pricing")).toBeNull();
    expect(screen.getByText("Price change")).not.toBeNull();
  });

  it("says plan changes are paused to a person who manages billing", async () => {
    await renderPage({ ...base, canManage: true, priceChange: change });
    expect(
      screen.getByText("Plan changes are paused until your price change on 1 March 2027."),
    ).not.toBeNull();
  });

  it("shows neither line to a person who cannot view billing", async () => {
    await renderPage({
      ...base,
      canView: false,
      canManage: true,
      specialPricing: special,
      priceChange: change,
    });
    expect(screen.queryByText("Special pricing")).toBeNull();
    expect(screen.queryByText(/Your price changes/)).toBeNull();
  });

  it("passes axe with both lines", async () => {
    const { container } = await renderPage({
      ...base,
      canManage: true,
      specialPricing: special,
      priceChange: change,
    });
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});
