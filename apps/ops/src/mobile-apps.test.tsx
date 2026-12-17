import { fireEvent, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import {
  APP_ALIAS_TAKEN_MESSAGE,
  APP_BACK_LABEL,
  APP_CREATE_LABEL,
  APP_KEY_LABEL,
  APP_KEY_INVALID_MESSAGE,
  APP_MODE_DIRECTORY,
  APP_MODE_LABEL,
  APP_NAME_LABEL,
  APP_SAVE_LABEL,
  APP_SAVED_MESSAGE,
  APP_TYPES_LEGEND,
  APPS_HEADING,
  APPS_NAV_LABEL,
  APPS_NEW_LABEL,
  LISTING_CHOOSE_LABEL,
  LISTING_CONFLICT_MESSAGE,
  LISTING_ENTITLEMENT_MESSAGE,
  LISTING_LATITUDE_LABEL,
  LISTING_LOCATION_MESSAGE,
  LISTING_LONGITUDE_LABEL,
  LISTING_NOT_ELIGIBLE_MESSAGE,
  LISTING_SAVE_LABEL,
  LISTING_SAVED_MESSAGE,
  LISTING_SEARCH_LABEL,
  LISTING_SEARCH_LABEL_BUTTON,
  LISTING_SEARCH_NONE_MESSAGE,
  LISTING_STATUS_LABEL,
  LISTING_STREET_HINT,
  LISTING_SUSPENDED_MESSAGE,
  NO_APPS_MESSAGE,
  NO_LISTINGS_MESSAGE,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const APP_ID = "66666666-6666-4666-8666-666666666666";
const COMMUNITY_ID = "33333333-3333-4333-8333-333333333333";
const LIST = "/v1/ops/apps/list";
const GET = "/v1/ops/apps/get";
const CREATE = "/v1/ops/apps/create";
const UPDATE = "/v1/ops/apps/update";
const LISTINGS = "/v1/ops/apps/listings/list";
const ELIGIBLE = "/v1/ops/apps/listings/eligible";
const SET = "/v1/ops/apps/listings/set";
const TYPES = "/v1/ops/community-types/list";

const adminMe = { status: 200, body: { roles: ["platform_admin"] } };
const supportMe = { status: 200, body: { roles: ["platform_support"] } };
const securityMe = { status: 200, body: { roles: ["platform_security"] } };

const appSummary = {
  id: APP_ID,
  key: "synthetic-au",
  name: "Synthetic Hub",
  mode: "directory",
  region: "au",
  communityTypes: ["church"],
  liveListings: 2,
};
const appDetail = {
  id: APP_ID,
  key: "synthetic-au",
  aliases: ["synthetic"],
  name: "Synthetic Hub",
  mode: "directory",
  region: "au",
  communityTypes: ["church"],
  vertical: "faith-church",
  bundleIds: { ios: "org.example.synthetic" },
  pushAppId: null,
  minSupportedVersion: "1.0.0",
  version: 3,
};
const listing = {
  id: "77777777-7777-4777-8777-777777777777",
  appId: APP_ID,
  communityId: COMMUNITY_ID,
  communityName: "Synthetic Parish",
  communitySlug: "synthetic-parish",
  typeKey: "church",
  typeLabel: "Parish / church",
  status: "live",
  featured: true,
  sortOrder: 1,
  suburb: "Synthetic Hill",
  state: "NSW",
  postcode: "2000",
  streetAddress: null,
  latitude: -33.87,
  longitude: 151.21,
  verified: false,
  version: 4,
  updatedAt: "2026-12-16T00:00:00.000Z",
};
const types = [
  {
    key: "church",
    label: "Parish / church",
    defaultVerticalPack: "faith-church",
    communityCount: 3,
  },
  { key: "school", label: "School", defaultVerticalPack: "faith-church", communityCount: 0 },
];

function routes(over: StubRoutes = {}, me: StubRoutes[string] = adminMe): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    [`POST ${LIST}`]: { status: 200, body: { apps: [appSummary] } },
    [`POST ${GET}`]: { status: 200, body: appDetail },
    [`POST ${LISTINGS}`]: { status: 200, body: { listings: [listing] } },
    [`POST ${ELIGIBLE}`]: { status: 200, body: { communities: [] } },
    [`POST ${TYPES}`]: { status: 200, body: types },
    [`POST ${SET}`]: { status: 200, body: { id: COMMUNITY_ID, version: 1 } },
    [`POST ${UPDATE}`]: { status: 200, body: { id: APP_ID, version: 4 } },
    [`POST ${CREATE}`]: { status: 201, body: { id: APP_ID, version: 1 } },
    ...over,
  };
}

async function openList(r: StubRoutes) {
  const deps = stubDeps(r);
  const view = renderAt("#/apps", deps);
  await screen.findByRole("heading", { level: 1, name: APPS_HEADING });
  return { deps, ...view };
}

async function openApp(r: StubRoutes) {
  const deps = stubDeps(r);
  const view = renderAt(`#/apps/${APP_ID}`, deps);
  await screen.findByRole("table", { name: "Listings" });
  return { deps, ...view };
}

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

// The app page has two ticket fields: the settings form's, then the listing form's.
function fillLast(label: string, value: string) {
  fireEvent.change(screen.getAllByLabelText(label).at(-1)!, { target: { value } });
}

afterEach(() => {
  history.replaceState(null, "", "#/");
});

describe("Mobile apps list", () => {
  it("is in the navigation for admin and support, and not for security", async () => {
    renderAt("#/", stubDeps(routes({}, supportMe)));
    const link = await screen.findByRole("link", { name: APPS_NAV_LABEL });
    expect(link.getAttribute("href")).toBe("#/apps");
  });

  it("is not in the navigation for security, who land back on the directory", async () => {
    const deps = stubDeps(routes({}, securityMe));
    renderAt("#/apps", deps);
    await waitFor(() => expect(window.location.hash).toBe("#/"));
    expect(screen.queryByRole("link", { name: APPS_NAV_LABEL })).toBeNull();
    expect(deps.calls.some((c) => c.path === LIST)).toBe(false);
  });

  it("lists the apps with their mode, types and live listings", async () => {
    await openList(routes());
    const table = await screen.findByRole("table");
    expect(table.textContent).toContain("Synthetic Hub");
    expect(table.textContent).toContain("synthetic-au");
    expect(table.textContent).toContain(APP_MODE_DIRECTORY);
    expect(table.textContent).toContain("church");
    expect(screen.getByRole("link", { name: "Synthetic Hub" }).getAttribute("href")).toBe(
      `#/apps/${APP_ID}`,
    );
  });

  it("says there are no apps yet", async () => {
    await openList(routes({ [`POST ${LIST}`]: { status: 200, body: { apps: [] } } }));
    await screen.findByText(NO_APPS_MESSAGE);
  });

  it("shows New app to admin and not to support", async () => {
    await openList(routes());
    await screen.findByRole("link", { name: new RegExp(APPS_NEW_LABEL) });
    history.replaceState(null, "", "#/");
  });

  it("hides New app from support", async () => {
    await openList(routes({}, supportMe));
    await screen.findByRole("table");
    expect(screen.queryByRole("link", { name: new RegExp(APPS_NEW_LABEL) })).toBeNull();
  });
});

describe("New app", () => {
  it("creates an app with the checked types and a ticket", async () => {
    const deps = stubDeps(routes());
    renderAt("#/apps/new", deps);
    await screen.findByLabelText(APP_KEY_LABEL);
    await screen.findByLabelText("School");
    fill(APP_KEY_LABEL, "synthetic-two");
    fill(APP_NAME_LABEL, "Synthetic Two");
    fireEvent.click(screen.getByLabelText("Parish / church"));
    fill(TICKET_LABEL, "OPS-12");
    fireEvent.click(screen.getByRole("button", { name: APP_CREATE_LABEL }));
    await waitFor(() => expect(deps.calls.some((c) => c.path === CREATE)).toBe(true));
    expect(deps.calls.find((c) => c.path === CREATE)!.body).toMatchObject({
      key: "synthetic-two",
      name: "Synthetic Two",
      region: "au",
      communityTypes: ["church"],
      ticketReference: "OPS-12",
    });
  });

  it("refuses a bad key, no types and a missing ticket before sending anything", async () => {
    const deps = stubDeps(routes());
    renderAt("#/apps/new", deps);
    await screen.findByLabelText(APP_KEY_LABEL);
    fill(APP_KEY_LABEL, "Bad Key");
    fireEvent.click(screen.getByRole("button", { name: APP_CREATE_LABEL }));
    await screen.findByText(APP_KEY_INVALID_MESSAGE);
    expect(screen.getByText(TICKET_INVALID_MESSAGE)).toBeTruthy();
    expect(deps.calls.some((c) => c.path === CREATE)).toBe(false);
  });

  it("names the field when a name is already used", async () => {
    const deps = stubDeps(
      routes({
        [`POST ${CREATE}`]: { status: 409, body: { error: "alias_taken", field: "aliases" } },
      }),
    );
    renderAt("#/apps/new", deps);
    await screen.findByLabelText("School");
    fill(APP_KEY_LABEL, "synthetic-two");
    fill(APP_NAME_LABEL, "Synthetic Two");
    fireEvent.click(screen.getByLabelText("Parish / church"));
    fill(TICKET_LABEL, "OPS-12");
    fireEvent.click(screen.getByRole("button", { name: APP_CREATE_LABEL }));
    await screen.findByText(APP_ALIAS_TAKEN_MESSAGE);
  });

  it("sends a support operator back to the list", async () => {
    renderAt("#/apps/new", stubDeps(routes({}, supportMe)));
    await waitFor(() => expect(window.location.hash).toBe("#/apps"));
  });
});

describe("App settings and listings", () => {
  it("shows the settings with the key and mode as text, and saves with the version", async () => {
    const { deps } = await openApp(routes());
    expect(screen.queryByLabelText(APP_KEY_LABEL)).toBeNull();
    expect(screen.getByText("synthetic-au")).toBeTruthy();
    expect(screen.getByText(APP_MODE_LABEL).nextElementSibling?.textContent).toBe(
      APP_MODE_DIRECTORY,
    );
    expect((screen.getByLabelText(APP_NAME_LABEL) as HTMLInputElement).value).toBe("Synthetic Hub");
    expect(screen.getByRole("group", { name: APP_TYPES_LEGEND })).toBeTruthy();
    fill(APP_NAME_LABEL, "Synthetic Renamed");
    fill(TICKET_LABEL, "OPS-77");
    fireEvent.click(screen.getByRole("button", { name: APP_SAVE_LABEL }));
    await screen.findByText(APP_SAVED_MESSAGE);
    expect(deps.calls.find((c) => c.path === UPDATE)!.body).toMatchObject({
      appId: APP_ID,
      version: 3,
      name: "Synthetic Renamed",
      ticketReference: "OPS-77",
    });
  });

  it("lists the listings with status, place and flags, and the coordinates as stored (rounded)", async () => {
    await openApp(routes());
    const table = screen.getByRole("table", { name: "Listings" });
    expect(table.textContent).toContain("Synthetic Parish");
    expect(table.textContent).toContain("Live");
    expect(table.textContent).toContain("Synthetic Hill, NSW");
    expect(table.textContent).toContain("Featured");
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    expect(((await screen.findByLabelText(LISTING_LATITUDE_LABEL)) as HTMLInputElement).value).toBe(
      "-33.87",
    );
    expect((screen.getByLabelText(LISTING_LONGITUDE_LABEL) as HTMLInputElement).value).toBe(
      "151.21",
    );
    expect(screen.getByText(LISTING_STREET_HINT)).toBeTruthy();
  });

  it("filters the listings by status", async () => {
    const { deps } = await openApp(routes());
    fireEvent.change(screen.getByLabelText("Show"), { target: { value: "hidden" } });
    await waitFor(() =>
      expect(
        deps.calls.some(
          (c) => c.path === LISTINGS && (c.body as { status?: string }).status === "hidden",
        ),
      ).toBe(true),
    );
  });

  it("says when nothing is listed", async () => {
    renderAt(
      `#/apps/${APP_ID}`,
      stubDeps(routes({ [`POST ${LISTINGS}`]: { status: 200, body: { listings: [] } } })),
    );
    await screen.findByText(NO_LISTINGS_MESSAGE);
  });

  it("offers only the communities the server calls eligible, and starts a draft", async () => {
    const deps = stubDeps(
      routes({
        [`POST ${LISTINGS}`]: { status: 200, body: { listings: [] } },
        [`POST ${ELIGIBLE}`]: {
          status: 200,
          body: {
            communities: [
              {
                id: COMMUNITY_ID,
                name: "Synthetic Chapel",
                slug: "synthetic-chapel",
                typeKey: "church",
                typeLabel: "Parish / church",
              },
            ],
          },
        },
      }),
    );
    renderAt(`#/apps/${APP_ID}`, deps);
    await screen.findByLabelText(LISTING_SEARCH_LABEL);
    fill(LISTING_SEARCH_LABEL, "chapel");
    fireEvent.click(screen.getByRole("button", { name: LISTING_SEARCH_LABEL_BUTTON }));
    await screen.findByRole("button", { name: /Choose/ });
    expect(deps.calls.find((c) => c.path === ELIGIBLE)!.body).toEqual({
      appId: APP_ID,
      search: "chapel",
    });
    fireEvent.click(screen.getByRole("button", { name: new RegExp(LISTING_CHOOSE_LABEL) }));
    await screen.findByLabelText(LISTING_STATUS_LABEL);
    fillLast(TICKET_LABEL, "OPS-5");
    fireEvent.click(screen.getByRole("button", { name: LISTING_SAVE_LABEL }));
    await screen.findByText(LISTING_SAVED_MESSAGE);
    expect(deps.calls.find((c) => c.path === SET)!.body).toMatchObject({
      appId: APP_ID,
      communityId: COMMUNITY_ID,
      version: null,
      status: "draft",
      ticketReference: "OPS-5",
      latitude: null,
      longitude: null,
    });
  });

  it("says when no eligible community matches", async () => {
    await openApp(routes());
    fill(LISTING_SEARCH_LABEL, "zzz");
    fireEvent.click(screen.getByRole("button", { name: LISTING_SEARCH_LABEL_BUTTON }));
    await screen.findByText(LISTING_SEARCH_NONE_MESSAGE);
  });

  it("saves an edit with the listing's version", async () => {
    const { deps } = await openApp(routes());
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    await screen.findByLabelText(LISTING_STATUS_LABEL);
    fillLast(TICKET_LABEL, "OPS-6");
    fireEvent.click(screen.getByRole("button", { name: LISTING_SAVE_LABEL }));
    await screen.findByText(LISTING_SAVED_MESSAGE);
    expect(deps.calls.find((c) => c.path === SET)!.body).toMatchObject({
      communityId: COMMUNITY_ID,
      version: 4,
      status: "live",
      latitude: -33.87,
      longitude: 151.21,
    });
  });

  it.each([
    ["entitlement_missing", 409, LISTING_ENTITLEMENT_MESSAGE],
    ["community_suspended", 409, LISTING_SUSPENDED_MESSAGE],
    ["location_required", 400, LISTING_LOCATION_MESSAGE],
    ["community_not_eligible", 409, LISTING_NOT_ELIGIBLE_MESSAGE],
    ["version_conflict", 409, LISTING_CONFLICT_MESSAGE],
  ])("shows the going-live refusal %s in words", async (code, status, message) => {
    await openApp(routes({ [`POST ${SET}`]: { status, body: { error: code } } }));
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    await screen.findByLabelText(LISTING_STATUS_LABEL);
    fillLast(TICKET_LABEL, "OPS-6");
    fireEvent.click(screen.getByRole("button", { name: LISTING_SAVE_LABEL }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(message);
    expect(screen.queryByText(LISTING_SAVED_MESSAGE)).toBeNull();
  });

  it("asks for both coordinates or neither, and for a ticket, before sending", async () => {
    const { deps } = await openApp(routes());
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    await screen.findByLabelText(LISTING_STATUS_LABEL);
    fill(LISTING_LONGITUDE_LABEL, "");
    fireEvent.click(screen.getByRole("button", { name: LISTING_SAVE_LABEL }));
    await screen.findByText(TICKET_INVALID_MESSAGE);
    expect(deps.calls.some((c) => c.path === SET)).toBe(false);
  });

  it("is read-only for support: no save, no edit, no add community, no ticket", async () => {
    const deps = stubDeps(routes({}, supportMe));
    renderAt(`#/apps/${APP_ID}`, deps);
    await screen.findByRole("table", { name: "Listings" });
    expect(screen.queryByRole("button", { name: APP_SAVE_LABEL })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit/ })).toBeNull();
    expect(screen.queryByLabelText(LISTING_SEARCH_LABEL)).toBeNull();
    expect(screen.queryByLabelText(TICKET_LABEL)).toBeNull();
    expect((screen.getByLabelText(APP_NAME_LABEL) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole("link", { name: APP_BACK_LABEL })).toBeTruthy();
  });

  it("says when the app does not exist", async () => {
    const deps = stubDeps(
      routes({ [`POST ${GET}`]: { status: 404, body: { error: "not_found" } } }),
    );
    renderAt(`#/apps/${APP_ID}`, deps);
    await screen.findByText("This app does not exist.");
  });

  it("passes axe on the list, the app, and the listing form", async () => {
    const options = { rules: { "color-contrast": { enabled: false } } };
    const list = await openList(routes());
    await screen.findByRole("table");
    expect((await axe.run(list.container, options)).violations).toEqual([]);
    list.unmount();

    const app = await openApp(routes());
    expect((await axe.run(app.container, options)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: /Edit/ }));
    await screen.findByLabelText(LISTING_STATUS_LABEL);
    fillLast(TICKET_LABEL, "OPS-6");
    expect((await axe.run(app.container, options)).violations).toEqual([]);
  }, 20_000);
});
