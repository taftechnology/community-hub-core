import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { EventDetail, RsvpRow } from "./events-api";
import { chooseCommunity } from "./test-support/communities-list";
import {
  browserZone,
  cleanup,
  csv,
  deferred,
  detailOf,
  type Handler,
  installApi,
  json,
  LIST,
  listBody,
  makeEvent,
  makeRsvp,
  manager,
  OTHER_SLUG,
  renderEvents,
  reportBody,
  RSVPS_DELETE,
  RSVPS_EXPORT,
  RSVPS_LIST,
  SLUG,
} from "./test-support/events-harness";

function fete(extra: Partial<EventDetail> = {}): EventDetail {
  return detailOf(
    makeEvent({
      title: "Parish Fete",
      capacity: 120,
      startDate: "2026-03-08",
      endDate: "2026-03-09",
      ...extra,
    }),
  );
}

function rows(): RsvpRow[] {
  return [
    makeRsvp({
      name: "Sam Example",
      email: "sam@example.test",
      phone: "0491 570 156",
      appliedAt: "2026-03-08",
      status: "attending",
    }),
    makeRsvp({ name: "Jo Sample", email: null, phone: null, status: "maybe" }),
    makeRsvp({ kind: "removed", name: null, email: null, phone: null, status: "declined" }),
  ];
}

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const button = (name: string) => screen.getByRole("button", { name });
const cardValue = (label: string) =>
  screen.getByRole("group", { name: label }).querySelector('[data-slot="stat-card-value"]')!
    .textContent;

function rowOf(name: string): HTMLElement {
  const table = screen.getByRole("table", { name: "RSVPs" });
  const row = within(table).getByText(name).closest("[role=row]");
  return row as HTMLElement;
}

function cell(name: string, column: string): string | null {
  return rowOf(name).querySelector(`[data-label="${column}"]`)!.textContent;
}

function select(value: string) {
  fireEvent.change(screen.getByLabelText("Status"), { target: { value } });
}

function type(value: string) {
  fireEvent.change(screen.getByLabelText("Search RSVPs"), { target: { value } });
}

/** Answers call by call, in order. A call after the queue is empty fails the test. */
function queueOf(answers: (() => Response | Promise<Response>)[]): Handler {
  const queue = [...answers];
  return () => {
    const next = queue.shift();
    if (next === undefined) {
      throw new Error("an unexpected extra request");
    }
    return next();
  };
}

/** Opens the RSVP report from the list, the way a person does. */
async function openReport(
  event: EventDetail,
  handlers: Record<string, Handler>,
  options: { strict?: boolean } = {},
) {
  const api = installApi({
    [LIST]: (body) =>
      json(
        200,
        listBody(
          body.communitySlug === SLUG ? [event] : [makeEvent({ title: "Other Parish Event" })],
        ),
      ),
    ...handlers,
  });
  const view = renderEvents(manager, options);
  fireEvent.click(
    await screen.findByRole(
      "button",
      { name: `RSVP report for ${event.title}` },
      { timeout: 5000 },
    ),
  );
  await screen.findByRole("heading", { name: "RSVP Report" });
  return { api, ...view };
}

/** The report with these rows, once they are on the screen. */
async function loaded(
  list: RsvpRow[] = rows(),
  handlers: Record<string, Handler> = {},
  event: EventDetail = fete(),
) {
  const opened = await openReport(event, {
    [RSVPS_LIST]: () => json(200, reportBody(event, list)),
    ...handlers,
  });
  await screen.findByRole("table", { name: "RSVPs" });
  return { ...opened, event, list };
}

async function openMenu(name: string) {
  fireEvent.click(button(`Actions for ${name}`));
  return screen.findAllByRole("menuitem");
}

async function askDelete(name: string) {
  await openMenu(name);
  fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
  return screen.findByRole("dialog");
}

async function confirmDelete(name: string) {
  const dialog = await askDelete(name);
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  return dialog;
}

function stubDownload() {
  const blobs: Blob[] = [];
  const names: string[] = [];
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
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    names.push(this.download);
  });
  return { blobs, names, click };
}

describe("RSVP report", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  describe("numbers and chart", () => {
    it("shows the event's title and dates and the six cards with the server's numbers", async () => {
      const event = fete();
      const { api } = await loaded(
        rows(),
        {
          [RSVPS_LIST]: () =>
            json(
              200,
              reportBody(event, rows(), {
                total: 1234,
                stats: {
                  total: 1234,
                  attending: 1000,
                  pending: 200,
                  maybe: 30,
                  declined: 4,
                  seatsLeft: 7,
                },
              }),
            ),
        },
        event,
      );
      expect(screen.getByRole("heading", { name: "Parish Fete" })).toBeTruthy();
      expect(screen.getByText("8 Mar 2026 to 9 Mar 2026")).toBeTruthy();
      expect(cardValue("Total RSVPs")).toBe("1,234");
      expect(cardValue("Attending")).toBe("1,000");
      expect(cardValue("Pending")).toBe("200");
      expect(cardValue("Maybe")).toBe("30");
      expect(cardValue("Declined")).toBe("4");
      expect(cardValue("Seats left")).toBe("7");
      expect(api.bodies(RSVPS_LIST)).toEqual([
        { communitySlug: SLUG, timeZone: browserZone(), eventId: event.id, page: 1 },
      ]);
    });

    it("pin 138: Seats left is the server's number, not one worked out in the browser", async () => {
      const event = fete();
      await loaded(
        rows(),
        {
          [RSVPS_LIST]: () => json(200, reportBody(event, rows(), { stats: { seatsLeft: 90 } })),
        },
        event,
      );
      expect(cardValue("Seats left")).toBe("90");
    });

    it.each([
      ["no capacity", null, "Unlimited"],
      ["a number below zero", -2, "0"],
      ["a full event", 0, "0"],
    ])("Seats left with %s reads %s", async (_name, seatsLeft, shown) => {
      const event = fete();
      await loaded(
        rows(),
        {
          [RSVPS_LIST]: () => json(200, reportBody(event, rows(), { stats: { seatsLeft } })),
        },
        event,
      );
      expect(cardValue("Seats left")).toBe(shown);
    });

    it("draws the chart with the four counts, a legend and a text alternative", async () => {
      const event = fete();
      await loaded(
        rows(),
        {
          [RSVPS_LIST]: () =>
            json(
              200,
              reportBody(event, rows(), {
                stats: { attending: 4, pending: 2, maybe: 1, declined: 0 },
              }),
            ),
        },
        event,
      );
      const chart = screen.getByRole("img", {
        name: "Attending 4, Pending 2, Maybe 1, Declined 0",
      });
      const figure = chart.closest("figure")!;
      expect(within(figure).getByText("RSVP status distribution")).toBeTruthy();
      expect(
        within(figure)
          .getAllByRole("listitem")
          .map((item) => item.textContent),
      ).toEqual(["Attending4", "Pending2", "Maybe1", "Declined0"]);
    });

    it('says "No RSVP data" and "No RSVPs yet" when there are none', async () => {
      const event = fete();
      await openReport(event, { [RSVPS_LIST]: () => json(200, reportBody(event, [])) });
      expect(await screen.findByText("No RSVP data")).toBeTruthy();
      expect(screen.getByText("No RSVPs yet")).toBeTruthy();
      expect(button("Export report").getAttribute("aria-disabled")).toBe("true");
    });
  });

  describe("table", () => {
    it('pin 126r: dates read "8 Mar 2026" and a value never recorded reads "None"', async () => {
      await loaded();
      expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
        "Name",
        "Date applied",
        "Phone",
        "Email",
        "RSVP status",
        "Action",
      ]);
      expect(cell("Sam Example", "Date applied")).toBe("8 Mar 2026");
      expect(cell("Sam Example", "Phone")).toBe("0491 570 156");
      expect(cell("Sam Example", "Email")).toBe("sam@example.test");
      expect(cell("Sam Example", "RSVP status")).toBe("Attending");
      expect(cell("Jo Sample", "Phone")).toBe("None");
      expect(cell("Jo Sample", "Email")).toBe("None");
      expect(cell("Jo Sample", "RSVP status")).toBe("Maybe");
      expect(cell("Removed contact", "Phone")).toBe("None");
      expect(cell("Removed contact", "Email")).toBe("None");
      expect(cell("Removed contact", "RSVP status")).toBe("Declined");
    });

    it("says nothing about minors and shows no restricted marker", async () => {
      const { container } = await loaded();
      expect(container.textContent).not.toMatch(/minor|child|restricted/i);
      expect(container.querySelector('[data-slot="restricted-value"]')).toBeNull();
    });

    it("pin 125r: names, emails and phones with markup render as text", async () => {
      const hostile = "<img src=x onerror=alert(1)>";
      await loaded([makeRsvp({ name: hostile, email: `<b>mail</b>`, phone: "<i>1</i>" })]);
      expect(cell(hostile, "Email")).toBe("<b>mail</b>");
      expect(cell(hostile, "Phone")).toBe("<i>1</i>");
      expect(document.querySelector("img, b, i")).toBeNull();
    });
  });

  describe("filters, search and pages", () => {
    it("pin 124r: the status and the search are sent to the server and nothing is filtered here", async () => {
      const event = fete();
      const list = rows();
      const { api } = await loaded(list, {}, event);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      select("maybe");
      await settle();
      type("  sam ");
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      await settle();
      expect(api.bodies(RSVPS_LIST).at(-1)).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        eventId: event.id,
        status: "maybe",
        search: "sam",
        page: 1,
      });
      // The server answered with every row, so every row is shown.
      expect(screen.getAllByRole("row")).toHaveLength(list.length + 1);
    });

    it("pin 143: typing sends one request 300 ms after the last keystroke", async () => {
      const { api } = await loaded();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      for (const value of ["s", "sa", "sam"]) {
        type(value);
        await act(async () => {
          vi.advanceTimersByTime(200);
        });
      }
      expect(api.count(RSVPS_LIST)).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(99);
      });
      expect(api.count(RSVPS_LIST)).toBe(1);
      await act(async () => {
        vi.advanceTimersByTime(1);
      });
      await settle();
      expect(api.count(RSVPS_LIST)).toBe(2);
      expect(api.bodies(RSVPS_LIST)[1]!.search).toBe("sam");
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(api.count(RSVPS_LIST)).toBe(2);
    });

    it("pages on the server, returns to page 1 on a new filter and reads All as no status", async () => {
      const event = fete();
      const list = [makeRsvp({ name: "Sam Example" })];
      const { api } = await loaded(
        list,
        {
          [RSVPS_LIST]: (body) =>
            json(200, reportBody(event, list, { page: body.page as number, total: 61 })),
        },
        event,
      );
      expect(screen.getByText("Showing 1 to 50 of 61 RSVPs")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
      fireEvent.click(button("Next page"));
      expect(await screen.findByText("Showing 51 to 61 of 61 RSVPs")).toBeTruthy();
      expect(api.bodies(RSVPS_LIST)[1]!.page).toBe(2);
      expect(button("Previous page")).toBeTruthy();
      select("pending");
      await screen.findByText("Showing 1 to 50 of 61 RSVPs");
      expect(api.bodies(RSVPS_LIST)[2]).toMatchObject({ status: "pending", page: 1 });
      select("");
      await settle();
      expect(api.bodies(RSVPS_LIST)[3]).not.toHaveProperty("status");
    });

    it("a page past the end goes to the last page", async () => {
      const event = fete();
      const list = [makeRsvp({ name: "Sam Example" })];
      const { api } = await openReport(event, {
        [RSVPS_LIST]: queueOf([
          () => json(200, reportBody(event, list, { total: 51 })),
          () => json(200, reportBody(event, [], { page: 2, total: 50 })),
          () => json(200, reportBody(event, list, { total: 50 })),
        ]),
      });
      fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
      expect(await screen.findByText("Showing 1 to 50 of 50 RSVPs")).toBeTruthy();
      expect(api.bodies(RSVPS_LIST).map((body) => body.page)).toEqual([1, 2, 1]);
    });

    it("offers Clear filters when nothing matches", async () => {
      const event = fete();
      const { api } = await loaded(
        rows(),
        {
          [RSVPS_LIST]: (body) =>
            json(200, reportBody(event, body.status === undefined ? rows() : [])),
        },
        event,
      );
      select("pending");
      expect(await screen.findByText("No RSVPs match these filters")).toBeTruthy();
      fireEvent.click(button("Clear filters"));
      await screen.findByRole("table", { name: "RSVPs" });
      expect(api.bodies(RSVPS_LIST)[2]).not.toHaveProperty("status");
    });
  });

  describe("states", () => {
    it("shows loading, then an error with a Retry that works", async () => {
      const event = fete();
      const gate = deferred<Response>();
      await openReport(event, {
        [RSVPS_LIST]: queueOf([() => gate.promise, () => json(200, reportBody(event, rows()))]),
      });
      expect(screen.getByText("Loading RSVPs")).toBeTruthy();
      await act(async () => {
        gate.resolve(json(500));
      });
      expect(await screen.findByText("RSVPs could not be loaded")).toBeTruthy();
      fireEvent.click(button("Retry"));
      expect(await screen.findByRole("table", { name: "RSVPs" })).toBeTruthy();
    });

    it.each([
      [404, "This event no longer exists."],
      [403, "You do not have permission to do that."],
    ])("a %i on the report says so", async (status, message) => {
      await openReport(fete(), { [RSVPS_LIST]: () => json(status, { error: "x" }) });
      expect(await screen.findByText(message)).toBeTruthy();
      expect(screen.queryByRole("table")).toBeNull();
    });

    it("an answer that never arrives reads as offline", async () => {
      await openReport(fete(), {
        [RSVPS_LIST]: () => {
          throw new TypeError("offline");
        },
      });
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
    });

    it("Back to Events returns to the row in the list", async () => {
      await loaded();
      fireEvent.click(button("Back to Events"));
      await waitFor(() => expect(document.activeElement).toBe(button("Actions for Parish Fete")));
    });
  });

  describe("stale responses", () => {
    function older(event: EventDetail) {
      const response = json(200, reportBody(event, [makeRsvp({ name: "Old Answer" })]));
      return { response, read: vi.spyOn(response, "json") };
    }
    const newer = (event: EventDetail) => () =>
      json(200, reportBody(event, [makeRsvp({ name: "New Answer" })]));

    it("pin 137: a report answer overtaken by a newer filter is dropped and never read", async () => {
      const event = fete();
      const held = older(event);
      const gate = deferred<Response>();
      await openReport(event, {
        [RSVPS_LIST]: queueOf([() => gate.promise, newer(event)]),
      });
      select("maybe");
      expect(await screen.findByText("New Answer")).toBeTruthy();
      await act(async () => {
        gate.resolve(held.response);
      });
      await settle();
      expect(held.read).not.toHaveBeenCalled();
      expect(screen.queryByText("Old Answer")).toBeNull();
      expect(screen.getByText("New Answer")).toBeTruthy();
    });

    it("a report answer whose body is read after a newer search started is dropped", async () => {
      const event = fete();
      const body = deferred<unknown>();
      const slow = json(200, {});
      vi.spyOn(slow, "json").mockImplementation(() => body.promise);
      await openReport(event, { [RSVPS_LIST]: queueOf([() => slow, newer(event)]) });
      await settle();
      select("maybe");
      expect(await screen.findByText("New Answer")).toBeTruthy();
      await act(async () => {
        body.resolve(reportBody(event, [makeRsvp({ name: "Old Answer" })]));
      });
      await settle();
      expect(screen.queryByText("Old Answer")).toBeNull();
    });

    it("a page that answers after a newer filter is dropped and never read", async () => {
      const event = fete();
      const gate = deferred<Response>();
      const held = older(event);
      const first = () =>
        json(200, reportBody(event, [makeRsvp({ name: "First Page" })], { total: 61 }));
      await openReport(event, {
        [RSVPS_LIST]: queueOf([first, () => gate.promise, newer(event)]),
      });
      fireEvent.click(await screen.findByRole("button", { name: "Next page" }));
      await settle();
      select("maybe");
      expect(await screen.findByText("New Answer")).toBeTruthy();
      await act(async () => {
        gate.resolve(held.response);
      });
      await settle();
      expect(held.read).not.toHaveBeenCalled();
      expect(screen.queryByText("Old Answer")).toBeNull();
    });

    it("a report answer that arrives after a community change is never read", async () => {
      const event = fete();
      const held = older(event);
      const gate = deferred<Response>();
      await openReport(event, { [RSVPS_LIST]: () => gate.promise });
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        gate.resolve(held.response);
      });
      await settle();
      expect(held.read).not.toHaveBeenCalled();
    });
  });

  describe("Export report", () => {
    it("pin 124r: asks the export route with the current filters and downloads its text", async () => {
      const { blobs, names } = stubDownload();
      const event = fete();
      const { api } = await loaded(
        rows(),
        {
          [RSVPS_EXPORT]: () => csv('"Name Applicant"\r\n'),
        },
        event,
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      select("maybe");
      type("sam");
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      await settle();
      vi.useRealTimers();
      await screen.findByRole("table", { name: "RSVPs" });
      fireEvent.click(button("Export report"));
      await waitFor(() => expect(names).toEqual(["rsvps.csv"]));
      expect(blobs).toHaveLength(1);
      expect(api.bodies(RSVPS_EXPORT)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          eventId: event.id,
          status: "maybe",
          search: "sam",
        },
      ]);
    });

    it("pin 122r: the Export button stays focusable while busy and a second click sends nothing", async () => {
      stubDownload();
      const gate = deferred<Response>();
      const { api } = await loaded(rows(), { [RSVPS_EXPORT]: () => gate.promise });
      const exportButton = button("Export report");
      exportButton.focus();
      fireEvent.click(exportButton);
      expect(exportButton.getAttribute("aria-disabled")).toBe("true");
      expect(exportButton.hasAttribute("disabled")).toBe(false);
      expect(document.activeElement).toBe(exportButton);
      fireEvent.click(exportButton);
      expect(api.count(RSVPS_EXPORT)).toBe(1);
      await act(async () => {
        gate.resolve(csv('"Name Applicant"\r\n'));
      });
      await settle();
      expect(exportButton.getAttribute("aria-disabled")).not.toBe("true");
      expect(document.activeElement).toBe(exportButton);
    });

    it("a failed export shows a banner and downloads nothing", async () => {
      const { click } = stubDownload();
      await loaded(rows(), { [RSVPS_EXPORT]: () => json(500, { error: "x" }) });
      fireEvent.click(button("Export report"));
      expect((await screen.findByRole("alert")).textContent).toContain(
        "The RSVPs could not be exported. Try again.",
      );
      expect(click).not.toHaveBeenCalled();
    });

    it("pin 117r: an export that finishes after a community change downloads nothing", async () => {
      const { click } = stubDownload();
      const gate = deferred<Response>();
      await loaded(rows(), { [RSVPS_EXPORT]: () => gate.promise });
      fireEvent.click(button("Export report"));
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        gate.resolve(csv('"Name Applicant"\r\n'));
      });
      await settle();
      expect(click).not.toHaveBeenCalled();
    });
  });

  describe("delete an RSVP", () => {
    it("asks first; Cancel sends nothing and focus returns to the row button", async () => {
      const { api } = await loaded();
      const dialog = await askDelete("Sam Example");
      expect(
        within(dialog).getByText("Delete this RSVP? This action cannot be undone."),
      ).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(button("Actions for Sam Example")));
      expect(api.count(RSVPS_DELETE)).toBe(0);
    });

    it("the row menu offers Delete and nothing else", async () => {
      await loaded();
      const items = await openMenu("Sam Example");
      expect(items.map((item) => item.textContent)).toEqual(["Delete"]);
    });

    it("pin 141: A1: confirming sends one request, the row goes and focus lands on the heading", async () => {
      const event = fete();
      const list = rows();
      const gate = deferred<Response>();
      const again = deferred<Response>();
      const { api } = await loaded(
        list,
        {
          [RSVPS_LIST]: queueOf([() => json(200, reportBody(event, list)), () => again.promise]),
          [RSVPS_DELETE]: () => gate.promise,
        },
        event,
      );
      // A real click or key press leaves focus on the row's button; `fireEvent.click` does not.
      // Without this the dialog would hand focus back to the heading by itself.
      const trigger = button("Actions for Sam Example");
      trigger.focus();
      const dialog = await confirmDelete("Sam Example");
      await act(async () => {
        gate.resolve(json(200, { deleted: 1 }));
      });
      expect(await screen.findByText("RSVP deleted.")).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await settle();
      expect(screen.getByText("Loading RSVPs")).toBeTruthy();
      expect(trigger.isConnected).toBe(false);
      expect(dialog.contains(document.activeElement)).toBe(false);
      await act(async () => {
        again.resolve(json(200, reportBody(event, list.slice(1))));
      });
      await screen.findByRole("table", { name: "RSVPs" });
      expect(screen.queryByText("Sam Example")).toBeNull();
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Parish Fete" })),
      );
      expect(api.bodies(RSVPS_DELETE)).toEqual([
        { communitySlug: SLUG, eventId: event.id, rsvpId: list[0]!.id },
      ]);
    });

    it("pin 121r: A1: a row that is still listed gets focus back on its Actions button", async () => {
      const event = fete();
      const list = rows();
      const again = deferred<Response>();
      await loaded(
        list,
        {
          [RSVPS_LIST]: queueOf([() => json(200, reportBody(event, list)), () => again.promise]),
          [RSVPS_DELETE]: () => json(200, { deleted: 1 }),
        },
        event,
      );
      await confirmDelete("Sam Example");
      await screen.findByText("Loading RSVPs");
      await act(async () => {
        again.resolve(json(200, reportBody(event, list)));
      });
      await waitFor(() => expect(document.activeElement).toBe(button("Actions for Sam Example")));
    });

    it("pin 120r: a double click on the Delete confirm button sends one request", async () => {
      const gate = deferred<Response>();
      const { api } = await loaded(rows(), { [RSVPS_DELETE]: () => gate.promise });
      const dialog = await askDelete("Sam Example");
      const confirm = within(dialog).getByRole("button", { name: "Delete" });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      expect(api.count(RSVPS_DELETE)).toBe(1);
    });

    it("pin 118r: a refused delete with a success-shaped body keeps the dialog and the row", async () => {
      const { api } = await loaded(rows(), {
        [RSVPS_DELETE]: () => json(403, { deleted: 1 }),
      });
      const dialog = await confirmDelete("Sam Example");
      expect(
        await within(dialog).findByText("You do not have permission to do that."),
      ).toBeTruthy();
      await settle();
      expect(screen.queryByText("RSVP deleted.")).toBeNull();
      expect(api.count(RSVPS_DELETE)).toBe(1);
    });

    it("a 404 says the RSVP is gone and reads the report again", async () => {
      const { api } = await loaded(rows(), { [RSVPS_DELETE]: () => json(404) });
      const dialog = await confirmDelete("Sam Example");
      expect(await within(dialog).findByText("This RSVP no longer exists.")).toBeTruthy();
      await waitFor(() => expect(api.count(RSVPS_LIST)).toBe(2));
    });

    it("pin 116r: a delete that answers after a community change is dropped and never read", async () => {
      const gate = deferred<Response>();
      const answer = json(200, { deleted: 1 });
      const read = vi.spyOn(answer, "json");
      const { api } = await loaded(rows(), { [RSVPS_DELETE]: () => gate.promise });
      await confirmDelete("Sam Example");
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        gate.resolve(answer);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByText("RSVP deleted.")).toBeNull();
      expect(api.count(RSVPS_LIST)).toBe(1);
    });
  });

  describe("rendering", () => {
    it("pin 119r: in StrictMode the report sends exactly one request", async () => {
      const event = fete();
      const { api } = await openReport(
        event,
        { [RSVPS_LIST]: () => json(200, reportBody(event, rows())) },
        { strict: true },
      );
      await screen.findByRole("table", { name: "RSVPs" });
      await settle();
      expect(screen.getAllByRole("table")).toHaveLength(1);
      expect(api.count(RSVPS_LIST)).toBe(1);
    });

    it("pin 127r: axe finds nothing on the report and every control has its label", async () => {
      const { container } = await loaded();
      expect(screen.getByLabelText("Status")).toBeTruthy();
      expect(screen.getByLabelText("Search RSVPs")).toBeTruthy();
      expect((await axe.run(container)).violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      expect((await axe.run(container)).violations).toEqual([]);
    });

    it("pin 142: axe finds nothing on the report, with a row menu button named for its contact", async () => {
      const { container } = await loaded();
      expect((await axe.run(container)).violations).toEqual([]);
      expect(screen.getAllByRole("button", { name: /^Actions for \S/ })).toHaveLength(3);
    });

    it("pin 70a: a Website tag with real text shows on public rows only", async () => {
      await loaded([
        makeRsvp({ name: "Web Guest", source: "public" }),
        makeRsvp({ name: "Staff Added", source: "staff" }),
        makeRsvp({ name: "Second Web", source: "public", status: "declined" }),
      ]);
      expect(cell("Web Guest", "RSVP status")).toBe("AttendingWebsite");
      expect(cell("Second Web", "RSVP status")).toBe("DeclinedWebsite");
      expect(cell("Staff Added", "RSVP status")).toBe("Attending");
      expect(within(rowOf("Web Guest")).getByText("Website")).toBeTruthy();
      expect(screen.getAllByText("Website")).toHaveLength(2);
    });

    it("pin 70a: the tag is the neutral badge, beside the status and not instead of it", async () => {
      await loaded([
        makeRsvp({ name: "Web Guest", source: "public", status: "pending" }),
        makeRsvp({ name: "Quiet Guest", status: "declined" }),
      ]);
      const tag = within(rowOf("Web Guest")).getByText("Website");
      const neutral = within(rowOf("Quiet Guest")).getByText("Declined");
      expect(tag.className).toBe(neutral.className);
      expect(within(rowOf("Web Guest")).getByText("Pending").className).not.toBe(tag.className);
    });

    it("an App tag shows on member rows only, and a member row does not break the list", async () => {
      await loaded([
        makeRsvp({ name: "App Guest", source: "member" }),
        makeRsvp({ name: "Web Guest", source: "public" }),
        makeRsvp({ name: "Staff Added", source: "staff" }),
        makeRsvp({ name: "Quiet Guest", status: "declined" }),
      ]);
      expect(cell("App Guest", "RSVP status")).toBe("AttendingApp");
      expect(cell("Web Guest", "RSVP status")).toBe("AttendingWebsite");
      expect(cell("Staff Added", "RSVP status")).toBe("Attending");
      expect(within(rowOf("App Guest")).queryByText("Website")).toBeNull();
      expect(within(rowOf("Web Guest")).queryByText("App")).toBeNull();
      expect(screen.getAllByText("App")).toHaveLength(1);
      const tag = within(rowOf("App Guest")).getByText("App");
      const neutral = within(rowOf("Quiet Guest")).getByText("Declined");
      expect(tag.className).toBe(neutral.className);
    });

    it("an App guest tag shows on app_guest rows only, with real text and the neutral badge", async () => {
      await loaded([
        makeRsvp({ name: "Guest Row", source: "app_guest" }),
        makeRsvp({ name: "App Guest", source: "member" }),
        makeRsvp({ name: "Web Guest", source: "public" }),
        makeRsvp({ name: "Staff Added", source: "staff" }),
        makeRsvp({ name: "Quiet Guest", status: "declined" }),
      ]);
      expect(cell("Guest Row", "RSVP status")).toBe("AttendingApp guest");
      expect(cell("App Guest", "RSVP status")).toBe("AttendingApp");
      expect(cell("Web Guest", "RSVP status")).toBe("AttendingWebsite");
      expect(cell("Staff Added", "RSVP status")).toBe("Attending");
      expect(screen.getAllByText("App guest")).toHaveLength(1);
      expect(screen.getAllByText("App")).toHaveLength(1);
      const tag = within(rowOf("Guest Row")).getByText("App guest");
      const neutral = within(rowOf("Quiet Guest")).getByText("Declined");
      expect(tag.className).toBe(neutral.className);
    });

    it("pin 142: axe finds nothing on the report with an app row, in both themes", async () => {
      const { container } = await loaded([
        makeRsvp({ name: "App Guest", source: "member" }),
        makeRsvp({ name: "Staff Added" }),
      ]);
      expect(screen.getByText("App")).toBeTruthy();
      expect((await axe.run(container)).violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      expect((await axe.run(container)).violations).toEqual([]);
    });

    it("pin 142: axe finds nothing on the report with a public row, in both themes", async () => {
      const { container } = await loaded([
        makeRsvp({ name: "Web Guest", source: "public" }),
        makeRsvp({ name: "Staff Added" }),
      ]);
      expect(screen.getByText("Website")).toBeTruthy();
      expect((await axe.run(container)).violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      expect((await axe.run(container)).violations).toEqual([]);
    });

    it("pin 142: axe finds nothing on the delete dialog", async () => {
      await loaded();
      const dialog = await askDelete("Sam Example");
      const result = await axe.run(dialog, { rules: { region: { enabled: false } } });
      expect(result.violations).toEqual([]);
    });
  });
});
