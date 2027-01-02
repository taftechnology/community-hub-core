import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { EventRow } from "./events-api";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  browserZone,
  cleanup,
  contentEditor,
  csv,
  deferred,
  DELETE,
  detailOf,
  DUPLICATE,
  EXPORT,
  GET,
  type Handler,
  installApi,
  json,
  LIST,
  listBody,
  makeEvent,
  manager,
  noAccess,
  OTHER_SLUG,
  renderEvents,
  SLUG,
  unentitledManager,
  UNPUBLISH,
  UPDATE,
  VIEW,
  withoutDirectory,
} from "./test-support/events-harness";

const STALE_TEXT = "This event was changed by someone else. Reload to see the latest.";
const TOO_MANY_TEXT = "Too many events to export at once. Narrow the filters.";
const OFFLINE_TEXT = "You seem to be offline. Check your connection and try again.";

function threeRows(): EventRow[] {
  return [
    makeEvent({
      title: "Parish Fete",
      categories: ["Social", "Fundraising"],
      lifecycle: "upcoming",
      startDate: "2026-03-08",
      endDate: "2026-03-08",
      startTime: "11:30",
      endTime: "14:30",
      capacity: 120,
      seatsTaken: 12,
      rsvpTotal: 14,
      organiser: "Sam Example",
    }),
    makeEvent({
      title: "Youth Night",
      status: "scheduled",
      lifecycle: "ongoing",
      locationType: "online",
      address: null,
      city: null,
      state: null,
      onlinePlatform: "Zoom",
      capacity: null,
      seatsTaken: 3,
      rsvpTotal: 3,
      organiser: "Unknown",
    }),
    makeEvent({
      title: "Working Bee",
      status: "draft",
      lifecycle: null,
      startDate: null,
      endDate: null,
      startTime: null,
      endTime: null,
      address: null,
      city: null,
      state: null,
      capacity: null,
      seatsTaken: 0,
      rsvpTotal: 0,
    }),
  ];
}

function rowOf(title: string): HTMLElement {
  const row = screen.getByRole("button", { name: title }).closest("[role=row]");
  if (row === null) {
    throw new Error(`no row for ${title}`);
  }
  return row as HTMLElement;
}

function cell(title: string, column: string): HTMLElement {
  const found = rowOf(title).querySelector<HTMLElement>(`[data-label="${column}"]`);
  if (found === null) {
    throw new Error(`no ${column} cell for ${title}`);
  }
  return found;
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

async function loaded(rows: EventRow[] = threeRows(), who = manager) {
  const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
  const view = renderEvents(who);
  await screen.findByRole("button", { name: rows[0]!.title });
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

function select(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

/** A list that answers one set of rows for the first community and one row for any other. */
function perCommunity(rows: EventRow[]): Handler {
  const other = [makeEvent({ title: "Other Parish Event" })];
  return (body) => json(200, listBody(body.communitySlug === SLUG ? rows : other));
}

const actions = (title: string) => screen.getByRole("button", { name: `Actions for ${title}` });

describe("Events list", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  describe("access", () => {
    it("a person without events.manage sees no access and nothing is requested", async () => {
      const api = installApi({});
      renderEvents(noAccess);
      await communitiesLoaded();
      await settle();
      expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Create event" })).toBeNull();
      expect(api.calls).toHaveLength(0);
    });

    it("pin 114: without the engagement entitlement the upgrade prompt shows and no list request is made", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody(threeRows())) });
      renderEvents(unentitledManager);
      await communitiesLoaded();
      await settle();
      expect(screen.getByRole("alert").textContent).toContain(
        "Events is not included in your plan.",
      );
      expect(screen.queryByRole("button", { name: "Create event" })).toBeNull();
      expect(api.count(LIST)).toBe(0);
    });
  });

  describe("controls by permission", () => {
    it("an events manager sees Create event, View, Edit, Duplicate, Move to drafts and Delete", async () => {
      await loaded();
      expect(screen.getByRole("button", { name: "Create event" })).toBeTruthy();
      expect(await openMenu("Parish Fete")).toEqual([
        "View",
        "Edit",
        "Duplicate",
        "Move to drafts",
        "Delete",
      ]);
      await closeMenu();
      expect(await openMenu("Youth Night")).toContain("Move to drafts");
      await closeMenu();
      expect(await openMenu("Working Bee")).toEqual(["View", "Edit", "Duplicate", "Delete"]);
    });

    it.each([
      ["a content editor without people.view", contentEditor],
      ["a manager without the people.directory entitlement", withoutDirectory],
    ])("pin 113: %s sees seat counts and no Report button", async (_name, who) => {
      await loaded(threeRows(), who);
      expect(screen.queryByRole("button", { name: /report/i })).toBeNull();
      expect(screen.queryByRole("columnheader", { name: "RSVP report" })).toBeNull();
      expect(cell("Parish Fete", "RSVPs").textContent).toBe("12 of 120");
      await chooseItem("Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("Its 14 RSVPs go with it.");
    });

    it("pin 113: a manager with people.view and the entitlement gets a Report button on each row, which opens the report", async () => {
      const { api } = await loaded();
      expect(screen.getAllByRole("button", { name: /^RSVP report for / })).toHaveLength(3);
      fireEvent.click(screen.getByRole("button", { name: "RSVP report for Parish Fete" }));
      expect(await screen.findByRole("heading", { name: "RSVP Report" })).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Parish Fete" })).toBeTruthy();
      expect(api.count(VIEW)).toBe(0);
      fireEvent.click(screen.getByRole("button", { name: "Back to Events" }));
      expect(await screen.findByRole("button", { name: "Parish Fete" })).toBeTruthy();
    });
  });

  describe("list", () => {
    it("shows the title, the four stat cards with exact numbers and the columns in order", async () => {
      installApi({
        [LIST]: () =>
          json(
            200,
            listBody(threeRows(), {
              stats: { total: 61, upcoming: 17, draft: 4, completed: 33 },
              total: 3,
            }),
          ),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      expect(screen.getByRole("heading", { name: "Events" })).toBeTruthy();
      for (const [label, value] of [
        ["Total", "61"],
        ["Upcoming", "17"],
        ["Draft", "4"],
        ["Completed", "33"],
      ] as const) {
        const card = screen.getByRole("group", { name: label });
        expect(card.querySelector("[data-slot=stat-card-value]")?.textContent).toBe(value);
      }
      expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
        "Event title",
        "Date & time",
        "Location",
        "Status",
        "RSVPs",
        "Organiser",
        "RSVP report",
        "Actions",
      ]);
      expect(screen.getByPlaceholderText("Search by title")).toBeTruthy();
    });

    it('pin 126: dates read "8 Mar 2026", times "11:30 am to 2:30 pm" and a missing value reads "None"', async () => {
      await loaded();
      expect(cell("Parish Fete", "Date & time").textContent).toContain("8 Mar 2026");
      expect(cell("Parish Fete", "Date & time").textContent).toContain("11:30 am to 2:30 pm");
      expect(cell("Working Bee", "Date & time").textContent).toBe("None");
      expect(cell("Working Bee", "Location").textContent).toBe("None");
      expect(cell("Parish Fete", "Location").textContent).toBe("12 Church St");
      expect(cell("Youth Night", "Location").textContent).toBe("Zoom");
    });

    it("shows the categories, the badge words, the seats taken and the organiser", async () => {
      await loaded();
      expect(cell("Parish Fete", "Event title").textContent).toContain("Social");
      expect(cell("Parish Fete", "Event title").textContent).toContain("Fundraising");
      expect(cell("Parish Fete", "Status").textContent).toBe("Upcoming");
      expect(cell("Youth Night", "Status").textContent).toBe("Scheduled");
      expect(cell("Working Bee", "Status").textContent).toBe("Draft");
      expect(cell("Parish Fete", "RSVPs").textContent).toBe("12 of 120");
      expect(cell("Youth Night", "RSVPs").textContent).toBe("3");
      expect(cell("Parish Fete", "Organiser").textContent).toBe("Sam Example");
      expect(cell("Youth Night", "Organiser").textContent).toBe("Unknown");
    });

    it("shows a multi-day event's start and end dates, and Ongoing and Completed badges", async () => {
      await loaded([
        makeEvent({ title: "Retreat", lifecycle: "ongoing", endDate: "2026-03-10" }),
        makeEvent({ title: "Old Dinner", lifecycle: "completed" }),
      ]);
      expect(cell("Retreat", "Date & time").textContent).toContain("8 Mar 2026 to 10 Mar 2026");
      expect(cell("Retreat", "Status").textContent).toBe("Ongoing");
      expect(cell("Old Dinner", "Status").textContent).toBe("Completed");
    });

    it("the first request carries the zone and page 1 and no filter", async () => {
      const { api } = await loaded();
      expect(api.bodies(LIST)).toEqual([{ communitySlug: SLUG, timeZone: browserZone(), page: 1 }]);
    });

    it("the tabs send the lifecycle and go back to page 1", async () => {
      const { api } = await loaded();
      expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual([
        "All events",
        "Upcoming",
        "Ongoing",
        "Completed",
      ]);
      for (const [tab, lifecycle] of [
        ["Upcoming", "upcoming"],
        ["Ongoing", "ongoing"],
        ["Completed", "completed"],
      ] as const) {
        fireEvent.click(screen.getByRole("tab", { name: tab }));
        await settle();
        expect(api.bodies(LIST).at(-1)).toMatchObject({ lifecycle, page: 1 });
      }
      fireEvent.click(screen.getByRole("tab", { name: "All events" }));
      await settle();
      expect(api.bodies(LIST).at(-1)).not.toHaveProperty("lifecycle");
      expect(api.count(LIST)).toBe(5);
    });

    it("the Status select offers Draft, Scheduled and Published and the Category select the server's categories", async () => {
      installApi({
        [LIST]: () => json(200, listBody(threeRows(), { categories: ["Liturgy", "Social"] })),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      const options = (label: string) =>
        Array.from((screen.getByLabelText(label) as HTMLSelectElement).options).map(
          (o) => o.textContent,
        );
      expect(options("Status")).toEqual([
        "All status",
        "Draft",
        "Scheduled",
        "Published",
        "Deleted",
      ]);
      expect(options("Category")).toEqual(["All categories", "Liturgy", "Social"]);
    });

    it("pin 124: search, category and status are sent to the server and the screen filters nothing itself", async () => {
      const { api } = await loaded();
      fireEvent.change(screen.getByLabelText("Search events"), { target: { value: "zzz" } });
      expect(api.count(LIST)).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await settle();
      expect(api.bodies(LIST).at(-1)).toMatchObject({ search: "zzz", page: 1 });
      // The server's rows do not contain the search word: they are all shown.
      expect(screen.getByRole("button", { name: "Parish Fete" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Working Bee" })).toBeTruthy();
      select("Category", "Social");
      await settle();
      expect(api.bodies(LIST).at(-1)).toMatchObject({ search: "zzz", category: "Social" });
      select("Status", "draft");
      await settle();
      expect(api.bodies(LIST).at(-1)).toMatchObject({
        search: "zzz",
        category: "Social",
        status: "draft",
        page: 1,
      });
      expect(screen.getByRole("button", { name: "Parish Fete" })).toBeTruthy();
    });

    it('shows "Showing 26 to 50 of 61 events" on the second page, and the pager asks for the page', async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: (body) => json(200, listBody(rows, { page: Number(body.page), total: 61 })),
      });
      renderEvents();
      await screen.findByText("Showing 1 to 25 of 61 events");
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      expect(await screen.findByText("Showing 26 to 50 of 61 events")).toBeTruthy();
      expect(api.bodies(LIST).at(-1)).toMatchObject({ page: 2 });
      fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
      expect(await screen.findByText("Showing 1 to 25 of 61 events")).toBeTruthy();
      expect(api.count(LIST)).toBe(3);
    });

    it("Clear filters resets the search, the selects and the tab and asks for page 1", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: (body) =>
          body.status === undefined
            ? json(200, listBody(rows))
            : json(200, listBody([], { total: 0, stats: listBody(rows).stats })),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      fireEvent.click(screen.getByRole("tab", { name: "Upcoming" }));
      await settle();
      fireEvent.change(screen.getByLabelText("Search events"), { target: { value: "fete" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await settle();
      select("Status", "draft");
      expect(await screen.findByText("No events match these filters")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      expect(await screen.findByRole("button", { name: "Parish Fete" })).toBeTruthy();
      expect(api.bodies(LIST).at(-1)).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        page: 1,
      });
      expect((screen.getByLabelText("Search events") as HTMLInputElement).value).toBe("");
      expect(screen.getByRole("tab", { name: "All events" }).getAttribute("aria-selected")).toBe(
        "true",
      );
    });

    it("pin 125: a title and a category with markup appear literally and create no element", async () => {
      const title = "<img src=x onerror=alert(1)>";
      const { container } = await loaded([makeEvent({ title, categories: ["<b>bold</b>"] })]);
      expect(screen.getByRole("button", { name: title }).textContent).toBe(title);
      expect(cell(title, "Event title").textContent).toContain("<b>bold</b>");
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector("b")).toBeNull();
    });
  });

  describe("states", () => {
    it("shows a skeleton while the list loads", async () => {
      installApi({ [LIST]: () => new Promise<Response>(() => {}) });
      renderEvents();
      await communitiesLoaded();
      await settle();
      expect(screen.getByText("Loading events")).toBeTruthy();
    });

    it("shows the empty community with one Create event button", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderEvents();
      expect(await screen.findByText("No events yet")).toBeTruthy();
      expect(screen.getAllByRole("button", { name: "Create event" })).toHaveLength(1);
    });

    it("shows the load error and the retry works", async () => {
      const api = installApi({
        [LIST]: listQueue([() => json(500), () => json(200, listBody(threeRows()))]),
      });
      renderEvents();
      expect(await screen.findByText("Events could not be loaded")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("button", { name: "Parish Fete" })).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it("shows the offline message when there is no answer and keeps the filters", async () => {
      let online = true;
      const api = installApi({
        [LIST]: () => {
          if (!online) {
            throw new Error("network down");
          }
          return json(200, listBody(threeRows()));
        },
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      online = false;
      select("Status", "published");
      expect((await screen.findByRole("alert")).textContent).toContain(OFFLINE_TEXT);
      expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe("published");
      online = true;
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("button", { name: "Parish Fete" })).toBeTruthy();
      expect(api.bodies(LIST).at(-1)).toMatchObject({ status: "published" });
    });

    it("steps back to the last page when the page asked for has no rows left", async () => {
      const rows = threeRows();
      let total = 30;
      const api = installApi({
        [LIST]: (body) =>
          json(
            200,
            listBody(Number(body.page) === 2 && total === 25 ? [] : rows, {
              page: Number(body.page),
              total,
              stats: { total, upcoming: 0, draft: 0, completed: 0 },
            }),
          ),
      });
      renderEvents();
      await screen.findByText("Showing 1 to 25 of 30 events");
      total = 25;
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      expect(await screen.findByText("Showing 1 to 25 of 25 events")).toBeTruthy();
      expect(api.bodies(LIST).map((b) => b.page)).toEqual([1, 2, 1]);
    });
  });

  describe("View and Edit", () => {
    it("pin 123: View calls view once and not get, opens the event and shows the count it returned", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () => json(200, detailOf({ ...rows[0]!, views: 41 })),
      });
      const { router } = renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "View");
      expect(await screen.findByRole("heading", { name: "Parish Fete" })).toBeTruthy();
      expect(screen.getByText("Views").nextElementSibling?.textContent).toBe("41");
      expect(api.count(VIEW)).toBe(1);
      expect(api.count(GET)).toBe(0);
      expect(api.bodies(VIEW)[0]).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        id: rows[0]!.id,
      });
      // The event being viewed is in state, never in the address.
      expect(router.state.location.pathname).toBe("/engagement/events");
      expect(router.state.location.search).toBe("");
      expect(router.state.location.hash).toBe("");
      fireEvent.click(screen.getByRole("button", { name: "Back to Events" }));
      await waitFor(() => expect(document.activeElement).toBe(actions("Parish Fete")));
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 123: a click on the title opens the event through view", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [VIEW]: () => json(200, detailOf(rows[0]!)),
      });
      renderEvents();
      fireEvent.click(await screen.findByRole("button", { name: "Parish Fete" }));
      expect(await screen.findByRole("heading", { name: "Parish Fete" })).toBeTruthy();
      expect(api.count(VIEW)).toBe(1);
      expect(api.count(GET)).toBe(0);
    });

    it("pin 123: Edit loads the form through get, so no view is counted", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [GET]: () => json(200, detailOf(rows[0]!)),
        [VIEW]: () => json(200, detailOf(rows[0]!)),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Edit");
      await screen.findByDisplayValue("Parish Fete");
      expect(api.count(VIEW)).toBe(0);
      expect(api.count(GET)).toBe(1);
    });

    it("shows a banner when the event cannot be opened", async () => {
      const rows = threeRows();
      installApi({ [LIST]: () => json(200, listBody(rows)), [VIEW]: () => json(404) });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "View");
      expect((await screen.findByRole("alert")).textContent).toContain(
        "This event no longer exists.",
      );
      expect(screen.getByRole("button", { name: "Parish Fete" })).toBeTruthy();
    });

    it("pin 136: Edit loads with get, not view, and the save sends the version it read", async () => {
      const rows = threeRows();
      const detail = detailOf(rows[0]!, { updatedAt: "2026-03-01T09:08:07.000Z" });
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [GET]: () => json(200, detail),
        [UPDATE]: () => json(200, detail),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Edit");
      await screen.findByDisplayValue("Parish Fete");
      expect(api.count(GET)).toBe(1);
      expect(api.count(VIEW)).toBe(0);
      for (let step = 0; step < 5; step += 1) {
        fireEvent.click(screen.getByRole("button", { name: "Next" }));
      }
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
      expect(await screen.findByText("Event saved.")).toBeTruthy();
      expect(api.bodies(UPDATE)[0]).toMatchObject({
        id: rows[0]!.id,
        expectedUpdatedAt: "2026-03-01T09:08:07.000Z",
      });
      await waitFor(() => expect(document.activeElement).toBe(actions("Parish Fete")));
    });
  });

  describe("Export CSV", () => {
    it("pin 124: asks the export route with the current filters and tab and downloads its text", async () => {
      const { blobs, click } = stubDownload();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => csv('"Title"\r\n"From the server"\r\n'),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      fireEvent.click(screen.getByRole("tab", { name: "Upcoming" }));
      await settle();
      fireEvent.change(screen.getByLabelText("Search events"), { target: { value: "fete" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      await settle();
      select("Category", "Social");
      await settle();
      select("Status", "published");
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      expect(api.bodies(EXPORT)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          search: "fete",
          category: "Social",
          status: "published",
          lifecycle: "upcoming",
        },
      ]);
      expect(await readBlob(blobs[0]!)).toBe('"Title"\r\n"From the server"\r\n');
    });

    it("pin 118: a 422 too_many_rows shows the message and downloads nothing", async () => {
      const { click } = stubDownload();
      installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => json(422, { error: "too_many_rows" }),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      expect((await screen.findByRole("alert")).textContent).toContain(TOO_MANY_TEXT);
      expect(click).not.toHaveBeenCalled();
    });

    it("pin 122: the Export button stays focusable while busy and a second click sends nothing", async () => {
      stubDownload();
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [EXPORT]: () => gate.promise,
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      const button = screen.getByRole("button", { name: "Export CSV" });
      button.focus();
      fireEvent.click(button);
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.hasAttribute("disabled")).toBe(false);
      expect(document.activeElement).toBe(button);
      fireEvent.click(button);
      expect(api.count(EXPORT)).toBe(1);
      await act(async () => {
        gate.resolve(csv('"Title"\r\n'));
      });
      await settle();
      expect(button.getAttribute("aria-disabled")).not.toBe("true");
      expect(document.activeElement).toBe(button);
    });

    it("pin 117: an export that was overtaken by a community change downloads nothing", async () => {
      const { click } = stubDownload();
      const gate = deferred<Response>();
      installApi({ [LIST]: perCommunity(threeRows()), [EXPORT]: () => gate.promise });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        gate.resolve(csv('"Title"\r\n'));
      });
      await settle();
      expect(click).not.toHaveBeenCalled();
    });

    it("pin 117: an export whose text is read after a community change downloads nothing", async () => {
      const { click } = stubDownload();
      const text = deferred<string>();
      const answer = csv("");
      vi.spyOn(answer, "text").mockImplementation(() => text.promise);
      installApi({ [LIST]: perCommunity(threeRows()), [EXPORT]: () => answer });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
      await settle();
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        text.resolve('"Title"\r\n');
      });
      await settle();
      expect(click).not.toHaveBeenCalled();
    });
  });

  describe("Duplicate, Move to drafts and Delete", () => {
    it("pin 135: Duplicate asks first, Cancel sends nothing and focus returns to the row button", async () => {
      const { api } = await loaded();
      await chooseItem("Parish Fete", "Duplicate");
      const dialog = await screen.findByRole("dialog");
      expect(
        within(dialog).getByText("Are you sure you want to duplicate this event?"),
      ).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(actions("Parish Fete")));
      expect(api.count(DUPLICATE)).toBe(0);
    });

    it("pin 135: confirming Duplicate sends one request and opens the copy, shown as Draft", async () => {
      const rows = threeRows();
      const copy = detailOf({
        ...rows[0]!,
        id: "00000000-0000-4000-9000-000000000001",
        title: "Parish Fete (Copy)",
        status: "draft",
        lifecycle: null,
      });
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DUPLICATE]: () => json(200, copy),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Duplicate");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      const heading = await screen.findByRole("heading", { name: "Parish Fete (Copy)" });
      expect(screen.getByText("Draft")).toBeTruthy();
      expect(screen.getByText("Event duplicated.")).toBeTruthy();
      await waitFor(() => expect(document.activeElement).toBe(heading));
      expect(api.bodies(DUPLICATE)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), id: rows[0]!.id },
      ]);
    });

    it("pin 135: Move to drafts sends the version once and says so", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [UNPUBLISH]: () => json(200, detailOf({ ...rows[0]!, status: "draft" })),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Move to drafts");
      expect(await screen.findByText("Event moved to drafts.")).toBeTruthy();
      expect(api.bodies(UNPUBLISH)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: rows[0]!.id,
          expectedUpdatedAt: rows[0]!.updatedAt,
        },
      ]);
      await waitFor(() => expect(api.count(LIST)).toBe(2));
    });

    it("pin 118: a 409 stale on Move to drafts shows the stale message and reloads", async () => {
      const rows = threeRows();
      const api = installApi({
        [LIST]: () => json(200, listBody(rows)),
        [UNPUBLISH]: () => json(409, { error: "stale" }),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Move to drafts");
      expect((await screen.findByRole("alert")).textContent).toContain(STALE_TEXT);
      expect(screen.queryByText("Event moved to drafts.")).toBeNull();
      await waitFor(() => expect(api.count(LIST)).toBe(2));
      await waitFor(() => expect(document.activeElement).toBe(actions("Parish Fete")));
    });

    it("pin 118: a 403 and a 404 with JSON bodies are failures, never success", async () => {
      const rows = threeRows();
      let status = 403;
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [UNPUBLISH]: () => json(status, detailOf(rows[0]!)),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Move to drafts");
      expect((await screen.findByRole("alert")).textContent).toContain(
        "You do not have permission to do that.",
      );
      status = 404;
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Move to drafts");
      await waitFor(() =>
        expect(screen.getByRole("alert").textContent).toContain("This event no longer exists."),
      );
      expect(screen.queryByText("Event moved to drafts.")).toBeNull();
    });

    it.each([
      ["14 RSVPs", 14, " Its 14 RSVPs go with it."],
      ["one RSVP", 1, " Its 1 RSVP goes with it."],
      ["no RSVPs", 0, ""],
    ])("pin 135: the delete confirmation names %s", async (_name, rsvpTotal, goes) => {
      const { api } = await loaded([makeEvent({ title: "Parish Fete", rsvpTotal })]);
      await chooseItem("Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toMatch(
        /Delete this event\? It is hidden now and can be restored until \d{1,2} \w+ \d{4}\. Then it is deleted for good\./,
      );
      expect(dialog.textContent).toContain(`Then it is deleted for good.${goes}`);
      expect(dialog.textContent).toContain(`for good.${goes}Cancel`);
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(actions("Parish Fete")));
      expect(api.count(DELETE)).toBe(0);
    });

    it("pin 135: confirming Delete sends one request and the row goes", async () => {
      const rows = threeRows();
      let current = rows;
      const api = installApi({
        [LIST]: () => json(200, listBody(current)),
        [DELETE]: () => {
          current = rows.slice(1);
          return json(200, { deleted: 1 });
        },
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("Event deleted.")).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("button", { name: "Parish Fete" })).toBeNull());
      expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, id: rows[0]!.id }]);
    });

    it("pin 118: a refused delete keeps the dialog open with a message and the row stays", async () => {
      const rows = threeRows();
      installApi({
        [LIST]: () => json(200, listBody(rows)),
        [DELETE]: () => json(403, { deleted: 1 }),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(
        await within(dialog).findByText("You do not have permission to do that."),
      ).toBeTruthy();
      expect(screen.queryByText("Event deleted.")).toBeNull();
    });

    it("pin 120: a double click on the Delete confirm button sends one request", async () => {
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [DELETE]: () => gate.promise,
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      const confirm = within(dialog).getByRole("button", { name: "Delete" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(api.count(DELETE)).toBe(1);
    });

    it("pin 120: a double click on the Duplicate confirm button sends one request", async () => {
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [DUPLICATE]: () => gate.promise,
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Duplicate");
      const dialog = await screen.findByRole("dialog");
      const confirm = within(dialog).getByRole("button", { name: "Duplicate" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(api.count(DUPLICATE)).toBe(1);
    });

    it("pin 120: while a move to drafts is open the row menu offers no second one", async () => {
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody(threeRows())),
        [UNPUBLISH]: () => gate.promise,
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Move to drafts");
      await openMenu("Parish Fete");
      const again = screen.getByRole("menuitem", { name: "Move to drafts" });
      expect(again.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(again);
      expect(api.count(UNPUBLISH)).toBe(1);
    });
  });

  describe("focus after a row action", () => {
    it("pin 121: A1: Move to drafts puts focus on that row's Actions button once the list is back", async () => {
      // Both answers are held, as on a real network: the menu gives focus back to the row's button,
      // then the loading state takes that button away, and only then does the list come back.
      // Answered at once, React never shows the loading state and the button simply stays.
      const rows = threeRows();
      const write = deferred<Response>();
      const again = deferred<Response>();
      installApi({
        [LIST]: listQueue([() => json(200, listBody(rows)), () => again.promise]),
        [UNPUBLISH]: () => write.promise,
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      const before = actions("Parish Fete");
      await chooseItem("Parish Fete", "Move to drafts");
      await waitFor(() => expect(document.activeElement).toBe(before));

      await act(async () => {
        write.resolve(json(200, detailOf(rows[0]!)));
      });
      expect(await screen.findByText("Loading events")).toBeTruthy();
      expect(before.isConnected).toBe(false);
      expect(document.activeElement).toBe(document.body);

      await act(async () => {
        again.resolve(json(200, listBody(rows)));
      });
      await screen.findByRole("button", { name: "Parish Fete" });
      expect(actions("Parish Fete")).not.toBe(before);
      await waitFor(() => expect(document.activeElement).toBe(actions("Parish Fete")));
    });

    it("pin 121: A1: Delete puts focus on the list heading once the list is back", async () => {
      const rows = threeRows();
      let current = rows;
      installApi({
        [LIST]: () => json(200, listBody(current)),
        [DELETE]: () => {
          current = rows.slice(1);
          return json(200, { deleted: 1 });
        },
      });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "Delete");
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await screen.findByText("Event deleted.");
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Events" })),
      );
    });

    it("A1: the first load and a filter change leave focus where it is", async () => {
      await loaded();
      expect(document.activeElement).toBe(document.body);
      const status = screen.getByLabelText("Status");
      status.focus();
      fireEvent.change(status, { target: { value: "draft" } });
      await screen.findByRole("button", { name: "Parish Fete" });
      expect(document.activeElement).toBe(status);
    });
  });

  describe("stale responses", () => {
    // Each case holds an older request open, lets a newer one finish first, releases the older
    // one and checks that the screen still shows the newer answer.
    function oldResponse(rows: EventRow[]) {
      const response = json(200, listBody(rows));
      const read = vi.spyOn(response, "json");
      return { response, read };
    }
    const newer = () => json(200, listBody([makeEvent({ title: "New Answer" })]));

    it("pin 115: a list answer that arrives after a newer one is dropped, and its body is never read (after the await)", async () => {
      const older = oldResponse([makeEvent({ title: "Old Answer" })]);
      const gate = deferred<Response>();
      const api = installApi({ [LIST]: listQueue([() => gate.promise, newer]) });
      renderEvents();
      await communitiesLoaded();
      await settle();
      select("Status", "draft");
      expect(await screen.findByRole("button", { name: "New Answer" })).toBeTruthy();
      await act(async () => {
        gate.resolve(older.response);
      });
      await settle();
      expect(older.read).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Old Answer" })).toBeNull();
      expect(api.count(LIST)).toBe(2);
    });

    it("pin 115: a list answer whose body is read after a newer request started is dropped (after json)", async () => {
      const older = oldResponse([makeEvent({ title: "Old Answer" })]);
      const body = deferred<unknown>();
      older.read.mockImplementation(() => body.promise);
      const api = installApi({ [LIST]: listQueue([() => older.response, newer]) });
      renderEvents();
      await communitiesLoaded();
      await settle();
      expect(older.read).toHaveBeenCalledTimes(1);
      select("Status", "draft");
      expect(await screen.findByRole("button", { name: "New Answer" })).toBeTruthy();
      await act(async () => {
        body.resolve(listBody([makeEvent({ title: "Old Answer" })]));
      });
      await settle();
      expect(screen.queryByRole("button", { name: "Old Answer" })).toBeNull();
      expect(screen.getByRole("button", { name: "New Answer" })).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });

    it.each([
      ["a tab change", () => fireEvent.click(screen.getByRole("tab", { name: "Upcoming" }))],
      ["a filter change", () => select("Status", "published")],
    ])("pin 115: a filter request overtaken by %s shows the newer answer", async (_name, next) => {
      const gate = deferred<Response>();
      installApi({
        [LIST]: listQueue([
          () => json(200, listBody([makeEvent({ title: "Everything" })])),
          () => gate.promise,
          newer,
        ]),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Everything" });
      select("Status", "draft");
      next();
      expect(await screen.findByRole("button", { name: "New Answer" })).toBeTruthy();
      await act(async () => {
        gate.resolve(json(200, listBody([makeEvent({ title: "Old Answer" })])));
      });
      await settle();
      expect(screen.queryByRole("button", { name: "Old Answer" })).toBeNull();
      expect(screen.getByRole("button", { name: "New Answer" })).toBeTruthy();
    });

    it("pin 115: a page change overtaken by a filter change shows the filter's answer", async () => {
      const gate = deferred<Response>();
      installApi({
        [LIST]: listQueue([
          () => json(200, listBody([makeEvent({ title: "Page One" })], { total: 30 })),
          () => gate.promise,
          newer,
        ]),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Page One" });
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      // The filter is changed while page 2 is still loading.
      select("Status", "draft");
      expect(await screen.findByRole("button", { name: "New Answer" })).toBeTruthy();
      await act(async () => {
        gate.resolve(json(200, listBody([makeEvent({ title: "Old Answer" })], { page: 2 })));
      });
      await settle();
      expect(screen.queryByRole("button", { name: "Old Answer" })).toBeNull();
    });

    it("pin 115: a list answer for the community that was left is dropped after a community change", async () => {
      const gate = deferred<Response>();
      const older = oldResponse([makeEvent({ title: "Old Parish Event" })]);
      const api = installApi({
        [LIST]: (body) => (body.communitySlug === SLUG ? gate.promise : newer()),
      });
      renderEvents();
      await communitiesLoaded();
      await settle();
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "New Answer" });
      await act(async () => {
        gate.resolve(older.response);
      });
      await settle();
      expect(older.read).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Old Parish Event" })).toBeNull();
      expect(api.count(LIST)).toBe(2);
    });

    it("a community change starts again from page 1 with no filters, in one request", async () => {
      const { api } = await loaded();
      select("Status", "draft");
      await settle();
      chooseCommunity(OTHER_SLUG);
      await settle();
      expect(api.count(LIST)).toBe(3);
      expect(api.bodies(LIST).at(-1)).toEqual({
        communitySlug: OTHER_SLUG,
        timeZone: browserZone(),
        page: 1,
      });
    });

    it.each([
      ["Move to drafts", UNPUBLISH, "Event moved to drafts."],
      ["Duplicate", DUPLICATE, "Event duplicated."],
      ["Delete", DELETE, "Event deleted."],
    ])(
      "pin 116: a %s that finishes after a community change shows nothing and reloads nothing",
      async (item, route, message) => {
        const rows = threeRows();
        const gate = deferred<Response>();
        const answer = json(200, route === DELETE ? { deleted: 1 } : detailOf(rows[0]!));
        const api = installApi({ [LIST]: perCommunity(rows), [route]: () => gate.promise });
        renderEvents();
        await screen.findByRole("button", { name: "Parish Fete" });
        await chooseItem("Parish Fete", item);
        if (item !== "Move to drafts") {
          const dialog = await screen.findByRole("dialog");
          fireEvent.click(within(dialog).getByRole("button", { name: item }));
        }
        chooseCommunity(OTHER_SLUG);
        await screen.findByRole("button", { name: "Other Parish Event" });
        await act(async () => {
          gate.resolve(answer);
        });
        await settle();
        expect(screen.queryByText(message)).toBeNull();
        expect(screen.getByRole("button", { name: "Other Parish Event" })).toBeTruthy();
        expect(api.count(LIST)).toBe(2);
      },
    );

    it("a View that answers after a community change opens nothing", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      installApi({ [LIST]: perCommunity(rows), [VIEW]: () => gate.promise });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "View");
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        gate.resolve(json(200, detailOf(rows[0]!)));
      });
      await settle();
      expect(screen.queryByRole("heading", { name: "Parish Fete" })).toBeNull();
    });

    it("a View that answers after another screen was opened does not replace it", async () => {
      const rows = threeRows();
      const gate = deferred<Response>();
      installApi({ [LIST]: () => json(200, listBody(rows)), [VIEW]: () => gate.promise });
      renderEvents();
      await screen.findByRole("button", { name: "Parish Fete" });
      await chooseItem("Parish Fete", "View");
      fireEvent.click(screen.getByRole("button", { name: "Create event" }));
      await act(async () => {
        gate.resolve(json(200, detailOf(rows[0]!)));
      });
      await settle();
      expect(screen.getByLabelText("Event title")).toBeTruthy();
    });
  });

  describe("rendering", () => {
    it("pin 119: in StrictMode the screen shows one list and sends exactly one list request", async () => {
      const rows = threeRows();
      const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderEvents(manager, { strict: true });
      await screen.findByRole("button", { name: "Parish Fete" });
      await settle();
      expect(screen.getAllByRole("table")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: "Parish Fete" })).toHaveLength(1);
      expect(api.count(LIST)).toBe(1);
    });

    it("pin 127: axe finds nothing on the list, with the row menu open and in the dark theme", async () => {
      const { container } = await loaded();
      const closed = await axe.run(container);
      expect(closed.violations).toEqual([]);
      fireEvent.click(actions("Parish Fete"));
      await screen.findAllByRole("menuitem");
      // The menu is drawn outside the screen's own element; the page-level landmark rule does not
      // apply to a test page that has no shell around it.
      const pageRules = { rules: { region: { enabled: false } } };
      const open = await axe.run(document.body, pageRules);
      expect(open.violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      const dark = await axe.run(document.body, pageRules);
      expect(dark.violations).toEqual([]);
    });

    it("pin 127: every row menu button has its own accessible name", async () => {
      await loaded();
      expect(screen.getAllByRole("button", { name: /^Actions for \S/ })).toHaveLength(3);
      for (const title of ["Parish Fete", "Youth Night", "Working Bee"]) {
        expect(actions(title)).toBeTruthy();
      }
    });

    it.each([
      ["Duplicate", "Duplicate"],
      ["Delete", "Delete"],
    ])("pin 127: axe finds nothing on the %s confirmation", async (item) => {
      await loaded();
      await chooseItem("Parish Fete", item);
      const dialog = await screen.findByRole("dialog");
      const result = await axe.run(dialog, { rules: { region: { enabled: false } } });
      expect(result.violations).toEqual([]);
    });

    it("has no analytics SDK, no raw HTML and keeps ids out of the address in its source", () => {
      for (const file of ["events.tsx", "events-api.ts", "event-form.tsx"]) {
        const text = fs.readFileSync(path.resolve(__dirname, file), "utf-8");
        expect(text).not.toMatch(
          /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(/i,
        );
        expect(text).not.toContain("dangerouslySetInnerHTML");
      }
    });

    it("a viewer with events.manage and no people permission still loads the list", async () => {
      const { api } = await loaded(threeRows(), accessFor({ manage: true }));
      expect(api.count(LIST)).toBe(1);
    });
  });
});

describe("Opening from navigation state", () => {
  it("opens the event named in the state through view once, then clears the state with a replace", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf({ ...rows[0]!, views: 42 })),
    });
    const { router } = renderEvents(manager, { initialState: { open: rows[0]!.id } });
    expect(await screen.findByRole("heading", { name: "Parish Fete" })).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(1);
    expect(api.count(GET)).toBe(0);
    expect(api.bodies(VIEW)[0]).toEqual({
      communitySlug: SLUG,
      timeZone: browserZone(),
      id: rows[0]!.id,
    });
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.pathname).toBe("/engagement/events");
    expect(router.state.location.search).toBe("");
    expect(router.state.location.hash).toBe("");
  });

  it("starts a new event once from the state and clears it", async () => {
    const rows = threeRows();
    const api = installApi({ [LIST]: () => json(200, listBody(rows)) });
    const { router } = renderEvents(manager, { initialState: { create: true } });
    expect(await screen.findByLabelText("Event title")).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a record that has gone shows the screen's message and the list", async () => {
    const rows = threeRows();
    installApi({ [LIST]: () => json(200, listBody(rows)), [VIEW]: () => json(404) });
    const { router } = renderEvents(manager, { initialState: { open: rows[0]!.id } });
    expect((await screen.findByRole("alert")).textContent).toContain(
      "This event no longer exists.",
    );
    expect(screen.getByRole("button", { name: "Parish Fete" })).toBeTruthy();
    expect(router.state.location.state).toBeNull();
  });

  it("in StrictMode sends exactly one view request for an open", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    renderEvents(manager, { strict: true, initialState: { open: rows[0]!.id } });
    expect(await screen.findByRole("heading", { name: "Parish Fete" })).toBeTruthy();
    await settle();
    expect(api.count(VIEW)).toBe(1);
  });

  it("waits for the permissions to load before it opens anything", async () => {
    const rows = threeRows();
    const api = installApi({
      [LIST]: () => json(200, listBody(rows)),
      [VIEW]: () => json(200, detailOf(rows[0]!)),
    });
    const { router, setLoaded } = renderEvents(manager, {
      initialState: { open: rows[0]!.id },
      loaded: false,
    });
    await screen.findByRole("button", { name: "Parish Fete" });
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(router.state.location.state).toEqual({ open: rows[0]!.id });
    setLoaded(true);
    expect(await screen.findByRole("heading", { name: "Parish Fete" })).toBeTruthy();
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
    const { router, setLoaded } = renderEvents(manager, {
      initialState: { open: rows[0]!.id },
      loaded: false,
    });
    await screen.findByRole("button", { name: "Parish Fete" });
    chooseCommunity(OTHER_SLUG);
    await settle();
    setLoaded(true);
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("a person without events.manage makes no view request and the state is cleared", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderEvents(noAccess, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(api.count(LIST)).toBe(0);
    expect(screen.getByText("You do not have access to this page.")).toBeTruthy();
  });

  it("a person without events.manage gets no form from a create request", async () => {
    const api = installApi({});
    const { router } = renderEvents(noAccess, { initialState: { create: true } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    expect(api.calls).toEqual([]);
    expect(screen.queryByLabelText("Event title")).toBeNull();
  });

  it("an unentitled community makes no view request and the state is cleared", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderEvents(unentitledManager, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
    expect(screen.getByText(/Events is not included in your plan/)).toBeTruthy();
  });

  it("dash pin 24: a person without events.manage makes no view request", async () => {
    const rows = threeRows();
    const api = installApi({ [VIEW]: () => json(200, detailOf(rows[0]!)) });
    const { router } = renderEvents(noAccess, { initialState: { open: rows[0]!.id } });
    await waitFor(() => expect(router.state.location.state).toBeNull());
    await settle();
    expect(api.count(VIEW)).toBe(0);
  });
});
