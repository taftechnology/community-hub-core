import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addDays, dayIn } from "./records-api";
import { clearCommunitySuspended } from "./suspended-communities";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  ADD,
  CHECK_ADD,
  CHECK_NUMBER,
  CHECK_REMOVE,
  cleanup,
  COMPLETE,
  CREATE,
  deferred,
  DELETE,
  DOCS,
  docsBody,
  IDENTITY,
  installApi,
  json,
  LIST,
  listBody,
  makeCheck,
  makeDetail,
  makeDocument,
  makeListed,
  makeRow,
  ME,
  OPEN,
  OTHER_SLUG,
  READ,
  REMOVE,
  renderVolunteers,
  SLUG,
  STATUS,
  stubStore,
  UPDATE,
  UPLOADS,
  uuid,
  type Handler,
} from "./test-support/volunteers-harness";
import { matchesAddedFilter, refusalOf } from "./volunteers-api";

const TICK = "These documents hold no child's details";
const CONFIRM = "I looked this up on the state's official service today or on the date above.";
const CANNOT_ADD =
  "This person can't be added with that name, email and phone. Check them in All Contacts, or ask someone who manages contacts.";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

const click = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};

const tick = (label: string) => {
  fireEvent.click(screen.getByRole("checkbox", { name: label }));
};

async function menu(rowName: string, item: string): Promise<void> {
  click(`Actions for ${rowName}`);
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

const dialog = async (name: string) => screen.findByRole("dialog", { name });

const file = (name: string, mime = "application/pdf", size = 10) => {
  const made = new File(["x"], name, { type: mime });
  Object.defineProperty(made, "size", { value: size });
  return made;
};

function pick(...files: File[]): void {
  fireEvent.change(screen.getByLabelText("Choose documents"), { target: { files } });
}

const uploadHandlers = (): Record<string, Handler> => ({
  [UPLOADS]: () => json(200, { uploadId: uuid(), url: "https://store.test/", fields: {} }),
  [COMPLETE]: () => json(200, { fileId: uuid() }),
});

/** Opens the one volunteer of the list. */
async function openVolunteer(
  over: Parameters<typeof makeDetail>[0] = {},
  more: Record<string, Handler> = {},
  documents = [] as ReturnType<typeof makeDocument>[],
) {
  const detail = makeDetail(over);
  const api = installApi({
    [LIST]: () => json(200, listBody([rowOf(detail)])),
    [READ]: () => json(200, { volunteer: detail, documents }),
    ...more,
  });
  const view = renderVolunteers();
  fireEvent.click(await screen.findByRole("button", { name: detail.name }));
  const name = await screen.findByRole("heading", { name: detail.name });
  // The page moves focus to the name once, just after it appears. A test that moves focus goes after.
  await waitFor(() => expect(document.activeElement).toBe(name));
  return { api, detail, view };
}

/** The list's row of a volunteer. The answer's extra fields are dropped by its schema. */
const rowOf = (detail: ReturnType<typeof makeDetail>) => ({
  ...makeRow(),
  id: detail.id,
  name: detail.name,
  email: detail.email,
  phone: detail.phone,
  contactDeleted: detail.contactDeleted,
  status: detail.status,
  worksWithChildren: detail.worksWithChildren,
  check: detail.check,
});

/** Fills the Add form with what it needs to be sent. */
async function fillAdd(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: "Add volunteer" }));
  const form = await dialog("Add volunteer");
  type("Full name", "Jamie Sample");
  type("Email", "jamie@example.com");
  type("Birth date", "1990-05-01");
  type("Role", "Reader");
  tick("Hospitality");
  return form;
}

const submit = (form: HTMLElement) => {
  fireEvent.click(within(form).getByRole("button", { name: "Save" }));
};

const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};

describe("Volunteers screen", () => {
  beforeEach(() => {
    sessionStorage.clear();
    stubStore();
  });
  afterEach(() => {
    cleanup();
    clearCommunitySuspended(SLUG);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("access and states", () => {
    it.each([
      [{ manage: false }, "You do not have access to this page."],
      [{ entitled: false }, /Volunteers is not included in your plan/],
    ])("asks the service nothing for %o", async (who, words) => {
      const api = installApi({});
      renderVolunteers(accessFor(who));
      await communitiesLoaded();
      await settle();
      expect(screen.getByText(words)).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    it("says No volunteers yet, with four cards of nothing", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderVolunteers();
      expect(await screen.findByText("No volunteers yet")).toBeTruthy();
      for (const name of ["Total volunteers", "Approved", "Pending review", "Expiring soon"]) {
        expect(screen.getByRole("group", { name }).textContent).toContain("0");
      }
    });

    it.each([
      ["refused", () => json(500), "Couldn't load volunteers. Try again."],
      [
        "offline",
        () => Promise.reject(new TypeError("offline")),
        "You seem to be offline. Check your connection and try again.",
      ],
    ])("offers Retry after a %s list", async (_label, first, words) => {
      let calls = 0;
      installApi({ [LIST]: () => (++calls === 1 ? first() : json(200, listBody([]))) });
      renderVolunteers();
      expect(await screen.findByText(words)).toBeTruthy();
      click("Retry");
      expect(await screen.findByText("No volunteers yet")).toBeTruthy();
    });

    it.each([
      ["read-only", accessFor(), "read_only" as const],
      ["suspended", accessFor({ suspended: true }), "ok" as const],
    ])("turns the write buttons off in a %s community", async (_label, access, billing) => {
      const detail = makeDetail({ checks: [makeCheck()] });
      installApi({
        [LIST]: () => json(200, listBody([rowOf(detail)])),
        [READ]: () => json(200, { volunteer: detail, documents: [makeDocument()] }),
      });
      renderVolunteers(access, billing);
      const add = await screen.findByRole("button", { name: "Add volunteer" });
      expect(add.getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(await screen.findByRole("button", { name: detail.name }));
      await screen.findByRole("heading", { name: detail.name });
      for (const name of ["Edit", "Delete", "Approve", "Reject", "Add check", "Add documents"]) {
        const button = screen.getByRole("button", { name });
        expect(
          button.hasAttribute("disabled") || button.getAttribute("aria-disabled") === "true",
          name,
        ).toBe(true);
      }
      expect(
        screen.getByRole("checkbox", { name: "Identity checked" }).hasAttribute("disabled"),
      ).toBe(true);
    });
  });

  describe("the list", () => {
    it("counts the cards from the community's month and filters by search, status and check", async () => {
      const today = dayIn(new Date(), "Australia/Sydney");
      const now = new Date().toISOString();
      const old = `${addDays(today, -400)}T01:00:00.000Z`;
      const rows = [
        makeRow({ name: "Alpha One", email: "a@example.com", status: "approved", createdAt: now }),
        makeRow({
          name: "Beta Two",
          email: "beta@example.com",
          status: "approved",
          worksWithChildren: true,
          check: { status: "expiring", expiresOn: addDays(today, 5) },
          createdAt: old,
        }),
        makeRow({ name: "Gamma Three", email: "g@example.com", createdAt: old }),
        makeRow({
          name: "Delta Four",
          email: "d@example.com",
          worksWithChildren: true,
          check: { status: "expiring", expiresOn: today },
          createdAt: old,
        }),
      ];
      installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderVolunteers();
      await screen.findByRole("button", { name: "Alpha One" });
      const card = (name: string) => screen.getByRole("group", { name }).textContent;
      expect(card("Total volunteers")).toContain("4");
      expect(card("Total volunteers")).toContain("1 added this month");
      expect(card("Approved")).toContain("50% of volunteers");
      expect(card("Pending review")).toContain("2");
      // Only approved volunteers who work with children count.
      expect(card("Expiring soon")).toContain("1");
      const shown = () =>
        rows.map((r) => r.name).filter((n) => screen.queryByRole("button", { name: n }));
      type("Search by name or email", "BETA@");
      expect(shown()).toEqual(["Beta Two"]);
      type("Search by name or email", "nothing like it");
      expect(screen.getByText("No volunteers match")).toBeTruthy();
      type("Search by name or email", "");
      type("Status", "approved");
      expect(shown()).toEqual(["Alpha One", "Beta Two"]);
      type("Status", "");
      type("Check", "expiring");
      expect(shown()).toEqual(["Beta Two", "Delta Four"]);
      type("Check", "");
      type("Added", "last30");
      expect(shown()).toEqual(["Alpha One"]);
    });

    it("counts the added filters from the community's day", () => {
      const at = (day: string) => matchesAddedFilter(day, "last30", "2027-03-31");
      expect([at("2027-03-01"), at("2027-02-28")]).toEqual([true, false]);
      expect(matchesAddedFilter("2027-02-28", "last3months", "2027-05-31")).toBe(true);
      expect(matchesAddedFilter("2027-02-27", "last3months", "2027-05-31")).toBe(false);
      expect(matchesAddedFilter("2027-01-01", "year", "2027-03-31")).toBe(true);
      expect(matchesAddedFilter("2026-12-31", "year", "2027-03-31")).toBe(false);
    });

    it("says in red when an approved volunteer is not cleared, and marks a deleted contact", async () => {
      const rows = [
        makeRow({
          name: "Red Person",
          status: "approved",
          worksWithChildren: true,
          check: { status: "expired", expiresOn: "2026-01-01" },
        }),
        makeRow({
          name: "Fine Person",
          status: "approved",
          worksWithChildren: true,
          check: { status: "current", expiresOn: "2029-01-01" },
        }),
        makeRow({ name: "Gone Person", contactDeleted: true, email: null, phone: null }),
      ];
      installApi({ [LIST]: () => json(200, listBody(rows)) });
      renderVolunteers();
      await screen.findByRole("button", { name: "Red Person" });
      expect(screen.getAllByText("Not cleared to work with children")).toHaveLength(1);
      expect(screen.getByText("Contact deleted")).toBeTruthy();
      click("Actions for Gone Person");
      const edit = await screen.findByRole("menuitem", { name: "Edit" });
      expect(edit.getAttribute("aria-disabled")).toBe("true");
      expect(
        screen.getByRole("menuitem", { name: "Delete" }).getAttribute("aria-disabled"),
      ).toBeNull();
    });
  });

  describe("adding and editing", () => {
    it("asks for what is required before anything is sent", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody([])) });
      renderVolunteers();
      fireEvent.click(await screen.findByRole("button", { name: "Add volunteer" }));
      submit(await dialog("Add volunteer"));
      for (const words of [
        "Enter the full name.",
        "Enter an email address.",
        "Enter a birth date.",
        "Choose at least one ministry area.",
        "Enter the role.",
      ]) {
        expect(screen.getByText(words)).toBeTruthy();
      }
      expect(api.count(CREATE)).toBe(0);
    });

    it("sets Works with children from the areas until staff choose, and never overrides them", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderVolunteers();
      fireEvent.click(await screen.findByRole("button", { name: "Add volunteer" }));
      await dialog("Add volunteer");
      const works = () => screen.getByLabelText<HTMLSelectElement>("Works with children").value;
      expect(works()).toBe("no");
      tick("Children's Ministry");
      expect(works()).toBe("yes");
      tick("Children's Ministry");
      expect(works()).toBe("no");
      tick("Youth/Young Adults");
      expect(works()).toBe("yes");
      type("Works with children", "no");
      tick("Youth/Young Adults");
      tick("Children's Ministry");
      expect(works()).toBe("no");
    });

    it("sends one add, and says Volunteer added", async () => {
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [CREATE]: () => json(200, { id: uuid() }),
      });
      renderVolunteers();
      const form = await fillAdd();
      fireEvent.submit(form.querySelector("form")!);
      fireEvent.submit(form.querySelector("form")!);
      expect(await screen.findByText("Volunteer added.")).toBeTruthy();
      expect(api.count(CREATE)).toBe(1);
      expect(api.bodies(CREATE)[0]).toMatchObject({
        communitySlug: SLUG,
        fullName: "Jamie Sample",
        email: "jamie@example.com",
        birthDate: "1990-05-01",
        ministryAreas: ["hospitality"],
        roleTitle: "Reader",
        worksWithChildren: false,
      });
    });

    it.each([
      [409, "cannot_add", CANNOT_ADD],
      [409, "already_volunteer", "This person is already a volunteer."],
      [409, "needs_check", "Record a cleared, current check for work with children first."],
      [
        409,
        "limit_reached",
        "Your community has 1,000 volunteers, which is the most it can hold. Delete one you no longer need.",
      ],
      [400, undefined, "Check what you entered and try again."],
      [402, undefined, "Read-only until billing is settled."],
      [403, undefined, "You do not have permission to do that."],
      [423, undefined, "This community is suspended, so nothing was changed."],
      [500, undefined, "The volunteer could not be saved. Try again."],
    ])(
      "says why a save was refused (%s %s), keeping what was typed",
      async (status, code, words) => {
        installApi({
          [LIST]: () => json(200, listBody([])),
          [CREATE]: () => json(status, code === undefined ? {} : { code }),
        });
        renderVolunteers();
        submit(await fillAdd());
        expect(await screen.findByText(words)).toBeTruthy();
        expect(screen.getByLabelText<HTMLInputElement>("Full name").value).toBe("Jamie Sample");
      },
    );

    it("says under 18 beside the birth date, and offline in words", async () => {
      let calls = 0;
      installApi({
        [LIST]: () => json(200, listBody([])),
        [CREATE]: () =>
          ++calls === 1
            ? json(409, { code: "under_age" })
            : Promise.reject(new TypeError("offline")),
      });
      renderVolunteers();
      const form = await fillAdd();
      submit(form);
      expect(
        await screen.findByText(
          "Volunteers must be 18 or over. A person under 18 can't be added here.",
        ),
      ).toBeTruthy();
      expect(screen.getByLabelText("Birth date").getAttribute("aria-invalid")).toBe("true");
      submit(form);
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
    });

    it("cannot be closed while a save is running", async () => {
      const answer = deferred<Response>();
      installApi({ [LIST]: () => json(200, listBody([])), [CREATE]: () => answer.promise });
      renderVolunteers();
      const form = await fillAdd();
      submit(form);
      expect(within(form).getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(
        true,
      );
      fireEvent.keyDown(form, { key: "Escape" });
      await settle();
      expect(screen.getByRole("dialog", { name: "Add volunteer" })).toBeTruthy();
      await act(async () => {
        answer.resolve(json(500));
      });
      fireEvent.keyDown(form, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
    });

    it("keeps what was typed after someone else's change, until the newer one is asked for", async () => {
      const detail = makeDetail({ notes: "Old notes" });
      let reads = 0;
      const api = installApi({
        [LIST]: () => json(200, listBody([rowOf(detail)])),
        [READ]: () => {
          reads += 1;
          const newer = reads > 1 ? { ...detail, version: 2, notes: "Newer notes" } : detail;
          return json(200, { volunteer: newer, documents: [] });
        },
        [UPDATE]: (body) =>
          body.version === 1 ? json(409, { code: "conflict" }) : json(200, { updated: true }),
      });
      renderVolunteers();
      await screen.findByRole("button", { name: detail.name });
      await menu(detail.name, "Edit");
      const form = await dialog("Edit volunteer");
      await screen.findByLabelText("Notes");
      // Name, email and phone are the contact's: shown, not edited.
      expect(screen.queryByLabelText("Full name")).toBeNull();
      expect(within(form).getByText(/changed in All Contacts/)).toBeTruthy();
      type("Notes", "Typed notes");
      submit(form);
      expect(await screen.findByText("Someone else changed this volunteer.")).toBeTruthy();
      expect(screen.getByLabelText<HTMLTextAreaElement>("Notes").value).toBe("Typed notes");
      click("Load the newer version");
      await waitFor(() => {
        expect(screen.getByLabelText<HTMLTextAreaElement>("Notes").value).toBe("Newer notes");
      });
      submit(form);
      expect(await screen.findByText("Volunteer saved.")).toBeTruthy();
      expect(api.bodies(UPDATE)[1]).toMatchObject({ id: detail.id, version: 2 });
      expect(api.bodies(UPDATE)[1]).not.toHaveProperty("fullName");
    });
  });

  describe("one volunteer", () => {
    it("shows the details, and says what is missing when approval is blocked", async () => {
      const { api } = await openVolunteer({
        worksWithChildren: true,
        check: { status: "not_checked", expiresOn: null },
        previousNames: "Sam Example",
        emergencyContact: { name: "Kit Sample", phone: "0400111222", relationship: "Friend" },
      });
      expect(screen.getByText("Sam Example")).toBeTruthy();
      expect(screen.getByText(/Kit Sample/)).toBeTruthy();
      const approve = screen.getByRole("button", { name: "Approve" });
      expect(approve.getAttribute("aria-disabled")).toBe("true");
      expect(screen.getByText(/To approve, record a cleared, current check/)).toBeTruthy();
      fireEvent.click(approve);
      expect(api.count(STATUS)).toBe(0);
    });

    it("moves a status once however often it is clicked, and focuses the name", async () => {
      const answer = deferred<Response>();
      const { api, detail } = await openVolunteer({}, { [STATUS]: () => answer.promise });
      click("Approve");
      click("Approve");
      click("Reject");
      expect(api.count(STATUS)).toBe(1);
      expect(api.bodies(STATUS)[0]).toMatchObject({ id: detail.id, status: "approved" });
      await act(async () => {
        answer.resolve(json(200, { updated: true }));
      });
      expect(await screen.findByText("Volunteer approved.")).toBeTruthy();
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: detail.name }));
      });
    });

    it.each([
      ["approved", ["Back to review", "Archive"]],
      ["rejected", ["Back to review"]],
      ["archived", ["Back to review"]],
      ["pending_review", ["Approve", "Reject"]],
    ] as const)("offers the moves from %s", async (status, names) => {
      await openVolunteer({ status });
      const moves = ["Approve", "Reject", "Archive", "Back to review"];
      expect(moves.filter((name) => screen.queryByRole("button", { name }))).toEqual(
        moves.filter((name) => (names as readonly string[]).includes(name)),
      );
    });

    it.each([
      [409, { code: "invalid_status" }, "The status has already changed. Check it and try again."],
      [
        409,
        { code: "needs_check" },
        "Record a cleared, current check for work with children first.",
      ],
      [
        409,
        { code: "contact_gone" },
        "This volunteer's contact has been deleted, so nothing can be changed. You can delete the volunteer.",
      ],
      [404, {}, "This volunteer no longer exists."],
    ])("says why a status was refused (%s %o)", async (status, body, words) => {
      await openVolunteer({}, { [STATUS]: () => json(status, body) });
      click("Approve");
      expect(await screen.findByText(words)).toBeTruthy();
    });

    it("ticks Identity checked and says when and by whom", async () => {
      let checked = false;
      const detail = makeDetail();
      const api = installApi({
        [LIST]: () => json(200, listBody([rowOf(detail)])),
        [READ]: () =>
          json(200, {
            volunteer: checked
              ? { ...detail, identityCheckedAt: "2026-12-20T01:00:00.000Z", identityCheckedBy: ME }
              : detail,
            documents: [],
          }),
        [IDENTITY]: () => {
          checked = true;
          return json(200, { updated: true });
        },
      });
      renderVolunteers();
      fireEvent.click(await screen.findByRole("button", { name: detail.name }));
      await screen.findByRole("heading", { name: detail.name });
      tick("Identity checked");
      expect(await screen.findByText("Ticked on 20 Dec 2026 by you.")).toBeTruthy();
      expect(api.bodies(IDENTITY)[0]).toMatchObject({ id: detail.id, checked: true });
    });

    it("lets a deleted contact's volunteer only be deleted, and says why", async () => {
      await openVolunteer({
        contactDeleted: true,
        email: null,
        phone: null,
        birthDate: null,
        checks: [makeCheck()],
      });
      expect(
        screen.getByText(
          "This volunteer's contact has been deleted, so nothing here can be changed. You can still read the record, or delete the volunteer.",
        ),
      ).toBeTruthy();
      for (const name of ["Edit", "Approve", "Reject", "Add check", "Remove", "Add documents"]) {
        expect(screen.queryByRole("button", { name })).toBeNull();
      }
      expect(
        screen.getByRole("checkbox", { name: "Identity checked" }).hasAttribute("disabled"),
      ).toBe(true);
      expect(screen.getByRole("button", { name: "Delete" }).hasAttribute("disabled")).toBe(false);
    });

    it("asks before deleting, keeps the contact, and returns to the list", async () => {
      const { api, detail } = await openVolunteer(
        {},
        { [DELETE]: () => json(200, { deleted: true }) },
      );
      click("Delete");
      const confirm = await screen.findByRole("dialog", { name: "Delete volunteer?" });
      expect(confirm.textContent).toContain("The contact stays in All Contacts.");
      fireEvent.click(within(confirm).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("Volunteer deleted.")).toBeTruthy();
      expect(api.bodies(DELETE)[0]).toMatchObject({ id: detail.id });
      await waitFor(() => {
        expect(document.activeElement?.textContent).toBe("Volunteers");
      });
    });
  });

  describe("what a check was made with, and empty details", () => {
    it("shows the name and birth date of each check, and None for a police check's state", async () => {
      await openVolunteer({
        checks: [
          makeCheck({ checkedName: "Alex Former", checkedBirthDate: "1980-04-02" }),
          makeCheck({ kind: "police", state: null, hasNumber: false, expiresOn: null }),
        ],
      });
      const table = screen.getByRole("table", { name: "Checks" });
      expect(within(table).getByRole("columnheader", { name: "Checked as" })).toBeTruthy();
      const rows = within(table).getAllByRole("row").slice(1);
      const cell = (row: HTMLElement, label: string) =>
        row.querySelector(`[data-label="${label}"]`)!;
      expect(cell(rows[0]!, "Checked as").textContent).toBe("Alex FormerBorn 2 Apr 1980");
      expect(within(rows[0]!).getByText("Born 2 Apr 1980").className).toContain(
        "whitespace-nowrap",
      );
      expect(cell(rows[1]!, "State").textContent).toBe("None");
    });

    it("tells two checks of one kind apart by the date checked", async () => {
      await openVolunteer({
        checks: [makeCheck({ checkedOn: "2026-12-28" }), makeCheck({ checkedOn: "2025-01-05" })],
      });
      for (const day of ["28 Dec 2026", "5 Jan 2025"]) {
        const which = `Working With Children Check, checked ${day}`;
        expect(screen.getByRole("button", { name: `View number of ${which}` })).toBeTruthy();
        expect(screen.getByRole("button", { name: `Remove ${which}` })).toBeTruthy();
      }
    });

    it("says None for each empty detail", async () => {
      await openVolunteer({ email: null, phone: null, birthDate: null });
      for (const term of [
        "Email",
        "Phone",
        "Birth date",
        "Previous names",
        "Emergency contact",
        "Notes",
      ]) {
        const value = screen.getByText(term, { selector: "dt" }).nextElementSibling!;
        expect(value.textContent, term).toBe("None");
        expect(value.firstElementChild?.className, term).toContain("text-muted-foreground");
      }
    });

    it("keeps the line breaks of notes", async () => {
      await openVolunteer({ notes: "First line\nSecond line" });
      const value = screen.getByText("Notes", { selector: "dt" }).nextElementSibling!;
      expect(value.firstElementChild?.className).toContain("whitespace-pre-line");
    });

    it.each([false, true])(
      "keeps focus on Identity checked while it is saved (ticked before: %s)",
      async (ticked) => {
        const answer = deferred<Response>();
        const { api } = await openVolunteer(
          ticked ? { identityCheckedAt: "2026-12-20T01:00:00.000Z", identityCheckedBy: ME } : {},
          { [IDENTITY]: () => answer.promise },
        );
        const box = screen.getByRole("checkbox", { name: "Identity checked" });
        box.focus();
        fireEvent.click(box);
        // A disabled control loses focus in a browser, which jsdom does not show.
        expect(box.hasAttribute("disabled")).toBe(false);
        fireEvent.click(box);
        expect(api.count(IDENTITY)).toBe(1);
        await act(async () => {
          answer.resolve(json(200, { updated: true }));
        });
        await settle();
        expect(document.activeElement).toBe(box);
      },
    );
  });

  describe("checks", () => {
    const addForm = async (more: Record<string, Handler> = {}) => {
      const opened = await openVolunteer({}, more);
      click("Add check");
      return { ...opened, form: await dialog("Add check") };
    };

    it("shows each check newest first, with its number hidden", async () => {
      await openVolunteer({
        checks: [
          makeCheck({ kind: "blue_card", state: "QLD", checkedOn: "2026-12-10" }),
          makeCheck({ kind: "police", state: null, hasNumber: false, expiresOn: null }),
        ],
      });
      const table = screen.getByRole("table", { name: "Checks" });
      const rows = within(table).getAllByRole("row").slice(1);
      expect(rows.map((row) => row.textContent)).toEqual([
        expect.stringContaining("Blue Card"),
        expect.stringContaining("National Police Check"),
      ]);
      expect(rows[0]!.textContent).toContain("••••••••");
      expect(within(rows[1]!).queryByRole("button", { name: /View number/ })).toBeNull();
    });

    it("views one number at a time and keeps none after leaving", async () => {
      const first = makeCheck({ kind: "blue_card", state: "QLD" });
      const second = makeCheck({ kind: "ochre_card", state: "NT" });
      const logged = vi.spyOn(console, "log");
      const { api, detail } = await openVolunteer(
        { checks: [first, second] },
        {
          [CHECK_NUMBER]: (body) => json(200, { number: body.id === first.id ? "N-111" : "N-222" }),
        },
      );
      click("View number of Blue Card, checked 1 Dec 2026");
      expect(await screen.findByText("N-111")).toBeTruthy();
      click("View number of Ochre Card, checked 1 Dec 2026");
      expect(await screen.findByText("N-222")).toBeTruthy();
      expect(screen.queryByText("N-111")).toBeNull();
      click("Hide number of Ochre Card, checked 1 Dec 2026");
      expect(screen.queryByText("N-222")).toBeNull();
      click("View number of Ochre Card, checked 1 Dec 2026");
      await screen.findByText("N-222");
      click("Back to volunteers");
      fireEvent.click(await screen.findByRole("button", { name: detail.name }));
      await screen.findByRole("table", { name: "Checks" });
      expect(screen.queryByText("N-222")).toBeNull();
      expect(api.count(CHECK_NUMBER)).toBe(3);
      expect(logged).not.toHaveBeenCalled();
      expect(window.location.href).not.toContain("N-222");
    });

    it("ignores a number that answers after another was asked for", async () => {
      const first = makeCheck({ kind: "blue_card", state: "QLD" });
      const second = makeCheck({ kind: "ochre_card", state: "NT" });
      const slow = deferred<Response>();
      await openVolunteer(
        { checks: [first, second] },
        {
          [CHECK_NUMBER]: (body) =>
            body.id === first.id ? slow.promise : json(200, { number: "N-222" }),
        },
      );
      click("View number of Blue Card, checked 1 Dec 2026");
      click("View number of Ochre Card, checked 1 Dec 2026");
      await screen.findByText("N-222");
      await act(async () => {
        slow.resolve(json(200, { number: "N-111" }));
      });
      await settle();
      expect(screen.queryByText("N-111")).toBeNull();
    });

    it("removes a check after asking", async () => {
      const check = makeCheck();
      const { api } = await openVolunteer(
        { checks: [check] },
        { [CHECK_REMOVE]: () => json(200, { removed: true }) },
      );
      click("Remove Working With Children Check, checked 1 Dec 2026");
      expect(api.count(CHECK_REMOVE)).toBe(0);
      const confirm = await screen.findByRole("dialog", { name: "Remove check?" });
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
      expect(await screen.findByText("Check removed.")).toBeTruthy();
      expect(api.bodies(CHECK_REMOVE)[0]).toMatchObject({ id: check.id });
    });

    it("fills in no expiry date, and needs the fields and the tick", async () => {
      const { api, form } = await addForm();
      expect(screen.getByLabelText<HTMLInputElement>("Expiry date").value).toBe("");
      expect(screen.getByLabelText<HTMLInputElement>("Date checked").value).toBe("");
      submit(form);
      for (const words of [
        "Choose a state.",
        "Enter the number.",
        "Choose a result.",
        "Enter the date checked.",
        "Tick the box to confirm.",
      ]) {
        expect(screen.getByText(words)).toBeTruthy();
      }
      type("Result", "cleared");
      submit(form);
      expect(screen.getByText("Enter the expiry date.")).toBeTruthy();
      expect(api.count(CHECK_ADD)).toBe(0);
    });

    it("refuses a cleared check's expiry date before the date checked, not the same day", async () => {
      const { api } = await addForm({ [CHECK_ADD]: () => json(200, { id: uuid() }) });
      const words = "The expiry date can't be before the date checked.";
      type("State", "NSW");
      type("Number", "WWC-123");
      type("Result", "cleared");
      type("Date checked", "2026-12-01");
      type("Expiry date", "2026-11-30");
      tick(CONFIRM);
      click("Save");
      expect(screen.getByText(words)).toBeTruthy();
      expect(screen.getByLabelText("Expiry date").getAttribute("aria-invalid")).toBe("true");
      expect(api.count(CHECK_ADD)).toBe(0);
      type("Expiry date", "2026-12-01");
      click("Save");
      expect(await screen.findByText("Check added.")).toBeTruthy();
      expect(api.count(CHECK_ADD)).toBe(1);
    });

    it("links to the state's own page, pairs a card with its state, and asks a police check differently", async () => {
      await addForm();
      const link = () => screen.getByRole<HTMLAnchorElement>("link", { name: /official page/ });
      expect(screen.queryByRole("link", { name: /official page/ })).toBeNull();
      type("State", "NSW");
      expect(link().href).toBe(
        "https://www.service.nsw.gov.au/transaction/check-a-working-with-children-check-status",
      );
      expect([link().target, link().rel]).toEqual(["_blank", "noopener noreferrer"]);
      type("State", "WA");
      expect(link().href).toBe("https://www.workingwithchildren.wa.gov.au/card-validation");
      type("State", "NSW");
      type("Kind", "blue_card");
      // The state the staff member chose stays.
      expect(screen.getByLabelText<HTMLSelectElement>("State").value).toBe("NSW");
      type("State", "");
      type("Kind", "working_with_children");
      type("Kind", "ochre_card");
      expect(screen.getByLabelText<HTMLSelectElement>("State").value).toBe("NT");
      type("Kind", "blue_card");
      expect(screen.getByLabelText<HTMLSelectElement>("State").value).toBe("QLD");
      type("Kind", "police");
      expect(screen.queryByLabelText("State")).toBeNull();
      expect(screen.queryByLabelText("Expiry date")).toBeNull();
      expect(link().href).toBe("https://www.afp.gov.au/our-services/national-police-checks");
      expect(screen.getByRole("checkbox", { name: "I have seen the certificate." })).toBeTruthy();
      type("Kind", "other");
      expect(screen.queryByRole("link", { name: /official page/ })).toBeNull();
    });

    it("saves once, and cannot be closed while saving", async () => {
      const answer = deferred<Response>();
      const { api, detail, form } = await addForm({ [CHECK_ADD]: () => answer.promise });
      type("State", "NSW");
      type("Number", "WWC-123");
      type("Result", "cleared");
      type("Date checked", "2026-12-01");
      type("Expiry date", "2029-12-01");
      tick(CONFIRM);
      submit(form);
      fireEvent.submit(form.querySelector("form")!);
      expect(api.count(CHECK_ADD)).toBe(1);
      expect(api.bodies(CHECK_ADD)[0]).toEqual({
        communitySlug: SLUG,
        volunteerId: detail.id,
        kind: "working_with_children",
        state: "NSW",
        number: "WWC-123",
        result: "cleared",
        checkedOn: "2026-12-01",
        expiresOn: "2029-12-01",
        confirmed: true,
      });
      fireEvent.keyDown(form, { key: "Escape" });
      await settle();
      expect(screen.getByRole("dialog", { name: "Add check" })).toBeTruthy();
      await act(async () => {
        answer.resolve(json(500));
      });
      expect(await screen.findByText("The check could not be saved. Try again.")).toBeTruthy();
      expect(screen.getByLabelText<HTMLInputElement>("Number").value).toBe("WWC-123");
    });
  });

  describe("documents", () => {
    it("uploads nothing until the box is ticked, and sends the tick", async () => {
      const { api, detail } = await openVolunteer(
        {},
        { ...uploadHandlers(), [ADD]: () => json(200, { ids: [uuid()] }) },
      );
      expect(screen.getByText(/Don't keep copies of passports or driver licences/)).toBeTruthy();
      pick(file("a.pdf"));
      click("Add documents");
      expect(screen.getByText("Tick the box to confirm before adding documents.")).toBeTruthy();
      expect(api.count(UPLOADS)).toBe(0);
      tick(TICK);
      click("Add documents");
      expect(await screen.findByText("1 document added.")).toBeTruthy();
      expect(api.bodies(UPLOADS)[0]).toMatchObject({ purpose: "volunteer_document" });
      expect(api.bodies(ADD)[0]).toMatchObject({
        volunteerId: detail.id,
        noChildDetails: true,
      });
    });

    it("refuses a text file, a big one and a full volunteer before uploading", async () => {
      expect(refusalOf(file("a.txt", "text/plain"))).toBe(
        "Only PDF, JPEG and PNG files can be added.",
      );
      expect(refusalOf(file("a.png", "image/png", 10_485_761))).toBe(
        "The file is larger than 10 MB.",
      );
      const many = Array.from({ length: 20 }, () => makeDocument());
      await openVolunteer({}, {}, many);
      expect(
        screen.getByText("This volunteer has 20 documents, which is the most it can hold."),
      ).toBeTruthy();
      expect(screen.queryByLabelText("Choose documents")).toBeNull();
    });

    it("opens a document in a new tab and removes one after asking", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const document_ = makeDocument({ name: "card.pdf" });
      const { api } = await openVolunteer(
        {},
        {
          [OPEN]: () => json(200, { url: "https://files.test/x" }),
          [REMOVE]: () => json(200, { removed: true }),
        },
        [document_],
      );
      click("card.pdf");
      await waitFor(() => {
        expect(open).toHaveBeenCalledWith("https://files.test/x", "_blank", "noopener,noreferrer");
      });
      await menu("card.pdf", "Remove");
      const confirm = await screen.findByRole("dialog", { name: "Remove document?" });
      fireEvent.click(within(confirm).getByRole("button", { name: "Remove" }));
      expect(await screen.findByText("Document removed.")).toBeTruthy();
      expect(api.bodies(REMOVE)[0]).toMatchObject({ id: document_.id });
    });

    it("lists every volunteer's documents on the Documents tab, searched by name, with more pages", async () => {
      const first = makeListed({ name: "one.pdf", volunteerName: "Alex Sample" });
      const second = makeListed({ name: "two.pdf", volunteerName: "Kit Sample" });
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [DOCS]: (body) =>
          body.cursor === undefined
            ? json(200, docsBody([first], { createdAt: first.createdAt, id: first.id }))
            : json(200, docsBody([second])),
      });
      renderVolunteers();
      fireEvent.click(await screen.findByRole("tab", { name: "Documents" }));
      expect(await screen.findByRole("button", { name: "one.pdf" })).toBeTruthy();
      expect(screen.getByText("Alex Sample")).toBeTruthy();
      click("Load more");
      expect(await screen.findByRole("button", { name: "two.pdf" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
      type("Search by volunteer name", "kit");
      await waitFor(
        () => {
          expect(api.bodies(DOCS).at(-1)).toMatchObject({ search: "kit" });
        },
        { timeout: 2000 },
      );
    });
  });

  it("drops an answer for a community that is no longer chosen", async () => {
    const slow = deferred<Response>();
    installApi({
      [LIST]: (body) =>
        body.communitySlug === SLUG
          ? slow.promise
          : json(200, listBody([makeRow({ name: "Other Person" })])),
    });
    renderVolunteers();
    await communitiesLoaded();
    chooseCommunity(OTHER_SLUG);
    await screen.findByRole("button", { name: "Other Person" });
    await act(async () => {
      slow.resolve(json(200, listBody([makeRow({ name: "Stale Person" })])));
    });
    await settle();
    expect(screen.queryByRole("button", { name: "Stale Person" })).toBeNull();
  });

  it("has no axe violations on the list, the forms, a volunteer or the Documents tab", async () => {
    const detail = makeDetail({ checks: [makeCheck()] });
    installApi({
      [LIST]: () => json(200, listBody([rowOf(detail)])),
      [READ]: () => json(200, { volunteer: detail, documents: [makeDocument()] }),
      [DOCS]: () => json(200, docsBody([makeListed()])),
    });
    const view = renderVolunteers();
    await screen.findByRole("button", { name: detail.name });
    await axeClean(view.container);
    click("Add volunteer");
    await axeClean(await dialog("Add volunteer"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    click(detail.name);
    await screen.findByRole("heading", { name: detail.name });
    await axeClean(view.container);
    click("Add check");
    await axeClean(await dialog("Add check"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    click("Back to volunteers");
    fireEvent.click(await screen.findByRole("tab", { name: "Documents" }));
    await screen.findByRole("table", { name: "Documents" });
    await axeClean(view.container);
  });
});
