import { configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminMe,
  BILLING_PATHS,
  sampleOptions,
  securityMe,
  settingsExclusive,
  supportMe,
  STARTER_PRICE_ID,
  TICKET,
} from "./billing-test-support.js";
import {
  APPLY_GST_DIALOG_TITLE,
  APPLY_GST_DONE_MESSAGE,
  APPLY_GST_LABEL,
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_ERROR_MESSAGES,
  MODULES_SET_BY_BILLING,
  MODULES_SET_PLAN_LABEL,
  ORG_BILLING_HEADING,
  ORG_BILLING_LOAD_ERROR_MESSAGE,
  ORG_BILLING_NOT_RECORDED,
  PASSKEY_FAILED_MESSAGE,
  SETUP_PAID_DIALOG_TITLE,
  SETUP_PAID_DONE_MESSAGE,
  SETUP_PAID_LABEL,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

// CI runners are about ten times slower than a laptop: wait longer for a screen to load.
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

const billing = {
  organisationId: ORG_ID,
  state: "ok",
  mode: "self_serve",
  planKey: "starter",
  quantity: 3,
  stripePriceId: STARTER_PRICE_ID,
  priceAmountMinor: 20_000,
  taxRateCurrent: false,
  setupFeePaidAt: null,
  currentPeriodEnd: "2027-01-15T03:00:00.000Z",
  specialPricing: null,
  setupFeeOverride: { amountMinor: null, reason: null },
  priceMove: null,
  listPriceMinor: 20_000,
  onCurrentPrice: true,
  setupFeePriceMinor: 150_000,
  hasBillingRecord: true,
  planChoices: [],
};

type Deps = ReturnType<typeof stubDeps>;

function routes(
  me: StubRoutes[string],
  answer: StubRoutes[string] = { status: 200, body: billing },
  extra: StubRoutes = {},
): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "POST /v1/ops/organisations/get": { status: 200, body: orgDetail },
    "POST /v1/ops/community-types/list": { status: 200, body: [] },
    // The Recent operator actions panel: nothing yet, so it shows its plain line and no alert.
    "POST /v1/ops/audit/events": { status: 200, body: { events: [], nextCursor: null } },
    // The Modules panel: an organisation with nothing to allocate, so it shows plain lines and no alert.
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
    [`POST ${BILLING_PATHS.orgGet}`]: answer,
    [`POST ${BILLING_PATHS.options}`]: { status: 200, body: sampleOptions },
    [`POST ${BILLING_PATHS.settingsGet}`]: { status: 200, body: settingsExclusive },
    ...extra,
  };
}

async function openPage(deps: Deps) {
  const view = renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 2, name: "Diocese One" });
  await screen.findByRole("heading", { level: 2, name: /^Communities \(\d+\)$/ });
  return view;
}

async function panel(): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { level: 2, name: ORG_BILLING_HEADING });
  const found = heading.closest("section")!;
  await waitFor(() => expect(within(found).queryByText("Loading billing.")).toBeNull());
  return found;
}

function callsTo(deps: Deps, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

function fillTicket(value = TICKET) {
  fireEvent.change(screen.getByLabelText(TICKET_LABEL), { target: { value } });
}

describe("Organisation billing panel: reading", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the fields from the billing answer", async () => {
    const deps = stubDeps(routes(adminMe));
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("Paying")).not.toBeNull();
    expect(found.getByText("How they pay")).not.toBeNull();
    expect(found.getByText("By card")).not.toBeNull();
    expect(found.getByText("Starter")).not.toBeNull();
    expect(found.getByText("3")).not.toBeNull();
    expect(found.getByText("AUD 200.00 a month, plus GST")).not.toBeNull();
    expect(found.getByText("Not the current GST settings")).not.toBeNull();
    expect(found.getByText("Not paid")).not.toBeNull();
    const sent = callsTo(deps, BILLING_PATHS.orgGet);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toEqual({ organisationId: ORG_ID });
    expect(sent[0]!.url).toBe(BILLING_PATHS.orgGet);
  });

  it("holds the billing actions in the Billing panel header, for an admin only", async () => {
    await openPage(stubDeps(routes(adminMe)));
    const found = await panel();
    const head = found.querySelector("[data-slot=panel-head]") as HTMLElement;
    expect(within(head).getByRole("button", { name: APPLY_GST_LABEL })).not.toBeNull();
    expect(within(head).getByRole("button", { name: SETUP_PAID_LABEL })).not.toBeNull();
    expect(
      within(found)
        .getAllByRole("button")
        .every((button) => head.contains(button)),
    ).toBe(true);
  });

  it("says 'including GST' when the current settings include GST", async () => {
    const inclusive = { ...settingsExclusive.settings, pricesIncludeGst: true };
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${BILLING_PATHS.settingsGet}`]: { status: 200, body: { settings: inclusive } },
      }),
    );
    await openPage(deps);
    expect(within(await panel()).getByText("AUD 200.00 a month, including GST")).not.toBeNull();
  });

  it.each([
    ["not set", { status: 200, body: { settings: null } }],
    ["unreadable", { status: 500, body: { error: "internal_error" } }],
  ])("shows the amount with no GST words when the settings are %s", async (_name, answer) => {
    const deps = stubDeps(
      routes(adminMe, undefined, { [`POST ${BILLING_PATHS.settingsGet}`]: answer }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("AUD 200.00 a month")).not.toBeNull();
    expect(found.queryByText(/plus GST|including GST/)).toBeNull();
  });

  it("says 'Not recorded' when no history row has the client's Price", async () => {
    const deps = stubDeps(
      routes(adminMe, { status: 200, body: { ...billing, priceAmountMinor: null } }),
    );
    await openPage(deps);
    expect(within(await panel()).getByText(ORG_BILLING_NOT_RECORDED)).not.toBeNull();
  });

  it("shows when the current period ends, or that there is none", async () => {
    const deps = stubDeps(routes(adminMe, { status: 200, body: billing }));
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("Current period ends")).not.toBeNull();
    expect(found.getByText("15 Jan 2027")).not.toBeNull();
  });

  it("says 'No current period' when none is recorded", async () => {
    const deps = stubDeps(
      routes(adminMe, { status: 200, body: { ...billing, currentPeriodEnd: null } }),
    );
    await openPage(deps);
    expect(within(await panel()).getByText("No current period")).not.toBeNull();
  });

  it("shows the current GST settings, a paid setup fee and no Price for an invoiced client", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        status: 200,
        body: {
          ...billing,
          state: "invoiced",
          mode: "invoiced",
          planKey: null,
          quantity: null,
          stripePriceId: null,
          priceAmountMinor: null,
          taxRateCurrent: true,
          setupFeePaidAt: "2026-12-06T03:00:00.000Z",
        },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("The current GST settings")).not.toBeNull();
    expect(found.getByText("Paid on 6 Dec 2026")).not.toBeNull();
    expect(found.getByText("Invoiced, not collected through Stripe")).not.toBeNull();
  });

  const noRecord = {
    ...billing,
    mode: "invoiced",
    state: "invoiced",
    planKey: null,
    quantity: null,
    stripePriceId: null,
    priceAmountMinor: null,
    currentPeriodEnd: null,
    listPriceMinor: null,
    hasBillingRecord: false,
  };

  it("says how a client with no billing record pays, with no other rows", async () => {
    const deps = stubDeps(routes(adminMe, { status: 200, body: noRecord }));
    await openPage(deps);
    const found = await panel();
    expect([...found.querySelectorAll("dt")].map((term) => term.textContent)).toEqual([
      "How they pay",
    ]);
    expect(found.querySelector("dd")!.textContent).toBe("By invoice (not set yet)");
    expect(
      within(found)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Change how they pay"]);
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  it("shows the error banner when the organisation is not found", async () => {
    const deps = stubDeps(routes(adminMe, { status: 404, body: { error: "not_found" } }));
    await openPage(deps);
    const heading = await screen.findByRole("heading", { level: 2, name: ORG_BILLING_HEADING });
    await within(heading.closest("section")!).findByText(ORG_BILLING_LOAD_ERROR_MESSAGE);
  });

  it("shows the error banner and tries again", async () => {
    const deps = stubDeps(routes(adminMe, [{ status: 500 }, { status: 200, body: billing }]));
    await openPage(deps);
    const heading = await screen.findByRole("heading", { level: 2, name: ORG_BILLING_HEADING });
    const found = within(heading.closest("section")!);
    await found.findByText(ORG_BILLING_LOAD_ERROR_MESSAGE);
    fireEvent.click(found.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await found.findByText("Paying");
  });

  it("gives platform_support the fields and no button", async () => {
    const deps = stubDeps(routes(supportMe));
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("Paying")).not.toBeNull();
    expect(found.queryByRole("button")).toBeNull();
  });

  it("shows no panel and makes no billing call to an operator without the view permission", async () => {
    const deps = stubDeps(routes(securityMe));
    await openPage(deps);
    expect(screen.queryByRole("heading", { name: ORG_BILLING_HEADING })).toBeNull();
    expect(callsTo(deps, BILLING_PATHS.orgGet)).toHaveLength(0);
  });
});

describe("Organisation billing panel: writes", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  async function openDialog(deps: Deps, label: string, title: string) {
    await openPage(deps);
    const found = within(await panel());
    const trigger = await found.findByRole("button", { name: label });
    trigger.focus();
    fireEvent.click(trigger);
    return await screen.findByRole("dialog", { name: title });
  }

  function confirm(dialog: HTMLElement) {
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
  }

  it("applies the current GST settings with the exact body, then reads the panel again", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${BILLING_PATHS.applyTax}`]: { status: 200, body: { applied: true } },
      }),
    );
    const dialog = await openDialog(deps, APPLY_GST_LABEL, APPLY_GST_DIALOG_TITLE);
    fillTicket();
    confirm(dialog);
    await screen.findByText(APPLY_GST_DONE_MESSAGE);

    const sent = callsTo(deps, BILLING_PATHS.applyTax);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["assertion", "organisationId", "ticketReference"]);
    expect(body.organisationId).toBe(ORG_ID);
    expect(body.ticketReference).toBe(TICKET);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.orgGet)).toHaveLength(2));
    expect(sent[0]!.url).not.toContain(ORG_ID);
  });

  it("refuses a bad ticket before any passkey prompt", async () => {
    const deps = stubDeps(routes(adminMe));
    const dialog = await openDialog(deps, APPLY_GST_LABEL, APPLY_GST_DIALOG_TITLE);
    fillTicket("a");
    confirm(dialog);
    await screen.findByText(TICKET_INVALID_MESSAGE);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(callsTo(deps, BILLING_PATHS.applyTax)).toHaveLength(0);
  });

  it.each([
    [409, "settings_missing"],
    [409, "not_linked"],
    [404, "not_found"],
    [502, "stripe_failed"],
    [504, "stripe_unknown"],
  ])("answers %i %s when applying GST with its message", async (status, code) => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${BILLING_PATHS.applyTax}`]: { status, body: { error: code } },
      }),
    );
    const dialog = await openDialog(deps, APPLY_GST_LABEL, APPLY_GST_DIALOG_TITLE);
    fillTicket();
    confirm(dialog);
    expect((await screen.findByRole("alert")).textContent).toBe(BILLING_ERROR_MESSAGES[code]);
  });

  it("marks the setup fee paid with the exact body", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${BILLING_PATHS.setupPaid}`]: { status: 200, body: { setupFeePaid: true } },
      }),
    );
    const dialog = await openDialog(deps, SETUP_PAID_LABEL, SETUP_PAID_DIALOG_TITLE);
    fillTicket();
    confirm(dialog);
    await screen.findByText(SETUP_PAID_DONE_MESSAGE);

    const body = callsTo(deps, BILLING_PATHS.setupPaid)[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["assertion", "organisationId", "ticketReference"]);
    expect(body.organisationId).toBe(ORG_ID);
    expect(body.ticketReference).toBe(TICKET);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.orgGet)).toHaveLength(2));
  });

  it("answers already_paid with its message", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${BILLING_PATHS.setupPaid}`]: { status: 409, body: { error: "already_paid" } },
      }),
    );
    const dialog = await openDialog(deps, SETUP_PAID_LABEL, SETUP_PAID_DIALOG_TITLE);
    fillTicket();
    confirm(dialog);
    expect((await screen.findByRole("alert")).textContent).toBe(
      BILLING_ERROR_MESSAGES.already_paid,
    );
  });

  it("hides Mark setup fee paid once the fee is paid, and keeps Apply current GST settings", async () => {
    const deps = stubDeps(
      routes(adminMe, {
        status: 200,
        body: { ...billing, setupFeePaidAt: "2026-12-06T03:00:00.000Z" },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(found.queryByRole("button", { name: SETUP_PAID_LABEL })).toBeNull();
    expect(found.getByRole("button", { name: APPLY_GST_LABEL })).not.toBeNull();
  });

  it("answers a cancelled passkey prompt without sending the write", async () => {
    const deps = stubDeps(routes(adminMe));
    deps.credentials.get.mockRejectedValue(new Error("cancelled"));
    const dialog = await openDialog(deps, APPLY_GST_LABEL, APPLY_GST_DIALOG_TITLE);
    fillTicket();
    confirm(dialog);
    await screen.findByText(PASSKEY_FAILED_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.applyTax)).toHaveLength(0);
  });

  it("passes axe on the panel, the open dialog and an error", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${BILLING_PATHS.applyTax}`]: { status: 409, body: { error: "not_linked" } },
      }),
    );
    const { container } = await openPage(deps);
    await panel();
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    const trigger = screen.getByRole("button", { name: APPLY_GST_LABEL });
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: APPLY_GST_DIALOG_TITLE });
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fillTicket();
    confirm(dialog);
    await screen.findByText(BILLING_ERROR_MESSAGES.not_linked!);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});

describe("Organisation billing date", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the Sydney day for a set-up fee paid just before midnight in UTC", async () => {
    // 14:30 UTC on the 6th is 1:30 am on the 7th in Sydney.
    const deps = stubDeps(
      routes(adminMe, {
        status: 200,
        body: { ...billing, setupFeePaidAt: "2026-12-06T14:30:00.000Z" },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("Paid on 7 Dec 2026")).not.toBeNull();
  });
});

describe("Organisation billing panel: how they pay", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  const TO_CARD =
    "Until this client chooses a plan and pays, their staff can see everything but can't change anything. The setup fee is charged with the first payment. If they have paid it already, or it is waived, set that here before they pay.";
  const TO_INVOICE =
    "This client keeps working without paying by card. You set their plan and modules here, and send the invoices yourself.";
  const card = { ...billing, state: "none", mode: "self_serve" };
  const invoice = { ...billing, state: "invoiced", mode: "invoiced", planKey: null };

  async function openChange(deps: Deps, title: string) {
    await openPage(deps);
    const found = within(await panel());
    const trigger = await found.findByRole("button", { name: "Change how they pay" });
    trigger.focus();
    fireEvent.click(trigger);
    return { trigger, dialog: await screen.findByRole("dialog", { name: title }) };
  }

  const send = (dialog: HTMLElement) => {
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
  };

  it.each([
    ["card", "invoice", "self_serve", invoice, card, TO_CARD],
    ["invoice", "card", "invoiced", card, invoice, TO_INVOICE],
  ] as const)(
    "changes to paying by %s from %s: says what happens, sends the mode and reloads",
    async (to, _from, mode, before, after, words) => {
      const deps = stubDeps(
        routes(
          adminMe,
          [
            { status: 200, body: before },
            { status: 200, body: after },
          ],
          {
            [`POST ${BILLING_PATHS.modeSet}`]: {
              status: 200,
              body: { mode, state: after.state },
            },
          },
        ),
      );
      const { dialog } = await openChange(deps, `Change to paying by ${to}`);
      expect(within(dialog).getByText(words)).not.toBeNull();
      const results = await axe.run(document.body, {
        rules: { "color-contrast": { enabled: false } },
      });
      expect(results.violations).toEqual([]);
      send(dialog);
      await screen.findByText(`Done. This client now pays by ${to}.`);
      expect(callsTo(deps, BILLING_PATHS.modeSet)[0]!.body).toMatchObject({
        organisationId: ORG_ID,
        mode,
        ticketReference: TICKET,
        assertion: expect.anything(),
      });
      await waitFor(async () => expect(within(await panel()).getByText(`By ${to}`)).not.toBeNull());
      expect(callsTo(deps, BILLING_PATHS.orgGet)).toHaveLength(2);
    },
  );

  it.each([
    [
      "live_subscription",
      "This client has a live card subscription, so nothing was changed. Cancel it in Stripe first, then try again.",
    ],
    [
      "checkout_open",
      "A card payment is under way, so nothing was changed. Try again in a few minutes. If they have just paid, cancel the subscription in Stripe first.",
    ],
    [
      "open_change",
      "This client already has a special price or a price move open. Cancel or end it first.",
    ],
    [
      "unchanged",
      "This client already pays that way, so nothing was changed. Reload the page to see how they pay.",
    ],
  ])("says what to do when the change is refused as %s", async (code, words) => {
    const deps = stubDeps(
      routes(
        adminMe,
        { status: 200, body: card },
        { [`POST ${BILLING_PATHS.modeSet}`]: { status: 409, body: { error: code } } },
      ),
    );
    const { dialog } = await openChange(deps, "Change to paying by invoice");
    send(dialog);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(words);
  });

  it("reads the Modules panel again, leaving the message and focus where they are", async () => {
    const modules = {
      organisationId: ORG_ID,
      planKey: null,
      billingSetsPlan: false,
      plans: [{ key: "starter" }],
      addOns: [],
      exceptions: [],
      entitledKeys: [],
      communities: [],
    };
    const deps = stubDeps(
      routes(
        adminMe,
        [
          { status: 200, body: invoice },
          { status: 200, body: card },
        ],
        {
          "POST /v1/ops/entitlements/organisations/get": [
            { status: 200, body: modules },
            { status: 200, body: { ...modules, billingSetsPlan: true } },
          ],
          [`POST ${BILLING_PATHS.modeSet}`]: {
            status: 200,
            body: { mode: "self_serve", state: "none" },
          },
        },
      ),
    );
    const { dialog } = await openChange(deps, "Change to paying by card");
    await screen.findByText(MODULES_SET_PLAN_LABEL);
    send(dialog);
    const message = await screen.findByText("Done. This client now pays by card.");
    await screen.findByText(MODULES_SET_BY_BILLING);
    expect(screen.queryByRole("button", { name: MODULES_SET_PLAN_LABEL })).toBeNull();
    expect(document.activeElement).toBe(message.closest('[role="status"]'));
  });

  it("puts focus back on the button when the dialog is cancelled", async () => {
    const deps = stubDeps(routes(adminMe, { status: 200, body: card }));
    const { trigger, dialog } = await openChange(deps, "Change to paying by invoice");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(callsTo(deps, BILLING_PATHS.modeSet)).toHaveLength(0);
  });

  it("offers no change to an operator who may not edit billing", async () => {
    const deps = stubDeps(routes(supportMe, { status: 200, body: card }));
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("By card")).not.toBeNull();
    expect(found.queryByRole("button", { name: "Change how they pay" })).toBeNull();
  });
});
