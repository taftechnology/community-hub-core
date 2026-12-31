import { configure, fireEvent, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DIRECTORY_ACTIVE_LABEL,
  DIRECTORY_BILLING_FILTER_LABEL,
  DIRECTORY_COLUMN_BILLING,
  DIRECTORY_COLUMN_CREATED,
  DIRECTORY_COLUMN_PLAN,
  DIRECTORY_NOT_RECORDED,
  DIRECTORY_COLUMN_COMMUNITIES,
  DIRECTORY_COLUMN_KIND,
  DIRECTORY_COLUMN_ORGANISATION,
  DIRECTORY_COLUMN_REGION,
  DIRECTORY_COLUMN_STATUS,
  DIRECTORY_COLUMN_TYPE,
  DIRECTORY_EMPTY_MESSAGE,
  DIRECTORY_FORBIDDEN_MESSAGE,
  DIRECTORY_INTRO_MESSAGE,
  DIRECTORY_LOAD_ERROR_MESSAGE,
  DIRECTORY_LOADING_MESSAGE,
  DIRECTORY_NEW_COMMUNITY_LABEL,
  DIRECTORY_NO_MATCH_MESSAGE,
  DIRECTORY_NO_NAME_MESSAGE,
  DIRECTORY_SEARCH_LABEL,
  DIRECTORY_SEARCH_PLACEHOLDER,
  DIRECTORY_STAT_COMMUNITIES_LABEL,
  DIRECTORY_STAT_ORGANISATIONS_LABEL,
  DIRECTORY_STAT_SUSPENDED_LABEL,
  DIRECTORY_STAT_TRUNCATED_HINT,
  DIRECTORY_STATUS_FILTER_LABEL,
  DIRECTORY_SUSPENDED_LABEL,
  DIRECTORY_TABLE_CAPTION,
  DIRECTORY_TRUNCATED_MESSAGE,
  DIRECTORY_TYPE_FILTER_LABEL,
  KIND_SEVERAL_LABEL,
  KIND_SINGLE_LABEL,
  SESSION_ENDED_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { renderAt, stubDeps } from "./test-support.js";

// CI runners are about ten times slower than a laptop: wait longer for a screen to load.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const signedInMe = {
  status: 200,
  body: { roleKeys: ["ops.directory.view"] },
};

const org1Id = "00000000-0000-4000-8000-000000000001";
const comm1Id = "00000000-0000-4000-8000-000000000011";
const comm2Id = "00000000-0000-4000-8000-000000000012";
const org2Id = "00000000-0000-4000-8000-000000000002";

const sampleDirectory = {
  organisations: [
    {
      id: org1Id,
      slug: "org-alpha",
      name: "Alpha Parish Group",
      kind: "explicit",
      region: "ap-southeast-2",
      communities: [
        {
          id: comm1Id,
          slug: "community-one",
          name: "St Mary",
          typeKey: "church",
          typeLabel: "Parish / church",
          suspended: false,
        },
        {
          id: comm2Id,
          slug: "community-two",
          name: null,
          typeKey: "school",
          typeLabel: "School",
          suspended: true,
        },
      ],
    },
    {
      id: org2Id,
      slug: "org-beta",
      name: null,
      kind: "implicit",
      region: "ap-southeast-2",
      communities: [],
    },
  ],
  truncated: false,
};

const adminMe = {
  status: 200,
  body: { roles: ["platform_admin"] },
};
const supportMe = {
  status: 200,
  body: { roles: ["platform_support"] },
};

describe("Directory screen", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  it("renders names, kind in words, type and status, one row per community, and no community id", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });

    renderAt("#/", deps);

    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const table = await screen.findByRole("table");
    expect(within(table).getByText(DIRECTORY_TABLE_CAPTION)).not.toBeNull();
    for (const name of [
      DIRECTORY_COLUMN_ORGANISATION,
      DIRECTORY_COLUMN_KIND,
      DIRECTORY_COLUMN_REGION,
      DIRECTORY_COLUMN_COMMUNITIES,
      DIRECTORY_COLUMN_TYPE,
      DIRECTORY_COLUMN_STATUS,
    ]) {
      expect(within(table).getByRole("columnheader", { name })).not.toBeNull();
    }

    // Header, two communities of org-alpha, and org-beta with none.
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);

    // Row 1: org-alpha, first community. Named, so its slug is shown beneath.
    expect(within(rows[1]!).getByRole("link", { name: "Alpha Parish Group" })).not.toBeNull();
    expect(within(rows[1]!).getByText(KIND_SEVERAL_LABEL)).not.toBeNull();
    expect(within(rows[1]!).getByText("ap-southeast-2")).not.toBeNull();
    expect(within(rows[1]!).getByText("St Mary")).not.toBeNull();
    expect(within(rows[1]!).getByText("community-one")).not.toBeNull();
    expect(within(rows[1]!).getByText("Parish / church")).not.toBeNull();
    expect(within(rows[1]!).queryByText(DIRECTORY_SUSPENDED_LABEL)).toBeNull();

    // Row 2: a community from before names existed shows its slug, "No name yet" and "Suspended".
    // The organisation's cells repeat for screen readers only, without a second link.
    expect(within(rows[2]!).queryByRole("link")).toBeNull();
    expect(within(rows[2]!).getByText("community-two")).not.toBeNull();
    expect(within(rows[2]!).getByText(DIRECTORY_NO_NAME_MESSAGE)).not.toBeNull();
    expect(within(rows[2]!).getByText("School")).not.toBeNull();
    expect(within(rows[2]!).getByText(DIRECTORY_SUSPENDED_LABEL)).not.toBeNull();

    // Row 3: org-beta has no name and one community-less row.
    expect(within(rows[3]!).getByRole("link", { name: "org-beta" })).not.toBeNull();
    expect(within(rows[3]!).getByText(DIRECTORY_NO_NAME_MESSAGE)).not.toBeNull();
    expect(within(rows[3]!).getByText(KIND_SINGLE_LABEL)).not.toBeNull();

    // An organisation links by its id only; no community id is in the page at all.
    expect(
      within(rows[1]!).getByRole("link", { name: "Alpha Parish Group" }).getAttribute("href"),
    ).toBe(`#/organisations/${org1Id}`);
    expect(within(rows[3]!).getByRole("link", { name: "org-beta" }).getAttribute("href")).toBe(
      `#/organisations/${org2Id}`,
    );
    expect(document.body.innerHTML).not.toContain(comm1Id);
    expect(document.body.innerHTML).not.toContain(comm2Id);
    expect(document.body.textContent).not.toContain(org1Id);
    expect(document.body.textContent).not.toContain(org2Id);
  });

  it("filters by type and by suspended, in the browser, without another request", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    const directoryCalls = () => deps.calls.filter((c) => c.path === "/v1/ops/directory").length;
    expect(directoryCalls()).toBe(1);

    fireEvent.change(screen.getByLabelText(DIRECTORY_TYPE_FILTER_LABEL), {
      target: { value: "school" },
    });
    let table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByText("School")).not.toBeNull();
    expect(within(table).queryByText("St Mary")).toBeNull();

    fireEvent.change(screen.getByLabelText(DIRECTORY_TYPE_FILTER_LABEL), {
      target: { value: "church" },
    });
    fireEvent.change(screen.getByLabelText(DIRECTORY_STATUS_FILTER_LABEL), {
      target: { value: "suspended" },
    });
    // No suspended community is a church.
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(DIRECTORY_NO_MATCH_MESSAGE)).not.toBeNull();

    fireEvent.change(screen.getByLabelText(DIRECTORY_TYPE_FILTER_LABEL), {
      target: { value: "" },
    });
    table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByText(DIRECTORY_SUSPENDED_LABEL)).not.toBeNull();
    expect(directoryCalls()).toBe(1);
  });

  it("counts organisations, communities and suspended communities from the loaded list", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    const value = (label: string) =>
      within(screen.getByRole("group", { name: label })).getByText(/^\d+$/).textContent;
    expect(value(DIRECTORY_STAT_ORGANISATIONS_LABEL)).toBe("2");
    expect(value(DIRECTORY_STAT_COMMUNITIES_LABEL)).toBe("2");
    expect(value(DIRECTORY_STAT_SUSPENDED_LABEL)).toBe("1");
    for (const label of [
      DIRECTORY_STAT_ORGANISATIONS_LABEL,
      DIRECTORY_STAT_COMMUNITIES_LABEL,
      DIRECTORY_STAT_SUSPENDED_LABEL,
    ]) {
      expect(
        within(screen.getByRole("group", { name: label })).queryByText(
          DIRECTORY_STAT_TRUNCATED_HINT,
        ),
      ).toBeNull();
    }

    // The counts do not change with the filters.
    fireEvent.change(screen.getByLabelText(DIRECTORY_TYPE_FILTER_LABEL), {
      target: { value: "school" },
    });
    expect(value(DIRECTORY_STAT_COMMUNITIES_LABEL)).toBe("2");
  });

  it("truncated: each stat card adds 'of the first 500'", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: { ...sampleDirectory, truncated: true } },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    for (const label of [
      DIRECTORY_STAT_ORGANISATIONS_LABEL,
      DIRECTORY_STAT_COMMUNITIES_LABEL,
      DIRECTORY_STAT_SUSPENDED_LABEL,
    ]) {
      expect(
        within(screen.getByRole("group", { name: label })).getByText(DIRECTORY_STAT_TRUNCATED_HINT),
      ).not.toBeNull();
    }
    expect(screen.getByText(DIRECTORY_TRUNCATED_MESSAGE)).not.toBeNull();
  });

  it("searches by organisation name or slug, ignoring case, together with both filters", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    const search = screen.getByLabelText(DIRECTORY_SEARCH_LABEL);

    // By name, in another case: org-alpha's two communities, not org-beta.
    fireEvent.change(search, { target: { value: "ALPHA parish" } });
    let table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(3);
    expect(within(table).queryByRole("link", { name: "org-beta" })).toBeNull();

    // By slug: org-beta only.
    fireEvent.change(search, { target: { value: "Org-Beta" } });
    table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByRole("link", { name: "org-beta" })).not.toBeNull();

    // With the status filter: org-alpha's suspended community only.
    fireEvent.change(search, { target: { value: "alpha" } });
    fireEvent.change(screen.getByLabelText(DIRECTORY_STATUS_FILTER_LABEL), {
      target: { value: "suspended" },
    });
    table = screen.getByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByText("community-two")).not.toBeNull();
    expect(within(table).queryByText("community-one")).toBeNull();

    // With the type filter: nothing matches.
    fireEvent.change(screen.getByLabelText(DIRECTORY_STATUS_FILTER_LABEL), {
      target: { value: "" },
    });
    fireEvent.change(search, { target: { value: "beta" } });
    fireEvent.change(screen.getByLabelText(DIRECTORY_TYPE_FILTER_LABEL), {
      target: { value: "church" },
    });
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(DIRECTORY_NO_MATCH_MESSAGE)).not.toBeNull();

    // A search that matches nothing.
    fireEvent.change(screen.getByLabelText(DIRECTORY_TYPE_FILTER_LABEL), {
      target: { value: "" },
    });
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(DIRECTORY_NO_MATCH_MESSAGE)).not.toBeNull();
    expect(deps.calls.filter((c) => c.path === "/v1/ops/directory")).toHaveLength(1);
  });

  it("shows New community to platform_admin only", async () => {
    const adminDeps = stubDeps({
      "GET /v1/ops/me": adminMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    const first = renderAt("#/", adminDeps);
    await screen.findByRole("table");
    await screen.findByRole("button", { name: DIRECTORY_NEW_COMMUNITY_LABEL });
    first.unmount();

    const supportDeps = stubDeps({
      "GET /v1/ops/me": supportMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", supportDeps);
    await screen.findByRole("table");
    expect(screen.queryByRole("button", { name: DIRECTORY_NEW_COMMUNITY_LABEL })).toBeNull();
  });

  it("puts the organisation count and New community in the list card header", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": adminMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    const table = await screen.findByRole("table");
    const heading = screen.getByRole("heading", { level: 2, name: "Organisations (2)" });
    const card = heading.closest("section");
    expect(card).not.toBeNull();
    expect(card?.contains(table)).toBe(true);
    const head = card?.querySelector("[data-slot='panel-head']");
    expect(
      within(head as HTMLElement).getByRole("button", { name: DIRECTORY_NEW_COMMUNITY_LABEL }),
    ).not.toBeNull();
    // One New community button only, and it is not above the cards.
    expect(screen.getAllByRole("button", { name: DIRECTORY_NEW_COMMUNITY_LABEL })).toHaveLength(1);
    expect(screen.getByText(DIRECTORY_INTRO_MESSAGE)).not.toBeNull();
  });

  it("gives each stat card an icon tile and a tone", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    const tones = new Map([
      [DIRECTORY_STAT_ORGANISATIONS_LABEL, "teal"],
      [DIRECTORY_STAT_COMMUNITIES_LABEL, "blue"],
      [DIRECTORY_STAT_SUSPENDED_LABEL, "rose"],
    ]);
    for (const [label, tone] of tones) {
      const icon = screen
        .getByRole("group", { name: label })
        .querySelector("[data-slot='stat-card-icon']");
      expect(icon?.getAttribute("data-tone")).toBe(tone);
      expect(icon?.querySelector("svg")).not.toBeNull();
    }
  });

  it("names the search field and the two selects without visible labels", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    const search = screen.getByRole("searchbox", { name: DIRECTORY_SEARCH_LABEL });
    expect(search.getAttribute("placeholder")).toBe(DIRECTORY_SEARCH_PLACEHOLDER);
    expect(screen.getByRole("combobox", { name: DIRECTORY_TYPE_FILTER_LABEL })).not.toBeNull();
    expect(screen.getByRole("combobox", { name: DIRECTORY_STATUS_FILTER_LABEL })).not.toBeNull();
    expect(document.querySelector("label")).toBeNull();
  });

  it("shows Active and Suspended status badges with icons", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    renderAt("#/", deps);
    const table = await screen.findByRole("table");
    const active = within(table).getByText(DIRECTORY_ACTIVE_LABEL);
    expect(active.getAttribute("data-tone")).toBe("success");
    expect(active.querySelector("svg")).not.toBeNull();
    const suspended = within(table).getByText(DIRECTORY_SUSPENDED_LABEL);
    expect(suspended.getAttribute("data-tone")).toBe("danger");
    expect(suspended.querySelector("svg")).not.toBeNull();
  });

  it("truncated: true shows the notice", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": {
        status: 200,
        body: {
          ...sampleDirectory,
          truncated: true,
        },
      },
    });

    renderAt("#/", deps);

    await screen.findByRole("table");
    expect(screen.getByText(DIRECTORY_TRUNCATED_MESSAGE)).not.toBeNull();
  });

  it("an empty list shows the empty text", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": {
        status: 200,
        body: {
          organisations: [],
          truncated: false,
        },
      },
    });

    renderAt("#/", deps);

    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(await screen.findByText(DIRECTORY_EMPTY_MESSAGE)).not.toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a 403 shows the role text", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 403 },
    });

    renderAt("#/", deps);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(DIRECTORY_FORBIDDEN_MESSAGE);
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a 500 shows the failure text, and Try again refetches", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": [{ status: 500 }, { status: 200, body: sampleDirectory }],
    });

    renderAt("#/", deps);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(DIRECTORY_LOAD_ERROR_MESSAGE);
    const retryBtn = screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL });

    fireEvent.click(retryBtn);

    await screen.findByRole("table");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("an invalid body shows the could-not-load text and Try again", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: { invalid: true } },
    });

    renderAt("#/", deps);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(DIRECTORY_LOAD_ERROR_MESSAGE);
    expect(screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL })).not.toBeNull();
  });

  it("session ended: me 200, then directory 401, repeat 401, refresh 401 ends on Sign in with the session-ended alert", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });

    renderAt("#/", deps);

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(SESSION_ENDED_MESSAGE);
  });

  it("one rotation: directory 401, repeat 401, refresh 200, repeat 200 shows the table after exactly one refresh", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": [
        { status: 401 },
        { status: 401 },
        { status: 200, body: sampleDirectory },
      ],
      "POST /v1/ops/session/refresh": { status: 200 },
    });

    renderAt("#/", deps);

    await screen.findByRole("table");
    const refreshCalls = deps.calls.filter((c) => c.path === "/v1/ops/session/refresh");
    expect(refreshCalls).toHaveLength(1);
  });

  it("axe: passes on loading, list, empty, truncated, 403 and failed states", async () => {
    // 1. Loading state
    let resolveDir!: (val: unknown) => void;
    const pendingDir = new Promise((res) => {
      resolveDir = res;
    });
    const depsLoading = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": () => pendingDir as unknown as Response,
    });
    const { container: containerLoading, unmount: unmountLoading } = renderAt("#/", depsLoading);
    await screen.findByRole("status");
    expect(screen.getByRole("status").textContent).toBe(DIRECTORY_LOADING_MESSAGE);
    let results = await axe.run(containerLoading, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountLoading();
    resolveDir(new Response(JSON.stringify(sampleDirectory), { status: 200 }));

    // 2. List state
    const depsList = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: sampleDirectory },
    });
    const { container: containerList, unmount: unmountList } = renderAt("#/", depsList);
    await screen.findByRole("table");
    results = await axe.run(containerList, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountList();

    // 3. Empty state
    const depsEmpty = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    });
    const { container: containerEmpty, unmount: unmountEmpty } = renderAt("#/", depsEmpty);
    await screen.findByText(DIRECTORY_EMPTY_MESSAGE);
    results = await axe.run(containerEmpty, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountEmpty();

    // 4. Truncated state
    const depsTruncated = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 200, body: { ...sampleDirectory, truncated: true } },
    });
    const { container: containerTruncated, unmount: unmountTruncated } = renderAt(
      "#/",
      depsTruncated,
    );
    await screen.findByText(DIRECTORY_TRUNCATED_MESSAGE);
    results = await axe.run(containerTruncated, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountTruncated();

    // 5. 403 state
    const deps403 = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 403 },
    });
    const { container: container403, unmount: unmount403 } = renderAt("#/", deps403);
    await screen.findByRole("alert");
    results = await axe.run(container403, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmount403();

    // 6. Failed state
    const depsFailed = stubDeps({
      "GET /v1/ops/me": signedInMe,
      "GET /v1/ops/directory": { status: 500 },
    });
    const { container: containerFailed, unmount: unmountFailed } = renderAt("#/", depsFailed);
    await screen.findByRole("button", { name: TRY_AGAIN_BUTTON_LABEL });
    results = await axe.run(containerFailed, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountFailed();
  }, 30_000);
});

describe("Directory screen, billing and created date", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  const withBilling = {
    ...sampleDirectory,
    organisations: [
      {
        ...sampleDirectory.organisations[0]!,
        createdAt: "2026-12-03T01:00:00.000Z",
        billing: { state: "read_only", planLookupKey: "starter_monthly", quantity: 3 },
      },
      {
        ...sampleDirectory.organisations[1]!,
        createdAt: null,
        billing: null,
      },
    ],
  };

  it("keeps the table inside a positioned, horizontally scrolling container so a phone page never overflows", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": adminMe,
      "GET /v1/ops/directory": { status: 200, body: withBilling },
    });
    renderAt("#/", deps);
    const table = await screen.findByRole("table");
    const scroller = table.parentElement!;
    expect(scroller.className).toContain("overflow-x-auto");
    // The hidden caption is absolutely positioned: without a positioned scroller it spills out of it.
    expect(scroller.className).toMatch(/(^|\s)relative(\s|$)/);
  });

  it("shows Billing, Plan and Created to an operator who may view billing, and the read-only count", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": adminMe,
      "GET /v1/ops/directory": { status: 200, body: withBilling },
    });
    renderAt("#/", deps);
    const table = await screen.findByRole("table");
    for (const name of [
      DIRECTORY_COLUMN_BILLING,
      DIRECTORY_COLUMN_PLAN,
      DIRECTORY_COLUMN_CREATED,
    ]) {
      expect(within(table).getByRole("columnheader", { name })).not.toBeNull();
    }
    expect(within(table).getAllByText("Read-only").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("Starter, 3 communities").length).toBeGreaterThan(0);
    // No billing record: the same words as the organisation page.
    expect(within(table).getAllByText("By invoice (not set yet)").length).toBeGreaterThan(0);
    expect(within(table).queryByText("Not set up")).toBeNull();
    // 3 December 2026, 12pm Sydney time.
    expect(within(table).getAllByText(/3 Dec(ember)? 2026/).length).toBeGreaterThan(0);
    expect(within(table).getAllByText(DIRECTORY_NOT_RECORDED).length).toBeGreaterThan(0);
    // The "1 read-only" button sets the filter.
    fireEvent.click(screen.getByRole("button", { name: "1 read-only" }));
    const filter = screen.getByRole("combobox", { name: DIRECTORY_BILLING_FILTER_LABEL });
    expect((filter as HTMLSelectElement).value).toBe("read_only");
    expect(screen.queryByRole("link", { name: "org-beta" })).toBeNull();
    expect(screen.getByRole("link", { name: "Alpha Parish Group" })).not.toBeNull();
  });

  it("filters by billing state, and 'Invoiced' also matches an organisation with no account", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": adminMe,
      "GET /v1/ops/directory": { status: 200, body: withBilling },
    });
    renderAt("#/", deps);
    await screen.findByRole("table");
    fireEvent.change(screen.getByRole("combobox", { name: DIRECTORY_BILLING_FILTER_LABEL }), {
      target: { value: "invoiced" },
    });
    expect(screen.getByRole("link", { name: "org-beta" })).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Alpha Parish Group" })).toBeNull();
    expect(deps.calls.filter((c) => c.path === "/v1/ops/directory")).toHaveLength(1);
  });

  it("shows only the Created column, with no billing column, filter or count, to an operator without billing view", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roles: ["platform_security"] } },
      "GET /v1/ops/directory": {
        status: 200,
        body: {
          ...withBilling,
          organisations: withBilling.organisations.map((org) => ({ ...org, billing: undefined })),
        },
      },
    });
    renderAt("#/", deps);
    const table = await screen.findByRole("table");
    expect(
      within(table).getByRole("columnheader", { name: DIRECTORY_COLUMN_CREATED }),
    ).not.toBeNull();
    expect(
      within(table).queryByRole("columnheader", { name: DIRECTORY_COLUMN_BILLING }),
    ).toBeNull();
    expect(within(table).queryByRole("columnheader", { name: DIRECTORY_COLUMN_PLAN })).toBeNull();
    expect(screen.queryByRole("combobox", { name: DIRECTORY_BILLING_FILTER_LABEL })).toBeNull();
    expect(screen.queryByRole("button", { name: /read-only/ })).toBeNull();
  });
});
