import { configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminMe,
  BILLING_PATHS,
  GROWTH_PRICE_ID,
  OPERATOR_USER_ID,
  pricesRoutes,
  priceList,
  securityMe,
  settingsExclusive,
  STARTER_PRICE_ID,
  supportMe,
  TICKET,
  untaggedList,
} from "./billing-test-support.js";
import {
  AMOUNT_INVALID_MESSAGE,
  AMOUNT_LABEL,
  AMOUNT_RANGE_MESSAGE,
  BILLING_DIALOG_BACK_LABEL,
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_DIALOG_REVIEW_LABEL,
  BILLING_ERROR_MESSAGES,
  BAD_REQUEST_MESSAGE,
  CHANGE_PRICE_LABEL,
  changeDialogTitle,
  CREATE_PRICE_LABEL,
  createDialogTitle,
  FORBIDDEN_MESSAGE,
  GST_CHANGE_LABEL,
  LOST_ANSWER_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  PRICE_CREATED_MESSAGE,
  PRICES_HEADING,
  PRICES_LOAD_ERROR_MESSAGE,
  PRICES_NOT_SET_MESSAGE,
  PRICES_NOT_TAGGED_BANNER,
  PRICES_NO_LOOKUP_KEY_COMMAND,
  PRICES_NO_LOOKUP_KEY_TEXT,
  RECORD_BUTTON_LABEL,
  RECORD_CURRENT_MESSAGE,
  RECORD_DIALOG_TITLE,
  RECORD_DONE_MESSAGE,
  SESSION_ENDED_MESSAGE,
  PRICES_TABLE_LABEL,
  SYNC_BUTTON_LABEL,
  SYNC_MATCH_MESSAGE,
  SYNC_NO_LOOKUP_KEY_MESSAGE,
  SYNC_NO_STRIPE_MESSAGE,
  TAG_DIALOG_TITLE,
  TAG_DONE_MESSAGE,
  TAG_PRICES_LABEL,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

// CI runners are about ten times slower than a laptop: wait longer for a screen to load.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const HASH = "#/billing/prices";

type Deps = ReturnType<typeof stubDeps>;

async function openPage(deps: Deps) {
  const view = renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 1, name: PRICES_HEADING });
  await screen.findByRole("table", { name: "Prices by plan" });
  return view;
}

function rowByPlan(plan: string): HTMLElement {
  const rows = screen.getAllByRole("row");
  const found = rows.find((row) => within(row).queryByText(plan, { exact: true }) !== null);
  if (!found) {
    throw new Error(`no row for ${plan}`);
  }
  return found;
}

function callsTo(deps: Deps, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

function fillTicket(value = TICKET) {
  fireEvent.change(screen.getByLabelText(TICKET_LABEL), { target: { value } });
}

async function dialogNamed(name: string) {
  return await screen.findByRole("dialog", { name });
}

const ASSERTION_KEYS = ["authenticatorData", "clientDataJSON", "credentialId", "signature"];

describe("Plans and prices: access and navigation", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  it("shows the link to platform_admin and platform_support, and to nobody else", async () => {
    for (const [me, shown] of [
      [adminMe, true],
      [supportMe, true],
      [securityMe, false],
    ] as const) {
      const deps = stubDeps(pricesRoutes(me));
      const { unmount } = renderAt("#/", deps);
      await screen.findByRole("heading", { level: 1, name: "Directory" });
      if (shown) {
        const link = await screen.findByRole("link", { name: PRICES_HEADING });
        expect(link.getAttribute("href")).toBe(HASH);
      } else {
        await waitFor(() => expect(screen.queryByRole("link", { name: "Sign out" })).toBeNull());
        expect(screen.queryByRole("link", { name: PRICES_HEADING })).toBeNull();
      }
      unmount();
    }
  });

  it("sends an operator without the view permission to the directory", async () => {
    const deps = stubDeps(pricesRoutes(securityMe));
    renderAt(HASH, deps);
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(location.hash).toBe("#/");
    expect(callsTo(deps, BILLING_PATHS.list)).toHaveLength(0);
  });

  it("reads the permission keys as well as the roles", async () => {
    const deps = stubDeps(pricesRoutes({ status: 200, body: { roleKeys: ["ops.billing.view"] } }));
    await openPage(deps);
    expect(screen.queryByRole("button", { name: TAG_PRICES_LABEL })).toBeNull();
  });

  it("sends a signed-out visitor to sign in", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    renderAt(HASH, deps);
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
  });
});

describe("Plans and prices: reading", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("says 'including GST' in the table and the confirmation when prices include GST", async () => {
    const inclusive = { ...settingsExclusive.settings, pricesIncludeGst: true };
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, { status: 200, body: { settings: inclusive } }),
    );
    await openPage(deps);
    expect(
      await within(rowByPlan("Starter")).findByText("AUD 200.00 a month, including GST"),
    ).not.toBeNull();
    expect(
      within(rowByPlan("Setup fee")).getByText("AUD 1,500.00 once, including GST"),
    ).not.toBeNull();
    expect(screen.queryByText(/plus GST/)).toBeNull();
    fireEvent.click(
      within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) }),
    );
    await dialogNamed(changeDialogTitle("Starter"));
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "220.50" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    expect(
      await screen.findByText("The price will be AUD 220.50 a month, including GST."),
    ).not.toBeNull();
  });

  it.each([
    ["not set", { status: 200, body: { settings: null } }],
    ["unreadable", { status: 500, body: { error: "internal_error" } }],
  ])("adds no GST words when the settings are %s", async (_name, settings) => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, settings));
    await openPage(deps);
    expect(await within(rowByPlan("Starter")).findByText("AUD 200.00 a month")).not.toBeNull();
    expect(within(rowByPlan("Setup fee")).getByText("AUD 1,500.00 once")).not.toBeNull();
    expect(screen.queryByText(/plus GST|including GST/)).toBeNull();
    fireEvent.click(
      within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) }),
    );
    await dialogNamed(changeDialogTitle("Starter"));
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "220.50" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    expect(await screen.findByText("The price will be AUD 220.50 a month.")).not.toBeNull();
  });

  it("shows a loading message, then the table with each amount in words of the spec", async () => {
    // The list answers only once the test lets it, so the loading state can be seen.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = stubDeps(
      pricesRoutes(adminMe, async () => {
        await held;
        return new Response(JSON.stringify(priceList), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    renderAt(HASH, deps);
    await screen.findByRole("heading", { level: 1, name: PRICES_HEADING });
    expect(screen.getAllByText("Loading prices.").length).toBeGreaterThan(0);
    release();
    await screen.findByRole("table", { name: "Prices by plan" });

    const starter = within(rowByPlan("Starter"));
    expect(await starter.findByText("AUD 200.00 a month, plus GST")).not.toBeNull();
    expect(starter.getByText("ch_plan_starter")).not.toBeNull();
    // The Since column and the newest history row both carry the day.
    expect(starter.getAllByText("6 Dec 2026")).toHaveLength(2);
    expect(starter.getByText("2 subscriptions")).not.toBeNull();
    expect(starter.getByText("1 not yet known")).not.toBeNull();

    expect(within(rowByPlan("Growth")).getByText("AUD 500.00 a month, plus GST")).not.toBeNull();
    const setup = within(rowByPlan("Setup fee"));
    expect(setup.getByText("AUD 1,500.00 once, plus GST")).not.toBeNull();
    expect(setup.getByText("Not applicable")).not.toBeNull();
    expect(screen.queryByText(PRICES_NOT_TAGGED_BANNER)).toBeNull();
    expect(screen.queryByText(PRICES_NOT_SET_MESSAGE)).toBeNull();
  });

  it("offers each plan's history under its row, closed until opened, newest first, in plain words", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    await openPage(deps);
    // The GST wording arrives with the settings.
    await within(rowByPlan("Starter")).findByText("AUD 200.00 a month, plus GST");
    const disclosure = within(rowByPlan("Starter"))
      .getByText("View", { exact: false })
      .closest("details")!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector("summary")!.textContent).toBe("View history for Starter");

    fireEvent.click(disclosure.querySelector("summary")!);
    expect(disclosure.open).toBe(true);
    const items = within(disclosure).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "AUD 200.00 a month, plus GST. Price changed. 6 Dec 2026.",
      "AUD 180.00 a month, plus GST. Recorded from Stripe. 20 Nov 2026.",
      "AUD 150.00 a month, plus GST. First recorded. 1 Nov 2026.",
    ]);
    expect(within(disclosure).getAllByText(/Nov 2026|Dec 2026/)[0]!.tagName).toBe("TIME");

    // The setup fee reads "once", and a created row says so.
    const fee = within(rowByPlan("Setup fee"));
    fireEvent.click(fee.getByText("View", { exact: false }));
    expect(fee.getByRole("listitem").textContent).toBe(
      "AUD 1,500.00 once, plus GST. Price created. 6 Dec 2026.",
    );
    // The operator is internal: no ID is on the page.
    expect(document.body.textContent).not.toContain(OPERATOR_USER_ID);
  });

  it("says there is no history yet for a plan with no recorded price, with nothing to open", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, { status: 200, body: untaggedList }));
    await openPage(deps);
    expect(screen.getAllByText("No history yet.")).toHaveLength(3);
    expect(document.querySelector("details")).toBeNull();
  });

  it("reads with POST only, an empty body and nothing in the URL", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    await openPage(deps);
    const list = callsTo(deps, BILLING_PATHS.list);
    expect(list).toHaveLength(1);
    expect(list[0]!.method).toBe("POST");
    expect(list[0]!.body).toEqual({});
    expect(list[0]!.url).toBe(BILLING_PATHS.list);
  });

  it("says 'Not set in the console' for each plan and shows the banner when nothing is tagged", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, { status: 200, body: untaggedList }));
    await openPage(deps);
    expect(screen.getByText(PRICES_NOT_TAGGED_BANNER)).not.toBeNull();
    expect(screen.getAllByText(PRICES_NOT_SET_MESSAGE)).toHaveLength(3);
    const change = screen.getAllByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) });
    expect(change).toHaveLength(3);
    for (const button of change) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
    expect(screen.getAllByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) })).toHaveLength(3);
  });

  it("shows the ops error banner and tries again when the prices cannot be read", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, [{ status: 500 }, { status: 200, body: priceList }]),
    );
    renderAt(HASH, deps);
    const alert = await screen.findByText(PRICES_LOAD_ERROR_MESSAGE);
    expect(alert.closest("[role=alert]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await screen.findByRole("table", { name: "Prices by plan" });
  });

  it("treats an answer that is not the contract as a failure", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, { status: 200, body: { prices: "x" } }));
    renderAt(HASH, deps);
    await screen.findByText(PRICES_LOAD_ERROR_MESSAGE);
  });

  it("holds Tag current Prices and Sync from Stripe in the header of the prices panel, for an admin", async () => {
    await openPage(stubDeps(pricesRoutes(adminMe)));
    const heading = screen.getByRole("heading", { level: 2, name: PRICES_TABLE_LABEL });
    const panel = heading.closest("[data-slot=panel]") as HTMLElement;
    expect(within(panel).getByRole("table", { name: PRICES_TABLE_LABEL })).not.toBeNull();
    const head = panel.querySelector("[data-slot=panel-head]") as HTMLElement;
    expect(within(head).getByRole("button", { name: TAG_PRICES_LABEL })).not.toBeNull();
    expect(within(head).getByRole("button", { name: SYNC_BUTTON_LABEL })).not.toBeNull();
    // Each header button carries its icon.
    expect(
      within(head).getByRole("button", { name: TAG_PRICES_LABEL }).querySelector("svg"),
    ).not.toBeNull();
    expect(
      within(head).getByRole("button", { name: SYNC_BUTTON_LABEL }).querySelector("svg"),
    ).not.toBeNull();
  });

  it("shows platform_support the table and no edit control", async () => {
    const deps = stubDeps(pricesRoutes(supportMe));
    await openPage(deps);
    for (const name of [
      TAG_PRICES_LABEL,
      SYNC_BUTTON_LABEL,
      CHANGE_PRICE_LABEL,
      CREATE_PRICE_LABEL,
      GST_CHANGE_LABEL,
    ]) {
      expect(screen.queryByRole("button", { name: new RegExp(name) })).toBeNull();
    }
    // The shell's Menu and Sign out are the only buttons left.
    // Menu is an icon button now, so it is read by its accessible name.
    expect(
      screen
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label") ?? button.textContent),
    ).toEqual(["Menu", "Sign out"]);
  });

  it("shows platform_support the empty state without Create a price", async () => {
    const deps = stubDeps(pricesRoutes(supportMe, { status: 200, body: untaggedList }));
    await openPage(deps);
    expect(screen.getAllByText(PRICES_NOT_SET_MESSAGE)).toHaveLength(3);
    expect(screen.queryByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) })).toBeNull();
  });
});

// Growth has no Stripe lookup key: the same list, with Growth's key empty.
const keylessList = {
  prices: priceList.prices.map((row) =>
    row.priceKey === "growth" ? { ...row, lookupKey: null } : row,
  ),
};

describe("Plans and prices: a plan with no Stripe lookup key", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("says how to set the key in the Actions cell and offers no Create or Change", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, { status: 200, body: keylessList }));
    await openPage(deps);
    const row = rowByPlan("Growth");
    expect(within(row).queryByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) })).toBeNull();
    expect(within(row).queryByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) })).toBeNull();
    expect(
      within(row).getByText(PRICES_NO_LOOKUP_KEY_COMMAND, { selector: "code" }),
    ).not.toBeNull();
    expect(
      within(row)
        .getAllByRole("cell")
        .some((cell) => cell.textContent === PRICES_NO_LOOKUP_KEY_TEXT),
    ).toBe(true);
    expect(PRICES_NO_LOOKUP_KEY_TEXT).toBe("No Stripe lookup key. Set it with billing-admin plan.");
    // The other plans are unchanged.
    expect(
      within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) }),
    ).not.toBeNull();
    expect(within(rowByPlan("Starter")).queryByText(PRICES_NO_LOOKUP_KEY_COMMAND)).toBeNull();
  });

  it("reads the Tag result for that plan in the words of the spec", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, { status: 200, body: keylessList }, undefined, {
        [`POST ${BILLING_PATHS.tag}`]: {
          status: 200,
          body: {
            results: [
              { priceKey: "starter", status: "tagged" },
              { priceKey: "growth", status: "no_lookup_key" },
              { priceKey: "setup_fee", status: "unchanged" },
            ],
          },
        },
      }),
    );
    await openPage(deps);
    fireEvent.click(screen.getByRole("button", { name: TAG_PRICES_LABEL }));
    const dialog = await dialogNamed(TAG_DIALOG_TITLE);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    const notice = (await screen.findByText(TAG_DONE_MESSAGE)).closest("[role=status]")!;
    expect(notice.textContent).toContain(
      "Growth: it has no Stripe lookup key. Set it with billing-admin plan.",
    );
    expect(notice.textContent).toContain("Starter: tagged");
  });

  it.each([
    ["Change price", "change"],
    ["Create a price", "create"],
  ])("answers a 409 no_lookup_key from %s with the spec's message", async (_name, which) => {
    const path = which === "change" ? BILLING_PATHS.change : BILLING_PATHS.create;
    const deps = stubDeps(
      pricesRoutes(
        adminMe,
        { status: 200, body: which === "change" ? priceList : untaggedList },
        undefined,
        { [`POST ${path}`]: { status: 409, body: { error: "no_lookup_key" } } },
      ),
    );
    await openPage(deps);
    const label = which === "change" ? CHANGE_PRICE_LABEL : CREATE_PRICE_LABEL;
    fireEvent.click(within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(label) }));
    await dialogNamed(
      which === "change" ? changeDialogTitle("Starter") : createDialogTitle("Starter"),
    );
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "220.50" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    const alert = (
      await screen.findByText(
        "This plan has no Stripe lookup key yet. Set it with billing-admin plan, then try again.",
      )
    ).closest("[role=alert]");
    expect(alert).not.toBeNull();
  });

  it("shows 'No lookup key' in the sync preview and offers no Record for it", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, { status: 200, body: keylessList }, undefined, {
        [`POST ${BILLING_PATHS.sync}`]: {
          status: 200,
          body: {
            rows: [
              {
                priceKey: "growth",
                lookupKey: null,
                stripe: null,
                latest: null,
                differs: false,
              },
            ],
          },
        },
      }),
    );
    await openPage(deps);
    fireEvent.click(screen.getByRole("button", { name: SYNC_BUTTON_LABEL }));
    await screen.findByText("No lookup key");
    expect(SYNC_NO_LOOKUP_KEY_MESSAGE).toBe("No lookup key");
    expect(screen.queryByText(SYNC_NO_STRIPE_MESSAGE)).toBeNull();
    expect(screen.queryByRole("button", { name: new RegExp(RECORD_BUTTON_LABEL) })).toBeNull();
  });

  it("passes axe with the list row, the sync row, and the Tag and 409 messages", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, { status: 200, body: keylessList }, undefined, {
        [`POST ${BILLING_PATHS.sync}`]: {
          status: 200,
          body: {
            rows: [
              { priceKey: "growth", lookupKey: null, stripe: null, latest: null, differs: false },
            ],
          },
        },
        [`POST ${BILLING_PATHS.tag}`]: {
          status: 200,
          body: { results: [{ priceKey: "growth", status: "no_lookup_key" }] },
        },
        [`POST ${BILLING_PATHS.change}`]: { status: 409, body: { error: "no_lookup_key" } },
      }),
    );
    const { container } = await openPage(deps);
    const options = { rules: { "color-contrast": { enabled: false } } };
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SYNC_BUTTON_LABEL }));
    await screen.findByText(SYNC_NO_LOOKUP_KEY_MESSAGE);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: TAG_PRICES_LABEL }));
    const dialog = await dialogNamed(TAG_DIALOG_TITLE);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(/it has no Stripe lookup key/);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    fireEvent.click(
      within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) }),
    );
    await dialogNamed(changeDialogTitle("Starter"));
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "220.50" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(BILLING_ERROR_MESSAGES.no_lookup_key!);
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});

describe("Plans and prices: Tag current Prices", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  async function openTagDialog(deps: Deps) {
    await openPage(deps);
    const trigger = screen.getByRole("button", { name: TAG_PRICES_LABEL });
    trigger.focus();
    fireEvent.click(trigger);
    return await dialogNamed(TAG_DIALOG_TITLE);
  }

  it("refuses a bad ticket before any passkey prompt", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    const dialog = await openTagDialog(deps);
    fillTicket("ab");
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(TICKET_INVALID_MESSAGE);
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(0);
    expect(callsTo(deps, BILLING_PATHS.tag)).toHaveLength(0);
  });

  it("runs the passkey step, then sends the exact body, and reads the table again", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.tag}`]: {
          status: 200,
          body: {
            results: [
              { priceKey: "starter", status: "tagged" },
              { priceKey: "growth", status: "unchanged" },
              { priceKey: "setup_fee", status: "no_active_price" },
            ],
          },
        },
      }),
    );
    const dialog = await openTagDialog(deps);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));

    const status = await screen.findByText(TAG_DONE_MESSAGE);
    const notice = status.closest("[role=status]")!;
    expect(notice.textContent).toContain("Starter: tagged");
    expect(notice.textContent).toContain("Growth: already tagged");
    expect(notice.textContent).toContain("Setup fee: Stripe has no active Price for it");

    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    const options = callsTo(deps, BILLING_PATHS.options);
    expect(options).toHaveLength(1);
    expect(options[0]!.body).toEqual({});
    const sent = callsTo(deps, BILLING_PATHS.tag);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["assertion", "ticketReference"]);
    expect(body.ticketReference).toBe(TICKET);
    expect(Object.keys(body.assertion as object).sort()).toEqual(ASSERTION_KEYS);
    expect(sent[0]!.url).toBe(BILLING_PATHS.tag);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.list)).toHaveLength(2));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("answers a cancelled passkey prompt with the passkey message and sends nothing", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    deps.credentials.get.mockRejectedValue(new Error("cancelled"));
    const dialog = await openTagDialog(deps);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(PASSKEY_FAILED_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.tag)).toHaveLength(0);
  });

  it("says the role does not include it when the options route answers 403", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.options}`]: { status: 403 },
      }),
    );
    const dialog = await openTagDialog(deps);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(FORBIDDEN_MESSAGE);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("goes back to sign-in when the session has ended", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.tag}`]: { status: 401 },
        "POST /v1/ops/session/refresh": { status: 401 },
      }),
    );
    const dialog = await openTagDialog(deps);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect((await screen.findByRole("alert")).textContent).toBe(SESSION_ENDED_MESSAGE);
  });

  it("says the result could not be confirmed when the answer is lost", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.tag}`]: () => Promise.reject(new TypeError("network")),
      }),
    );
    const dialog = await openTagDialog(deps);
    fillTicket();
    fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(LOST_ANSWER_MESSAGE);
  });

  it("closes with Cancel and returns focus to the button, sending nothing", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    const dialog = await openTagDialog(deps);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: TAG_PRICES_LABEL })),
    );
    expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(0);
  });
});

describe("Plans and prices: Change price", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  async function openChange(deps: Deps, plan = "Starter") {
    await openPage(deps);
    const trigger = within(rowByPlan(plan)).getByRole("button", {
      name: new RegExp(CHANGE_PRICE_LABEL),
    });
    trigger.focus();
    fireEvent.click(trigger);
    return await dialogNamed(changeDialogTitle(plan));
  }

  function amount() {
    return screen.getByLabelText(AMOUNT_LABEL) as HTMLInputElement;
  }

  async function review(value: string, ticket = TICKET) {
    fireEvent.change(amount(), { target: { value } });
    fillTicket(ticket);
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
  }

  const changed = {
    status: 200,
    body: {
      price: {
        stripePriceId: "price_starter_new",
        amountMinor: 22_050,
        currency: "AUD",
        reason: "changed",
        createdAt: "2026-12-07T01:00:00.000Z",
      },
    },
  };

  function changeRoutes(answer: StubRoutes[string] = changed): StubRoutes {
    return { [`POST ${BILLING_PATHS.change}`]: answer };
  }

  it("repeats the amount in words before the passkey step", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps);
    await review("220.50");
    const confirmation = await screen.findByText(
      "In words: two hundred and twenty dollars and fifty cents.",
    );
    expect(confirmation).not.toBeNull();
    expect(screen.getByText("The price will be AUD 220.50 a month, plus GST.")).not.toBeNull();
    // Nothing has gone to the passkey or the API yet.
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(0);
    expect(callsTo(deps, BILLING_PATHS.change)).toHaveLength(0);
  });

  it("goes back from the confirmation to the amount", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps);
    await review("220.50");
    await screen.findByText(/In words:/);
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_BACK_LABEL }));
    expect(amount().value).toBe("220.50");
  });

  it("converts dollars and cents to integer cents and sends the exact body", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps);
    await review("220.50");
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(PRICE_CHANGED_MESSAGE);

    const sent = callsTo(deps, BILLING_PATHS.change);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "amountMinor",
      "assertion",
      "expectedCurrentPriceId",
      "priceKey",
      "ticketReference",
    ]);
    expect(body.priceKey).toBe("starter");
    expect(body.amountMinor).toBe(22_050);
    expect(Number.isInteger(body.amountMinor)).toBe(true);
    expect(body.expectedCurrentPriceId).toBe(STARTER_PRICE_ID);
    expect(body.ticketReference).toBe(TICKET);
    expect(Object.keys(body.assertion as object).sort()).toEqual(ASSERTION_KEYS);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.list)).toHaveLength(2));
  });

  it("sends the Price of the row it was opened on", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps, "Growth");
    await review("510");
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(PRICE_CHANGED_MESSAGE);
    const body = callsTo(deps, BILLING_PATHS.change)[0]!.body as Record<string, unknown>;
    expect(body).toMatchObject({
      priceKey: "growth",
      amountMinor: 51_000,
      expectedCurrentPriceId: GROWTH_PRICE_ID,
    });
  });

  it("refuses a third decimal place before sending anything", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps);
    await review("220.505");
    await screen.findByText(AMOUNT_INVALID_MESSAGE);
    expect(screen.queryByText(/In words:/)).toBeNull();
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(0);
    expect(callsTo(deps, BILLING_PATHS.change)).toHaveLength(0);
  });

  it("refuses text, zero and more than AUD 100,000 with their own words", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps);
    await review("two hundred");
    await screen.findByText(AMOUNT_INVALID_MESSAGE);
    await review("0");
    await screen.findByText(AMOUNT_RANGE_MESSAGE);
    await review("100000.01");
    await screen.findByText(AMOUNT_RANGE_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.change)).toHaveLength(0);
  });

  it("refuses a bad ticket on the first step", async () => {
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    await openChange(deps);
    await review("220.50", "x");
    await screen.findByText(TICKET_INVALID_MESSAGE);
    expect(screen.queryByText(/In words:/)).toBeNull();
  });

  it.each([
    [409, "price_busy"],
    [409, "price_changed"],
    [409, "stripe_ahead"],
    [409, "same_amount"],
    [409, "not_tagged"],
    [409, "no_active_price"],
    [409, "settings_missing"],
    [422, "unsupported_price"],
    [500, "recorded_in_stripe_only"],
    [502, "stripe_failed"],
    [504, "stripe_unknown"],
    [503, "unavailable"],
  ])("answers %i %s with its message", async (status, code) => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, changeRoutes({ status, body: { error: code } })),
    );
    await openChange(deps);
    await review("220.50");
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(BILLING_ERROR_MESSAGES[code]);
    expect(screen.queryByText(PRICE_CHANGED_MESSAGE)).toBeNull();
  });

  it("answers an empty 400 with the bad request words", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, changeRoutes({ status: 400 })),
    );
    await openChange(deps);
    await review("220.50");
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    expect((await screen.findByRole("alert")).textContent).toBe(BAD_REQUEST_MESSAGE);
  });

  it("answers a 503 with the unavailable words", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, changeRoutes({ status: 503 })),
    );
    await openChange(deps);
    await review("220.50");
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    expect((await screen.findByRole("alert")).textContent).toBe(UNAVAILABLE_MESSAGE);
  });

  it("says the passkey check failed when the API asks for a fresh one", async () => {
    const deps = stubDeps(
      pricesRoutes(
        adminMe,
        undefined,
        undefined,
        changeRoutes({ status: 403, body: { error: "fresh_required" } }),
      ),
    );
    await openChange(deps);
    await review("220.50");
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(PASSKEY_FAILED_MESSAGE);
  });

  it("ignores a second confirm while the passkey step is running", async () => {
    let release!: (credential: unknown) => void;
    const deps = stubDeps(pricesRoutes(adminMe, undefined, undefined, changeRoutes()));
    deps.credentials.get.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await openChange(deps);
    await review("220.50");
    const confirm = await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    release({
      rawId: new Uint8Array([1]).buffer,
      response: {
        clientDataJSON: new Uint8Array([1]).buffer,
        authenticatorData: new Uint8Array([1]).buffer,
        signature: new Uint8Array([1]).buffer,
      },
    });
    await screen.findByText(PRICE_CHANGED_MESSAGE);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, BILLING_PATHS.change)).toHaveLength(1);
  });
});

describe("Plans and prices: Create a price", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("creates the price with the exact body, and no expected Price", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, { status: 200, body: untaggedList }, undefined, {
        [`POST ${BILLING_PATHS.create}`]: {
          status: 200,
          body: {
            price: {
              stripePriceId: "price_setup_new",
              amountMinor: 150_000,
              currency: "AUD",
              reason: "created",
              createdAt: "2026-12-07T01:00:00.000Z",
            },
          },
        },
      }),
    );
    await openPage(deps);
    fireEvent.click(
      within(rowByPlan("Setup fee")).getByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) }),
    );
    await dialogNamed(createDialogTitle("Setup fee"));
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "1500" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    await screen.findByText("In words: one thousand five hundred dollars.");
    expect(screen.getByText("The price will be AUD 1,500.00 once, plus GST.")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(PRICE_CREATED_MESSAGE);

    const body = callsTo(deps, BILLING_PATHS.create)[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "amountMinor",
      "assertion",
      "priceKey",
      "ticketReference",
    ]);
    expect(body.priceKey).toBe("setup_fee");
    expect(body.amountMinor).toBe(150_000);
  });

  it("says Stripe already holds a price when the API answers price_exists", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, { status: 200, body: untaggedList }, undefined, {
        [`POST ${BILLING_PATHS.create}`]: { status: 409, body: { error: "price_exists" } },
      }),
    );
    await openPage(deps);
    fireEvent.click(
      within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) }),
    );
    await dialogNamed(createDialogTitle("Starter"));
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "200" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    fireEvent.click(await screen.findByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    const alert = await screen.findByText(BILLING_ERROR_MESSAGES.price_exists!);
    expect(alert.closest("[role=alert]")).not.toBeNull();
  });

  it("offers Create a price only to a plan with no recorded price", async () => {
    const list = {
      prices: priceList.prices.map((row) =>
        row.priceKey === "setup_fee" ? { ...row, latest: null } : row,
      ),
    };
    const deps = stubDeps(pricesRoutes(adminMe, { status: 200, body: list }));
    await openPage(deps);
    expect(
      within(rowByPlan("Starter")).queryByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) }),
    ).toBeNull();
    expect(
      within(rowByPlan("Setup fee")).getByRole("button", { name: new RegExp(CREATE_PRICE_LABEL) }),
    ).not.toBeNull();
    // Only some plans are untagged, so the page-wide banner is not shown.
    expect(screen.queryByText(PRICES_NOT_TAGGED_BANNER)).toBeNull();
  });
});

describe("Plans and prices: Sync from Stripe", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  const syncAnswer = {
    status: 200,
    body: {
      rows: [
        {
          priceKey: "starter",
          lookupKey: "ch_plan_starter",
          stripe: {
            priceId: "price_starter_dash",
            amountMinor: 21_000,
            currency: "AUD",
            tagged: false,
            supported: true,
          },
          latest: {
            stripePriceId: STARTER_PRICE_ID,
            amountMinor: 20_000,
            currency: "AUD",
            reason: "tagged",
            createdAt: "2026-12-06T01:00:00.000Z",
          },
          differs: true,
        },
        {
          priceKey: "growth",
          lookupKey: "ch_plan_growth",
          stripe: {
            priceId: GROWTH_PRICE_ID,
            amountMinor: 50_000,
            currency: "AUD",
            tagged: true,
            supported: true,
          },
          latest: {
            stripePriceId: GROWTH_PRICE_ID,
            amountMinor: 50_000,
            currency: "AUD",
            reason: "tagged",
            createdAt: "2026-12-06T01:00:00.000Z",
          },
          differs: false,
        },
        {
          priceKey: "setup_fee",
          lookupKey: "setup_fee",
          stripe: null,
          latest: null,
          differs: false,
        },
      ],
    },
  };

  async function runSync(deps: Deps) {
    await openPage(deps);
    fireEvent.click(screen.getByRole("button", { name: SYNC_BUTTON_LABEL }));
  }

  it("reads Stripe without a passkey or a ticket and shows each difference", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, { [`POST ${BILLING_PATHS.sync}`]: syncAnswer }),
    );
    await runSync(deps);
    await screen.findByText("Stripe shows AUD 210.00; the console last set AUD 200.00.");
    expect(screen.getByText(SYNC_MATCH_MESSAGE)).not.toBeNull();
    expect(screen.getByText(SYNC_NO_STRIPE_MESSAGE)).not.toBeNull();
    expect(callsTo(deps, BILLING_PATHS.sync)[0]!.body).toEqual({});
    expect(deps.credentials.get).not.toHaveBeenCalled();
    expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(0);
    // Only the row that differs has a Record button.
    expect(screen.getAllByRole("button", { name: new RegExp(RECORD_BUTTON_LABEL) })).toHaveLength(
      1,
    );
  });

  it("records the price Stripe shows, with a ticket and the passkey", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.sync}`]: syncAnswer,
        [`POST ${BILLING_PATHS.record}`]: {
          status: 200,
          body: {
            price: {
              stripePriceId: "price_starter_dash",
              amountMinor: 21_000,
              currency: "AUD",
              reason: "synced",
              createdAt: "2026-12-07T01:00:00.000Z",
            },
          },
        },
      }),
    );
    await runSync(deps);
    await screen.findByText(/Stripe shows AUD 210.00/);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(RECORD_BUTTON_LABEL) }));
    await dialogNamed(RECORD_DIALOG_TITLE);
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(RECORD_DONE_MESSAGE);

    const body = callsTo(deps, BILLING_PATHS.record)[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "assertion",
      "priceKey",
      "stripePriceId",
      "ticketReference",
    ]);
    expect(body.priceKey).toBe("starter");
    expect(body.stripePriceId).toBe("price_starter_dash");
    expect(body.ticketReference).toBe(TICKET);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.list)).toHaveLength(2));
  });

  it("says so when the console already records that price", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.sync}`]: syncAnswer,
        [`POST ${BILLING_PATHS.record}`]: { status: 200, body: { price: null } },
      }),
    );
    await runSync(deps);
    await screen.findByText(/Stripe shows AUD 210.00/);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(RECORD_BUTTON_LABEL) }));
    await dialogNamed(RECORD_DIALOG_TITLE);
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
    await screen.findByText(RECORD_CURRENT_MESSAGE);
  });

  it("shows the ops error banner when Stripe cannot be reached", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.sync}`]: { status: 502, body: { error: "stripe_failed" } },
      }),
    );
    await runSync(deps);
    expect((await screen.findByRole("alert")).textContent).toBe(
      BILLING_ERROR_MESSAGES.stripe_failed,
    );
    // The table from the database is still there.
    expect(screen.getByRole("table", { name: "Prices by plan" })).not.toBeNull();
  });
});

describe("Plans and prices: accessibility", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  const options = { rules: { "color-contrast": { enabled: false } } };

  it("passes axe with data, with each dialog open, on the confirmation and with an error", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, {
        [`POST ${BILLING_PATHS.sync}`]: { status: 502, body: { error: "stripe_failed" } },
      }),
    );
    const { container } = await openPage(deps);
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    // The history disclosures, opened
    for (const plan of ["Starter", "Growth", "Setup fee"]) {
      fireEvent.click(within(rowByPlan(plan)).getByText("View", { exact: false }));
    }
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);

    // The tag dialog
    fireEvent.click(screen.getByRole("button", { name: TAG_PRICES_LABEL }));
    await dialogNamed(TAG_DIALOG_TITLE);
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The change dialog, its confirmation, and a field error
    fireEvent.click(
      within(rowByPlan("Starter")).getByRole("button", { name: new RegExp(CHANGE_PRICE_LABEL) }),
    );
    await dialogNamed(changeDialogTitle("Starter"));
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "1.234" } });
    fillTicket();
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    await screen.findByText(AMOUNT_INVALID_MESSAGE);
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fireEvent.change(screen.getByLabelText(AMOUNT_LABEL), { target: { value: "220.50" } });
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_REVIEW_LABEL }));
    await screen.findByText(/In words:/);
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: BILLING_DIALOG_BACK_LABEL }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // The sync error banner
    fireEvent.click(screen.getByRole("button", { name: SYNC_BUTTON_LABEL }));
    await screen.findByText(BILLING_ERROR_MESSAGES.stripe_failed!);
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  }, 30_000);

  it("passes axe on the empty state, the error state and platform_support's view", async () => {
    for (const routes of [
      pricesRoutes(adminMe, { status: 200, body: untaggedList }),
      pricesRoutes(supportMe),
      pricesRoutes(adminMe, { status: 500 }),
    ]) {
      const deps = stubDeps(routes);
      const view = renderAt(HASH, deps);
      await screen.findByRole("heading", { level: 1, name: PRICES_HEADING });
      await waitFor(() => expect(screen.queryByText("Loading prices.")).toBeNull());
      const results = await axe.run(view.container, options);
      expect(results.violations).toEqual([]);
      view.unmount();
    }
  }, 30_000);
});

describe("Plans and prices dates", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the Sydney day for a price made just before midnight in UTC", async () => {
    // 14:30 UTC on the 6th is 1:30 am on the 7th in Sydney.
    const lateStarter = {
      ...priceList.prices[0]!,
      latest: { ...priceList.prices[0]!.latest, createdAt: "2026-12-06T14:30:00.000Z" },
      history: [
        { ...priceList.prices[0]!.history[0]!, createdAt: "2026-12-06T14:30:00.000Z" },
        ...priceList.prices[0]!.history.slice(1),
      ],
    };
    const deps = stubDeps(
      pricesRoutes(adminMe, {
        status: 200,
        body: { prices: [lateStarter, ...priceList.prices.slice(1)] },
      }),
    );
    await openPage(deps);
    const starter = within(rowByPlan("Starter"));
    await starter.findByText("AUD 200.00 a month, plus GST");
    expect(starter.getAllByText("7 Dec 2026")).toHaveLength(2);
    expect(starter.queryByText("6 Dec 2026")).toBeNull();
  });
});
