import {
  act,
  cleanup,
  configure,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router, Shell } from "./shell";
import { installCommunitiesList } from "./test-support/communities-list";

// CI runners are about ten times slower than a laptop: wait longer for a screen to load.
configure({ asyncUtilTimeout: 10_000 });
vi.setConfig({ testTimeout: 30_000 });

const TOKEN = "test-token-123";
const SLUG = "test-parish";

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

const ID_A = uuid(1);
const ID_B = uuid(2);
const P_GRACE = uuid(101);
const P_ALAN = uuid(102);
const P_KATH = uuid(103);
const P_LIN = uuid(104);
const P_CHILD = uuid(105);
const P_NEW = uuid(106);

type Caps = {
  view?: boolean;
  manage?: boolean;
  groupsManage?: boolean;
  groupsExport?: boolean;
  groupsBasic?: boolean;
  directory?: boolean;
  communityAdmin?: boolean;
};

type Handler = (body: Record<string, unknown>) => Response | Promise<Response>;

type Call = { path: string; body: Record<string, unknown> };

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function empty(status: number): Response {
  return new Response(null, { status });
}

function capabilities(caps: Caps): Response {
  return json({
    userId: uuid(900),
    permissions: {
      "people.view": caps.view ?? true,
      "people.manage": caps.manage ?? true,
      "people.restricted.read": false,
      "service_times.manage": false,
      "people.delete": false,
      "groups.manage": caps.groupsManage ?? true,
      "groups.export": caps.groupsExport ?? true,
    },
    entitlements: {
      "people.directory": caps.directory ?? true,
      "people.households": false,
      "module.engagement": false,
      "groups.basic": caps.groupsBasic ?? true,
    },
    roles: { communityAdmin: caps.communityAdmin ?? false, orgOwner: false, orgAdmin: false },
  });
}

const GROUP_A = {
  id: ID_A,
  name: "Youth Group",
  description: "Weekly meet-up for teenagers.",
  kind: "group",
  status: "active",
  category: "Youth",
  colour: "teal",
  meetingDay: 7,
  meetingTime: "09:30",
  createdAt: "2026-03-04T02:00:00.000Z",
  updatedAt: "2026-03-05T02:00:00.000Z",
  memberCount: 12,
  leaders: [
    { personId: uuid(201), givenName: "Ann", familyName: "Lee" },
    { personId: uuid(202), givenName: "Bo", familyName: "Chan" },
    { personId: uuid(203), givenName: "Cy", familyName: "Doe" },
    { personId: uuid(204), givenName: "Di", familyName: "Eng" },
  ],
};

const GROUP_B = {
  id: ID_B,
  name: "Old Choir",
  description: null,
  kind: "ministry",
  status: "archived",
  category: null,
  colour: "rose",
  meetingDay: null,
  meetingTime: null,
  createdAt: "2025-11-20T02:00:00.000Z",
  updatedAt: "2026-01-02T02:00:00.000Z",
  memberCount: 3,
  leaders: [],
};

function listAnswer(items: unknown[], overrides: Record<string, unknown> = {}) {
  return {
    items,
    page: 1,
    pageSize: 25,
    total: items.length,
    counts: { totalGroups: 7, activeGroups: 5, archivedGroups: 2, totalMembers: 41 },
    categories: ["Choir", "Youth"],
    ...overrides,
  };
}

function detailOf(group: typeof GROUP_A | typeof GROUP_B, location: string | null = "Main hall") {
  return { group: { ...group, location } };
}

const ADULT_GRACE = {
  kind: "adult",
  personId: P_GRACE,
  givenName: "Grace",
  familyName: "Hopper",
  email: "grace@example.test",
  phone: "0400 000 001",
  role: "leader",
  addedAt: "2026-04-10T05:00:00.000Z",
};

const ADULT_ALAN = {
  kind: "adult",
  personId: P_ALAN,
  givenName: "Alan",
  familyName: "Turing",
  email: null,
  phone: null,
  role: "member",
  addedAt: "2026-04-11T05:00:00.000Z",
};

const CHILD_ONE = { kind: "child", personId: P_CHILD, label: "Child 1" };

function person(id: string, givenName: string, familyName: string) {
  return {
    id,
    personId: id,
    isMinor: false,
    givenName,
    familyName,
    version: 1,
    email: `${givenName.toLowerCase()}@example.test`,
    phone: null,
    age: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    status: "active",
    source: "manual",
  };
}

const PEOPLE = [
  person(P_GRACE, "Grace", "Hopper"),
  person(P_ALAN, "Alan", "Turing"),
  person(P_KATH, "Katherine", "Johnson"),
  person(P_LIN, "Lin", "Clark"),
];

function manyPeople(count: number) {
  return Array.from({ length: count }, (_, index) =>
    person(uuid(1000 + index), `Person${index}`, "Fixture"),
  );
}

function mockApi(caps: Caps = {}, handlers: Record<string, Handler> = {}) {
  const calls: Call[] = [];
  const defaults: Record<string, Handler> = {
    "/v1/groups/list": () => json(listAnswer([GROUP_A, GROUP_B])),
    "/v1/groups/read": () => json(detailOf(GROUP_A)),
    "/v1/groups/members/list": () => json({ members: [ADULT_GRACE, ADULT_ALAN] }),
    "/v1/people/list": () => json({ items: PEOPLE, nextCursor: null }),
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (info, init) => {
    const path = String(info).replace(/^https?:\/\/[^/]+/, "");
    const body: Record<string, unknown> =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ path, body });

    if (path === "/v1/access/capabilities") {
      return capabilities(caps);
    }
    if (path === "/v1/billing/status") {
      return json({
        state: "ok",
        trial_end: null,
        grace_until: null,
        canView: true,
        canManage: true,
      });
    }
    const handler = handlers[path] ?? defaults[path];
    if (handler) {
      return handler(body);
    }
    return empty(404);
  });
  installCommunitiesList([SLUG]);
  return {
    calls,
    bodies: (path: string) => calls.filter((call) => call.path === path).map((call) => call.body),
    count: (path: string) => calls.filter((call) => call.path === path).length,
  };
}

async function showGroups(path = "/groups"): Promise<HTMLElement> {
  await router.navigate(path);
  const view = render(<Shell />);
  return view.container;
}

async function listReady(): Promise<void> {
  await screen.findByRole("link", { name: "Youth Group" });
}

async function pageReady(): Promise<void> {
  await screen.findByRole("heading", { name: "Youth Group" });
  await screen.findByRole("table", { name: "Members" });
}

function rowOf(name: string | RegExp): HTMLElement {
  const row = screen
    .getAllByRole("row")
    .find((candidate) =>
      typeof name === "string"
        ? candidate.textContent?.includes(name)
        : name.test(candidate.textContent ?? ""),
    );
  if (!row) {
    throw new Error(`no row for ${String(name)}`);
  }
  return row;
}

async function runAxe(container: HTMLElement) {
  const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  return results.violations.map((violation) => violation.id);
}

let restoreObjectUrls: (() => void) | null = null;

// jsdom has no object URLs: give the screen the two calls it makes, and take them away again.
function stubObjectUrls(create: (blob: Blob) => string, revoke: (url: string) => void) {
  const target = URL as unknown as Record<string, unknown>;
  const hadCreate = "createObjectURL" in target;
  const hadRevoke = "revokeObjectURL" in target;
  const oldCreate = target.createObjectURL;
  const oldRevoke = target.revokeObjectURL;
  target.createObjectURL = create;
  target.revokeObjectURL = revoke;
  restoreObjectUrls = () => {
    if (hadCreate) {
      target.createObjectURL = oldCreate;
    } else {
      delete target.createObjectURL;
    }
    if (hadRevoke) {
      target.revokeObjectURL = oldRevoke;
    } else {
      delete target.revokeObjectURL;
    }
  };
}

beforeEach(async () => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  sessionStorage.setItem("community-hub.community", SLUG);
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  restoreObjectUrls?.();
  restoreObjectUrls = null;
  sessionStorage.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Groups list", () => {
  it("shows four count cards with the numbers the service answers", async () => {
    mockApi();
    await showGroups();
    await listReady();

    const expected: Record<string, string> = {
      "Total Groups": "7",
      "Active Groups": "5",
      "Archived Groups": "2",
      "Total Members": "41",
    };
    for (const [label, value] of Object.entries(expected)) {
      const card = screen.getByRole("group", { name: label });
      expect(within(card).getByText(value)).toBeTruthy();
    }
  });

  it("shows the columns, with None for every empty value, and links to the group by id", async () => {
    mockApi();
    await showGroups();
    await listReady();

    const headers = screen.getAllByRole("columnheader").map((header) => header.textContent);
    expect(headers).toEqual([
      "Name",
      "Category",
      "Leaders",
      "Members",
      "Meeting",
      "Date created",
      "Status",
      "Actions",
    ]);

    const link = screen.getByRole("link", { name: "Youth Group" });
    expect(link.getAttribute("href")).toBe(`/groups/${ID_A}`);

    const active = rowOf("Youth Group");
    expect(within(active).getByText("Youth")).toBeTruthy();
    expect(within(active).getByText("Ann Lee, Bo Chan, Cy Doe +1")).toBeTruthy();
    expect(within(active).getByText("12")).toBeTruthy();
    expect(within(active).getByText("Sunday 9:30 am")).toBeTruthy();
    expect(within(active).getByText("4 Mar 2026")).toBeTruthy();
    expect(within(active).getByText("Active")).toBeTruthy();

    const archived = rowOf("Old Choir");
    expect(within(archived).getAllByText("None")).toHaveLength(3);
    expect(within(archived).getByText("Archived")).toBeTruthy();
  });

  it("asks for the active groups on the first page by default", async () => {
    const api = mockApi();
    await showGroups();
    await listReady();

    expect(api.bodies("/v1/groups/list")[0]).toEqual({
      communitySlug: SLUG,
      status: "active",
      page: 1,
    });
  });

  it("sends the search, the status and the category in the request body", async () => {
    const api = mockApi();
    await showGroups();
    await listReady();

    fireEvent.change(screen.getByRole("textbox", { name: "Search groups" }), {
      target: { value: "youth" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() =>
      expect(api.bodies("/v1/groups/list").at(-1)).toEqual({
        communitySlug: SLUG,
        search: "youth",
        status: "active",
        page: 1,
      }),
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Status" }), {
      target: { value: "archived" },
    });
    await waitFor(() =>
      expect(api.bodies("/v1/groups/list").at(-1)).toEqual({
        communitySlug: SLUG,
        search: "youth",
        status: "archived",
        page: 1,
      }),
    );

    const category = screen.getByRole("combobox", { name: "Category" });
    category.focus();
    fireEvent.input(category, { target: { value: "Yo" }, inputType: "insertText" });
    fireEvent.click(await screen.findByRole("option", { name: "Youth" }));
    await waitFor(() =>
      expect(api.bodies("/v1/groups/list").at(-1)).toEqual({
        communitySlug: SLUG,
        search: "youth",
        category: "Youth",
        status: "archived",
        page: 1,
      }),
    );
  });

  it("pages 25 at a time with the shared Pagination", async () => {
    const api = mockApi(
      {},
      { "/v1/groups/list": () => json(listAnswer([GROUP_A], { total: 60, pageSize: 25 })) },
    );
    await showGroups();
    await listReady();

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(api.bodies("/v1/groups/list").at(-1)?.page).toBe(2));
  });

  it("offers no next page when everything fits on one page", async () => {
    mockApi();
    await showGroups();
    await listReady();

    expect(screen.queryByRole("button", { name: "Next page" })).toBeNull();
  });

  it("shows No groups yet with one Create group button for a manager", async () => {
    mockApi({}, { "/v1/groups/list": () => json(listAnswer([], { categories: [] })) });
    await showGroups();

    expect(await screen.findByText("No groups yet")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Create group" })).toHaveLength(1);
  });

  it("shows No groups yet without Create group for a caller who cannot manage", async () => {
    mockApi(
      { groupsManage: false },
      { "/v1/groups/list": () => json(listAnswer([], { categories: [] })) },
    );
    await showGroups();

    expect(await screen.findByText("No groups yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create group" })).toBeNull();
  });

  it("shows No groups match when a search finds nothing, and Clear filters brings the list back", async () => {
    let empties = true;
    const api = mockApi(
      {},
      {
        "/v1/groups/list": (body) =>
          body.search !== undefined && empties
            ? json(listAnswer([]))
            : json(listAnswer([GROUP_A, GROUP_B])),
      },
    );
    await showGroups();
    await listReady();

    fireEvent.change(screen.getByRole("textbox", { name: "Search groups" }), {
      target: { value: "zzz" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("No groups match")).toBeTruthy();

    empties = false;
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await listReady();
    expect(api.bodies("/v1/groups/list").at(-1)).toEqual({
      communitySlug: SLUG,
      status: "active",
      page: 1,
    });
  });

  it("shows Could not load with Retry when the list fails", async () => {
    let fail = true;
    mockApi(
      {},
      { "/v1/groups/list": () => (fail ? empty(500) : json(listAnswer([GROUP_A, GROUP_B]))) },
    );
    await showGroups();

    expect(await screen.findByText("Could not load. Try again.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await listReady();
  });

  it("is not offered, and asks for nothing, without groups.basic", async () => {
    const api = mockApi({ groupsBasic: false });
    await showGroups();

    await waitFor(() => expect(api.count("/v1/access/capabilities")).toBe(1));
    await act(async () => {});
    expect(await screen.findByText("Not allowed")).toBeTruthy();
    expect(api.count("/v1/groups/list")).toBe(0);
  });

  it("gives a row menu with Edit, Archive and Restore to a manager only", async () => {
    mockApi();
    await showGroups();
    await listReady();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Youth Group" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Edit group",
      "Archive group",
    ]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Actions for Old Choir" }));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Restore group",
    ]);
  });

  it("shows no row menu and no Create group to a caller without groups.manage", async () => {
    mockApi({ groupsManage: false });
    await showGroups();
    await listReady();

    expect(screen.queryByRole("button", { name: /^Actions for/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create group" })).toBeNull();
    expect(screen.getByRole("link", { name: "Youth Group" })).toBeTruthy();
  });

  it("archives a group after a confirmation and loads the list again", async () => {
    const api = mockApi({}, { "/v1/groups/archive": () => json({ group: GROUP_A }) });
    await showGroups();
    await listReady();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Youth Group" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Archive group" }));
    const confirm = await screen.findByRole("dialog", { name: "Archive Youth Group?" });
    expect(api.count("/v1/groups/archive")).toBe(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Archive group" }));

    await waitFor(() => expect(api.count("/v1/groups/archive")).toBe(1));
    expect(api.bodies("/v1/groups/archive")[0]).toEqual({ communitySlug: SLUG, groupId: ID_A });
    await waitFor(() => expect(api.count("/v1/groups/list")).toBe(2));
  });

  it("restores a group, and says so when an active group has taken the name", async () => {
    let taken = true;
    const api = mockApi(
      {},
      {
        "/v1/groups/restore": () => (taken ? json({ code: "duplicate_name" }, 409) : json({})),
      },
    );
    await showGroups();
    await listReady();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Old Choir" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Restore group" }));
    expect(
      await screen.findByText("An active group already has this name. Rename one of them first."),
    ).toBeTruthy();
    expect(api.bodies("/v1/groups/restore")[0]).toEqual({ communitySlug: SLUG, groupId: ID_B });

    taken = false;
    fireEvent.click(screen.getByRole("button", { name: "Actions for Old Choir" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Restore group" }));
    await waitFor(() => expect(api.count("/v1/groups/restore")).toBe(2));
    await waitFor(() => expect(api.count("/v1/groups/list")).toBe(2));
  });

  it("passes axe", async () => {
    mockApi();
    const container = await showGroups();
    await listReady();

    expect(await runAxe(container)).toEqual([]);
  });
});

describe("Create and edit a group", () => {
  async function openCreate() {
    fireEvent.click(await screen.findByRole("button", { name: "Create group" }));
    return screen.findByRole("dialog", { name: "Create group" });
  }

  it("shows the guidance about a child's name under the name field", async () => {
    mockApi();
    await showGroups();
    await listReady();
    const form = await openCreate();

    const name = within(form).getByRole("textbox", { name: "Name" });
    const guidance = within(form).getByText("Do not use a child's name in a group name.");
    expect(name.getAttribute("aria-describedby")).toContain(guidance.id);
  });

  it("refuses a blank name without asking the service", async () => {
    const api = mockApi();
    await showGroups();
    await listReady();
    const form = await openCreate();

    fireEvent.click(within(form).getByRole("button", { name: "Create group" }));
    expect(await within(form).findByText("Enter a group name.")).toBeTruthy();
    expect(api.count("/v1/groups/create")).toBe(0);
  });

  it("refuses a time without a day, and a description that is too long", async () => {
    const api = mockApi();
    await showGroups();
    await listReady();
    const form = await openCreate();

    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
      target: { value: "Choir" },
    });
    expect(within(form).getByLabelText("Meeting time").hasAttribute("disabled")).toBe(true);

    fireEvent.change(within(form).getByRole("textbox", { name: "Description" }), {
      target: { value: "x".repeat(2001) },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create group" }));
    expect(
      await within(form).findByText("Description must be 2000 characters or fewer."),
    ).toBeTruthy();
    expect(api.count("/v1/groups/create")).toBe(0);
  });

  it("creates a group with every field and loads the list again", async () => {
    const api = mockApi({}, { "/v1/groups/create": () => json({ group: GROUP_A }, 201) });
    await showGroups();
    await listReady();
    const form = await openCreate();

    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
      target: { value: "  Choir  " },
    });
    fireEvent.change(within(form).getByRole("textbox", { name: "Description" }), {
      target: { value: "Sings on Sundays" },
    });
    fireEvent.change(within(form).getByRole("combobox", { name: "Kind" }), {
      target: { value: "ministry" },
    });
    const category = within(form).getByRole("combobox", { name: "Category" });
    category.focus();
    fireEvent.input(category, { target: { value: "Music" }, inputType: "insertText" });
    // An open list hides the rest of the form from the accessibility tree: close it first.
    fireEvent.keyDown(category, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Create group" })).toBeTruthy();
    fireEvent.click(within(form).getByRole("radio", { name: "Rose" }));
    fireEvent.change(within(form).getByRole("textbox", { name: "Location" }), {
      target: { value: "Hall" },
    });
    fireEvent.change(within(form).getByRole("combobox", { name: "Meeting day" }), {
      target: { value: "3" },
    });
    fireEvent.change(within(form).getByLabelText("Meeting time"), {
      target: { value: "19:00" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create group" }));

    await waitFor(() => expect(api.count("/v1/groups/create")).toBe(1));
    expect(api.bodies("/v1/groups/create")[0]).toEqual({
      communitySlug: SLUG,
      name: "Choir",
      description: "Sings on Sundays",
      kind: "ministry",
      category: "Music",
      colour: "rose",
      location: "Hall",
      meetingDay: 3,
      meetingTime: "19:00",
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create group" })).toBeNull());
    await waitFor(() => expect(api.count("/v1/groups/list")).toBe(2));
  });

  it("sends only the name, the kind and the default colour when nothing else is filled in", async () => {
    const api = mockApi({}, { "/v1/groups/create": () => json({ group: GROUP_A }, 201) });
    await showGroups();
    await listReady();
    const form = await openCreate();

    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
      target: { value: "Readers" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create group" }));

    await waitFor(() => expect(api.count("/v1/groups/create")).toBe(1));
    expect(api.bodies("/v1/groups/create")[0]).toEqual({
      communitySlug: SLUG,
      name: "Readers",
      kind: "group",
      colour: "blue",
    });
  });

  it("shows a duplicate name under the name field", async () => {
    mockApi({}, { "/v1/groups/create": () => json({ code: "duplicate_name" }, 409) });
    await showGroups();
    await listReady();
    const form = await openCreate();

    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
      target: { value: "Youth Group" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create group" }));

    const message = await within(form).findByText("A group with this name already exists.");
    const name = within(form).getByRole("textbox", { name: "Name" });
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toContain(message.id);
  });

  it("picks members in the same form, at most 50, and sends their ids with the create", async () => {
    const api = mockApi({}, { "/v1/groups/create": () => json({ group: GROUP_A }, 201) });
    await showGroups();
    await listReady();
    const form = await openCreate();

    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });
    fireEvent.click(within(form).getByRole("checkbox", { name: /Katherine Johnson/ }));
    fireEvent.click(within(form).getByRole("checkbox", { name: /Lin Clark/ }));
    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
      target: { value: "Welcomers" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Create group" }));

    await waitFor(() => expect(api.count("/v1/groups/create")).toBe(1));
    expect(api.bodies("/v1/groups/create")[0]?.memberIds).toEqual([P_KATH, P_LIN]);
    expect(api.bodies("/v1/people/list")[0]).toEqual({ communitySlug: SLUG, kind: "adults" });
  });

  it("opens an edit form filled from the service, and saves with the version it read", async () => {
    const api = mockApi({}, { "/v1/groups/update": () => json({ group: GROUP_A }) });
    await showGroups();
    await listReady();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Youth Group" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit group" }));
    const form = await screen.findByRole("dialog", { name: "Edit group" });

    await waitFor(() =>
      expect((within(form).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
        "Youth Group",
      ),
    );
    expect(api.bodies("/v1/groups/read")[0]).toEqual({ communitySlug: SLUG, groupId: ID_A });
    expect(
      (within(form).getByRole("textbox", { name: "Location" }) as HTMLInputElement).value,
    ).toBe("Main hall");
    expect(
      (within(form).getByRole("combobox", { name: "Meeting day" }) as HTMLSelectElement).value,
    ).toBe("7");
    expect((within(form).getByLabelText("Meeting time") as HTMLInputElement).value).toBe("09:30");
    expect(within(form).queryByRole("group", { name: "Members" })).toBeNull();

    fireEvent.change(within(form).getByRole("textbox", { name: "Name" }), {
      target: { value: "Youth Ministry" },
    });
    fireEvent.change(within(form).getByRole("textbox", { name: "Location" }), {
      target: { value: "" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save group" }));

    await waitFor(() => expect(api.count("/v1/groups/update")).toBe(1));
    expect(api.bodies("/v1/groups/update")[0]).toEqual({
      communitySlug: SLUG,
      groupId: ID_A,
      updatedAt: GROUP_A.updatedAt,
      name: "Youth Ministry",
      description: "Weekly meet-up for teenagers.",
      kind: "group",
      category: "Youth",
      colour: "teal",
      location: null,
      meetingDay: 7,
      meetingTime: "09:30",
    });
  });

  it("says the group changed when another edit landed first, and Reload reads it again", async () => {
    const api = mockApi({}, { "/v1/groups/update": () => json({ code: "stale" }, 409) });
    await showGroups();
    await listReady();

    fireEvent.click(screen.getByRole("button", { name: "Actions for Youth Group" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit group" }));
    const form = await screen.findByRole("dialog", { name: "Edit group" });
    await waitFor(() =>
      expect((within(form).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
        "Youth Group",
      ),
    );
    fireEvent.click(within(form).getByRole("button", { name: "Save group" }));

    expect(
      await within(form).findByText("This group changed. Reload to see the latest."),
    ).toBeTruthy();
    fireEvent.click(within(form).getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(api.count("/v1/groups/read")).toBe(2));
  });

  it("closes on Escape and gives focus back to the button that opened it", async () => {
    mockApi();
    await showGroups();
    await listReady();
    const trigger = await screen.findByRole("button", { name: "Create group" });
    trigger.focus();
    fireEvent.click(trigger);
    const form = await screen.findByRole("dialog", { name: "Create group" });

    fireEvent.keyDown(form, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Create group" })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("passes axe with the create form open", async () => {
    mockApi();
    const container = await showGroups();
    await listReady();
    const form = await openCreate();
    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });

    expect(await runAxe(container)).toEqual([]);
  });
});

describe("Group page", () => {
  it("shows the header and the members, and names the group by its id in the address", async () => {
    mockApi();
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(window.location.pathname).toBe(`/groups/${ID_A}`);
    expect(window.location.search).toBe("");
    expect(screen.getByText("Weekly meet-up for teenagers.")).toBeTruthy();
    expect(screen.getByText("Main hall")).toBeTruthy();
    expect(screen.getByText("Sunday 9:30 am")).toBeTruthy();
    expect(screen.getByText("Teal")).toBeTruthy();
    expect(screen.getByText("Ann Lee, Bo Chan, Cy Doe, Di Eng")).toBeTruthy();

    const headers = within(screen.getByRole("table", { name: "Members" }))
      .getAllByRole("columnheader")
      .map((header) => header.textContent);
    expect(headers).toEqual(["Name", "Email", "Phone", "Role", "Date added", "Contact", "Actions"]);

    const grace = rowOf("Grace Hopper");
    expect(within(grace).getByText("grace@example.test")).toBeTruthy();
    expect(within(grace).getByText("0400 000 001")).toBeTruthy();
    expect(within(grace).getByText("Leader")).toBeTruthy();
    expect(within(grace).getByText("10 Apr 2026")).toBeTruthy();

    const alan = rowOf("Alan Turing");
    expect(within(alan).getAllByText("None")).toHaveLength(2);
    expect(within(alan).getByText("Member")).toBeTruthy();
  });

  it("shows Add members, Edit, Archive, Remove and role buttons to a manager", async () => {
    mockApi({ groupsExport: false });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    for (const name of [
      "Add members",
      "Edit group",
      "Archive group",
      "Remove Grace Hopper",
      "Remove Alan Turing",
      "Make member Grace Hopper",
      "Make leader Alan Turing",
    ]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });

  it("pin 25: shows no Add members, Remove, role or Archive control to a caller who only holds people.view", async () => {
    mockApi({ groupsManage: false, groupsExport: false, manage: false });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(screen.queryByRole("button", { name: "Add members" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit group" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Archive group" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restore group" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Make (leader|member) / })).toBeNull();
    expect(screen.getByText("Grace Hopper")).toBeTruthy();
  });

  it("pin u5: shows no Export CSV without groups.export, even to a manager", async () => {
    mockApi({ groupsManage: true, groupsExport: false });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(screen.getByRole("button", { name: "Add members" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
  });

  it("shows Export CSV to a holder of groups.export who cannot manage", async () => {
    mockApi({ groupsManage: false, groupsExport: true });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add members" })).toBeNull();
  });

  it("pin u6: shows a child as Child n with no link and no contact cells, and offers Remove only", async () => {
    mockApi({}, { "/v1/groups/members/list": () => json({ members: [ADULT_GRACE, CHILD_ONE] }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    const row = rowOf("Child 1");
    expect(within(row).queryAllByRole("link")).toHaveLength(0);
    const cells = within(row).getAllByRole("cell");
    expect(cells[0]?.textContent).toBe("Child 1");
    expect(cells.slice(1, 5).map((cell) => cell.textContent)).toEqual(["", "", "", ""]);
    expect(
      within(row)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["Remove"]);
    expect(within(row).getByRole("button", { name: "Remove Child 1" })).toBeTruthy();
  });

  it("links each adult row to that contact's panel with View contact", async () => {
    mockApi({}, { "/v1/groups/members/list": () => json({ members: [ADULT_GRACE, ADULT_ALAN] }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    const grace = within(rowOf("Grace Hopper")).getByRole("link", { name: /View contact/ });
    expect(grace.getAttribute("href")).toBe(`/contacts?person=${P_GRACE}`);
    const alan = within(rowOf("Alan Turing")).getByRole("link", { name: /View contact/ });
    expect(alan.getAttribute("href")).toBe(`/contacts?person=${P_ALAN}`);
  });

  it("shows no View contact link when the community has no All Contacts", async () => {
    mockApi(
      { directory: false },
      { "/v1/groups/members/list": () => json({ members: [ADULT_GRACE] }) },
    );
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(screen.queryByRole("link", { name: /View contact/ })).toBeNull();
  });

  it("pin u8: shows no View contact link on a child row", async () => {
    mockApi({}, { "/v1/groups/members/list": () => json({ members: [ADULT_GRACE, CHILD_ONE] }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(within(rowOf("Grace Hopper")).getByRole("link", { name: /View contact/ })).toBeTruthy();
    const child = rowOf("Child 1");
    expect(within(child).queryByRole("link", { name: /View contact/ })).toBeNull();
    expect(within(child).queryAllByRole("link")).toHaveLength(0);
    expect(document.body.innerHTML).not.toContain(`/contacts?person=${P_CHILD}`);
  });

  it("shows no Remove on a child to a caller who cannot manage", async () => {
    mockApi(
      { groupsManage: false },
      { "/v1/groups/members/list": () => json({ members: [CHILD_ONE] }) },
    );
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(screen.getByText("Child 1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove Child 1" })).toBeNull();
  });

  it("shows Restore to change members, and no member controls, on an archived group", async () => {
    mockApi(
      {},
      {
        "/v1/groups/read": () => json(detailOf(GROUP_B, null)),
        "/v1/groups/members/list": () => json({ members: [ADULT_GRACE, CHILD_ONE] }),
      },
    );
    await showGroups(`/groups/${ID_B}`);
    await screen.findByRole("heading", { name: "Old Choir" });
    await screen.findByRole("table", { name: "Members" });

    expect(screen.getByText("Restore to change members")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add members" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit group" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Make (leader|member) / })).toBeNull();
    expect(screen.getByRole("button", { name: "Restore group" })).toBeTruthy();
    expect(screen.getAllByText("None").length).toBeGreaterThan(0);
  });

  it("asks before removing a member, then removes them and reads the members again", async () => {
    const api = mockApi({}, { "/v1/groups/members/remove": () => json({ removed: true }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    fireEvent.click(screen.getByRole("button", { name: "Remove Grace Hopper" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Remove Grace Hopper from this group?",
    });
    expect(api.count("/v1/groups/members/remove")).toBe(0);
    fireEvent.click(within(confirm).getByRole("button", { name: "Remove from group" }));

    await waitFor(() => expect(api.count("/v1/groups/members/remove")).toBe(1));
    expect(api.bodies("/v1/groups/members/remove")[0]).toEqual({
      communitySlug: SLUG,
      groupId: ID_A,
      personId: P_GRACE,
    });
    await waitFor(() => expect(api.count("/v1/groups/members/list")).toBe(2));
  });

  it("does not remove anyone when the confirmation is cancelled", async () => {
    const api = mockApi();
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    fireEvent.click(screen.getByRole("button", { name: "Remove Alan Turing" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Remove Alan Turing from this group?",
    });
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.count("/v1/groups/members/remove")).toBe(0);
  });

  it("makes a member a leader, and a leader a member", async () => {
    const api = mockApi({}, { "/v1/groups/members/role": (body) => json({ role: body.role }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    fireEvent.click(screen.getByRole("button", { name: "Make leader Alan Turing" }));
    await waitFor(() => expect(api.count("/v1/groups/members/role")).toBe(1));
    expect(api.bodies("/v1/groups/members/role")[0]).toEqual({
      communitySlug: SLUG,
      groupId: ID_A,
      personId: P_ALAN,
      role: "leader",
    });
    await waitFor(() => expect(api.count("/v1/groups/members/list")).toBe(2));

    fireEvent.click(screen.getByRole("button", { name: "Make member Grace Hopper" }));
    await waitFor(() => expect(api.count("/v1/groups/members/role")).toBe(2));
    expect(api.bodies("/v1/groups/members/role")[1]).toEqual({
      communitySlug: SLUG,
      groupId: ID_A,
      personId: P_GRACE,
      role: "member",
    });
  });

  it("archives from the group page after a confirmation", async () => {
    const api = mockApi({}, { "/v1/groups/archive": () => json({ group: GROUP_A }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    fireEvent.click(screen.getByRole("button", { name: "Archive group" }));
    const confirm = await screen.findByRole("dialog", { name: "Archive Youth Group?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Archive group" }));

    await waitFor(() => expect(api.count("/v1/groups/archive")).toBe(1));
    await waitFor(() => expect(api.count("/v1/groups/read")).toBe(2));
  });

  it("says Group not found for an id the service does not know", async () => {
    mockApi(
      {},
      { "/v1/groups/read": () => empty(404), "/v1/groups/members/list": () => empty(404) },
    );
    await showGroups(`/groups/${ID_A}`);

    expect(await screen.findByText("Group not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Groups" }).getAttribute("href")).toBe(
      "/groups",
    );
  });

  it("asks for nothing and says Group not found for an id that is not a group id", async () => {
    const api = mockApi();
    await showGroups("/groups/not-an-id");

    expect(await screen.findByText("Group not found")).toBeTruthy();
    expect(api.count("/v1/groups/read")).toBe(0);
  });

  it("shows Could not load with Retry when the page fails", async () => {
    let fail = true;
    mockApi({}, { "/v1/groups/read": () => (fail ? empty(500) : json(detailOf(GROUP_A))) });
    await showGroups(`/groups/${ID_A}`);

    expect(await screen.findByText("Could not load. Try again.")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await pageReady();
  });

  it("passes axe", async () => {
    mockApi(
      {},
      { "/v1/groups/members/list": () => json({ members: [ADULT_GRACE, ADULT_ALAN, CHILD_ONE] }) },
    );
    const container = await showGroups(`/groups/${ID_A}`);
    await pageReady();

    expect(await runAxe(container)).toEqual([]);
  });
});

describe("Add members dialog", () => {
  async function openAdd() {
    fireEvent.click(await screen.findByRole("button", { name: "Add members" }));
    return screen.findByRole("dialog", { name: "Add members" });
  }

  it("lists the contacts who are not members yet, and adds the ones that are ticked", async () => {
    const api = mockApi({}, { "/v1/groups/members/add": () => json({ personIds: [P_KATH] }) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();

    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });
    expect(within(form).queryByRole("checkbox", { name: /Grace Hopper/ })).toBeNull();
    expect(within(form).queryByRole("checkbox", { name: /Alan Turing/ })).toBeNull();
    expect(api.bodies("/v1/people/list")[0]).toEqual({ communitySlug: SLUG, kind: "adults" });

    expect(
      within(form).getByRole("button", { name: "Add selected" }).hasAttribute("disabled"),
    ).toBe(true);
    fireEvent.click(within(form).getByRole("checkbox", { name: /Katherine Johnson/ }));
    fireEvent.click(within(form).getByRole("button", { name: "Add selected" }));

    await waitFor(() => expect(api.count("/v1/groups/members/add")).toBe(1));
    expect(api.bodies("/v1/groups/members/add")[0]).toEqual({
      communitySlug: SLUG,
      groupId: ID_A,
      personIds: [P_KATH],
    });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add members" })).toBeNull());
    await waitFor(() => expect(api.count("/v1/groups/members/list")).toBe(2));
  });

  it("searches through the contact list, with the term in the body only", async () => {
    const api = mockApi();
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();
    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });

    fireEvent.change(within(form).getByRole("searchbox", { name: "Search Contacts" }), {
      target: { value: "kath" },
    });
    await waitFor(() =>
      expect(api.bodies("/v1/people/list").at(-1)).toEqual({
        communitySlug: SLUG,
        kind: "adults",
        search: "kath",
      }),
    );
    expect(window.location.search).toBe("");
    expect(api.calls.every((call) => !call.path.includes("?"))).toBe(true);
  });

  // The children the Community Admin's list answers: a child's family, and no name.
  const CHILD_IN_FAMILY = {
    personId: P_CHILD,
    label: "Child 1",
    householdId: uuid(301),
    householdLabel: "Clarke Family",
  };
  const CHILD_WITHOUT_NAME = {
    personId: uuid(107),
    label: "Child 1",
    householdId: uuid(302),
    householdLabel: null,
  };
  const peopleAndChildren = (body: Record<string, unknown>) =>
    body.kind === "minors"
      ? json({ items: [CHILD_IN_FAMILY, CHILD_WITHOUT_NAME], nextCursor: null })
      : json({ items: PEOPLE, nextCursor: null });

  it("pin 54: the picker shows no child to a caller who is not a Community Admin", async () => {
    const api = mockApi({ communityAdmin: false }, { "/v1/people/list": peopleAndChildren });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();

    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });
    expect(within(form).queryByRole("checkbox", { name: /Child \(/ })).toBeNull();
    expect(document.body.textContent).not.toContain("Clarke Family");
    expect(api.calls.some((call) => call.body.kind === "minors")).toBe(false);
  });

  it("a Community Admin sees each child as Child N (family), and a child with no family name as such, and can add one", async () => {
    const api = mockApi(
      { communityAdmin: true },
      {
        "/v1/people/list": peopleAndChildren,
        "/v1/groups/members/add": () => json({ personIds: [P_CHILD] }),
      },
    );
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();

    await within(form).findByRole("checkbox", { name: "Child 1 (Clarke Family)" });
    expect(
      within(form).getByRole("checkbox", { name: "Child 1 (family with no name)" }),
    ).toBeTruthy();
    expect(api.bodies("/v1/people/list").at(-1)).toEqual({ communitySlug: SLUG, kind: "minors" });

    fireEvent.click(within(form).getByRole("checkbox", { name: "Child 1 (Clarke Family)" }));
    fireEvent.click(within(form).getByRole("button", { name: "Add selected" }));
    await waitFor(() => expect(api.count("/v1/groups/members/add")).toBe(1));
    expect(api.bodies("/v1/groups/members/add")[0]).toEqual({
      communitySlug: SLUG,
      groupId: ID_A,
      personIds: [P_CHILD],
    });
  });

  it("pin B3: two children of one family get the same Child N labels the family screen gives them", async () => {
    // Both children are in one family; the list answers each one's label (Child 1, Child 2).
    const FIRST_IN_FAMILY = { ...CHILD_IN_FAMILY, personId: uuid(401), label: "Child 1" };
    const SECOND_IN_FAMILY = { ...CHILD_IN_FAMILY, personId: uuid(402), label: "Child 2" };
    mockApi(
      { communityAdmin: true },
      {
        "/v1/people/list": (body: Record<string, unknown>) =>
          body.kind === "minors"
            ? json({ items: [FIRST_IN_FAMILY, SECOND_IN_FAMILY], nextCursor: null })
            : json({ items: PEOPLE, nextCursor: null }),
      },
    );
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();

    expect(
      await within(form).findByRole("checkbox", { name: "Child 1 (Clarke Family)" }),
    ).toBeTruthy();
    expect(within(form).getByRole("checkbox", { name: "Child 2 (Clarke Family)" })).toBeTruthy();
    expect(within(form).queryByRole("checkbox", { name: "Child (Clarke Family)" })).toBeNull();
  });

  it("refuses a selection of more than 50", async () => {
    const api = mockApi(
      {},
      {
        "/v1/people/list": () => json({ items: manyPeople(55), nextCursor: null }),
        "/v1/groups/members/add": () => json({ personIds: [] }),
      },
    );
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();
    await within(form).findByRole("checkbox", { name: /Person0 Fixture/ });

    const boxes = within(form).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes).toHaveLength(55);
    for (const box of boxes.slice(0, 50)) {
      fireEvent.click(box);
    }
    expect(within(form).getByText("50 selected")).toBeTruthy();
    expect(within(form).getByText("You can pick up to 50")).toBeTruthy();
    expect(boxes[50]?.disabled).toBe(true);
    expect(boxes[0]?.disabled).toBe(false);

    fireEvent.click(within(form).getByRole("button", { name: "Add selected" }));
    await waitFor(() => expect(api.count("/v1/groups/members/add")).toBe(1));
    expect((api.bodies("/v1/groups/members/add")[0]?.personIds as string[]).length).toBe(50);
  });

  it("says so when someone picked is already a member", async () => {
    mockApi({}, { "/v1/groups/members/add": () => json({ code: "already_member" }, 409) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();

    fireEvent.click(await within(form).findByRole("checkbox", { name: /Lin Clark/ }));
    fireEvent.click(within(form).getByRole("button", { name: "Add selected" }));

    expect(
      await within(form).findByText(
        "Someone you picked is already a member. Close this and reload to see the latest members.",
      ),
    ).toBeTruthy();
  });

  it("offers Add New Contact only with people.manage, and ticks the contact it creates", async () => {
    const api = mockApi({}, { "/v1/people/create": () => json({ personId: P_NEW }, 201) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();

    fireEvent.click(await within(form).findByRole("button", { name: "Add New Contact" }));
    // The button that was clicked is gone: focus must stay in the dialog, not drop to the page.
    await within(form).findByRole("textbox", { name: "Given name" });
    await waitFor(() => expect(form.contains(document.activeElement)).toBe(true));
    fireEvent.change(within(form).getByRole("textbox", { name: "Given name" }), {
      target: { value: "Ada" },
    });
    fireEvent.change(within(form).getByRole("textbox", { name: "Family name" }), {
      target: { value: "Lovelace" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Save contact" }));

    const ticked = await within(form).findByRole("checkbox", { name: /Ada Lovelace/ });
    expect((ticked as HTMLInputElement).checked).toBe(true);
    expect(api.bodies("/v1/people/create")[0]).toEqual({
      communitySlug: SLUG,
      givenName: "Ada",
      familyName: "Lovelace",
      source: "manual",
    });

    fireEvent.click(within(form).getByRole("button", { name: "Add selected" }));
    await waitFor(() => expect(api.count("/v1/groups/members/add")).toBe(1));
    expect(api.bodies("/v1/groups/members/add")[0]?.personIds).toEqual([P_NEW]);
  });

  it("hides Add New Contact from a caller without people.manage", async () => {
    mockApi({ manage: false });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();
    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });

    expect(within(form).queryByRole("button", { name: "Add New Contact" })).toBeNull();
  });

  it("passes axe with the dialog open, and with the new contact form open", async () => {
    mockApi();
    const container = await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const form = await openAdd();
    await within(form).findByRole("checkbox", { name: /Katherine Johnson/ });

    expect(await runAxe(container)).toEqual([]);

    fireEvent.click(within(form).getByRole("button", { name: "Add New Contact" }));
    await within(form).findByRole("textbox", { name: "Given name" });
    expect(await runAxe(container)).toEqual([]);
  });
});

describe("Export", () => {
  it("downloads the response as group-members.csv and writes nothing to the address", async () => {
    const created = vi.fn<(blob: Blob) => string>(() => "blob:groups-test");
    const revoked = vi.fn();
    stubObjectUrls(created, revoked);
    const clicked: { download: string; href: string }[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clicked.push({ download: this.download, href: this.href });
    });

    const api = mockApi(
      {},
      {
        "/v1/groups/export": () =>
          new Response("given_name,family_name\r\nGrace,Hopper\r\n", {
            status: 200,
            headers: { "content-type": "text/csv; charset=utf-8" },
          }),
      },
    );
    await showGroups(`/groups/${ID_A}`);
    await pageReady();
    const before = window.location.href;

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    await waitFor(() => expect(clicked).toHaveLength(1));

    expect(api.bodies("/v1/groups/export")[0]).toEqual({ communitySlug: SLUG, groupId: ID_A });
    expect(clicked[0]).toEqual({ download: "group-members.csv", href: "blob:groups-test" });
    expect(created).toHaveBeenCalledTimes(1);
    const blob = created.mock.calls[0]?.[0];
    expect(await blob?.text()).toBe("given_name,family_name\r\nGrace,Hopper\r\n");
    await waitFor(() => expect(revoked).toHaveBeenCalledWith("blob:groups-test"));
    expect(window.location.href).toBe(before);
    expect(api.calls.every((call) => !call.path.includes("?"))).toBe(true);
  });

  it("says so when the export fails, and downloads nothing", async () => {
    const created = vi.fn(() => "blob:groups-test");
    stubObjectUrls(created, vi.fn());
    mockApi({}, { "/v1/groups/export": () => empty(403) });
    await showGroups(`/groups/${ID_A}`);
    await pageReady();

    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(await screen.findByText("Could not export. Try again.")).toBeTruthy();
    expect(created).not.toHaveBeenCalled();
  });
});

describe("Groups sign-in guard", () => {
  it("asks to sign in when there is no token", async () => {
    sessionStorage.removeItem("community-hub.access-token");
    mockApi();
    await showGroups();

    expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(sessionStorage.getItem("community-hub.return-path")).toBe("/groups");
    expect(screen.queryByText("Sign in required")).toBeNull();
    await act(async () => {});
  });
});
