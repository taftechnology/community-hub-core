import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GENERIC_ERROR_MESSAGE,
  SUPPORT_EMPTY_MESSAGE,
  SUPPORT_FIND_BUTTON_LABEL,
  SUPPORT_FIND_CLEAR_LABEL,
  SUPPORT_FIND_LABEL,
  SUPPORT_FIND_NONE_MESSAGE,
  SUPPORT_HEADING,
  SUPPORT_INBOX_NOTICE,
  SUPPORT_LOAD_MORE_LABEL,
  SUPPORT_NAV_LABEL,
  SUPPORT_RETRY_LABEL,
  SUPPORT_STATUS_FILTER_LABEL,
} from "./messages.js";
import { renderAt, stubDeps, type StubRoutes } from "./test-support.js";

const LIST = "/v1/ops/support/requests/list";
const FIND = "/v1/ops/support/requests/find";
const COUNTS = "/v1/ops/support/requests/counts";

const ORG_A = "00000000-0000-4000-8000-0000000000a1";
const ORG_B = "00000000-0000-4000-8000-0000000000a2";
const COMMUNITY_A = "00000000-0000-4000-8000-0000000000c1";
const COMMUNITY_B = "00000000-0000-4000-8000-0000000000c2";
const REQ_1 = "00000000-0000-4000-8000-0000000000d1";
const REQ_2 = "00000000-0000-4000-8000-0000000000d2";
const REQ_3 = "00000000-0000-4000-8000-0000000000d3";

const REFERENCE = "SR-7KQ4-M2XD-9H3W";
const OPEN = "/v1/ops/support/requests/open";

// The text of a request. The inbox must never show it, however it got there.
const SUBJECT = "Cannot find our rota";
const MESSAGE_TEXT = "Where is the rota? It was here yesterday.";

const axeOptions = { rules: { "color-contrast": { enabled: false } } };

function row(over: Record<string, unknown> = {}) {
  return {
    orgId: ORG_A,
    communityId: COMMUNITY_A,
    id: REQ_1,
    reference: REFERENCE,
    organisationName: "Diocese One",
    organisationSlug: "diocese-one",
    communityName: "St Mary",
    communitySlug: "st-mary",
    category: "problem",
    status: "open",
    createdAt: "2026-12-05T01:00:00.000Z",
    updatedAt: "2026-12-06T02:00:00.000Z",
    ...over,
  };
}

const adminMe = { status: 200, body: { roles: ["platform_admin"], supportRequests: true } };
const supportMe = { status: 200, body: { roles: ["platform_support"], supportRequests: true } };
const securityMe = { status: 200, body: { roles: ["platform_security"], supportRequests: true } };
const switchOffMe = { status: 200, body: { roles: ["platform_support"], supportRequests: false } };

function page(requests: unknown[], nextCursor: string | null = null) {
  return { status: 200, body: { requests, nextCursor } };
}

function routesFor(extra: StubRoutes = {}, me: StubRoutes[string] = supportMe): StubRoutes {
  return {
    "GET /v1/ops/me": me,
    "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    ...extra,
  };
}

async function openInbox(deps: ReturnType<typeof stubDeps>) {
  const view = renderAt("#/support", deps);
  await screen.findByRole("heading", { level: 1, name: SUPPORT_HEADING });
  return view;
}

function callsTo(deps: ReturnType<typeof stubDeps>, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

function rowOf(text: string): HTMLElement {
  return screen.getByText(text).closest("[role=row]") as HTMLElement;
}

describe("Support inbox", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  describe("the link and the route", () => {
    it("shows the link to platform_support and platform_admin when the switch is on", async () => {
      for (const me of [supportMe, adminMe]) {
        const deps = stubDeps(routesFor({}, me));
        const view = renderAt("#/", deps);
        const link = await screen.findByRole("link", { name: SUPPORT_NAV_LABEL });
        expect(link.getAttribute("href")).toBe("#/support");
        view.unmount();
      }
    });

    it("hides the link and the route from platform_security", async () => {
      const deps = stubDeps(routesFor({ [`POST ${LIST}`]: page([row()]) }, securityMe));
      renderAt("#/support", deps);
      await screen.findByRole("heading", { level: 1, name: "Directory" });
      expect(screen.queryByRole("link", { name: SUPPORT_NAV_LABEL })).toBeNull();
      expect(callsTo(deps, LIST)).toHaveLength(0);
    });

    it("hides the link and the route while the switch is off", async () => {
      const deps = stubDeps(routesFor({ [`POST ${LIST}`]: page([row()]) }, switchOffMe));
      renderAt("#/support", deps);
      await screen.findByRole("heading", { level: 1, name: "Directory" });
      expect(screen.queryByRole("link", { name: SUPPORT_NAV_LABEL })).toBeNull();
      expect(callsTo(deps, LIST)).toHaveLength(0);
    });

    it("hides the link when the answer does not say the switch is on", async () => {
      const deps = stubDeps(routesFor({}, { status: 200, body: { roles: ["platform_support"] } }));
      renderAt("#/", deps);
      await screen.findByRole("heading", { level: 1, name: "Directory" });
      expect(screen.queryByRole("link", { name: SUPPORT_NAV_LABEL })).toBeNull();
    });
  });

  describe("the list", () => {
    it("starts on Waiting on support and shows metadata only", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${OPEN}`]: {
            status: 200,
            body: {
              request: { ...row(), subject: SUBJECT, subjectRemoved: null, closedAt: null },
              messages: [],
            },
          },
          [`POST ${LIST}`]: page([
            row(),
            row({
              id: REQ_2,
              reference: "SR-AAAA-BBBB-CCCC",
              status: "answered",
              category: "billing",
            }),
          ]),
        }),
      );
      await openInbox(deps);
      await screen.findByRole("table");

      expect(callsTo(deps, LIST)).toHaveLength(1);
      expect(callsTo(deps, LIST)[0]!.body).toEqual({ status: "open" });
      const filter = screen.getByRole("tablist", { name: SUPPORT_STATUS_FILTER_LABEL });
      const tabs = within(filter).getAllByRole("tab");
      expect(tabs.map((t) => t.textContent)).toEqual([
        "Waiting on support",
        "Answered",
        "Closed",
        "All",
      ]);
      expect(tabs.map((t) => t.getAttribute("aria-selected"))).toEqual([
        "true",
        "false",
        "false",
        "false",
      ]);

      expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
        "Reference",
        "Organisation",
        "Community",
        "Category",
        "Status",
        "Sent",
        "Last update",
      ]);
      const first = rowOf(REFERENCE);
      expect(within(first).getByText("Diocese One")).not.toBeNull();
      expect(within(first).getByText("St Mary")).not.toBeNull();
      expect(within(first).getByText("Something isn't working")).not.toBeNull();
      expect(within(first).getByText("Waiting on support")).not.toBeNull();
      expect(within(first).getByText("5 Dec 2026")).not.toBeNull();
      expect(within(first).getByText("6 Dec 2026")).not.toBeNull();
      const second = rowOf("SR-AAAA-BBBB-CCCC");
      expect(within(second).getByText("Answered")).not.toBeNull();

      const link = within(first).getByRole("link", { name: REFERENCE });
      expect(link.getAttribute("href")).toBe(`#/support/${ORG_A}/${REQ_1}`);

      // No text: not the subject, not a message, and the request is never opened from the list.
      expect(screen.queryByText(SUBJECT)).toBeNull();
      expect(screen.queryByText(MESSAGE_TEXT)).toBeNull();
      expect(document.body.textContent).not.toContain(SUBJECT);
      expect(callsTo(deps, OPEN)).toHaveLength(0);
    });

    it("lays out the info note, a card titled by the tab and its rows, and the find box as the canvas does", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: [
            page([row(), row({ id: REQ_2, reference: "SR-AAAA-BBBB-CCCC" })], "next"),
            page([row({ status: "answered" })]),
          ],
        }),
      );
      await openInbox(deps);
      await screen.findByRole("table");

      // The info note, and the card title with the count of the rows loaded for the tab.
      const note = screen.getByRole("note");
      expect(note.textContent).toBe(SUPPORT_INBOX_NOTICE);
      expect(note.querySelector("svg")).not.toBeNull();
      const card = screen
        .getByRole("heading", { level: 2, name: "Waiting on support (2)" })
        .closest("[data-slot=panel]") as HTMLElement;
      // The tabs are in the card header, with no counts of their own.
      const head = card.querySelector("[data-slot=panel-head]") as HTMLElement;
      const tabs = within(head).getAllByRole("tab");
      expect(tabs.map((t) => t.textContent)).toEqual([
        "Waiting on support",
        "Answered",
        "Closed",
        "All",
      ]);
      // Find by reference has a search icon inside the field.
      const find = within(card).getByLabelText(SUPPORT_FIND_LABEL);
      expect(find.parentElement?.querySelector("svg")).not.toBeNull();
      // Reference links are mono, the status badge has an icon, Load more has a chevron.
      expect(within(rowOf(REFERENCE)).getByRole("link").className).toContain("font-mono");
      const badge = within(rowOf(REFERENCE)).getByText("Waiting on support");
      expect(badge.getAttribute("data-tone")).toBe("warning");
      expect(badge.querySelector("svg")).not.toBeNull();
      expect(
        within(card).getByRole("button", { name: SUPPORT_LOAD_MORE_LABEL }).querySelector("svg"),
      ).not.toBeNull();

      // The title follows the tab and the rows loaded for it.
      fireEvent.click(screen.getByRole("tab", { name: "Answered" }));
      expect(await screen.findByRole("heading", { level: 2, name: "Answered (1)" })).not.toBeNull();
      expect(document.querySelectorAll("h1")).toHaveLength(1);
    });

    it("shows no subject or message even when the list answer carries one", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([row({ subject: SUBJECT, message: MESSAGE_TEXT })]),
        }),
      );
      await openInbox(deps);
      await waitFor(() => expect(callsTo(deps, LIST)).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
      expect(screen.queryByText(SUBJECT)).toBeNull();
      expect(screen.queryByText(MESSAGE_TEXT)).toBeNull();
      expect(document.body.textContent).not.toContain(SUBJECT);
      expect(document.body.textContent).not.toContain(MESSAGE_TEXT);
    });

    it("asks for each of the other filters, and for all with no status", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: [
            page([row()]),
            page([row({ status: "answered" })]),
            page([row({ status: "closed" })]),
            page([row()]),
          ],
        }),
      );
      await openInbox(deps);
      await screen.findByRole("table");
      const tab = (name: string) => screen.getByRole("tab", { name });

      fireEvent.click(tab("Answered"));
      await waitFor(() => expect(callsTo(deps, LIST)).toHaveLength(2));
      expect(callsTo(deps, LIST)[1]!.body).toEqual({ status: "answered" });

      fireEvent.click(tab("Closed"));
      expect(tab("Closed").getAttribute("aria-selected")).toBe("true");
      await waitFor(() => expect(callsTo(deps, LIST)).toHaveLength(3));
      expect(callsTo(deps, LIST)[2]!.body).toEqual({ status: "closed" });

      fireEvent.click(tab("All"));
      await waitFor(() => expect(callsTo(deps, LIST)).toHaveLength(4));
      expect(callsTo(deps, LIST)[3]!.body).toEqual({});
    });

    it("loads more with the cursor, and hides the button on the last page", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: [
            page([row()], "cursor-1"),
            page([row({ id: REQ_2, reference: "SR-AAAA-BBBB-CCCC" })], null),
          ],
        }),
      );
      await openInbox(deps);
      await screen.findByRole("table");

      fireEvent.click(screen.getByRole("button", { name: SUPPORT_LOAD_MORE_LABEL }));
      await screen.findByText("SR-AAAA-BBBB-CCCC");
      expect(callsTo(deps, LIST)[1]!.body).toEqual({ status: "open", cursor: "cursor-1" });
      expect(screen.getByText(REFERENCE)).not.toBeNull();
      expect(screen.queryByRole("button", { name: SUPPORT_LOAD_MORE_LABEL })).toBeNull();
    });

    it("says so when a filter has no requests", async () => {
      const deps = stubDeps(routesFor({ [`POST ${LIST}`]: page([]) }));
      await openInbox(deps);
      await screen.findByText(SUPPORT_EMPTY_MESSAGE);
      expect(screen.queryByRole("table")).toBeNull();
    });

    it("shows the error with Retry when the list fails, and Retry reads it again", async () => {
      const deps = stubDeps(routesFor({ [`POST ${LIST}`]: [{ status: 500 }, page([row()])] }));
      await openInbox(deps);
      await screen.findByText(GENERIC_ERROR_MESSAGE);
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_RETRY_LABEL }));
      await screen.findByRole("table");
      expect(screen.queryByText(GENERIC_ERROR_MESSAGE)).toBeNull();
    });

    it("falls back to the slug when a name is not set, and to a dash when there is neither", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([
            row({
              organisationName: null,
              communityName: null,
            }),
            row({
              id: REQ_2,
              reference: "SR-AAAA-BBBB-CCCC",
              organisationName: null,
              organisationSlug: null,
              communityName: null,
              communitySlug: null,
            }),
          ]),
        }),
      );
      await openInbox(deps);
      await screen.findByRole("table");
      const first = rowOf(REFERENCE);
      expect(within(first).getByText("diocese-one")).not.toBeNull();
      expect(within(first).getByText("st-mary")).not.toBeNull();
      const second = rowOf("SR-AAAA-BBBB-CCCC");
      expect(within(second).getAllByText("—")).toHaveLength(2);
    });
  });

  describe("find by reference", () => {
    it("sends the canonical reference for what was typed, whatever its spaces, dashes and case", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([]),
          [`POST ${FIND}`]: { status: 200, body: { requests: [row()] } },
        }),
      );
      await openInbox(deps);
      await screen.findByText(SUPPORT_EMPTY_MESSAGE);

      for (const typed of ["sr7kq4m2xd9h3w", " sr 7kq4 m2xd 9h3w ", REFERENCE, "7kq4-m2xd-9h3w"]) {
        fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), { target: { value: typed } });
        fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
        await waitFor(() => expect(screen.getByText(REFERENCE)).not.toBeNull());
      }
      const bodies = callsTo(deps, FIND).map((c) => c.body);
      expect(bodies).toEqual(Array(4).fill({ reference: REFERENCE }));
      expect(screen.getByRole("link", { name: REFERENCE }).getAttribute("href")).toBe(
        `#/support/${ORG_A}/${REQ_1}`,
      );
      // The reference is in the body, never in the URL.
      expect(callsTo(deps, FIND).every((c) => !c.url.includes("SR-"))).toBe(true);
    });

    it("titles the card Search results (n) while a search shows, and returns to the tab title on Clear", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([]),
          [`POST ${FIND}`]: { status: 200, body: { requests: [row()] } },
        }),
      );
      await openInbox(deps);
      await screen.findByText(SUPPORT_EMPTY_MESSAGE);
      fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), { target: { value: REFERENCE } });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
      expect(
        await screen.findByRole("heading", { level: 2, name: "Search results (1)" }),
      ).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_CLEAR_LABEL }));
      expect(
        await screen.findByRole("heading", { level: 2, name: "Waiting on support (0)" }),
      ).not.toBeNull();
    });

    it("says so when no request has that reference, and when the input cannot be one", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([row()]),
          [`POST ${FIND}`]: { status: 200, body: { requests: [] } },
        }),
      );
      await openInbox(deps);
      await screen.findByRole("table");

      fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), {
        target: { value: "SR-AAAA-BBBB-CCCC" },
      });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
      await screen.findByText(SUPPORT_FIND_NONE_MESSAGE);
      expect(screen.queryByRole("table")).toBeNull();
      expect(callsTo(deps, FIND)).toHaveLength(1);

      fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), { target: { value: "nope" } });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
      await screen.findByText(SUPPORT_FIND_NONE_MESSAGE);
      expect(callsTo(deps, FIND)).toHaveLength(1);

      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_CLEAR_LABEL }));
      await screen.findByRole("table");
      expect(screen.queryByText(SUPPORT_FIND_NONE_MESSAGE)).toBeNull();
      expect((screen.getByLabelText(SUPPORT_FIND_LABEL) as HTMLInputElement).value).toBe("");
    });

    it("lists every organisation that holds the reference, so the operator picks", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([]),
          [`POST ${FIND}`]: {
            status: 200,
            body: {
              requests: [
                row(),
                row({
                  orgId: ORG_B,
                  communityId: COMMUNITY_B,
                  id: REQ_3,
                  organisationName: "Parish Two",
                  communityName: "St John",
                }),
              ],
            },
          },
        }),
      );
      await openInbox(deps);
      await screen.findByText(SUPPORT_EMPTY_MESSAGE);
      fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), { target: { value: REFERENCE } });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
      await screen.findByText("Parish Two");
      expect(screen.getByText("Diocese One")).not.toBeNull();
      const links = screen.getAllByRole("link", { name: REFERENCE });
      expect(links.map((link) => link.getAttribute("href"))).toEqual([
        `#/support/${ORG_A}/${REQ_1}`,
        `#/support/${ORG_B}/${REQ_3}`,
      ]);
    });

    it("shows the error when find fails", async () => {
      const deps = stubDeps(
        routesFor({ [`POST ${LIST}`]: page([]), [`POST ${FIND}`]: { status: 500 } }),
      );
      await openInbox(deps);
      await screen.findByText(SUPPORT_EMPTY_MESSAGE);
      fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), { target: { value: REFERENCE } });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
      await screen.findByText(GENERIC_ERROR_MESSAGE);
    });
  });

  it("passes axe in each state: list, empty, failed, found, nothing found", async () => {
    const deps = stubDeps(
      routesFor({
        [`POST ${LIST}`]: [page([row()], "next"), page([]), { status: 500 }],
        [`POST ${FIND}`]: [
          { status: 200, body: { requests: [row()] } },
          { status: 200, body: { requests: [] } },
        ],
      }),
    );
    const { container } = await openInbox(deps);
    await screen.findByRole("table");
    let results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.change(screen.getByLabelText(SUPPORT_FIND_LABEL), { target: { value: REFERENCE } });
    fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
    await screen.findByRole("button", { name: SUPPORT_FIND_CLEAR_LABEL });
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_BUTTON_LABEL }));
    await screen.findByText(SUPPORT_FIND_NONE_MESSAGE);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SUPPORT_FIND_CLEAR_LABEL }));
    fireEvent.click(screen.getByRole("tab", { name: "Closed" }));
    await screen.findByText(SUPPORT_EMPTY_MESSAGE);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    await screen.findByRole("button", { name: SUPPORT_RETRY_LABEL });
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);
  }, 30_000);
  describe("tab counts", () => {
    const counts = { status: 200, body: { counts: { open: 3, answered: 5, closed: 0 } } };

    it("shows each tab's count, with All as their sum, and asks for them with an empty body", async () => {
      const deps = stubDeps(
        routesFor({ [`POST ${LIST}`]: page([row()]), [`POST ${COUNTS}`]: counts }),
      );
      await openInbox(deps);
      const tabs = screen.getByRole("tablist", { name: SUPPORT_STATUS_FILTER_LABEL });
      expect(
        await within(tabs).findByRole("tab", { name: "Waiting on support (3)" }),
      ).not.toBeNull();
      expect(within(tabs).getByRole("tab", { name: "Answered (5)" })).not.toBeNull();
      expect(within(tabs).getByRole("tab", { name: "Closed (0)" })).not.toBeNull();
      expect(within(tabs).getByRole("tab", { name: "All (8)" })).not.toBeNull();
      expect(callsTo(deps, COUNTS)[0]!.body).toEqual({});
    });

    it("leaves the tabs and the list working, without counts, when the counts cannot be read", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([row()]),
          [`POST ${COUNTS}`]: { status: 500 },
        }),
      );
      await openInbox(deps);
      await screen.findByText(REFERENCE);
      const tabs = screen.getByRole("tablist", { name: SUPPORT_STATUS_FILTER_LABEL });
      expect(within(tabs).getByRole("tab", { name: "Waiting on support" })).not.toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(within(tabs).getByRole("tab", { name: "Closed" }));
      await waitFor(() => expect(callsTo(deps, LIST)).toHaveLength(2));
    });

    it("reads the counts again when the inbox is opened again, and after a tab change", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${LIST}`]: page([row()]),
          [`POST ${COUNTS}`]: [
            { status: 200, body: { counts: { open: 2, answered: 0, closed: 0 } } },
            { status: 200, body: { counts: { open: 1, answered: 1, closed: 0 } } },
          ],
        }),
      );
      await openInbox(deps);
      const tabs = screen.getByRole("tablist", { name: SUPPORT_STATUS_FILTER_LABEL });
      await within(tabs).findByRole("tab", { name: "Waiting on support (2)" });
      fireEvent.click(within(tabs).getByRole("tab", { name: /^Answered/ }));
      await within(tabs).findByRole("tab", { name: "Waiting on support (1)" });
      expect(callsTo(deps, COUNTS)).toHaveLength(2);
    });
  });
});
