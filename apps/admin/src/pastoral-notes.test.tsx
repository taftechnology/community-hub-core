import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { createMemoryRouter, Link, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AllContactsPage } from "./all-contacts";
import { BillingStatusContext } from "./billing-status";
import { CommunityProvider } from "./community";
import { FAMILY_NOTES_LINE } from "./family-line";
import { FamilyRecordsPage } from "./family-records";
import { CONFIRM_LABEL, HELP } from "./pastoral-notes";
import { defaultAccess, type PeopleAccess, PeopleAccessContext } from "./people-access";
import { chooseCommunity, installCommunitiesList } from "./test-support/communities-list";
import { deferred, installApi, json, type Handler } from "./test-support/events-harness";
import { ChooseCommunityControls } from "./test-support/test-shell";

// Everything here is synthetic. MARKER stands for a note's text.

const SLUG = "parish-test";
const OTHER_SLUG = "parish-other";
const FAMILY_A = "00000000-0000-4000-8000-0000000000a1";
const FAMILY_B = "00000000-0000-4000-8000-0000000000a2";
const PERSON = "00000000-0000-4000-8000-0000000000b1";
const NOTE_1 = "00000000-0000-4000-8000-0000000000c1";
const NOTE_2 = "00000000-0000-4000-8000-0000000000c2";
const MARKER = "Kookaburrasentinel";

const LIST = "/v1/pastoral-notes/list";
const CREATE = "/v1/pastoral-notes/create";
const UPDATE = "/v1/pastoral-notes/update";
const DELETE = "/v1/pastoral-notes/delete";

const note = (over: Record<string, unknown> = {}) => ({
  noteId: NOTE_1,
  version: 1,
  body: `${MARKER} visited\nat home`,
  writer: { kind: "member", name: "Ruth Vane" },
  createdAt: "2027-03-03T22:30:00.000Z",
  editedAt: null,
  mine: true,
  ...over,
});

const page = (notes: unknown[], nextCursor: string | null = null) =>
  json(200, { notes, nextCursor, timeZone: "Australia/Sydney" });

type Options = {
  notes?: boolean;
  restricted?: boolean;
  billing?: "ok" | "read_only";
  api?: Record<string, Handler>;
};

function show(path: "/family-records" | string, options: Options = {}) {
  const access: PeopleAccess = {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "people.view": true,
      "people.manage": true,
      "people.restricted.read": options.restricted ?? true,
      "people.pastoral_notes": options.notes ?? true,
    },
    entitlements: {
      ...defaultAccess.entitlements,
      "people.directory": true,
      "people.households": true,
    },
  };
  const api = installApi({
    "/v1/households/list": () =>
      json(200, {
        items: [
          { householdId: FAMILY_A, version: 1, label: "Quill", adultCount: 0 },
          { householdId: FAMILY_B, version: 1, label: "Tarn", adultCount: 0 },
        ],
        nextCursor: null,
      }),
    "/v1/households/read": (body) =>
      json(200, { householdId: body.householdId, version: 1, label: "Quill", adults: [] }),
    "/v1/people/list": () => json(200, { items: [], nextCursor: null }),
    "/v1/people/summary": () => json(500),
    "/v1/people/read": () =>
      json(200, {
        personId: PERSON,
        isMinor: false,
        givenName: "Mary",
        familyName: "Quill",
        version: 1,
        status: "active",
        source: "manual",
      }),
    "/v1/people/family": () => json(200, { family: { label: "Quill" } }),
    "/v1/people/activity": () => json(200, { items: [] }),
    "/v1/newsletter/subscribers/status": () => json(500),
    [LIST]: () => page([note()]),
    ...options.api,
  });
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      {
        path: "/family-records",
        element: (
          <>
            <Link to="/elsewhere">Elsewhere</Link>
            <FamilyRecordsPage />
          </>
        ),
      },
      { path: "/contacts", element: <AllContactsPage /> },
      { path: "/elsewhere", element: <p>Another screen</p> },
    ],
    { initialEntries: [path] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const view = render(
    <PeopleAccessContext.Provider value={{ access, loaded: true }}>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: {
              state: options.billing ?? "ok",
              trial_end: null,
              grace_until: null,
              canView: true,
              canManage: true,
            },
            readiness: "ready",
            refresh: vi.fn(async () => {}),
            returnMessage: null,
          }}
        >
          <ChooseCommunityControls />
          <RouterProvider router={router} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  return { ...view, api, router };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const press = (name: string | RegExp) => fireEvent.click(button(name));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const tick = () => fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
// The box of the form that holds the field, as the add form has one too.
const tickIn = (label: string) =>
  fireEvent.click(
    within(screen.getByLabelText(label).closest("form")!).getByLabelText(CONFIRM_LABEL),
  );
const heading = () => screen.getByRole("heading", { name: "Pastoral notes" });

async function openFamily(label = "Quill") {
  const view = await screen.findAllByRole("button", { name: `View ${label}` });
  fireEvent.click(view[0]!);
  await screen.findByRole("button", { name: "Show notes" });
}

async function family(options: Options = {}) {
  const view = show("/family-records", options);
  await openFamily();
  return view;
}

async function opened(options: Options = {}) {
  const view = await family(options);
  press("Show notes");
  await screen.findByRole("list", { name: "Pastoral notes" });
  return view;
}

// The text of the notes and of anything typed is in the page's fields and words only.
function expectKeptInThePage(router: { state: { location: unknown } }) {
  expect(JSON.stringify(router.state.location)).not.toContain(MARKER);
  expect(window.location.href).not.toContain(MARKER);
  expect(document.title).not.toContain(MARKER);
  expect(JSON.stringify({ ...sessionStorage, ...localStorage })).not.toContain(MARKER);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("pastoral notes panel", () => {
  it("asks nothing before Show notes, then shows each note's writer and time", async () => {
    const log = vi.spyOn(console, "log");
    const error = vi.spyOn(console, "error");
    const view = await family({
      api: {
        [LIST]: () =>
          page([
            note({ editedAt: "2027-03-05T01:00:00.000Z", version: 2 }),
            note({ noteId: NOTE_2, writer: { kind: "former", name: null }, mine: false }),
          ]),
      },
    });
    expect(view.api.count(LIST)).toBe(0);
    expect(screen.queryByText(new RegExp(MARKER))).toBeNull();

    press("Show notes");
    const list = await screen.findByRole("list", { name: "Pastoral notes" });
    expect(view.api.bodies(LIST)).toEqual([{ communitySlug: SLUG, householdId: FAMILY_A }]);
    const [first, second] = within(list).getAllByRole("listitem");
    expect(first!.textContent).toContain("Ruth Vane");
    // The community's day and time, not the browser's.
    expect(first!.textContent).toContain("4 Mar 2027, 9:30 am");
    expect(first!.textContent).toContain("Edited 5 Mar 2027");
    expect(first!.querySelector(".whitespace-pre-wrap")?.textContent).toBe(
      `${MARKER} visited\nat home`,
    );
    expect(second!.textContent).toContain("Former staff member");
    expect(within(first!).getByRole("button", { name: /^Edit note/ })).toBeTruthy();
    expect(within(second!).queryByRole("button", { name: /^Edit note/ })).toBeNull();
    expect(within(second!).getByRole("button", { name: /^Delete note/ })).toBeTruthy();
    expect(screen.getByText(HELP)).toBeTruthy();
    expectKeptInThePage(view.router);
    expect(JSON.stringify([...log.mock.calls, ...error.mock.calls])).not.toContain(MARKER);
    expect(
      (await axe.run(view.container, { rules: { region: { enabled: false } } })).violations,
    ).toEqual([]);
  });

  it("says when there are none, names a member with no name, and reads further pages", async () => {
    await family({ api: { [LIST]: () => page([]) } });
    press("Show notes");
    expect(await screen.findByText("No notes yet")).toBeTruthy();
    cleanup();
    vi.restoreAllMocks();

    const view = await opened({
      api: {
        [LIST]: (body) =>
          body.cursor === undefined
            ? page([note({ writer: { kind: "member", name: null } })], "next-page")
            : page([note({ noteId: NOTE_2, body: "Older note" })]),
      },
    });
    expect(screen.getByText("A staff member")).toBeTruthy();
    press("Show more notes");
    expect(await screen.findByText("Older note")).toBeTruthy();
    expect(view.api.bodies(LIST)[1]).toMatchObject({ cursor: "next-page" });
    expect(screen.queryByRole("button", { name: "Show more notes" })).toBeNull();
  });

  it("draws nothing and asks nothing without the permission", async () => {
    const view = show("/family-records", { notes: false });
    fireEvent.click((await screen.findAllByRole("button", { name: "View Quill" }))[0]!);
    await screen.findByRole("button", { name: "Show emergency contacts" });
    expect(screen.queryByText(/pastoral|notes/i)).toBeNull();
    expect(view.api.count(LIST)).toBe(0);
  });

  it("clears on Hide, keeps focus on the button, and drops an answer that arrives after", async () => {
    const late = deferred<Response>();
    let calls = 0;
    await opened({ api: { [LIST]: () => (++calls === 2 ? late.promise : page([note()])) } });
    press("Hide notes");
    expect(screen.queryByText(new RegExp(MARKER))).toBeNull();
    expect(document.activeElement).toBe(button("Show notes"));

    press("Show notes");
    press("Hide notes");
    await act(async () => late.resolve(page([note()])));
    expect(screen.queryByText(new RegExp(MARKER))).toBeNull();
    expect(screen.queryByRole("list", { name: "Pastoral notes" })).toBeNull();
  });

  it("starts closed for another family, dropping the first one's late answer", async () => {
    const late = deferred<Response>();
    const view = await family({
      api: { [LIST]: (body) => (body.householdId === FAMILY_A ? late.promise : page([])) },
    });
    press("Show notes");
    press("Back to list");
    await openFamily("Tarn");
    await act(async () => late.resolve(page([note()])));
    expect(screen.queryByText(new RegExp(MARKER))).toBeNull();
    expect(button("Show notes")).toBeTruthy();
    expect(view.api.count(LIST)).toBe(1);
  });

  it("clears for another community", async () => {
    await opened();
    chooseCommunity(OTHER_SLUG);
    await waitFor(() => expect(screen.queryByText(new RegExp(MARKER))).toBeNull());
  });

  it("adds a note only with the box ticked, then empties the form", async () => {
    let added = false;
    const view = await opened({
      api: {
        [LIST]: () => page(added ? [note(), note({ noteId: NOTE_2 })] : [note()]),
        [CREATE]: () => {
          added = true;
          return json(200, { noteId: NOTE_2, version: 1 });
        },
      },
    });
    press("Add note");
    expect(screen.getByText("Enter a note.")).toBeTruthy();
    type("Note", "x".repeat(5_001));
    press("Add note");
    expect(screen.getByText("A note can be up to 5,000 characters.")).toBeTruthy();
    type("Note", `${MARKER} new`);
    press("Add note");
    expect(screen.getByText("Tick the box to say the note holds no child's details.")).toBeTruthy();
    expect(view.api.count(CREATE)).toBe(0);

    tick();
    press("Add note");
    await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(2));
    expect(view.api.bodies(CREATE)).toEqual([
      { communitySlug: SLUG, householdId: FAMILY_A, body: `${MARKER} new`, noChildDetails: true },
    ]);
    expect(screen.getByLabelText("Note")).toHaveProperty("value", "");
    expect(screen.getByLabelText(CONFIRM_LABEL)).toHaveProperty("checked", false);
    expect(document.activeElement).toBe(heading());
    expectKeptInThePage(view.router);
  });

  it("says when the family can hold no more, and keeps the words", async () => {
    await opened({ api: { [CREATE]: () => json(409, { code: "too_many" }) } });
    type("Note", "One more");
    tick();
    press("Add note");
    expect(await screen.findByText("No more notes can be added. 500 is the most.")).toBeTruthy();
    expect(screen.getByLabelText("Note")).toHaveProperty("value", "One more");
  });

  it("keeps typed words after someone else changed the note, and saves over it next", async () => {
    let stored = note();
    const view = await opened({
      api: {
        [LIST]: () => page([stored]),
        [UPDATE]: (body) => {
          if (body.version === 1) {
            stored = note({ version: 2, body: "Changed elsewhere" });
            return json(409, { code: "conflict" });
          }
          return json(200, { noteId: NOTE_1, version: 3, editedAt: "2027-03-06T00:00:00.000Z" });
        },
      },
    });
    press(/^Edit note/);
    type("Edit note", `${MARKER} mine`);
    tickIn("Edit note");
    press("Save note");
    expect(await screen.findByText("Someone else changed this note")).toBeTruthy();
    expect(screen.getByText("Changed elsewhere")).toBeTruthy();
    expect(screen.getByLabelText("Edit note")).toHaveProperty("value", `${MARKER} mine`);

    press("Save note");
    await waitFor(() => expect(screen.queryByLabelText("Edit note")).toBeNull());
    expect(view.api.bodies(UPDATE)[1]).toMatchObject({ version: 2, noChildDetails: true });
    expect(screen.getByText(`${MARKER} mine`)).toBeTruthy();
    expect(screen.getByRole("list", { name: "Pastoral notes" }).textContent).toContain(
      "Edited 6 Mar 2027",
    );
    expect(document.activeElement).toBe(button(/^Edit note/));
  });

  const focusedAlert = (words: string) => {
    expect(document.activeElement?.getAttribute("role")).toBe("alert");
    expect(document.activeElement?.textContent).toContain(words);
  };

  it("puts focus on the first field with an error", async () => {
    await opened();
    press("Add note");
    expect(document.activeElement).toBe(screen.getByLabelText("Note"));
    type("Note", "Words");
    press("Add note");
    expect(document.activeElement).toBe(screen.getByLabelText(CONFIRM_LABEL));
    type("Note", "");

    press(/^Edit note/);
    type("Edit note", "");
    press("Save note");
    expect(document.activeElement).toBe(screen.getByLabelText("Edit note"));
    type("Edit note", "Words");
    press("Save note");
    const form = screen.getByLabelText("Edit note").closest("form")!;
    expect(document.activeElement).toBe(within(form).getByLabelText(CONFIRM_LABEL));
  });

  it.each([
    [500, "Unable to save. Try again."],
    [409, "No more notes can be added. 500 is the most."],
  ])("puts focus on the message after a failed add (%s)", async (status, words) => {
    await opened({ api: { [CREATE]: () => json(status) } });
    type("Note", "One more");
    tick();
    press("Add note");
    await screen.findByText(words);
    await waitFor(() => focusedAlert(words));
  });

  it.each([
    [500, "Unable to save. Try again."],
    [403, "Only the writer can change this note."],
    [404, "This note is no longer there."],
  ])("puts focus on the message after a failed save (%s)", async (status, words) => {
    const body = status === 403 ? { code: "not_note_writer" } : undefined;
    await opened({ api: { [UPDATE]: () => json(status, body) } });
    press(/^Edit note/);
    type("Edit note", "Changed");
    tickIn("Edit note");
    press("Save note");
    await screen.findByText(words);
    await waitFor(() => focusedAlert(words));
  });

  it.each(["Add note", "Save note"])(
    "moves focus to the heading when %s is refused",
    async (name) => {
      const refusal = () => json(403, { error: "recovery_session" });
      await opened({ api: { [CREATE]: refusal, [UPDATE]: refusal } });
      if (name === "Save note") {
        press(/^Edit note/);
        type("Edit note", "Changed");
        tickIn("Edit note");
      } else {
        type("Note", "One more");
        tick();
      }
      press(name);
      await screen.findByText(
        "Sign in with your authenticator app or passkey to open pastoral notes.",
      );
      await waitFor(() => expect(document.activeElement).toBe(heading()));
    },
  );

  const saveAfterConflict = async (list: Handler) => {
    const view = await opened({
      api: { [LIST]: list, [UPDATE]: () => json(409, { code: "conflict" }) },
    });
    press(/^Edit note/);
    type("Edit note", `${MARKER} mine`);
    tickIn("Edit note");
    press("Save note");
    return view;
  };

  it("says when the note was deleted meanwhile, and keeps the words", async () => {
    let calls = 0;
    await saveAfterConflict(() => page(++calls === 1 ? [note()] : []));
    expect(await screen.findByText("This note is no longer there.")).toBeTruthy();
    expect(screen.queryByText("Someone else changed this note")).toBeNull();
    expect(screen.getByLabelText("Edit note")).toHaveProperty("value", `${MARKER} mine`);
  });

  it("looks on the next page before saying a changed note is gone", async () => {
    let calls = 0;
    const newer = note({ noteId: NOTE_2, body: "Newer note", mine: false });
    const view = await saveAfterConflict((body) => {
      if (++calls === 1) {
        return page([note()]);
      }
      return body.cursor === undefined
        ? page([newer], "next-page")
        : page([note({ version: 2, body: "Changed elsewhere" })]);
    });
    expect(await screen.findByText("Someone else changed this note")).toBeTruthy();
    expect(screen.getByText("Changed elsewhere")).toBeTruthy();
    expect(screen.queryByText("This note is no longer there.")).toBeNull();
    expect(view.api.bodies(LIST)[2]).toMatchObject({ cursor: "next-page" });
  });

  it("deletes after asking", async () => {
    const view = await opened({ api: { [DELETE]: () => json(200, { deleted: true }) } });
    press(/^Delete note/);
    const dialog = await screen.findByRole("dialog");
    expect(dialog!.textContent).toContain("The note is gone for good.");
    expect(view.api.count(DELETE)).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("No notes yet")).toBeTruthy();
    expect(view.api.bodies(DELETE)).toEqual([
      { communitySlug: SLUG, householdId: FAMILY_A, noteId: NOTE_1 },
    ]);
    await waitFor(() => expect(document.activeElement).toBe(heading()));
  });

  it.each([
    [403, undefined, "You do not have access to these notes."],
    [
      403,
      { error: "recovery_session" },
      "Sign in with your authenticator app or passkey to open pastoral notes.",
    ],
  ])("says why it was refused (%s %j)", async (status, body, words) => {
    await family({ api: { [LIST]: () => json(status, body) } });
    press("Show notes");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByLabelText("Note")).toBeNull();
  });

  it("can be read and not written in a read-only community", async () => {
    await opened({ billing: "read_only" });
    expect(screen.getByText(/visited/)).toBeTruthy();
    for (const name of ["Add note", /^Edit note/, /^Delete note/]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByLabelText("Note")).toBeNull();
  });

  it.each(["Hide notes", "Back to list"])("asks before %s loses typed words", async (name) => {
    await opened();
    type("Note", `${MARKER} unsaved`);
    press(name);
    let dialog = await screen.findByRole("dialog");
    expect(dialog!.textContent).toContain("Leave without saving?");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByLabelText("Note")).toHaveProperty("value", `${MARKER} unsaved`);

    press(name);
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Leave" }));
    await waitFor(() => expect(screen.queryByLabelText("Note")).toBeNull());
  });

  it("asks before a link or a closed tab loses typed words", async () => {
    const view = await opened();
    const closing = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(closing()).toBe(false);
    type("Note", "Unsaved");
    expect(closing()).toBe(true);
    fireEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    const dialog = await screen.findByRole("dialog");
    expect(view.router.state.location.pathname).toBe("/family-records");
    fireEvent.click(within(dialog).getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Another screen")).toBeTruthy();
  });

  it("asks before another note's Edit loses the words in hand", async () => {
    await opened({
      api: { [LIST]: () => page([note(), note({ noteId: NOTE_2, body: "Second note" })]) },
    });
    const edits = () => screen.getAllByRole("button", { name: /^Edit note/ });
    fireEvent.click(edits()[0]!);
    type("Edit note", "Half written");
    fireEvent.click(edits()[0]!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByLabelText("Edit note")).toHaveProperty("value", "Half written");

    fireEvent.click(edits()[0]!);
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave" }),
    );
    await waitFor(() =>
      expect(screen.getByLabelText("Edit note")).toHaveProperty("value", "Second note"),
    );
  });

  it("is on a contact's page, with the line about the family's notes", async () => {
    const view = show(`/contacts?person=${PERSON}`);
    expect(await screen.findByText(FAMILY_NOTES_LINE)).toBeTruthy();
    press("Show notes");
    await screen.findByRole("list", { name: "Pastoral notes" });
    expect(view.api.bodies(LIST)).toEqual([{ communitySlug: SLUG, personId: PERSON }]);

    type("Note", "Unsaved");
    press("Back to list");
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Leave" }),
    );
    await waitFor(() => expect(view.router.state.location.search).toBe(""));
    expect(screen.queryByText(new RegExp(MARKER))).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves the family line as it was without the permission", async () => {
    show(`/contacts?person=${PERSON}`, { notes: false });
    expect(await screen.findByText("Member in Quill")).toBeTruthy();
    expect(screen.queryByText(FAMILY_NOTES_LINE)).toBeNull();
    expect(screen.queryByRole("button", { name: "Show notes" })).toBeNull();
  });
});
