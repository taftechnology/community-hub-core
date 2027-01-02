import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BillingStatusContext } from "./billing-status";
import { BulletinsPage } from "./bulletins";
import { CommunityProvider, useCommunity } from "./community";
import { DeletedList } from "./deleted-list";
import { type DeletedKind, purgeDay } from "./deleted-items-api";
import { EventsPage } from "./events";
import { FormsPage } from "./forms";
import { NoticesPage } from "./notices";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "./people-access";
import { RecordsPage } from "./records";
import { markCommunitySuspended, resetSuspendedCommunities } from "./suspended-communities";
import * as bulletin from "./test-support/bulletins-harness";
import {
  chooseCommunity,
  communitiesLoaded,
  installCommunitiesList,
} from "./test-support/communities-list";
import {
  deferred,
  detailOf as eventDetail,
  type Handler,
  installApi,
  json,
  listBody as eventList,
  makeEvent,
  OTHER_SLUG,
  SLUG,
} from "./test-support/events-harness";
import * as form from "./test-support/forms-harness";
import * as notice from "./test-support/notices-harness";
import * as record from "./test-support/records-harness";
import { ChooseCommunityControls } from "./test-support/test-shell";
import * as volunteer from "./test-support/volunteers-harness";
import { VolunteersPage } from "./volunteers";

// The Deleted lists of the six screens (ADR 0056).

const ALL_ACCESS: PeopleAccess = {
  ...defaultAccess,
  permissions: {
    ...defaultAccess.permissions,
    "bulletins.manage": true,
    "notices.manage": true,
    "events.manage": true,
    "records.manage": true,
    "volunteers.manage": true,
    "forms.manage": true,
    "enquiries.view": true,
  },
  entitlements: {
    ...defaultAccess.entitlements,
    "module.engagement": true,
    "module.records": true,
    "module.volunteers": true,
    "module.forms": true,
  },
};

const noticeRow = () => notice.makeNotice({ title: "Fete Update" });
const bulletinRow = () => bulletin.makeRow({ title: "Sunday sheet" });
const eventRow = () => makeEvent({ title: "Parish picnic" });
const recordRow = () => record.makeRecord({ title: "Insurance" });
const volunteerRow = () => volunteer.makeRow({ name: "Alex Sample" });
const formRow = () => form.makeForm({ title: "Contact us", submissionCount: 0 });

interface ScreenCase {
  kind: DeletedKind;
  base: string;
  element: ReactNode;
  list: () => unknown;
  /** Labels and button names on the normal list that the Deleted list does not have. */
  normalOnly: { labels: string[]; buttons: string[] };
  empty: string;
  restored: (title: string) => string;
}

const CASES: ScreenCase[] = [
  {
    kind: "notices",
    base: "/v1/engagement/notices",
    element: <NoticesPage />,
    list: () => notice.listBody([noticeRow()]),
    normalOnly: {
      labels: ["Search notices", "Category"],
      buttons: ["Create notice", "Export CSV"],
    },
    empty: "No deleted notices.",
    restored: (t) => `"${t}" was restored. It is switched off.`,
  },
  {
    kind: "bulletins",
    base: "/v1/engagement/bulletins",
    element: <BulletinsPage />,
    list: () => bulletin.listBody([bulletinRow()]),
    normalOnly: {
      labels: ["Search by title", "Publish date from", "Publish date to"],
      buttons: ["Create bulletin", "Export CSV"],
    },
    empty: "No deleted bulletins.",
    restored: (t) => `"${t}" was restored as a draft, or archived if it was archived before.`,
  },
  {
    kind: "events",
    base: "/v1/engagement/events",
    element: <EventsPage />,
    list: () => eventList([eventRow()]),
    normalOnly: {
      labels: ["Search events", "Category"],
      buttons: ["Create event", "Export CSV"],
    },
    empty: "No deleted events.",
    restored: (t) => `"${t}" was restored as a draft, with its pictures and RSVPs.`,
  },
  {
    kind: "records",
    base: "/v1/records",
    element: <RecordsPage />,
    list: () => record.listBody([recordRow()]),
    normalOnly: { labels: ["Search by title", "Due date range"], buttons: ["Add record"] },
    empty: "No deleted records.",
    restored: (t) => `"${t}" was restored. Its status follows its due date.`,
  },
  {
    kind: "volunteers",
    base: "/v1/volunteers",
    element: <VolunteersPage />,
    list: () => volunteer.listBody([volunteerRow()]),
    normalOnly: {
      labels: ["Search by name or email", "Check", "Added"],
      buttons: ["Add volunteer"],
    },
    empty: "No deleted volunteers.",
    restored: (t) => `"${t}" was restored, with their checks and documents.`,
  },
  {
    kind: "forms",
    base: "/v1/forms",
    element: <FormsPage onCreate={() => {}} />,
    list: () => form.listBody([formRow()]),
    normalOnly: { labels: ["Search forms"], buttons: ["Create form"] },
    empty: "No deleted forms.",
    restored: (t) => `"${t}" was restored. It is inactive, or a draft if it was never published.`,
  },
];

const byKind = (kind: DeletedKind) => CASES.find((entry) => entry.kind === kind)!;

let idCounter = 0;
function deletedRow(over: Record<string, unknown> = {}) {
  idCounter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(9000 + idCounter).padStart(12, "0")}`,
    title: `Gone ${String(idCounter)}`,
    deletedBy: "Sam Example",
    deletedAt: "2027-01-01T02:00:00.000Z",
    purgeAfter: "2027-01-31T02:00:00.000Z",
    ...over,
  };
}

const page = (items: unknown[], nextCursor: string | null = null) =>
  json(200, { items, nextCursor });

function handlersFor(entry: ScreenCase, more: Record<string, Handler> = {}) {
  return {
    [`${entry.base}/list`]: () => json(200, entry.list()),
    [`${entry.base}/deleted/list`]: () => page([deletedRow({ title: "Old thing" })]),
    "/v1/forms/origins/get": () => json(200, { origins: [] }),
    ...more,
  };
}

interface Options {
  access?: PeopleAccess;
  billing?: "ok" | "read_only";
}

function Providers({ access, billing, children }: Options & { children: ReactNode }) {
  return (
    <PeopleAccessContext.Provider value={{ access: access ?? ALL_ACCESS, loaded: true }}>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: {
              state: billing ?? "ok",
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
          {children}
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

async function open(element: ReactNode, options: Options = {}) {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const router = createMemoryRouter([{ path: "/", element }], { initialEntries: ["/"] });
  const view = render(
    <Providers {...options}>
      <RouterProvider router={router} />
    </Providers>,
  );
  await communitiesLoaded();
  await settle();
  return view;
}

const status = () => screen.getByLabelText("Status") as HTMLSelectElement;
const hasDeletedOption = () =>
  Array.from(status().options).some((option) => option.textContent === "Deleted");

async function choose(value: string): Promise<void> {
  fireEvent.change(status(), { target: { value } });
  await settle();
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const noButton = (name: string | RegExp) => screen.queryByRole("button", { name });

async function press(name: string | RegExp): Promise<void> {
  fireEvent.click(button(name));
  await settle();
}

const heading = () => screen.getByRole("heading", { level: 1 });

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  resetSuspendedCommunities();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(CASES)("the Deleted list of $kind", (entry) => {
  it("is a choice of the status filter that lists what was deleted", async () => {
    const api = installApi(handlersFor(entry));
    await open(entry.element);
    expect(hasDeletedOption()).toBe(true);

    await choose("deleted");

    expect(api.bodies(`${entry.base}/deleted/list`)).toEqual([{ communitySlug: SLUG }]);
    const table = screen.getByRole("table", { name: `Deleted ${entry.kind}` });
    expect(within(table).getByText("Old thing")).toBeTruthy();
    expect(within(table).getByText("Sam Example")).toBeTruthy();
    expect(button("Restore Old thing")).toBeTruthy();
    expect(button("Delete now: Old thing")).toBeTruthy();
    // The server is never asked to filter the normal list by "deleted".
    expect(api.bodies(`${entry.base}/list`).some((body) => body.status === "deleted")).toBe(false);
  });

  it("hides what does not apply, and brings it back with a fresh list", async () => {
    const api = installApi(handlersFor(entry));
    await open(entry.element);
    for (const label of entry.normalOnly.labels) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    for (const name of entry.normalOnly.buttons) {
      expect(button(name)).toBeTruthy();
    }

    const select = status();
    await choose("deleted");
    expect(status()).toBe(select);

    for (const label of entry.normalOnly.labels) {
      expect(screen.queryByLabelText(label)).toBeNull();
    }
    for (const name of entry.normalOnly.buttons) {
      expect(noButton(name)).toBeNull();
    }
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getAllByRole("table")).toHaveLength(1);
    const before = api.count(`${entry.base}/list`);

    await choose(entry.kind === "bulletins" ? "all" : "");

    for (const label of entry.normalOnly.labels) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    for (const name of entry.normalOnly.buttons) {
      expect(button(name)).toBeTruthy();
    }
    expect(screen.queryByRole("table", { name: `Deleted ${entry.kind}` })).toBeNull();
    expect(api.count(`${entry.base}/list`)).toBe(before + 1);
  });

  it("shows a read-only community the list without the buttons", async () => {
    installApi(handlersFor(entry));
    await open(entry.element, { billing: "read_only" });
    expect(hasDeletedOption()).toBe(true);

    await choose("deleted");

    expect(screen.getByText("Old thing")).toBeTruthy();
    expect(noButton(/^Restore /)).toBeNull();
    expect(noButton(/^Delete now/)).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Actions" })).toBeNull();
  });

  it("says when nothing was deleted", async () => {
    installApi(handlersFor(entry, { [`${entry.base}/deleted/list`]: () => page([]) }));
    await open(entry.element);
    await choose("deleted");
    expect(screen.getByText(entry.empty)).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("restores without asking, says how it came back and moves focus to the title", async () => {
    let restored = false;
    const row = deletedRow({ title: "Old thing" });
    const api = installApi(
      handlersFor(entry, {
        [`${entry.base}/deleted/list`]: () =>
          page(restored ? [] : [row, deletedRow({ title: "Other" })]),
        [`${entry.base}/restore`]: () => {
          restored = true;
          return json(204);
        },
      }),
    );
    await open(entry.element);
    await choose("deleted");

    await press("Restore Old thing");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.bodies(`${entry.base}/restore`)).toEqual([{ communitySlug: SLUG, id: row.id }]);
    expect(screen.queryByText("Old thing")).toBeNull();
    expect(screen.getByText("Other")).toBeTruthy();
    const said = screen.getAllByText(entry.restored("Old thing"));
    expect(said).toHaveLength(1);
    expect(said[0]!.closest('[role="status"]')).not.toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(heading());
    });
  });
});

describe("who is offered the Deleted list", () => {
  it("is not offered to a person who may only approve notices", async () => {
    const entry = byKind("notices");
    installApi(handlersFor(entry));
    await open(entry.element, {
      access: {
        ...ALL_ACCESS,
        permissions: {
          ...ALL_ACCESS.permissions,
          "notices.manage": false,
          "notices.approve": true,
        },
      },
    });
    expect(hasDeletedOption()).toBe(false);
  });

  it("is offered to staff who manage forms without reading enquiries", async () => {
    const entry = byKind("forms");
    installApi(handlersFor(entry));
    await open(entry.element, {
      access: {
        ...ALL_ACCESS,
        permissions: { ...ALL_ACCESS.permissions, "enquiries.view": false },
      },
    });
    expect(hasDeletedOption()).toBe(true);
  });

  it.each(["notices", "bulletins", "events"] as const)(
    "is not offered in a support session on %s",
    async (kind) => {
      const entry = byKind(kind);
      installApi(handlersFor(entry));
      sessionStorage.setItem(
        "community-hub.support-session",
        JSON.stringify({ slug: SLUG, name: "Parish" }),
      );
      await open(entry.element);
      expect(hasDeletedOption()).toBe(false);
    },
  );
});

describe.each(CASES)("changing community on the Deleted list of $kind", (entry) => {
  it("puts the status filter back and drops a late answer", async () => {
    const late = deferred<Response>();
    const api = installApi(
      handlersFor(entry, {
        [`${entry.base}/deleted/list`]: (body) =>
          body.communitySlug === SLUG ? late.promise : page([]),
      }),
    );
    await open(entry.element);
    await choose("deleted");

    chooseCommunity(OTHER_SLUG);
    await settle();
    late.resolve(page([deletedRow({ title: "Left behind" })]));
    await settle();

    expect(status().value).toBe(entry.kind === "bulletins" ? "all" : "");
    expect(screen.queryByText("Left behind")).toBeNull();
    expect(screen.queryByRole("table", { name: `Deleted ${entry.kind}` })).toBeNull();
    expect(api.count(`${entry.base}/deleted/list`)).toBe(1);
  });
});

// Behaviour of the shared list, the same for all six.
describe("the Deleted list itself", () => {
  const BASE = "/v1/records";
  const LIST = `${BASE}/deleted/list`;
  const RESTORE = `${BASE}/restore`;
  const NOW = `${BASE}/delete-now`;

  const list = (kind: DeletedKind = "records") => (
    <>
      <h1 tabIndex={-1}>Screen</h1>
      <DeletedList kind={kind} slug={SLUG} timeZone="Australia/Sydney" />
    </>
  );

  it("says it is loading, then offers to try again when it cannot be read", async () => {
    const first = deferred<Response>();
    let calls = 0;
    installApi({ [LIST]: () => (++calls === 1 ? first.promise : page([deletedRow()])) });
    await open(list());
    expect(screen.getByText("Loading deleted records")).toBeTruthy();

    first.resolve(json(500));
    await settle();
    expect(screen.getByText("Deleted records could not be loaded.")).toBeTruthy();

    await press("Retry");
    expect(screen.getByRole("table", { name: "Deleted records" })).toBeTruthy();
  });

  it("says when the network is away", async () => {
    installApi({
      [LIST]: () => {
        throw new TypeError("offline");
      },
    });
    await open(list());
    expect(
      screen.getByText("You seem to be offline. Check your connection and try again."),
    ).toBeTruthy();
  });

  const Here = () => {
    const { slug } = useCommunity();
    return (
      <>
        <h1 tabIndex={-1}>Screen</h1>
        <input aria-label="Elsewhere" />
        <DeletedList kind="records" slug={slug} timeZone="Australia/Sydney" />
      </>
    );
  };

  it("drops a list that arrives after the community was left", async () => {
    const late = deferred<Response>();
    installApi({
      [LIST]: (body) =>
        body.communitySlug === SLUG ? late.promise : page([deletedRow({ title: "Theirs" })]),
    });
    await open(<Here />);
    chooseCommunity(OTHER_SLUG);
    await settle();

    late.resolve(page([deletedRow({ title: "Mine" })]));
    await settle();

    expect(screen.getByText("Theirs")).toBeTruthy();
    expect(screen.queryByText("Mine")).toBeNull();
  });

  it("pages with the cursor and back again", async () => {
    const api = installApi({
      [LIST]: (body) =>
        body.cursor === "c2"
          ? page([deletedRow({ title: "Second page" })])
          : page([deletedRow({ title: "First page" })], "c2"),
    });
    await open(list());
    expect(noButton("Previous page")).toBeNull();

    await press("Next page");
    expect(screen.getByText("Second page")).toBeTruthy();
    expect(noButton("Next page")).toBeNull();
    expect(api.bodies(LIST)[1]).toEqual({ communitySlug: SLUG, cursor: "c2" });

    await press("Previous page");
    expect(screen.getByText("First page")).toBeTruthy();
    expect(api.bodies(LIST)[2]).toEqual({ communitySlug: SLUG });
  });

  it.each(["Next page", "Previous page"])(
    "moves focus to the title after %s, whose button goes",
    async (name) => {
      installApi({
        [LIST]: (body) =>
          body.cursor === "c2"
            ? page([deletedRow({ title: "Second" })])
            : page([deletedRow({ title: "First" })], "c2"),
      });
      await open(list());
      if (name === "Previous page") {
        await press("Next page");
        screen.getByRole("button", { name: /^Restore / }).focus();
      }
      button(name).focus();

      await press(name);

      await waitFor(() => {
        expect(document.activeElement).toBe(heading());
      });
    },
  );

  it("moves focus to the title after Retry, whose button goes", async () => {
    let calls = 0;
    installApi({ [LIST]: () => (++calls === 1 ? json(500) : page([deletedRow()])) });
    await open(list());
    button("Retry").focus();

    await press("Retry");

    await waitFor(() => {
      expect(document.activeElement).toBe(heading());
    });
  });

  it("goes back to the start when the last row of a later page is restored", async () => {
    const api = installApi({
      [LIST]: (body) =>
        body.cursor === "c2"
          ? page([deletedRow({ title: "Last" })])
          : page([deletedRow({ title: "First" })], "c2"),
      [RESTORE]: () => json(204),
    });
    await open(list());
    await press("Next page");

    await press("Restore Last");

    expect(screen.getByText("First")).toBeTruthy();
    expect(api.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG });
  });

  it.each([
    ["forms", "slug_taken", "Another form uses this address. Change that one first."],
    ["volunteers", "already_volunteer", "This contact is a volunteer already."],
    ["volunteers", "contact_deleted", "Their contact is deleted. Restore the contact first."],
    [
      "records",
      "limit_reached",
      "Your community has 500 records, which is the most it can hold. Delete one you no longer need.",
    ],
    [
      "volunteers",
      "limit_reached",
      "Your community has 1,000 volunteers, which is the most it can hold. Delete one you no longer need.",
    ],
    [
      "forms",
      "limit_reached",
      "Your community has 200 forms, which is the most it can hold. Delete one you no longer need.",
    ],
  ] as const)("says why %s refused %s and keeps the row", async (kind, code, words) => {
    const base = byKind(kind).base;
    installApi({
      [`${base}/deleted/list`]: () => page([deletedRow({ title: "Kept" })]),
      [`${base}/restore`]: () => json(409, { error: code }),
    });
    await open(list(kind));
    button("Restore Kept").focus();

    await press("Restore Kept");

    expect(screen.getByRole("alert").textContent).toBe(words);
    expect(screen.getByText("Kept")).toBeTruthy();
    expect(document.activeElement).toBe(button("Restore Kept"));
  });

  it("reads the list again when an item cannot be restored any more", async () => {
    let calls = 0;
    const api = installApi({
      [LIST]: () => page(++calls === 1 ? [deletedRow({ title: "Gone" })] : []),
      [RESTORE]: () => json(409, { error: "not_restorable" }),
    });
    await open(list());

    await press("Restore Gone");

    expect(screen.getByRole("alert").textContent).toBe(
      "This can't be restored. Its time is up, or somebody else has restored or deleted it.",
    );
    expect(api.count(LIST)).toBe(2);
    expect(screen.getByText("No deleted records.")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(heading());
    });
  });

  it.each([
    [500, undefined, '"Kept" could not be restored. Try again.'],
    [403, undefined, "You do not have permission to do that."],
    [402, undefined, "Your subscription is read-only, so nothing was changed."],
    [423, undefined, "This community is suspended, so nothing was changed."],
  ])("keeps the row when restore answers %s", async (code, body, words) => {
    installApi({
      [LIST]: () => page([deletedRow({ title: "Kept" })]),
      [RESTORE]: () => json(code, body),
    });
    await open(list());
    await press("Restore Kept");
    expect(screen.getByRole("alert").textContent).toBe(words);
    expect(screen.getByText("Kept")).toBeTruthy();
  });

  it("asks before deleting for good, and Cancel returns to the button", async () => {
    const api = installApi({ [LIST]: () => page([deletedRow({ title: "Kept" })]) });
    await open(list());
    button("Delete now: Kept").focus();

    await press("Delete now: Kept");

    const dialog = screen.getByRole("dialog", { name: "Delete for good?" });
    expect(
      within(dialog).getByText(
        '"Kept" is deleted for good now. This can\'t be undone. Its documents go with it.',
      ),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await settle();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.calls.filter((call) => call.path === NOW)).toHaveLength(0);
    await waitFor(() => {
      expect(document.activeElement).toBe(button("Delete now: Kept"));
    });
  });

  it.each([
    ["notices", '"Kept" is deleted for good now. This can\'t be undone.'],
    [
      "bulletins",
      "\"Kept\" is deleted for good now. This can't be undone. A PDF bulletin's file goes with it.",
    ],
    [
      "events",
      '"Kept" is deleted for good now. This can\'t be undone. Its pictures and RSVPs go with it.',
    ],
    [
      "volunteers",
      '"Kept" is deleted for good now. This can\'t be undone. Their checks and documents go with them. The contact stays in All Contacts.',
    ],
    [
      "forms",
      '"Kept" is deleted for good now. This can\'t be undone. Its submissions and their attachments go with it.',
    ],
  ] as const)("says what goes with %s", async (kind, words) => {
    installApi({
      [`${byKind(kind).base}/deleted/list`]: () => page([deletedRow({ title: "Kept" })]),
    });
    await open(list(kind));
    await press("Delete now: Kept");
    expect(screen.getByText(words)).toBeTruthy();
  });

  it("deletes for good once, however often it is pressed", async () => {
    const answer = deferred<Response>();
    const row = deletedRow({ title: "Gone" });
    const api = installApi({
      [LIST]: () => page([row, deletedRow({ title: "Stays" })]),
      [NOW]: () => answer.promise,
    });
    await open(list());
    await press("Delete now: Gone");
    const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: "Delete now" });

    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await settle();
    // Cancel does not hide an action that is on its way, or what it answers.
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await settle();
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(api.calls.filter((call) => call.path === NOW)).toEqual([
      { path: NOW, body: { communitySlug: SLUG, id: row.id } },
    ]);

    answer.resolve(json(204));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("Gone")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe('"Gone" was deleted for good.');
    await waitFor(() => {
      expect(document.activeElement).toBe(heading());
    });
  });

  it("disables every button while one action runs", async () => {
    const answer = deferred<Response>();
    const api = installApi({
      [LIST]: () => page([deletedRow({ title: "One" }), deletedRow({ title: "Two" })]),
      [RESTORE]: () => answer.promise,
    });
    await open(list());
    await press("Restore One");

    for (const name of ["Restore One", "Delete now: One", "Restore Two", "Delete now: Two"]) {
      expect(button(name).getAttribute("aria-disabled")).toBe("true");
    }
    await press("Restore Two");
    await press("Delete now: Two");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.calls.filter((call) => call.path === RESTORE)).toHaveLength(1);
  });

  it.each([
    [402, "Your subscription is read-only, so nothing was changed."],
    [423, "This community is suspended, so nothing was changed."],
  ])("closes the dialog and says why when delete now answers %s", async (code, words) => {
    installApi({
      [LIST]: () => page([deletedRow({ title: "Kept" })]),
      [NOW]: () => {
        // As the shared call does for a suspended community.
        if (code === 423) {
          markCommunitySuspended(SLUG);
        }
        return json(code);
      },
    });
    await open(list());
    await press("Delete now: Kept");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete now" }));
    await settle();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(words);
    expect(screen.getByText("Kept")).toBeTruthy();
  });

  it("keeps the dialog and the row when delete now fails in an unknown way", async () => {
    installApi({
      [LIST]: () => page([deletedRow({ title: "Kept" })]),
      [NOW]: () => json(500),
    });
    await open(list());
    await press("Delete now: Kept");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete now" }));
    await settle();

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert").textContent).toBe(
      '"Kept" could not be deleted. Try again.',
    );
    expect(screen.getByText("Kept")).toBeTruthy();
  });

  it("closes the dialog and reads the list again when it is already gone", async () => {
    let calls = 0;
    installApi({
      [LIST]: () => page(++calls === 1 ? [deletedRow({ title: "Gone" })] : []),
      [NOW]: () => json(409, { error: "not_restorable" }),
    });
    await open(list());
    await press("Delete now: Gone");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Delete now" }));
    await settle();

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("alert").textContent).toBe(
      "This can't be deleted now. Its time is up, or somebody else has restored or deleted it.",
    );
    expect(screen.getByText("No deleted records.")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(heading());
    });
  });

  it("tells rows with the same title apart", async () => {
    installApi({
      [LIST]: () =>
        page([
          deletedRow({ title: "Notice", deletedAt: "2027-01-01T02:00:00.000Z" }),
          deletedRow({ title: "Notice", deletedAt: "2027-01-01T03:00:00.000Z" }),
          // A bulk delete gives the same moment.
          deletedRow({ title: "Twin", deletedAt: "2027-01-01T02:00:00.000Z" }),
          deletedRow({ title: "Twin", deletedAt: "2027-01-01T02:00:00.000Z" }),
        ]),
    });
    await open(list());
    const names = screen
      .getAllByRole("button", { name: /^Restore / })
      .map((element) => element.getAttribute("aria-label")!);
    expect(new Set(names).size).toBe(4);
    expect(names[0]).toMatch(/^Restore Notice, deleted .*2027/);
    expect(names[2]).toMatch(/^Restore Twin, deleted .*, 1 of 2$/);
    expect(names[3]).toMatch(/^Restore Twin, deleted .*, 2 of 2$/);
  });

  it("leaves focus and billing alone for an answer that comes after the list is gone", async () => {
    const answer = deferred<Response>();
    installApi({
      "/v1/records/deleted/list": (body) =>
        page([deletedRow({ title: body.communitySlug === SLUG ? "Mine" : "Theirs" })]),
      [RESTORE]: () => answer.promise,
    });
    await open(<Here />);
    await press("Restore Mine");
    chooseCommunity(OTHER_SLUG);
    await settle();
    screen.getByLabelText("Elsewhere").focus();

    answer.resolve(json(204));
    await settle();

    expect(document.activeElement).toBe(screen.getByLabelText("Elsewhere"));
    expect(screen.getByText("Theirs")).toBeTruthy();
    expect(screen.queryByText(/was restored/)).toBeNull();
  });
});

// Each screen's Delete question says when the item goes for good: 720 hours from now.
describe("the delete questions", () => {
  // The day as the screens write it, from a calendar date, whatever the Node version spells.
  const day = (iso: string) =>
    new Intl.DateTimeFormat("en-AU", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    }).format(new Date(`${iso}T00:00:00Z`));
  const kept = (iso: string) =>
    `It is hidden now and can be restored until ${day(iso)}. Then it is deleted for good.`;
  const keptMany = (iso: string) =>
    `They are hidden now and can be restored until ${day(iso)}. Then they are deleted for good.`;

  it.each([
    ["across a month and a year", "2026-12-15T02:00:00Z", "Australia/Sydney", "2027-01-14"],
    // 20 March 00:30 in Sydney; daylight saving ends on 4 April.
    ["across the end of daylight saving", "2027-03-19T13:30:00Z", "Australia/Sydney", "2027-04-18"],
    // 15 September 23:30 in Sydney; daylight saving starts on 3 October.
    [
      "across the start of daylight saving",
      "2027-09-15T13:30:00Z",
      "Australia/Sydney",
      "2027-10-16",
    ],
    ["in the zone asked for", "2026-12-15T13:30:00Z", "Australia/Sydney", "2027-01-15"],
    ["in another zone", "2026-12-15T13:30:00Z", "UTC", "2027-01-14"],
  ])("counts 720 hours %s", (_name, now, zone, expected) => {
    expect(purgeDay(zone, Date.parse(now))).toBe(day(expected));
  });

  // 20 March 00:30 in Sydney: 720 hours later is 18 April, 30 calendar days later is 19 April.
  function clock(zone = "Australia/Sydney"): void {
    vi.stubEnv("TZ", zone);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-19T13:30:00Z"));
  }
  const UNTIL = "2027-04-18";

  const asked = () => screen.getByRole("dialog");
  const says = (text: string) => {
    expect(within(asked()).getByText(text)).toBeTruthy();
    expect(asked().textContent).not.toContain("cannot be undone");
  };

  async function menu(row: string): Promise<void> {
    await press(`Actions for ${row}`);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    await settle();
  }

  it("of a notice, of several and on its page", async () => {
    clock();
    const row = noticeRow();
    installApi({
      "/v1/engagement/notices/list": () => json(200, notice.listBody([row])),
      "/v1/engagement/notices/view": () => json(200, notice.detailOf(row)),
    });
    await open(<NoticesPage />);
    const one = `Are you sure you want to delete this notice? ${kept(UNTIL)}`;

    await menu(row.title);
    says(one);
    await press("Cancel");

    fireEvent.click(screen.getByRole("checkbox", { name: `Select ${row.title}` }));
    await press("Delete selected");
    says(kept(UNTIL));
    await press("Cancel");

    await press(`Actions for ${row.title}`);
    fireEvent.click(await screen.findByRole("menuitem", { name: "View" }));
    await settle();
    await press("Delete");
    says(one);
  });

  it("of several notices at once", async () => {
    clock();
    installApi({
      "/v1/engagement/notices/list": () =>
        json(200, notice.listBody([noticeRow(), notice.makeNotice({ title: "Second" })])),
    });
    await open(<NoticesPage />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all notices on this page" }));
    await press("Delete selected");
    says(keptMany(UNTIL));
  });

  it("of a bulletin and of several", async () => {
    clock();
    const row = bulletinRow();
    installApi({
      "/v1/engagement/bulletins/list": () =>
        json(200, bulletin.listBody([row, bulletin.makeRow({ title: "Second" })])),
    });
    await open(<BulletinsPage />);
    const file = "A PDF bulletin's file is removed from the public site.";

    await press(`Delete ${row.title}`);
    says(`${kept(UNTIL)} ${file}`);
    await press("Cancel");

    fireEvent.click(screen.getByRole("checkbox", { name: "Select all shown bulletins" }));
    await press("Delete selected (2)");
    says(`${keptMany(UNTIL)} ${file}`);
  });

  it.each([
    [0, ""],
    [1, " Its 1 RSVP goes with it."],
    [14, " Its 14 RSVPs go with it."],
  ])("of an event with %s RSVPs, on the list and on its page", async (total, extra) => {
    clock();
    const row = makeEvent({ title: "Picnic", rsvpTotal: total });
    installApi({
      "/v1/engagement/events/list": () => json(200, eventList([row])),
      "/v1/engagement/events/view": () => json(200, eventDetail(row)),
    });
    await open(<EventsPage />);
    const words = `Delete this event? ${kept(UNTIL)}${extra}`;

    await menu(row.title);
    says(words);
    await press("Cancel");

    await press(row.title);
    await press("Delete");
    says(words);
  });

  it("of a record, on the list and on its page, by the community's zone", async () => {
    // 20 March 00:30 in Sydney while the browser is in UTC, where it is still 19 March.
    clock("UTC");
    const row = recordRow();
    installApi({
      "/v1/records/list": () => json(200, record.listBody([row])),
      "/v1/records/read": () => json(200, { record: row, documents: [] }),
    });
    await open(<RecordsPage />);
    const words = `Delete "Insurance"? ${kept(UNTIL)} Its documents go with it.`;

    await menu("Insurance");
    says(words);
    await press("Cancel");

    await press("Insurance");
    await press("Delete");
    says(words);
  });

  it("of a volunteer, on the list and on their page", async () => {
    clock("UTC");
    const row = volunteerRow();
    installApi({
      "/v1/volunteers/list": () => json(200, volunteer.listBody([row])),
      "/v1/volunteers/read": () =>
        json(200, { volunteer: volunteer.makeDetail({ ...row }), documents: [] }),
    });
    await open(<VolunteersPage />);
    const words = `Delete Alex Sample? ${keptMany(UNTIL)} Their checks and documents go with them. The contact stays in All Contacts.`;

    await menu("Alex Sample");
    says(words);
    await press("Cancel");

    await press("Alex Sample");
    await press("Delete");
    says(words);
  });

  const child = "Attachments of a child are deleted at once and can't be restored.";
  it.each([
    [0, "It has no submissions."],
    [1, `Its 1 submission goes with it. ${child}`],
    [3, `Its 3 submissions go with it. ${child}`],
  ])("of a form with %s submissions", async (count, extra) => {
    clock();
    installApi({
      "/v1/forms/list": () =>
        json(200, form.listBody([form.makeForm({ title: "Contact us", submissionCount: count })])),
      "/v1/forms/origins/get": () => json(200, { origins: [] }),
    });
    await open(<FormsPage />);
    await menu("Contact us");
    says(`Are you sure you want to delete this form? ${kept(UNTIL)} ${extra}`);
  });
});
