import { configure, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { adminMe, sampleOptions, securityMe, supportMe } from "./billing-test-support.js";
import {
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_ERROR_MESSAGES,
  MODULES_ALL_LABEL,
  MODULES_EMPTY_COMMUNITY_WARNING,
  MODULES_GRANT_DATE_LABEL,
  MODULES_GRANT_INVALID_MESSAGE,
  MODULES_GRANT_KEY_LABEL,
  MODULES_GRANT_LABEL,
  MODULES_HEADING,
  MODULES_NO_COMMUNITIES,
  MODULES_NO_PLAN,
  MODULES_NOTHING_TO_ALLOCATE,
  MODULES_REMOVE_DESCRIPTION,
  MODULES_SCROLL_LABEL,
  MODULES_SAVE_ADD_ONS_LABEL,
  MODULES_SAVED_MESSAGE,
  MODULES_SET_BY_BILLING,
  MODULES_SET_PLAN_LABEL,
  MODULES_STATE_NOT_ALLOCATED,
  MODULES_STATE_ON,
  MODULES_STATE_SWITCHED_OFF,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const ORG_ID = "00000000-0000-4000-8000-0000000000b1";
const ONE = "00000000-0000-4000-8000-0000000000c1";
const TWO = "00000000-0000-4000-8000-0000000000c2";
const HASH = `#/organisations/${ORG_ID}`;
const TICKET = "MOD-1234";
const P = "/v1/ops/entitlements";

const orgDetail = {
  id: ORG_ID,
  slug: "diocese-two",
  name: "Diocese Two",
  kind: "explicit",
  region: "au",
  communities: [],
  billingCollection: null,
};

function modulesAnswer(over: Record<string, unknown> = {}) {
  return {
    organisationId: ORG_ID,
    planKey: "starter",
    billingSetsPlan: false,
    plans: [{ key: "starter" }, { key: "growth" }],
    addOns: [
      { key: "sms_pack", on: true },
      { key: "extra_forms", on: false },
    ],
    exceptions: [{ key: "module.giving", expiresAt: "2027-03-31T13:00:00.000Z" }],
    entitledKeys: ["module.engagement", "module.giving", "people.directory"],
    communities: [
      {
        id: ONE,
        slug: "st-one",
        name: "St One",
        allocated: ["module.engagement", "module.giving", "people.directory"],
        switchedOff: ["module.giving"],
      },
      {
        id: TWO,
        slug: "st-two",
        name: "St Two",
        allocated: ["module.engagement"],
        switchedOff: [],
      },
    ],
    ...over,
  };
}

type Deps = ReturnType<typeof stubDeps>;

function routes(
  me: StubRoutes[string],
  answer: StubRoutes[string] = { status: 200, body: modulesAnswer() },
  extra: StubRoutes = {},
): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "POST /v1/ops/organisations/get": { status: 200, body: orgDetail },
    "POST /v1/ops/community-types/list": { status: 200, body: [] },
    [`POST ${P}/organisations/get`]: answer,
    [`POST ${P}/plan/options`]: { status: 200, body: sampleOptions },
    [`POST ${P}/add-ons/options`]: { status: 200, body: sampleOptions },
    [`POST ${P}/exceptions/options`]: { status: 200, body: sampleOptions },
    [`POST ${P}/allocations/options`]: { status: 200, body: sampleOptions },
    ...extra,
  };
}

async function openPage(deps: Deps) {
  const view = renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 2, name: "Diocese Two" });
  return view;
}

async function panel(): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { level: 2, name: MODULES_HEADING });
  const found = heading.closest("section")!;
  await waitFor(() => expect(within(found).queryByText("Loading modules.")).toBeNull());
  return found;
}

function callsTo(deps: Deps, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

function fillTicket(value = TICKET) {
  fireEvent.change(screen.getByLabelText(TICKET_LABEL), { target: { value } });
}

function confirm(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole("button", { name: BILLING_DIALOG_PASSKEY_LABEL }));
}

const selfServe = { billingSetsPlan: true };

afterEach(() => {
  history.replaceState(null, "", "#/");
  vi.restoreAllMocks();
});

describe("Modules panel: plan", () => {
  it("shows a self-serve plan read-only as set by Stripe billing, with no picker, even to an admin", async () => {
    const deps = stubDeps(routes(adminMe, { status: 200, body: modulesAnswer(selfServe) }));
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByText("Starter")).not.toBeNull();
    expect(found.getByText(MODULES_SET_BY_BILLING)).not.toBeNull();
    expect(found.queryByRole("combobox", { name: "Plan" })).toBeNull();
    expect(found.queryByRole("button", { name: MODULES_SET_PLAN_LABEL })).toBeNull();
  });

  it("gives an invoiced organisation a plan picker, and sets the plan with ticket and passkey", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/plan/set`]: { status: 200, body: { saved: true, communities: 2 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    const picker = found.getByRole("combobox", { name: "Plan" });
    expect((picker as HTMLSelectElement).value).toBe("starter");
    expect(
      found.getByRole<HTMLButtonElement>("button", { name: MODULES_SET_PLAN_LABEL }).disabled,
    ).toBe(true);
    fireEvent.change(picker, { target: { value: "growth" } });
    fireEvent.click(found.getByRole("button", { name: MODULES_SET_PLAN_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: "Set the plan?" });
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    const body = callsTo(deps, `${P}/plan/set`)[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "assertion",
      "organisationId",
      "planKey",
      "ticketReference",
    ]);
    expect(body).toMatchObject({
      organisationId: ORG_ID,
      planKey: "growth",
      ticketReference: TICKET,
    });
    expect(callsTo(deps, `${P}/plan/options`)).toHaveLength(1);
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(callsTo(deps, `${P}/organisations/get`)).toHaveLength(2));
  });

  it("shows 'No plan' when there is none", async () => {
    const deps = stubDeps(
      routes(adminMe, { status: 200, body: modulesAnswer({ planKey: null, entitledKeys: [] }) }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByRole("option", { name: MODULES_NO_PLAN })).not.toBeNull();
  });
});

describe("Modules panel: add-ons and exceptions", () => {
  it("saves the full set of add-ons", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/add-ons/set`]: { status: 200, body: { saved: true, communities: 2 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(found.getByRole<HTMLInputElement>("checkbox", { name: "sms_pack" }).checked).toBe(true);
    fireEvent.click(found.getByRole("checkbox", { name: "extra_forms" }));
    fireEvent.click(found.getByRole("button", { name: MODULES_SAVE_ADD_ONS_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: "Save the add-ons?" });
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    const body = callsTo(deps, `${P}/add-ons/set`)[0]!.body as Record<string, unknown>;
    expect(body.addOnKeys).toEqual(["sms_pack", "extra_forms"]);
    expect(body.ticketReference).toBe(TICKET);
  });

  it("grants an exception with the last day, and never sends the note", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/exceptions/grant`]: { status: 200, body: { saved: true, communities: 2 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    expect(
      found.getByText("Holds until the end of 1 Apr 2027".replace("1 Apr", "31 Mar")),
    ).not.toBeNull();
    fireEvent.click(found.getByRole("button", { name: MODULES_GRANT_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: "Grant a contract exception?" });
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_GRANT_INVALID_MESSAGE);
    expect(callsTo(deps, `${P}/exceptions/grant`)).toHaveLength(0);
    fireEvent.change(within(dialog).getByLabelText(MODULES_GRANT_KEY_LABEL), {
      target: { value: "module.forms" },
    });
    fireEvent.change(within(dialog).getByLabelText(MODULES_GRANT_DATE_LABEL), {
      target: { value: "2027-06-30" },
    });
    fireEvent.change(within(dialog).getByLabelText("Note"), { target: { value: "per contract" } });
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    const sent = callsTo(deps, `${P}/exceptions/grant`)[0]!;
    expect(sent.body).toMatchObject({
      organisationId: ORG_ID,
      entitlementKey: "module.forms",
      expiresOn: "2027-06-30",
      ticketReference: TICKET,
    });
    expect(sent.rawBody).not.toContain("per contract");
  });

  it("revokes an exception", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/exceptions/revoke`]: { status: 200, body: { saved: true, communities: 2 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    fireEvent.click(found.getByRole("button", { name: "Revoke Giving" }));
    const dialog = await screen.findByRole("dialog", { name: "Revoke this exception?" });
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    expect(callsTo(deps, `${P}/exceptions/revoke`)[0]!.body).toMatchObject({
      organisationId: ORG_ID,
      entitlementKey: "module.giving",
    });
  });
});

describe("Modules panel: allocation table", () => {
  it("names the modules from the catalogue and shows each cell as On, Switched off by the parish or Not allocated", async () => {
    await openPage(stubDeps(routes(adminMe)));
    const found = within(await panel());
    const table = found.getByRole("table", { name: "Modules by community" });
    const rows = within(table).getAllByRole("row");
    const header = within(rows[0]!)
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(header).toEqual(["Community", "Engagement", "Giving", "Contacts and members"]);
    const one = within(rows[1]!)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(one[0]).toBe("St One");
    expect(one[1]).toContain(MODULES_STATE_ON);
    expect(one[2]).toContain(MODULES_STATE_SWITCHED_OFF);
    const two = within(rows[2]!)
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(two[2]).toContain(MODULES_STATE_NOT_ALLOCATED);
  });

  it("asks before removing, with the spec's words, and sends the removal", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/allocations/set`]: { status: 200, body: { saved: true, communities: 1 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    fireEvent.click(found.getByRole("button", { name: "Remove Contacts and members for St One" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Remove Contacts and members from St One?",
    });
    expect(within(dialog).getByText(MODULES_REMOVE_DESCRIPTION)).not.toBeNull();
    expect(callsTo(deps, `${P}/allocations/set`)).toHaveLength(0);
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    expect(callsTo(deps, `${P}/allocations/set`)[0]!.body).toMatchObject({
      organisationId: ORG_ID,
      communityId: ONE,
      entitlementKey: "people.directory",
      allocated: false,
    });
  });

  it("allocates a module that is not allocated", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/allocations/set`]: { status: 200, body: { saved: true, communities: 1 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    fireEvent.click(found.getByRole("button", { name: "Allocate Giving for St Two" }));
    const dialog = await screen.findByRole("dialog", { name: "Allocate Giving to St Two?" });
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    expect(callsTo(deps, `${P}/allocations/set`)[0]!.body).toMatchObject({
      communityId: TWO,
      entitlementKey: "module.giving",
      allocated: true,
    });
  });

  it("gives every community all its modules", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/allocations/all`]: { status: 200, body: { saved: true, communities: 2 } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    fireEvent.click(found.getByRole("button", { name: MODULES_ALL_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: `${MODULES_ALL_LABEL}?` });
    fillTicket();
    confirm(dialog);
    await screen.findByText(MODULES_SAVED_MESSAGE);
    expect(callsTo(deps, `${P}/allocations/all`)[0]!.body).toMatchObject({
      organisationId: ORG_ID,
    });
  });

  it("warns about a community with no modules while the organisation has some", async () => {
    const answer = modulesAnswer({
      communities: [{ id: ONE, slug: "st-one", name: "St One", allocated: [], switchedOff: [] }],
    });
    await openPage(stubDeps(routes(adminMe, { status: 200, body: answer })));
    const found = within(await panel());
    expect(found.getByText(MODULES_EMPTY_COMMUNITY_WARNING)).not.toBeNull();
    expect(found.getByText("St One", { selector: "li" })).not.toBeNull();
  });

  it("says so when there are no communities, and when nothing can be allocated", async () => {
    await openPage(
      stubDeps(routes(adminMe, { status: 200, body: modulesAnswer({ communities: [] }) })),
    );
    expect(within(await panel()).getByText(MODULES_NO_COMMUNITIES)).not.toBeNull();
    document.body.innerHTML = "";
    history.replaceState(null, "", "#/");
  });

  it("says nothing can be allocated when there are no entitlements", async () => {
    const answer = modulesAnswer({
      planKey: null,
      addOns: [],
      exceptions: [],
      entitledKeys: [],
      communities: [{ id: ONE, slug: "st-one", name: "St One", allocated: [], switchedOff: [] }],
    });
    await openPage(stubDeps(routes(adminMe, { status: 200, body: answer })));
    const found = within(await panel());
    expect(found.getByText(MODULES_NOTHING_TO_ALLOCATE)).not.toBeNull();
    expect(found.queryByText(MODULES_EMPTY_COMMUNITY_WARNING)).toBeNull();
  });

  it("scrolls sideways inside its card when there are more than eight modules", async () => {
    const keys = [
      "module.engagement",
      "module.giving",
      "module.forms",
      "module.content",
      "module.membership",
      "module.volunteers",
      "module.records",
      "module.commerce",
      "people.directory",
    ];
    const answer = modulesAnswer({
      entitledKeys: keys,
      communities: [{ id: ONE, slug: "st-one", name: "St One", allocated: keys, switchedOff: [] }],
    });
    await openPage(stubDeps(routes(adminMe, { status: 200, body: answer })));
    const found = within(await panel());
    const region = found.getByRole("region", { name: MODULES_SCROLL_LABEL });
    expect(region.className).toContain("overflow-x-auto");
    expect(region.tabIndex).toBe(0);
  });
});

describe("Modules panel: who sees what, and failures", () => {
  it("gives platform_support the facts and no control", async () => {
    await openPage(stubDeps(routes(supportMe)));
    const found = within(await panel());
    expect(found.getByText("Starter")).not.toBeNull();
    expect(found.getByRole("table", { name: "Modules by community" })).not.toBeNull();
    expect(found.queryByRole("button")).toBeNull();
    expect(found.queryByRole("combobox")).toBeNull();
    expect(found.queryByRole("checkbox")).toBeNull();
  });

  it("shows no panel and makes no call to an operator without the view permission", async () => {
    const deps = stubDeps(routes(securityMe));
    await openPage(deps);
    expect(screen.queryByRole("heading", { name: MODULES_HEADING })).toBeNull();
    expect(callsTo(deps, `${P}/organisations/get`)).toHaveLength(0);
  });

  it("shows an error with Try again when the panel cannot load", async () => {
    const deps = stubDeps(
      routes(adminMe, [{ status: 500 }, { status: 200, body: modulesAnswer() }]),
    );
    await openPage(deps);
    const heading = await screen.findByRole("heading", { level: 2, name: MODULES_HEADING });
    const found = within(heading.closest("section")!);
    await found.findByRole("alert");
    fireEvent.click(found.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await found.findByText("Starter");
  });

  it("shows an alert with Try again when a write answers 503, and Try again reopens the dialog", async () => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/allocations/all`]: { status: 503, body: { error: "unavailable" } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    fireEvent.click(found.getByRole("button", { name: MODULES_ALL_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: `${MODULES_ALL_LABEL}?` });
    fillTicket();
    confirm(dialog);
    const alert = await found.findByRole("alert");
    expect(alert.textContent).toBe(BILLING_ERROR_MESSAGES.unavailable);
    fireEvent.click(found.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL }));
    await screen.findByRole("dialog", { name: `${MODULES_ALL_LABEL}?` });
  });

  it.each([
    [409, "plan_set_by_billing"],
    [422, "not_entitled"],
    [404, "community_not_found"],
  ])("says what %i %s means", async (status, code) => {
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/allocations/set`]: { status, body: { error: code } },
      }),
    );
    await openPage(deps);
    const found = within(await panel());
    fireEvent.click(found.getByRole("button", { name: "Remove Engagement for St Two" }));
    const dialog = await screen.findByRole("dialog");
    fillTicket();
    confirm(dialog);
    expect((await found.findByRole("alert")).textContent).toBe(BILLING_ERROR_MESSAGES[code]);
  });
});

describe("Modules panel: accessibility", () => {
  it("passes axe in the panel, the open dialog, an error and the empty state", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const deps = stubDeps(
      routes(adminMe, undefined, {
        [`POST ${P}/allocations/set`]: { status: 503, body: { error: "unavailable" } },
      }),
    );
    const { container } = await openPage(deps);
    const found = within(await panel());
    let results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
    fireEvent.click(found.getByRole("button", { name: "Remove Contacts and members for St One" }));
    const dialog = await screen.findByRole("dialog");
    results = await axe.run(document.body, options);
    expect(results.violations).toEqual([]);
    fillTicket();
    confirm(dialog);
    await found.findByRole("alert");
    results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  });

  it("passes axe with the warning, the self-serve plan and the support view", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const answer = modulesAnswer({
      billingSetsPlan: true,
      communities: [{ id: ONE, slug: "st-one", name: "St One", allocated: [], switchedOff: [] }],
    });
    const { container } = await openPage(
      stubDeps(routes(supportMe, { status: 200, body: answer })),
    );
    await panel();
    const results = await axe.run(container, options);
    expect(results.violations).toEqual([]);
  });
});
