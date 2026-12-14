import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chooseCommunity } from "./test-support/communities-list";
import {
  cleanup,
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
  PEOPLE_LIST,
  renderEvents,
  reportBody,
  RSVPS_ADD,
  RSVPS_LIST,
  SLUG,
} from "./test-support/events-harness";

const SAM = "00000000-0000-4000-b000-000000000001";
const JO = "00000000-0000-4000-b000-000000000002";
const AVA = "00000000-0000-4000-b000-000000000003";

const contacts = () => ({
  items: [
    {
      id: SAM,
      isMinor: false,
      givenName: "Sam",
      familyName: "Example",
      email: "sam@example.test",
    },
    { id: JO, isMinor: false, givenName: "Jo", familyName: "Sample", email: null },
    // A child the server should never have sent.
    { id: AVA, isMinor: true, givenName: "Ava", familyName: "Testchild" },
  ],
});

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const button = (name: string) => screen.getByRole("button", { name });
const contact = (name: string) => screen.getByRole("checkbox", { name: new RegExp(name) });

async function openReport(
  handlers: Record<string, Handler> = {},
  options: { strict?: boolean } = {},
) {
  const event = detailOf(makeEvent({ title: "Parish Fete" }));
  const api = installApi({
    [LIST]: (body) =>
      json(
        200,
        listBody(
          body.communitySlug === SLUG ? [event] : [makeEvent({ title: "Other Parish Event" })],
        ),
      ),
    [RSVPS_LIST]: () => json(200, reportBody(event, [])),
    [PEOPLE_LIST]: () => json(200, contacts()),
    ...handlers,
  });
  const view = renderEvents(manager, options);
  fireEvent.click(await screen.findByRole("button", { name: "RSVP report for Parish Fete" }));
  await screen.findByText("No RSVPs yet");
  return { api, event, ...view };
}

/**
 * `focusOpener: false` is a click that leaves focus where it was (Safari does this to buttons). The
 * dialog's own focus return cannot then find the button, so a test of where focus goes needs it.
 */
async function openDialog(
  handlers: Record<string, Handler> = {},
  options: { strict?: boolean; focusOpener?: boolean } = {},
) {
  const opened = await openReport(handlers, options);
  if (options.focusOpener !== false) {
    button("Add RSVP").focus();
  }
  fireEvent.click(button("Add RSVP"));
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByRole("checkbox", { name: /Sam Example/ });
  return { ...opened, dialog };
}

const submit = (dialog: HTMLElement) =>
  fireEvent.click(within(dialog).getByRole("button", { name: "Add RSVP" }));

describe("Add RSVP", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("the picker", () => {
    it("pin 139: searches adults only and lists no minor, even one the server sent", async () => {
      const { api, dialog } = await openDialog();
      expect(api.bodies(PEOPLE_LIST)).toEqual([{ communitySlug: SLUG, kind: "adults" }]);
      expect(within(dialog).getAllByRole("checkbox")).toHaveLength(2);
      expect(dialog.textContent).not.toContain("Testchild");
    });

    it("sends what is typed to the server, and keeps the chosen contact listed", async () => {
      const { api, dialog } = await openDialog({
        [PEOPLE_LIST]: (body) => json(200, body.search === undefined ? contacts() : { items: [] }),
      });
      fireEvent.click(contact("Sam Example"));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.change(within(dialog).getByLabelText("Search Contact"), {
        target: { value: "zz" },
      });
      await act(async () => {
        vi.advanceTimersByTime(250);
      });
      await settle();
      expect(api.bodies(PEOPLE_LIST).at(-1)).toEqual({
        communitySlug: SLUG,
        kind: "adults",
        search: "zz",
      });
      expect((contact("Sam Example") as HTMLInputElement).checked).toBe(true);
    });

    it("chooses one contact at a time", async () => {
      await openDialog();
      fireEvent.click(contact("Sam Example"));
      fireEvent.click(contact("Jo Sample"));
      expect((contact("Sam Example") as HTMLInputElement).checked).toBe(false);
      expect((contact("Jo Sample") as HTMLInputElement).checked).toBe(true);
    });

    it("says so when the contacts cannot be read", async () => {
      await openReport({ [PEOPLE_LIST]: () => json(500) });
      fireEvent.click(button("Add RSVP"));
      expect(await screen.findByText("Could not load contacts. Try again.")).toBeTruthy();
    });

    it('pin 140: has no guest controls and says "Add them in Contacts first" with a link', async () => {
      const { dialog } = await openDialog();
      expect(dialog.textContent).toContain("Not in Contacts yet? Add them in Contacts first.");
      expect(within(dialog).getByRole("link", { name: "Contacts" }).getAttribute("href")).toBe(
        "/contacts",
      );
      expect(within(dialog).queryByRole("tab")).toBeNull();
      expect(within(dialog).queryByRole("textbox")).toBeNull();
      expect(within(dialog).getAllByRole("searchbox")).toHaveLength(1);
      expect(dialog.textContent).not.toMatch(/guest/i);
      expect(
        within(dialog)
          .getAllByRole("button")
          .map((control) => control.textContent),
      ).toEqual(["Cancel", "Add RSVP"]);
    });

    it("offers the four RSVP statuses, Attending first and chosen", async () => {
      const { dialog } = await openDialog();
      const status = within(dialog).getByLabelText("RSVP status") as HTMLSelectElement;
      expect(status.value).toBe("attending");
      expect(Array.from(status.options).map((option) => option.textContent)).toEqual([
        "Attending",
        "Maybe",
        "Pending",
        "Declined",
      ]);
    });
  });

  describe("adding", () => {
    it("sends the event, contact and status once, closes, reads the report again and says so", async () => {
      const again = deferred<Response>();
      let reads = 0;
      let event = detailOf(makeEvent());
      const {
        api,
        dialog,
        event: opened,
      } = await openDialog(
        {
          [RSVPS_LIST]: () => {
            reads += 1;
            return reads === 1 ? json(200, reportBody(event, [])) : again.promise;
          },
          [RSVPS_ADD]: () => json(200, makeRsvp({ name: "Sam Example", status: "maybe" })),
        },
        { focusOpener: false },
      );
      event = opened;
      fireEvent.click(contact("Sam Example"));
      fireEvent.change(within(dialog).getByLabelText("RSVP status"), {
        target: { value: "maybe" },
      });
      submit(dialog);
      expect(await screen.findByText("RSVP added.")).toBeTruthy();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.getByText("Loading RSVPs")).toBeTruthy();
      await waitFor(() => expect(document.activeElement).toBe(button("Add RSVP")));
      // The row returned by the add is not put in the table: the report is read again.
      expect(screen.queryByRole("table")).toBeNull();
      await act(async () => {
        again.resolve(json(200, reportBody(event, [makeRsvp({ name: "Sam Example" })])));
      });
      await screen.findByRole("table", { name: "RSVPs" });
      expect(document.activeElement).toBe(button("Add RSVP"));
      expect(api.bodies(RSVPS_ADD)).toEqual([
        { communitySlug: SLUG, eventId: opened.id, personId: SAM, status: "maybe" },
      ]);
      expect(api.count(RSVPS_LIST)).toBe(2);
    });

    it("asks for a contact before anything is sent", async () => {
      const { api, dialog } = await openDialog();
      submit(dialog);
      expect(await within(dialog).findByText("Choose a contact.")).toBeTruthy();
      expect(api.count(RSVPS_ADD)).toBe(0);
    });

    it("pin 120r: a double click on Add RSVP sends one request", async () => {
      const gate = deferred<Response>();
      const { api, dialog } = await openDialog({ [RSVPS_ADD]: () => gate.promise });
      fireEvent.click(contact("Sam Example"));
      submit(dialog);
      submit(dialog);
      expect(api.count(RSVPS_ADD)).toBe(1);
    });

    it.each([
      ["full", "This event is full. Choose Declined, or raise the capacity."],
      ["duplicate", "This person already has an RSVP for this event."],
      ["not_open", "Publish the event before adding RSVPs."],
      ["limit", "This event has reached its limit of 5,000 RSVPs."],
    ])("a 409 %s shows its wording and keeps the dialog and its values", async (code, message) => {
      const { api, dialog } = await openDialog({
        [RSVPS_ADD]: () => json(409, { error: code }),
      });
      fireEvent.click(contact("Sam Example"));
      fireEvent.change(within(dialog).getByLabelText("RSVP status"), {
        target: { value: "pending" },
      });
      submit(dialog);
      expect(await within(dialog).findByText(message)).toBeTruthy();
      expect((contact("Sam Example") as HTMLInputElement).checked).toBe(true);
      expect((within(dialog).getByLabelText("RSVP status") as HTMLSelectElement).value).toBe(
        "pending",
      );
      expect(screen.queryByText("RSVP added.")).toBeNull();
      expect(api.count(RSVPS_LIST)).toBe(1);
    });

    it("pin 118r: a refused add with a success-shaped body keeps the dialog", async () => {
      const { api, dialog } = await openDialog({
        [RSVPS_ADD]: () => json(403, makeRsvp()),
      });
      fireEvent.click(contact("Sam Example"));
      submit(dialog);
      expect(
        await within(dialog).findByText("You do not have permission to do that."),
      ).toBeTruthy();
      await settle();
      expect(screen.queryByText("RSVP added.")).toBeNull();
      expect(api.count(RSVPS_LIST)).toBe(1);
    });

    it("a 404 says the contact could not be found and reads the picker again", async () => {
      const { api, dialog } = await openDialog({ [RSVPS_ADD]: () => json(404) });
      fireEvent.click(contact("Sam Example"));
      submit(dialog);
      expect(await within(dialog).findByText("That contact could not be found.")).toBeTruthy();
      await waitFor(() => expect(api.count(PEOPLE_LIST)).toBe(2));
      await within(dialog).findByRole("checkbox", { name: /Sam Example/ });
      expect((contact("Sam Example") as HTMLInputElement).checked).toBe(false);
    });

    it("Cancel sends nothing and returns focus to Add RSVP", async () => {
      const { api, dialog } = await openDialog({}, { focusOpener: false });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(button("Add RSVP")));
      expect(api.count(RSVPS_ADD)).toBe(0);
    });

    it("opens again with nothing chosen", async () => {
      const { dialog } = await openDialog();
      fireEvent.click(contact("Sam Example"));
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      fireEvent.click(button("Add RSVP"));
      await screen.findByRole("checkbox", { name: /Sam Example/ });
      expect((contact("Sam Example") as HTMLInputElement).checked).toBe(false);
    });

    it("pin 116r: an add that answers after a community change is dropped and never read", async () => {
      const gate = deferred<Response>();
      const answer = json(200, makeRsvp());
      const read = vi.spyOn(answer, "json");
      const { api, dialog } = await openDialog({ [RSVPS_ADD]: () => gate.promise });
      fireEvent.click(contact("Sam Example"));
      submit(dialog);
      chooseCommunity(OTHER_SLUG);
      await screen.findByRole("button", { name: "Other Parish Event" });
      await act(async () => {
        gate.resolve(answer);
      });
      await settle();
      expect(read).not.toHaveBeenCalled();
      expect(screen.queryByText("RSVP added.")).toBeNull();
      expect(api.count(RSVPS_LIST)).toBe(1);
    });
  });

  describe("rendering", () => {
    it("pin 119r: in StrictMode opening the dialog reads the contacts once", async () => {
      const { api } = await openReport({}, { strict: true });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.click(button("Add RSVP"));
      await settle();
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      await settle();
      expect(api.count(PEOPLE_LIST)).toBe(1);
    });

    it("pin 142: axe finds nothing on the Add RSVP dialog", async () => {
      const { dialog } = await openDialog();
      const result = await axe.run(dialog, { rules: { region: { enabled: false } } });
      expect(result.violations).toEqual([]);
    });

    it("pin 127r: axe finds nothing and the status control has its label", async () => {
      const { dialog } = await openDialog();
      expect(within(dialog).getByLabelText("RSVP status")).toBeTruthy();
      const result = await axe.run(dialog, { rules: { region: { enabled: false } } });
      expect(result.violations).toEqual([]);
    });
  });
});
