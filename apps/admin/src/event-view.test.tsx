import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EventDetail } from "./events-api";
import { beginSupportSession } from "./support-session";
import { chooseCommunity } from "./test-support/communities-list";
import {
  browserZone,
  cleanup,
  contentEditor,
  deferred,
  DELETE,
  detailOf,
  DUPLICATE,
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeEvent,
  manager,
  OTHER_SLUG,
  renderEvents,
  reportBody,
  RSVPS_LIST,
  SLUG,
  UNPUBLISH,
  UPDATE,
  VIEW,
  withoutDirectory,
} from "./test-support/events-harness";

const STALE_TEXT = "This event was changed by someone else. Reload to see the latest.";

function fete(extra: Partial<EventDetail> = {}): EventDetail {
  return detailOf(
    makeEvent({
      title: "Parish Fete",
      categories: ["Social", "Fundraising"],
      locationType: "hybrid",
      onlinePlatform: "Zoom",
      capacity: 120,
      seatsTaken: 12,
      rsvpTotal: 14,
      views: 7,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-03T12:00:00.000Z",
    }),
    {
      meetingLink: "https://example.org/meet/fete",
      externalTicketingUrl: "https://example.org/tickets",
      videoUrl: "https://example.org/video",
      publishAt: "2026-03-02T12:00:00.000Z",
      ...extra,
    },
  );
}

const otherList = () => json(200, listBody([makeEvent({ title: "Other Parish Event" })]));

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const heading = (name: string) => screen.getByRole("heading", { name });
const button = (name: string) => screen.getByRole("button", { name });

/** The value shown beside a term of the event's details. */
function detail(term: string): HTMLElement {
  const dt = Array.from(document.querySelectorAll("dt")).find((el) => el.textContent === term);
  const value = dt?.nextElementSibling;
  if (!(value instanceof HTMLElement)) {
    throw new Error(`no detail called ${term}`);
  }
  return value;
}

/** Opens the event page from the list, the way a person does. */
async function openPage(
  event: EventDetail,
  handlers: Record<string, Parameters<typeof installApi>[0][string]> = {},
  who = manager,
  options: { strict?: boolean } = {},
) {
  const api = installApi({
    [LIST]: (body) => (body.communitySlug === SLUG ? json(200, listBody([event])) : otherList()),
    [VIEW]: () => json(200, event),
    ...handlers,
  });
  const view = renderEvents(who, options);
  fireEvent.click(await screen.findByRole("button", { name: event.title }));
  await screen.findByRole("heading", { name: event.title });
  return { api, ...view };
}

async function openDialog(name: "Duplicate" | "Delete") {
  button(name).focus();
  fireEvent.click(button(name));
  return screen.findByRole("dialog");
}

describe("Event page", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  describe("fields", () => {
    it("shows every field of the event, with views, seats taken and the RSVP total", async () => {
      await openPage(fete());
      expect(heading("Parish Fete")).toBeTruthy();
      expect(screen.getByText("Upcoming")).toBeTruthy();
      expect(detail("Description").textContent).toBe("Join our parish gathering in the hall.");
      expect(detail("Categories").textContent).toBe("Social, Fundraising");
      expect(detail("Tags").textContent).toBe("Parish, Family");
      expect(detail("Date").textContent).toBe("8 Mar 2026");
      expect(detail("Time").textContent).toBe("11:30 am to 2:30 pm");
      expect(detail("Location type").textContent).toBe("Hybrid");
      expect(detail("Address").textContent).toBe("12 Church St");
      expect(detail("City").textContent).toBe("Sydney");
      expect(detail("State").textContent).toBe("NSW");
      expect(detail("Postcode").textContent).toBe("2000");
      expect(detail("Online platform").textContent).toBe("Zoom");
      expect(detail("Meeting link").textContent).toBe("https://example.org/meet/fete");
      expect(detail("Capacity").textContent).toBe("120");
      expect(detail("Seats taken").textContent).toBe("12");
      expect(detail("Total RSVPs").textContent).toBe("14");
      expect(detail("Require RSVP").textContent).toBe("Yes");
      expect(detail("External ticketing link").textContent).toBe("https://example.org/tickets");
      expect(detail("Video link").textContent).toBe("https://example.org/video");
      expect(detail("Publish time").textContent).toMatch(/^2 Mar 2026, \d{1,2}:\d{2} (am|pm)$/);
      expect(detail("Views").textContent).toBe("7");
      expect(detail("Organiser").textContent).toBe("Sam Example");
      expect(detail("Created").textContent).toMatch(/^1 Mar 2026, \d{1,2}:\d{2} (am|pm)$/);
      expect(detail("Updated").textContent).toMatch(/^3 Mar 2026, \d{1,2}:\d{2} (am|pm)$/);
    });

    it("shows only the location fields the location type uses", async () => {
      await openPage(
        fete({ locationType: "online", address: null, city: null, state: null, postcode: null }),
      );
      expect(detail("Online platform").textContent).toBe("Zoom");
      expect(() => detail("Address")).toThrow();
      expect(() => detail("Postcode")).toThrow();
    });

    it('pin 126r: dates read "8 Mar 2026", times "11:30 am" and a missing value reads "None"', async () => {
      const draft = detailOf(
        makeEvent({
          title: "Working Bee",
          status: "draft",
          lifecycle: null,
          categories: [],
          startDate: null,
          endDate: null,
          startTime: null,
          endTime: null,
          address: null,
          city: null,
          state: null,
          capacity: null,
        }),
        { description: null, tags: [], postcode: null, publishAt: null },
      );
      await openPage(draft);
      for (const term of [
        "Description",
        "Categories",
        "Tags",
        "Date",
        "Time",
        "Address",
        "City",
        "State",
        "Postcode",
        "External ticketing link",
        "Video link",
        "Publish time",
      ]) {
        expect([term, detail(term).textContent]).toEqual([term, "None"]);
      }
      expect(detail("Capacity").textContent).toBe("Unlimited");
    });

    it("pin 125r: markup in the description, title and tags appears literally and creates no element", async () => {
      const hostile = "<img src=x onerror=alert(1)>";
      await openPage(
        fete({ title: hostile, description: `${hostile}\nsecond line`, tags: [hostile] }),
      );
      expect(heading(hostile)).toBeTruthy();
      expect(detail("Description").textContent).toBe(`${hostile}\nsecond line`);
      expect(detail("Tags").textContent).toBe(hostile);
      expect(document.querySelector("img")).toBeNull();
    });

    it('pin 125r: every link opens in a new tab with rel="noopener noreferrer"', async () => {
      await openPage(fete());
      const links = screen.getAllByRole("link");
      expect(links.map((link) => link.getAttribute("href"))).toEqual([
        "https://example.org/meet/fete",
        "https://example.org/tickets",
        "https://example.org/video",
      ]);
      for (const link of links) {
        expect(link.getAttribute("target")).toBe("_blank");
        expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      }
    });

    it("a link that is not https is shown as text and is not a link", async () => {
      await openPage(fete({ videoUrl: "javascript:alert(1)" }));
      expect(detail("Video link").textContent).toBe("javascript:alert(1)");
      expect(detail("Video link").querySelector("a")).toBeNull();
    });
  });

  describe("buttons and permissions", () => {
    it("a draft has Edit, Duplicate and Delete and no Move to drafts", async () => {
      await openPage(fete({ status: "draft", lifecycle: null }));
      expect(button("Edit")).toBeTruthy();
      expect(button("Duplicate")).toBeTruthy();
      expect(button("Delete")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Move to drafts" })).toBeNull();
    });

    it.each([
      ["a content editor without people.view", contentEditor],
      ["a viewer without the people directory", withoutDirectory],
    ])(
      "pin 113r: %s sees seat counts and no RSVP section or RSVP report button",
      async (_name, who) => {
        await openPage(fete(), {}, who);
        expect(detail("Seats taken").textContent).toBe("12");
        expect(detail("Total RSVPs").textContent).toBe("14");
        expect(screen.queryByRole("button", { name: "RSVP report" })).toBeNull();
        expect(screen.queryByRole("heading", { name: "RSVPs" })).toBeNull();
      },
    );

    it("RSVP report opens the report, and Back to Events returns to that row in the list", async () => {
      const event = fete();
      const { api } = await openPage(event, {
        [RSVPS_LIST]: () => json(200, reportBody(event, [])),
      });
      expect(heading("RSVPs")).toBeTruthy();
      fireEvent.click(button("RSVP report"));
      expect(await screen.findByText("No RSVP data")).toBeTruthy();
      expect(heading("RSVP Report")).toBeTruthy();
      expect(api.bodies(RSVPS_LIST)[0]!.eventId).toBe(event.id);
      fireEvent.click(button("Back to Events"));
      await waitFor(() =>
        expect(document.activeElement).toBe(button(`Actions for ${event.title}`)),
      );
    });
  });

  describe("edit and reload", () => {
    const draft = () => fete({ status: "draft", lifecycle: null, publishAt: null });

    async function editAndSave(event: EventDetail, gets: (() => Response | Promise<Response>)[]) {
      const queue = [...gets];
      const opened = await openPage(event, {
        [GET]: () => {
          const next = queue.shift();
          if (next === undefined) {
            throw new Error("an unexpected extra get");
          }
          return next();
        },
        [UPDATE]: () => json(200, event),
      });
      fireEvent.click(button("Edit"));
      fireEvent.click(await screen.findByRole("button", { name: "Save draft" }));
      return opened;
    }

    it("pin 123r: after a save the page is read again with get, so no view is counted", async () => {
      const event = draft();
      const again = deferred<Response>();
      const { api } = await editAndSave(event, [() => json(200, event), () => again.promise]);
      expect(await screen.findByText("Loading event")).toBeTruthy();
      await act(async () => {
        again.resolve(json(200, { ...event, title: "Parish Fete renamed" }));
      });
      const renamed = await screen.findByRole("heading", { name: "Parish Fete renamed" });
      await waitFor(() => expect(document.activeElement).toBe(renamed));
      expect(screen.getByText("Draft saved. You can come back to it from Events.")).toBeTruthy();
      expect(api.count(VIEW)).toBe(1);
      expect(api.count(GET)).toBe(2);
      expect(api.bodies(GET)[1]).toEqual({
        communitySlug: SLUG,
        timeZone: browserZone(),
        id: event.id,
      });
    });

    it("Back to Events in the edit form goes to the list, at that event's row", async () => {
      const event = draft();
      const { api } = await openPage(event, { [GET]: () => json(200, event) });
      fireEvent.click(button("Edit"));
      await screen.findByRole("button", { name: "Save draft" });
      fireEvent.click(button("Back to Events"));
      await waitFor(() =>
        expect(document.activeElement).toBe(button(`Actions for ${event.title}`)),
      );
      expect(api.count(GET)).toBe(1);
    });

    it("a page that cannot be read again says so, keeps focus and can retry", async () => {
      const event = draft();
      await editAndSave(event, [
        () => json(200, event),
        () => json(500, { error: "boom" }),
        () => json(200, event),
      ]);
      expect((await screen.findByRole("alert")).textContent).toContain(
        "The event could not be loaded.",
      );
      await waitFor(() => expect(document.activeElement).toBe(button("Retry")));
      fireEvent.click(button("Retry"));
      const title = await screen.findByRole("heading", { name: event.title });
      await waitFor(() => expect(document.activeElement).toBe(title));
    });

    it("pin 119r: in StrictMode the reload after a save sends exactly one get", async () => {
      const event = draft();
      const api = installApi({
        [LIST]: () => json(200, listBody([event])),
        [VIEW]: () => json(200, event),
        [GET]: () => json(200, event),
        [UPDATE]: () => json(200, event),
      });
      renderEvents(manager, { strict: true });
      fireEvent.click(await screen.findByRole("button", { name: event.title }));
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      fireEvent.click(await screen.findByRole("button", { name: "Save draft" }));
      await screen.findByRole("heading", { name: event.title });
      await settle();
      // One get by the form and one by the page.
      expect(api.count(GET)).toBe(2);
    });

    it("pin 137: a page read that answers after a community change is dropped and never read", async () => {
      const event = draft();
      const again = deferred<Response>();
      const stale = json(200, event);
      const read = vi.spyOn(stale, "json");
      await editAndSave(event, [() => json(200, event), () => again.promise]);
      await screen.findByText("Loading event");
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        again.resolve(stale);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByRole("heading", { name: event.title })).toBeNull();
    });
  });

  describe("Move to drafts, Duplicate and Delete", () => {
    it("Move to drafts sends the version once and keeps focus off the body", async () => {
      const event = fete();
      const gate = deferred<Response>();
      const { api } = await openPage(event, { [UNPUBLISH]: () => gate.promise });
      button("Move to drafts").focus();
      fireEvent.click(button("Move to drafts"));
      await act(async () => {
        gate.resolve(json(200, { ...event, status: "draft", lifecycle: null }));
      });
      expect(await screen.findByText("Event moved to drafts.")).toBeTruthy();
      expect(screen.getByText("Draft")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Move to drafts" })).toBeNull();
      expect(document.activeElement).toBe(heading("Parish Fete"));
      expect(api.bodies(UNPUBLISH)).toEqual([
        {
          communitySlug: SLUG,
          timeZone: browserZone(),
          id: event.id,
          expectedUpdatedAt: event.updatedAt,
        },
      ]);
    });

    it("pin 120r: a double click on Move to drafts sends one request", async () => {
      const gate = deferred<Response>();
      const { api } = await openPage(fete(), { [UNPUBLISH]: () => gate.promise });
      fireEvent.click(button("Move to drafts"));
      fireEvent.click(button("Move to drafts"));
      expect(api.count(UNPUBLISH)).toBe(1);
    });

    it("pin 121r: A1: after a stale Move to drafts the page reloads and focus lands on the heading", async () => {
      const event = fete();
      const again = deferred<Response>();
      const { api } = await openPage(event, {
        [UNPUBLISH]: () => json(409, { error: "stale" }),
        [GET]: () => again.promise,
      });
      button("Move to drafts").focus();
      fireEvent.click(button("Move to drafts"));
      expect(await screen.findByText("Loading event")).toBeTruthy();
      expect(screen.getByRole("alert").textContent).toContain(STALE_TEXT);
      expect(screen.queryByText("Event moved to drafts.")).toBeNull();
      expect(document.activeElement).toBe(document.body);
      await act(async () => {
        again.resolve(json(200, event));
      });
      const title = await screen.findByRole("heading", { name: event.title });
      await waitFor(() => expect(document.activeElement).toBe(title));
      expect(api.count(VIEW)).toBe(1);
    });

    it("Duplicate asks first; Cancel sends nothing and returns focus to Duplicate", async () => {
      const { api } = await openPage(fete());
      const dialog = await openDialog("Duplicate");
      expect(
        within(dialog).getByText("Are you sure you want to duplicate this event?"),
      ).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(button("Duplicate")));
      expect(api.count(DUPLICATE)).toBe(0);
    });

    it("confirming Duplicate opens the copy as a draft, with focus on its heading", async () => {
      const event = fete();
      const copy = {
        ...event,
        id: "00000000-0000-4000-9000-000000000001",
        title: "Parish Fete (Copy)",
        status: "draft" as const,
        lifecycle: null,
      };
      const { api } = await openPage(event, { [DUPLICATE]: () => json(200, copy) });
      const dialog = await openDialog("Duplicate");
      fireEvent.click(within(dialog).getByRole("button", { name: "Duplicate" }));
      const title = await screen.findByRole("heading", { name: "Parish Fete (Copy)" });
      expect(screen.getByText("Draft")).toBeTruthy();
      expect(screen.getByText("Event duplicated.")).toBeTruthy();
      await settle();
      expect(document.activeElement).toBe(title);
      expect(api.count(DUPLICATE)).toBe(1);
      expect(api.count(VIEW)).toBe(1);
    });

    it("Delete names the RSVP total; Cancel sends nothing and returns focus to Delete", async () => {
      const { api } = await openPage(fete(), {}, contentEditor);
      const dialog = await openDialog("Delete");
      expect(
        within(dialog).getByText(
          /^Delete this event\? It is hidden now and can be restored until \d{1,2} \w+ \d{4}\. Then it is deleted for good\. Its 14 RSVPs go with it\.$/,
        ),
      ).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(button("Delete")));
      expect(api.count(DELETE)).toBe(0);
    });

    it("pin 121r: A1: confirming Delete returns to the list with focus on its heading", async () => {
      const event = fete();
      const again = deferred<Response>();
      let lists = 0;
      const { api } = await openPage(event, {
        [LIST]: () => {
          lists += 1;
          return lists === 1 ? json(200, listBody([event])) : again.promise;
        },
        [DELETE]: () => json(200, { deleted: 1 }),
      });
      const dialog = await openDialog("Delete");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("Event deleted.")).toBeTruthy();
      expect(screen.getByText("Loading events")).toBeTruthy();
      await act(async () => {
        again.resolve(json(200, listBody([])));
      });
      await waitFor(() => expect(document.activeElement).toBe(heading("Events")));
      expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, id: event.id }]);
    });

    it("a refused delete keeps the dialog open with a message", async () => {
      await openPage(fete(), { [DELETE]: () => json(403, { deleted: 1 }) });
      const dialog = await openDialog("Delete");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(
        await within(dialog).findByText("You do not have permission to do that."),
      ).toBeTruthy();
      expect(screen.queryByText("Event deleted.")).toBeNull();
    });

    it("pin 116r: a Delete that finishes after a community change shows nothing and reloads nothing", async () => {
      const gate = deferred<Response>();
      const { api } = await openPage(fete(), { [DELETE]: () => gate.promise });
      const dialog = await openDialog("Delete");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      const lists = api.count(LIST);
      await act(async () => {
        gate.resolve(json(200, { deleted: 1 }));
      });
      await settle();
      expect(screen.queryByText("Event deleted.")).toBeNull();
      expect(api.count(LIST)).toBe(lists);
    });
  });

  describe("accessibility", () => {
    it("pin 142: axe finds nothing on the event page, also in the dark theme", async () => {
      const { container } = await openPage(fete());
      expect((await axe.run(container)).violations).toEqual([]);
      document.documentElement.dataset.theme = "dark";
      expect((await axe.run(container)).violations).toEqual([]);
    });

    it("pin 142: axe finds nothing on the event page's delete dialog", async () => {
      await openPage(fete());
      const dialog = await openDialog("Delete");
      const result = await axe.run(dialog, { rules: { region: { enabled: false } } });
      expect(result.violations).toEqual([]);
    });

    it("has no analytics SDK, no raw HTML and keeps ids out of the address in its source", () => {
      for (const file of ["event-view.tsx", "event-rsvps.tsx", "event-rsvp-add.tsx"]) {
        const text = fs.readFileSync(path.resolve(__dirname, file), "utf-8");
        expect(text).not.toMatch(
          /analytics|gtag|segment|posthog|mixpanel|useSearchParams|useParams|navigate\(/i,
        );
        expect(text).not.toContain("dangerouslySetInnerHTML");
      }
    });
  });
});

describe("Event page pictures", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "test-token");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const signed = (name: string, turn = 1) =>
    `https://bucket.example.test/${name}?t=${String(turn)}`;
  const pictures = (turn = 1) => ({
    banner: {
      fileId: "00000000-0000-4000-9000-000000000001",
      alt: "Tables under trees",
      confirmed: true,
      url: signed("banner", turn),
    },
    gallery: [
      {
        fileId: "00000000-0000-4000-9000-000000000002",
        alt: "The cake stall",
        confirmed: true,
        url: signed("cakes", turn),
      },
      {
        fileId: "00000000-0000-4000-9000-000000000003",
        alt: null,
        confirmed: true,
        url: signed("hall", turn),
      },
    ],
  });
  const images = () => screen.queryAllByRole("img") as HTMLImageElement[];

  it("shows the banner above the details and the gallery below, with their descriptions", async () => {
    await openPage(fete(pictures()));
    await screen.findByRole("heading", { name: "Parish Fete" });
    expect(images().map((image) => [image.alt, image.src])).toEqual([
      ["Tables under trees", signed("banner")],
      ["The cake stall", signed("cakes")],
      ["Gallery picture 2", signed("hall")],
    ]);
    const details = document.querySelector("dl")!;
    const [banner, first] = images();
    expect(banner!.compareDocumentPosition(details)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(details.compareDocumentPosition(first!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByRole("list", { name: "Gallery" })).toBeTruthy();
    expect(
      (
        await axe.run(document.body, {
          rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
        })
      ).violations,
    ).toEqual([]);
  });

  it("says why a picture has no link, to staff and to a support operator", async () => {
    const [first, second] = pictures().gallery;
    const none = {
      banner: { ...pictures().banner, confirmed: false, url: null },
      gallery: [{ ...first!, url: null }, second!],
    };
    const broken = "This picture can't be shown. Reload the page to see it again.";
    const hidden = "Only the community can see this picture until it is confirmed.";
    await openPage(fete(none));
    await screen.findByRole("heading", { name: "Parish Fete" });
    expect(screen.getAllByText(broken)).toHaveLength(2);
    expect(screen.queryByText(hidden)).toBeNull();
    cleanup();

    beginSupportSession("support-token", { slug: SLUG, name: "Parish Test" });
    await openPage(fete(none));
    await screen.findByRole("heading", { name: "Parish Fete" });
    expect(screen.getAllByText(hidden)).toHaveLength(1);
    expect(screen.getAllByText(broken)).toHaveLength(1);
    expect(images()).toHaveLength(1);
  });

  it("shows no picture and no gallery for an event without them", async () => {
    await openPage(fete());
    await screen.findByRole("heading", { name: "Parish Fete" });
    expect(images()).toEqual([]);
    expect(screen.queryByRole("list", { name: "Gallery" })).toBeNull();
  });

  it("reads the event once more when a private link has run out, without counting a view", async () => {
    const event = fete(pictures());
    const { api } = await openPage(event, { [GET]: () => json(200, { ...event, ...pictures(2) }) });
    await screen.findByRole("heading", { name: "Parish Fete" });
    await act(async () => {
      for (const image of images()) {
        fireEvent.error(image);
      }
    });
    await settle();
    expect(images().map((image) => image.src)).toEqual([
      signed("banner", 2),
      signed("cakes", 2),
      signed("hall", 2),
    ]);
    fireEvent.error(images()[1]!);
    expect(
      screen.getByText("This picture can't be shown. Reload the page to see it again."),
    ).toBeTruthy();
    expect(images()).toHaveLength(2);
    expect(api.count(GET)).toBe(1);
    expect(api.count(VIEW)).toBe(1);
  });
});
