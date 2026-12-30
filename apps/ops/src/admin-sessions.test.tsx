import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ADMIN_SESSION_ENDED_MESSAGE,
  ADMIN_SESSIONS_HEADING,
  OPEN_ADMIN_BLOCKED_MESSAGE,
  OPEN_ADMIN_CLOSED_MESSAGE,
  OPEN_ADMIN_CONFIRM_LABEL,
  OPEN_ADMIN_DIALOG_TITLE,
  OPEN_ADMIN_DONE_MESSAGE,
  OPEN_ADMIN_FAILED_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
} from "./messages.js";
import { noBillingRecord } from "./billing-test-support.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const ORG_ID = "00000000-0000-4000-8000-0000000000a1";
const MARY_ID = "00000000-0000-4000-8000-0000000000b1";
const JOHN_ID = "00000000-0000-4000-8000-0000000000b2";
const SESSION_ID = "00000000-0000-4000-8000-0000000000c1";
const TICKET = "SUP-1234";
const ADMIN = "https://admin.example.test";
// A synthetic handoff code: 43 characters of the alphabet the service issues.
const CODE = "Zz9_-".repeat(8) + "Zz9";
const HASH = `#/organisations/${ORG_ID}`;

const OPTIONS = "/v1/ops/admin-sessions/options";
const START = "/v1/ops/admin-sessions/start";
const LIST = "/v1/ops/admin-sessions/list";
const END = "/v1/ops/admin-sessions/end";

const mary = {
  id: MARY_ID,
  slug: "st-mary",
  name: "St Mary",
  typeKey: "church",
  typeLabel: "Parish / church",
  verticalPack: "faith-church",
  suspendedAt: null,
  suspendedReason: null,
};
const john = {
  ...mary,
  id: JOHN_ID,
  slug: "st-john",
  name: "St John",
  suspendedAt: "2026-12-01T09:30:00.000Z",
  suspendedReason: "non_payment",
};

const detail = {
  id: ORG_ID,
  slug: "diocese-one",
  name: "Diocese One",
  kind: "explicit",
  region: "au",
  communities: [mary, john],
  billingCollection: null,
};

function routes(me: StubRoutes[string], extra: StubRoutes = {}): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "POST /v1/ops/organisations/get": { status: 200, body: detail },
    "POST /v1/ops/community-types/list": { status: 200, body: [] },
    "POST /v1/ops/billing/organisations/get": noBillingRecord,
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
    [`POST ${OPTIONS}`]: {
      status: 200,
      body: { challenge: "dGVzdC1jaGFsbGVuZ2U", rpId: "ops.example.test" },
    },
    [`POST ${LIST}`]: { status: 200, body: { sessions: [] } },
    ...extra,
  };
}

const supportMe = { status: 200, body: { roles: ["platform_support"] } };

function withTab(routeTable: StubRoutes) {
  const tab = { navigate: vi.fn(), close: vi.fn() };
  const openTab = vi.fn(() => tab);
  const deps = stubDeps(routeTable, { adminOrigin: ADMIN, openTab });
  return { deps, tab, openTab };
}

async function openPage(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 2, name: "Diocese One" });
  await screen.findByRole("heading", { level: 2, name: /^Communities \(\d+\)$/ });
  return view;
}

function openButton(name = "St Mary"): HTMLElement {
  return screen.getByRole("button", { name: `Open admin for ${name}` });
}

async function startDialog(): Promise<HTMLElement> {
  fireEvent.click(openButton());
  return screen.findByRole("dialog", { name: OPEN_ADMIN_DIALOG_TITLE });
}

function calls(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((call) => call.path === path);
}

afterEach(() => {
  history.replaceState(null, "", "#/");
  vi.restoreAllMocks();
});

describe("Open admin", () => {
  it("is hidden when the operator does not hold ops.admin_sessions.open", async () => {
    const { deps } = withTab(routes({ status: 200, body: { roles: [] } }));
    await openPage(deps);
    expect(screen.queryByRole("button", { name: /^Open admin/ })).toBeNull();
    expect(screen.queryByRole("heading", { name: ADMIN_SESSIONS_HEADING })).toBeNull();
    expect(calls(deps, LIST)).toHaveLength(0);
  });

  it("shows on each community that is not suspended, for every platform role", async () => {
    for (const role of ["platform_admin", "platform_support", "platform_security"]) {
      const { deps } = withTab(routes({ status: 200, body: { roles: [role] } }));
      const view = await openPage(deps);
      expect(openButton("St Mary")).toBeTruthy();
      // A suspended community's admin is closed, so it offers no button.
      expect(screen.queryByRole("button", { name: "Open admin for St John" })).toBeNull();
      view.unmount();
    }
  });

  it("refuses a bad ticket inline: no tab, no challenge, no passkey", async () => {
    const { deps, openTab } = withTab(routes(supportMe));
    await openPage(deps);
    const dialog = await startDialog();

    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: "no" } });
    fireEvent.click(within(dialog).getByRole("button", { name: OPEN_ADMIN_CONFIRM_LABEL }));

    const field = within(dialog).getByLabelText(TICKET_LABEL);
    const error = await within(dialog).findByText(TICKET_INVALID_MESSAGE);
    expect(field.getAttribute("aria-describedby")).toContain(error.id);
    expect(openTab).not.toHaveBeenCalled();
    expect(calls(deps, OPTIONS)).toHaveLength(0);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("starts with the passkey and opens the admin with the code in the fragment only", async () => {
    const { deps, tab, openTab } = withTab(
      routes(supportMe, { [`POST ${START}`]: { status: 200, body: { handoffCode: CODE } } }),
    );
    await openPage(deps);
    const dialog = await startDialog();
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: OPEN_ADMIN_CONFIRM_LABEL }));

    await screen.findByText(OPEN_ADMIN_DONE_MESSAGE);

    // The tab is opened on the click, before the passkey and the session.
    expect(openTab).toHaveBeenCalledTimes(1);
    expect(calls(deps, OPTIONS)[0]?.body).toEqual({
      organisationId: ORG_ID,
      communityId: MARY_ID,
      ticketReference: TICKET,
    });
    expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    const started = calls(deps, START)[0]?.body as Record<string, unknown>;
    expect(started).toMatchObject({
      organisationId: ORG_ID,
      communityId: MARY_ID,
      ticketReference: TICKET,
    });
    expect(Object.keys(started.assertion as object).sort()).toEqual([
      "authenticatorData",
      "clientDataJSON",
      "credentialId",
      "signature",
    ]);

    expect(tab.navigate).toHaveBeenCalledTimes(1);
    const url = new URL(tab.navigate.mock.calls[0]?.[0] as string);
    expect(url.origin).toBe(ADMIN);
    expect(url.pathname).toBe("/");
    expect(url.search).toBe("");
    expect(url.hash).toBe(`#support=${CODE}`);
    // The code is never in a request address, a path or a query, anywhere.
    expect(deps.calls.some((call) => call.url.includes(CODE))).toBe(false);
    expect(tab.close).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stops before a passkey check or a session when the browser blocks the new tab", async () => {
    const deps = stubDeps(routes(supportMe), { adminOrigin: ADMIN, openTab: () => null });
    await openPage(deps);
    const dialog = await startDialog();
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: OPEN_ADMIN_CONFIRM_LABEL }));

    await screen.findByText(OPEN_ADMIN_BLOCKED_MESSAGE);
    expect(calls(deps, OPTIONS)).toHaveLength(0);
    expect(deps.credentials.get).not.toHaveBeenCalled();
  });

  it("closes the tab and starts nothing when the passkey check fails", async () => {
    const { deps, tab } = withTab(routes(supportMe));
    deps.credentials.get.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await openPage(deps);
    const dialog = await startDialog();
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
    fireEvent.click(within(dialog).getByRole("button", { name: OPEN_ADMIN_CONFIRM_LABEL }));

    await screen.findByText(PASSKEY_FAILED_MESSAGE);
    expect(calls(deps, START)).toHaveLength(0);
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(tab.navigate).not.toHaveBeenCalled();
  });

  it("says so, and closes the tab, when the community is closed or the session was not opened", async () => {
    for (const [status, body, message] of [
      [409, { error: "community_closed" }, OPEN_ADMIN_CLOSED_MESSAGE],
      [503, undefined, OPEN_ADMIN_FAILED_MESSAGE],
      [500, { error: "incomplete" }, OPEN_ADMIN_FAILED_MESSAGE],
    ] as const) {
      const { deps, tab } = withTab(
        routes(supportMe, { [`POST ${START}`]: { status, ...(body ? { body } : {}) } }),
      );
      const view = await openPage(deps);
      const dialog = await startDialog();
      fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: TICKET } });
      fireEvent.click(within(dialog).getByRole("button", { name: OPEN_ADMIN_CONFIRM_LABEL }));
      await screen.findByText(message);
      expect(tab.close).toHaveBeenCalledTimes(1);
      expect(tab.navigate).not.toHaveBeenCalled();
      view.unmount();
    }
  });
});

describe("the operator's open admin sessions", () => {
  const sessions = {
    sessions: [
      {
        sessionId: SESSION_ID,
        organisationId: ORG_ID,
        communityId: MARY_ID,
        communityName: "St Mary",
      },
    ],
  };

  it("lists them, and End calls the route with the session id and reads the list again", async () => {
    const { deps } = withTab(
      routes(supportMe, {
        [`POST ${LIST}`]: [
          { status: 200, body: sessions },
          { status: 200, body: { sessions: [] } },
        ],
        [`POST ${END}`]: { status: 204 },
      }),
    );
    await openPage(deps);
    const heading = await screen.findByRole("heading", { name: ADMIN_SESSIONS_HEADING });
    expect(heading).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "End the admin session for St Mary" }));

    await screen.findByText(ADMIN_SESSION_ENDED_MESSAGE);
    expect(calls(deps, END)).toHaveLength(1);
    expect(calls(deps, END)[0]?.body).toEqual({ sessionId: SESSION_ID });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: ADMIN_SESSIONS_HEADING })).toBeNull(),
    );
    expect(calls(deps, LIST)).toHaveLength(2);
  });
});

describe("axe", () => {
  it("passes on the page, the dialog and the sessions list", async () => {
    const axeOptions = { rules: { "color-contrast": { enabled: false } } };
    const { deps } = withTab(
      routes(supportMe, {
        [`POST ${LIST}`]: {
          status: 200,
          body: {
            sessions: [
              {
                sessionId: SESSION_ID,
                organisationId: ORG_ID,
                communityId: MARY_ID,
                communityName: "St Mary",
              },
            ],
          },
        },
      }),
    );
    const { container } = await openPage(deps);
    await screen.findByRole("heading", { name: ADMIN_SESSIONS_HEADING });
    let results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    const dialog = await startDialog();
    fireEvent.change(within(dialog).getByLabelText(TICKET_LABEL), { target: { value: "no" } });
    fireEvent.click(within(dialog).getByRole("button", { name: OPEN_ADMIN_CONFIRM_LABEL }));
    await within(dialog).findByText(TICKET_INVALID_MESSAGE);
    for (const theme of ["light", "dark"]) {
      document.documentElement.dataset.theme = theme;
      results = await axe.run(document.body, axeOptions);
      expect(results.violations, theme).toEqual([]);
    }
    delete document.documentElement.dataset.theme;
  }, 30_000);
});
