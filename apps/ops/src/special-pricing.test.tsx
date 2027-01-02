import { configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminMe,
  BILLING_PATHS,
  sampleOptions,
  settingsExclusive,
  supportMe,
  TICKET,
} from "./billing-test-support.js";
import {
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_DIALOG_REVIEW_LABEL,
  BILLING_ERROR_MESSAGES,
  CANCEL_MOVE_DONE_MESSAGE,
  CANCEL_MOVE_DONE_NO_EMAIL_MESSAGE,
  MOVE_CANCEL_LABEL,
  MOVE_DIALOG_TITLE,
  MOVE_REVIEW_TITLE,
  MOVE_START_LABEL,
  moveDoneWithDate,
  ORG_BILLING_HEADING,
  SETUP_FEE_DIALOG_TITLE,
  SETUP_FEE_DONE_MESSAGE,
  SETUP_FEE_OVERRIDE_LABEL,
  SPECIAL_AMOUNT_OFF_LABEL,
  SPECIAL_CANCEL_LABEL,
  SPECIAL_CLIENT_NOT_EMAILED,
  SPECIAL_CUSTOM_LABEL,
  SPECIAL_DATE_LABEL,
  SPECIAL_KIND_LABEL,
  SPECIAL_DIALOG_TITLE,
  SPECIAL_DONE_MESSAGE,
  SPECIAL_DONE_NOT_EMAILED_MESSAGE,
  SPECIAL_END_LABEL,
  SPECIAL_FULL_TOO_LONG,
  SPECIAL_LABEL_INVALID,
  PRICES_HEADING,
  SPECIAL_LABEL_LABEL,
  SPECIAL_NEEDS_PRICE_AFTER,
  SPECIAL_NEEDS_PRICE_BEFORE,
  SPECIAL_PERCENT_LABEL,
  SPECIAL_REVIEW_TITLE,
  SPECIAL_SET_LABEL,
  SPECIAL_STARTS_LABEL,
  SPECIAL_DURATION_LABEL,
  SPECIAL_MONTHS_LABEL,
  TICKET_LABEL,
} from "./messages.js";
import { formatDate } from "./dates.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const HASH = `#/organisations/${ORG_ID}`;

const orgDetail = {
  id: ORG_ID,
  slug: "diocese-one",
  name: "Diocese One",
  kind: "explicit",
  region: "au",
  communities: [],
  billingCollection: null,
};

const OLD_PRICE = "price_starter_a1";
const base = {
  organisationId: ORG_ID,
  state: "ok",
  mode: "self_serve",
  planKey: "starter",
  quantity: 3,
  stripePriceId: OLD_PRICE,
  priceAmountMinor: 20_000,
  taxRateCurrent: true,
  setupFeePaidAt: null,
  currentPeriodEnd: null,
  specialPricing: null,
  setupFeeOverride: { amountMinor: null, reason: null },
  priceMove: null,
  listPriceMinor: 24_000,
  onCurrentPrice: false,
  setupFeePriceMinor: 150_000,
  hasBillingRecord: true,
  planChoices: [],
};

const special = {
  id: "11111111-1111-4111-8111-111111111111",
  kind: "percent_off",
  percentOff: 20,
  amountMinor: null,
  planKey: "starter",
  duration: "forever",
  durationMonths: null,
  starts: "next_invoice",
  startsOn: null,
  reason: "partner",
  invoiceLabel: "Partner discount",
  state: "active",
  failureCode: null,
  endsOn: null,
  setNoticeSentAt: "2026-12-10T01:00:00.000Z",
  setNoticeRecipients: 2,
  endNoticeSentAt: null,
  endNoticeRecipients: null,
  createdAt: "2026-12-10T01:00:00.000Z",
  monthlyTotalMinor: 48_000,
  listMonthlyTotalMinor: 60_000,
};

const move = {
  id: "22222222-2222-4222-8222-222222222222",
  runId: null,
  planKey: "starter",
  fromAmountMinor: 20_000,
  toAmountMinor: 24_000,
  quantity: 3,
  state: "scheduled",
  failureCode: null,
  noticeSentAt: "2026-12-10T01:00:00.000Z",
  noticeRecipients: 2,
  startsOn: "2027-02-15",
  createdAt: "2026-12-10T01:00:00.000Z",
};

type Deps = ReturnType<typeof stubDeps>;

function routes(me: StubRoutes[string], billing: object, extra: StubRoutes = {}): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "POST /v1/ops/organisations/get": { status: 200, body: orgDetail },
    "POST /v1/ops/community-types/list": { status: 200, body: [] },
    // The Recent operator actions panel: nothing yet, so it shows its plain line and no alert.
    "POST /v1/ops/audit/events": { status: 200, body: { events: [], nextCursor: null } },
    "POST /v1/ops/entitlements/organisations/get": {
      status: 200,
      body: {
        organisationId: "00000000-0000-4000-8000-000000000001",
        planKey: null,
        billingSetsPlan: false,
        plans: [],
        addOns: [],
        exceptions: [],
        entitledKeys: [],
        communities: [],
      },
    },
    [`POST ${BILLING_PATHS.orgGet}`]: { status: 200, body: billing },
    [`POST ${BILLING_PATHS.options}`]: { status: 200, body: sampleOptions },
    [`POST ${BILLING_PATHS.settingsGet}`]: { status: 200, body: settingsExclusive },
    ...extra,
  };
}

async function openPanel(deps: Deps): Promise<HTMLElement> {
  renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 2, name: "Diocese One" });
  const heading = await screen.findByRole("heading", { level: 2, name: ORG_BILLING_HEADING });
  const found = heading.closest("section")!;
  await waitFor(() => expect(within(found).queryByText("Loading billing.")).toBeNull());
  return found;
}

const callsTo = (deps: Deps, path: string) => deps.calls.filter((c) => c.path === path);
const fillTicket = (value = TICKET) =>
  fireEvent.change(screen.getByLabelText(TICKET_LABEL), { target: { value } });

async function openDialog(deps: Deps, label: string, title: string) {
  const panel = await openPanel(deps);
  fireEvent.click(await within(panel).findByRole("button", { name: label }));
  return await screen.findByRole("dialog", { name: title });
}

const field = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(new RegExp(label)), { target: { value } });
const clickIn = (dialog: HTMLElement, name: string) =>
  fireEvent.click(within(dialog).getByRole("button", { name }));

afterEach(() => {
  history.replaceState(null, "", "#/");
  vi.restoreAllMocks();
});

describe("Special pricing on the organisation page: reading", () => {
  it("shows the special price, the invoice name and the new price", async () => {
    const deps = stubDeps(routes(adminMe, { ...base, specialPricing: special }));
    const panel = within(await openPanel(deps));
    expect(panel.getByText(/Active: 20 percent off, with no end date\./)).not.toBeNull();
    expect(panel.getByText(/Invoice name: Partner discount\./)).not.toBeNull();
    expect(panel.getByText("The client pays AUD 480.00 a month, plus GST.")).not.toBeNull();
    expect(panel.queryByText(SPECIAL_CLIENT_NOT_EMAILED)).toBeNull();
  });

  // A discount with a start date begins with a bill. A custom price, which is credited for the part
  // period, reads as before.
  it.each([
    ["percent_off", "Starts with the first paid bill on or after 1 Feb 2027."],
    ["amount_off", "Starts with the first paid bill on or after 1 Feb 2027."],
    ["custom_price", "Starts 1 Feb 2027."],
  ])("says when a dated %s price starts", async (kind, line) => {
    const dated = {
      ...special,
      kind,
      percentOff: kind === "percent_off" ? 20 : null,
      amountMinor: kind === "percent_off" ? null : 5000,
      starts: "on_date",
      startsOn: "2027-02-01",
      state: "scheduled",
    };
    const deps = stubDeps(routes(adminMe, { ...base, specialPricing: dated }));
    const panel = within(await openPanel(deps));
    expect(panel.getByText(line)).not.toBeNull();
  });

  it("says Client not emailed for a forever special price that went ahead with no email", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        ...base,
        specialPricing: { ...special, setNoticeSentAt: null, setNoticeRecipients: null },
      }),
    );
    const panel = within(await openPanel(deps));
    expect(panel.getByText(SPECIAL_CLIENT_NOT_EMAILED)).not.toBeNull();
  });

  it("shows a scheduled price move with its date, and the waived setup fee", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        ...base,
        priceMove: move,
        setupFeeOverride: { amountMinor: 0, reason: "hardship" },
      }),
    );
    const panel = within(await openPanel(deps));
    expect(
      panel.getByText("Scheduled: AUD 200.00 a month, plus GST to AUD 240.00 a month, plus GST."),
    ).not.toBeNull();
    expect(panel.getByText("The new price starts 15 Feb 2027.")).not.toBeNull();
    expect(panel.getByText("Waived (Hardship)")).not.toBeNull();
  });

  it("says when the client is on the current price", async () => {
    const deps = stubDeps(routes(adminMe, { ...base, onCurrentPrice: true }));
    const panel = within(await openPanel(deps));
    expect(panel.getByText("On the current price")).not.toBeNull();
    expect(panel.queryByRole("button", { name: MOVE_START_LABEL })).toBeNull();
  });
});

describe("Special pricing controls follow the permission and the state", () => {
  it("shows no edit control to platform_support", async () => {
    const deps = stubDeps(routes(supportMe, { ...base, state: "none" }));
    const panel = within(await openPanel(deps));
    for (const name of [
      SPECIAL_SET_LABEL,
      SETUP_FEE_OVERRIDE_LABEL,
      MOVE_START_LABEL,
      SPECIAL_CANCEL_LABEL,
      SPECIAL_END_LABEL,
      MOVE_CANCEL_LABEL,
    ]) {
      expect(panel.queryByRole("button", { name })).toBeNull();
    }
  });

  it("offers Set special pricing and Move to current price when nothing is open", async () => {
    const deps = stubDeps(routes(adminMe, base));
    const panel = within(await openPanel(deps));
    expect(panel.getByRole("button", { name: SPECIAL_SET_LABEL })).not.toBeNull();
    expect(panel.getByRole("button", { name: MOVE_START_LABEL })).not.toBeNull();
    expect(panel.queryByRole("button", { name: SETUP_FEE_OVERRIDE_LABEL })).toBeNull();
    expect(panel.queryByRole("button", { name: SPECIAL_END_LABEL })).toBeNull();
  });

  it("offers the setup fee override only before a subscription", async () => {
    const deps = stubDeps(routes(adminMe, { ...base, state: "none", priceAmountMinor: null }));
    const panel = within(await openPanel(deps));
    expect(panel.getByRole("button", { name: SETUP_FEE_OVERRIDE_LABEL })).not.toBeNull();
    expect(panel.queryByRole("button", { name: MOVE_START_LABEL })).toBeNull();
  });

  it("offers only End for an active special price, and Cancel for a scheduled one", async () => {
    let panel = within(
      await openPanel(stubDeps(routes(adminMe, { ...base, specialPricing: special }))),
    );
    expect(panel.getByRole("button", { name: SPECIAL_END_LABEL })).not.toBeNull();
    expect(panel.queryByRole("button", { name: SPECIAL_CANCEL_LABEL })).toBeNull();
    expect(panel.queryByRole("button", { name: SPECIAL_SET_LABEL })).toBeNull();
    expect(panel.queryByRole("button", { name: MOVE_START_LABEL })).toBeNull();
    history.replaceState(null, "", "#/");
    document.body.innerHTML = "";
    panel = within(
      await openPanel(
        stubDeps(routes(adminMe, { ...base, specialPricing: { ...special, state: "scheduled" } })),
      ),
    );
    expect(panel.getByRole("button", { name: SPECIAL_CANCEL_LABEL })).not.toBeNull();
    expect(panel.queryByRole("button", { name: SPECIAL_END_LABEL })).toBeNull();
  });

  it("offers Cancel price move while a move is open, and no second change", async () => {
    const deps = stubDeps(routes(adminMe, { ...base, priceMove: move }));
    const panel = within(await openPanel(deps));
    expect(panel.getByRole("button", { name: MOVE_CANCEL_LABEL })).not.toBeNull();
    expect(panel.queryByRole("button", { name: SPECIAL_SET_LABEL })).toBeNull();
    expect(panel.queryByRole("button", { name: MOVE_START_LABEL })).toBeNull();
  });

  it("offers nothing to an invoiced client", async () => {
    const deps = stubDeps(routes(adminMe, { ...base, mode: "invoiced", state: "invoiced" }));
    const panel = within(await openPanel(deps));
    expect(panel.queryByRole("button", { name: SPECIAL_SET_LABEL })).toBeNull();
    expect(panel.queryByRole("button", { name: MOVE_START_LABEL })).toBeNull();
  });
});

describe("Why Set special pricing is missing", () => {
  const LINE = `${SPECIAL_NEEDS_PRICE_BEFORE}${PRICES_HEADING}${SPECIAL_NEEDS_PRICE_AFTER}`;
  const lineIn = (panel: HTMLElement) =>
    [...panel.querySelectorAll("p")].find((p) => p.textContent === LINE);
  const noPlan = {
    ...base,
    state: "none",
    planKey: null,
    listPriceMinor: null,
    planChoices: [{ planKey: "starter", listPriceMinor: null }],
  };

  it.each([
    ["the client's plan has no recorded price", { ...base, listPriceMinor: null }],
    ["no plan to choose has a recorded price", noPlan],
  ])("says so, with a link to the prices, when %s", async (_name, answer) => {
    const panel = await openPanel(stubDeps(routes(adminMe, answer)));
    expect(within(panel).queryByRole("button", { name: SPECIAL_SET_LABEL })).toBeNull();
    expect(lineIn(panel)).toBeDefined();
    const link = within(panel).getByRole("link", { name: PRICES_HEADING });
    expect(link.getAttribute("href")).toBe("#/billing/prices");
  });

  it.each([
    ["the button is shown", adminMe, base],
    [
      "a plan to choose has a price",
      adminMe,
      {
        ...noPlan,
        planChoices: [{ planKey: "starter", listPriceMinor: 20_000 }],
      },
    ],
    [
      "the client pays by invoice",
      adminMe,
      {
        ...base,
        mode: "invoiced",
        state: "invoiced",
        listPriceMinor: null,
      },
    ],
    [
      "a special price is open",
      adminMe,
      { ...base, specialPricing: special, listPriceMinor: null },
    ],
    ["a price move is open", adminMe, { ...base, priceMove: move, listPriceMinor: null }],
    ["the client has no plan but has started paying", adminMe, { ...noPlan, state: "ok" }],
    ["the operator cannot edit billing", supportMe, { ...base, listPriceMinor: null }],
  ])("says nothing when %s", async (_name, me, answer) => {
    const panel = await openPanel(stubDeps(routes(me, answer)));
    expect(lineIn(panel)).toBeUndefined();
  });
});

describe("Set special pricing dialog", () => {
  const SET = `POST ${BILLING_PATHS.specialSet}`;

  async function fillGood(dialog: HTMLElement) {
    field(SPECIAL_PERCENT_LABEL, "20");
    field(SPECIAL_DURATION_LABEL, "months");
    field(SPECIAL_MONTHS_LABEL, "6");
    field(SPECIAL_LABEL_LABEL, "Partner discount");
    fillTicket();
    return dialog;
  }

  it("names a refused value before any passkey prompt (S3, S11)", async () => {
    const deps = stubDeps(routes(adminMe, base));
    const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
    field(SPECIAL_PERCENT_LABEL, "100");
    field(SPECIAL_DURATION_LABEL, "forever");
    field(SPECIAL_LABEL_LABEL, "Partner discount");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    expect((await screen.findByRole("alert")).textContent).toBe(SPECIAL_FULL_TOO_LONG);

    field(SPECIAL_DURATION_LABEL, "once");
    field(SPECIAL_LABEL_LABEL, "50% off!");
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(SPECIAL_LABEL_INVALID));
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(callsTo(deps, BILLING_PATHS.specialSet)).toHaveLength(0);
  });

  it("reviews the price in words, then sends the exact body with the passkey", async () => {
    const deps = stubDeps(
      routes(adminMe, base, {
        [SET]: {
          status: 200,
          body: {
            specialPriceId: special.id,
            state: "scheduled",
            noticeSent: true,
          },
        },
      }),
    );
    const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
    field("Kind of special price", "amount_off");
    field("Amount off each month, in AUD", "50.50");
    field(SPECIAL_DURATION_LABEL, "months");
    field(SPECIAL_MONTHS_LABEL, "6");
    field(SPECIAL_LABEL_LABEL, "Partner discount");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    const review = await screen.findByRole("dialog", { name: SPECIAL_REVIEW_TITLE });
    expect(within(review).getByText(/AUD 50\.50 off each month for 6 months/)).not.toBeNull();
    expect(within(review).getByText("In words: fifty dollars and fifty cents.")).not.toBeNull();
    expect(within(review).getByText(/The client is emailed before this is set\./)).not.toBeNull();
    expect(deps.credentials.get).not.toHaveBeenCalled();

    clickIn(review, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText(SPECIAL_DONE_MESSAGE);
    const sent = callsTo(deps, BILLING_PATHS.specialSet);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      [
        "amountMinor",
        "assertion",
        "duration",
        "durationMonths",
        "invoiceLabel",
        "kind",
        "organisationId",
        "percentOff",
        "reason",
        "starts",
        "startsOn",
        "ticketReference",
      ].sort(),
    );
    expect(body).toMatchObject({
      organisationId: ORG_ID,
      kind: "amount_off",
      amountMinor: 5050,
      percentOff: null,
      duration: "months",
      durationMonths: 6,
      starts: "next_invoice",
      startsOn: null,
      reason: "partner",
      invoiceLabel: "Partner discount",
      ticketReference: TICKET,
    });
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.orgGet)).toHaveLength(2));
  });

  // The date must be ahead of today, so it is worked out from the clock.
  const ahead = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

  it.each([
    [
      "percent_off",
      SPECIAL_PERCENT_LABEL,
      "20",
      "20 percent off each community's monthly price with no end date, from the first paid bill on or after",
    ],
    [
      "amount_off",
      SPECIAL_AMOUNT_OFF_LABEL,
      "50",
      "AUD 50.00 off each month with no end date, from the first paid bill on or after",
    ],
    [
      "custom_price",
      SPECIAL_CUSTOM_LABEL,
      "150",
      "A price of AUD 150.00 for each community each month with no end date, from",
    ],
  ])("reviews when a dated %s price starts", async (kind, label, value, words) => {
    const deps = stubDeps(routes(adminMe, base));
    const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
    field(SPECIAL_KIND_LABEL, kind);
    field(label, value);
    field(SPECIAL_DURATION_LABEL, "forever");
    field(SPECIAL_STARTS_LABEL, "on_date");
    field(SPECIAL_DATE_LABEL, ahead);
    field(SPECIAL_LABEL_LABEL, "Partner discount");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    const review = await screen.findByRole("dialog", { name: SPECIAL_REVIEW_TITLE });
    expect(within(review).getByText(`${words} ${formatDate(ahead)}.`)).not.toBeNull();
  });

  it("says when a forever special price went ahead without the email", async () => {
    const deps = stubDeps(
      routes(adminMe, base, {
        [SET]: {
          status: 200,
          body: { specialPriceId: special.id, state: "scheduled", noticeSent: false },
        },
      }),
    );
    const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
    field(SPECIAL_PERCENT_LABEL, "10");
    field(SPECIAL_DURATION_LABEL, "forever");
    field(SPECIAL_LABEL_LABEL, "Partner discount");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    clickIn(
      await screen.findByRole("dialog", { name: SPECIAL_REVIEW_TITLE }),
      BILLING_DIALOG_PASSKEY_LABEL,
    );
    await screen.findByText(SPECIAL_DONE_NOT_EMAILED_MESSAGE);
  });

  it.each(["no_billing_contact", "mail_unavailable", "open_change", "invoiced"])(
    "shows the words for %s",
    async (code) => {
      const deps = stubDeps(
        routes(adminMe, base, { [SET]: { status: 409, body: { error: code } } }),
      );
      const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
      await fillGood(dialog);
      clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
      clickIn(
        await screen.findByRole("dialog", { name: SPECIAL_REVIEW_TITLE }),
        BILLING_DIALOG_PASSKEY_LABEL,
      );
      expect((await screen.findByRole("alert")).textContent).toBe(BILLING_ERROR_MESSAGES[code]);
    },
  );

  it("passes axe, open and on its review step", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(routes(adminMe, base));
    const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
    expect((await axe.run(document.body, options)).violations).toEqual([]);
    await fillGood(dialog);
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    await screen.findByRole("dialog", { name: SPECIAL_REVIEW_TITLE });
    expect((await axe.run(document.body, options)).violations).toEqual([]);
  }, 30_000);
});

describe("Cancel and end special pricing, setup fee override, price move", () => {
  it("ends an active special price and says the date", async () => {
    const deps = stubDeps(
      routes(
        adminMe,
        { ...base, specialPricing: special },
        {
          [`POST ${BILLING_PATHS.specialEnd}`]: { status: 200, body: { endsOn: "2027-02-15" } },
        },
      ),
    );
    const dialog = await openDialog(deps, SPECIAL_END_LABEL, "End this special price?");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText("Done. The special price ends on 15 Feb 2027.");
    expect(Object.keys(callsTo(deps, BILLING_PATHS.specialEnd)[0]!.body as object).sort()).toEqual([
      "assertion",
      "organisationId",
      "ticketReference",
    ]);
  });

  it("cancels a scheduled special price", async () => {
    const deps = stubDeps(
      routes(
        adminMe,
        { ...base, specialPricing: { ...special, state: "scheduled" } },
        {
          [`POST ${BILLING_PATHS.specialCancel}`]: { status: 200, body: { cancelled: true } },
        },
      ),
    );
    const dialog = await openDialog(deps, SPECIAL_CANCEL_LABEL, "Cancel this special price?");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText("Done. The special price is cancelled.");
  });

  it("waives the setup fee, and refuses a reduced fee at or above the list fee", async () => {
    const deps = stubDeps(
      routes(
        adminMe,
        { ...base, state: "none", priceAmountMinor: null },
        {
          [`POST ${BILLING_PATHS.setupFee}`]: {
            status: 200,
            body: { setupFeeOverride: { amountMinor: 0, reason: "partner" } },
          },
        },
      ),
    );
    const dialog = await openDialog(deps, SETUP_FEE_OVERRIDE_LABEL, SETUP_FEE_DIALOG_TITLE);
    field("What to do", "reduce");
    field("Reduced setup fee", "1500");
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    await screen.findByRole("alert");
    expect(callsTo(deps, BILLING_PATHS.setupFee)).toHaveLength(0);

    field("What to do", "waive");
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    const review = await screen.findByRole("dialog", { name: "Check the setup fee" });
    expect(within(review).getByText(/waived/)).not.toBeNull();
    clickIn(review, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText(SETUP_FEE_DONE_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.setupFee)[0]!.body).toMatchObject({
      organisationId: ORG_ID,
      mode: "waive",
      amountMinor: null,
      reason: "partner",
      ticketReference: TICKET,
    });
  });

  it("moves a client to the current price, with the new amount in words", async () => {
    const deps = stubDeps(
      routes(adminMe, base, {
        [`POST ${BILLING_PATHS.moveStart}`]: {
          status: 200,
          body: { priceMoveId: move.id, startsOn: "2027-02-15" },
        },
      }),
    );
    const dialog = await openDialog(deps, MOVE_START_LABEL, MOVE_DIALOG_TITLE);
    expect(
      within(dialog).getByText(
        /from AUD 200\.00 a month, plus GST to AUD 240\.00 a month, plus GST/,
      ),
    ).not.toBeNull();
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    const review = await screen.findByRole("dialog", { name: MOVE_REVIEW_TITLE });
    expect(within(review).getByText("In words: two hundred and forty dollars.")).not.toBeNull();
    expect(deps.credentials.get).not.toHaveBeenCalled();
    clickIn(review, BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText(moveDoneWithDate("15 Feb 2027"));
    expect(Object.keys(callsTo(deps, BILLING_PATHS.moveStart)[0]!.body as object).sort()).toEqual([
      "assertion",
      "organisationId",
      "ticketReference",
    ]);
  });

  it.each([
    ["already_current", 409],
    ["no_billing_contact", 409],
    ["mail_claimed", 409],
    ["stripe_unavailable", 502],
  ])("shows the words for %s on a move", async (code, status) => {
    const deps = stubDeps(
      routes(adminMe, base, {
        [`POST ${BILLING_PATHS.moveStart}`]: { status, body: { error: code } },
      }),
    );
    const dialog = await openDialog(deps, MOVE_START_LABEL, MOVE_DIALOG_TITLE);
    fillTicket();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    clickIn(
      await screen.findByRole("dialog", { name: MOVE_REVIEW_TITLE }),
      BILLING_DIALOG_PASSKEY_LABEL,
    );
    expect((await screen.findByRole("alert")).textContent).toBe(BILLING_ERROR_MESSAGES[code]);
  });

  it("cancels a price move and says when the client was not emailed", async () => {
    for (const [noticeSent, words] of [
      [true, CANCEL_MOVE_DONE_MESSAGE],
      [false, CANCEL_MOVE_DONE_NO_EMAIL_MESSAGE],
    ] as const) {
      history.replaceState(null, "", "#/");
      document.body.innerHTML = "";
      const deps = stubDeps(
        routes(
          adminMe,
          { ...base, priceMove: move },
          {
            [`POST ${BILLING_PATHS.moveCancel}`]: {
              status: 200,
              body: { cancelled: true, noticeSent },
            },
          },
        ),
      );
      const dialog = await openDialog(deps, MOVE_CANCEL_LABEL, "Cancel this price move?");
      fillTicket();
      clickIn(dialog, BILLING_DIALOG_PASSKEY_LABEL);
      await screen.findByText(words);
    }
  });

  it("passes axe on the panel with a special price and a move", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(routes(adminMe, { ...base, specialPricing: special, priceMove: move }));
    await openPanel(deps);
    expect((await axe.run(document.body, options)).violations).toEqual([]);
  }, 30_000);
});

describe("Special pricing for a client with no plan", () => {
  const noPlan = {
    ...base,
    state: "none",
    planKey: null,
    quantity: null,
    stripePriceId: null,
    priceAmountMinor: null,
    listPriceMinor: null,
    onCurrentPrice: false,
    planChoices: [
      { planKey: "starter", listPriceMinor: 24_000 },
      { planKey: "growth", listPriceMinor: null },
    ],
  };
  const PLAN = "Plan this price is for";

  function fill() {
    field(SPECIAL_PERCENT_LABEL, "20");
    field(SPECIAL_MONTHS_LABEL, "6");
    field(SPECIAL_LABEL_LABEL, "Partner discount");
    fillTicket();
  }

  it("asks which plan, shows that plan's price and sends the plan", async () => {
    const deps = stubDeps(
      routes(adminMe, noPlan, {
        [`POST ${BILLING_PATHS.specialSet}`]: {
          status: 200,
          body: { specialPriceId: special.id, state: "waiting", noticeSent: true },
        },
      }),
    );
    const dialog = await openDialog(deps, SPECIAL_SET_LABEL, SPECIAL_DIALOG_TITLE);
    const plan = within(dialog).getByLabelText(PLAN) as HTMLSelectElement;
    expect(plan.value).toBe("");
    expect([...plan.options].map((option) => [option.textContent, option.disabled])).toEqual([
      ["Choose a plan", false],
      ["Starter", false],
      ["Growth (no recorded price)", true],
    ]);
    fill();
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    expect(within(dialog).getByRole("alert").textContent).toBe(
      "Choose the plan this price is for.",
    );
    fireEvent.change(plan, { target: { value: "starter" } });
    expect(
      within(dialog).getByText("List price: AUD 240.00 a month, plus GST, for each community."),
    ).not.toBeNull();
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    clickIn(dialog, BILLING_DIALOG_REVIEW_LABEL);
    expect(
      within(screen.getByRole("dialog")).getByText(
        "For the Starter plan, listed at AUD 240.00 a month, plus GST, for each community. It is used when they buy that plan, and not if they buy the other one.",
      ),
    ).not.toBeNull();
    clickIn(screen.getByRole("dialog"), BILLING_DIALOG_PASSKEY_LABEL);
    await screen.findByText(SPECIAL_DONE_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.specialSet)[0]!.body).toMatchObject({
      planKey: "starter",
      percentOff: 20,
    });
  });

  it("offers no special price when no plan has a recorded price", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        ...noPlan,
        planChoices: noPlan.planChoices.map((choice) => ({ ...choice, listPriceMinor: null })),
      }),
    );
    const panel = within(await openPanel(deps));
    await panel.findByRole("button", { name: "Change how they pay" });
    expect(panel.queryByRole("button", { name: SPECIAL_SET_LABEL })).toBeNull();
  });

  it("says which plan a waiting special price is for", async () => {
    const deps = stubDeps(
      routes(adminMe, { ...noPlan, specialPricing: { ...special, state: "waiting" } }),
    );
    const panel = within(await openPanel(deps));
    expect(panel.getByText("For the Starter plan.")).not.toBeNull();
  });
});
