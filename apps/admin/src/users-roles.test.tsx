import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { StrictMode } from "react";
import { afterEach, beforeEach } from "vitest";

import { router, Shell } from "./shell";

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

async function showUsers(): Promise<HTMLElement> {
  await router.navigate("/settings/users");
  const view = render(<Shell />);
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

it("asks for sign-in and does not fetch without a token", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
    throw new Error("fetch called");
  });
  await showUsers();
  expect(screen.getByRole("heading", { name: "Users & Roles" })).toBeTruthy();
  expect(screen.getByText("Sign in required")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in");
  expect(screen.getByRole("navigation", { name: "Admin" })).toBeTruthy();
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
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  const container = await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("morgan.finch@example.com")).toBeTruthy();
  expect(screen.getByText("+61491570006")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getByText("Organisation Owner")).toBeTruthy();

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
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Details hidden")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getByText("Organisation Owner")).toBeTruthy();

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
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findAllByText("Details hidden")).toHaveLength(2);
  expect(screen.getAllByText("Details hidden")).toHaveLength(2);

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
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("No contact linked")).toBeTruthy();
  expect(screen.getByText("morgan.finch@example.com")).toBeTruthy();
  expect(screen.getByText("+61491570006")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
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
            },
          ]),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("No sign-in account")).toBeTruthy();
  expect(screen.getByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("+61491570006")).toBeTruthy();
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
              },
            ],
            true,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("morgan.finch@example.com")).toBeTruthy();
  expect(screen.getByText("—")).toBeTruthy();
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
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("morgan.finch@example.com")).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("Email:", { exact: false })).toBeTruthy();
  expect(screen.getByText("Phone:", { exact: false })).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("Email:", { exact: false })).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getAllByText("Organisation Owner", { exact: false }).length).toBeGreaterThan(0);
  expect(document.body.textContent).not.toContain("Morgan Finch");
});

it("shows 'Too many users to show details' and keeps ids view on 409", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 409 }),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Too many users to show details")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getAllByText("Organisation Owner", { exact: false }).length).toBeGreaterThan(0);
});

it("shows 'Details unavailable. Try again.' and keeps ids view on 500", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 500 }),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getAllByText("Organisation Owner", { exact: false }).length).toBeGreaterThan(0);
});

it("announces 'Details unavailable. Try again.' with status role after users/list 500", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 500 }),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Details unavailable. Try again.");
});

it("shows 'Details unavailable. Try again.' on network unavailability", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => Promise.reject(new TypeError("Failed to fetch")),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Details unavailable. Try again.")).toBeTruthy();
  expect(screen.getByText(USER, { exact: false })).toBeTruthy();
});

it("shows no message and does not show page notice on users/list 403", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 403 }),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.queryByText("You cannot manage roles")).toBeNull();
  expect(screen.queryByText(/Details unavailable/i)).toBeNull();
  expect(screen.queryByText(/Too many users/i)).toBeNull();
});

it("shows 'Sign in required' when users/list returns 401", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  urlKeyedFetch({
    users: () => new Response(null, { status: 401 }),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Sign in required")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findAllByText("Morgan Finch")).not.toHaveLength(0);
  expect(usersCalls).toBe(1);

  const revokeButton = screen.getByRole("button", { name: "Revoke" });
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

  await showUsers();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();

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
  render(
    <StrictMode>
      <Shell />
    </StrictMode>,
  );

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Morgan Finch")).toBeTruthy();
  expect(screen.getByText("Organisation Owner")).toBeTruthy();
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
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response(null, { status: 404 });
  });

  await showUsers();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  // Wait until parish's users/list has actually been called
  await parishUsersCalledPromise;

  // Switch to cathedral while parish users/list is pending
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Bob Two")).toBeTruthy();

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
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response(null, { status: 404 });
  });

  await showUsers();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  // Wait until parish's json() is called and pending
  await parishJsonCalledPromise;

  // Switch to cathedral while parish json() is pending
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Bob Two")).toBeTruthy();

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
      },
    ]),
  );

  await act(async () => {
    await parishJsonPromise;
  });

  expect(screen.getByText("Bob Two")).toBeTruthy();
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
              },
            ]),
          ),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
    }
    return new Response(null, { status: 404 });
  });

  await showUsers();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  // Wait until parish's json() is called and pending
  await parishJsonCalledPromise;

  // Switch to cathedral while parish json() is pending
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Bob Two")).toBeTruthy();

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
  expect(screen.getByText("Bob Two")).toBeTruthy();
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

  await showUsers();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("Alice One")).toBeTruthy();
  expect(screen.getByText("alice1@example.com")).toBeTruthy();
  expect(screen.getByText("+61491570006")).toBeTruthy();

  // Switch to cathedral: grants/list will resolve, but users/list is held pending
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  // Cathedral's grants list is loaded: row shows USER in ids view
  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();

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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete custom role" })).toBeNull();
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Delete custom role" })).toBeTruthy();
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();
});

it("shows the role errors for 403 and 409", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 403 }));
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  cleanup();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 409 }));
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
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

  await showUsers();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "abbey" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();
  expect(attempts).toBe(1);

  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  const revokeButton = screen.getByRole("button", { name: "Revoke" });

  fireEvent.click(revokeButton);

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  resolveRevoke(new Response(null, { status: 200 }));
  await act(async () => {
    await revokePromise;
  });

  expect(screen.getByText("You cannot manage roles")).toBeTruthy();
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
});

it("ignores a write that finishes with 401 after switching to a forbidden community", async () => {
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  const revokeButton = screen.getByRole("button", { name: "Revoke" });

  fireEvent.click(revokeButton);

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText("You cannot manage roles")).toBeTruthy();

  resolveRevoke(new Response(null, { status: 401 }));
  await act(async () => {
    await revokePromise;
  });

  expect(screen.getByText("You cannot manage roles")).toBeTruthy();
  expect(parishLists).toBe(1);
  expect(screen.queryByText(USER, { exact: false })).toBeNull();
  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByText(USER, { exact: false })).toBeTruthy();
  const revokeButton = screen.getByRole("button", { name: "Revoke" });

  fireEvent.click(revokeButton);

  await vi.waitFor(() => {
    expect(parishListCalls).toBe(2);
  });

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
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

    const container = await showUsers();
    fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
      target: { value: "parish" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set" }));

    const readOnlyAlert = (
      await screen.findByText("Read-only until billing is settled")
    ).closest<HTMLElement>('[data-slot="alert"]')!;
    expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");

    expect(screen.getByText(USER, { exact: false })).toBeTruthy();
    expect(screen.getByText("role_0", { exact: false })).toBeTruthy();

    expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete custom role" })).toBeNull();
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

    await showUsers();
    fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
      target: { value: "parish" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set" }));

    expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Create custom role" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Delete custom role" })).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByRole("button", { name: "Grant" })).toBeTruthy();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  const revokeButton = await screen.findByRole("button", { name: "Revoke" });
  expect(statusCalls).toBe(1);

  fireEvent.click(revokeButton);

  const readOnlyAlert = (
    await screen.findByText("Read-only until billing is settled")
  ).closest<HTMLElement>('[data-slot="alert"]')!;
  expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");
  expect(statusCalls).toBe(2);

  expect(screen.queryByRole("button", { name: "Grant" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete custom role" })).toBeNull();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  const revokeButton = await screen.findByRole("button", { name: "Revoke" });
  expect(statusCalls).toBe(1);

  fireEvent.click(revokeButton);

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  await screen.findByText(USER, { exact: false });
  expect(statusCalls).toBe(2);

  resolveRevoke(new Response(null, { status: 402 }));
  await act(async () => {
    await revokePromise;
  });

  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Revoke" })).toBeTruthy();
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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  const revokeButton = await screen.findByRole("button", { name: "Revoke" });
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Create custom role" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Delete custom role" })).toBeTruthy();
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
  expect(screen.queryByRole("button", { name: "Revoke" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Delete custom role" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Unlink" })).toBeNull();

  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "cathedral" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByRole("button", { name: "Revoke" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Grant" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Create custom role" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Delete custom role" })).toBeTruthy();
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
  render(
    <StrictMode>
      <Shell />
    </StrictMode>,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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
  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findByRole("button", { name: "Create custom role" })).toBeTruthy();
  expect(screen.queryByText("Custom role limit reached")).toBeNull();
});

it("gives each list item flex flex-wrap items-center gap-2 across all four lists", async () => {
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
  const container = await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

  expect(await screen.findAllByText(USER, { exact: false })).toHaveLength(2);
  const listItems = container.querySelectorAll("li");
  expect(listItems.length).toBe(4);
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
              },
              {
                userId: emailed,
                personId: null,
                name: null,
                email: "second.user@example.test",
                phone: null,
                minor: false,
              },
              {
                userId: bare,
                personId: null,
                name: null,
                email: null,
                phone: null,
                minor: false,
              },
            ],
            false,
          ),
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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

  const container = await showUsers();
  fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
    target: { value: "parish" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Set" }));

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
    "This removes their authenticator app, passkeys and backup codes, and signs them out of the admin. They set up two-factor again the next time they sign in with an email code. You will not see a code.";
  const MESSAGES = {
    done: "Two-factor was reset. They have been signed out of the admin.",
    support: "Only Community Hub support can reset this person's two-factor. Contact support.",
    recovery:
      "You signed in with a backup code. Sign in again with your app or passkey to reset someone's two-factor.",
    cannot: "You can't reset this person's two-factor.",
    network: "Couldn't reset. Check your connection and try again.",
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
    resets?: (Response | "network")[];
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
        return Promise.resolve(json(200, usersListResponse(PEOPLE, false)));
      }
      if (path === "/v1/access/invitations/list") {
        return Promise.resolve(json(200, { invitations: [] }));
      }
      if (path === "/v1/access/second-factor/reset") {
        resets.push({ url, init, body });
        const answers = setup.resets ?? [new Response(null, { status: 204 })];
        const answer = answers[Math.min(resets.length - 1, answers.length - 1)];
        if (answer === "network" || answer === undefined) {
          return Promise.reject(new TypeError("network"));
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
    await showUsers();
    fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
      target: { value: "parish" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set" }));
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
    expect(screen.queryAllByRole("button", { name: "Revoke" })).toEqual([]);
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

  it("204: the dialog closes, focus returns to the row's action and a status says it is done", async () => {
    const { resets } = await open();
    const button = await confirmReset(STAFF);
    const status = await screen.findByText(MESSAGES.done);
    expect(status.closest('[role="status"]')).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    expect(resets.length).toBe(1);
  });

  const ANSWERS: [string, () => Response | "network", string][] = [
    ["409 support_required", () => json(409, { error: "support_required" }), MESSAGES.support],
    ["403 recovery_session", () => json(403, { error: "recovery_session" }), MESSAGES.recovery],
    ["403 with no body", () => new Response(null, { status: 403 }), MESSAGES.cannot],
    ["404", () => new Response(null, { status: 404 }), MESSAGES.cannot],
    ["422", () => json(422, { error: "self_reset" }), MESSAGES.cannot],
    ["500", () => new Response(null, { status: 500 }), MESSAGES.server],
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

  it("403 fresh_required: the check shows on the page, a passing code retries once, and 204 ends it", async () => {
    const { resets, codes } = await open({
      resets: [json(403, { error: "fresh_required" }), new Response(null, { status: 204 })],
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

  it("a signed-out answer returns to the sign-in prompt", async () => {
    await open({ resets: [new Response(null, { status: 401 })] });
    await confirmReset(STAFF);
    expect(await screen.findByText("Sign in required")).toBeTruthy();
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
    await showUsers();
    fireEvent.change(screen.getByRole("textbox", { name: "Community" }), {
      target: { value: "parish" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set" }));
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
    expect(screen.queryAllByRole("button", { name: "Revoke" })).toEqual([]);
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

  it("a signed-out answer returns to the sign-in prompt", async () => {
    await open({ issues: [new Response(null, { status: 401 })] });
    await issueTo(STAFF);
    expect(await screen.findByText("Sign in required")).toBeTruthy();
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
});
