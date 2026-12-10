import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router, Shell } from "./shell";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

const ACCESS_KEY = "community-hub.access-token";
const HANDLE_KEY = "community-hub.signout-handle";
const COMMUNITY_KEY = "community-hub.community";
const TOKEN = "admin-token-" + "1";
const HANDLE = "signout-handle-" + "1";
const EMAIL = "ada@example.test";

function resultIds(
  results: axe.AxeResults,
  bucket: "passes" | "violations" | "incomplete" | "inapplicable",
): string[] {
  return results[bucket].map((entry) => entry.id);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, val: string) => {
      store.set(key, String(val));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
}

type FetchHandler = (body: unknown, headers: Headers) => Response | Promise<Response>;

function installApi(handlers: Record<string, FetchHandler>) {
  const calls: { path: string; body: unknown; headers: Headers }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const headers = new Headers(init?.headers);
    const body: unknown =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ path, body, headers });

    if (path === "/v1/access/capabilities") {
      return json(200, {
        permissions: {},
        entitlements: {},
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        userId: null,
        suspended: false,
      });
    }
    if (path === "/v1/billing/status") {
      return json(200, {
        state: "ok",
        trial_end: null,
        grace_until: null,
        canView: true,
        canManage: true,
      });
    }
    const handler = handlers[path];
    if (handler !== undefined) {
      return handler(body, headers);
    }
    return new Response(null, { status: 404 });
  });
  installCommunitiesList(["parish"]);
  return calls;
}

function signInTokens(): void {
  sessionStorage.setItem(ACCESS_KEY, TOKEN);
  sessionStorage.setItem(HANDLE_KEY, HANDLE);
  sessionStorage.setItem(COMMUNITY_KEY, "parish");
}

function stubLocationAssign() {
  const location = window.location;
  const assignMock = vi.fn((url: string) => {
    void router.navigate(url);
  });
  vi.stubGlobal("location", {
    ancestorOrigins: location.ancestorOrigins,
    href: location.href,
    origin: location.origin,
    protocol: location.protocol,
    host: location.host,
    hostname: location.hostname,
    port: location.port,
    pathname: location.pathname,
    search: location.search,
    hash: location.hash,
    assign: assignMock,
    replace: location.replace.bind(location),
    reload: location.reload.bind(location),
  });
  return assignMock;
}

describe("Account menu and Profile Settings", () => {
  beforeEach(async () => {
    vi.stubGlobal("localStorage", createStorage());
    sessionStorage.clear();
    delete document.documentElement.dataset.theme;
    await router.navigate("/");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("the menu header shows the name, 'No name set' when there is none, and the email; it shows a skeleton while loading", async () => {
    const pending = deferred<Response>();
    signInTokens();
    installApi({
      "/v1/account/profile/read": () => pending.promise,
    });

    render(<Shell />);
    await communitiesLoaded();

    // While loading, opening Account shows a skeleton line in the menu header and the menu items.
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const loadingMenu = await screen.findByRole("menu");
    expect(loadingMenu.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    expect(within(loadingMenu).getByRole("menuitem", { name: "Profile Settings" })).toBeTruthy();
    expect(within(loadingMenu).getByRole("menuitem", { name: "Sign out" })).toBeTruthy();

    await act(async () => {
      pending.resolve(json(200, { name: "Ada Person", email: EMAIL }));
    });

    await waitFor(() => {
      expect(loadingMenu.querySelector('[data-slot="skeleton"]')).toBeNull();
    });
    expect(within(loadingMenu).getByText("Ada Person")).toBeTruthy();
    expect(within(loadingMenu).getByText(EMAIL)).toBeTruthy();

    // Empty / null name falls back to "No name set".
    cleanup();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: null, email: EMAIL }),
    });
    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const noNameMenu = await screen.findByRole("menu");
    expect(await within(noNameMenu).findByText("No name set")).toBeTruthy();
    expect(within(noNameMenu).getByText(EMAIL)).toBeTruthy();

    // Empty string name also falls back to "No name set".
    cleanup();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "", email: EMAIL }),
    });
    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const emptyNameMenu = await screen.findByRole("menu");
    expect(await within(emptyNameMenu).findByText("No name set")).toBeTruthy();
    expect(within(emptyNameMenu).getByText(EMAIL)).toBeTruthy();
  });

  it("on profile/read failure, the menu shows only the items with no header or skeleton", async () => {
    signInTokens();
    installApi({
      "/v1/account/profile/read": () => new Response(null, { status: 500 }),
    });

    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const menu = await screen.findByRole("menu");
    expect(menu.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(within(menu).queryByText("No name set")).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Profile Settings" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Sign out" })).toBeTruthy();
    expect(within(menu).getAllByRole("separator")).toHaveLength(1);
  });

  it("Profile Settings navigates to the screen and focuses the screen title on arrival", async () => {
    signInTokens();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada Person", email: EMAIL }),
    });

    const { container } = render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const profileLink = await screen.findByRole("menuitem", { name: "Profile Settings" });
    fireEvent.click(profileLink);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/profile");
    });

    const h1 = container.querySelector("header h1");
    expect(h1?.textContent).toBe("Profile Settings");
    expect(document.title).toBe("Profile Settings · Community Hub");
    expect(document.activeElement).toBe(h1);

    expect(await screen.findByRole("heading", { level: 2, name: "Your name" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Sign-in email" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Sign out of all devices" })).toBeTruthy();
    expect(
      screen.getByText("Your name is the same in every organisation you belong to."),
    ).toBeTruthy();
    expect(screen.getByText(EMAIL)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Change email" })).toBeNull();

    const securityLink = screen.getByRole("link", {
      name: "Manage your second factors on the Security screen",
    });
    expect(securityLink.getAttribute("href")).toBe("/settings/security");
  });

  it("shows skeleton while loading Profile Settings and Retry on failed load", async () => {
    signInTokens();
    let attempt = 0;
    const pending = deferred<Response>();
    installApi({
      "/v1/account/profile/read": () => {
        attempt += 1;
        if (attempt === 1) {
          // Shell header read succeeds immediately.
          return json(200, { name: "Ada Person", email: EMAIL });
        }
        if (attempt === 2) {
          return pending.promise;
        }
        return json(200, { name: "Ada Person", email: EMAIL });
      },
    });

    await router.navigate("/profile");
    const { container } = render(<Shell />);
    await communitiesLoaded();

    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();

    await act(async () => {
      pending.resolve(new Response(null, { status: 500 }));
    });

    expect(await screen.findByText("Could not load. Try again.")).toBeTruthy();
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    expect(await screen.findByRole("textbox", { name: "Name" })).toBeTruthy();
  });

  it("saving the name shows 'Saved.', moves focus to it, and updates the header", async () => {
    signInTokens();
    let storedName: string | null = null;
    const calls = installApi({
      "/v1/account/profile/read": () => json(200, { name: storedName, email: EMAIL }),
      "/v1/account/profile/update": (body) => {
        const next = (body as { name: string }).name;
        storedName = next;
        return json(200, { name: next });
      },
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    const input = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    expect(input.value).toBe("");

    fireEvent.change(input, { target: { value: "  Grace Hopper  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    const savedStatus = await screen.findByRole("status");
    expect(savedStatus.textContent).toBe("Saved.");
    expect(document.activeElement).toBe(savedStatus);
    expect(input.value).toBe("Grace Hopper");

    const updateCalls = calls.filter((c) => c.path === "/v1/account/profile/update");
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]?.body).toEqual({ name: "Grace Hopper" });

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const menu = await screen.findByRole("menu");
    expect(await within(menu).findByText("Grace Hopper")).toBeTruthy();
  });

  it("an empty name and a 256-code-point name show the field errors without submitting, while 255 4-byte emoji succeed", async () => {
    signInTokens();
    const calls = installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
      "/v1/account/profile/update": (body) => json(200, { name: (body as { name: string }).name }),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    const input = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    const save = screen.getByRole("button", { name: "Save" });

    // Empty / whitespace-only name
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.click(save);
    expect(await screen.findByText("Enter your name")).toBeTruthy();
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(calls.filter((c) => c.path === "/v1/account/profile/update")).toHaveLength(0);

    // 256 ASCII code points
    fireEvent.change(input, { target: { value: "a".repeat(256) } });
    fireEvent.click(save);
    expect(await screen.findByText("Name must be 255 characters or fewer")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/account/profile/update")).toHaveLength(0);

    // 256 4-byte emoji code points
    fireEvent.change(input, { target: { value: "😀".repeat(256) } });
    fireEvent.click(save);
    expect(await screen.findByText("Name must be 255 characters or fewer")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/account/profile/update")).toHaveLength(0);

    // Control character is refused without submitting.
    fireEvent.change(input, { target: { value: "Ada\u0007Person" } });
    fireEvent.click(save);
    expect(await screen.findByText("Enter a valid name")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/account/profile/update")).toHaveLength(0);

    // 255 4-byte emoji code points are accepted
    const emoji255 = "😀".repeat(255);
    fireEvent.change(input, { target: { value: emoji255 } });
    fireEvent.click(save);
    expect(await screen.findByText("Saved.")).toBeTruthy();
    expect(calls.filter((c) => c.path === "/v1/account/profile/update")).toHaveLength(1);
  });

  it("shows Sign in required when signed out or on 401", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("unexpected fetch");
    });

    await router.navigate("/profile");
    render(<Shell />);
    expect(await screen.findByText("Sign in required")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in" }).getAttribute("href")).toBe("/sign-in");
    expect(fetchSpy).not.toHaveBeenCalled();

    cleanup();
    vi.restoreAllMocks();
    signInTokens();
    installApi({
      "/v1/account/profile/read": () => new Response(null, { status: 401 }),
    });
    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();
    expect(await screen.findByText("Sign in required")).toBeTruthy();
  });

  it("keeps the dialog open with error and keeps tokens on network failure during end-all", async () => {
    signInTokens();
    const assignMock = stubLocationAssign();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
      "/v1/account/sessions/end-all": () => Promise.reject(new Error("network down")),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out of all devices" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign out of all devices?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out everywhere" }));

    expect(
      await within(dialog).findByText("We couldn't sign you out everywhere. Try again."),
    ).toBeTruthy();
    expect(assignMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ACCESS_KEY)).toBe(TOKEN);
    expect(sessionStorage.getItem(HANDLE_KEY)).toBe(HANDLE);
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBe("parish");
  });

  it("keeps typed name and shows generic error when name save returns 500", async () => {
    signInTokens();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
      "/v1/account/profile/update": () => new Response(null, { status: 500 }),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    const input = (await screen.findByRole("textbox", { name: "Name" })) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Ada Lovelace" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("Something went wrong. Try again.")).toBeTruthy();
    expect(input.value).toBe("Ada Lovelace");
  });

  it("Sign out of all devices opens the ConfirmDialog, and Cancel keeps the session", async () => {
    signInTokens();
    const calls = installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    const trigger = await screen.findByRole("button", { name: "Sign out of all devices" });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog", { name: "Sign out of all devices?" });
    expect(within(dialog).getByText("You'll need to sign in again here too.")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Sign out everywhere" })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(calls.filter((c) => c.path === "/v1/account/sessions/end-all")).toHaveLength(0);
    expect(sessionStorage.getItem(ACCESS_KEY)).toBe(TOKEN);
    expect(sessionStorage.getItem(HANDLE_KEY)).toBe(HANDLE);
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBe("parish");
  });

  it("confirming calls end-all, clears the tokens and lands on /sign-in with the notice", async () => {
    signInTokens();
    const assignMock = stubLocationAssign();
    const calls = installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
      "/v1/account/sessions/end-all": () => new Response(null, { status: 204 }),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out of all devices" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign out of all devices?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out everywhere" }));

    await waitFor(() => {
      expect(assignMock).toHaveBeenCalledWith("/sign-in?signout=everywhere");
    });

    const endAllCalls = calls.filter((c) => c.path === "/v1/account/sessions/end-all");
    expect(endAllCalls).toHaveLength(1);
    expect(endAllCalls[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(sessionStorage.getItem(ACCESS_KEY)).toBeNull();
    expect(sessionStorage.getItem(HANDLE_KEY)).toBeNull();
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBeNull();
    expect(await screen.findByText("You've been signed out on every device.")).toBeTruthy();
  });

  it("a 5xx keeps the dialog open with the error message and keeps the tokens", async () => {
    signInTokens();
    const assignMock = stubLocationAssign();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
      "/v1/account/sessions/end-all": () => new Response(null, { status: 500 }),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out of all devices" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign out of all devices?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out everywhere" }));

    expect(
      await within(dialog).findByText("We couldn't sign you out everywhere. Try again."),
    ).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Sign out of all devices?" })).toBeTruthy();
    expect(assignMock).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(ACCESS_KEY)).toBe(TOKEN);
    expect(sessionStorage.getItem(HANDLE_KEY)).toBe(HANDLE);
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBe("parish");
  });

  it("a 401 counts as done", async () => {
    signInTokens();
    const assignMock = stubLocationAssign();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada", email: EMAIL }),
      "/v1/account/sessions/end-all": () => new Response(null, { status: 401 }),
    });

    await router.navigate("/profile");
    render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(await screen.findByRole("button", { name: "Sign out of all devices" }));
    const dialog = await screen.findByRole("dialog", { name: "Sign out of all devices?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out everywhere" }));

    await waitFor(() => {
      expect(assignMock).toHaveBeenCalledWith("/sign-in?signout=everywhere");
    });
    expect(sessionStorage.getItem(ACCESS_KEY)).toBeNull();
    expect(sessionStorage.getItem(HANDLE_KEY)).toBeNull();
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBeNull();
    expect(await screen.findByText("You've been signed out on every device.")).toBeTruthy();
  });

  it("passes axe on the Profile Settings screen and ConfirmDialog in light and dark modes", async () => {
    signInTokens();
    installApi({
      "/v1/account/profile/read": () => json(200, { name: "Ada Person", email: EMAIL }),
    });

    await router.navigate("/profile");
    const { container } = render(<Shell />);
    await communitiesLoaded();
    await screen.findByRole("textbox", { name: "Name" });

    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const results = await axe.run(container, {
        rules: { "color-contrast": { enabled: false } },
      });
      expect(resultIds(results, "violations"), `screen ${theme}`).toEqual([]);
    }

    fireEvent.click(screen.getByRole("button", { name: "Sign out of all devices" }));
    await screen.findByRole("dialog", { name: "Sign out of all devices?" });

    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const results = await axe.run(document.body, {
        rules: { "color-contrast": { enabled: false } },
      });
      expect(resultIds(results, "violations"), `dialog ${theme}`).toEqual([]);
    }
  });
});
