import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EventForm } from "./event-form";
import type { EventDetail } from "./events-api";
import { chooseCommunity } from "./test-support/communities-list";
import {
  browserZone,
  cleanup,
  CREATE,
  deferred,
  detailOf,
  GET,
  installApi,
  json,
  LIST,
  listBody,
  makeEvent,
  OTHER_SLUG,
  renderEvents,
  SLUG,
  UPDATE,
} from "./test-support/events-harness";

const TITLE_ERROR = "Event title is required. Add a title and try again.";
const DRAFT_SAVED = "Draft saved. You can come back to it from Events.";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;

function type(label: string, value: string) {
  fireEvent.change(field(label), { target: { value } });
}

function chip(label: string, value: string) {
  type(label, value);
  fireEvent.keyDown(field(label), { key: "Enter" });
}

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

const stepHeading = () => screen.getAllByRole("heading")[0]!.textContent;

function renderForm(editingId: string | null = null, options: { timeZone?: string } = {}) {
  const onSaved = vi.fn();
  const onCancel = vi.fn();
  const view = render(
    <EventForm
      communitySlug={SLUG}
      editingId={editingId}
      onSaved={onSaved}
      onCancel={onCancel}
      {...(options.timeZone !== undefined ? { timeZone: options.timeZone } : {})}
    />,
  );
  return { ...view, onSaved, onCancel };
}

function fillInfo() {
  type("Event title", "Parish Fete");
  type("Description", "Stalls and games in the hall.");
  chip("Categories", "Social");
}

function fillWhen() {
  type("Start date", "2026-03-08");
  type("Start time", "11:30");
  type("End date", "2026-03-08");
  type("End time", "14:30");
}

function fillAddress() {
  type("Address", "12 Church St");
  type("City", "Sydney");
  type("State", "NSW");
  type("Postcode", "2000");
}

/** Fills the first four steps and leaves the form on step 5. */
function toPublishStep() {
  fillInfo();
  press("Next");
  fillWhen();
  press("Next");
  fillAddress();
  press("Next");
  press("Next");
  press("Next");
}

const created = (over: Partial<EventDetail> = {}) =>
  detailOf(makeEvent({ title: "Parish Fete" }), over);

/** An event as `get` returns it, for the edit form. */
function stored(over: Partial<EventDetail> = {}): EventDetail {
  return { ...detailOf(makeEvent({ title: "Parish Fete" })), ...over };
}

async function edit(detail: EventDetail, extra: Record<string, () => Response> = {}) {
  const api = installApi({ [GET]: () => json(200, detail), ...extra });
  const view = renderForm(detail.id, { timeZone: "Australia/Sydney" });
  await screen.findByDisplayValue(detail.title);
  return { api, ...view };
}

function goToPublishStep() {
  for (let step = 0; step < 5; step += 1) {
    press("Next");
  }
}

/** Every form control on the current step, by its accessible words. */
function controls(): string[] {
  const form = document.querySelector("form");
  if (form === null) {
    throw new Error("no form");
  }
  return Array.from(form.querySelectorAll<HTMLInputElement>("input, select, textarea")).map(
    (control) => {
      const labelledBy = control.getAttribute("aria-labelledby");
      if (labelledBy !== null) {
        return document.getElementById(labelledBy)?.textContent ?? "";
      }
      return control.labels?.[0]?.textContent ?? "";
    },
  );
}

describe("Event form", () => {
  beforeEach(() => {
    sessionStorage.clear();
    sessionStorage.setItem("community-hub.access-token", "test-token");
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.theme;
  });

  describe("steps", () => {
    it("pin 128: the Stepper shows six steps with the screen's labels, Media before Publish", () => {
      renderForm();
      const stepper = screen.getByRole("list", { name: "Event form steps" });
      const words = within(stepper)
        .getAllByRole("listitem")
        .map((item) => item.querySelector(".sr-only")?.textContent);
      expect(words).toEqual([
        "Step 1 of 6: Event info",
        "Step 2 of 6: Date & time",
        "Step 3 of 6: Location & links",
        "Step 4 of 6: Capacity & RSVP",
        "Step 5 of 6: Media",
        "Step 6 of 6: Publish settings",
      ]);
      expect(stepHeading()).toBe("Event Information");
      expect((screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement).disabled).toBe(
        true,
      );
    });

    it("pin 128: Next is blocked on a step with an error, with the error beside the field and focus on the first", () => {
      renderForm();
      press("Next");
      expect(stepHeading()).toBe("Event Information");
      expect(screen.getByText(TITLE_ERROR)).toBeTruthy();
      expect(screen.getByText("Add a description.")).toBeTruthy();
      expect(screen.getByText("Add at least one category.")).toBeTruthy();
      expect(document.activeElement).toBe(field("Event title"));
      expect(field("Event title").getAttribute("aria-invalid")).toBe("true");
      expect(field("Event title").getAttribute("aria-describedby")).toContain("-error");

      type("Event title", "Parish Fete");
      press("Next");
      expect(document.activeElement).toBe(field("Description"));
      type("Description", "Stalls and games.");
      press("Next");
      expect(document.activeElement).toBe(field("Categories"));
      chip("Categories", "Social");
      press("Next");
      expect(stepHeading()).toBe("Date & Time");
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Date & Time" }));

      press("Next");
      expect(stepHeading()).toBe("Date & Time");
      for (const message of [
        "Choose a start date.",
        "Choose a start time.",
        "Choose an end date.",
        "Choose an end time.",
      ]) {
        expect(screen.getByText(message)).toBeTruthy();
      }
      expect(document.activeElement).toBe(field("Start date"));
      fillWhen();
      press("Next");

      press("Next");
      expect(stepHeading()).toBe("Location & Links");
      for (const message of [
        "Enter the address.",
        "Enter the city.",
        "Enter the state.",
        "Enter the postcode.",
      ]) {
        expect(screen.getByText(message)).toBeTruthy();
      }
      expect(document.activeElement).toBe(field("Address"));
    });

    it("Previous goes back and keeps what was typed, and a completed step can be opened from the Stepper", () => {
      renderForm();
      fillInfo();
      press("Next");
      press("Previous");
      expect(field("Event title").value).toBe("Parish Fete");
      press("Next");
      fireEvent.click(screen.getByRole("button", { name: /Step 1 of 6: Event info/ }));
      expect(stepHeading()).toBe("Event Information");
      expect(screen.queryByRole("button", { name: /Step 2 of 6/ })).toBeNull();
    });
  });

  describe("fields", () => {
    it("pin 129: the five steps render only the free-event controls, with no paid or notification control", () => {
      renderForm();
      const seen: string[] = [...controls()];
      fillInfo();
      press("Next");
      seen.push(...controls());
      fillWhen();
      press("Next");
      fireEvent.click(screen.getByRole("radio", { name: "Hybrid" }));
      seen.push(...controls());
      fillAddress();
      type("Online platform", "Zoom");
      type("Meeting link", "https://example.org/meet");
      press("Next");
      seen.push(...controls());
      press("Next");
      press("Next");
      fireEvent.click(screen.getByRole("switch", { name: "Schedule publishing" }));
      seen.push(...controls());
      expect(seen).toEqual([
        "Event title",
        "Description",
        "Categories",
        "Tags",
        "Start date",
        "Start time",
        "End date",
        "End time",
        "Physical location",
        "Online event",
        "Hybrid",
        "Address",
        "City",
        "State",
        "Postcode",
        "Online platform",
        "Meeting link",
        "Video link",
        "Event capacity",
        "External ticketing link",
        "Require RSVP",
        "Schedule publishing",
        "Publish date and time",
      ]);
      expect(document.querySelector("input[type=file]")).toBeNull();
    });

    it("pin 130: the location type shows the address fields, the online fields, or both, with their helpers", () => {
      renderForm();
      fillInfo();
      press("Next");
      fillWhen();
      press("Next");
      expect(
        screen.getByRole<HTMLInputElement>("radio", { name: "Physical location" }).checked,
      ).toBe(true);
      expect(screen.getByText("The address is shown on your website.")).toBeTruthy();
      expect(screen.queryByLabelText("Meeting link")).toBeNull();
      expect(screen.queryByLabelText("Online platform")).toBeNull();
      fireEvent.click(screen.getByRole("radio", { name: "Online event" }));
      expect(screen.queryByLabelText("Address")).toBeNull();
      expect(screen.queryByLabelText("Postcode")).toBeNull();
      expect(
        screen.getByText("The meeting link is shown on your website. Anyone who has it can join."),
      ).toBeTruthy();
      const platform = screen.getByLabelText("Online platform") as HTMLSelectElement;
      expect(Array.from(platform.options).map((o) => o.textContent)).toEqual([
        "Choose a platform",
        "Zoom",
        "Microsoft Teams",
        "Google Meet",
        "Webex",
        "Other",
      ]);
      press("Next");
      expect(screen.getByText("Choose an online platform.")).toBeTruthy();
      expect(screen.getByText("Enter the meeting link.")).toBeTruthy();
      fireEvent.click(screen.getByRole("radio", { name: "Hybrid" }));
      expect(field("Address")).toBeTruthy();
      expect(field("Meeting link")).toBeTruthy();
    });

    it("pin 130: capacity takes 1 to 100,000 or blank, Require RSVP is on by default and a link must be https", () => {
      renderForm();
      fillInfo();
      press("Next");
      fillWhen();
      press("Next");
      fillAddress();
      type("Video link", "http://example.org/video");
      press("Next");
      expect(screen.getByText("Enter an address that starts with https://")).toBeTruthy();
      expect(document.activeElement).toBe(field("Video link"));
      type("Video link", "https://user:pw@example.org/video");
      press("Next");
      expect(screen.getByText("Remove the user name and password from the address")).toBeTruthy();
      type("Video link", "");
      press("Next");
      expect(stepHeading()).toBe("Capacity & RSVP");
      expect(screen.getByText("Leave blank for unlimited.")).toBeTruthy();
      expect(screen.getByText("Attendees must register to attend.")).toBeTruthy();
      expect(screen.getByRole<HTMLInputElement>("switch", { name: "Require RSVP" }).checked).toBe(
        true,
      );
      for (const bad of ["0", "100001", "1.5", "ten"]) {
        type("Event capacity", bad);
        press("Next");
        expect(
          screen.getByText("Enter a whole number from 1 to 100,000, or leave it blank."),
        ).toBeTruthy();
        expect(stepHeading()).toBe("Capacity & RSVP");
      }
      type("Event capacity", "100000");
      press("Next");
      expect(stepHeading()).toBe("Media");
    });

    it("pin 130: an end before the start shows its error", () => {
      renderForm();
      fillInfo();
      press("Next");
      fillWhen();
      type("End date", "2026-03-07");
      press("Next");
      expect(screen.getByText("The end date cannot be before the start date.")).toBeTruthy();
      expect(stepHeading()).toBe("Date & Time");
      type("End date", "2026-03-08");
      type("End time", "11:30");
      press("Next");
      expect(screen.getByText("The end time must be after the start time.")).toBeTruthy();
      expect(stepHeading()).toBe("Date & Time");
      type("End date", "2026-03-09");
      press("Next");
      expect(stepHeading()).toBe("Location & Links");
    });

    it("pin 130: a 21st category and a 51-character category are refused", () => {
      renderForm();
      for (let n = 1; n <= 20; n += 1) {
        chip("Categories", `Category ${String(n)}`);
      }
      chip("Categories", "Category 21");
      expect(screen.queryByRole("button", { name: "Remove Category 21" })).toBeNull();
      expect(screen.getByText("You can add up to 20 items.")).toBeTruthy();
      chip("Tags", "x".repeat(51));
      expect(screen.getByText("Must be 50 characters or fewer.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: `Remove ${"x".repeat(51)}` })).toBeNull();
      chip("Tags", "y".repeat(50));
      expect(screen.getByRole("button", { name: `Remove ${"y".repeat(50)}` })).toBeTruthy();
    });

    it("counts a title in code points: 255 are accepted and 256 are refused", () => {
      renderForm();
      type("Event title", "\u{1F389}".repeat(256));
      type("Description", "d");
      chip("Categories", "Social");
      press("Next");
      expect(screen.getByText("Event title must be 255 characters or fewer.")).toBeTruthy();
      type("Event title", "\u{1F389}".repeat(255));
      press("Next");
      expect(stepHeading()).toBe("Date & Time");
    });

    it("shows the summary aside with Title, Date, Location, Capacity and Tags and no Cost", () => {
      renderForm();
      const aside = screen.getByRole("group", { name: "Event Summary" });
      const terms = () => Array.from(aside.querySelectorAll("dt")).map((term) => term.textContent);
      const values = () =>
        Array.from(aside.querySelectorAll("dd")).map((value) => value.textContent);
      expect(terms()).toEqual(["Title", "Date", "Location", "Capacity", "Tags"]);
      expect(values()).toEqual(["None", "None", "None", "Unlimited", "None"]);
      fillInfo();
      chip("Tags", "Family");
      press("Next");
      fillWhen();
      press("Next");
      fillAddress();
      press("Next");
      type("Event capacity", "120");
      expect(values()).toEqual([
        "Parish Fete",
        "8 Mar 2026, 11:30 am to 2:30 pm",
        "12 Church St",
        "120",
        "Family",
      ]);
      expect(within(aside).queryByText(/cost|free/i)).toBeNull();
    });

    it("stacks each summary term above its value in the narrow desktop column", () => {
      renderForm();
      const aside = screen.getByRole("group", { name: "Event Summary" });
      const rows = Array.from(aside.querySelectorAll("dl > div"));
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        // jsdom has no layout: the class is what keeps the term column from taking the panel.
        expect(row.classList.contains("lg:grid-cols-1")).toBe(true);
      }
    });
  });

  describe("saving", () => {
    it("pin 134: Save draft works with a title alone on step 1 and sends the exact body once", async () => {
      const api = installApi({ [CREATE]: () => json(200, created({ status: "draft" })) });
      const { onSaved } = renderForm(null, { timeZone: "Australia/Sydney" });
      type("Event title", "  Parish Fete  ");
      press("Save draft");
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      expect(onSaved.mock.calls[0]![1]).toBe(DRAFT_SAVED);
      expect(api.bodies(CREATE)).toStrictEqual([
        {
          communitySlug: SLUG,
          timeZone: "Australia/Sydney",
          title: "Parish Fete",
          description: null,
          categories: [],
          tags: [],
          startDate: null,
          startTime: null,
          endDate: null,
          endTime: null,
          locationType: "physical",
          address: null,
          city: null,
          state: null,
          postcode: null,
          onlinePlatform: null,
          meetingLink: null,
          capacity: null,
          requireRsvp: true,
          externalTicketingUrl: null,
          videoUrl: null,
          action: "draft",
        },
      ]);
    });

    it("Save draft needs a title and still checks what is present", () => {
      const api = installApi({});
      renderForm();
      press("Save draft");
      expect(screen.getByText(TITLE_ERROR)).toBeTruthy();
      expect(screen.queryByText("Add a description.")).toBeNull();
      expect(document.activeElement).toBe(field("Event title"));
      type("Event title", "Fete");
      press("Next");
      type("Description", "d");
      expect(api.calls).toHaveLength(0);
    });

    it("a Save draft error on another step goes to that step and focuses the field", () => {
      installApi({});
      renderForm();
      fillInfo();
      press("Next");
      type("Start date", "2026-03-08");
      type("End date", "2026-03-01");
      press("Previous");
      press("Save draft");
      expect(stepHeading()).toBe("Date & Time");
      expect(document.activeElement).toBe(field("End date"));
    });

    it("pin 134: Publish event sends only the fields of the location type and no forged field", async () => {
      const api = installApi({ [CREATE]: () => json(200, created()) });
      const { onSaved } = renderForm(null, { timeZone: "Australia/Sydney" });
      fillInfo();
      press("Next");
      fillWhen();
      press("Next");
      fillAddress();
      fireEvent.click(screen.getByRole("radio", { name: "Online event" }));
      type("Online platform", "Zoom");
      type("Meeting link", "https://example.org/meet");
      press("Next");
      type("Event capacity", "50");
      press("Next");
      press("Next");
      press("Publish event");
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      expect(onSaved.mock.calls[0]![1]).toBe("Event published.");
      expect(api.bodies(CREATE)).toStrictEqual([
        {
          communitySlug: SLUG,
          timeZone: "Australia/Sydney",
          title: "Parish Fete",
          description: "Stalls and games in the hall.",
          categories: ["Social"],
          tags: [],
          startDate: "2026-03-08",
          startTime: "11:30",
          endDate: "2026-03-08",
          endTime: "14:30",
          locationType: "online",
          address: null,
          city: null,
          state: null,
          postcode: null,
          onlinePlatform: "Zoom",
          meetingLink: "https://example.org/meet",
          capacity: 50,
          requireRsvp: true,
          externalTicketingUrl: null,
          videoUrl: null,
          action: "publish",
        },
      ]);
    });

    it("publishing with Schedule publishing on and no time shows its error and sends nothing", () => {
      const api = installApi({});
      renderForm();
      toPublishStep();
      expect(stepHeading()).toBe("Publish Settings");
      fireEvent.click(screen.getByRole("switch", { name: "Schedule publishing" }));
      press("Publish event");
      expect(screen.getByText("Choose a publish date and time.")).toBeTruthy();
      expect(document.activeElement).toBe(field("Publish date and time"));
      expect(api.calls).toHaveLength(0);
    });

    it("pin 132: with Schedule publishing on, publishAt is the instant of the picked local time in the viewer's zone", async () => {
      // One wall-clock time, two zones; 8 March 2026 is also the day Los Angeles changes its clocks.
      for (const [timeZone, instant] of [
        ["Australia/Sydney", "2026-03-08T00:30:00.000Z"],
        ["America/Los_Angeles", "2026-03-08T18:30:00.000Z"],
      ] as const) {
        const api = installApi({
          [CREATE]: () => json(200, created({ status: "scheduled", publishAt: instant })),
        });
        const { onSaved } = renderForm(null, { timeZone });
        toPublishStep();
        expect(screen.queryByLabelText("Publish date and time")).toBeNull();
        expect(screen.getByText("Automatically publish at a specific date and time.")).toBeTruthy();
        fireEvent.click(screen.getByRole("switch", { name: "Schedule publishing" }));
        expect(
          screen.getByText("The event will be published automatically at this time."),
        ).toBeTruthy();
        type("Publish date and time", "2026-03-08T11:30");
        press("Publish event");
        await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
        expect(api.bodies(CREATE)[0]).toMatchObject({ publishAt: instant, action: "publish" });
        expect(onSaved.mock.calls[0]![1]).toBe("Event scheduled.");
        cleanup();
        vi.restoreAllMocks();
      }
    });

    it("pin 131: an edit of a published event shows Save changes and no Save draft or Publish event", async () => {
      const { api, onSaved } = await edit(stored({ status: "published" }), {
        [UPDATE]: () => json(200, stored()),
      });
      expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
      goToPublishStep();
      expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Publish event" })).toBeNull();
      press("Save changes");
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      expect(onSaved.mock.calls[0]![1]).toBe("Event saved.");
      // Nothing was changed on the schedule, so the server keeps the stored publish time.
      expect(api.bodies(UPDATE)[0]).not.toHaveProperty("publishAt");
    });

    it("pin 131: an edit of a draft shows Save draft and Publish event", async () => {
      await edit(stored({ status: "draft", lifecycle: null, publishAt: null }));
      expect(screen.getByRole("button", { name: "Save draft" })).toBeTruthy();
      goToPublishStep();
      expect(screen.getByRole("button", { name: "Save draft" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Publish event" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    });

    it("an edit of a scheduled event keeps its exact publish time when the schedule is not changed", async () => {
      const publishAt = "2026-03-02T01:02:03.456Z";
      const { api, onSaved } = await edit(stored({ status: "scheduled", publishAt }), {
        [UPDATE]: () => json(200, stored()),
      });
      goToPublishStep();
      expect(
        screen.getByRole<HTMLInputElement>("switch", { name: "Schedule publishing" }).checked,
      ).toBe(true);
      expect(field("Publish date and time").value).toBe("2026-03-02T12:02");
      press("Save changes");
      await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
      expect(api.bodies(UPDATE)[0]).toMatchObject({ publishAt });
    });

    it("an edit fills every field from get, and keeps a platform that is not in the list", async () => {
      await edit(
        stored({
          locationType: "hybrid",
          onlinePlatform: "Skype",
          meetingLink: "https://example.org/m",
          tags: ["Family"],
          capacity: 80,
          requireRsvp: false,
          videoUrl: "https://example.org/v",
          externalTicketingUrl: "https://example.org/t",
        }),
      );
      expect(field("Description").value).toBe("Join our parish gathering in the hall.");
      expect(screen.getByRole("button", { name: "Remove Family" })).toBeTruthy();
      press("Next");
      expect(field("Start time").value).toBe("11:30");
      press("Next");
      expect(field("Address").value).toBe("12 Church St");
      expect(field("Online platform").value).toBe("Skype");
      expect(field("Video link").value).toBe("https://example.org/v");
      press("Next");
      expect(field("Event capacity").value).toBe("80");
      expect(field("External ticketing link").value).toBe("https://example.org/t");
      expect(screen.getByRole<HTMLInputElement>("switch", { name: "Require RSVP" }).checked).toBe(
        false,
      );
    });

    it.each([
      [409, "stale", "This event was changed by someone else. Reload to see the latest."],
      [403, null, "You do not have permission to change events."],
      [404, null, "This event no longer exists."],
      [402, null, "Your subscription is read-only, so the event was not saved."],
      [423, null, "This community is suspended, so the event was not saved."],
      [400, null, "The event could not be saved. Check the fields and try again."],
      [500, null, "The event could not be saved. Try again."],
    ])(
      "pin 133: a %i answer (%s) to a save shows its message and keeps the form",
      async (status, code, message) => {
        const { onSaved } = await edit(stored(), {
          [UPDATE]: () => json(status, code === null ? undefined : { error: code }),
        });
        type("Event title", "Renamed Fete");
        goToPublishStep();
        press("Save changes");
        expect((await screen.findByRole("alert")).textContent).toContain(message);
        expect(onSaved).not.toHaveBeenCalled();
        expect(stepHeading()).toBe("Publish Settings");
        fireEvent.click(screen.getByRole("button", { name: /Step 1 of 6/ }));
        expect(field("Event title").value).toBe("Renamed Fete");
      },
    );

    it("pin 133: a 409 capacity_below_seats shows its message beside the capacity and takes focus there", async () => {
      await edit(stored({ capacity: 120, seatsTaken: 12 }), {
        [UPDATE]: () => json(409, { error: "capacity_below_seats" }),
      });
      press("Next");
      press("Next");
      press("Next");
      type("Event capacity", "5");
      press("Next");
      press("Next");
      press("Save changes");
      expect(
        await screen.findByText("Capacity cannot be lower than the seats already taken (12)."),
      ).toBeTruthy();
      expect(stepHeading()).toBe("Capacity & RSVP");
      expect(field("Event capacity").value).toBe("5");
      await waitFor(() => expect(document.activeElement).toBe(field("Event capacity")));
    });

    it("an offline save says so and keeps what was typed", async () => {
      installApi({
        [CREATE]: () => {
          throw new Error("network down");
        },
      });
      renderForm();
      type("Event title", "Fete");
      press("Save draft");
      expect((await screen.findByRole("alert")).textContent).toContain(
        "You seem to be offline. Check your connection and try again.",
      );
      expect(field("Event title").value).toBe("Fete");
    });

    it("pin 120: a double click on Save draft sends one request", async () => {
      const gate = deferred<Response>();
      const api = installApi({ [CREATE]: () => gate.promise });
      renderForm();
      type("Event title", "Fete");
      const button = screen.getByRole("button", { name: "Save draft" });
      button.focus();
      fireEvent.click(button);
      fireEvent.click(button);
      expect(api.count(CREATE)).toBe(1);
      // Busy, but still focusable, so focus is not dropped while the request is open.
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(document.activeElement).toBe(button);
    });

    it("pin 120: a double click on Publish event sends one request", () => {
      const gate = deferred<Response>();
      const api = installApi({ [CREATE]: () => gate.promise });
      renderForm();
      toPublishStep();
      press("Publish event");
      press("Publish event");
      expect(api.count(CREATE)).toBe(1);
    });

    it("pin 116: a save that finishes after the community changed tells the page nothing", async () => {
      const gate = deferred<Response>();
      const api = installApi({
        [LIST]: () => json(200, listBody([makeEvent({ title: "Some Event" })])),
        [CREATE]: () => gate.promise,
      });
      renderEvents();
      await screen.findByRole("button", { name: "Some Event" });
      press("Create event");
      type("Event title", "Fete");
      press("Save draft");
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Some Event" });
      await act(async () => {
        gate.resolve(json(200, created()));
      });
      await settle();
      expect(screen.queryByText(DRAFT_SAVED)).toBeNull();
      expect(api.count(LIST)).toBe(2);
    });

    it("an edit whose load answers after the form is gone changes nothing", async () => {
      const gate = deferred<Response>();
      const response = json(200, stored());
      const read = vi.spyOn(response, "json");
      installApi({ [GET]: () => gate.promise });
      const view = renderForm("00000000-0000-4000-8000-000000000001");
      view.unmount();
      await act(async () => {
        gate.resolve(response);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
    });

    it("a failed load offers Retry and Back to Events", async () => {
      let status = 500;
      const api = installApi({
        [GET]: () => (status === 200 ? json(200, stored()) : json(status)),
      });
      const { onCancel } = renderForm("00000000-0000-4000-8000-000000000001");
      expect((await screen.findByRole("alert")).textContent).toContain(
        "The event could not be loaded.",
      );
      press("Back to Events");
      expect(onCancel).toHaveBeenCalledTimes(1);
      status = 200;
      press("Retry");
      expect(await screen.findByDisplayValue("Parish Fete")).toBeTruthy();
      expect(api.count(GET)).toBe(2);
      expect(api.bodies(GET)[0]).toMatchObject({ timeZone: browserZone() });
    });
  });

  describe("on the page", () => {
    it.each([
      ["Save draft", "draft", DRAFT_SAVED],
      ["Publish event", "published", "Event published."],
    ])("pin 131: %s returns to the list with its message", async (button, status, message) => {
      installApi({
        [LIST]: () => json(200, listBody([makeEvent({ title: "Some Event" })])),
        [CREATE]: () => json(200, created({ status: status as EventDetail["status"] })),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Some Event" });
      press("Create event");
      if (button === "Publish event") {
        toPublishStep();
      } else {
        type("Event title", "Fete");
      }
      press(button);
      expect(await screen.findByText(message)).toBeTruthy();
      expect(await screen.findByRole("button", { name: "Some Event" })).toBeTruthy();
      await waitFor(() =>
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Events" })),
      );
    });

    it("the form takes focus on its heading and Back to Events returns without saving", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody([makeEvent({ title: "Some Event" })])),
      });
      renderEvents();
      await screen.findByRole("button", { name: "Some Event" });
      press("Create event");
      expect(document.activeElement).toBe(
        screen.getByRole("heading", { name: "Event Information" }),
      );
      press("Back to Events");
      expect(await screen.findByRole("button", { name: "Some Event" })).toBeTruthy();
      expect(api.count(LIST)).toBe(2);
    });
  });

  describe("accessibility", () => {
    const rules = { rules: { region: { enabled: false } } };

    async function check() {
      expect((await axe.run(document.body, rules)).violations).toEqual([]);
    }

    it("pin 127: axe finds nothing on every step of the form, with and without errors", async () => {
      renderForm();
      await check();
      press("Next");
      await check();
      fillInfo();
      press("Next");
      press("Next");
      await check();
      fillWhen();
      press("Next");
      fireEvent.click(screen.getByRole("radio", { name: "Hybrid" }));
      press("Next");
      await check();
      fillAddress();
      type("Online platform", "Zoom");
      type("Meeting link", "https://example.org/meet");
      press("Next");
      await check();
      press("Next");
      await check();
      press("Next");
      fireEvent.click(screen.getByRole("switch", { name: "Schedule publishing" }));
      await check();
      press("Publish event");
      await check();
      document.documentElement.dataset.theme = "dark";
      await check();
    });
  });
});
