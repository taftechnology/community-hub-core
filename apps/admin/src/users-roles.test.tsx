import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { StrictMode } from "react";
import { afterEach, beforeEach } from "vitest";

import { endSession } from "./api";
import { router } from "./shell";
import {
  chooseCommunity,
  communitiesLoaded,
  installCommunitiesList,
} from "./test-support/communities-list";
import { TestShell } from "./test-support/test-shell";

const EMAIL = "ada@example.com";
const USER = "00000000-0000-4000-8000-000000000002";
const TOKEN = "token-1";

function resultIds(
  results: axe.AxeResults,
  bucket: "passes" | "violations" | "incomplete" | "inapplicable",
): string[] {
  return results[bucket].map((entry) => entry.id);
}

function directory(customRoleCount: number, grants: unknown[], permissions: string[] = []) {
  return {
    grants,
    customRoles: Array.from({ length: customRoleCount }, (_, index) => ({
      customRoleId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      key: `role_${index}`,
      permissions: ["access.users.view"],
    })),
    catalogue: ["access.users.view", "access.roles.manage"],
    builtIn: [
      {
        roleKey: "org_owner",
        scope: "organisation",
        permissions: ["access.users.view", "access.roles.manage"],
      },
    ],
    userLinks: [],
    permissions,
  };
}

const ownerGrant = {
  grantId: "00000000-0000-4000-8000-000000000020",
  scope: "organisation",
  userId: USER,
  roleKey: "org_owner",
  customRoleId: null,
  customRoleKey: null,
  email: EMAIL,
  givenName: "Ada Person",
  phone: "+61400000000",
};

const defaultUserDetail = {
  userId: USER,
  personId: "00000000-0000-4000-8000-000000000099",
  name: { given: "Morgan", family: "Finch" },
  email: "morgan.finch@example.com",
  phone: "+61491570006",
  minor: false,
  lastSignedInAt: null,
  appOnly: false,
};

function usersListResponse(users: unknown[] = [defaultUserDetail], phoneVisible = true) {
  return {
    phoneVisible,
    users,
  };
}

function urlKeyedFetch(handlers: {
  grants?: (slug: string, init?: RequestInit) => Response | Promise<Response>;
  users?: (slug: string, init?: RequestInit) => Response | Promise<Response>;
  other?: (url: string, init?: RequestInit) => Response | Promise<Response>;
}) {
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const bodyStr = typeof init?.body === "string" ? init.body : "{}";
    let slug = "";
    try {
      const parsed = JSON.parse(bodyStr);
      if (typeof parsed?.communitySlug === "string") {
        slug = parsed.communitySlug;
      }
    } catch {
      // ignore
    }

    if (url.includes("/v1/access/grants/list")) {
      if (handlers.grants) {
        return handlers.grants(slug, init);
      }
      return new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url.includes("/v1/access/users/list")) {
      if (handlers.users) {
        return handlers.users(slug, init);
      }
      return new Response(JSON.stringify(usersListResponse()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (handlers.other) {
      return handlers.other(url, init);
    }

    return new Response(null, { status: 404 });
  });
}

// The page without the Users list and its role filter (whose options repeat the role labels), so
// a check on the grant and link rows counts each text once.
function grantRows() {
  const copy = document.body.cloneNode(true) as HTMLElement;
  copy.querySelector('ul[aria-label="Users"]')?.remove();
  for (const label of copy.querySelectorAll("label")) {
    if (label.textContent === "Filter by role") {
      copy.querySelector(`#${CSS.escape(label.htmlFor)}`)?.remove();
    }
  }
  return within(copy);
}

async function findInGrantRows(text: string, options?: { exact: boolean }): Promise<HTMLElement> {
  return waitFor(() => grantRows().getByText(text, options));
}

async function findAllInGrantRows(
  text: string,
  options?: { exact: boolean },
): Promise<HTMLElement[]> {
  return waitFor(() => grantRows().getAllByText(text, options));
}

async function showUsers(): Promise<HTMLElement> {
  await router.navigate("/settings/users");
  const view = render(<TestShell />);
  return view.container;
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

it("sends a signed-out visitor to sign in, remembers the page, and fetches nothing", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("fetch called");
  });
  await showUsers();
  expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeTruthy();
  expect(router.state.location.pathname).toBe("/sign-in");
  expect(sessionStorage.getItem("community-hub.return-path")).toBe("/settings/users");
  expect(screen.queryByRole("heading", { name: "Users & Roles" })).toBeNull();
  expect(screen.queryByRole("navigation", { name: "Admin" })).toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("renders names, emails, phones, secondary user ids and role labels when users/list succeeds", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const fetchSpy = urlKeyedFetch({
    grants: () =>
      new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse([
            {
              userId: USER,
              personId: "00000000-0000-4000-8000-000000000099",
              name: { given: "Morgan", family: "Finch" },
              email: "morgan.finch@example.com",
              phone: "+61491570006",
              minor: false,
              lastSignedInAt: null,
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  const container = await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("morgan.finch@example.com")).toBeTruthy();
  expect(grantRows().getByText("+61491570006")).toBeTruthy();
  expect(grantRows().getByText(USER, { exact: false })).toBeTruthy();
  expect(grantRows().getByText("Organisation Owner")).toBeTruthy();

  expect(document.body.textContent).not.toContain("Ada Person");
  expect(document.body.textContent).not.toContain("+61400000000");
  expect(document.body.textContent).not.toContain(EMAIL);

  const usersCall = fetchSpy.mock.calls.find((call) =>
    String(call[0]).includes("/v1/access/users/list"),
  );
  expect(usersCall).toBeDefined();
  expect(String(usersCall?.[0])).toBe("https://au.api.example.test/v1/access/users/list");
  expect(String(usersCall?.[0])).not.toContain("parish");
  expect(String(usersCall?.[0])).not.toContain(TOKEN);
  const init = usersCall?.[1] as RequestInit;
  expect(init.method).toBe("POST");
  expect(init.body).toBe(JSON.stringify({ communitySlug: "parish" }));
  expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);

  const results = await axe.run(container, {
    rules: { "color-contrast": { enabled: false } },
  });
  expect(resultIds(results, "violations")).toEqual([]);
});

it("renders 'Details hidden' and no personal data anywhere on screen for minor: true, even if body carried details", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse([
            {
              userId: USER,
              personId: "00000000-0000-4000-8000-000000000099",
              name: { given: "Robin", family: "Taylor" },
              email: "robin.taylor@example.com",
              phone: "+61491570156",
              minor: true,
              lastSignedInAt: null,
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Details hidden")).toBeTruthy();
  expect(grantRows().getByText(USER, { exact: false })).toBeTruthy();
  expect(grantRows().getByText("Organisation Owner")).toBeTruthy();

  expect(document.body.textContent).not.toContain("Robin");
  expect(document.body.textContent).not.toContain("Taylor");
  expect(document.body.textContent).not.toContain("robin.taylor@example.com");
  expect(document.body.textContent).not.toContain("+61491570156");
});

it("renders 'Details hidden' in both grants and userLinks for a minor user", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const dirWithLink = {
    ...directory(0, [ownerGrant], ["access.users.view"]),
    userLinks: [
      {
        userId: USER,
        personId: "00000000-0000-4000-8000-000000000099",
      },
    ],
  };

  urlKeyedFetch({
    grants: () =>
      new Response(JSON.stringify(dirWithLink), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse([
            {
              userId: USER,
              personId: "00000000-0000-4000-8000-000000000099",
              name: { given: "Robin", family: "Taylor" },
              email: "robin.taylor@example.com",
              phone: "+61491570156",
              minor: true,
              lastSignedInAt: null,
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findAllInGrantRows("Details hidden")).toHaveLength(2);
  expect(grantRows().getAllByText("Details hidden")).toHaveLength(2);

  expect(document.body.textContent).not.toContain("Robin");
  expect(document.body.textContent).not.toContain("Taylor");
  expect(document.body.textContent).not.toContain("robin.taylor@example.com");
  expect(document.body.textContent).not.toContain("+61491570156");
  expect(document.body.textContent).not.toContain("Ada Person");
  expect(document.body.textContent).not.toContain("+61400000000");
  expect(document.body.textContent).not.toContain(EMAIL);
});

it("renders 'No contact linked' in the name slot when personId is null and not minor", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse([
            {
              userId: USER,
              personId: null,
              name: null,
              email: "morgan.finch@example.com",
              phone: "+61491570006",
              minor: false,
              lastSignedInAt: null,
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("No contact linked")).toBeTruthy();
  expect(grantRows().getByText("morgan.finch@example.com")).toBeTruthy();
  expect(grantRows().getByText("+61491570006")).toBeTruthy();
  expect(grantRows().getByText(USER, { exact: false })).toBeTruthy();
});

it("shows accountName in place of 'No contact linked' for a member with no contact, and a linked contact name still wins", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const other = "00000000-0000-4000-8000-0000000000b2";
  urlKeyedFetch({
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse([
            {
              userId: USER,
              personId: null,
              name: null,
              accountName: "Grace Hopper",
              email: "morgan.finch@example.com",
              phone: null,
              minor: false,
              lastSignedInAt: null,
            },
            {
              userId: other,
              personId: "00000000-0000-4000-8000-0000000000c2",
              name: { given: "Morgan", family: "Finch" },
              accountName: null,
              email: "other.person@example.com",
              phone: null,
              minor: false,
              lastSignedInAt: null,
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Grace Hopper")).toBeTruthy();
  expect(grantRows().queryByText("No contact linked")).toBeNull();
  expect(grantRows().getByText("morgan.finch@example.com")).toBeTruthy();
});

it("shows accountName for a member with no contact in the role picker, after a contact name and before the email", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const named = "00000000-0000-4000-8000-0000000000a1";
  const account = "00000000-0000-4000-8000-0000000000a2";
  const emailed = "00000000-0000-4000-8000-0000000000a3";
  const bare = "00000000-0000-4000-8000-0000000000a4";
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            0,
            [],
            [
              "access.users.view",
              "access.roles.view",
              "access.roles.manage",
              "access.users.manage",
              "people.view",
            ],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse(
            [
              {
                userId: named,
                personId: null,
                name: { given: "Morgan", family: "Finch" },
                accountName: "Ignored Account Name",
                email: "morgan.finch@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
              {
                userId: account,
                personId: null,
                name: null,
                accountName: "Grace Hopper",
                email: "grace.hopper@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
              {
                userId: emailed,
                personId: null,
                name: null,
                accountName: null,
                email: "second.user@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
              {
                userId: bare,
                personId: null,
                name: null,
                accountName: null,
                email: null,
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  const selects = await screen.findAllByRole("combobox", { name: "User" });
  expect(selects).toHaveLength(2);
  for (const select of selects) {
    const options = within(select).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Morgan Finch",
      "Grace Hopper",
      "second.user@example.test",
      "User without details · 00a4",
    ]);
  }
});

describe("account name in the users list rows", () => {
  const ACCOUNT = "00000000-0000-4000-8000-0000000000d1";
  const CHILD = "00000000-0000-4000-8000-0000000000d2";
  const CONTACT = "00000000-0000-4000-8000-0000000000d3";

  function listWith(users: unknown[]) {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    urlKeyedFetch({
      users: () =>
        new Response(JSON.stringify(usersListResponse(users, false)), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    installCommunitiesList(["parish"]);
  }

  const noContact = {
    userId: ACCOUNT,
    personId: null,
    name: null,
    accountName: "Grace Hopper",
    email: "grace.hopper@example.test",
    phone: null,
    minor: false,
    lastSignedInAt: null,
    appOnly: false,
  };

  function usersList(): HTMLElement {
    return screen.getByRole("list", { name: "Users" });
  }

  it("a row for a member with no contact shows the account name in the list", async () => {
    listWith([
      noContact,
      {
        userId: CONTACT,
        personId: "00000000-0000-4000-8000-0000000000e3",
        name: { given: "Morgan", family: "Finch" },
        accountName: null,
        email: "morgan.finch@example.test",
        phone: null,
        minor: false,
        lastSignedInAt: null,
        appOnly: false,
      },
    ]);
    await showUsers();
    await communitiesLoaded();

    await waitFor(() => {
      expect(within(usersList()).getByText("Grace Hopper")).toBeTruthy();
    });
    expect(within(usersList()).getByText("grace.hopper@example.test")).toBeTruthy();
    expect(within(usersList()).getByText("Morgan Finch")).toBeTruthy();
  });

  it("a minor row with an accountName from a stray response still shows no name", async () => {
    listWith([
      {
        userId: CHILD,
        personId: "00000000-0000-4000-8000-0000000000e4",
        name: null,
        accountName: "Stray Account Name",
        email: null,
        phone: null,
        minor: true,
        lastSignedInAt: null,
        appOnly: false,
      },
    ]);
    await showUsers();
    await communitiesLoaded();

    await waitFor(() => {
      expect(within(usersList()).getByText("Details hidden")).toBeTruthy();
    });
    expect(document.body.textContent).not.toContain("Stray Account Name");
  });

  it("search matches the account name", async () => {
    listWith([
      noContact,
      {
        userId: CONTACT,
        personId: "00000000-0000-4000-8000-0000000000e3",
        name: { given: "Morgan", family: "Finch" },
        accountName: null,
        email: "morgan.finch@example.test",
        phone: null,
        minor: false,
        lastSignedInAt: null,
        appOnly: false,
      },
    ]);
    await showUsers();
    await communitiesLoaded();
    await waitFor(() => {
      expect(within(usersList()).getByText("Grace Hopper")).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText("Search users"), { target: { value: "hopper" } });
    await waitFor(() => {
      expect(within(usersList()).queryByText("Morgan Finch")).toBeNull();
    });
    expect(within(usersList()).getByText("Grace Hopper")).toBeTruthy();
  });
});

it("renders 'No sign-in account' in the email slot when email is null and minor: false", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse([
            {
              userId: USER,
              personId: "00000000-0000-4000-8000-000000000099",
              name: { given: "Morgan", family: "Finch" },
              email: null,
              phone: "+61491570006",
              minor: false,
              lastSignedInAt: null,
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("No sign-in account")).toBeTruthy();
  expect(grantRows().getByText("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("+61491570006")).toBeTruthy();
});

it("renders '—' in the phone slot when phone is missing and phoneVisible is true", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse(
            [
              {
                userId: USER,
                personId: "00000000-0000-4000-8000-000000000099",
                name: { given: "Morgan", family: "Finch" },
                email: "morgan.finch@example.com",
                phone: null,
                minor: false,
                lastSignedInAt: null,
              },
            ],
            true,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("morgan.finch@example.com")).toBeTruthy();
  expect(grantRows().getByText("—")).toBeTruthy();
});

it("renders nothing in the phone slot when phoneVisible is false", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse(
            [
              {
                userId: USER,
                personId: "00000000-0000-4000-8000-000000000099",
                name: { given: "Morgan", family: "Finch" },
                email: "morgan.finch@example.com",
                phone: "+61491570006",
                minor: false,
                lastSignedInAt: null,
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("morgan.finch@example.com")).toBeTruthy();
  expect(document.body.textContent).not.toContain("+61491570006");
  expect(screen.queryByText("—")).toBeNull();
});

it("renders screen-reader-only labels for email and phone, omitting Phone: when phoneVisible is false", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(JSON.stringify(usersListResponse([defaultUserDetail], true)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("Email:", { exact: false })).toBeTruthy();
  expect(grantRows().getByText("Phone:", { exact: false })).toBeTruthy();
  expect(document.body.textContent).toContain("Email:");
  expect(document.body.textContent).toContain("Phone:");

  cleanup();
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(JSON.stringify(usersListResponse([defaultUserDetail], false)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("Email:", { exact: false })).toBeTruthy();
  expect(document.body.textContent).toContain("Email:");
  expect(screen.queryByText("Phone:", { exact: false })).toBeNull();
  expect(document.body.textContent).not.toContain("Phone:");
});

it("keeps ids view when users state has no row for that user", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(JSON.stringify(usersListResponse([])), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getAllByText("Organisation Owner", { exact: false }).length).toBeGreaterThan(0);
  expect(document.body.textContent).not.toContain("Morgan Finch");
});

it("shows 'Too many users to show details' and keeps ids view on 409", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 409 }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Too many users to show details")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getAllByText("Organisation Owner", { exact: false }).length).toBeGreaterThan(0);
});

it("shows 'Details unavailable. Try again.' and keeps ids view on 500", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 500 }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getAllByText("Organisation Owner", { exact: false }).length).toBeGreaterThan(0);
});

it("announces 'Details unavailable. Try again.' with status role after users/list 500", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 500 }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Details unavailable. Try again.");
});

it("shows 'Details unavailable. Try again.' on network unavailability", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => Promise.reject(new TypeError("Failed to fetch")),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
});

it("shows 'Details unavailable. Try again.' on rejected json()", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response("{ invalid-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
});

it("shows 'Details unavailable. Try again.' on malformed response body", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(JSON.stringify({ notUsers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
});

it("shows 'Details unavailable. Try again.' on non-200 with JSON body (502)", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () =>
      new Response(JSON.stringify({ error: "bad_gateway" }), {
        status: 502,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
});

it("shows no message and does not show page notice on users/list 403", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 403 }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.queryByText("You cannot manage roles")).toBeNull();
  expect(screen.queryByText(/Details unavailable/i)).toBeNull();
  expect(screen.queryByText(/Too many users/i)).toBeNull();
});

it("sends the person to sign in when users/list returns 401", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 401 }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("Your session ended. Sign in again to carry on.")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/sign-in");
  expect(router.state.location.search).toBe("?signout=ended");
});

it("does not call users/list when caller lacks access.users.view (exact call count 0)", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let usersCallCount = 0;
  const fetchSpy = urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(directory(0, [ownerGrant], ["access.roles.view", "access.roles.manage"])),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    users: () => {
      usersCallCount++;
      return new Response(JSON.stringify(usersListResponse()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(usersCallCount).toBe(0);

  expect(document.body.textContent).not.toContain(EMAIL);
  expect(document.body.textContent).not.toContain("Ada Person");
  expect(document.body.textContent).not.toContain("+61400000000");
  expect(document.body.textContent).toContain("Organisation Owner");
  expect(screen.queryByRole("button", { name: "Become the owner" })).toBeNull();

  const grantsCall = fetchSpy.mock.calls.find((call) =>
    String(call[0]).includes("/v1/access/grants/list"),
  );
  expect(grantsCall).toBeDefined();
  expect(String(grantsCall?.[0])).toBe("https://au.api.example.test/v1/access/grants/list");
  expect(String(grantsCall?.[0])).not.toContain("parish");
  expect(String(grantsCall?.[0])).not.toContain(TOKEN);
  const init = grantsCall?.[1] as RequestInit;
  expect(init.method).toBe("POST");
  expect(init.body).toBe(JSON.stringify({ communitySlug: "parish" }));
  expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
});

it("calls users/list again after a grant change through the form", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let usersCalls = 0;
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(directory(0, [ownerGrant], ["access.users.view", "access.roles.manage"])),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    users: () => {
      usersCalls++;
      const userDetail =
        usersCalls === 1
          ? defaultUserDetail
          : {
              ...defaultUserDetail,
              name: { given: "Morgan", family: "Finch-Lee" },
            };
      return new Response(JSON.stringify(usersListResponse([userDetail])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    other: (url) => {
      if (url.includes("/v1/access/grants/revoke")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findAllByText("Morgan Finch")).not.toHaveLength(0);
  expect(usersCalls).toBe(1);

  const revokeButton = screen.getByRole("button", { name: /^Revoke / });
  fireEvent.click(revokeButton);

  expect(await screen.findAllByText("Morgan Finch-Lee")).not.toHaveLength(0);
  expect(usersCalls).toBe(2);
});

it("regression: calls users/list exactly once for the new community when switching while grants/list is pending", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveParishGrants!: (value: Response) => void;
  const parishGrantsPromise = new Promise<Response>((resolve) => {
    resolveParishGrants = resolve;
  });

  const usersListCalledSlugs: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String((init as RequestInit).body));
    if (url.includes("/v1/access/grants/list")) {
      if (body.communitySlug === "parish") {
        return parishGrantsPromise;
      }
      if (body.communitySlug === "cathedral") {
        return new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
    }
    if (url.includes("/v1/access/users/list")) {
      usersListCalledSlugs.push(body.communitySlug);
      return new Response(JSON.stringify(usersListResponse()), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(null, { status: 404 });
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();

  await communitiesLoaded();

  chooseCommunity("cathedral");

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();

  resolveParishGrants(
    new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

  await act(async () => {
    await parishGrantsPromise;
  });

  expect(usersListCalledSlugs).toEqual(["cathedral"]);
});

it("renders under StrictMode without duplicate or inconsistent display", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({});
  await router.navigate("/settings/users");
  installCommunitiesList(["parish"]);
  render(
    <StrictMode>
      <TestShell />
    </StrictMode>,
  );

  await communitiesLoaded();

  expect(await findInGrantRows("Morgan Finch")).toBeTruthy();
  expect(grantRows().getByText("Organisation Owner")).toBeTruthy();
});

it("Pin 17(a): stale response after await post never calls json()", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveParishUsers!: (value: Response) => void;
  const parishUsersPromise = new Promise<Response>((resolve) => {
    resolveParishUsers = resolve;
  });

  let onParishUsersCalled!: () => void;
  const parishUsersCalledPromise = new Promise<void>((resolve) => {
    onParishUsersCalled = resolve;
  });

  const staleResponse = new Response(
    JSON.stringify(
      usersListResponse([
        {
          userId: USER,
          personId: "00000000-0000-4000-8000-000000000099",
          name: { given: "Alice", family: "One" },
          email: "alice1@example.com",
          phone: "+61491570006",
          minor: false,
          lastSignedInAt: null,
        },
      ]),
    ),
    { status: 200, headers: { "content-type": "application/json" } },
  );
  const jsonSpy = vi.spyOn(staleResponse, "json");

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String((init as RequestInit).body));
    if (url.includes("/v1/access/grants/list")) {
      return new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/access/users/list")) {
      if (body.communitySlug === "parish") {
        onParishUsersCalled();
        return parishUsersPromise;
      }
      if (body.communitySlug === "cathedral") {
        return new Response(
          JSON.stringify(
            usersListResponse([
              {
                userId: USER,
                personId: "00000000-0000-4000-8000-000000000099",
                name: { given: "Bob", family: "Two" },
                email: "bob2@example.com",
                phone: "+61491570156",
                minor: false,
                lastSignedInAt: null,
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response(null, { status: 404 });
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();

  await communitiesLoaded();

  // Wait until parish's users/list has actually been called
  await parishUsersCalledPromise;

  // Switch to cathedral while parish users/list is pending
  chooseCommunity("cathedral");

  expect(await findInGrantRows("Bob Two")).toBeTruthy();

  // Now resolve the stale parish response
  resolveParishUsers(staleResponse);
  await act(async () => {
    await parishUsersPromise;
  });

  expect(jsonSpy).not.toHaveBeenCalled();
});

it("Pin 17(b): stale response after json() never renders community 1 details", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveParishJson!: (value: unknown) => void;
  const parishJsonPromise = new Promise((resolve) => {
    resolveParishJson = resolve;
  });

  let onParishJsonCalled!: () => void;
  const parishJsonCalledPromise = new Promise<void>((resolve) => {
    onParishJsonCalled = resolve;
  });

  const staleResponse = {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => {
      onParishJsonCalled();
      return parishJsonPromise;
    },
  } as unknown as Response;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String((init as RequestInit).body));
    if (url.includes("/v1/access/grants/list")) {
      return new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/access/users/list")) {
      if (body.communitySlug === "parish") {
        return staleResponse;
      }
      if (body.communitySlug === "cathedral") {
        return new Response(
          JSON.stringify(
            usersListResponse([
              {
                userId: USER,
                personId: "00000000-0000-4000-8000-000000000099",
                name: { given: "Bob", family: "Two" },
                email: "bob2@example.com",
                phone: "+61491570156",
                minor: false,
                lastSignedInAt: null,
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response(null, { status: 404 });
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();

  await communitiesLoaded();

  // Wait until parish's json() is called and pending
  await parishJsonCalledPromise;

  // Switch to cathedral while parish json() is pending
  chooseCommunity("cathedral");

  expect(await findInGrantRows("Bob Two")).toBeTruthy();

  // Resolve stale json()
  resolveParishJson(
    usersListResponse([
      {
        userId: USER,
        personId: "00000000-0000-4000-8000-000000000099",
        name: { given: "Alice", family: "One" },
        email: "alice1@example.com",
        phone: "+61491570006",
        minor: false,
        lastSignedInAt: null,
      },
    ]),
  );

  await act(async () => {
    await parishJsonPromise;
  });

  expect(grantRows().getByText("Bob Two")).toBeTruthy();
  expect(document.body.textContent).not.toContain("Alice One");
  expect(document.body.textContent).not.toContain("alice1@example.com");
  expect(document.body.textContent).not.toContain("+61491570006");
});

it("Pin 17(c): stale response whose json() rejects leaves no 'Details unavailable' message", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let rejectParishJson!: (reason: unknown) => void;
  const parishJsonPromise = new Promise((_, reject) => {
    rejectParishJson = reject;
  });

  let onParishJsonCalled!: () => void;
  const parishJsonCalledPromise = new Promise<void>((resolve) => {
    onParishJsonCalled = resolve;
  });

  const staleResponse = {
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    json: () => {
      onParishJsonCalled();
      return parishJsonPromise;
    },
  } as unknown as Response;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String((init as RequestInit).body));
    if (url.includes("/v1/access/grants/list")) {
      return new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/access/users/list")) {
      if (body.communitySlug === "parish") {
        return staleResponse;
      }
      if (body.communitySlug === "cathedral") {
        return new Response(
          JSON.stringify(
            usersListResponse([
              {
                userId: USER,
                personId: "00000000-0000-4000-8000-000000000099",
                name: { given: "Bob", family: "Two" },
                email: "bob2@example.com",
                phone: "+61491570156",
                minor: false,
                lastSignedInAt: null,
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response(null, { status: 404 });
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();

  await communitiesLoaded();

  // Wait until parish's json() is called and pending
  await parishJsonCalledPromise;

  // Switch to cathedral while parish json() is pending
  chooseCommunity("cathedral");

  expect(await findInGrantRows("Bob Two")).toBeTruthy();

  // Reject stale json()
  rejectParishJson(new Error("rejected json"));

  await act(async () => {
    try {
      await parishJsonPromise;
    } catch {
      // expected
    }
  });

  expect(screen.queryByText(/Details unavailable/i)).toBeNull();
  expect(grantRows().getByText("Bob Two")).toBeTruthy();
});

it("Pin 19: clears users state on community change while new users/list is pending", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const pendingPromise = new Promise<Response>(() => {});

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const body = JSON.parse(String((init as RequestInit).body));
    if (url.includes("/v1/access/grants/list")) {
      return new Response(JSON.stringify(directory(0, [ownerGrant], ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/access/users/list")) {
      if (body.communitySlug === "parish") {
        return new Response(
          JSON.stringify(
            usersListResponse([
              {
                userId: USER,
                personId: "00000000-0000-4000-8000-000000000099",
                name: { given: "Alice", family: "One" },
                email: "alice1@example.com",
                phone: "+61491570006",
                minor: false,
                lastSignedInAt: null,
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (body.communitySlug === "cathedral") {
        return pendingPromise; // Held pending, never resolves
      }
    }
    return new Response(null, { status: 404 });
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();

  await communitiesLoaded();

  expect(await findInGrantRows("Alice One")).toBeTruthy();
  expect(grantRows().getByText("alice1@example.com")).toBeTruthy();
  expect(grantRows().getByText("+61491570006")).toBeTruthy();

  // Switch to cathedral: grants/list will resolve, but users/list is held pending
  chooseCommunity("cathedral");

  // Cathedral's grants list is loaded: row shows USER in ids view
  expect(await findInGrantRows(USER, { exact: false })).toBeTruthy();

  // While users/list is pending, community 2's row for USER shows NO community-1 name, email or phone
  expect(document.body.textContent).not.toContain("Alice One");
  expect(document.body.textContent).not.toContain("alice1@example.com");
  expect(document.body.textContent).not.toContain("+61491570006");
});

it("hides custom role creation at the limit of 20", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(directory(20, [ownerGrant])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByText("Custom role limit reached")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(document.body.textContent).not.toContain(EMAIL);
});

it("shows no grants without a bootstrap control", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(directory(0, [])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByText("No role grants")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Become the owner" })).toBeNull();
});

it("hides Grant, Revoke, and Delete without access.roles.manage", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            1,
            [ownerGrant],
            ["access.users.view", "access.roles.view", "access.users.manage"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Delete custom role / })).toBeNull();
  expect(screen.getByRole("button", { name: "Link" })).toBeTruthy();
});

it("hides the create custom role form without access.roles.manage", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            1,
            [ownerGrant],
            ["access.users.view", "access.roles.view", "access.users.manage"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Custom role key" })).toBeNull();
  expect(screen.getByRole("button", { name: "Link" })).toBeTruthy();
});

it("hides Link without access.users.manage", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify(
        directory(
          1,
          [ownerGrant],
          ["access.users.view", "access.roles.view", "access.roles.manage"],
        ),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Delete custom role / })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
});

it("hides the grant form without access.users.view", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            1,
            [ownerGrant],
            ["access.roles.manage", "access.roles.view", "access.users.manage"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
});

it("hides the grant form without access.roles.view", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            1,
            [ownerGrant],
            ["access.roles.manage", "access.users.view", "access.users.manage"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
});

it("hides the link form without access.users.view", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            1,
            [ownerGrant],
            ["access.users.manage", "access.roles.view", "access.roles.manage"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
});

it("hides the link form without access.roles.view", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            1,
            [ownerGrant],
            ["access.users.manage", "access.users.view", "access.roles.manage"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
});

it("shows the role errors for 403 and 409", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 403 }));
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  cleanup();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 409 }));
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();
  expect(await screen.findByText("That change was rejected")).toBeTruthy();
});

it("loads from the context slug with no slug field of its own", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  sessionStorage.setItem("community-hub.community", "parish");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(directory(0, [ownerGrant])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showUsers();
  expect(within(screen.getByRole("main")).queryByRole("textbox", { name: "Community" })).toBeNull();
  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
});

it("clears rows and write controls when switching to a community that answers 403", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    const body = JSON.parse(String((init as RequestInit).body));
    if (body.communitySlug === "parish") {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 403 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();

  chooseCommunity("cathedral");

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
});

it("ignores a stale response that arrives after the slug has changed", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveCathedral!: (value: Response) => void;
  const cathedralPromise = new Promise<Response>((resolve) => {
    resolveCathedral = resolve;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    const body = JSON.parse(String((init as RequestInit).body));
    if (body.communitySlug === "cathedral") {
      return cathedralPromise;
    }
    if (body.communitySlug === "abbey") {
      return Promise.resolve(
        new Response(JSON.stringify(directory(0, [], ["access.roles.manage"])), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["cathedral", "abbey"]);
  await showUsers();

  await communitiesLoaded();

  chooseCommunity("abbey");

  expect(await screen.findByText("No role grants")).toBeTruthy();

  resolveCathedral(
    new Response(JSON.stringify(directory(0, [ownerGrant], ["access.roles.manage"])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

  await act(async () => {
    await cathedralPromise;
  });

  expect(screen.getByText("No role grants")).toBeTruthy();
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
});

it("retries fetching when Set is pressed again with the same slug", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let attempts = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    if (String(input).includes("/v1/access/grants/list")) {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify(directory(0, [ownerGrant], ["access.roles.manage"])), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();
  expect(attempts).toBe(1);

  chooseCommunity("parish");

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(attempts).toBe(2);
});

it("ignores a write that finishes after switching to a forbidden community", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveRevoke!: (value: Response) => void;
  const revokePromise = new Promise<Response>((resolve) => {
    resolveRevoke = resolve;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/access/grants/revoke")) {
      return revokePromise;
    }
    const body = JSON.parse(String((init as RequestInit).body));
    if (body.communitySlug === "parish") {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 403 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  const revokeButton = screen.getByRole("button", { name: /^Revoke / });

  fireEvent.click(revokeButton);

  chooseCommunity("cathedral");

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  resolveRevoke(new Response(null, { status: 200 }));
  await act(async () => {
    await revokePromise;
  });

  expect(screen.getByText("You cannot manage roles")).toBeTruthy();
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
});

it("ends the session when a write from the community that was left finishes with 401", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveRevoke!: (value: Response) => void;
  const revokePromise = new Promise<Response>((resolve) => {
    resolveRevoke = resolve;
  });
  let parishLists = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/access/grants/revoke")) {
      return revokePromise;
    }
    if (url.endsWith("/v1/access/grants/list")) {
      const body = JSON.parse(String((init as RequestInit).body));
      if (body.communitySlug === "parish") {
        parishLists++;
        return Promise.resolve(
          new Response(
            JSON.stringify(
              directory(
                1,
                [ownerGrant],
                [
                  "access.users.view",
                  "access.roles.view",
                  "access.roles.manage",
                  "access.users.manage",
                ],
              ),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    return Promise.resolve(new Response(null, { status: 403 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  const revokeButton = screen.getByRole("button", { name: /^Revoke / });

  fireEvent.click(revokeButton);

  chooseCommunity("cathedral");

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  resolveRevoke(new Response(null, { status: 401 }));
  await act(async () => {
    await revokePromise;
  });

  // A 401 means the token was refused, whichever community the write was for: the session ends.
  expect(await screen.findByText("Your session ended. Sign in again to carry on.")).toBeTruthy();
  expect(router.state.location.pathname).toBe("/sign-in");
  expect(parishLists).toBe(1);
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
});

it("ignores a follow-up reload that finishes after switching to a forbidden community", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);

  let parishListCalls = 0;
  let resolveParishReload!: (value: Response) => void;
  const parishReloadPromise = new Promise<Response>((resolve) => {
    resolveParishReload = resolve;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/access/grants/revoke")) {
      return Promise.resolve(new Response(null, { status: 200 }));
    }
    if (url.includes("/v1/access/grants/list")) {
      const body = JSON.parse(String((init as RequestInit).body));
      if (body.communitySlug === "parish") {
        parishListCalls++;
        if (parishListCalls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                directory(1, [ownerGrant], ["access.roles.manage", "access.users.manage"]),
              ),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        return parishReloadPromise;
      }
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  const revokeButton = screen.getByRole("button", { name: /^Revoke / });

  fireEvent.click(revokeButton);

  await vi.waitFor(() => {
    expect(parishListCalls).toBe(2);
  });

  chooseCommunity("cathedral");

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  resolveParishReload(
    new Response(JSON.stringify(directory(0, [ownerGrant], ["access.roles.manage"])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );

  await act(async () => {
    await parishReloadPromise;
  });
  await act(async () => {});

  expect(screen.getByText("You cannot manage roles")).toBeTruthy();
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
});

function billingStatusResponse(state: string) {
  return new Response(
    JSON.stringify({
      state,
      canView: true,
      canManage: true,
      trial_end: null,
      grace_until: null,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

it.each(["none", "read_only"])(
  "hides all write controls and shows read-only alert in %s (pin 16)",
  async (state) => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/v1/billing/status")) {
        return Promise.resolve(billingStatusResponse(state));
      }
      if (url.includes("/v1/access/grants/list")) {
        return Promise.resolve(
          new Response(
            JSON.stringify(
              directory(
                1,
                [ownerGrant],
                [
                  "access.users.view",
                  "access.roles.view",
                  "access.roles.manage",
                  "access.users.manage",
                ],
              ),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    installCommunitiesList(["parish"]);
    const container = await showUsers();
    await communitiesLoaded();

    const readOnlyAlert = (
      await screen.findByText("Read-only until billing is settled")
    ).closest<HTMLElement>('[data-slot="alert"]')!;
    expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");

    expect(screen.getByText(USER, { exact: false })).toBeTruthy();
    expect(screen.getByText("role_0", { exact: false })).toBeTruthy();

    expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete custom role / })).toBeNull();
    expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Custom role key" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "User" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Role" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Person" })).toBeNull();

    const results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
  },
);

it.each(["grace", "retrying", "ok", "invoiced"])(
  "shows write controls and no alert in %s",
  async (state) => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/v1/billing/status")) {
        return Promise.resolve(billingStatusResponse(state));
      }
      if (url.includes("/v1/access/grants/list")) {
        return Promise.resolve(
          new Response(
            JSON.stringify(
              directory(
                1,
                [ownerGrant],
                [
                  "access.users.view",
                  "access.roles.view",
                  "access.roles.manage",
                  "access.users.manage",
                ],
              ),
            ),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    installCommunitiesList(["parish"]);
    await showUsers();
    await communitiesLoaded();

    expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Revoke / })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create custom role" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Delete custom role / })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unlink" })).toBeTruthy();
    expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  },
);

it("keeps write controls visible and hides read-only alert when billing status is unknown or fails", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    if (url.includes("/v1/access/grants/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
});

it("hides Grant while status is loading after switching to a read_only community", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveCathedralStatus!: (value: Response) => void;
  const cathedralStatusPromise = new Promise<Response>((resolve) => {
    resolveCathedralStatus = resolve;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      const body = JSON.parse(String((init as RequestInit).body)) as { communitySlug?: string };
      if (body.communitySlug === "parish") {
        return Promise.resolve(billingStatusResponse("ok"));
      }
      if (body.communitySlug === "cathedral") {
        return cathedralStatusPromise;
      }
    }
    if (url.includes("/v1/access/grants/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();

  chooseCommunity("cathedral");

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();

  resolveCathedralStatus(billingStatusResponse("read_only"));
  await act(async () => {
    await cathedralStatusPromise;
  });

  expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
});

it("handles 402 on mutation by showing read-only alert, hiding write controls, and calling refresh exactly once", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let statusCalls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      statusCalls++;
      return Promise.resolve(billingStatusResponse("ok"));
    }
    if (url.includes("/v1/access/grants/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (url.includes("/v1/access/grants/revoke")) {
      return Promise.resolve(new Response(null, { status: 402 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  const revokeButton = await screen.findByRole("button", { name: /^Revoke / });
  expect(statusCalls).toBe(1);

  fireEvent.click(revokeButton);

  const readOnlyAlert = (
    await screen.findByText("Read-only until billing is settled")
  ).closest<HTMLElement>('[data-slot="alert"]')!;
  expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");
  expect(statusCalls).toBe(2);

  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Delete custom role / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
});

it("ignores a 402 mutation response that arrives after switching community", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveRevoke!: (value: Response) => void;
  const revokePromise = new Promise<Response>((resolve) => {
    resolveRevoke = resolve;
  });
  let statusCalls = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      statusCalls++;
      return Promise.resolve(billingStatusResponse("ok"));
    }
    if (url.includes("/v1/access/grants/revoke")) {
      return revokePromise;
    }
    if (url.includes("/v1/access/grants/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  const revokeButton = await screen.findByRole("button", { name: /^Revoke / });
  expect(statusCalls).toBe(1);

  fireEvent.click(revokeButton);

  chooseCommunity("cathedral");

  await screen.findByText(USER, { exact: false });
  expect(statusCalls).toBe(2);

  resolveRevoke(new Response(null, { status: 402 }));
  await act(async () => {
    await revokePromise;
  });

  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(statusCalls).toBe(2);
});

it("resets read-only blocked state when switching community after a 402 write", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let statusCalls = 0;
  let revokeCalls = 0;
  let listCalls = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      statusCalls++;
      return Promise.resolve(billingStatusResponse("ok"));
    }
    if (url.includes("/v1/access/grants/revoke")) {
      revokeCalls++;
      return Promise.resolve(new Response(null, { status: 402 }));
    }
    if (url.includes("/v1/access/grants/list")) {
      listCalls++;
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showUsers();
  await communitiesLoaded();

  const revokeButton = await screen.findByRole("button", { name: /^Revoke / });
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Create custom role" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Delete custom role / })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Link" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Unlink" })).toBeTruthy();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(statusCalls).toBe(1);
  expect(listCalls).toBe(1);

  fireEvent.click(revokeButton);

  const readOnlyAlert = (
    await screen.findByText("Read-only until billing is settled")
  ).closest<HTMLElement>('[data-slot="alert"]')!;
  expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");
  expect(statusCalls).toBe(2);
  expect(revokeCalls).toBe(1);

  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Revoke / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Delete custom role / })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();

  chooseCommunity("cathedral");

  expect(await screen.findByRole("button", { name: /^Revoke / })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Create custom role" })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Delete custom role / })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Link" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Unlink" })).toBeTruthy();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(statusCalls).toBe(3);
  expect(listCalls).toBe(2);
  expect(revokeCalls).toBe(1);
});

it("renders Users & Roles in StrictMode cleanly", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      return Promise.resolve(billingStatusResponse("none"));
    }
    if (url.includes("/v1/access/grants/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify(
            directory(
              1,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  await router.navigate("/settings/users");
  installCommunitiesList(["parish"]);
  render(
    <StrictMode>
      <TestShell />
    </StrictMode>,
  );
  await communitiesLoaded();

  expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
});

it("hides 'Create custom role' button when custom role limit of 20 is reached, and shows it when fewer (pin 34)", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(directory(20, [ownerGrant], ["access.roles.manage"])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getByText("Custom role limit reached")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();

  cleanup();
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(directory(19, [ownerGrant], ["access.roles.manage"])), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByRole("button", { name: "Create custom role" })).toBeTruthy();
  expect(screen.queryByText("Custom role limit reached")).toBeNull();
});

it("gives each list item flex flex-wrap items-center gap-2 across all five lists", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify({
          grants: [ownerGrant],
          customRoles: [
            {
              customRoleId: "00000000-0000-4000-8000-000000000001",
              key: "custom_role",
              permissions: ["access.users.view"],
            },
          ],
          catalogue: ["access.users.view", "access.roles.manage"],
          builtIn: [
            {
              roleKey: "org_owner",
              scope: "organisation",
              permissions: ["access.users.view"],
            },
          ],
          userLinks: [
            {
              userId: USER,
              personId: "00000000-0000-4000-8000-000000000099",
            },
          ],
          permissions: ["access.users.view", "access.roles.manage"],
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
  });
  installCommunitiesList(["parish"]);
  const container = await showUsers();
  await communitiesLoaded();

  expect(await screen.findAllByText(USER, { exact: false })).toHaveLength(2);
  const listItems = container.querySelectorAll("li");
  expect(listItems.length).toBe(5);
  for (const li of listItems) {
    expect(li.className).toContain("flex");
    expect(li.className).toContain("flex-wrap");
    expect(li.className).toContain("items-center");
    expect(li.className).toContain("gap-2");
  }
});

it("pin 46: grant and link forms have no text input named User and the select lists the users", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const named = "00000000-0000-4000-8000-0000000000a1";
  const emailed = "00000000-0000-4000-8000-0000000000a2";
  const bare = "00000000-0000-4000-8000-0000000000a3";
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            0,
            [],
            [
              "access.users.view",
              "access.roles.view",
              "access.roles.manage",
              "access.users.manage",
              "people.view",
            ],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse(
            [
              {
                userId: named,
                personId: null,
                name: { given: "Morgan", family: "Finch" },
                email: "morgan.finch@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
              {
                userId: emailed,
                personId: null,
                name: null,
                email: "second.user@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
              {
                userId: bare,
                personId: null,
                name: null,
                email: null,
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findAllByRole("option", { name: "Morgan Finch" })).toHaveLength(2);
  const selects = screen.getAllByRole("combobox", { name: "User" });
  expect(selects).toHaveLength(2);
  const labels = ["Morgan Finch", "second.user@example.test", "User without details · 00a3"];
  const values = [named, emailed, bare];
  for (const select of selects) {
    const options = within(select).getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(labels);
    expect(options.map((option) => (option as HTMLOptionElement).value)).toEqual(values);
    expect((select as HTMLSelectElement).disabled).toBe(false);
  }
  expect(screen.queryByRole("textbox", { name: "User" })).toBeNull();
  expect(document.querySelector("input[name='User']")).toBeNull();
  expect(document.querySelector("input[aria-label='User']")).toBeNull();
});

it("shows Invite someone first and disables the user select when the users list is empty", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            0,
            [],
            [
              "access.users.view",
              "access.roles.view",
              "access.roles.manage",
              "access.users.manage",
            ],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    users: () =>
      new Response(JSON.stringify(usersListResponse([], false)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  const links = await screen.findAllByRole("link", { name: "Invite someone first" });
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link.getAttribute("href")).toBe("#invite-user");
  }
  const selects = screen.getAllByRole("combobox", { name: "User" });
  expect(selects).toHaveLength(2);
  for (const select of selects) {
    expect((select as HTMLSelectElement).disabled).toBe(true);
  }
});

it("sends the selected user id in the grant body", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const second = "00000000-0000-4000-8000-0000000000b2";
  let grantBody: unknown;
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(0, [], ["access.users.view", "access.roles.view", "access.roles.manage"]),
        ),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse(
            [
              defaultUserDetail,
              {
                userId: second,
                personId: null,
                name: null,
                email: "second.user@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
                appOnly: false,
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    other: (url, init) => {
      if (url.includes("/v1/access/grants")) {
        grantBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify(
            directory(0, [], ["access.users.view", "access.roles.view", "access.roles.manage"]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  expect(await screen.findByRole("option", { name: "second.user@example.test" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "User" }), { target: { value: second } });
  fireEvent.change(screen.getByRole("textbox", { name: "Role" }), { target: { value: "staff" } });
  fireEvent.click(screen.getByRole("button", { name: "Grant" }));

  await vi.waitFor(() => {
    expect(grantBody).toEqual({ communitySlug: "parish", userId: second, roleKey: "staff" });
  });
});

it("sends the selected user id and contact in the link body", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const second = "00000000-0000-4000-8000-0000000000b2";
  const personId = "00000000-0000-4000-8000-0000000000d1";
  let linkBody: unknown;
  urlKeyedFetch({
    grants: () =>
      new Response(
        JSON.stringify(
          directory(
            0,
            [],
            ["access.users.view", "access.roles.view", "access.users.manage", "people.view"],
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    users: () =>
      new Response(
        JSON.stringify(
          usersListResponse(
            [
              defaultUserDetail,
              {
                userId: second,
                personId: null,
                name: null,
                email: "second.user@example.test",
                phone: null,
                minor: false,
                lastSignedInAt: null,
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    other: (url, init) => {
      if (url.includes("/v1/people/list")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: personId,
                personId,
                givenName: "Nia",
                familyName: "Parish",
                isMinor: false,
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/v1/access/user-links") && !url.includes("delete")) {
        linkBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify(
            directory(
              0,
              [],
              ["access.users.view", "access.roles.view", "access.users.manage", "people.view"],
            ),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  });

  installCommunitiesList(["parish"]);
  await showUsers();
  await communitiesLoaded();

  const linkButton = await screen.findByRole("button", { name: "Link" });
  const form = linkButton.closest("form");
  if (form === null) {
    throw new Error("link form missing");
  }
  expect(
    await within(form).findByRole("option", { name: "second.user@example.test" }),
  ).toBeTruthy();
  fireEvent.change(within(form).getByRole("combobox", { name: "User" }), {
    target: { value: second },
  });
  fireEvent.change(within(form).getByRole("textbox", { name: "Contact" }), {
    target: { value: "Nia" },
  });
  fireEvent.click(within(form).getByRole("button", { name: "Search" }));
  fireEvent.click(await within(form).findByRole("button", { name: "Nia Parish" }));
  fireEvent.click(within(form).getByRole("button", { name: "Link" }));

  await vi.waitFor(() => {
    expect(linkBody).toEqual({ communitySlug: "parish", userId: second, personId });
  });
  expect(form.textContent).not.toContain(personId);
});

it("pin 95: the Community Admin role says it can view children's details, and people.restricted.read says adults only", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const roles = {
    ...directory(
      0,
      [ownerGrant],
      ["access.users.view", "access.roles.view", "access.roles.manage"],
    ),
    catalogue: ["access.users.view", "people.restricted.read"],
    builtIn: [
      {
        roleKey: "community_admin",
        scope: "community",
        permissions: ["access.users.view", "people.restricted.read"],
      },
      {
        roleKey: "safeguarding_officer",
        scope: "community",
        permissions: ["people.restricted.read"],
      },
    ],
  };
  urlKeyedFetch({
    grants: () =>
      new Response(JSON.stringify(roles), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

  installCommunitiesList(["parish"]);
  const container = await showUsers();
  await communitiesLoaded();

  // The role description sits with the role, and only that role has one.
  const sentence = "Can view children's details (a second-factor check for each field)";
  const description = await screen.findByText(sentence);
  expect(screen.getAllByText(sentence)).toHaveLength(1);
  expect(description.closest("li")?.textContent).toContain("Community Admin");
  expect(screen.getByText("Safeguarding Officer", { exact: false }).textContent).not.toContain(
    sentence,
  );

  // The permission list says what people.restricted.read covers, and the checkbox points to it.
  const note = screen.getByText("Restricted details of adults");
  const checkbox = screen.getByRole("checkbox", { name: "people.restricted.read" });
  expect(note.id).not.toBe("");
  expect(checkbox.getAttribute("aria-describedby")).toBe(note.id);
  expect(
    screen.getByRole("checkbox", { name: "access.users.view" }).getAttribute("aria-describedby"),
  ).toBeNull();

  const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  expect(resultIds(results, "violations")).toEqual([]);
});

describe("Reset two-factor (staff two-factor recovery, task 11)", () => {
  const CALLER = "00000000-0000-4000-8000-0000000000c1";
  const OTHER_OWNER = "00000000-0000-4000-8000-0000000000c2";
  const ADMIN = "00000000-0000-4000-8000-0000000000c3";
  const STAFF = "00000000-0000-4000-8000-0000000000c4";
  const OWNER_NOTE = "Only an owner or Community Hub support can reset an owner's two-factor.";
  const DESCRIPTION =
    "This removes their authenticator app, passkeys and backup codes, and signs them out of the admin. The next time they sign in with an email code, they need a set-up code before they can set up two-factor again. You will see the set-up code once.";
  // Built at run time, so no code-shaped literal is committed.
  const CODE = ["WXYZ", "2345", "ABCD", "EFGH"].join("-");
  const RESET_GIVE =
    "Two-factor was reset. Give this code to the person by phone or in person. It works once and expires in 7 days. It will not be shown again.";
  const MESSAGES = {
    done: "Two-factor was reset. They have been signed out of the admin.",
    support: "Only Community Hub support can reset this person's two-factor. Contact support.",
    recovery:
      "You signed in with a backup code. Sign in again with your app or passkey to reset someone's two-factor.",
    cannot: "You can't reset this person's two-factor.",
    network: "Couldn't reset. Check your connection and try again.",
    noCode:
      "Two-factor was reset, but no set-up code arrived. If this person's row says Awaiting set-up code, use Issue set-up code there.",
    server: "Something went wrong. Try again in a minute.",
    second: "Your check didn't go through. Try again.",
  } as const;

  function grant(grantId: string, userId: string, roleKey: string, scope = "community") {
    return { grantId, scope, userId, roleKey, customRoleId: null, customRoleKey: null };
  }

  function person(userId: string, given: string, family: string) {
    return {
      userId,
      personId: `00000000-0000-4000-8000-${userId.slice(-12)}`,
      name: { given, family },
      email: `${given.toLowerCase()}@users.example.test`,
      phone: null,
      minor: false,
      lastSignedInAt: null,
    };
  }

  const PEOPLE = [
    person(CALLER, "Casey", "Caller"),
    person(OTHER_OWNER, "Olive", "Owner"),
    person(ADMIN, "Adam", "Admin"),
    person(STAFF, "Sasha", "Staff"),
  ];

  const DEFAULT_GRANTS = [
    grant("00000000-0000-4000-8000-000000000101", CALLER, "org_owner", "organisation"),
    grant("00000000-0000-4000-8000-000000000102", OTHER_OWNER, "org_owner", "organisation"),
    grant("00000000-0000-4000-8000-000000000103", ADMIN, "org_admin", "organisation"),
    grant("00000000-0000-4000-8000-000000000104", STAFF, "member"),
  ];

  type Setup = {
    userId?: string | null;
    roles?: { communityAdmin?: boolean; orgOwner?: boolean; orgAdmin?: boolean };
    grants?: ReturnType<typeof grant>[];
    billing?: string;
    // Answers to the reset, in order; the last one repeats.
    resets?: (Response | "network" | (() => Promise<Response>))[];
    communities?: string[];
    invitations?: unknown[];
  };

  type Seen = { url: string; init: RequestInit | undefined; body: unknown };

  function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  async function open(setup: Setup = {}) {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    const resets: Seen[] = [];
    const codes: Seen[] = [];
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/v1/access/capabilities") {
        return Promise.resolve(
          json(200, {
            userId: setup.userId === undefined ? CALLER : setup.userId,
            permissions: {
              "people.view": true,
              "people.manage": true,
              "people.restricted.read": true,
              "people.delete": false,
              "service_times.manage": false,
            },
            entitlements: {
              "people.directory": true,
              "people.households": true,
              "module.engagement": false,
            },
            roles: {
              communityAdmin: false,
              orgOwner: true,
              orgAdmin: false,
              ...setup.roles,
            },
          }),
        );
      }
      if (path === "/v1/billing/status") {
        return Promise.resolve(billingStatusResponse(setup.billing ?? "ok"));
      }
      if (path === "/v1/access/grants/list") {
        return Promise.resolve(
          json(
            200,
            directory(0, setup.grants ?? DEFAULT_GRANTS, [
              "access.users.view",
              "access.roles.view",
              "access.roles.manage",
              "access.users.manage",
            ]),
          ),
        );
      }
      if (path === "/v1/access/users/list") {
        // Once a person has been reset the list says they are waiting for a set-up code.
        const reset = resets.map((seen) => (seen.body as { userId: string }).userId);
        const people = PEOPLE.map((row) => ({
          ...row,
          awaitingSetupCode: reset.includes(row.userId),
        }));
        return Promise.resolve(json(200, usersListResponse(people, false)));
      }
      if (path === "/v1/access/invitations/list") {
        return Promise.resolve(json(200, { invitations: setup.invitations ?? [] }));
      }
      if (path === "/v1/access/second-factor/reset") {
        resets.push({ url, init, body });
        const answers = setup.resets ?? [json(200, { code: CODE })];
        const answer = answers[Math.min(resets.length - 1, answers.length - 1)];
        if (answer === "network" || answer === undefined) {
          return Promise.reject(new TypeError("network"));
        }
        if (typeof answer === "function") {
          return answer();
        }
        return Promise.resolve(answer.clone());
      }
      if (path === "/v1/auth/second-factor") {
        return Promise.resolve(
          json(200, {
            totp: { confirmedAt: "2026-03-04T05:06:07.000Z" },
            passkeys: [],
            backupCodesLeft: 8,
            freshUntil: null,
            recoveryUntil: null,
          }),
        );
      }
      if (path === "/v1/auth/second-factor/fresh") {
        codes.push({ url, init, body });
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    installCommunitiesList(setup.communities ?? ["parish"]);
    await showUsers();
    await communitiesLoaded();
    await screen.findAllByText("Sasha Staff");
    return { resets, codes, consoleSpies };
  }

  // The rows of one person, found by the id that the list shows in small print.
  function rows(userId: string): HTMLElement[] {
    return Array.from(document.querySelectorAll("li")).filter((item) =>
      item.textContent?.includes(userId),
    );
  }

  function actionsIn(userId: string): HTMLElement[] {
    return rows(userId).flatMap((row) =>
      within(row).queryAllByRole("button", { name: /^Reset two-factor/ }),
    );
  }

  function noteCount(): number {
    return screen.queryAllByText(OWNER_NOTE).length;
  }

  async function action(userId: string): Promise<HTMLElement> {
    await waitFor(() => {
      expect(actionsIn(userId).length).toBe(1);
    });
    return actionsIn(userId)[0] as HTMLElement;
  }

  async function closeCode(name = "Done"): Promise<void> {
    const dialog = await screen.findByRole("dialog", { name: "Set-up code" });
    fireEvent.click(within(dialog).getByRole("button", { name }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  }

  async function confirmReset(userId: string): Promise<HTMLElement> {
    const button = await action(userId);
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reset two-factor" }));
    return button;
  }

  it('pin 46: a Community Admin sees no "Reset two-factor" action', async () => {
    await open({ roles: { communityAdmin: true, orgOwner: false, orgAdmin: false } });
    await screen.findAllByText("Olive Owner");
    expect(screen.queryAllByRole("button", { name: /Reset two-factor/ })).toEqual([]);
    expect(noteCount()).toBe(0);
  });

  it("a staff caller sees no action and no note", async () => {
    await open({ roles: { orgOwner: false, orgAdmin: false } });
    await screen.findAllByText("Olive Owner");
    expect(screen.queryAllByRole("button", { name: /Reset two-factor/ })).toEqual([]);
    expect(noteCount()).toBe(0);
  });

  it("a caller whose own id is not known sees no action and no note, whatever the roles say", async () => {
    await open({ userId: null, roles: { orgOwner: true, orgAdmin: true } });
    await screen.findAllByText("Olive Owner");
    expect(screen.queryAllByRole("button", { name: /Reset two-factor/ })).toEqual([]);
    expect(noteCount()).toBe(0);
  });

  it("an owner sees the action on every other person, an owner included, never on their own row", async () => {
    await open();
    await action(OTHER_OWNER);
    await action(ADMIN);
    await action(STAFF);
    expect(actionsIn(CALLER)).toEqual([]);
    expect(noteCount()).toBe(0);
    expect(actionsIn(OTHER_OWNER)[0]?.getAttribute("aria-label")).toBe(
      "Reset two-factor for Olive Owner",
    );
  });

  it("pin 47: no action on the caller's own row; an org_admin sees the note, not the action, on an owner's rows", async () => {
    await open({
      roles: { orgOwner: false, orgAdmin: true },
      userId: ADMIN,
      grants: [
        ...DEFAULT_GRANTS,
        grant("00000000-0000-4000-8000-000000000105", OTHER_OWNER, "community_admin"),
        grant("00000000-0000-4000-8000-000000000106", ADMIN, "member"),
      ],
    });
    await action(STAFF);
    expect(actionsIn(ADMIN)).toEqual([]);
    expect(actionsIn(OTHER_OWNER)).toEqual([]);
    expect(actionsIn(CALLER)).toEqual([]);
    // The other owner holds two rows (owner and Community Admin), and both carry the note.
    expect(rows(OTHER_OWNER).length).toBe(2);
    for (const row of rows(OTHER_OWNER)) {
      expect(within(row).getByText(OWNER_NOTE)).toBeTruthy();
    }
    // The first owner holds one row, and it carries the note too.
    expect(rows(CALLER).length).toBe(1);
    expect(within(rows(CALLER)[0] as HTMLElement).getByText(OWNER_NOTE)).toBeTruthy();
    expect(noteCount()).toBe(3);
    expect(within(rows(STAFF)[0] as HTMLElement).queryByText(OWNER_NOTE)).toBeNull();
    expect(within(rows(ADMIN)[0] as HTMLElement).queryByText(OWNER_NOTE)).toBeNull();
  });

  it("shows the action once for a person who holds several grants", async () => {
    await open({
      grants: [
        ...DEFAULT_GRANTS,
        grant("00000000-0000-4000-8000-000000000105", STAFF, "community_admin"),
        grant("00000000-0000-4000-8000-000000000106", STAFF, "finance"),
      ],
    });
    await action(STAFF);
    expect(rows(STAFF).length).toBe(3);
    expect(actionsIn(STAFF).length).toBe(1);
  });

  it("keeps the action when billing is read-only, while the write controls stay hidden", async () => {
    await open({ billing: "read_only" });
    await action(STAFF);
    await screen.findByText("Read-only until billing is settled");
    expect(screen.queryAllByRole("button", { name: /^Revoke / })).toEqual([]);
    expect(actionsIn(STAFF).length).toBe(1);
  });

  it("asks first: the dialog says what a reset does, nothing is sent until it is confirmed, and axe passes", async () => {
    const { resets } = await open();
    const button = await action(STAFF);
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Reset two-factor?")).toBeTruthy();
    expect(within(dialog).getByText(DESCRIPTION)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Reset two-factor" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(resets).toEqual([]);

    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("hides the page behind the open reset dialog from assistive technology", async () => {
    await open();
    const button = await action(STAFF);
    expect(screen.getByRole("button", { name: button.getAttribute("aria-label") ?? "" })).toBe(
      button,
    );
    fireEvent.click(button);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    expect(
      screen.queryByRole("button", { name: button.getAttribute("aria-label") ?? "" }),
    ).toBeNull();
  });

  it("wraps focus inside the open reset dialog on Tab and Shift+Tab", async () => {
    await open();
    fireEvent.click(await action(STAFF));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });

    // jsdom does not move focus on a key press. Tab from the last control lands on the next
    // stop in the tab order, which is the guard just after the dialog; Shift+Tab from the first
    // control lands on the guard just before it. The trap must send focus back in.
    const buttons = within(dialog).getAllByRole("button");
    const after = dialog.nextElementSibling as HTMLElement | null;
    const before = dialog.previousElementSibling as HTMLElement | null;
    expect(after?.getAttribute("tabindex")).toBe("0");
    expect(before?.getAttribute("tabindex")).toBe("0");

    buttons[buttons.length - 1]?.focus();
    after?.focus();
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    expect(document.activeElement).not.toBe(after);

    buttons[0]?.focus();
    before?.focus();
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    expect(document.activeElement).not.toBe(before);
  });

  it("Escape and Cancel send nothing and return focus to the row's action", async () => {
    const { resets } = await open();
    const button = await action(STAFF);
    fireEvent.click(button);
    let dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });

    fireEvent.click(button);
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    expect(resets).toEqual([]);
    expect(screen.queryByText(MESSAGES.done)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends one POST with no cache, the id in the body only, and writes the id nowhere else", async () => {
    const { resets, consoleSpies } = await open();
    const titleBefore = document.title;
    const storageBefore = JSON.stringify({ ...sessionStorage });
    await confirmReset(STAFF);
    await closeCode();
    await screen.findByText(MESSAGES.done);

    expect(resets.length).toBe(1);
    const call = resets[0] as Seen;
    expect(call.url).toBe("https://au.api.example.test/v1/access/second-factor/reset");
    expect(call.url).not.toContain(STAFF);
    expect(call.url).not.toContain("parish");
    expect(call.url).not.toContain("?");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.cache).toBe("no-store");
    expect(call.body).toEqual({ communitySlug: "parish", userId: STAFF });
    expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);

    expect(document.title).toBe(titleBefore);
    expect(document.title).not.toContain(STAFF);
    expect(JSON.stringify({ ...sessionStorage })).toBe(storageBefore);
    expect(JSON.stringify({ ...localStorage })).not.toContain(STAFF);
    expect(window.location.href).not.toContain(STAFF);
    for (const spy of consoleSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it("200: the code dialog opens with focus inside; Done drops the code, says so and returns focus", async () => {
    const { resets, consoleSpies } = await open();
    const button = await confirmReset(STAFF);
    const dialog = await screen.findByRole("dialog", { name: "Set-up code" });
    expect(within(dialog).getByRole("group", { name: "Set-up code" }).textContent).toBe(CODE);
    expect(within(dialog).getByText(RESET_GIVE)).toBeTruthy();
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
    for (const spy of consoleSpies) {
      const written = spy.mock.calls.filter((args) => !String(args[0]).startsWith("An update to"));
      expect(written).toEqual([]);
    }

    await closeCode();
    expect(document.body.innerHTML).not.toContain(CODE);
    for (const text of [
      window.location.href,
      document.title,
      JSON.stringify({ ...sessionStorage }),
      JSON.stringify({ ...localStorage }),
    ]) {
      expect(text).not.toContain(CODE);
    }
    const status = screen.getByText(MESSAGES.done);
    expect(status.closest('[role="status"]')).not.toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    // The list was read again: the row now waits for a code and offers a new one.
    for (const row of rows(STAFF)) {
      expect(within(row).getByText("Awaiting set-up code")).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Issue set-up code for Sasha Staff" })).toBeTruthy();
    expect(resets.length).toBe(1);
  });

  it("Escape drops a reset's code and returns focus to the row's action", async () => {
    await open();
    const button = await confirmReset(STAFF);
    fireEvent.keyDown(await screen.findByRole("dialog", { name: "Set-up code" }), {
      key: "Escape",
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.body.innerHTML).not.toContain(CODE);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("switching community drops a shown reset code", async () => {
    await open({ communities: ["parish", "cathedral"] });
    await confirmReset(STAFF);
    await screen.findByRole("dialog", { name: "Set-up code" });
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.body.innerHTML).not.toContain(CODE);
  });

  it("signing out drops a shown reset code", async () => {
    await open();
    await confirmReset(STAFF);
    await screen.findByRole("dialog", { name: "Set-up code" });
    act(() => {
      endSession();
    });
    await waitFor(() => {
      expect(document.body.innerHTML).not.toContain(CODE);
    });
  });

  it("a late reset answer for another community shows no code", async () => {
    let release: (answer: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    await open({ communities: ["parish", "cathedral"], resets: [() => pending] });
    await confirmReset(STAFF);
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      release(json(200, { code: CODE }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.innerHTML).not.toContain(CODE);
  });

  const ANSWERS: [string, () => Response | "network", string][] = [
    ["409 support_required", () => json(409, { error: "support_required" }), MESSAGES.support],
    ["403 recovery_session", () => json(403, { error: "recovery_session" }), MESSAGES.recovery],
    ["403 with no body", () => new Response(null, { status: 403 }), MESSAGES.cannot],
    ["404", () => new Response(null, { status: 404 }), MESSAGES.cannot],
    ["422", () => json(422, { error: "self_reset" }), MESSAGES.cannot],
    ["500", () => new Response(null, { status: 500 }), MESSAGES.server],
    ["a 200 with no code", () => json(200, {}), MESSAGES.noCode],
    ["a 204", () => new Response(null, { status: 204 }), MESSAGES.noCode],
    ["a network error", () => "network", MESSAGES.network],
  ];

  it.each(ANSWERS)(
    "%s: the dialog closes, an alert says so, and focus returns to the row's action",
    async (_name, answer, text) => {
      const { resets } = await open({ resets: [answer()] });
      const button = await confirmReset(STAFF);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(text);
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => {
        expect(document.activeElement).toBe(button);
      });
      expect(resets.length).toBe(1);
      expect(screen.queryByText(MESSAGES.done)).toBeNull();
      expect(alert.textContent).not.toContain(STAFF);
    },
  );

  async function invite(): Promise<void> {
    fireEvent.change(await screen.findByRole("textbox", { name: "Email" }), {
      target: { value: "guest@example.test" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Role" }), {
      target: { value: "role:org_owner" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));
  }

  async function resendInvite(): Promise<void> {
    fireEvent.click(await screen.findByRole("button", { name: "Resend" }));
  }

  it.each([
    ["a new invitation", invite],
    ["a resend", resendInvite],
  ])("%s clears the reset message that is still shown", async (_name, start) => {
    await open({
      resets: [json(200, {})],
      invitations: [
        {
          id: "00000000-0000-4000-8000-0000000000c1",
          email: "pending@example.test",
          roleKey: "staff",
          customRoleId: null,
          linksContact: false,
          expiresAt: "2099-01-01T00:00:00.000Z",
          canResend: true,
        },
      ],
    });
    await confirmReset(STAFF);
    await screen.findByText(MESSAGES.noCode);
    await start();
    await waitFor(() => {
      expect(screen.queryByText(MESSAGES.noCode)).toBeNull();
    });
  });

  it("403 fresh_required: the check shows on the page, a passing code retries once, and the dialog shows the code", async () => {
    const { resets, codes } = await open({
      resets: [json(403, { error: "fresh_required" }), json(200, { code: CODE })],
    });
    const button = await confirmReset(STAFF);
    const heading = await screen.findByRole("heading", { name: "Confirm it's you" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(resets.length).toBe(1);
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });

    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await closeCode();
    await screen.findByText(MESSAGES.done);
    expect(codes.length).toBe(1);
    expect(resets.length).toBe(2);
    expect((resets[1] as Seen).body).toEqual({ communitySlug: "parish", userId: STAFF });
    expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("a second fresh_required after the one retry says so and does not ask a third time", async () => {
    const { resets } = await open({ resets: [json(403, { error: "fresh_required" })] });
    const button = await confirmReset(STAFF);
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(MESSAGES.second);
    expect(resets.length).toBe(2);
    expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(resets.length).toBe(2);
  });

  it("cancelling the check sends no second reset and returns focus to the row's action", async () => {
    const { resets, codes } = await open({ resets: [json(403, { error: "fresh_required" })] });
    const button = await confirmReset(STAFF);
    await screen.findByRole("heading", { name: "Confirm it's you" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    expect(resets.length).toBe(1);
    expect(codes).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a signed-out answer sends the person to sign in", async () => {
    await open({ resets: [new Response(null, { status: 401 })] });
    await confirmReset(STAFF);
    expect(await screen.findByText("Your session ended. Sign in again to carry on.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
  });
});

describe("Issue set-up code (staff 2FA set-up code, task 8)", () => {
  const CALLER = "00000000-0000-4000-8000-0000000000d1";
  const OTHER_OWNER = "00000000-0000-4000-8000-0000000000d2";
  const ADMIN = "00000000-0000-4000-8000-0000000000d3";
  const STAFF = "00000000-0000-4000-8000-0000000000d4";
  const SETTLED = "00000000-0000-4000-8000-0000000000d5";
  // Codes are built at run time, so no code-shaped literal is committed.
  const CODE_ONE = ["WXYZ", "2345", "ABCD", "EFGH"].join("-");
  const CODE_TWO = ["JKLM", "6723", "NPQR", "STUV"].join("-");
  const PLAIN_ONE = CODE_ONE.replaceAll("-", "");
  const PLAIN_TWO = CODE_TWO.replaceAll("-", "");
  const GIVE =
    "Give this code to the person by phone or in person. It works once and expires in 7 days. It will not be shown again.";
  const TEXT = {
    awaiting: "Awaiting set-up code",
    action: "Issue set-up code",
    done: "A set-up code was issued. It was shown once and will not be shown again.",
    support: "This person must be issued a code by Community Hub support. Contact support.",
    notRequired: "This person no longer needs a set-up code.",
    self: "You can't issue a set-up code to yourself.",
    recovery:
      "You signed in with a backup code. Sign in again with your app or passkey to issue a set-up code.",
    cannot: "You can't issue a set-up code to this person.",
    failed: "We couldn't issue a code. Try again.",
    second: "Your check didn't go through. Try again.",
  } as const;

  function grant(grantId: string, userId: string, roleKey: string, scope = "community") {
    return { grantId, scope, userId, roleKey, customRoleId: null, customRoleKey: null };
  }

  function person(userId: string, given: string, family: string, awaitingSetupCode: boolean) {
    return {
      userId,
      personId: `00000000-0000-4000-8000-${userId.slice(-12)}`,
      name: { given, family },
      email: `${given.toLowerCase()}@users.example.test`,
      phone: null,
      minor: false,
      lastSignedInAt: null,
      awaitingSetupCode,
    };
  }

  // Everyone but the caller and the settled person is waiting for a set-up code.
  const PEOPLE = [
    person(CALLER, "Casey", "Caller", true),
    person(OTHER_OWNER, "Olive", "Owner", true),
    person(ADMIN, "Adam", "Admin", true),
    person(STAFF, "Sasha", "Staff", true),
    person(SETTLED, "Sam", "Settled", false),
  ];

  const DEFAULT_GRANTS = [
    grant("00000000-0000-4000-8000-000000000201", CALLER, "org_owner", "organisation"),
    grant("00000000-0000-4000-8000-000000000202", OTHER_OWNER, "org_owner", "organisation"),
    grant("00000000-0000-4000-8000-000000000203", ADMIN, "org_admin", "organisation"),
    grant("00000000-0000-4000-8000-000000000204", STAFF, "member"),
    grant("00000000-0000-4000-8000-000000000205", SETTLED, "member"),
  ];

  type Setup = {
    userId?: string | null;
    roles?: { communityAdmin?: boolean; orgOwner?: boolean; orgAdmin?: boolean };
    grants?: ReturnType<typeof grant>[];
    people?: unknown[];
    billing?: string;
    communities?: string[];
    // Answers to the issue, in order; the last one repeats.
    issues?: (Response | "network" | (() => Promise<Response>))[];
  };

  type Seen = { url: string; init: RequestInit | undefined; body: unknown };

  function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  async function open(setup: Setup = {}) {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    const issues: Seen[] = [];
    const codes: Seen[] = [];
    const consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const path = url.replace(/^https?:\/\/[^/]+/, "");
      if (path === "/v1/access/capabilities") {
        return Promise.resolve(
          json(200, {
            userId: setup.userId === undefined ? CALLER : setup.userId,
            permissions: {
              "people.view": true,
              "people.manage": true,
              "people.restricted.read": true,
              "people.delete": false,
              "service_times.manage": false,
            },
            entitlements: {
              "people.directory": true,
              "people.households": true,
              "module.engagement": false,
            },
            roles: {
              communityAdmin: false,
              orgOwner: true,
              orgAdmin: false,
              ...setup.roles,
            },
          }),
        );
      }
      if (path === "/v1/billing/status") {
        return Promise.resolve(billingStatusResponse(setup.billing ?? "ok"));
      }
      if (path === "/v1/access/grants/list") {
        return Promise.resolve(
          json(
            200,
            directory(0, setup.grants ?? DEFAULT_GRANTS, [
              "access.users.view",
              "access.roles.view",
              "access.roles.manage",
              "access.users.manage",
            ]),
          ),
        );
      }
      if (path === "/v1/access/users/list") {
        return Promise.resolve(json(200, usersListResponse(setup.people ?? PEOPLE, false)));
      }
      if (path === "/v1/access/invitations/list") {
        return Promise.resolve(json(200, { invitations: [] }));
      }
      if (path === "/v1/access/users/setup-code") {
        issues.push({ url, init, body });
        const answers = setup.issues ?? [json(200, { code: CODE_ONE })];
        const answer = answers[Math.min(issues.length - 1, answers.length - 1)];
        if (answer === "network" || answer === undefined) {
          return Promise.reject(new TypeError("network"));
        }
        if (typeof answer === "function") {
          return answer();
        }
        return Promise.resolve(answer.clone());
      }
      if (path === "/v1/auth/second-factor") {
        return Promise.resolve(
          json(200, {
            totp: { confirmedAt: "2026-03-04T05:06:07.000Z" },
            passkeys: [],
            backupCodesLeft: 8,
            freshUntil: null,
            recoveryUntil: null,
          }),
        );
      }
      if (path === "/v1/auth/second-factor/fresh") {
        codes.push({ url, init, body });
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    installCommunitiesList(setup.communities ?? ["parish"]);
    await showUsers();
    await communitiesLoaded();
    await screen.findAllByText("Sasha Staff");
    return { issues, codes, consoleSpies };
  }

  // The rows of one person, found by the id that the list shows in small print.
  function rows(userId: string): HTMLElement[] {
    return Array.from(document.querySelectorAll("li")).filter((item) =>
      item.textContent?.includes(userId),
    );
  }

  function actionsIn(userId: string): HTMLElement[] {
    return rows(userId).flatMap((row) =>
      within(row).queryAllByRole("button", { name: /^Issue set-up code/ }),
    );
  }

  async function action(userId: string): Promise<HTMLElement> {
    await waitFor(() => {
      expect(actionsIn(userId).length).toBe(1);
    });
    return actionsIn(userId)[0] as HTMLElement;
  }

  // Click the action; the request goes out at once (the service asks for a fresh check if needed).
  async function issueTo(userId: string): Promise<HTMLElement> {
    const button = await action(userId);
    fireEvent.click(button);
    return button;
  }

  async function closeDialog(): Promise<void> {
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  }

  function documentText(): string {
    return document.body.textContent ?? "";
  }

  it("shows Awaiting set-up code on every row of a person whose flag is true, and on nobody else", async () => {
    await open();
    await screen.findAllByText("Sam Settled");
    for (const userId of [CALLER, OTHER_OWNER, ADMIN, STAFF]) {
      for (const row of rows(userId)) {
        expect(within(row).getByText(TEXT.awaiting)).toBeTruthy();
      }
    }
    for (const row of rows(SETTLED)) {
      expect(within(row).queryByText(TEXT.awaiting)).toBeNull();
    }
    expect(actionsIn(SETTLED)).toEqual([]);
  });

  it("treats a list row with no awaitingSetupCode field as not waiting", async () => {
    const people = PEOPLE.map((row) => ({ ...row, awaitingSetupCode: undefined }));
    await open({ people });
    await screen.findAllByText("Sasha Staff");
    expect(screen.queryAllByText(TEXT.awaiting)).toEqual([]);
    expect(screen.queryAllByRole("button", { name: /Issue set-up code/ })).toEqual([]);
  });

  it("an owner sees the action on every other waiting person, an owner included, never on their own row", async () => {
    await open();
    await action(OTHER_OWNER);
    await action(ADMIN);
    await action(STAFF);
    expect(actionsIn(CALLER)).toEqual([]);
    expect(actionsIn(SETTLED)).toEqual([]);
    expect(actionsIn(OTHER_OWNER)[0]?.getAttribute("aria-label")).toBe(
      "Issue set-up code for Olive Owner",
    );
  });

  it("an org_admin sees the action on staff, not on an owner's rows or their own", async () => {
    await open({ roles: { orgOwner: false, orgAdmin: true }, userId: ADMIN });
    await action(STAFF);
    expect(actionsIn(ADMIN)).toEqual([]);
    expect(actionsIn(OTHER_OWNER)).toEqual([]);
    expect(actionsIn(CALLER)).toEqual([]);
  });

  it("a Community Admin sees the label and no action", async () => {
    await open({ roles: { communityAdmin: true, orgOwner: false, orgAdmin: false } });
    await screen.findAllByText("Olive Owner");
    expect(screen.queryAllByRole("button", { name: /Issue set-up code/ })).toEqual([]);
    expect(screen.queryAllByText(TEXT.awaiting).length).toBeGreaterThan(0);
  });

  it("a staff caller sees no action", async () => {
    await open({ roles: { orgOwner: false, orgAdmin: false } });
    await screen.findAllByText("Olive Owner");
    expect(screen.queryAllByRole("button", { name: /Issue set-up code/ })).toEqual([]);
  });

  it("a caller whose own id is not known sees no action, whatever the roles say", async () => {
    await open({ userId: null, roles: { orgOwner: true, orgAdmin: true } });
    await screen.findAllByText("Olive Owner");
    expect(screen.queryAllByRole("button", { name: /Issue set-up code/ })).toEqual([]);
  });

  it("shows the action once for a person who holds several grants, and keeps it when billing is read-only", async () => {
    await open({
      billing: "read_only",
      grants: [
        ...DEFAULT_GRANTS,
        grant("00000000-0000-4000-8000-000000000206", STAFF, "community_admin"),
        grant("00000000-0000-4000-8000-000000000207", STAFF, "finance"),
      ],
    });
    await action(STAFF);
    await screen.findByText("Read-only until billing is settled");
    expect(rows(STAFF).length).toBe(3);
    expect(actionsIn(STAFF).length).toBe(1);
    expect(screen.queryAllByRole("button", { name: /^Revoke / })).toEqual([]);
  });

  it("sends one POST with no cache and the id in the body only, then shows the code once with the instructions and axe passes", async () => {
    const { issues, consoleSpies } = await open();
    await issueTo(STAFF);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Set-up code")).toBeTruthy();
    expect(dialog.textContent).toContain(CODE_ONE);
    expect(dialog.textContent).toContain(GIVE);
    expect(issues.length).toBe(1);
    const call = issues[0] as Seen;
    expect(call.url).toBe("https://au.api.example.test/v1/access/users/setup-code");
    expect(call.url).not.toContain(STAFF);
    expect(call.url).not.toContain("?");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.cache).toBe("no-store");
    expect(call.body).toEqual({ communitySlug: "parish", userId: STAFF });
    expect(new Headers(call.init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    // Once only: the code is in the dialog and nowhere else on the page.
    expect(documentText().split(CODE_ONE).length - 1).toBe(1);
    expect(documentText()).not.toContain(PLAIN_ONE);

    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
    // The dialog's own transition may log React's act notice in tests; nothing else may log.
    for (const spy of consoleSpies) {
      const written = spy.mock.calls.filter((args) => !String(args[0]).startsWith("An update to"));
      expect(written).toEqual([]);
    }
  });

  it("pin 44: after the dialog closes no code is anywhere in the document, nor while the row's next issue is pending, and focus returns to the row's action", async () => {
    let release: (answer: Response) => void = () => undefined;
    const second = new Promise<Response>((resolve) => {
      release = resolve;
    });
    await open({
      issues: [json(200, { code: CODE_ONE }), () => second],
    });
    const button = await issueTo(STAFF);
    let dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(CODE_ONE);

    await closeDialog();
    expect(documentText()).not.toContain(CODE_ONE);
    expect(documentText()).not.toContain(PLAIN_ONE);
    expect(screen.getByText(TEXT.done)).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });

    // Open the row again: the earlier code does not come back while the new request is pending.
    fireEvent.click(button);
    await waitFor(() => {
      expect((button as HTMLButtonElement).getAttribute("aria-disabled")).toBe("true");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(documentText()).not.toContain(CODE_ONE);
    expect(documentText()).not.toContain(PLAIN_ONE);

    await act(async () => {
      release(json(200, { code: CODE_TWO }));
      await Promise.resolve();
    });
    dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(CODE_TWO);
    expect(documentText()).not.toContain(CODE_ONE);

    await closeDialog();
    for (const code of [CODE_ONE, CODE_TWO, PLAIN_ONE, PLAIN_TWO]) {
      expect(documentText()).not.toContain(code);
    }
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("Escape and Close drop the code and return focus to the row's action", async () => {
    await open();
    const button = await issueTo(STAFF);
    let dialog = await screen.findByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(documentText()).not.toContain(CODE_ONE);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });

    fireEvent.click(button);
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(documentText()).not.toContain(CODE_ONE);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("writes the code to no storage, address or title", async () => {
    const titleBefore = document.title;
    await open();
    const storageBefore = JSON.stringify({ ...sessionStorage });
    await issueTo(STAFF);
    await screen.findByRole("dialog");
    expect(document.title).toBe(titleBefore);
    expect(JSON.stringify({ ...sessionStorage })).toBe(storageBefore);
    expect(JSON.stringify({ ...localStorage })).not.toContain(PLAIN_ONE);
    for (const form of [CODE_ONE, PLAIN_ONE]) {
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(form);
      expect(JSON.stringify({ ...localStorage })).not.toContain(form);
      expect(window.location.href).not.toContain(form);
      expect(document.title).not.toContain(form);
    }
    await closeDialog();
  });

  const ANSWERS: [string, () => Response | "network", string][] = [
    ["409 support_required", () => json(409, { error: "support_required" }), TEXT.support],
    [
      "409 setup_code_not_required",
      () => json(409, { error: "setup_code_not_required" }),
      TEXT.notRequired,
    ],
    ["422 self_issue", () => json(422, { error: "self_issue" }), TEXT.self],
    ["403 recovery_session", () => json(403, { error: "recovery_session" }), TEXT.recovery],
    ["403 with no body", () => new Response(null, { status: 403 }), TEXT.cannot],
    ["404", () => new Response(null, { status: 404 }), TEXT.cannot],
    ["500", () => new Response(null, { status: 500 }), TEXT.failed],
    ["a 200 with no code", () => json(200, {}), TEXT.failed],
    ["a network error", () => "network", TEXT.failed],
  ];

  it.each(ANSWERS)(
    "%s: no dialog, an alert says so, no code anywhere, and focus returns to the row's action",
    async (_name, answer, text) => {
      const { issues } = await open({ issues: [answer()] });
      const button = await issueTo(STAFF);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(text);
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => {
        expect(document.activeElement).toBe(button);
      });
      expect(issues.length).toBe(1);
      expect(alert.textContent).not.toContain(STAFF);
      expect(documentText()).not.toContain(PLAIN_ONE);
      expect(screen.queryByText(TEXT.done)).toBeNull();
    },
  );

  it("403 fresh_required: the check shows on the page, a passing code retries once, and the dialog shows the code", async () => {
    const { issues, codes } = await open({
      issues: [json(403, { error: "fresh_required" }), json(200, { code: CODE_ONE })],
    });
    const button = await issueTo(STAFF);
    const heading = await screen.findByRole("heading", { name: "Confirm it's you" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(issues.length).toBe(1);
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });

    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(CODE_ONE);
    expect(codes.length).toBe(1);
    expect(issues.length).toBe(2);
    expect((issues[1] as Seen).body).toEqual({ communitySlug: "parish", userId: STAFF });
    expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    await closeDialog();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("a second fresh_required after the one retry says so and does not ask a third time", async () => {
    const { issues } = await open({ issues: [json(403, { error: "fresh_required" })] });
    const button = await issueTo(STAFF);
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(TEXT.second);
    expect(issues.length).toBe(2);
    expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(issues.length).toBe(2);
  });

  it("cancelling the check sends no second request and returns focus to the row's action", async () => {
    const { issues, codes } = await open({ issues: [json(403, { error: "fresh_required" })] });
    const button = await issueTo(STAFF);
    await screen.findByRole("heading", { name: "Confirm it's you" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    expect(issues.length).toBe(1);
    expect(codes).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a signed-out answer sends the person to sign in", async () => {
    await open({ issues: [new Response(null, { status: 401 })] });
    await issueTo(STAFF);
    expect(await screen.findByText("Your session ended. Sign in again to carry on.")).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(documentText()).not.toContain(PLAIN_ONE);
  });

  it("the reset action and the issue action do not run together", async () => {
    let release: (answer: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    await open({ issues: [() => pending] });
    await issueTo(STAFF);
    await waitFor(() => {
      for (const button of screen.getAllByRole("button", { name: /^Reset two-factor/ })) {
        expect(button.getAttribute("aria-disabled")).toBe("true");
      }
    });
    await act(async () => {
      release(json(200, { code: CODE_ONE }));
      await Promise.resolve();
    });
    await screen.findByRole("dialog");
    await closeDialog();
  });

  it("switching community drops a shown code", async () => {
    await open({ communities: ["parish", "cathedral"] });
    await issueTo(STAFF);
    await screen.findByRole("dialog");
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.body.innerHTML).not.toContain(CODE_ONE);
  });

  it("a late issue answer for another community shows no code", async () => {
    let release: (answer: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => {
      release = resolve;
    });
    await open({ communities: ["parish", "cathedral"], issues: [() => pending] });
    await issueTo(STAFF);
    chooseCommunity("cathedral");
    await act(async () => {
      release(json(200, { code: CODE_ONE }));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.innerHTML).not.toContain(CODE_ONE);
  });
});

describe("Last sign-in column (b2)", () => {
  const SECOND_USER = "00000000-0000-4000-8000-000000000003";
  const THIRD_USER = "00000000-0000-4000-8000-000000000004";
  const originalTimeZone = process.env.TZ;

  beforeEach(() => {
    // The browser's own zone decides the day: a Sydney morning is the evening before in UTC.
    process.env.TZ = "Australia/Sydney";
  });

  afterEach(() => {
    if (originalTimeZone === undefined) {
      delete process.env.TZ;
    } else {
      process.env.TZ = originalTimeZone;
    }
  });

  function usersAnswer(users: unknown[]) {
    return () =>
      new Response(JSON.stringify(usersListResponse(users)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
  }

  function grantsAnswer(grants: unknown[]) {
    return () =>
      new Response(JSON.stringify(directory(0, grants, ["access.users.view"])), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
  }

  const secondGrant = {
    ...ownerGrant,
    grantId: "00000000-0000-4000-8000-000000000021",
    userId: SECOND_USER,
  };
  const thirdGrant = {
    ...ownerGrant,
    grantId: "00000000-0000-4000-8000-000000000022",
    userId: THIRD_USER,
  };

  it("shows the date of the last sign-in in the browser's time zone, date only, and Never for none", async () => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    urlKeyedFetch({
      grants: grantsAnswer([ownerGrant, secondGrant]),
      users: usersAnswer([
        {
          ...defaultUserDetail,
          // 10:30 on 7 December in Sydney, still 6 December in UTC.
          lastSignedInAt: "2026-12-06T23:30:00.000Z",
        },
        {
          ...defaultUserDetail,
          userId: SECOND_USER,
          name: { given: "Sam", family: "Rowe" },
          email: "sam.rowe@example.com",
          lastSignedInAt: null,
        },
      ]),
    });

    installCommunitiesList(["parish"]);
    await showUsers();
    await communitiesLoaded();

    await findInGrantRows("Morgan Finch");
    expect(grantRows().getByText("Last sign-in: 07/12/2026")).toBeTruthy();
    expect(grantRows().getByText("Last sign-in: Never")).toBeTruthy();
    expect(document.body.textContent).not.toContain("06/12/2026");
    expect(document.body.textContent).not.toContain("10:30");
    expect(document.body.textContent).not.toContain("23:30");
  });

  it("b2 pin 28c: shows no Last sign-in and no Never on a minor row or a row with no email", async () => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    urlKeyedFetch({
      grants: grantsAnswer([ownerGrant, secondGrant, thirdGrant]),
      users: usersAnswer([
        {
          ...defaultUserDetail,
          minor: true,
          lastSignedInAt: null,
        },
        {
          ...defaultUserDetail,
          userId: SECOND_USER,
          email: null,
          lastSignedInAt: null,
        },
        {
          ...defaultUserDetail,
          userId: THIRD_USER,
          minor: true,
          // Not sent by the service for a hidden user, and not shown even if it were.
          lastSignedInAt: "2026-12-06T23:30:00.000Z",
        },
      ]),
    });

    installCommunitiesList(["parish"]);
    await showUsers();
    await communitiesLoaded();

    await findAllInGrantRows("Details hidden");
    await findInGrantRows("No sign-in account");
    expect(document.body.textContent).not.toContain("Last sign-in");
    expect(document.body.textContent).not.toContain("Never");
    expect(document.body.textContent).not.toContain("/12/2026");
  });

  it("refuses a users list whose lastSignedInAt is missing, not a string or null, or not a date", async () => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    const withoutField: Record<string, unknown> = { ...defaultUserDetail, lastSignedInAt: null };
    delete withoutField.lastSignedInAt;
    for (const row of [
      withoutField,
      { ...defaultUserDetail, lastSignedInAt: 12 },
      { ...defaultUserDetail, lastSignedInAt: "yesterday" },
    ]) {
      urlKeyedFetch({ users: usersAnswer([row]) });
      installCommunitiesList(["parish"]);
      await showUsers();
      await communitiesLoaded();
      expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
      expect(screen.queryByText("Morgan Finch")).toBeNull();
      expect(document.body.textContent).not.toContain("Last sign-in");
      cleanup();
      vi.restoreAllMocks();
    }
  });
});

describe("Custom role name, description and edit (b2b task 6)", () => {
  const ROLE_A = "00000000-0000-4000-8000-0000000000a1";
  const ROLE_B = "00000000-0000-4000-8000-0000000000a2";
  const ROLE_C = "00000000-0000-4000-8000-0000000000a3";
  const GRANT_ID = "00000000-0000-4000-8000-0000000000b1";
  const OTHER_USER = "00000000-0000-4000-8000-0000000000b2";
  const MANAGER = ["access.users.view", "access.roles.view", "access.roles.manage"];
  const CATALOGUE = [
    "access.users.view",
    "access.roles.view",
    "access.roles.manage",
    "access.users.manage",
  ];
  const DUPLICATE = "A role with this name already exists in this community.";
  const GONE = "This role no longer exists.";
  const FORBIDDEN = "You cannot give or take away a permission you do not hold.";

  type Role = {
    customRoleId: string;
    key: string;
    name: string | null;
    description: string | null;
    permissions: string[];
  };

  function startingRoles(): Role[] {
    return [
      {
        customRoleId: ROLE_A,
        key: "ministry_leader",
        name: "Ministry Leader",
        description: "Leads a ministry team",
        permissions: ["access.users.view"],
      },
      // Made before roles had names.
      {
        customRoleId: ROLE_B,
        key: "usher",
        name: null,
        description: null,
        permissions: ["access.users.view", "access.roles.manage"],
      },
    ];
  }

  type Call = { path: string; body: Record<string, unknown> };
  type Answer = Response | Promise<Response>;

  type Setup = {
    permissions?: string[];
    roles?: Role[];
    grants?: unknown[];
    invitations?: unknown[];
    create?: (call: Call) => Answer;
    update?: (call: Call) => Answer;
    communities?: string[];
  };

  function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  // An answer whose body is read later: its status is known now, `json()` settles when told to.
  function slowBody(status: number): { response: Response; release: (body: unknown) => void } {
    let release!: (body: unknown) => void;
    const body = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const response = {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers({ "content-type": "application/json" }),
      json: () => body,
    } as unknown as Response;
    return { response, release };
  }

  function deferred() {
    let resolve!: (value: Response) => void;
    const promise = new Promise<Response>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function open(setup: Setup = {}, strict = false) {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    const roles = setup.roles ?? startingRoles();
    const permissions = setup.permissions ?? [...MANAGER, "access.users.manage"];
    const calls: Call[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, "");
      const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as Record<
        string,
        unknown
      >;
      calls.push({ path, body });
      if (path === "/v1/access/capabilities") {
        return Promise.resolve(
          json(200, {
            userId: USER,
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
            roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
          }),
        );
      }
      if (path === "/v1/billing/status") {
        return Promise.resolve(billingStatusResponse("ok"));
      }
      if (path === "/v1/access/grants/list") {
        return Promise.resolve(
          json(200, {
            grants: setup.grants ?? [],
            customRoles: roles,
            catalogue: CATALOGUE,
            builtIn: [],
            userLinks: [],
            permissions,
          }),
        );
      }
      if (path === "/v1/access/users/list") {
        return Promise.resolve(
          json(
            200,
            usersListResponse(
              [
                defaultUserDetail,
                { ...defaultUserDetail, userId: OTHER_USER, email: "second@users.example.test" },
              ],
              false,
            ),
          ),
        );
      }
      if (path === "/v1/access/invitations/list") {
        return Promise.resolve(json(200, { invitations: setup.invitations ?? [] }));
      }
      if (path === "/v1/access/custom-roles") {
        return Promise.resolve(setup.create?.({ path, body }) ?? json(200, {}));
      }
      if (path === "/v1/access/custom-roles/update") {
        return Promise.resolve(setup.update?.({ path, body }) ?? json(200, {}));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    installCommunitiesList(setup.communities ?? ["parish"]);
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
    await screen.findAllByText(/^(usher|Ministry Leader)$/);
    return { calls, roles };
  }

  function count(calls: Call[], path: string, slug?: string): number {
    return calls.filter(
      (call) => call.path === path && (slug === undefined || call.body.communitySlug === slug),
    ).length;
  }

  function roleRow(text: string): HTMLElement {
    const row = Array.from(document.querySelectorAll("li")).find((item) =>
      item.textContent?.includes(text),
    );
    if (row === undefined) {
      throw new Error(`no row with ${text}`);
    }
    return row;
  }

  async function openEditDialog(text = "Ministry Leader"): Promise<HTMLElement> {
    fireEvent.click(within(roleRow(text)).getByRole("button", { name: /^Edit / }));
    return screen.findByRole("dialog");
  }

  async function closed(): Promise<void> {
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  }

  function fill(dialog: HTMLElement, label: string, value: string): void {
    fireEvent.change(within(dialog).getByRole("textbox", { name: label }), {
      target: { value },
    });
  }

  function save(dialog: HTMLElement): void {
    fireEvent.click(within(dialog).getByRole("button", { name: "Save role" }));
  }

  function fillCreate(key: string, name: string, description: string): void {
    fireEvent.change(screen.getByRole("textbox", { name: "Custom role key" }), {
      target: { value: key },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
    fireEvent.change(screen.getByRole("textbox", { name: "Description" }), {
      target: { value: description },
    });
  }

  // ---- create

  it("the create form asks for a Name and a Description beside the key and sends all three", async () => {
    const { calls } = await open();
    fillCreate("greeter", "  Greeter  ", "  Welcomes people at the door  ");
    fireEvent.click(screen.getByRole("checkbox", { name: "access.users.view" }));
    fireEvent.click(screen.getByRole("button", { name: "Create custom role" }));
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list")).toBe(2);
    });
    const sent = calls.filter((call) => call.path === "/v1/access/custom-roles");
    expect(sent).toEqual([
      {
        path: "/v1/access/custom-roles",
        body: {
          communitySlug: "parish",
          key: "greeter",
          name: "Greeter",
          description: "Welcomes people at the door",
          permissions: ["access.users.view"],
        },
      },
    ]);
    // The form is empty again once the role is made.
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe("");
  });

  it("creating without a key, a name or a description sends nothing and says what is missing", async () => {
    const { calls } = await open();
    fireEvent.click(screen.getByRole("button", { name: "Create custom role" }));
    expect(await screen.findByText("Enter a key.")).toBeTruthy();
    expect(screen.getByText("Enter a name.")).toBeTruthy();
    expect(screen.getByText("Enter a description.")).toBeTruthy();
    expect(count(calls, "/v1/access/custom-roles")).toBe(0);
    fillCreate("greeter", "x".repeat(101), "y".repeat(501));
    fireEvent.click(screen.getByRole("button", { name: "Create custom role" }));
    expect(await screen.findByText("Use 100 characters or fewer for the name.")).toBeTruthy();
    expect(screen.getByText("Use 500 characters or fewer for the description.")).toBeTruthy();
    expect(count(calls, "/v1/access/custom-roles")).toBe(0);
  });

  it("409 duplicate_name shows under Name and keeps the input; other refusals have their own words", async () => {
    const answers: Response[] = [
      json(409, { error: "duplicate_name" }),
      json(409, { error: "limit_reached" }),
      json(400, { error: "invalid_description" }),
      json(400, { error: "invalid_name" }),
      json(500, { error: "boom" }),
    ];
    const { calls } = await open({
      create: () => answers.shift() ?? json(500, {}),
    });
    fillCreate("greeter", "Greeter", "Welcomes people");
    const submit = () => {
      fireEvent.click(screen.getByRole("button", { name: "Create custom role" }));
    };
    submit();
    expect(await screen.findByText(DUPLICATE)).toBeTruthy();
    const name = screen.getByRole("textbox", { name: "Name" });
    expect((name as HTMLInputElement).value).toBe("Greeter");
    expect(name.getAttribute("aria-invalid")).toBe("true");

    submit();
    expect(await screen.findByText("That change was rejected")).toBeTruthy();
    expect(screen.queryByText(DUPLICATE)).toBeNull();

    submit();
    expect(await screen.findByText("Enter a description of 1 to 500 characters.")).toBeTruthy();

    submit();
    expect(await screen.findByText("Enter a name of 1 to 100 characters.")).toBeTruthy();

    submit();
    expect(await screen.findByText("Something went wrong. Try again in a minute.")).toBeTruthy();
    expect(count(calls, "/v1/access/custom-roles")).toBe(5);
    // No refusal reloaded the list.
    expect(count(calls, "/v1/access/grants/list")).toBe(1);
  });

  // ---- list

  it("shows each custom role by name with its key and description, or its key and No description", async () => {
    await open();
    const named = roleRow("Ministry Leader");
    expect(within(named).getByText("Ministry Leader")).toBeTruthy();
    const key = within(named).getByText("ministry_leader");
    expect(key.className).toContain("text-muted-foreground");
    expect(within(named).getByText("Leads a ministry team")).toBeTruthy();

    const legacy = roleRow("usher");
    expect(within(legacy).getAllByText("usher")).toHaveLength(1);
    const none = within(legacy).getByText("No description");
    expect(none.className).toContain("text-muted-foreground");
  });

  it("shows the role's name in the grant list, the invitation form, the pending invitations and beside the grant form's role", async () => {
    await open({
      grants: [
        {
          grantId: GRANT_ID,
          scope: "community",
          userId: USER,
          roleKey: null,
          customRoleId: ROLE_A,
          customRoleKey: "ministry_leader",
        },
        {
          grantId: "00000000-0000-4000-8000-0000000000b3",
          scope: "community",
          userId: OTHER_USER,
          roleKey: null,
          customRoleId: ROLE_B,
          customRoleKey: "usher",
        },
      ],
      invitations: [
        {
          id: "00000000-0000-4000-8000-0000000000d1",
          email: "pending@users.example.test",
          roleKey: null,
          customRoleId: ROLE_A,
          linksContact: false,
          expiresAt: "2026-12-30T00:00:00.000Z",
        },
      ],
    });
    // The grant list: the name, and the key where there is no name.
    const grantRows = Array.from(document.querySelectorAll("li")).filter((item) =>
      item.textContent?.includes(USER),
    );
    expect(grantRows.some((row) => within(row).queryByText("Ministry Leader") !== null)).toBe(true);
    expect(document.body.textContent).not.toContain(`${USER} ministry_leader`);
    const usher = Array.from(document.querySelectorAll("li")).filter((item) =>
      item.textContent?.includes(OTHER_USER),
    );
    expect(usher.some((row) => within(row).queryByText("usher") !== null)).toBe(true);

    // The invitation form's Role keeps its name and its two built-in styles of option.
    const select = screen.getByRole("combobox", { name: "Role" }) as HTMLSelectElement;
    const labels = Array.from(select.options).map((option) => option.textContent);
    expect(labels).toContain("Ministry Leader");
    expect(labels).toContain("usher");
    expect(labels).not.toContain("ministry_leader");

    // The pending invitation names the role.
    const pending = roleRow("pending@users.example.test");
    expect(within(pending).getByText("Ministry Leader")).toBeTruthy();

    // The grant form is still a text field for the key, and names the role it has found.
    const field = screen.getByRole("textbox", { name: "Role" });
    fireEvent.change(field, { target: { value: "ministry_leader" } });
    expect(screen.getByText("Custom role: Ministry Leader")).toBeTruthy();
    fireEvent.change(field, { target: { value: "usher" } });
    expect(screen.queryByText(/^Custom role:/)).toBeNull();
  });

  // ---- Row button names

  it("names Edit, Revoke and Delete by their row, the visible words first", async () => {
    const grant = {
      grantId: GRANT_ID,
      scope: "community",
      userId: USER,
      roleKey: null,
      customRoleId: ROLE_A,
      customRoleKey: "ministry_leader",
    };
    await open({ grants: [grant], permissions: MANAGER });
    expect(
      await screen.findByRole("button", { name: "Revoke Ministry Leader from Morgan Finch" }),
    ).toHaveProperty("textContent", "Revoke");
    expect(screen.getByRole("button", { name: "Edit Ministry Leader" })).toHaveProperty(
      "textContent",
      "Edit",
    );
    expect(screen.getByRole("button", { name: "Edit usher" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Delete custom role Ministry Leader" }),
    ).toHaveProperty("textContent", "Delete custom role");
  });

  // ---- Edit visibility

  it("b2b pin 30: Edit is drawn only for a holder of access.roles.manage who holds every permission of the role", async () => {
    const roles: Role[] = [
      ...startingRoles(),
      {
        customRoleId: ROLE_C,
        key: "treasurer",
        name: "Treasurer",
        description: "Keeps the books",
        permissions: ["access.users.manage"],
      },
    ];
    await open({ roles, permissions: MANAGER });
    expect(within(roleRow("Ministry Leader")).getByRole("button", { name: /^Edit / })).toBeTruthy();
    expect(within(roleRow("usher")).getByRole("button", { name: /^Edit / })).toBeTruthy();
    expect(within(roleRow("Treasurer")).queryByRole("button", { name: /^Edit / })).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Edit / })).toHaveLength(2);
    // Delete is still there for every role.
    expect(screen.getAllByRole("button", { name: /^Delete custom role / })).toHaveLength(3);
  });

  it("draws no Edit without access.roles.manage", async () => {
    await open({ permissions: ["access.users.view", "access.roles.view"] });
    expect(screen.queryByRole("button", { name: /^Edit / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete custom role / })).toBeNull();
  });

  // ---- the dialog

  it("opens filled in, with the switches of permissions the caller does not hold disabled and noted", async () => {
    await open({ permissions: [...MANAGER] });
    const dialog = await openEditDialog();
    expect(within(dialog).getByText("Edit role")).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Ministry Leader",
    );
    expect(
      (within(dialog).getByRole("textbox", { name: "Description" }) as HTMLTextAreaElement).value,
    ).toBe("Leads a ministry team");
    const held = within(dialog).getByRole("switch", { name: "access.users.view" });
    expect((held as HTMLInputElement).checked).toBe(true);
    expect((held as HTMLInputElement).disabled).toBe(false);
    const notHeld = within(dialog).getByRole("switch", {
      name: "access.users.manage",
    }) as HTMLInputElement;
    expect(notHeld.checked).toBe(false);
    expect(notHeld.disabled).toBe(true);
    expect(within(dialog).getAllByText("You do not hold this permission.")).toHaveLength(1);
    const noteId = notHeld.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(noteId)?.textContent).toBe("You do not hold this permission.");
  });

  it("Save sends the name, description and permissions once, closes, says Role <name> updated. and reloads", async () => {
    const roles = startingRoles();
    const { calls } = await open({
      roles,
      update: ({ body }) => {
        const role = roles.find((item) => item.customRoleId === body.customRoleId);
        if (role !== undefined) {
          role.name = String(body.name);
          role.description = String(body.description);
          role.permissions = body.permissions as string[];
        }
        return json(200, {});
      },
    });
    const dialog = await openEditDialog();
    fill(dialog, "Name", "  Team Leader ");
    fill(dialog, "Description", " Leads a team ");
    fireEvent.click(within(dialog).getByRole("switch", { name: "access.roles.view" }));
    save(dialog);
    expect(await screen.findByText("Role Team Leader updated.")).toBeTruthy();
    await closed();
    expect(calls.filter((call) => call.path === "/v1/access/custom-roles/update")).toEqual([
      {
        path: "/v1/access/custom-roles/update",
        body: {
          communitySlug: "parish",
          customRoleId: ROLE_A,
          name: "Team Leader",
          description: "Leads a team",
          permissions: ["access.users.view", "access.roles.view"],
        },
      },
    ]);
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list")).toBe(2);
    });
    expect(within(roleRow("Team Leader")).getByText("Leads a team")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(roleRow("Team Leader")).getByRole("button", { name: /^Edit / }),
      );
    });
  });

  it("a role with no name opens with empty fields and is not saved until both are filled and a permission is on", async () => {
    const { calls } = await open();
    const dialog = await openEditDialog("usher");
    expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "",
    );
    save(dialog);
    expect(await within(dialog).findByText("Enter a name.")).toBeTruthy();
    expect(within(dialog).getByText("Enter a description.")).toBeTruthy();
    fill(dialog, "Name", "Usher");
    fill(dialog, "Description", "Seats people");
    fireEvent.click(within(dialog).getByRole("switch", { name: "access.users.view" }));
    fireEvent.click(within(dialog).getByRole("switch", { name: "access.roles.manage" }));
    save(dialog);
    expect(await within(dialog).findByText("Choose at least one permission.")).toBeTruthy();
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(0);
  });

  it("409 duplicate_name shows under Name, keeps the dialog and its input and does not reload", async () => {
    const { calls } = await open({ update: () => json(409, { error: "duplicate_name" }) });
    const dialog = await openEditDialog();
    fill(dialog, "Name", "Usher");
    save(dialog);
    expect(await within(dialog).findByText(DUPLICATE)).toBeTruthy();
    expect((within(dialog).getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Usher",
    );
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
    expect(count(calls, "/v1/access/grants/list")).toBe(1);
    expect(screen.queryByText(/updated\.$/)).toBeNull();
  });

  it("404 says the role no longer exists and reloads", async () => {
    const roles = startingRoles();
    const { calls } = await open({
      roles,
      update: () => {
        roles.splice(0, 1);
        return json(404, { error: "not_found" });
      },
    });
    const dialog = await openEditDialog();
    save(dialog);
    expect(await screen.findByText(GONE)).toBeTruthy();
    await closed();
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list")).toBe(2);
    });
    await waitFor(() => {
      expect(screen.queryByText("Ministry Leader")).toBeNull();
    });
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
  });

  it("403 shows the permission message in the dialog and keeps it open without reloading", async () => {
    const { calls } = await open({ update: () => json(403, { error: "forbidden" }) });
    const dialog = await openEditDialog();
    save(dialog);
    expect(await within(dialog).findByText(FORBIDDEN)).toBeTruthy();
    expect(count(calls, "/v1/access/grants/list")).toBe(1);
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
  });

  it("answers to 400, 500 and a lost connection stay in the dialog; Save can be pressed again", async () => {
    const answers: (Response | "network")[] = [
      json(400, { error: "invalid_name" }),
      json(400, { error: "invalid_description" }),
      json(400, {}),
      json(500, { error: "boom" }),
      "network",
    ];
    const { calls } = await open({
      update: () => {
        const next = answers.shift();
        return next === "network" || next === undefined
          ? (Promise.reject(new TypeError("network")) as unknown as Response)
          : next;
      },
    });
    const dialog = await openEditDialog();
    save(dialog);
    expect(await within(dialog).findByText("Enter a name of 1 to 100 characters.")).toBeTruthy();
    save(dialog);
    expect(
      await within(dialog).findByText("Enter a description of 1 to 500 characters."),
    ).toBeTruthy();
    save(dialog);
    expect(
      await within(dialog).findByText(
        "Check the name, description and permissions, then try again.",
      ),
    ).toBeTruthy();
    save(dialog);
    expect(
      await within(dialog).findByText("Something went wrong. Try again in a minute."),
    ).toBeTruthy();
    save(dialog);
    expect(
      await within(dialog).findByText(
        "Couldn't save the role. Check your connection and try again.",
      ),
    ).toBeTruthy();
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(5);
    expect(count(calls, "/v1/access/grants/list")).toBe(1);
  });

  it("Escape and Cancel close the dialog without a request and return focus to Edit", async () => {
    const { calls } = await open();
    const edit = within(roleRow("Ministry Leader")).getByRole("button", { name: /^Edit / });
    let dialog = await openEditDialog();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await closed();
    await waitFor(() => {
      expect(document.activeElement).toBe(edit);
    });
    dialog = await openEditDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await closed();
    await waitFor(() => {
      expect(document.activeElement).toBe(edit);
    });
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(0);
    expect(count(calls, "/v1/access/grants/list")).toBe(1);
  });

  it("passes axe with the edit dialog open", async () => {
    await open({ permissions: [...MANAGER] });
    await openEditDialog();
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("renders and saves once under StrictMode", async () => {
    const { calls } = await open({}, true);
    expect(screen.getAllByRole("button", { name: /^Edit / })).toHaveLength(2);
    const dialog = await openEditDialog();
    save(dialog);
    expect(await screen.findByText("Role Ministry Leader updated.")).toBeTruthy();
    await closed();
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
  });

  // ---- stale answers: each guard has its own test

  it("b2b pin 30g1: a save that is answered after the community changed does nothing", async () => {
    const answer = deferred();
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      update: () => answer.promise,
    });
    const dialog = await openEditDialog();
    save(dialog);
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
    chooseCommunity("cathedral");
    await screen.findAllByRole("button", { name: /^Edit / });
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      answer.resolve(json(200, {}));
      await answer.promise;
    });
    expect(screen.queryByText(/updated\.$/)).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
  });

  it("b2b pin 30g2: a refusal whose body is read after the community changed does not reopen the dialog", async () => {
    const slow = slowBody(409);
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      update: () => slow.response,
    });
    const dialog = await openEditDialog();
    save(dialog);
    await waitFor(() => {
      expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
    });
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      slow.release({ error: "duplicate_name" });
      await Promise.resolve();
    });
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(DUPLICATE)).toBeNull();
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
  });

  it("b2b pin 30g3: a create that is answered after the community changed neither reloads nor clears the form", async () => {
    const answer = deferred();
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      create: () => answer.promise,
    });
    fillCreate("greeter", "Greeter", "Welcomes people");
    fireEvent.click(screen.getByRole("button", { name: "Create custom role" }));
    await waitFor(() => {
      expect(count(calls, "/v1/access/custom-roles")).toBe(1);
    });
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await screen.findByRole("textbox", { name: "Custom role key" });
    await act(async () => {
      answer.resolve(json(200, {}));
      await answer.promise;
    });
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
    expect((screen.getByRole("textbox", { name: "Name" }) as HTMLInputElement).value).toBe(
      "Greeter",
    );
    expect(count(calls, "/v1/access/custom-roles")).toBe(1);
  });

  it("b2b pin 30g4: a create refusal whose body is read after the community changed shows nothing", async () => {
    const slow = slowBody(409);
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      create: () => slow.response,
    });
    fillCreate("greeter", "Greeter", "Welcomes people");
    fireEvent.click(screen.getByRole("button", { name: "Create custom role" }));
    await waitFor(() => {
      expect(count(calls, "/v1/access/custom-roles")).toBe(1);
    });
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await screen.findByRole("textbox", { name: "Custom role key" });
    await act(async () => {
      slow.release({ error: "duplicate_name" });
      await Promise.resolve();
    });
    await act(async () => {});
    expect(screen.queryByText(DUPLICATE)).toBeNull();
    expect(screen.getByRole("textbox", { name: "Name" }).getAttribute("aria-invalid")).toBeNull();
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
  });

  it("a second Save while one is pending sends nothing", async () => {
    const answer = deferred();
    const { calls } = await open({ update: () => answer.promise });
    const dialog = await openEditDialog();
    save(dialog);
    save(dialog);
    fireEvent.submit(
      within(dialog).getByRole("textbox", { name: "Name" }).closest("form") as Element,
    );
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
    await act(async () => {
      answer.resolve(json(200, {}));
      await answer.promise;
    });
    expect(await screen.findByText("Role Ministry Leader updated.")).toBeTruthy();
    expect(count(calls, "/v1/access/custom-roles/update")).toBe(1);
  });
});

describe("Status, row menu, deactivate, reactivate and remove (b2b task 7)", () => {
  const CALLER = "00000000-0000-4000-8000-0000000000c1";
  const OTHER_OWNER = "00000000-0000-4000-8000-0000000000c2";
  const ADMIN = "00000000-0000-4000-8000-0000000000c3";
  const STAFF = "00000000-0000-4000-8000-0000000000c4";
  const DORMANT = "00000000-0000-4000-8000-0000000000c5";
  const LINKED = "00000000-0000-4000-8000-0000000000c6";
  const HIDDEN = "00000000-0000-4000-8000-0000000000c7";
  const BARE = "00000000-0000-4000-8000-0000000000c8";
  const DEACTIVATE_BODY =
    "They will not be able to use any community in this organisation until they are reactivated. Their roles are kept.";
  const REMOVE_BODY =
    "This takes away every role and link they have in every community of this organisation. Their sign-in account and their contact record stay. This cannot be undone.";
  const SECOND = "Your check didn't go through. Try again.";
  const RECOVERY =
    "You signed in with a backup code. Sign in again with your app or passkey to remove someone from the organisation.";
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
    scope: "organisation" | "community";
    minor?: boolean;
  };
  type Call = { path: string; body: Record<string, unknown> };
  type Answer = Response | Promise<Response>;

  function person(
    id: string,
    given: string,
    family: string,
    status: Status,
    role: string | null,
    scope: "organisation" | "community",
    minor = false,
  ): Person {
    return { id, given, family, status, role, scope, minor };
  }

  function startingPeople(): Person[] {
    return [
      person(CALLER, "Casey", "Caller", "active", "org_owner", "organisation"),
      person(OTHER_OWNER, "Olive", "Owner", "active", "org_owner", "organisation"),
      person(ADMIN, "Adam", "Admin", "active", "org_admin", "organisation"),
      person(STAFF, "Sasha", "Staff", "active", "member", "community"),
      person(DORMANT, "Dana", "Dormant", "deactivated", "member", "community"),
      person(LINKED, "Lee", "Linked", null, null, "community"),
      person(HIDDEN, "Hidden", "Child", "active", "member", "community", true),
    ];
  }

  type Setup = {
    userId?: string | null;
    roles?: { communityAdmin?: boolean; orgOwner?: boolean; orgAdmin?: boolean };
    billing?: string;
    communities?: string[];
    deactivate?: (call: Call) => Answer;
    reactivate?: (call: Call) => Answer;
    remove?: (call: Call) => Answer;
    fresh?: (call: Call) => Answer;
    // People who have a row on the users list and nothing else (no grant, no link).
    extra?: Person[];
    // What the users list answers, in place of the normal rows.
    usersList?: () => Answer;
  };

  function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  // An answer whose body is read later: its status is known now, `json()` settles when told to.
  function slowBody(status: number): { response: Response; release: (body: unknown) => void } {
    let release!: (body: unknown) => void;
    const body = new Promise<unknown>((resolve) => {
      release = resolve;
    });
    const response = {
      status,
      ok: status >= 200 && status < 300,
      headers: new Headers({ "content-type": "application/json" }),
      json: () => body,
    } as unknown as Response;
    return { response, release };
  }

  function deferred() {
    let resolve!: (value: Response) => void;
    const promise = new Promise<Response>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function personId(userId: string): string {
    return `00000000-0000-4000-8000-${userId.slice(-12)}`;
  }

  function userItem(item: Person) {
    if (item.minor === true) {
      return {
        userId: item.id,
        personId: personId(item.id),
        name: null,
        email: null,
        phone: null,
        minor: true,
        awaitingSetupCode: false,
        lastSignedInAt: null,
        status: item.status,
      };
    }
    return {
      userId: item.id,
      personId: personId(item.id),
      name: { given: item.given, family: item.family },
      email: `${item.given.toLowerCase()}@users.example.test`,
      phone: null,
      minor: false,
      awaitingSetupCode: false,
      lastSignedInAt: null,
      status: item.status,
    };
  }

  async function open(setup: Setup = {}, strict = false) {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    const people = [...startingPeople(), ...(setup.extra ?? [])];
    const calls: Call[] = [];
    const setStatus = (userId: unknown, status: Status) => {
      const found = people.find((item) => item.id === userId);
      if (found !== undefined) {
        found.status = status;
      }
    };
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const path = String(input).replace(/^https?:\/\/[^/]+/, "");
      const body = (typeof init?.body === "string" ? JSON.parse(init.body) : {}) as Record<
        string,
        unknown
      >;
      calls.push({ path, body });
      const call = { path, body };
      if (path === "/v1/access/capabilities") {
        return Promise.resolve(
          json(200, {
            userId: setup.userId === undefined ? CALLER : setup.userId,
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
            roles: { communityAdmin: false, orgOwner: true, orgAdmin: false, ...setup.roles },
          }),
        );
      }
      if (path === "/v1/billing/status") {
        return Promise.resolve(billingStatusResponse(setup.billing ?? "ok"));
      }
      if (path === "/v1/access/grants/list") {
        return Promise.resolve(
          json(200, {
            grants: people
              .filter((item) => item.role !== null)
              .map((item) => ({
                grantId: `00000000-0000-4000-8000-00000000${item.id.slice(-4)}`,
                scope: item.scope,
                userId: item.id,
                roleKey: item.role,
                customRoleId: null,
                customRoleKey: null,
              })),
            customRoles: [],
            catalogue: PERMISSIONS,
            builtIn: [],
            userLinks: people
              .filter((item) => item.id === LINKED)
              .map((item) => ({ userId: item.id, personId: personId(item.id) })),
            permissions: PERMISSIONS,
          }),
        );
      }
      if (path === "/v1/access/users/list") {
        if (setup.usersList !== undefined) {
          return Promise.resolve(setup.usersList());
        }
        return Promise.resolve(json(200, usersListResponse(people.map(userItem), false)));
      }
      if (path === "/v1/access/invitations/list") {
        return Promise.resolve(json(200, { invitations: [] }));
      }
      if (path === "/v1/access/members/deactivate") {
        if (setup.deactivate !== undefined) {
          return Promise.resolve(setup.deactivate(call));
        }
        setStatus(body.userId, "deactivated");
        return Promise.resolve(json(200, {}));
      }
      if (path === "/v1/access/members/reactivate") {
        if (setup.reactivate !== undefined) {
          return Promise.resolve(setup.reactivate(call));
        }
        setStatus(body.userId, "active");
        return Promise.resolve(json(200, {}));
      }
      if (path === "/v1/access/members/remove") {
        if (setup.remove !== undefined) {
          return Promise.resolve(setup.remove(call));
        }
        const at = people.findIndex((item) => item.id === body.userId);
        if (at >= 0) {
          people.splice(at, 1);
        }
        return Promise.resolve(json(200, {}));
      }
      if (path === "/v1/auth/second-factor") {
        return Promise.resolve(
          json(200, {
            totp: { confirmedAt: "2026-03-04T05:06:07.000Z" },
            passkeys: [],
            backupCodesLeft: 8,
            freshUntil: null,
            recoveryUntil: null,
          }),
        );
      }
      if (path === "/v1/auth/second-factor/fresh") {
        return Promise.resolve(setup.fresh?.(call) ?? new Response(null, { status: 204 }));
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });
    installCommunitiesList(setup.communities ?? ["parish"]);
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
    await screen.findAllByText(setup.usersList === undefined ? "Sasha Staff" : "Users & Roles");
    return { calls, people };
  }

  function count(calls: Call[], path: string, slug?: string): number {
    return calls.filter(
      (call) => call.path === path && (slug === undefined || call.body.communitySlug === slug),
    ).length;
  }

  function menuButton(name: string): HTMLElement {
    return screen.getByRole("button", { name: `Actions for ${name}` });
  }

  function menus(): string[] {
    return screen
      .queryAllByRole("button", { name: /^Actions for / })
      .map((button) => button.getAttribute("aria-label") ?? "");
  }

  async function choose(name: string, item: string): Promise<HTMLElement> {
    const button = menuButton(name);
    fireEvent.click(button);
    fireEvent.click(await screen.findByRole("menuitem", { name: item }));
    return button;
  }

  async function passCheck(): Promise<void> {
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
  }

  // Remove: the check, then the dialog, then the request.
  async function confirmRemove(name: string): Promise<HTMLElement> {
    const button = await choose(name, "Remove from organisation");
    await passCheck();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    return button;
  }

  async function confirmDeactivate(name: string): Promise<HTMLElement> {
    const button = await choose(name, "Deactivate");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Deactivate" }));
    return button;
  }

  // The row of a person on the Users list: one row for each user the list answered with.
  function rowOf(userId: string): HTMLElement {
    const row = screen
      .getByRole("list", { name: "Users" })
      .querySelector<HTMLElement>(`[data-user-id="${userId}"]`);
    if (row === null) {
      throw new Error(`no row for ${userId}`);
    }
    return row;
  }

  function usersHeading(): HTMLElement {
    return screen.getByRole("heading", { name: "Users" });
  }

  function expectFocusOn(element: HTMLElement): void {
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(element);
  }

  // The menu's popup is drawn outside the page's regions, as the design system's own test runs it:
  // the page and the popup are checked together.
  async function axeMenu(popup: HTMLElement): Promise<void> {
    const results = await axe.run([document.body.firstElementChild as HTMLElement, popup], {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
  }

  async function axeClean(): Promise<void> {
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
  }

  // ---- status

  it("shows Active or Inactive with the word, and Not a member with no menu for a link holder", async () => {
    await open();
    expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
    expect(within(rowOf(DORMANT)).getByText("Inactive")).toBeTruthy();
    expect(within(rowOf(HIDDEN)).getByText("Active")).toBeTruthy();
    const linked = rowOf(LINKED);
    expect(within(linked).getByText("Not a member")).toBeTruthy();
    expect(within(linked).queryByText("Active")).toBeNull();
    expect(within(linked).queryByText("Inactive")).toBeNull();
    expect(within(linked).queryByRole("button", { name: /^Actions for / })).toBeNull();
  });

  it("lists every user once, in the order the answer gives, with name, email, status and roles", async () => {
    await open();
    expect(screen.getByRole("heading", { name: "Users", level: 2 })).toBeTruthy();
    const rows = within(screen.getByRole("list", { name: "Users" })).getAllByRole("listitem");
    expect(rows.map((row) => row.getAttribute("data-user-id"))).toEqual([
      CALLER,
      OTHER_OWNER,
      ADMIN,
      STAFF,
      DORMANT,
      LINKED,
      HIDDEN,
    ]);
    const casey = rowOf(CALLER);
    expect(within(casey).getByText("Casey Caller")).toBeTruthy();
    expect(within(casey).getByText("casey@users.example.test")).toBeTruthy();
    expect(within(casey).getByText("Roles: Organisation Owner")).toBeTruthy();
    expect(within(rowOf(STAFF)).getByText("Roles: Member")).toBeTruthy();
    expect(within(rowOf(LINKED)).getByText("No roles")).toBeTruthy();
    const hidden = rowOf(HIDDEN);
    expect(within(hidden).getByText("Details hidden")).toBeTruthy();
    expect(within(hidden).queryByText(/example\.test/)).toBeNull();
  });

  it("a deactivated member whose roles and links were all taken away still has a row and can be reactivated", async () => {
    const { calls } = await open({
      extra: [person(BARE, "Rae", "Bare", "deactivated", null, "community")],
    });
    const row = rowOf(BARE);
    expect(within(row).getByText("Inactive")).toBeTruthy();
    expect(within(row).getByText("No roles")).toBeTruthy();
    await choose("Rae Bare", "Reactivate");
    expect(await screen.findByText("Rae Bare reactivated.")).toBeTruthy();
    expect(calls.filter((call) => call.path === "/v1/access/members/reactivate")).toEqual([
      { path: "/v1/access/members/reactivate", body: { communitySlug: "parish", userId: BARE } },
    ]);
    await waitFor(() => {
      expect(within(rowOf(BARE)).getByText("Active")).toBeTruthy();
    });
  });

  it("b2b pin 31h: grant and link rows carry neither status nor menu, and a row with no membership has no menu", async () => {
    await open();
    const grantAndLinkRows = screen
      .getAllByRole("listitem")
      .filter((item) => item.closest('[aria-label="Users"]') === null)
      .filter((item) => item.textContent?.includes(STAFF) || item.textContent?.includes(LINKED));
    expect(grantAndLinkRows.length).toBeGreaterThan(0);
    for (const item of grantAndLinkRows) {
      expect(within(item).queryByRole("button", { name: /^Actions for / })).toBeNull();
      expect(within(item).queryByText("Not a member")).toBeNull();
      expect(within(item).queryByText("Active")).toBeNull();
      expect(within(item).queryByText("Inactive")).toBeNull();
    }
    expect(within(rowOf(LINKED)).queryByRole("button", { name: /^Actions for / })).toBeNull();
    expect(menus()).not.toContain("Actions for Lee Linked");
  });

  it("when the users list is refused there are no rows and no menu", async () => {
    const { calls } = await open({ usersList: () => json(403, { error: "forbidden" }) });
    await screen.findAllByRole("button", { name: /^Revoke / });
    expect(count(calls, "/v1/access/users/list")).toBe(1);
    expect(screen.queryByRole("list", { name: "Users" })).toBeNull();
    expect(menus()).toEqual([]);
    expect(screen.queryByText("Not a member")).toBeNull();
  });

  it("when there are too many users the list says so and shows no rows and no menu", async () => {
    await open({ usersList: () => json(409, { error: "too_many" }) });
    expect(await screen.findByText("Too many users to show details")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Users" })).toBeNull();
    expect(menus()).toEqual([]);
  });

  it("shows each status once for a person", async () => {
    await open();
    expect(screen.getAllByText("Inactive")).toHaveLength(1);
    expect(screen.getAllByText("Not a member")).toHaveLength(1);
    expect(screen.getAllByText("Active")).toHaveLength(5);
  });

  // ---- the row menu

  it("b2b pin 31: the menu is drawn only for an owner or admin, never on their own row, never on an owner's row for an admin, never without a membership", async () => {
    await open({ userId: ADMIN, roles: { orgOwner: false, orgAdmin: true } });
    expect(menus()).toEqual([
      "Actions for Sasha Staff",
      "Actions for Dana Dormant",
      "Actions for this user",
    ]);
    expect(screen.queryByRole("button", { name: "Actions for Casey Caller" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions for Olive Owner" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions for Adam Admin" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Actions for Lee Linked" })).toBeNull();
  });

  it("an owner gets the menu on another owner's row and on an admin's, never on their own row", async () => {
    await open();
    expect(menus()).toEqual([
      "Actions for Olive Owner",
      "Actions for Adam Admin",
      "Actions for Sasha Staff",
      "Actions for Dana Dormant",
      "Actions for this user",
    ]);
    expect(screen.queryByRole("button", { name: "Actions for Casey Caller" })).toBeNull();
  });

  it("a staff caller gets no menu", async () => {
    await open({ roles: { orgOwner: false, orgAdmin: false } });
    expect(menus()).toEqual([]);
  });

  it("a community admin who holds no organisation role gets no menu", async () => {
    await open({ roles: { orgOwner: false, orgAdmin: false, communityAdmin: true } });
    expect(menus()).toEqual([]);
  });

  it("a caller whose own id is unknown gets no menu", async () => {
    await open({ userId: null });
    expect(menus()).toEqual([]);
  });

  it("names the menu of a person whose details are hidden 'this user'", async () => {
    await open();
    expect(menuButton("this user")).toBeTruthy();
    expect(within(rowOf(HIDDEN)).getByText("Details hidden")).toBeTruthy();
  });

  it("offers Deactivate and Remove for an active member, Reactivate and Remove for an inactive one", async () => {
    await open();
    fireEvent.click(menuButton("Sasha Staff"));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Deactivate",
      "Remove from organisation",
    ]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    fireEvent.click(menuButton("Dana Dormant"));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Reactivate",
      "Remove from organisation",
    ]);
  });

  it("while billing is read-only offers Deactivate and Remove but not Reactivate", async () => {
    await open({ billing: "read_only" });
    await screen.findByText("Read-only until billing is settled");
    fireEvent.click(menuButton("Sasha Staff"));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Deactivate",
      "Remove from organisation",
    ]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
    fireEvent.click(menuButton("Dana Dormant"));
    expect((await screen.findAllByRole("menuitem")).map((item) => item.textContent)).toEqual([
      "Remove from organisation",
    ]);
  });

  // ---- deactivate

  it("asks first with the spec's title and body, Cancel sends nothing and focus returns to the menu button", async () => {
    const { calls } = await open();
    const button = await choose("Sasha Staff", "Deactivate");
    const dialog = await screen.findByRole("dialog", { name: "Deactivate Sasha Staff?" });
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    expect(within(dialog).getByText(DEACTIVATE_BODY)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Deactivate" })).toBeTruthy();
    expect(count(calls, "/v1/access/members/deactivate")).toBe(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(count(calls, "/v1/access/members/deactivate")).toBe(0);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("names a person whose details are hidden 'this user' in the dialog", async () => {
    await open();
    await choose("this user", "Deactivate");
    expect(await screen.findByRole("dialog", { name: "Deactivate this user?" })).toBeTruthy();
  });

  it("confirming sends one request, says <name> deactivated., shows Inactive and offers Reactivate, focus on the menu button", async () => {
    const { calls } = await open();
    const button = await confirmDeactivate("Sasha Staff");
    expect(await screen.findByText("Sasha Staff deactivated.")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(calls.filter((call) => call.path === "/v1/access/members/deactivate")).toEqual([
      { path: "/v1/access/members/deactivate", body: { communitySlug: "parish", userId: STAFF } },
    ]);
    await waitFor(() => {
      expect(within(rowOf(STAFF)).getByText("Inactive")).toBeTruthy();
    });
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
    expect(count(calls, "/v1/access/users/list")).toBe(2);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    fireEvent.click(button);
    expect(await screen.findByRole("menuitem", { name: "Reactivate" })).toBeTruthy();
  });

  it("a second click on Deactivate while the request is pending sends nothing more", async () => {
    const answer = deferred();
    const { calls } = await open({ deactivate: () => answer.promise });
    await choose("Sasha Staff", "Deactivate");
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Deactivate" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(count(calls, "/v1/access/members/deactivate")).toBe(1);
    await act(async () => {
      answer.resolve(json(200, {}));
      await answer.promise;
    });
    expect(await screen.findByText("Sasha Staff deactivated.")).toBeTruthy();
    expect(count(calls, "/v1/access/members/deactivate")).toBe(1);
  });

  it("deactivate answers 403 forbidden, 422 self and 500 keep the row and say why", async () => {
    const cases: [number, unknown, string][] = [
      [403, { error: "forbidden" }, "You can't deactivate this person."],
      [422, { error: "self" }, "You can't deactivate yourself."],
      [500, { error: "x" }, "Something went wrong. Try again in a minute."],
    ];
    for (const [status, body, message] of cases) {
      const { calls } = await open({ deactivate: () => json(status, body) });
      await confirmDeactivate("Sasha Staff");
      expect((await screen.findByRole("alert")).textContent).toBe(message);
      expect(count(calls, "/v1/access/members/deactivate")).toBe(1);
      expect(count(calls, "/v1/access/grants/list")).toBe(1);
      expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
      cleanup();
      vi.restoreAllMocks();
    }
  }, 20_000);

  it("a lost connection says so and keeps the row", async () => {
    const { calls } = await open({ deactivate: () => Promise.reject(new TypeError("network")) });
    await confirmDeactivate("Sasha Staff");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn't deactivate. Check your connection and try again.",
    );
    expect(count(calls, "/v1/access/members/deactivate")).toBe(1);
    expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
  });

  it("404 says the person is no longer a member and loads the list again", async () => {
    const { calls } = await open({ deactivate: () => json(404, {}) });
    await confirmDeactivate("Sasha Staff");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This person is no longer a member of the organisation.",
    );
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list")).toBe(2);
    });
  });

  it("402 puts the page into read-only", async () => {
    await open({ deactivate: () => json(402, {}) });
    await confirmDeactivate("Sasha Staff");
    expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
  });

  // ---- reactivate

  it("Reactivate acts at once: one click, one request, <name> reactivated., badge Active", async () => {
    const { calls } = await open();
    const button = await choose("Dana Dormant", "Reactivate");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(await screen.findByText("Dana Dormant reactivated.")).toBeTruthy();
    expect(calls.filter((call) => call.path === "/v1/access/members/reactivate")).toEqual([
      { path: "/v1/access/members/reactivate", body: { communitySlug: "parish", userId: DORMANT } },
    ]);
    await waitFor(() => {
      expect(within(rowOf(DORMANT)).getByText("Active")).toBeTruthy();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("a refused reactivate says why and keeps the row inactive", async () => {
    await open({ reactivate: () => json(403, { error: "forbidden" }) });
    await choose("Dana Dormant", "Reactivate");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "You can't reactivate this person.",
    );
    expect(within(rowOf(DORMANT)).getByText("Inactive")).toBeTruthy();
  });

  // ---- remove

  it("b2b pin 32: Remove asks for the fresh check first, then the dialog, and sends nothing until the dialog is confirmed", async () => {
    const { calls } = await open();
    const button = await choose("Sasha Staff", "Remove from organisation");
    const heading = await screen.findByRole("heading", { name: "Confirm it's you" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(calls, "/v1/access/members/remove")).toBe(0);
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });

    await passCheck();
    const dialog = await screen.findByRole("dialog", {
      name: "Remove Sasha Staff from the organisation?",
    });
    await waitFor(() => {
      expect(dialog.contains(document.activeElement)).toBe(true);
    });
    expect(within(dialog).getByText(REMOVE_BODY)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    expect(count(calls, "/v1/auth/second-factor/fresh")).toBe(1);
    expect(count(calls, "/v1/access/members/remove")).toBe(0);

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(count(calls, "/v1/access/members/remove")).toBe(0);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  }, 20_000);

  it("cancelling the check sends nothing and returns focus to the menu button", async () => {
    const { calls } = await open();
    const button = await choose("Sasha Staff", "Remove from organisation");
    await screen.findByRole("heading", { name: "Confirm it's you" });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(calls, "/v1/access/members/remove")).toBe(0);
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("confirming sends one request, says <name> removed from the organisation. and drops the row", async () => {
    const { calls } = await open();
    await confirmRemove("Sasha Staff");
    expect(await screen.findByText("Sasha Staff removed from the organisation.")).toBeTruthy();
    expect(calls.filter((call) => call.path === "/v1/access/members/remove")).toEqual([
      { path: "/v1/access/members/remove", body: { communitySlug: "parish", userId: STAFF } },
    ]);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Actions for Sasha Staff" })).toBeNull();
    });
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
    expect(count(calls, "/v1/access/users/list")).toBe(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  }, 20_000);

  it("a second click on Remove while the request is pending sends nothing more", async () => {
    const answer = deferred();
    const { calls } = await open({ remove: () => answer.promise });
    await choose("Sasha Staff", "Remove from organisation");
    await passCheck();
    const dialog = await screen.findByRole("dialog");
    const confirm = within(dialog).getByRole("button", { name: "Remove" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(count(calls, "/v1/access/members/remove")).toBe(1);
    await act(async () => {
      answer.resolve(json(200, {}));
      await answer.promise;
    });
    expect(await screen.findByText("Sasha Staff removed from the organisation.")).toBeTruthy();
    expect(count(calls, "/v1/access/members/remove")).toBe(1);
  }, 20_000);

  it("403 fresh_required says the check did not go through and the row stays", async () => {
    const { calls } = await open({ remove: () => json(403, { error: "fresh_required" }) });
    await confirmRemove("Sasha Staff");
    expect((await screen.findByRole("alert")).textContent).toBe(SECOND);
    expect(count(calls, "/v1/access/members/remove")).toBe(1);
    expect(count(calls, "/v1/access/grants/list")).toBe(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
  }, 20_000);

  it("403 recovery_session tells them to sign in again with an app or passkey and the row stays", async () => {
    const { calls } = await open({ remove: () => json(403, { error: "recovery_session" }) });
    await confirmRemove("Sasha Staff");
    expect((await screen.findByRole("alert")).textContent).toBe(RECOVERY);
    expect(count(calls, "/v1/access/members/remove")).toBe(1);
    expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
  }, 20_000);

  it("remove answers 403 forbidden, 422 self and 500 keep the row and say why", async () => {
    const cases: [number, unknown, string][] = [
      [403, { error: "forbidden" }, "You can't remove this person."],
      [422, { error: "self" }, "You can't remove yourself."],
      [500, { error: "x" }, "Something went wrong. Try again in a minute."],
    ];
    for (const [status, body, message] of cases) {
      const { calls } = await open({ remove: () => json(status, body) });
      await confirmRemove("Sasha Staff");
      expect((await screen.findByRole("alert")).textContent).toBe(message);
      expect(count(calls, "/v1/access/members/remove")).toBe(1);
      expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
      cleanup();
      vi.restoreAllMocks();
    }
  }, 20_000);

  it("a lost connection on remove says so and keeps the row", async () => {
    await open({ remove: () => Promise.reject(new TypeError("network")) });
    await confirmRemove("Sasha Staff");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Couldn't remove. Check your connection and try again.",
    );
    expect(within(rowOf(STAFF)).getByText("Active")).toBeTruthy();
  });

  it("404 on remove says the person is no longer a member and loads the list again", async () => {
    const { calls } = await open({ remove: () => json(404, {}) });
    await confirmRemove("Sasha Staff");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This person is no longer a member of the organisation.",
    );
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list")).toBe(2);
    });
  });

  it("a wrong code in the check keeps the check open and sends no removal", async () => {
    const { calls } = await open({ fresh: () => new Response(null, { status: 401 }) });
    await choose("Sasha Staff", "Remove from organisation");
    await passCheck();
    await screen.findByRole("alert");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
    expect(count(calls, "/v1/access/members/remove")).toBe(0);
  }, 20_000);

  it("the Reset two-factor button stays on the grant row, apart from the user's menu", async () => {
    await open();
    const reset = screen.getByRole("button", { name: "Reset two-factor for Sasha Staff" });
    expect(reset.closest('[aria-label="Users"]')).toBeNull();
    expect(menuButton("Sasha Staff").closest('[aria-label="Users"]')).not.toBeNull();
  });

  // ---- focus: never on the page body after an action

  it("after Deactivate succeeds focus is on the row's menu button, not the body", async () => {
    await open();
    const button = await confirmDeactivate("Sasha Staff");
    await screen.findByText("Sasha Staff deactivated.");
    await waitFor(() => {
      expectFocusOn(button);
    });
  });

  it("after Reactivate succeeds focus is on the row's menu button, not the body", async () => {
    await open();
    const button = await choose("Dana Dormant", "Reactivate");
    await screen.findByText("Dana Dormant reactivated.");
    await waitFor(() => {
      expectFocusOn(button);
    });
  });

  it("b2b pin 31f: after Remove succeeds focus moves to the Users heading, not the body", async () => {
    await open();
    await confirmRemove("Sasha Staff");
    await screen.findByText("Sasha Staff removed from the organisation.");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Actions for Sasha Staff" })).toBeNull();
    });
    await waitFor(() => {
      expectFocusOn(usersHeading());
    });
  });

  it("after a refused Deactivate, Reactivate or Remove focus is on the row's menu button, not the body", async () => {
    const refuse = () => json(403, { error: "forbidden" });
    await open({ deactivate: refuse, reactivate: refuse, remove: refuse });
    let button = await confirmDeactivate("Sasha Staff");
    await screen.findByText("You can't deactivate this person.");
    await waitFor(() => {
      expectFocusOn(button);
    });
    button = await choose("Dana Dormant", "Reactivate");
    await screen.findByText("You can't reactivate this person.");
    await waitFor(() => {
      expectFocusOn(button);
    });
    button = await confirmRemove("Sasha Staff");
    await screen.findByText("You can't remove this person.");
    await waitFor(() => {
      expectFocusOn(button);
    });
  }, 20_000);

  it("when the person is no longer a member and their row drops away focus moves to the Users heading", async () => {
    let people: Person[] = [];
    const opened = await open({
      deactivate: (call) => {
        people.splice(
          people.findIndex((item) => item.id === call.body.userId),
          1,
        );
        return json(404, {});
      },
    });
    people = opened.people;
    await confirmDeactivate("Sasha Staff");
    await screen.findByText("This person is no longer a member of the organisation.");
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Actions for Sasha Staff" })).toBeNull();
    });
    await waitFor(() => {
      expectFocusOn(usersHeading());
    });
  });

  // ---- accessibility and StrictMode

  it("passes axe with the menu open", async () => {
    await open();
    fireEvent.click(menuButton("Sasha Staff"));
    await screen.findByRole("menuitem", { name: "Deactivate" });
    await axeMenu(screen.getByRole("menu"));
  });

  it("passes axe with the Deactivate dialog open", async () => {
    await open();
    await choose("Sasha Staff", "Deactivate");
    await screen.findByRole("dialog");
    await axeClean();
  });

  it("passes axe with the check and the Remove dialog open", async () => {
    await open();
    await choose("Sasha Staff", "Remove from organisation");
    await screen.findByRole("heading", { name: "Confirm it's you" });
    await axeClean();
    await passCheck();
    await screen.findByRole("dialog");
    await axeClean();
  }, 60000);

  it("renders and deactivates once under StrictMode", async () => {
    const { calls } = await open({}, true);
    expect(menus()).toHaveLength(5);
    await confirmDeactivate("Sasha Staff");
    expect(await screen.findByText("Sasha Staff deactivated.")).toBeTruthy();
    expect(count(calls, "/v1/access/members/deactivate")).toBe(1);
  });

  // ---- stale answers: each guard has its own test

  it("b2b pin 31g1: an answer that arrives after the community changed does nothing", async () => {
    const answer = deferred();
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      deactivate: () => answer.promise,
    });
    await confirmDeactivate("Sasha Staff");
    expect(count(calls, "/v1/access/members/deactivate")).toBe(1);
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await screen.findAllByText("Sasha Staff");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      answer.resolve(json(200, {}));
      await answer.promise;
    });
    expect(screen.queryByText("Sasha Staff deactivated.")).toBeNull();
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
    expect(count(calls, "/v1/access/users/list")).toBe(2);
  });

  it("b2b pin 31g2: a refusal whose body is read after the community changed shows nothing", async () => {
    const slow = slowBody(403);
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      remove: () => slow.response,
    });
    await confirmRemove("Sasha Staff");
    await waitFor(() => {
      expect(count(calls, "/v1/access/members/remove")).toBe(1);
    });
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await screen.findAllByText("Sasha Staff");
    await act(async () => {
      slow.release({ error: "fresh_required" });
      await Promise.resolve();
    });
    await act(async () => {});
    expect(screen.queryByText(SECOND)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(count(calls, "/v1/access/grants/list")).toBe(2);
  });

  it("b2b pin 31g3: a check that passes after the community changed opens no dialog", async () => {
    const answer = deferred();
    const { calls } = await open({
      communities: ["parish", "cathedral"],
      fresh: () => answer.promise,
    });
    await choose("Sasha Staff", "Remove from organisation");
    await passCheck();
    await waitFor(() => {
      expect(count(calls, "/v1/auth/second-factor/fresh")).toBe(1);
    });
    chooseCommunity("cathedral");
    await waitFor(() => {
      expect(count(calls, "/v1/access/grants/list", "cathedral")).toBe(1);
    });
    await screen.findAllByText("Sasha Staff");
    expect(screen.queryByRole("heading", { name: "Confirm it's you" })).toBeNull();
    await act(async () => {
      answer.resolve(new Response(null, { status: 204 }));
      await answer.promise;
    });
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(count(calls, "/v1/access/members/remove")).toBe(0);
  });
});

describe("the role form and app-only members", () => {
  const LINE =
    "People who only use the app are not listed. To give one a role, invite them and leave the contact empty: theirs is already linked.";

  function person(suffix: string, given: string, appOnly: boolean | undefined) {
    return {
      ...defaultUserDetail,
      userId: `00000000-0000-4000-8000-0000000000${suffix}`,
      name: { given, family: "Finch" },
      appOnly,
    };
  }

  async function open(users: unknown[]): Promise<HTMLSelectElement[]> {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    urlKeyedFetch({
      grants: () =>
        new Response(
          JSON.stringify(
            directory(
              0,
              [ownerGrant],
              [
                "access.users.view",
                "access.roles.view",
                "access.roles.manage",
                "access.users.manage",
              ],
            ),
          ),
          { status: 200 },
        ),
      users: () => new Response(JSON.stringify(usersListResponse(users)), { status: 200 }),
    });
    installCommunitiesList(["parish"]);
    await showUsers();
    await communitiesLoaded();
    await waitFor(() => {
      expect(screen.getAllByRole("combobox", { name: "User" })).toHaveLength(2);
    });
    return screen.getAllByRole("combobox", { name: "User" }) as HTMLSelectElement[];
  }

  const names = (select: HTMLSelectElement) =>
    Array.from(select.options).map((option) => option.textContent?.trim() ?? "");

  it("leaves out app-only members, and anyone the server says nothing about, with the line", async () => {
    const [grant, link] = await open([
      person("11", "Staff", false),
      person("12", "Appy", true),
      person("13", "Unsaid", undefined),
    ]);
    expect(names(grant as HTMLSelectElement)).toEqual(["Staff Finch"]);
    // Linking a contact gives no permission, so the link form still lists everyone.
    expect(names(link as HTMLSelectElement)).toEqual(["Staff Finch", "Appy Finch", "Unsaid Finch"]);
    const line = screen.getByText(LINE);
    expect(line.closest("form")).toBe((grant as HTMLSelectElement).closest("form"));
  });

  it("shows no line when nobody is left out", async () => {
    await open([person("11", "Staff", false)]);
    expect(screen.queryByText(LINE)).toBeNull();
  });
});
