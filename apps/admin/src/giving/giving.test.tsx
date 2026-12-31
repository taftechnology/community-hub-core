import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { formatReceiptNumber } from "@community-hub/kernel/receipt-number";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { communitiesLoaded } from "../test-support/communities-list";
import {
  cleanup,
  donationDetail,
  donationRow,
  everything,
  givingAccess,
  installApi,
  json,
  renderGiving,
  SLUG,
  viewOnly,
} from "../test-support/giving-harness";
import { redirect } from "./api";
import { CampaignsPage } from "./campaigns";
import { DonationsPage } from "./donations";
import { FinancePage } from "./finance";
import { GivingSettingsPage } from "./giving-settings";
import { NO_ACCESS_TEXT, UPGRADE_TEXT } from "./gate";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const CAMPAIGN = {
  id: "00000000-0000-4000-9000-000000000001",
  title: "Roof appeal",
  slug: "roof-appeal",
  status: "active",
  goalCents: 1_000_000,
  raisedCents: 250_000,
  donors: 12,
  donations: 15,
  startDate: null,
  endDate: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
const CAMPAIGN_DETAIL = {
  ...CAMPAIGN,
  isActive: true,
  description: "Fix the roof",
  presetAmountsCents: [2500, 5000],
  allowRecurring: true,
  showGoal: false,
  showRaised: false,
  splits: [],
  splitTotals: [],
};
const campaignList = (campaigns: unknown[]) => ({
  campaigns,
  page: 1,
  pageSize: 25,
  total: campaigns.length,
});
const donationList = (donations: unknown[]) => ({
  donations,
  page: 1,
  pageSize: 25,
  total: donations.length,
});

/** A handler that answers when the test says so, so the loading state can be seen. */
function held(body: unknown) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    handler: async () => {
      await gate;
      return json(200, body);
    },
    release,
  };
}

async function axeFindsNothing(): Promise<void> {
  const results = await axe.run(document.body, { rules: { region: { enabled: false } } });
  expect(results.violations.map((v) => v.id)).toEqual([]);
}

// Every page: the upgrade prompt without the entitlement, and no request is made.
describe("upgrade prompt and access", () => {
  const pages = [
    ["Campaigns", <CampaignsPage key="c" />],
    ["Donations", <DonationsPage key="d" />],
    ["Finance", <FinancePage key="f" />],
    ["Giving settings", <GivingSettingsPage key="s" />],
  ] as const;

  for (const [name, page] of pages) {
    it(`${name}: shows the upgrade prompt when the plan lacks Giving, and asks for nothing`, async () => {
      const api = installApi({});
      renderGiving(page, givingAccess({ ...everythingOn(), entitled: false }));
      await communitiesLoaded();
      expect(await screen.findByText(UPGRADE_TEXT)).toBeTruthy();
      expect(api.calls).toEqual([]);
      await axeFindsNothing();
    });

    it(`${name}: says so, and asks for nothing, without the permission`, async () => {
      const api = installApi({});
      renderGiving(page, givingAccess({}));
      await communitiesLoaded();
      expect(await screen.findByText(NO_ACCESS_TEXT)).toBeTruthy();
      expect(api.calls).toEqual([]);
    });
  }
});

function everythingOn() {
  return { view: true, manage: true, refund: true, export: true, settings: true };
}

describe("Campaigns", () => {
  const LIST = "/v1/giving/campaigns/list";

  it("shows a loading state, then the campaigns, and passes axe", async () => {
    const answer = held(campaignList([CAMPAIGN]));
    installApi({ [LIST]: answer.handler });
    renderGiving(<CampaignsPage />);
    expect(await screen.findByText("Loading campaigns")).toBeTruthy();
    answer.release();
    expect(await screen.findByRole("button", { name: "Roof appeal" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "Campaigns" })).toBeTruthy();
    await axeFindsNothing();
  });

  it("shows the empty state, with Create only for a person who can manage", async () => {
    installApi({ [LIST]: () => json(200, campaignList([])) });
    renderGiving(<CampaignsPage />, everything);
    await communitiesLoaded();
    expect(await screen.findByText("No campaigns yet")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Create campaign" }).length).toBeGreaterThan(0);
    cleanup();

    installApi({ [LIST]: () => json(200, campaignList([])) });
    renderGiving(<CampaignsPage />, viewOnly);
    await communitiesLoaded();
    expect(await screen.findByText("No campaigns yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create campaign" })).toBeNull();
    await axeFindsNothing();
  });

  it("shows an error with Retry that asks again", async () => {
    let calls = 0;
    installApi({
      [LIST]: () => (++calls === 1 ? json(500, {}) : json(200, campaignList([CAMPAIGN]))),
    });
    renderGiving(<CampaignsPage />);
    await communitiesLoaded();
    expect(await screen.findByText("Campaigns could not be loaded")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: "Roof appeal" })).toBeTruthy();
  });

  it("shows the offline text when the request cannot be made", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    renderGiving(<CampaignsPage />);
    expect(await screen.findByText(/seem to be offline/)).toBeTruthy();
  });

  it("hides Edit and Delete without giving.manage", async () => {
    const api = installApi({
      [LIST]: () => json(200, campaignList([CAMPAIGN])),
      "/v1/giving/campaigns/get": () => json(200, CAMPAIGN_DETAIL),
    });
    renderGiving(<CampaignsPage />, viewOnly);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Roof appeal" }));
    expect(await screen.findByText("Fix the roof")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Edit campaign" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete campaign" })).toBeNull();
    expect(api.bodies("/v1/giving/campaigns/get")[0]).toEqual({
      communitySlug: SLUG,
      id: CAMPAIGN.id,
    });
    await axeFindsNothing();
  });

  it("labels the fund totals with a Funds heading in the campaign view", async () => {
    const detail = {
      ...CAMPAIGN_DETAIL,
      splitTotals: [{ name: "Building fund", cents: 3000 }],
    };
    installApi({
      [LIST]: () => json(200, campaignList([CAMPAIGN])),
      "/v1/giving/campaigns/get": () => json(200, detail),
    });
    renderGiving(<CampaignsPage />);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Roof appeal" }));
    const label = await screen.findByText("Funds");
    expect(label.tagName).toBe("DT");
    expect(label.className).toContain("text-muted-foreground");
    expect(screen.getByText("Building fund: $30.00")).toBeTruthy();
  });

  it("styles the Funds legend like the other field labels in the form", async () => {
    installApi({ [LIST]: () => json(200, campaignList([])) });
    renderGiving(<CampaignsPage />);
    await communitiesLoaded();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create campaign" }))[0]!);
    const legend = await screen.findByText("Funds (optional)");
    const fieldLabel = screen.getByText("Title").closest("label")!;
    for (const cls of ["text-[15px]", "leading-[22px]", "font-semibold"]) {
      expect(fieldLabel.className).toContain(cls);
      expect(legend.className).toContain(cls);
    }
  });

  it("checks the form, then creates the campaign with amounts in cents", async () => {
    const api = installApi({
      [LIST]: () => json(200, campaignList([])),
      "/v1/giving/campaigns/create": () => json(200, CAMPAIGN_DETAIL),
      "/v1/giving/campaigns/get": () => json(200, CAMPAIGN_DETAIL),
    });
    renderGiving(<CampaignsPage />);
    await communitiesLoaded();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create campaign" }))[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Create campaign" }));
    expect(await screen.findByText("Enter a title.")).toBeTruthy();
    expect(api.count("/v1/giving/campaigns/create")).toBe(0);
    await axeFindsNothing();

    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Roof appeal" } });
    fireEvent.change(screen.getByLabelText("Description"), { target: { value: "Fix the roof" } });
    fireEvent.change(screen.getByLabelText(/Goal/), { target: { value: "5000" } });
    fireEvent.click(screen.getByRole("button", { name: "Create campaign" }));
    await waitFor(() => {
      expect(api.count("/v1/giving/campaigns/create")).toBe(1);
    });
    expect(api.bodies("/v1/giving/campaigns/create")[0]).toMatchObject({
      communitySlug: SLUG,
      title: "Roof appeal",
      goalCents: 500_000,
      presetAmountsCents: [2500, 5000, 10000],
      status: "active",
    });
  });
});

describe("Donations", () => {
  const LIST = "/v1/giving/donations/list";
  const GET = "/v1/giving/donations/get";

  it("shows a loading state, then the rows without any email, and passes axe", async () => {
    const row = donationRow({ donor: "Anonymous", anonymous: true });
    const answer = held(donationList([row]));
    installApi({ [LIST]: answer.handler });
    renderGiving(<DonationsPage />);
    expect(await screen.findByText("Loading donations")).toBeTruthy();
    answer.release();
    expect(await screen.findByRole("button", { name: "Anonymous" })).toBeTruthy();
    expect(screen.getByRole("table", { name: "Donations" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("example.test");
    await axeFindsNothing();
  });

  it("shows the empty state and the error state", async () => {
    installApi({ [LIST]: () => json(200, donationList([])) });
    renderGiving(<DonationsPage />);
    await communitiesLoaded();
    expect(await screen.findByText("No donations yet")).toBeTruthy();
    cleanup();

    installApi({ [LIST]: () => json(500, {}) });
    renderGiving(<DonationsPage />);
    await communitiesLoaded();
    expect(await screen.findByText("Donations could not be loaded")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("hides Export CSV and the bulk-delete controls from a person who may not use them", async () => {
    installApi({ [LIST]: () => json(200, donationList([donationRow()])) });
    renderGiving(<DonationsPage />, viewOnly);
    await communitiesLoaded();
    await screen.findByRole("button", { name: "Ada Example" });
    expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    cleanup();

    installApi({ [LIST]: () => json(200, donationList([donationRow()])) });
    renderGiving(<DonationsPage />, everything);
    await communitiesLoaded();
    await screen.findByRole("button", { name: "Ada Example" });
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    expect(screen.getByRole("button", { name: "Delete selected" })).toBeTruthy();
  });

  it("asks for the fresh second factor to delete a gift, then sends the delete once more when it passes", async () => {
    let deletes = 0;
    const api = installApi({
      [LIST]: () => json(200, donationList([donationRow()])),
      "/v1/giving/donations/delete": () =>
        ++deletes === 1 ? json(403, { error: "fresh_required" }) : json(200, { deleted: 1 }),
      "/v1/auth/second-factor": () => json(200, { totp: {}, passkeys: [] }),
      "/v1/auth/second-factor/fresh": () => new Response(null, { status: 204 }),
    });
    renderGiving(<DonationsPage />, everything);
    await communitiesLoaded();
    await screen.findByRole("button", { name: "Ada Example" });
    fireEvent.click(screen.getAllByRole("checkbox")[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("1 donation(s) deleted.")).toBeTruthy();
    expect(api.count("/v1/giving/donations/delete")).toBe(2);
  });

  it("names each row's checkbox for a screen reader without showing the name on screen", async () => {
    installApi({ [LIST]: () => json(200, donationList([donationRow()])) });
    renderGiving(<DonationsPage />, everything);
    await communitiesLoaded();
    await screen.findByRole("button", { name: "Ada Example" });
    const box = screen.getByRole("checkbox", { name: "Select donation from Ada Example" });
    const text = box.closest("label")?.querySelector("span");
    expect(text?.textContent).toBe("Select donation from Ada Example");
    expect(text?.classList.contains("sr-only")).toBe(true);
  });

  it("sends the filters in the body, never in the address", async () => {
    const api = installApi({ [LIST]: () => json(200, donationList([])) });
    renderGiving(<DonationsPage />);
    await communitiesLoaded();
    await screen.findByText("No donations yet");
    fireEvent.change(screen.getByLabelText("Donor email"), {
      target: { value: "ada@example.test" },
    });
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "paid" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
    await waitFor(() => {
      expect(api.bodies(LIST).at(-1)).toMatchObject({ email: "ada@example.test", status: "paid" });
    });
    // The request is a POST to a fixed path: the filters are in the body and nowhere else.
    expect(new Set(api.calls.map((call) => call.path))).toEqual(new Set([LIST]));
  });

  async function openDetail(detail: ReturnType<typeof donationDetail>, who = everything) {
    const row = donationRow({ id: detail.id });
    const api = installApi({
      [LIST]: () => json(200, donationList([row])),
      [GET]: () => json(200, detail),
    });
    renderGiving(<DonationsPage />, who);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Ada Example" }));
    await screen.findByText("Reference");
    return api;
  }

  it("shows Refund only to a person with giving.refund", async () => {
    await openDetail(donationDetail(), givingAccess({ view: true, manage: true, export: true }));
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel recurring gift" })).toBeNull();
    cleanup();

    await openDetail(donationDetail(), givingAccess({ view: true, refund: true }));
    expect(screen.getByRole("button", { name: "Refund" })).toBeTruthy();
    // Resend needs manage, which this person lacks.
    expect(screen.queryByRole("button", { name: "Resend receipt" })).toBeNull();
    await axeFindsNothing();
  });

  it("says No receipt for a gift that has none, and offers no resend", async () => {
    await openDetail(
      donationDetail({
        method: "cash",
        receiptStatus: "none",
        receiptNumber: null,
        receiptSentAt: null,
        refundableCents: 0,
      }),
    );
    expect(screen.getByText("No receipt")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resend receipt" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
  });

  it("shows no Refund when nothing is left to refund", async () => {
    await openDetail(
      donationDetail({ refundableCents: 0, status: "refunded", refundedCents: 5000 }),
    );
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
  });

  it("refunds after the fresh second factor, sending the request once more when it passes", async () => {
    const detail = donationDetail();
    let refunds = 0;
    const api = installApi({
      "/v1/giving/donations/list": () => json(200, donationList([donationRow({ id: detail.id })])),
      "/v1/giving/donations/get": () => json(200, detail),
      "/v1/giving/donations/refund": () =>
        ++refunds === 1
          ? json(403, { error: "fresh_required" })
          : json(200, {
              refundId: "r1",
              amountCents: 2000,
              refundedCents: 2000,
              status: "partly_refunded",
            }),
      "/v1/auth/second-factor": () => json(200, { totp: {}, passkeys: [] }),
      "/v1/auth/second-factor/fresh": () => new Response(null, { status: 204 }),
    });
    renderGiving(<DonationsPage />);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Ada Example" }));
    fireEvent.click(await screen.findByRole("button", { name: "Refund" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Amount to refund"), {
      target: { value: "20" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Refund" }));

    expect(await screen.findByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText("The refund has been made.")).toBeTruthy();
    expect(api.bodies("/v1/giving/donations/refund")).toEqual([
      { communitySlug: SLUG, id: detail.id, amountCents: 2000 },
      { communitySlug: SLUG, id: detail.id, amountCents: 2000 },
    ]);
  });

  it("refuses an amount above what can be refunded without asking the service", async () => {
    const api = await openDetail(donationDetail({ refundableCents: 3000 }));
    fireEvent.click(screen.getByRole("button", { name: "Refund" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Amount to refund"), {
      target: { value: "40" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Refund" }));
    expect(await within(dialog).findByText("You can refund up to $30.00.")).toBeTruthy();
    expect(api.count("/v1/giving/donations/refund")).toBe(0);
  });

  it("shows a refund that is still waiting and retries it with the same amount", async () => {
    await openDetail(
      donationDetail({
        pendingRefund: {
          id: "r1",
          amountCents: 2500,
          status: "pending",
          createdAt: "2026-12-11T00:00:00.000Z",
        },
      }),
    );
    expect(screen.getByText(/refund of \$25\.00 was started/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry refund" }));
    const dialog = await screen.findByRole("dialog");
    const input = within(dialog).getByLabelText("Amount to refund") as HTMLInputElement;
    expect(input.value).toBe("25.00");
    expect(input.readOnly).toBe(true);
    expect(
      within(dialog).getByText("A refund of $25.00 is waiting for Stripe. Try it again."),
    ).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Refund" })).toBeNull();
  });

  it("keeps the plain Refund wording when no refund is waiting", async () => {
    await openDetail(donationDetail());
    fireEvent.click(screen.getByRole("button", { name: "Refund" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Refund" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(dialog).queryByText(/is waiting for Stripe/)).toBeNull();
  });

  it("cancels a recurring gift only for a person with giving.refund", async () => {
    const recurring = {
      id: "rec1",
      interval: "month" as const,
      amountCents: 1000,
      status: "active" as const,
      nextPaymentAt: null,
      cancelledAt: null,
      payments: [],
    };
    await openDetail(
      donationDetail({ frequency: "month", recurring }),
      givingAccess({ view: true }),
    );
    expect(screen.queryByRole("button", { name: "Cancel recurring gift" })).toBeNull();
    cleanup();
    await openDetail(donationDetail({ frequency: "month", recurring }));
    expect(screen.getByRole("button", { name: "Cancel recurring gift" })).toBeTruthy();
    cleanup();
    await openDetail(
      donationDetail({ frequency: "month", recurring: { ...recurring, status: "cancelled" } }),
    );
    expect(screen.queryByRole("button", { name: "Cancel recurring gift" })).toBeNull();
  });
});

describe("Finance", () => {
  const FINANCE = "/v1/giving/finance/get";
  const data = {
    totals: { grossCents: 15000, refundedCents: 2000, netCents: 13000, gifts: 3, donors: 2 },
    byType: {
      once: { netCents: 8000, gifts: 2 },
      recurring: { netCents: 5000, gifts: 1 },
    },
    campaigns: [{ id: "c1", title: "Roof appeal", goalCents: null, raisedCents: 13000, gifts: 3 }],
    topDonors: [{ donor: "Anonymous", netCents: 9000, gifts: 2 }],
    receipts: { sent: 2, notSent: 1, failed: 0, recent: [] },
  };

  it("shows loading, then the totals and the tables, and passes axe", async () => {
    const answer = held(data);
    installApi({ [FINANCE]: answer.handler });
    renderGiving(<FinancePage />, viewOnly);
    expect(await screen.findByText("Loading finance")).toBeTruthy();
    answer.release();
    expect((await screen.findAllByText("$130.00")).length).toBeGreaterThan(0);
    expect(screen.getByRole("table", { name: "Top donors" })).toBeTruthy();
    expect(screen.getByText("Anonymous")).toBeTruthy();
    await axeFindsNothing();
  });

  it("shows the empty tables and the error with Retry", async () => {
    installApi({
      [FINANCE]: () =>
        json(200, {
          ...data,
          campaigns: [],
          topDonors: [],
          totals: { ...data.totals, netCents: 0 },
        }),
    });
    renderGiving(<FinancePage />, viewOnly);
    await communitiesLoaded();
    expect(await screen.findByText("No donors yet")).toBeTruthy();
    cleanup();

    installApi({ [FINANCE]: () => json(500, {}) });
    renderGiving(<FinancePage />, viewOnly);
    await communitiesLoaded();
    expect(await screen.findByText("Finance could not be loaded")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("Giving settings", () => {
  const GET = "/v1/giving/settings/get";
  const REFRESH = "/v1/giving/settings/refresh-status";
  const settings = (over: Record<string, unknown> = {}) => ({
    accountStatus: "not_set_up",
    requirementsDue: 0,
    stripeEmailsOff: false,
    paymentsReady: false,
    legalName: null,
    abn: null,
    isDgr: false,
    receiptPrefix: "R",
    useDefaultWording: true,
    wording: null,
    defaultWording: "Thank you for your gift.",
    abnMissing: true,
    ...over,
  });

  it("asks the provider nothing until billing has been read", async () => {
    const api = installApi({
      [GET]: () => json(200, settings({ accountStatus: "ready" })),
      [REFRESH]: () => json(500, {}),
    });
    renderGiving(
      <BillingStatusContext.Provider
        value={{
          status: null,
          readiness: "loading",
          refresh: async () => {},
          returnMessage: null,
        }}
      >
        <GivingSettingsPage />
      </BillingStatusContext.Provider>,
    );
    expect(await screen.findByRole("button", { name: "Open Stripe dashboard" })).toBeTruthy();
    expect(api.count(REFRESH)).toBe(0);
  });

  it("shows loading, then the set-up call to action, and passes axe", async () => {
    const answer = held(settings());
    installApi({ [GET]: answer.handler });
    renderGiving(<GivingSettingsPage />);
    expect(await screen.findByText("Loading giving settings")).toBeTruthy();
    answer.release();
    expect(await screen.findByText("Payments are not set up.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Set up payments" })).toBeTruthy();
    expect(screen.getAllByText("Thank you for your gift.").length).toBe(2);
    await axeFindsNothing();
  });

  it("shows the error with Retry", async () => {
    installApi({ [GET]: () => json(500, {}) });
    renderGiving(<GivingSettingsPage />);
    await communitiesLoaded();
    expect(await screen.findByText("Giving settings could not be loaded")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("says it is waiting for Community Hub when payments are ready but the Stripe step is not done, and shows the fee read-only", async () => {
    installApi({
      [GET]: () => json(200, settings({ accountStatus: "ready", stripeEmailsOff: false })),
      [REFRESH]: () =>
        json(200, {
          accountStatus: "ready",
          requirementsDue: 0,
          refreshed: true,
          fee: { type: "percent", percentBasisPoints: 150, fixedMinor: null, gstInclusive: false },
        }),
    });
    renderGiving(<GivingSettingsPage />);
    await communitiesLoaded();
    expect(await screen.findByText("Waiting for Community Hub to finish set-up")).toBeTruthy();
    expect(await screen.findByText(/Platform fee: 1\.5% of each gift/)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /fee/i })).toBeNull();
  });

  it("counts what Stripe still needs and offers to continue set-up", async () => {
    installApi({
      [GET]: () => json(200, settings({ accountStatus: "in_progress", requirementsDue: 3 })),
      [REFRESH]: () =>
        json(200, { accountStatus: "in_progress", requirementsDue: 3, refreshed: true, fee: null }),
    });
    renderGiving(<GivingSettingsPage />);
    await communitiesLoaded();
    expect(await screen.findByText(/still needs 3 items/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue set-up" })).toBeTruthy();
  });

  it("opens Stripe after the fresh second factor", async () => {
    const to = vi.spyOn(redirect, "to").mockImplementation(() => undefined);
    let links = 0;
    installApi({
      [GET]: () => json(200, settings()),
      "/v1/giving/settings/onboarding-link": () =>
        ++links === 1
          ? json(403, { error: "fresh_required" })
          : json(200, { url: "https://connect.example.test/onboard" }),
      "/v1/auth/second-factor": () => json(200, { totp: {}, passkeys: [] }),
      "/v1/auth/second-factor/fresh": () => new Response(null, { status: 204 }),
    });
    renderGiving(<GivingSettingsPage />);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Set up payments" }));
    expect(await screen.findByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() => {
      expect(to).toHaveBeenCalledWith("https://connect.example.test/onboard");
    });
  });

  it("checks the receipt details, then saves them with the digits of the ABN only", async () => {
    const api = installApi({
      [GET]: () => json(200, settings()),
      "/v1/giving/settings/save": () => json(200, settings({ legalName: "St Example Parish" })),
    });
    renderGiving(<GivingSettingsPage />);
    await communitiesLoaded();
    await screen.findByText("Payments are not set up.");
    fireEvent.change(screen.getByLabelText("ABN"), { target: { value: "123" } });
    fireEvent.click(screen.getByRole("button", { name: "Save receipt details" }));
    expect(await screen.findByText("An ABN is 11 digits.")).toBeTruthy();
    expect(api.count("/v1/giving/settings/save")).toBe(0);

    fireEvent.change(screen.getByLabelText("ABN"), { target: { value: "12 345 678 901" } });
    fireEvent.change(screen.getByLabelText("Legal name"), {
      target: { value: "St Example Parish" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save receipt details" }));
    await waitFor(() => {
      expect(api.count("/v1/giving/settings/save")).toBe(1);
    });
    expect(api.bodies("/v1/giving/settings/save")[0]).toMatchObject({
      abn: "12345678901",
      legalName: "St Example Parish",
      receiptPrefix: "R",
      useDefaultWording: true,
      wording: null,
    });
    // The preview numbers a receipt the way a real receipt is numbered.
    expect(screen.getByRole("region", { name: "Receipt preview" }).textContent).toContain(
      `Receipt ${formatReceiptNumber("R", 1)}`,
    );
    // The preview reads what was typed.
    expect(screen.getByRole("region", { name: "Receipt preview" }).textContent).toContain(
      "ABN 12 345 678 901",
    );
  });
});
