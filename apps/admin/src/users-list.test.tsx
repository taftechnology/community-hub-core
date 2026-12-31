import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { StrictMode } from "react";
import { afterEach, beforeEach } from "vitest";

import { router } from "./shell";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";
import { TestShell } from "./test-support/test-shell";
import { type UserRow, UsersList } from "./users-list";

// Users & Roles: the count cards, the search box and the role filter above the users list (b2b
// task 8). The fixture has an owner, an admin, a community admin who is active and one who has been
// deactivated, a member, a holder of a named custom role, a link holder with no membership, and a
// child whose details are hidden.

const TOKEN = "token-1";
const CALLER = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000a2";
const CA_ACTIVE = "00000000-0000-4000-8000-0000000000a3";
const CA_DEACTIVATED = "00000000-0000-4000-8000-0000000000a4";
const MEMBER = "00000000-0000-4000-8000-0000000000a5";
const CUSTOM_HOLDER = "00000000-0000-4000-8000-0000000000a6";
const LINKED = "00000000-0000-4000-8000-0000000000a7";
const HIDDEN = "00000000-0000-4000-8000-0000000000a8";
const ROLE_ZETA = "00000000-0000-4000-8000-0000000000b1";
const ROLE_ALPHA = "00000000-0000-4000-8000-0000000000b2";
const ROLE_KEY_ONLY = "00000000-0000-4000-8000-0000000000b3";
const PERMISSIONS = [
  "access.users.view",
  "access.roles.view",
  "access.roles.manage",
  "access.users.manage",
];

type Status = "active" | "deactivated" | null;
type Person = {
  id: string;
  given: string;
  family: string;
  status: Status;
  role: string | null;
  customRoleId?: string;
  scope: "organisation" | "community";
  minor?: boolean;
  // The service answer for a user linked to a child, or to a person who cannot be shown, when the
  // caller is not an admin: no name, no email, no person id, and no minor flag.
  withheld?: boolean;
};

function person(
  id: string,
  given: string,
  family: string,
  status: Status,
  role: string | null,
  scope: "organisation" | "community",
  extra: {
    customRoleId?: string;
    minor?: boolean;
    withheld?: boolean;
  } = {},
): Person {
  return { id, given, family, status, role, scope, ...extra };
}

function startingPeople(): Person[] {
  return [
    person(CALLER, "Casey", "Caller", "active", "org_owner", "organisation"),
    person(ADMIN, "Adam", "Admin", "active", "org_admin", "organisation"),
    person(CA_ACTIVE, "Cora", "Community", "active", "community_admin", "community"),
    person(CA_DEACTIVATED, "Dee", "Deactivated", "deactivated", "community_admin", "community"),
    person(MEMBER, "Sasha", "Staff", "active", "member", "community"),
    person(CUSTOM_HOLDER, "Cleo", "Custom", "active", null, "community", {
      customRoleId: ROLE_ZETA,
    }),
    person(LINKED, "Lee", "Linked", null, null, "community"),
    person(HIDDEN, "Hidden", "Child", "active", "member", "community", { minor: true }),
  ];
}

const CUSTOM_ROLES = [
  { customRoleId: ROLE_ZETA, key: "zeta_rota", name: "Zeta rota", description: null },
  { customRoleId: ROLE_ALPHA, key: "alpha_crew", name: "Alpha crew", description: null },
  { customRoleId: ROLE_KEY_ONLY, key: "mid_role", name: null, description: null },
].map((role) => ({ ...role, permissions: ["access.users.view"] }));

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function userItem(item: Person) {
  const base = {
    userId: item.id,
    personId: `00000000-0000-4000-8000-${item.id.slice(-12)}`,
    phone: null,
    awaitingSetupCode: false,
    lastSignedInAt: null,
    status: item.status,
  };
  if (item.withheld === true) {
    return { ...base, personId: null, name: null, email: null, minor: false };
  }
  if (item.minor === true) {
    return { ...base, name: null, email: null, minor: true };
  }
  return {
    ...base,
    name: { given: item.given, family: item.family },
    email: `${item.given.toLowerCase()}@users.example.test`,
    minor: false,
  };
}

type Setup = {
  people?: Person[];
  customRoles?: typeof CUSTOM_ROLES;
  usersStatus?: number;
  invitations?: unknown[];
  builtIn?: unknown[];
  userLinks?: unknown[];
  contacts?: unknown[];
};

async function open(setup: Setup = {}, strict = false) {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const people = setup.people ?? startingPeople();
  const customRoles = setup.customRoles ?? CUSTOM_ROLES;
  const paths: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    paths.push(path);
    if (path === "/v1/access/capabilities") {
      return Promise.resolve(
        json(200, {
          userId: CALLER,
          permissions: {
            "people.view": true,
            "people.manage": true,
            "people.restricted.read": false,
            "people.delete": false,
            "service_times.manage": false,
          },
          entitlements: {
            "people.directory": true,
            "people.households": true,
            "module.engagement": false,
          },
          roles: { communityAdmin: false, orgOwner: true, orgAdmin: false },
        }),
      );
    }
    if (path === "/v1/billing/status") {
      return Promise.resolve(json(200, { state: "ok" }));
    }
    if (path === "/v1/access/grants/list") {
      return Promise.resolve(
        json(200, {
          grants: people
            .filter((item) => item.role !== null || item.customRoleId !== undefined)
            .map((item) => ({
              grantId: `00000000-0000-4000-8000-00000000${item.id.slice(-4)}`,
              scope: item.scope,
              userId: item.id,
              roleKey: item.role,
              customRoleId: item.customRoleId ?? null,
              customRoleKey: null,
            })),
          customRoles,
          catalogue: PERMISSIONS,
          builtIn: setup.builtIn ?? [],
          userLinks: setup.userLinks ?? [],
          // The contact picker needs people.view.
          permissions: setup.contacts === undefined ? PERMISSIONS : [...PERMISSIONS, "people.view"],
        }),
      );
    }
    if (path === "/v1/access/users/list") {
      if (setup.usersStatus !== undefined) {
        return Promise.resolve(json(setup.usersStatus, { error: "unavailable" }));
      }
      return Promise.resolve(json(200, { phoneVisible: false, users: people.map(userItem) }));
    }
    if (path === "/v1/access/invitations/list") {
      return Promise.resolve(json(200, { invitations: setup.invitations ?? [] }));
    }
    if (path === "/v1/people/list" && setup.contacts !== undefined) {
      return Promise.resolve(json(200, { items: setup.contacts, nextCursor: null }));
    }
    if (path === "/v1/access/members/deactivate" || path === "/v1/access/custom-roles/update") {
      return Promise.resolve(json(200, {}));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });
  installCommunitiesList(["parish"]);
  await router.navigate("/settings/users");
  render(
    strict ? (
      <StrictMode>
        <TestShell />
      </StrictMode>
    ) : (
      <TestShell />
    ),
  );
  await communitiesLoaded();
  await screen.findByRole("heading", {
    name: setup.usersStatus === 403 ? "Invite user" : "Users",
  });
  return { paths };
}

function card(label: string): string {
  const group = screen.getByRole("group", { name: label });
  return group.querySelector('[data-slot="stat-card-value"]')?.textContent ?? "";
}

function cards(): Record<string, string> {
  return {
    "Total users": card("Total users"),
    "Active users": card("Active users"),
    Roles: card("Roles"),
    Admins: card("Admins"),
  };
}

function rowIds(): string[] {
  const list = screen.queryByRole("list", { name: "Users" });
  if (list === null) {
    return [];
  }
  return [...list.querySelectorAll<HTMLElement>("[data-user-id]")].map(
    (row) => row.dataset.userId ?? "",
  );
}

const ALL_IDS = [CALLER, ADMIN, CA_ACTIVE, CA_DEACTIVATED, MEMBER, CUSTOM_HOLDER, LINKED, HIDDEN];

function search(): HTMLInputElement {
  return screen.getByLabelText("Search users") as HTMLInputElement;
}

function typeSearch(text: string): void {
  fireEvent.change(search(), { target: { value: text } });
}

function roleFilter(): HTMLSelectElement {
  return screen.getByLabelText("Filter by role") as HTMLSelectElement;
}

function chooseRole(label: string): void {
  fireEvent.change(roleFilter(), { target: { value: optionValue(label) } });
}

function optionValue(label: string): string {
  const option = [...roleFilter().options].find((item) => item.text === label);
  if (option === undefined) {
    throw new Error(`no option ${label}`);
  }
  return option.value;
}

function optionLabels(): string[] {
  return [...roleFilter().options].map((option) => option.text);
}

beforeEach(async () => {
  sessionStorage.clear();
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Users list count cards, search and role filter (b2b task 8)", () => {
  it("shows four cards with exact counts, from every row", async () => {
    await open();
    // 8 rows; active: all but the deactivated admin and the link holder (6); roles: four built-in
    // roles held (Organisation Owner, Organisation Admin, Community Admin, Member) plus the three
    // custom roles of the community (7); admins: the owner, the admin and the active community
    // admin (3), never the deactivated one.
    expect(cards()).toEqual({
      "Total users": "8",
      "Active users": "6",
      Roles: "7",
      Admins: "3",
    });
    expect(rowIds()).toEqual(ALL_IDS);
  });

  it("b2b pin 33c: a deactivated admin and a link holder are not counted as admins", async () => {
    await open({
      people: [
        person(CALLER, "Casey", "Caller", "active", "org_owner", "organisation"),
        person(CA_DEACTIVATED, "Dee", "Deactivated", "deactivated", "community_admin", "community"),
        person(ADMIN, "Adam", "Admin", "deactivated", "org_admin", "organisation"),
        person(LINKED, "Lee", "Linked", null, "community_admin", "community"),
        person(MEMBER, "Sasha", "Staff", "active", "member", "community"),
      ],
      customRoles: [],
    });
    expect(cards()).toEqual({
      "Total users": "5",
      "Active users": "2",
      Roles: "4",
      Admins: "1",
    });
  });

  it("counts every custom role of the community in Roles, held or not", async () => {
    await open({
      people: [person(CALLER, "Casey", "Caller", "active", "org_owner", "organisation")],
    });
    // One built-in role held, three custom roles that nobody holds.
    expect(card("Roles")).toBe("4");
    expect(card("Total users")).toBe("1");
  });

  it("shows zeros in the cards for a list with no users", async () => {
    await open({ people: [] });
    expect(cards()).toEqual({
      "Total users": "0",
      "Active users": "0",
      Roles: "3",
      Admins: "0",
    });
    expect(screen.getByText("No users")).toBeTruthy();
  });

  it("filters by name or email, ignoring case, and restores the same order when cleared", async () => {
    await open();
    typeSearch("SASHA");
    expect(rowIds()).toEqual([MEMBER]);
    typeSearch("cleo@users");
    expect(rowIds()).toEqual([CUSTOM_HOLDER]);
    typeSearch("Community");
    expect(rowIds()).toEqual([CA_ACTIVE]);
    typeSearch("@USERS.EXAMPLE.TEST");
    expect(rowIds()).toEqual([
      CALLER,
      ADMIN,
      CA_ACTIVE,
      CA_DEACTIVATED,
      MEMBER,
      CUSTOM_HOLDER,
      LINKED,
    ]);
    typeSearch("");
    expect(rowIds()).toEqual(ALL_IDS);
    // Searching never changes the cards.
    typeSearch("sasha");
    expect(cards()["Total users"]).toBe("8");
  });

  it("b2b pin 33: a row whose details are hidden never matches a search term", async () => {
    await open();
    // The hidden row has no name or email to show. Its id, and anything else the page holds about
    // it, is not searched.
    typeSearch(HIDDEN);
    expect(rowIds()).toEqual([]);
    typeSearch(HIDDEN.slice(-4));
    expect(rowIds()).toEqual([]);
    typeSearch("a8");
    expect(rowIds()).not.toContain(HIDDEN);
    typeSearch("Hidden");
    expect(rowIds()).not.toContain(HIDDEN);
    typeSearch("Details hidden");
    expect(rowIds()).toEqual([]);
    // With no term the hidden row is listed as before.
    typeSearch("   ");
    expect(rowIds()).toEqual(ALL_IDS);
  });

  it("b2b pin 33h: a hidden row with a name and email never matches a search", () => {
    // The page's parser drops the name and email of a child, so the list's own rule is tested here
    // with rows built in the test: a hidden row that still carries both.
    const hiddenId = "00000000-0000-4000-8000-0000000000c1";
    const visibleId = "00000000-0000-4000-8000-0000000000c2";
    const row = (userId: string, hidden: boolean, name: string, email: string): UserRow => ({
      userId,
      hidden,
      name,
      email,
      status: "active",
      roles: [],
      roleRefs: [],
      menu: null,
    });
    render(
      <UsersList
        rows={[
          row(hiddenId, true, "Zelda Zebra", "zelda@users.example.test"),
          row(visibleId, false, "Vera Visible", "vera@users.example.test"),
        ]}
        customRoles={[]}
        message={undefined}
        headingRef={null}
      />,
    );
    expect(rowIds()).toEqual([hiddenId, visibleId]);
    expect(screen.queryByText("Zelda Zebra")).toBeNull();
    typeSearch("zelda");
    expect(rowIds()).toEqual([]);
    typeSearch("Zebra");
    expect(rowIds()).toEqual([]);
    typeSearch("zelda@users.example.test");
    expect(rowIds()).toEqual([]);
    typeSearch(hiddenId);
    expect(rowIds()).toEqual([]);
    // The visible row still matches by name, by email and not by id.
    typeSearch("vera");
    expect(rowIds()).toEqual([visibleId]);
    typeSearch("vera@users.example.test");
    expect(rowIds()).toEqual([visibleId]);
    typeSearch("   ");
    expect(rowIds()).toEqual([hiddenId, visibleId]);
  });

  it("b2b pin 33n: a row the service withheld shows Details hidden, never No sign-in account, and never matches a search", async () => {
    const withheld = "00000000-0000-4000-8000-0000000000c2";
    await open({
      people: [
        person(CALLER, "Casey", "Caller", "active", "org_owner", "organisation"),
        person(withheld, "Wanda", "Withheld", "active", "member", "community", {
          withheld: true,
        }),
      ],
    });
    expect(rowIds()).toEqual([CALLER, withheld]);
    const row = document.querySelector<HTMLElement>(`[data-user-id="${withheld}"]`);
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText("Details hidden")).toBeTruthy();
    expect(within(row as HTMLElement).queryByText("No sign-in account")).toBeNull();
    typeSearch(withheld);
    expect(rowIds()).toEqual([]);
    typeSearch("Details hidden");
    expect(rowIds()).toEqual([]);
    typeSearch("No sign-in account");
    expect(rowIds()).toEqual([]);
  });

  it("lists All roles, then the built-in roles held here by label, then custom roles by name or key", async () => {
    await open();
    expect(optionLabels()).toEqual([
      "All roles",
      "Community Admin",
      "Member",
      "Organisation Admin",
      "Organisation Owner",
      "Alpha crew",
      "mid_role",
      "Zeta rota",
    ]);
    expect(roleFilter().value).toBe("");
  });

  it("b2b pin 33s: built-in roles come before custom roles in the filter", async () => {
    await open({
      people: [person(CALLER, "Casey", "Caller", "active", "org_owner", "organisation")],
    });
    const labels = optionLabels();
    expect(labels[0]).toBe("All roles");
    expect(labels.indexOf("Organisation Owner")).toBeLessThan(labels.indexOf("Alpha crew"));
    expect(labels.slice(1)).toEqual(["Organisation Owner", "Alpha crew", "mid_role", "Zeta rota"]);
  });

  it("filters by the chosen role, built-in or custom, and shows hidden rows that hold it", async () => {
    await open();
    chooseRole("Member");
    expect(rowIds()).toEqual([MEMBER, HIDDEN]);
    chooseRole("Zeta rota");
    expect(rowIds()).toEqual([CUSTOM_HOLDER]);
    chooseRole("Community Admin");
    expect(rowIds()).toEqual([CA_ACTIVE, CA_DEACTIVATED]);
    chooseRole("Alpha crew");
    expect(screen.getByText("No users match your search.")).toBeTruthy();
    chooseRole("All roles");
    expect(rowIds()).toEqual(ALL_IDS);
    expect(cards()["Total users"]).toBe("8");
  });

  it("combines the search and the role filter", async () => {
    await open();
    chooseRole("Community Admin");
    typeSearch("dee");
    expect(rowIds()).toEqual([CA_DEACTIVATED]);
    typeSearch("sasha");
    expect(screen.getByText("No users match your search.")).toBeTruthy();
    typeSearch("");
    expect(rowIds()).toEqual([CA_ACTIVE, CA_DEACTIVATED]);
    chooseRole("All roles");
    typeSearch("dee");
    expect(rowIds()).toEqual([CA_DEACTIVATED]);
  });

  it("shows No users match your search. and Clear filters restores everything and focuses the search box", async () => {
    await open();
    chooseRole("Member");
    typeSearch("zzz-nobody");
    expect(rowIds()).toEqual([]);
    expect(screen.getByText("No users match your search.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(rowIds()).toEqual(ALL_IDS);
    expect(search().value).toBe("");
    expect(roleFilter().value).toBe("");
    expect(screen.queryByText("No users match your search.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(document.activeElement).toBe(search());
  });

  it("has no cards, search or filter when the users list is refused (403)", async () => {
    await open({ usersStatus: 403 });
    expect(screen.queryByRole("group", { name: "Total users" })).toBeNull();
    expect(screen.queryByLabelText("Search users")).toBeNull();
    expect(screen.queryByLabelText("Filter by role")).toBeNull();
  });

  it("has no cards, search or filter when there are too many users (409)", async () => {
    await open({ usersStatus: 409 });
    expect(screen.queryByRole("group", { name: "Total users" })).toBeNull();
    expect(screen.queryByLabelText("Search users")).toBeNull();
    expect(screen.queryByLabelText("Filter by role")).toBeNull();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("leaves exactly one field labelled Role inside the invite panel", async () => {
    await open();
    const panel = document.querySelector<HTMLElement>("#invite-user");
    expect(panel).not.toBeNull();
    const fields = within(panel as HTMLElement).getAllByLabelText("Role", { exact: true });
    expect(fields).toHaveLength(1);
    expect(within(panel as HTMLElement).getByLabelText("Role", { exact: true })).toBe(fields[0]);
    // The new controls are not labelled Role or Search.
    expect(screen.queryAllByLabelText("Search", { exact: true })).toHaveLength(0);
    expect(screen.getAllByLabelText("Role", { exact: true }).length).toBe(2);
  });

  it("passes axe with the cards, the search, the filter and the empty result", async () => {
    await open();
    const run = async () => {
      const results = await axe.run(document.body, {
        rules: { "color-contrast": { enabled: false } },
      });
      expect(results.violations.map((entry) => entry.id)).toEqual([]);
    };
    await run();
    typeSearch("zzz-nobody");
    expect(screen.getByText("No users match your search.")).toBeTruthy();
    await run();
  });

  it("renders the cards, search and filter once under StrictMode", async () => {
    await open({}, true);
    expect(screen.getAllByLabelText("Search users")).toHaveLength(1);
    expect(screen.getAllByLabelText("Filter by role")).toHaveLength(1);
    expect(screen.getAllByRole("group", { name: "Total users" })).toHaveLength(1);
    expect(cards()).toEqual({
      "Total users": "8",
      "Active users": "6",
      Roles: "7",
      Admins: "3",
    });
    typeSearch("sasha");
    expect(rowIds()).toEqual([MEMBER]);
    expect(optionLabels()).toHaveLength(8);
  });
});

describe("Users & Roles on a narrow screen", () => {
  // jsdom has no layout, so these tests only check that the classes are there: those that let lists,
  // rows, buttons and messages shrink and break a long word, for a 375 px screen (WCAG 2.2, 1.4.10).
  // The width itself was measured in a browser.
  it("lets every list and row of the page wrap a long word", async () => {
    await open({
      invitations: [
        {
          id: "00000000-0000-4000-8000-0000000000c1",
          email: "invited@users.example.test",
          roleKey: null,
          customRoleId: ROLE_ZETA,
          linksContact: false,
          expiresAt: "2026-02-01T00:00:00.000Z",
          canResend: false,
        },
      ],
      builtIn: [{ roleKey: "member", permissions: [] }],
      userLinks: [{ userId: MEMBER, personId: "00000000-0000-4000-8000-0000000000c2" }],
    });
    await screen.findByText("invited@users.example.test");

    const main = screen.getByRole("main");
    const lists = [...main.querySelectorAll("ul")];
    // Pending invitations, users, role grants, custom roles, built-in roles, user links.
    expect(lists).toHaveLength(6);
    for (const list of lists) {
      expect([...list.classList], list.textContent).toContain("min-w-0");
      for (const row of list.querySelectorAll(":scope > li")) {
        expect([...row.classList], row.textContent).toEqual(
          expect.arrayContaining(["break-words", "*:min-w-0"]),
        );
      }
    }
    // The pending invitations list sits in a box of its own, which must not hold the panel open.
    const pending = screen.getByText("invited@users.example.test").closest("ul");
    expect([...(pending?.parentElement?.classList ?? [])]).toContain("min-w-0");
  });

  it("lets a found contact's long name wrap, in the results and once chosen", async () => {
    await open({
      contacts: [
        {
          id: "00000000-0000-4000-8000-0000000000c3",
          givenName: "Longname",
          familyName: "Contact",
          isMinor: false,
          email: null,
          phone: null,
          age: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          status: "active",
          source: "manual",
          version: 1,
        },
      ],
    });
    const invite = within(document.getElementById("invite-user") as HTMLElement);
    fireEvent.change(invite.getByLabelText("Contact"), { target: { value: "Long" } });
    fireEvent.click(await invite.findByRole("button", { name: "Search" }));

    const found = await invite.findByRole("button", { name: "Longname Contact" });
    const results = found.closest("ul");
    expect([...(results?.classList ?? [])]).toContain("min-w-0");
    expect([...(results?.parentElement?.classList ?? [])]).toContain("min-w-0");
    expect([...found.classList]).toEqual(
      expect.arrayContaining(["h-auto", "max-w-full", "shrink", "whitespace-normal"]),
    );
    // The button may grow, but never gets smaller than the control size, or the touch size.
    expect([...found.classList]).toEqual(
      expect.arrayContaining([
        "min-h-(--ch-size-control)",
        "touch:h-auto",
        "touch:min-h-(--ch-size-touch)",
      ]),
    );
    expect([...(found.querySelector("span")?.classList ?? [])]).toEqual(
      expect.arrayContaining(["min-w-0", "break-words"]),
    );

    fireEvent.click(found);
    const chosen = invite.getByText("Selected contact Longname Contact");
    expect([...chosen.classList]).toEqual(expect.arrayContaining(["min-w-0", "break-words"]));
  });

  it("lets the message that names a member wrap", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Actions for Sasha Staff" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Deactivate" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deactivate" }));

    const done = await screen.findByText("Sasha Staff deactivated.");
    expect([...done.classList]).toContain("break-words");
  });

  it("lets the message that names a role wrap", async () => {
    await open();
    const edits = await screen.findAllByRole("button", { name: /^Edit / });
    fireEvent.click(edits[0] as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Description"), {
      target: { value: "Made-up description" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save role" }));

    const done = await screen.findByText("Role Zeta rota updated.");
    expect([...done.classList]).toContain("break-words");
  });
});
