import { configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  adminMe,
  BILLING_PATHS,
  pricesRoutes,
  settingsExclusive,
  supportMe,
  TICKET,
} from "./billing-test-support.js";
import {
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_ERROR_MESSAGES,
  GST_BASIS_FIELD_LABEL,
  GST_CHANGE_LABEL,
  GST_CHANGED_MESSAGE,
  GST_DESCRIPTION,
  GST_DIALOG_TITLE,
  GST_EXCLUSIVE_WORDS,
  GST_HEADING,
  GST_INCLUSIVE_WORDS,
  GST_LOAD_ERROR_MESSAGE,
  GST_NOT_SET_MESSAGE,
  GST_RATE_FIELD_LABEL,
  GST_RATE_INVALID_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  PRICES_HEADING,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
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
  await screen.findByRole("heading", { level: 2, name: GST_HEADING });
  return view;
}

function section(): HTMLElement {
  return screen.getByRole("heading", { level: 2, name: GST_HEADING }).closest("section")!;
}

function callsTo(deps: Deps, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

function changeRoutes(answer: StubRoutes[string]): StubRoutes {
  return { [`POST ${BILLING_PATHS.settingsChange}`]: answer };
}

async function openDialog() {
  // The button only appears once the settings have loaded.
  const trigger = await within(section()).findByRole("button", { name: GST_CHANGE_LABEL });
  trigger.focus();
  fireEvent.click(trigger);
  return await screen.findByRole("dialog", { name: GST_DIALOG_TITLE });
}

function fill(rate: string, basis: "exclusive" | "inclusive" = "exclusive", ticket = TICKET) {
  fireEvent.change(screen.getByLabelText(GST_RATE_FIELD_LABEL), { target: { value: rate } });
  fireEvent.change(screen.getByLabelText(GST_BASIS_FIELD_LABEL), { target: { value: basis } });
  fireEvent.change(screen.getByLabelText(TICKET_LABEL), { target: { value: ticket } });
}

function submit(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
}

describe("GST settings", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the current rate in percent and that prices exclude GST", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    await openPage(deps);
    const gst = within(await waitForData());
    expect(gst.getByText("10%")).not.toBeNull();
    expect(gst.getByText(GST_EXCLUSIVE_WORDS)).not.toBeNull();
    expect(callsTo(deps, BILLING_PATHS.settingsGet)[0]!.body).toEqual({});
  });

  it("describes the panel in its head", async () => {
    await openPage(stubDeps(pricesRoutes(adminMe)));
    const head = (await waitForData()).querySelector("[data-slot=panel-head]") as HTMLElement;
    expect(within(head).getByText(GST_DESCRIPTION)).not.toBeNull();
  });

  async function waitForData(): Promise<HTMLElement> {
    await waitFor(() => expect(within(section()).queryByText("Loading GST settings.")).toBeNull());
    return section();
  }

  it("says that prices include GST, and shows a part of a percent", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, {
        status: 200,
        body: {
          settings: { ...settingsExclusive.settings, gstRateBps: 1050, pricesIncludeGst: true },
        },
      }),
    );
    await openPage(deps);
    const gst = within(await waitForData());
    expect(gst.getByText("10.5%")).not.toBeNull();
    expect(gst.getByText(GST_INCLUSIVE_WORDS)).not.toBeNull();
  });

  it("shows a loading message first", async () => {
    // The settings answer only once the test lets them, so the loading state can be seen.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, async () => {
        await held;
        return new Response(JSON.stringify(settingsExclusive), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    renderAt(HASH, deps);
    await screen.findByRole("heading", { level: 2, name: GST_HEADING });
    expect(within(section()).getByText("Loading GST settings.")).not.toBeNull();
    release();
    await waitForData();
  });

  it("says there are no settings yet", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, { status: 200, body: { settings: null } }),
    );
    await openPage(deps);
    await waitForData();
    expect(within(section()).getByText(GST_NOT_SET_MESSAGE)).not.toBeNull();
    // An operator may still set the first row.
    expect(within(section()).getByRole("button", { name: GST_CHANGE_LABEL })).not.toBeNull();
  });

  it("shows the error banner, and tries again", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, [{ status: 500 }, { status: 200, body: settingsExclusive }]),
    );
    await openPage(deps);
    await within(section()).findByText(GST_LOAD_ERROR_MESSAGE);
    // The prices table still loaded.
    expect(screen.getByRole("table", { name: "Prices by plan" })).not.toBeNull();
    fireEvent.click(within(section()).getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await within(section()).findByText("10%");
  });

  it("puts Change GST settings in the header of the GST panel, for an admin", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    await openPage(deps);
    await within(section()).findByText("10%");
    const head = section().querySelector("[data-slot=panel-head]") as HTMLElement;
    expect(within(head).getByRole("button", { name: GST_CHANGE_LABEL })).not.toBeNull();
  });

  it("gives platform_support the settings and no Change button", async () => {
    const deps = stubDeps(pricesRoutes(supportMe));
    await openPage(deps);
    await within(section()).findByText("10%");
    expect(within(section()).queryByRole("button")).toBeNull();
  });

  it("sends the rate in basis points, the basis and the ticket, after the passkey step", async () => {
    const deps = stubDeps(
      pricesRoutes(
        adminMe,
        undefined,
        undefined,
        changeRoutes({ status: 200, body: { settingsId: "settings_row_1" } }),
      ),
    );
    await openPage(deps);
    const dialog = await openDialog();
    fill("10.5", "inclusive");
    submit(dialog);
    await screen.findByText(GST_CHANGED_MESSAGE);

    const sent = callsTo(deps, BILLING_PATHS.settingsChange);
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "assertion",
      "gstRateBps",
      "pricesIncludeGst",
      "ticketReference",
    ]);
    expect(body.gstRateBps).toBe(1050);
    expect(body.pricesIncludeGst).toBe(true);
    expect(body.ticketReference).toBe(TICKET);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(1);
    await waitFor(() => expect(callsTo(deps, BILLING_PATHS.settingsGet)).toHaveLength(2));
  });

  it.each([
    ["10", 1000],
    ["0", 0],
    ["7.5", 750],
    ["0.07", 7],
    ["50", 5000],
  ])("sends %s percent as %i basis points", async (percent, bps) => {
    const deps = stubDeps(
      pricesRoutes(
        adminMe,
        undefined,
        undefined,
        changeRoutes({ status: 200, body: { settingsId: "settings_row_1" } }),
      ),
    );
    await openPage(deps);
    const dialog = await openDialog();
    fill(percent);
    submit(dialog);
    await screen.findByText(GST_CHANGED_MESSAGE);
    const body = callsTo(deps, BILLING_PATHS.settingsChange)[0]!.body as Record<string, unknown>;
    expect(body.gstRateBps).toBe(bps);
    expect(body.pricesIncludeGst).toBe(false);
  });

  it.each(["", "abc", "50.01", "51", "-1", "10.555", "1e1", ".5", "10%"])(
    "refuses the rate %j before the passkey prompt",
    async (rate) => {
      const deps = stubDeps(
        pricesRoutes(adminMe, undefined, undefined, changeRoutes({ status: 200 })),
      );
      await openPage(deps);
      const dialog = await openDialog();
      fill(rate);
      submit(dialog);
      await screen.findByText(GST_RATE_INVALID_MESSAGE);
      expect(deps.credentials.get).not.toHaveBeenCalled();
      expect(callsTo(deps, BILLING_PATHS.options)).toHaveLength(0);
      expect(callsTo(deps, BILLING_PATHS.settingsChange)).toHaveLength(0);
    },
  );

  it("refuses a bad ticket before the passkey prompt", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    await openPage(deps);
    const dialog = await openDialog();
    fill("10", "exclusive", "no");
    submit(dialog);
    await screen.findByText(TICKET_INVALID_MESSAGE);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("starts the form from the current settings", async () => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, {
        status: 200,
        body: {
          settings: { ...settingsExclusive.settings, gstRateBps: 1050, pricesIncludeGst: true },
        },
      }),
    );
    await openPage(deps);
    await waitForData();
    await openDialog();
    expect((screen.getByLabelText(GST_RATE_FIELD_LABEL) as HTMLInputElement).value).toBe("10.5");
    expect((screen.getByLabelText(GST_BASIS_FIELD_LABEL) as HTMLSelectElement).value).toBe(
      "inclusive",
    );
  });

  it.each([
    [409, "settings_missing"],
    [502, "stripe_failed"],
    [504, "stripe_unknown"],
    [503, "unavailable"],
  ])("answers %i %s with its message", async (status, code) => {
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, undefined, changeRoutes({ status, body: { error: code } })),
    );
    await openPage(deps);
    const dialog = await openDialog();
    fill("10");
    submit(dialog);
    expect((await screen.findByRole("alert")).textContent).toBe(BILLING_ERROR_MESSAGES[code]);
    expect(screen.queryByText(GST_CHANGED_MESSAGE)).toBeNull();
  });

  it("answers a cancelled passkey prompt without sending the change", async () => {
    const deps = stubDeps(pricesRoutes(adminMe));
    deps.credentials.get.mockRejectedValue(new Error("cancelled"));
    await openPage(deps);
    const dialog = await openDialog();
    fill("10");
    submit(dialog);
    await screen.findByText(PASSKEY_FAILED_MESSAGE);
    expect(callsTo(deps, BILLING_PATHS.settingsChange)).toHaveLength(0);
  });

  it("passes axe on the section, the open dialog and an error", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(pricesRoutes(adminMe));
    const { container } = await openPage(deps);
    await waitForData();
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    const dialog = await openDialog();
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fill("abc");
    submit(dialog);
    await screen.findByText(GST_RATE_INVALID_MESSAGE);
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
  }, 30_000);
});

describe("GST settings date", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  it("shows the Sydney day for settings made just before midnight in UTC", async () => {
    // 14:30 UTC on the 6th is 1:30 am on the 7th in Sydney.
    const deps = stubDeps(
      pricesRoutes(adminMe, undefined, {
        status: 200,
        body: {
          settings: { ...settingsExclusive.settings, createdAt: "2026-12-06T14:30:00.000Z" },
        },
      }),
    );
    await openPage(deps);
    await waitFor(() => expect(within(section()).queryByText("Loading GST settings.")).toBeNull());
    const gst = within(section());
    expect(gst.getByText("7 Dec 2026")).not.toBeNull();
    expect(gst.queryByText("6 Dec 2026")).toBeNull();
  });
});
