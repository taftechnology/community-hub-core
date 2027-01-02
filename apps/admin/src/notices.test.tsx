import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { NoticeRow } from "./notices-api";
import { communitiesLoaded, chooseCommunity } from "./test-support/communities-list";
import {
  accessFor,
  APPROVE,
  approveOnly,
  both,
  browserZone,
  cleanup,
  csv,
  deferred,
  DELETE,
  detailOf,
  DUPLICATE,
  EXPORT,
  type Handler,
  installApi,
  json,
  LIST,
  listBody,
  makeNotice,
  manageOnly,
  neither,
  OTHER_SLUG,
  PIN,
  REJECT,
  renderNotices,
  SLUG,
  UNPIN,
  VIEW,
} from "./test-support/notices-harness";

const STALE_TEXT = "This notice was changed by someone else. Reload to see the latest.";
const TOO_MANY_TEXT = "Too many notices to export at once. Narrow the filters.";
const OFFLINE_TEXT = "You seem to be offline. Check your connection and try again.";

function threeRows(): NoticeRow[] {
  return [
    makeNotice({
      title: "Fete Update",
      excerpt: "The fete moves to the hall.",
      category: "event",
      priority: "high",
      status: "live",
      approvalStatus: "approved",
      pinned: true,
      publishDate: "2026-01-05",
      expiryDate: "2026-03-14",
      views: 12,
    }),
    makeNotice({
      title: "Roof Repairs",
      excerpt: "Scaffolding goes up on Monday.",
      category: "facility",
      priority: "low",
      status: "pending",
      approvalStatus: "pending",
      publishDate: "2026-02-10",
      expiryDate: null,
      views: 0,
    }),
    makeNotice({
      title: "Choir Rehearsal",
      excerpt: "Wednesday at seven.",
      category: "ministry",
      priority: "medium",
      status: "rejected",
      approvalStatus: "rejected",
      publishDate: "2026-02-11",
      expiryDate: null,
      views: 3,
    }),
  ];
}

function rowOf(title: string): HTMLElement {
  const row = screen.getByText(title).closest("[role=row]");
  if (row === null) {
    throw new Error(`no row for ${title}`);
  }
  return row as HTMLElement;
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

async function loaded(rows: NoticeRow[] = threeRows(), who = both) {
  const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
  const view = renderNotices(who);
  await screen.findByText(rows[0]!.title);
  return { api, ...view, rows };
}

async function openMenu(title: string): Promise<string[]> {
  fireEvent.click(screen.getByRole("button", { name: `Actions for ${title}` }));
  return (await screen.findAllByRole("menuitem")).map((item) => item.textContent ?? "");
}

async function closeMenu(): Promise<void> {
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menuitem")).toBeNull());
}

async function chooseItem(title: string, item: string) {
  await openMenu(title);
  fireEvent.click(screen.getByRole("menuitem", { name: item }));
}

/** Answers the list call by call, in order. A call after the queue is empty fails the test. */
function listQueue(answers: (() => Response | Promise<Response>)[]): Handler {
  const queue = [...answers];
  return () => {
    const next = queue.shift();
    if (next === undefined) {
      throw new Error("an unexpected extra list request");
    }
    return next();
  };
}

function stubDownload() {
  const blobs: Blob[] = [];
  // Only the two blob functions are replaced: the fetch double still builds addresses with URL.
  const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
  URL.createObjectURL = (b: Blob | MediaSource) => {
    blobs.push(b as Blob);
    return "blob:test";
  };
  URL.revokeObjectURL = () => {};
  onTestFinished(() => {
    URL.createObjectURL = original.create;
    URL.revokeObjectURL = original.revoke;
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  return { blobs, click };
}

function readBlob(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
}

describe("Opening from navigation state", () => {
  it("opens the notice named in the state through view once, then clears the state with a replace", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router } = renderNotices(both, { initialState: { open: rows[0]!.id } });
    expect(
      await screen.findByRole("button", { name: "Back to notices" }, { timeout: 5000 }),
    ).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(1);
    expect(api.bodies(VIEW)[0]).toEqual({
      communitySlug: SLUG,
      timeZone: browserZone(),
      id: rows[0]!.id,
    });
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.pathname).toBe("/engagement/notices");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
  });

  it("starts a new notice once from the state and clears it", async () => {
    const rows = threeRows();
    const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
    const { router } = renderNotices(both, { initialState: { create: true } });
    expect(await screen.findByLabelText("Title")).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a notice that has gone shows the screen's message and the list", async () => {
    const rows = threeRows();
    installApi({ [LIST]: () => json(200, listBody(rows)), [VIEW]: () => json(404) });
    const { router } = renderNotices(both, { initialState: { open: rows[0]!.id } });
    expect(await screen.findByText("This notice no longer exists.")).toBeTruthy();
    expect(screen.getByText("Fete Update")).toBeTruthy();
    expect(router.state.location.state).toBeNull();
  });

  it("in StrictMode sends exactly one view request for an open", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    renderNotices(both, { strict: true, initialState: { open: rows[0]!.id } });
    expect(await screen.findByRole("button", { name: "Back to notices" })).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(1);
  });

  it("a person with notices.approve only can open a notice", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    renderNotices(approveOnly, { initialState: { open: rows[0]!.id } });
    expect(await screen.findByRole("button", { name: "Back to notices" })).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(1);
  });

  it("a person with notices.approve only gets no form from a create request", async () => {
    const rows = threeRows();
    const api = installApi({ [LIST]: () => json(200, listBody(rows)), [VIEW]: () => json(200) });
    const { router } = renderNotices(approveOnly, { initialState: { create: true } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(screen.queryByLabelText("Title")).toBeNull();
    expect(api.count(VIEW)).toBe(0);
  });

  it("waits for the permissions to load before it opens anything", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router, setLoaded } = renderNotices(both, {
      initialState: { open: rows[0]!.id },
      loaded: false,
    });
    await screen.findByText("Fete Update");
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(router.state.location.state).toEqual({ open: rows[0]!.id });
    setLoaded(true);
    expect(await screen.findByRole("button", { name: "Back to notices" })).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(1);
    expect(router.state.location.state).toBeNull();
  });

  it("a community switched before the permissions load gives no request and clears the state", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router, setLoaded } = renderNotices(both, {
      initialState: { open: rows[0]!.id },
      loaded: false,
    });
    await screen.findByText("Fete Update");
    chooseCommunity(OTHER_SLUG);
    await settle();
    setLoaded(true);
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a person with neither notice permission makes no view request and the state is cleared", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderNotices(neither, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(api.count(LIST)).toBe(0);
  });

  it("an unentitled community makes no view request and the state is cleared", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderNotices(accessFor({ manage: true, entitled: false }), {
      initialState: { open: rows[0]!.id },
    });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(screen.getByText(/Notice Board is not included in your plan/)).toBeTruthy();
  });

  it("dash pin 24: a person with neither notice permission makes no view request", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderNotices(neither, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
  });
});

describe("Notice Board list", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("access", () => {
    it("pin 77: a person with neither permission sees no access and nothing is requested", () => {
      const api = installApi({});
      renderNotices(neither);
      expect(screen.getByRole("heading", { name: "Notice Board" })).toBeTruthy();
      expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
      expect(screen.queryByRole("button")).toBeNull();
      expect(api.calls).toEqual([]);
    });

    it("pin 78: without the engagement entitlement the upgrade prompt shows and no list request is made", async () => {
      const api = installApi({});
      renderNotices(accessFor({ manage: true, approve: true, entitled: false }));
      await communitiesLoaded();
      expect(screen.getByText(/Notice Board is not included in your plan/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Create notice" })).toBeNull();
      expect(api.calls).toEqual([]);
    });

    it.each([
      ["manage-only", manageOnly],
      ["approve-only", approveOnly],
    ])("loads the list for a %s person, with the exact first request", async (_name, who) => {
      const { api } = await loaded(threeRows(), who);
      expect(api.calls).toEqual([
        { path: LIST, body: { communitySlug: SLUG, timeZone: browserZone(), page: 1 } },
      ]);
    });
  });

  describe("controls by permission", () => {
    it("pin 77: a manage-only person sees Create, Edit, Duplicate, Delete and Delete selected, and no Approve, Reject, Pin or Unpin", async () => {
      await loaded(threeRows(), manageOnly);
      expect(screen.getAllByRole("button", { name: "Create notice" }).length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
      expect(await openMenu("Fete Update")).toEqual(["View", "Edit", "Duplicate", "Delete"]);
      await closeMenu();
      fireEvent.click(screen.getByRole("checkbox", { name: "Select Fete Update" }));
      expect(screen.getByRole("button", { name: "Delete selected" })).toBeTruthy();
    });

    it("shows Times in <zone> to staff without settings.manage when the community's zone differs from the browser's", async () => {
      const zone = browserZone() === "Australia/Perth" ? "Australia/Darwin" : "Australia/Perth";
      installApi({ [LIST]: () => json(200, listBody(threeRows(), { timeZone: zone })) });
      renderNotices(manageOnly);
      expect(await screen.findByText(`Times in ${zone}`)).toBeTruthy();
    });

    it("shows no zone note when the community has saved none", async () => {
      await loaded(threeRows(), manageOnly);
      expect(screen.queryByTestId("zone-note")).toBeNull();
    });

    it("pin 77: an approve-only person sees Approve, Reject, Pin and Unpin, and no Create, Edit, Duplicate, Delete or selection", async () => {
      await loaded(threeRows(), approveOnly);
      expect(screen.queryByRole("button", { name: "Create notice" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Delete selected" })).toBeNull();
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
      // An approved, pinned notice: it can be rejected and unpinned, not approved again.
      expect(await openMenu("Fete Update")).toEqual(["View", "Reject", "Unpin"]);
      await closeMenu();
      // A pending notice: approve, reject, pin.
      expect(await openMenu("Roof Repairs")).toEqual(["View", "Approve", "Reject", "Pin"]);
      await closeMenu();
      // A rejected notice: approve, pin; it is already rejected.
      expect(await openMenu("Choir Rehearsal")).toEqual(["View", "Approve", "Pin"]);
    });

    it("a person who holds both sees every control", async () => {
      await loaded(threeRows(), both);
      expect(screen.getAllByRole("button", { name: "Create notice" }).length).toBeGreaterThan(0);
      expect(await openMenu("Roof Repairs")).toEqual([
        "View",
        "Edit",
        "Duplicate",
        "Approve",
        "Reject",
        "Pin",
        "Delete",
      ]);
    });
  });

  describe("list", () => {
    it("shows the four stat cards with exact numbers and no Views card", async () => {
      installApi({
        [LIST]: () =>
          json(
            200,
            listBody(threeRows(), { stats: { total: 61, active: 40, pending: 5, pinned: 2 } }),
          ),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      const card = (name: string) => within(screen.getByRole("group", { name }));
      expect(card("Total").getByText("61")).toBeTruthy();
      expect(card("Active").getByText("40")).toBeTruthy();
      expect(card("Pending").getByText("5")).toBeTruthy();
      expect(card("Pinned").getByText("2")).toBeTruthy();
      expect(screen.getAllByRole("group")).toHaveLength(4);
      expect(screen.queryByRole("group", { name: "Views" })).toBeNull();
    });

    it("shows the title, the one line and the columns in order, with Views after Expiry date", async () => {
      await loaded();
      expect(screen.getByRole("heading", { name: "Notice Board" })).toBeTruthy();
      expect(screen.getByText("Manage community notices and announcements")).toBeTruthy();
      const table = screen.getByRole("table", { name: "Notices" });
      expect(
        within(table)
          .getAllByRole("columnheader")
          .map((h) => h.textContent),
      ).toEqual([
        "Select",
        "Title",
        "Category",
        "Priority",
        "Status",
        "Approval",
        "Author",
        "Publish date",
        "Expiry date",
        "Views",
        "Actions",
      ]);
      expect(screen.getByPlaceholderText("Search notices")).toBeTruthy();
    });

    it("shows each status and approval word, the Pinned badge, the priority and the views", async () => {
      await loaded();
      const fete = within(rowOf("Fete Update"));
      expect(fete.getByText("Live")).toBeTruthy();
      expect(fete.getByText("Approved")).toBeTruthy();
      expect(fete.getByText("Pinned")).toBeTruthy();
      expect(fete.getByText("High")).toBeTruthy();
      expect(fete.getByText("Event")).toBeTruthy();
      expect(fete.getByText("12")).toBeTruthy();
      expect(fete.getByText("Ada Example")).toBeTruthy();
      const roof = within(rowOf("Roof Repairs"));
      expect(roof.getAllByText("Pending")).toHaveLength(2);
      expect(roof.queryByText("Pinned")).toBeNull();
      expect(roof.getByText("Low")).toBeTruthy();
      const choir = within(rowOf("Choir Rehearsal"));
      expect(choir.getAllByText("Rejected")).toHaveLength(2);
    });

    it("shows scheduled, expired and inactive words", async () => {
      await loaded([
        makeNotice({ title: "Soon", status: "scheduled" }),
        makeNotice({ title: "Gone", status: "expired" }),
        makeNotice({ title: "Off", status: "inactive", isActive: false }),
      ]);
      expect(within(rowOf("Soon")).getByText("Scheduled")).toBeTruthy();
      expect(within(rowOf("Gone")).getByText("Expired")).toBeTruthy();
      expect(within(rowOf("Off")).getByText("Inactive")).toBeTruthy();
    });

    it('pin 91: dates read "5 Jan 2026" and an empty expiry reads "No expiry"', async () => {
      await loaded();
      const fete = within(rowOf("Fete Update"));
      expect(fete.getByText("5 Jan 2026")).toBeTruthy();
      expect(fete.getByText("14 Mar 2026")).toBeTruthy();
      expect(fete.queryByText("No expiry")).toBeNull();
      const roof = within(rowOf("Roof Repairs"));
      expect(roof.getByText("10 Feb 2026")).toBeTruthy();
      expect(roof.getByText("No expiry")).toBeTruthy();
      expect(screen.queryByText(/2026-01-05/)).toBeNull();
    });

    it("pin 89: an excerpt is shown as text and creates no element", async () => {
      const hostile = "<img src=x onerror=alert(1)>";
      const { container } = await loaded([
        makeNotice({ title: "Hostile Excerpt", excerpt: hostile }),
      ]);
      expect(within(rowOf("Hostile Excerpt")).getByText(hostile)).toBeTruthy();
      expect(container.querySelector("img")).toBeNull();
      expect(document.body.querySelector("img")).toBeNull();
    });

    it('shows "Showing 26 to 50 of 61 notices" on the second page, and the pager asks for the page', async () => {
      const api = installApi({
        [LIST]: (body) =>
          body.page === 2
            ? json(200, listBody(threeRows(), { page: 2, pageSize: 25, total: 61 }))
            : json(200, listBody([makeNotice({ title: "First Page" })], { total: 61 })),
      });
      renderNotices();
      await screen.findByText("First Page");
      expect(screen.getByText("Showing 1 to 25 of 61 notices")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      expect(await screen.findByText("Showing 26 to 50 of 61 notices")).toBeTruthy();
      expect(api.bodies(LIST).map((b) => b.page)).toEqual([1, 2]);
      fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
      await screen.findByText("First Page");
      expect(api.bodies(LIST).map((b) => b.page)).toEqual([1, 2, 1]);
    });

    it("changing a filter requests page 1 with the filter", async () => {
      const api = installApi({
        [LIST]: (body) =>
          body.page === 2
            ? json(200, listBody(threeRows(), { page: 2, total: 61 }))
            : json(200, listBody([makeNotice({ title: "Page One" })], { total: 61 })),
      });
      renderNotices();
      await screen.findByText("Page One");
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      await screen.findByText("Showing 26 to 50 of 61 notices");
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "ministry" } });
      await screen.findByText("Page One");
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "pending" } });
      await settle();
      expect(api.bodies(LIST)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), page: 1 },
        { communitySlug: SLUG, timeZone: browserZone(), page: 2 },
        { communitySlug: SLUG, timeZone: browserZone(), category: "ministry", page: 1 },
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          category: "ministry",
          status: "pending",
          page: 1,
        },
      ]);
    });

    it("sends the search to the server and does no filtering in the browser", async () => {
      const rows = threeRows();
      const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.change(screen.getByPlaceholderText("Search notices"), {
        target: { value: "  roof  " },
      });
      // Typing alone asks for nothing and hides nothing.
      expect(api.count(LIST)).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await settle();
      expect(api.bodies(LIST)[1]).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        search: "roof",
        page: 1,
      });
      // The server's answer is shown whole, whatever the search text was.
      expect(screen.getByText("Fete Update")).toBeTruthy();
      expect(screen.getByText("Choir Rehearsal")).toBeTruthy();
    });

    it("Clear filters resets the search, the category and the status and asks for page 1", async () => {
      const api = installApi({
        [LIST]: (body) =>
          body.category === "ministry" || body.search !== undefined
            ? json(200, listBody([], { total: 0 }))
            : json(200, listBody(threeRows())),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "ministry" } });
      expect(await screen.findByText("No notices match these filters")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      await screen.findByText("Fete Update");
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("");
      expect((screen.getByPlaceholderText("Search notices") as HTMLInputElement).value).toBe("");
      expect(api.bodies(LIST)[2]).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        page: 1,
      });
    });
  });

  describe("states", () => {
    it("shows a skeleton while the list loads", async () => {
      const gate = deferred<Response>();
      installApi({ [LIST]: () => gate.promise });
      const { container } = renderNotices();
      await communitiesLoaded();
      expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
      expect(screen.getByText("Loading notices")).toBeTruthy();
      await act(async () => {
        gate.resolve(json(200, listBody([])));
      });
      expect(await screen.findByText("No notices yet")).toBeTruthy();
      expect(container.querySelector('[data-slot="skeleton"]')).toBeNull();
    });

    it("shows the empty state with Create notice for a person who can create", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderNotices(manageOnly);
      expect(await screen.findByText("No notices yet")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Create notice" }).length).toBeGreaterThan(0);
    });

    it("shows the empty state without Create notice for an approve-only person", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderNotices(approveOnly);
      expect(await screen.findByText("No notices yet")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Create notice" })).toBeNull();
    });

    it("shows the no-match state with Clear filters", async () => {
      installApi({
        [LIST]: (body) =>
          body.status === "expired"
            ? json(200, listBody([], { total: 0 }))
            : json(200, listBody(threeRows())),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "expired" } });
      expect(await screen.findByText("No notices match these filters")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Clear filters" })).toBeTruthy();
    });

    it("shows the load error and the retry works", async () => {
      const api = installApi({
        [LIST]: listQueue([() => json(500), () => json(200, listBody(threeRows()))]),
      });
      renderNotices();
      expect(await screen.findByText("Notices could not be loaded")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByText("Fete Update")).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("shows the offline message when there is no answer, and keeps the filters", async () => {
      const api = installApi({
        [LIST]: listQueue([
          () => json(200, listBody(threeRows())),
          () => {
            throw new Error("network down");
          },
        ]),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      expect(await screen.findByText(OFFLINE_TEXT)).toBeTruthy();
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("event");
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 83: a non-200 answer to the list is a load error even when its body is JSON", async () => {
      installApi({ [LIST]: () => json(403, { error: "forbidden", ...listBody(threeRows()) }) });
      renderNotices();
      expect(await screen.findByText("Notices could not be loaded")).toBeTruthy();
      expect(screen.queryByText("Fete Update")).toBeNull();
    });

    it("steps back to the last page when the page asked for has no rows left", async () => {
      const api = installApi({
        [LIST]: (body) =>
          body.page === 2
            ? json(200, listBody([], { page: 2, total: 25 }))
            : json(200, listBody([makeNotice({ title: "Only Page" })], { total: 26 })),
      });
      renderNotices();
      await screen.findByText("Only Page");
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      await waitFor(() => expect(api.count(LIST)).toBe(3));
      await screen.findByText("Only Page");
      expect(api.bodies(LIST).map((b) => b.page)).toEqual([1, 2, 1]);
    });
  });

  describe("View", () => {
    it("pin 99: View calls the view route once, opens the page with the count it returned, and the list shows the new count after Back", async () => {
      const rows = threeRows();
      let views = rows[0]!.views;
      const api = installApi({
        [LIST]: () => json(200, listBody(rows.map((r, i) => (i === 0 ? { ...r, views } : r)))),
        [VIEW]: () => {
          views += 1;
          return json(200, detailOf({ ...rows[0]!, views }));
        },
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "View");
      expect(await screen.findByRole("button", { name: "Back to notices" })).toBeTruthy();
      expect(api.bodies(VIEW)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: rows[0]!.id },
      ]);
      expect(api.count(VIEW)).toBe(1);
      expect(screen.getByText("Views").nextElementSibling?.textContent).toBe("13");
      fireEvent.click(screen.getByRole("button", { name: "Back to notices" }));
      await screen.findByText("Fete Update");
      expect(within(rowOf("Fete Update")).getByText("13")).toBeTruthy();
      expect(api.count(VIEW)).toBe(1);
      expect(api.count(LIST)).toBe(2);
    });

    it("keeps the notice being viewed in state: the address never carries an id", async () => {
      const rows = threeRows();
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () => json(200, detailOf(rows[0]!)),
      });
      const { router } = renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "View");
      await screen.findByRole("button", { name: "Back to notices" });
      expect(router.state.location.pathname).toBe("/engagement/notices");
      expect(router.state.location.search).toBe("");
      expect(router.state.location.hash).toBe("");
      expect(window.location.href).not.toContain(rows[0]!.id);
    });

    it("shows a banner when the notice cannot be opened", async () => {
      const rows = threeRows();
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () => json(404),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "View");
      expect(await screen.findByText("This notice no longer exists.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Back to notices" })).toBeNull();
    });
  });

  describe("Export CSV", () => {
    it("pin 88: asks the export route with the current filters and downloads its text", async () => {
      const { blobs, click } = stubDownload();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => csv('"Title"\n"From The Server"\n'),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      await screen.findByText("Fete Update");
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "live" } });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await waitFor(() => expect(blobs).toHaveLength(1));
      expect(api.bodies(EXPORT)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), category: "event", status: "live" },
      ]);
      expect(await readBlob(blobs[0]!)).toBe('"Title"\n"From The Server"\n');
      expect(click).toHaveBeenCalledTimes(1);
    });

    it("pin 83: a 422 too_many_rows shows the message and downloads nothing", async () => {
      const { blobs } = stubDownload();
      installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => json(422, { error: "too_many_rows" }),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      expect(await screen.findByText(TOO_MANY_TEXT)).toBeTruthy();
      expect(blobs).toHaveLength(0);
    });

    it("shows a banner, and downloads nothing, when the export fails another way", async () => {
      const { blobs } = stubDownload();
      installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => json(500),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      expect(await screen.findByText("The notices could not be exported. Try again.")).toBeTruthy();
      expect(blobs).toHaveLength(0);
    });

    it("pin 85: a double click on Export CSV sends one request", async () => {
      stubDownload();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Fete Update");
      const button = screen.getByRole("button", { name: "Export CSV" });
      fireEvent.click(button);
      fireEvent.click(button);
      expect(api.count(EXPORT)).toBe(1);
      await act(async () => {
        gate.resolve(csv('"Title"\n'));
      });
    });

    it("pin 82: an export that was overtaken by a community change downloads nothing", async () => {
      const { blobs } = stubDownload();
      const gate = deferred<Response>();
      const answer = csv('"Title"\n"Old Community"\n');
      const read = vi.spyOn(answer, "text");
      installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      chooseCommunity(OTHER_SLUG);
      await settle();
      await act(async () => {
        gate.resolve(answer);
      });
      await settle();
      expect(blobs).toHaveLength(0);
      expect(read).not.toHaveBeenCalled();
    });

    it("pin 82: an export whose body is read after a community change downloads nothing", async () => {
      const { blobs } = stubDownload();
      const body = deferred<string>();
      const answer = csv('"Title"\n');
      vi.spyOn(answer, "text").mockImplementation(() => body.promise);
      installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => answer,
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await settle();
      chooseCommunity(OTHER_SLUG);
      await settle();
      await act(async () => {
        body.resolve('"Title"\n"Old Community"\n');
      });
      await settle();
      expect(blobs).toHaveLength(0);
    });
  });

  describe("Delete", () => {
    it("asks first with the Laravel wording, and Cancel sends nothing", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody(threeRows())) });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog", { name: "Delete notice?" });
      expect(
        within(dialog).getByText(
          /^Are you sure you want to delete this notice\? It is hidden now and can be restored until \d{1,2} \w+ \d{4}\. Then it is deleted for good\.$/,
        ),
      ).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await settle();
      expect(api.count(DELETE)).toBe(0);
      expect(screen.getByText("Fete Update")).toBeTruthy();
    });

    it("confirm sends one request with the id and the row goes", async () => {
      const rows = threeRows();
      let remaining = rows;
      const api = installApi({
        [LIST]: () => json(200, listBody(remaining)),
        [DELETE]: () => {
          remaining = rows.slice(1);
          return json(200, { deleted: 1 });
        },
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(screen.queryByText("Fete Update")).toBeNull());
      expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, ids: [rows[0]!.id] }]);
      expect(screen.getByText("Notice deleted").closest("[role=status]")).not.toBeNull();
      expect(api.count(LIST)).toBe(2);
    });

    it("bulk delete confirms once and sends one request with the selected ids", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DELETE]: () => json(200, { deleted: 3 }),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      for (const row of rows) {
        fireEvent.click(screen.getByRole("checkbox", { name: `Select ${row.title}` }));
      }
      fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
      expect(api.count(DELETE)).toBe(0);
      const dialog = await screen.findByRole("dialog", { name: "Delete 3 notices?" });
      expect(
        within(dialog).getByText(
          /^They are hidden now and can be restored until \d{1,2} \w+ \d{4}\. Then they are deleted for good\.$/,
        ),
      ).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(api.count(DELETE)).toBe(1));
      expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, ids: rows.map((row) => row.id) }]);
      expect(await screen.findByText("3 notices deleted")).toBeTruthy();
    });

    it("the select-all box selects the rows of the page only", async () => {
      const rows = threeRows();
      installApi({ [LIST]: () => json(200, listBody(rows, { total: 61 })) });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("checkbox", { name: "Select all notices on this page" }));
      for (const row of rows) {
        expect(
          (screen.getByRole("checkbox", { name: `Select ${row.title}` }) as HTMLInputElement)
            .checked,
        ).toBe(true);
      }
      fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
      expect(await screen.findByRole("dialog", { name: "Delete 3 notices?" })).toBeTruthy();
    });

    it("pin 85: a double click on the Delete confirm button sends one request", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DELETE]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog");
      const confirm = within(dialog).getByRole("button", { name: "Delete" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(api.count(DELETE)).toBe(1);
      await act(async () => {
        gate.resolve(json(200, { deleted: 1 }));
      });
    });

    it("pin 83: a refused delete keeps the dialog open with a message and the row stays", async () => {
      installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [DELETE]: () => json(403, { deleted: 1 }),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(
        await within(dialog).findByText("You do not have permission to do that."),
      ).toBeTruthy();
      expect(screen.queryByText("Notice deleted")).toBeNull();
    });
  });

  describe("Approve, Reject, Pin and Unpin", () => {
    it("pin 87: Approve sends the row's updatedAt, and the list reloads", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [APPROVE]: () => json(200, detailOf(rows[1]!)),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      await screen.findByText("Notice approved");
      expect(api.bodies(APPROVE)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: rows[1]!.id,
          expectedUpdatedAt: rows[1]!.updatedAt,
        },
      ]);
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });

    it("pin 87: a 409 stale shows the message and reloads", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [APPROVE]: () => json(409, { error: "stale" }),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      expect(await screen.findByText(STALE_TEXT)).toBeTruthy();
      expect(screen.queryByText("Notice approved")).toBeNull();
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });

    it("pin 83: a 404 and a 403 with JSON bodies are failures, never success", async () => {
      const rows = threeRows();
      let status = 404;
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [APPROVE]: () => json(status, { ...detailOf(rows[1]!), error: "no" }),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      expect(await screen.findByText("This notice no longer exists.")).toBeTruthy();
      expect(screen.queryByText("Notice approved")).toBeNull();
      await settle();
      status = 403;
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      expect(await screen.findByText("You do not have permission to do that.")).toBeTruthy();
      expect(screen.queryByText("Notice approved")).toBeNull();
    });

    it("Reject opens a dialog; Cancel sends nothing; confirm sends the version and the reason once", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [REJECT]: () => json(200, detailOf(rows[1]!)),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Reject");
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await settle();
      expect(api.count(REJECT)).toBe(0);
      await chooseItem("Roof Repairs", "Reject");
      const again = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.change(within(again).getByLabelText("Reason (shown to staff)"), {
        target: { value: "  Dates are wrong  " },
      });
      expect(within(again).getByText("19 of 500")).toBeTruthy();
      fireEvent.click(within(again).getByRole("button", { name: "Reject notice" }));
      await screen.findByText("Notice rejected");
      expect(api.bodies(REJECT)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: rows[1]!.id,
          expectedUpdatedAt: rows[1]!.updatedAt,
          reason: "Dates are wrong",
        },
      ]);
    });

    it("pin 87: Reject with no reason sends no reason, and a 409 shows the stale message and reloads", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [REJECT]: () => json(409, { error: "stale" }),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Reject");
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
      expect(await screen.findByText(STALE_TEXT)).toBeTruthy();
      expect(api.bodies(REJECT)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: rows[1]!.id,
          expectedUpdatedAt: rows[1]!.updatedAt,
        },
      ]);
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });

    it("pin 85: a double click on the Reject confirm button sends one request", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [REJECT]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Reject");
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      const confirm = within(dialog).getByRole("button", { name: "Reject notice" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(api.count(REJECT)).toBe(1);
      await act(async () => {
        gate.resolve(json(200, detailOf(rows[1]!)));
      });
    });

    it("pin 85: while an approval is open the row menu offers no second approval", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [APPROVE]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      await openMenu("Roof Repairs");
      const item = screen.getByRole("menuitem", { name: "Approve" });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(item);
      expect(api.count(APPROVE)).toBe(1);
      await act(async () => {
        gate.resolve(json(200, detailOf(rows[1]!)));
      });
    });

    it("Pin sends one request and the badge shows once the list reloads", async () => {
      const rows = threeRows();
      let pinned = false;
      const api = installApi({
        [LIST]: () =>
          json(
            200,
            listBody(rows.map((row) => (row.title === "Roof Repairs" ? { ...row, pinned } : row))),
          ),
        [PIN]: () => {
          pinned = true;
          return json(200, detailOf({ ...rows[1]!, pinned: true }));
        },
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      expect(within(rowOf("Roof Repairs")).queryByText("Pinned")).toBeNull();
      await chooseItem("Roof Repairs", "Pin");
      await screen.findByText("Notice pinned");
      await waitFor(() => expect(within(rowOf("Roof Repairs")).getByText("Pinned")).toBeTruthy());
      expect(api.bodies(PIN)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: rows[1]!.id },
      ]);
    });

    it("Unpin sends one request and the badge goes", async () => {
      const rows = threeRows();
      let pinned = true;
      const api = installApi({
        [LIST]: () =>
          json(
            200,
            listBody(rows.map((row) => (row.title === "Fete Update" ? { ...row, pinned } : row))),
          ),
        [UNPIN]: () => {
          pinned = false;
          return json(200, detailOf({ ...rows[0]!, pinned: false }));
        },
      });
      renderNotices();
      await screen.findByText("Fete Update");
      expect(within(rowOf("Fete Update")).getByText("Pinned")).toBeTruthy();
      await chooseItem("Fete Update", "Unpin");
      await screen.findByText("Notice unpinned");
      await waitFor(() => expect(within(rowOf("Fete Update")).queryByText("Pinned")).toBeNull());
      expect(api.bodies(UNPIN)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: rows[0]!.id },
      ]);
    });

    it("Duplicate sends one request with the id and reloads", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DUPLICATE]: () => json(200, detailOf(rows[0]!)),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Duplicate");
      await screen.findByText("Notice duplicated");
      expect(api.bodies(DUPLICATE)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: rows[0]!.id },
      ]);
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });
  });

  describe("focus after a row action", () => {
    function actionsButton(title: string): HTMLElement {
      return screen.getByRole("button", { name: `Actions for ${title}` });
    }
    function listHeading(): HTMLElement {
      return screen.getByRole("heading", { name: "Notice Board" });
    }
    /** The first list answer is immediate; every later one waits until release() is called. */
    function heldReload(answer: () => Response) {
      const gate = deferred<void>();
      let calls = 0;
      const handler: Handler = async () => {
        calls += 1;
        if (calls > 1) {
          await gate.promise;
        }
        return answer();
      };
      return { handler, release: () => gate.resolve() };
    }

    it("A1: Pin from the row menu puts focus on that row's Actions button once the list is back", async () => {
      const rows = threeRows();
      let pinned = false;
      const held = heldReload(() =>
        json(
          200,
          listBody(rows.map((row) => (row.title === "Roof Repairs" ? { ...row, pinned } : row))),
        ),
      );
      const api = installApi({
        [LIST]: held.handler,
        [PIN]: () => {
          pinned = true;
          return json(200, detailOf({ ...rows[1]!, pinned: true }));
        },
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Pin");
      await screen.findByText("Notice pinned");
      await settle();
      held.release();
      await waitFor(() => expect(within(rowOf("Roof Repairs")).getByText("Pinned")).toBeTruthy());
      await waitFor(() => expect(document.activeElement).toBe(actionsButton("Roof Repairs")));
      expect(api.count(LIST)).toBe(2);
    });

    it("A1: Reject with a reason puts focus on that row's Actions button once the list is back", async () => {
      const rows = threeRows();
      const held = heldReload(() => json(200, listBody(rows)));
      installApi({
        [LIST]: held.handler,
        [REJECT]: () => json(200, detailOf(rows[1]!)),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Reject");
      const dialog = await screen.findByRole("dialog", { name: "Reject notice" });
      fireEvent.change(within(dialog).getByLabelText("Reason (shown to staff)"), {
        target: { value: "Dates are wrong" },
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Reject notice" }));
      await screen.findByText("Notice rejected");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await settle();
      held.release();
      await waitFor(() => expect(document.activeElement).toBe(actionsButton("Roof Repairs")));
    });

    it("A1: Duplicate puts focus on the source row's Actions button once the list is back", async () => {
      const rows = threeRows();
      const held = heldReload(() => json(200, listBody(rows)));
      const api = installApi({
        [LIST]: held.handler,
        [DUPLICATE]: () => json(200, detailOf(rows[0]!)),
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Duplicate");
      await screen.findByText("Notice duplicated");
      await waitFor(() => expect(api.count(LIST)).toBe(2));
      await settle();
      held.release();
      await waitFor(() => expect(screen.getAllByRole("table")).toHaveLength(1));
      await waitFor(() => expect(document.activeElement).toBe(actionsButton("Fete Update")));
    });

    it("A1: deleting one notice puts focus on the list heading once the list is back", async () => {
      const rows = threeRows();
      let remaining = rows;
      const held = heldReload(() => json(200, listBody(remaining)));
      installApi({
        [LIST]: held.handler,
        [DELETE]: () => {
          remaining = rows.slice(1);
          return json(200, { deleted: 1 });
        },
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await screen.findByText("Notice deleted");
      await settle();
      held.release();
      await waitFor(() => expect(screen.getByText("Roof Repairs")).toBeTruthy());
      await waitFor(() => expect(screen.queryByText("Fete Update")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(listHeading()));
    });

    it("A1: bulk delete puts focus on the list heading once the list is back", async () => {
      const rows = threeRows();
      let remaining = rows;
      const held = heldReload(() => json(200, listBody(remaining)));
      installApi({
        [LIST]: held.handler,
        [DELETE]: () => {
          remaining = [rows[2]!];
          return json(200, { deleted: 2 });
        },
      });
      renderNotices();
      await screen.findByText("Fete Update");
      fireEvent.click(screen.getByRole("checkbox", { name: "Select Fete Update" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Select Roof Repairs" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
      const dialog = await screen.findByRole("dialog", { name: "Delete 2 notices?" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await screen.findByText("2 notices deleted");
      await settle();
      held.release();
      await waitFor(() => expect(screen.getByText("Choir Rehearsal")).toBeTruthy());
      await waitFor(() => expect(screen.queryByText("Fete Update")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(listHeading()));
    });

    it("A1: a failed pin does not move focus to the heading and sends no second list request", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [PIN]: () => json(500, { error: "internal" }),
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Pin");
      await screen.findByText("The notice could not be pinned. Try again.");
      await settle();
      expect(document.activeElement).not.toBe(listHeading());
      expect(api.count(LIST)).toBe(1);
    });

    it("A1: the first load and a filter change leave focus where it is", async () => {
      installApi({ [LIST]: () => json(200, listBody(threeRows())) });
      renderNotices();
      await screen.findByText("Fete Update");
      await settle();
      expect(document.activeElement).not.toBe(listHeading());
      const status = screen.getByRole("combobox", { name: "Status" });
      status.focus();
      fireEvent.change(status, { target: { value: "live" } });
      await screen.findByText("Fete Update");
      await settle();
      expect(document.activeElement).toBe(status);
    });
  });

  describe("stale responses", () => {
    // Each case holds an older request open, lets a newer one finish first, releases the older
    // one and checks that the screen still shows the newer answer.
    function oldResponse(rows: NoticeRow[]) {
      const response = json(200, listBody(rows));
      const read = vi.spyOn(response, "json");
      return { response, read };
    }

    it("pin 79: a list answer that arrives after a newer one is dropped, and its body is never read (after the await)", async () => {
      const older = oldResponse([makeNotice({ title: "Old Answer" })]);
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: listQueue([
          () => gate.promise,
          () => json(200, listBody([makeNotice({ title: "New Answer" })])),
        ]),
      });
      renderNotices();
      await communitiesLoaded();
      await settle();
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      expect(await screen.findByText("New Answer")).toBeTruthy();
      await act(async () => {
        gate.resolve(older.response);
      });
      await settle();
      expect(screen.queryByText("Old Answer")).toBeNull();
      expect(screen.getByText("New Answer")).toBeTruthy();
      expect(older.read).not.toHaveBeenCalled();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 79: a list answer whose body is read after a newer request started is dropped (after json)", async () => {
      const older = oldResponse([makeNotice({ title: "Old Answer" })]);
      const body = deferred<unknown>();
      older.read.mockImplementation(() => body.promise);
      const api = installApi({
        [LIST]: listQueue([
          () => older.response,
          () => json(200, listBody([makeNotice({ title: "New Answer" })])),
        ]),
      });
      renderNotices();
      await communitiesLoaded();
      await settle();
      expect(older.read).toHaveBeenCalledTimes(1);
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      expect(await screen.findByText("New Answer")).toBeTruthy();
      await act(async () => {
        body.resolve(listBody([makeNotice({ title: "Old Answer" })]));
      });
      await settle();
      expect(screen.queryByText("Old Answer")).toBeNull();
      expect(screen.getByText("New Answer")).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 79: a filter change overtaken by a newer filter change shows the newer answer", async () => {
      const gate = deferred<Response>();
      installApi({
        [LIST]: listQueue([
          () => json(200, listBody([makeNotice({ title: "Everything" })])),
          () => gate.promise,
          () => json(200, listBody([makeNotice({ title: "Pending Only" })])),
        ]),
      });
      renderNotices();
      await screen.findByText("Everything");
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      fireEvent.change(screen.getByLabelText("Status"), { target: { value: "pending" } });
      expect(await screen.findByText("Pending Only")).toBeTruthy();
      await act(async () => {
        gate.resolve(json(200, listBody([makeNotice({ title: "Event Only" })])));
      });
      await settle();
      expect(screen.queryByText("Event Only")).toBeNull();
      expect(screen.getByText("Pending Only")).toBeTruthy();
    });

    it("pin 79: a page change overtaken by a filter change shows the filter's answer", async () => {
      const gate = deferred<Response>();
      installApi({
        [LIST]: listQueue([
          () => json(200, listBody([makeNotice({ title: "Page One" })], { total: 61 })),
          () => gate.promise,
          () => json(200, listBody([makeNotice({ title: "Filtered Page One" })])),
        ]),
      });
      renderNotices();
      await screen.findByText("Page One");
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      expect(await screen.findByText("Filtered Page One")).toBeTruthy();
      await act(async () => {
        gate.resolve(
          json(200, listBody([makeNotice({ title: "Page Two" })], { page: 2, total: 61 })),
        );
      });
      await settle();
      expect(screen.queryByText("Page Two")).toBeNull();
      expect(screen.getByText("Filtered Page One")).toBeTruthy();
    });

    it("pin 79: a list answer for the community that was left is dropped after a community change", async () => {
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: listQueue([
          () => gate.promise,
          () => json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        ]),
      });
      renderNotices();
      await communitiesLoaded();
      await settle();
      chooseCommunity(OTHER_SLUG);
      expect(await screen.findByText("Other Parish Notice")).toBeTruthy();
      await act(async () => {
        gate.resolve(json(200, listBody([makeNotice({ title: "First Parish Notice" })])));
      });
      await settle();
      expect(screen.queryByText("First Parish Notice")).toBeNull();
      expect(screen.getByText("Other Parish Notice")).toBeTruthy();
      expect(api.bodies(LIST).map((b) => b.communitySlug)).toEqual([SLUG, OTHER_SLUG]);
      expect(api.bodies(LIST).map((b) => b.page)).toEqual([1, 1]);
    });

    it("a community change starts again from page 1 with no filters, in one request", async () => {
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody([makeNotice({ title: "First Parish Notice" })], { total: 61 }))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
      });
      renderNotices();
      await screen.findByText("First Parish Notice");
      fireEvent.change(screen.getByLabelText("Category"), { target: { value: "event" } });
      await screen.findByText("First Parish Notice");
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      expect(api.bodies(LIST)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), page: 1 },
        { communitySlug: SLUG, timeZone: browserZone(), category: "event", page: 1 },
        { communitySlug: OTHER_SLUG, timeZone: browserZone(), page: 1 },
      ]);
      expect((screen.getByLabelText("Category") as HTMLSelectElement).value).toBe("");
    });

    it("pin 81: a write that finishes after a community change shows nothing and reloads nothing", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      const answer = json(200, detailOf(rows[1]!));
      const read = vi.spyOn(answer, "json");
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody(rows))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [APPROVE]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(answer);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByText("Notice approved")).toBeNull();
      expect(screen.getByText("Other Parish Notice")).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: a write whose body is read after a community change shows nothing and reloads nothing", async () => {
      const rows = threeRows();
      const body = deferred<unknown>();
      const answer = json(200, detailOf(rows[1]!));
      vi.spyOn(answer, "json").mockImplementation(() => body.promise);
      const api = installApi({
        [LIST]: (b) =>
          b.communitySlug === SLUG
            ? json(200, listBody(rows))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [APPROVE]: () => answer,
      });
      renderNotices();
      await screen.findByText("Roof Repairs");
      await chooseItem("Roof Repairs", "Approve");
      await settle();
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        body.resolve(detailOf(rows[1]!));
      });
      await settle();
      expect(screen.queryByText("Notice approved")).toBeNull();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 81: a delete that finishes after a community change closes nothing and shows nothing", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: (body) =>
          body.communitySlug === SLUG
            ? json(200, listBody(rows))
            : json(200, listBody([makeNotice({ title: "Other Parish Notice" })])),
        [DELETE]: () => gate.promise,
      });
      renderNotices();
      await screen.findByText("Fete Update");
      await chooseItem("Fete Update", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      chooseCommunity(OTHER_SLUG);
      await screen.findByText("Other Parish Notice");
      await act(async () => {
        gate.resolve(json(200, { deleted: 1 }));
      });
      await settle();
      expect(screen.queryByText("Notice deleted")).toBeNull();
      expect(api.count(LIST)).toBe(2);
    });
  });

  describe("rendering", () => {
    it("pin 84: in StrictMode the screen shows one list and sends exactly one list request", async () => {
      const rows = threeRows();
      const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderNotices(both, { strict: true });
      await screen.findByText("Fete Update");
      await settle();
      expect(screen.getAllByRole("table")).toHaveLength(1);
      expect(screen.getAllByText("Fete Update")).toHaveLength(1);
      expect(api.count(LIST)).toBe(1);
    });

    it("pin 92: axe finds nothing on the list, with the row menu open and in the dark theme", async () => {
      const { container } = await loaded();
      const closed = await axe.run(container);
      expect(closed.violations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: "Actions for Fete Update" }));
      await screen.findAllByRole("menuitem");
      // The menu is drawn outside the screen's own element; the page-level landmark rule does not
      // apply to a test page that has no shell around it.
      const pageRules = { rules: { region: { enabled: false } } };
      const open = await axe.run(document.body, pageRules);
      expect(open.violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      const dark = await axe.run(document.body, pageRules);
      expect(dark.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });

    it("pin 92: every row menu button has its own accessible name", async () => {
      await loaded();
      for (const row of threeRows()) {
        expect(screen.getByRole("button", { name: `Actions for ${row.title}` })).toBeTruthy();
      }
      expect(screen.getAllByRole("button", { name: /^Actions for / })).toHaveLength(3);
    });

    it("has no analytics SDK and keeps ids out of the address in its source", () => {
      for (const file of ["notices.tsx", "notices-api.ts"]) {
        const text = fs.readFileSync(path.resolve(__dirname, file), "utf-8");
        expect(text).not.toMatch(
          /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(/i,
        );
        expect(text).not.toContain("dangerouslySetInnerHTML");
      }
    });
  });
});
