import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommunityProvider, useCommunity } from "./community";
import { signOut } from "./sign-out";
import {
  installCommunitiesList,
  type ListedCommunity,
  type ListAnswer,
} from "./test-support/communities-list";

vi.mock("./sign-out", () => ({ signOut: vi.fn(async () => {}) }));

const COMMUNITY_KEY = "community-hub.community";
const TOKEN = "test-token-7";

const MARY: ListedCommunity = {
  id: "00000000-0000-4000-8000-0000000000a1",
  slug: "st-marys",
  label: "St Mary's Parish",
};
const CATHEDRAL: ListedCommunity = {
  id: "00000000-0000-4000-8000-0000000000b2",
  slug: "cathedral",
  label: "Cathedral Parish",
};

const EMPTY_TEXT =
  "Your account is not part of any community yet. Ask your community's administrator to invite you.";
const ERROR_TEXT = "We could not load your communities. Try again.";
const LOADING_TEXT = "Loading your communities…";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function capabilities(permissions: string[]): Response {
  const perms: Record<string, boolean> = {};
  for (const key of permissions) {
    perms[key] = true;
  }
  return json(200, {
    permissions: perms,
    entitlements: { "people.directory": true, "people.households": true },
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
  });
}

// The test's own fetch mock: every route but the list. It records the paths it is asked for.
function otherRoutes(
  handler?: (path: string, body: Record<string, unknown>) => Response | Promise<Response>,
) {
  const paths: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    paths.push(path);
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
      string,
      unknown
    >;
    return handler?.(path, body) ?? new Response(null, { status: 404 });
  });
  return { spy, paths };
}

// A promise of an answer that the test settles itself.
function controlled<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function showShell() {
  const { router, Shell } = await import("./shell");
  await router.navigate("/");
  const view = render(<Shell />);
  return { router, view };
}

function navNames(): string[] {
  const nav = screen.getByRole("navigation", { name: "Admin" });
  return within(nav)
    .queryAllByRole("link")
    .map((link) => link.textContent ?? "");
}

function Consumer() {
  const { slug, label, status, version, setSlug, select, reload, refresh } = useCommunity();
  return (
    <div>
      <span data-testid="slug">{slug || "no-slug"}</span>
      <span data-testid="label">{label || "no-label"}</span>
      <span data-testid="status">{status}</span>
      <span data-testid="version">{version}</span>
      <button type="button" onClick={() => setSlug("cathedral")}>
        Set Cathedral
      </button>
      <button type="button" onClick={() => setSlug("nowhere")}>
        Set Nowhere
      </button>
      <button type="button" onClick={() => select(CATHEDRAL.id)}>
        Select Cathedral
      </button>
      <button type="button" onClick={() => void reload()}>
        Reload
      </button>
      <button type="button" onClick={refresh}>
        Refresh
      </button>
    </div>
  );
}

function renderConsumer() {
  return render(
    <CommunityProvider>
      <Consumer />
    </CommunityProvider>,
  );
}

function text(id: string): string {
  return screen.getByTestId(id).textContent ?? "";
}

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.mocked(signOut).mockClear();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Community context and sessionStorage persistence", () => {
  it("reads the stored community id and updates it on a switch", async () => {
    sessionStorage.setItem(COMMUNITY_KEY, CATHEDRAL.id);
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);
    const { unmount } = renderConsumer();
    await list.settled();

    expect(text("slug")).toBe("cathedral");

    fireEvent.click(screen.getByRole("button", { name: "Set Cathedral" }));
    fireEvent.click(screen.getByRole("button", { name: "Select Cathedral" }));
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBe(CATHEDRAL.id);

    unmount();

    // A remount in the same session keeps the choice.
    renderConsumer();
    await list.settled();
    expect(text("slug")).toBe("cathedral");
  });

  it("increments version on every switch, even to the same community", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);
    renderConsumer();
    await list.settled();

    expect(text("version")).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "Set Cathedral" }));
    expect(text("version")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Set Cathedral" }));
    expect(text("version")).toBe("2");
  });

  it("selects by slug from the list only and ignores a slug that is not listed", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);
    renderConsumer();
    await list.settled();

    expect(text("slug")).toBe("st-marys");
    fireEvent.click(screen.getByRole("button", { name: "Set Nowhere" }));
    expect(text("slug")).toBe("st-marys");
    expect(text("version")).toBe("0");
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBeNull();
  });

  it("handles a throwing sessionStorage on initial read with no slug and no crash", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("storage access denied");
      },
      setItem: () => {
        throw new Error("storage access denied");
      },
      clear: () => {},
    });

    renderConsumer();

    expect(text("slug")).toBe("no-slug");
  });

  it("handles a throwing sessionStorage on write without crashing and preserves the in-memory choice", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => (key === "community-hub.access-token" ? TOKEN : null),
      setItem: () => {
        throw new Error("storage access denied");
      },
      clear: () => {},
    });

    renderConsumer();
    await list.settled();

    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", onError);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Set Cathedral" }));
    } finally {
      window.removeEventListener("error", onError);
    }
    expect(errors).toEqual([]);
    expect(text("slug")).toBe("cathedral");
  });

  it("makes no list call without a signed-in token", async () => {
    sessionStorage.removeItem("community-hub.access-token");
    const { spy } = otherRoutes();
    const list = installCommunitiesList([MARY]);
    renderConsumer();
    await list.settled();

    expect(list.calls).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    expect(text("slug")).toBe("no-slug");
    expect(text("status")).toBe("signed-out");
  });

  it("loads the list again when refresh is called after sign-in", async () => {
    sessionStorage.removeItem("community-hub.access-token");
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    renderConsumer();
    await list.settled();
    expect(list.calls).toHaveLength(0);

    sessionStorage.setItem("community-hub.access-token", TOKEN);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await list.settled();

    expect(list.calls).toHaveLength(1);
    expect(text("slug")).toBe("st-marys");
  });
});

describe("Community list call", () => {
  it("sends one POST with an empty body, the bearer token and no community slug", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    renderConsumer();
    await list.settled();

    expect(list.calls).toHaveLength(1);
    const call = list.calls[0]!;
    expect(call.url).toBe("https://au.api.example.test/v1/access/communities/list");
    expect(call.init?.method).toBe("POST");
    expect(call.init?.body).toBe("{}");
    const headers = call.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("renders in StrictMode with exactly one list call and one selected community", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);
    render(
      <StrictMode>
        <CommunityProvider>
          <Consumer />
        </CommunityProvider>
      </StrictMode>,
    );
    await list.settled();

    expect(list.calls).toHaveLength(1);
    expect(text("slug")).toBe("st-marys");
    expect(text("status")).toBe("ready");
  });

  it("b2 pin 29a: a failed answer that arrives after a newer answer does not raise the error state", async () => {
    otherRoutes();
    const list = installCommunitiesList([CATHEDRAL]);
    const first = controlled<Response>();
    list.queue.push(() => first.promise);
    renderConsumer();
    // The first call is still waiting. A second one starts and is answered with the default list.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await act(async () => {});
    expect(text("slug")).toBe("cathedral");
    expect(text("status")).toBe("ready");

    // The first call now fails (a 500 with a JSON body that looks like a list). Only the check right
    // after the call itself stops it: there is no body to read, and no later check is reached.
    await act(async () => {
      first.resolve(json(500, { communities: [MARY] }));
    });
    await list.settled();

    expect(list.calls).toHaveLength(2);
    expect(text("status")).toBe("ready");
    expect(text("slug")).toBe("cathedral");
    expect(signOut).not.toHaveBeenCalled();
  });

  it("b2 pin 29b: a list body that is read after a newer answer is ignored", async () => {
    otherRoutes();
    const list = installCommunitiesList([CATHEDRAL]);
    const body = controlled<unknown>();
    list.queue.push(
      () =>
        ({
          status: 200,
          json: () => body.promise,
        }) as unknown as ListAnswer,
    );
    renderConsumer();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await act(async () => {});
    expect(text("slug")).toBe("cathedral");

    await act(async () => {
      body.resolve({ communities: [MARY] });
    });
    await list.settled();

    expect(list.calls).toHaveLength(2);
    expect(text("slug")).toBe("cathedral");
  });

  it("b2 pin 29c: a body that cannot be read after a newer answer does not raise the error state", async () => {
    otherRoutes();
    const list = installCommunitiesList([CATHEDRAL]);
    const body = controlled<unknown>();
    list.queue.push(
      () =>
        ({
          status: 200,
          json: () => body.promise,
        }) as unknown as ListAnswer,
    );
    renderConsumer();
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await act(async () => {});
    expect(text("status")).toBe("ready");

    await act(async () => {
      // `json()` rejects for the first call, long after the second one answered.
      void body.promise.catch(() => {});
      body.resolve(Promise.reject(new Error("not json")));
    });
    await list.settled();

    expect(text("status")).toBe("ready");
    expect(text("slug")).toBe("cathedral");
  });

  it("b2 pin 29d: a 401 that arrives after a newer answer does not sign out", async () => {
    otherRoutes();
    sessionStorage.setItem("community-hub.access-token", "pin29d-" + "token");
    const list = installCommunitiesList([CATHEDRAL]);
    const first = controlled<Response>();
    list.queue.push(() => first.promise);
    renderConsumer();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await act(async () => {});

    await act(async () => {
      first.resolve(json(401, {}));
    });
    await list.settled();

    expect(signOut).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("community-hub.access-token")).toBe("pin29d-" + "token");
    expect(text("status")).toBe("ready");
  });
});

describe("Admin shell and the user's communities", () => {
  it("shows the loading state, calls no community route and renders no screen while the list is loading", async () => {
    const { paths } = otherRoutes();
    const list = installCommunitiesList([MARY]);
    const pending = controlled<Response>();
    list.queue.push(() => pending.promise);

    await showShell();

    expect(screen.getByText(LOADING_TEXT)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Dashboard" })).toBeNull();
    expect(navNames()).toEqual([]);
    expect(paths).toEqual([]);
    expect(list.calls).toHaveLength(1);

    await act(async () => {
      pending.resolve(json(200, { communities: [MARY] }));
    });
    await list.settled();

    expect(screen.queryByText(LOADING_TEXT)).toBeNull();
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    expect(paths).toContain("/v1/access/capabilities");
  });

  it("b2 pin 31: with no community it shows the message and Sign out, no nav items and calls no community route", async () => {
    const { paths } = otherRoutes();
    const list = installCommunitiesList([]);

    await showShell();
    await list.settled();

    expect(screen.getByText(EMPTY_TEXT)).toBeTruthy();
    expect(navNames()).toEqual([]);
    expect(paths).toEqual([]);
    expect(list.calls).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: "Dashboard" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    await act(async () => {});
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("with one community it is selected, has no switcher and its name is at the bottom of the sidebar", async () => {
    const { paths } = otherRoutes((path) =>
      path === "/v1/access/capabilities" ? capabilities([]) : new Response(null, { status: 404 }),
    );
    const list = installCommunitiesList([MARY]);

    await showShell();
    await list.settled();

    expect(paths).toContain("/v1/access/capabilities");
    expect(screen.queryByRole("button", { name: /St Mary's Parish/ })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Admin" });
    const name = nav.querySelector('[data-slot="community-name"]');
    expect(name?.textContent).toBe("Current community: St Mary's Parish");
    expect(nav.lastElementChild).toBe(name);
  });

  it("uses the slug of the selected community in the community routes", async () => {
    const bodies: Record<string, unknown>[] = [];
    otherRoutes((path, body) => {
      if (path === "/v1/access/capabilities") {
        bodies.push(body);
        return capabilities([]);
      }
      return new Response(null, { status: 404 });
    });
    const list = installCommunitiesList([MARY]);

    await showShell();
    await list.settled();

    expect(bodies).toEqual([{ communitySlug: "st-marys" }]);
  });

  it("with several communities the stored id is used and the switcher is in the sidebar and the drawer", async () => {
    sessionStorage.setItem(COMMUNITY_KEY, CATHEDRAL.id);
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    await showShell();
    await list.settled();

    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(within(nav).getByRole("button", { name: /Cathedral Parish/ })).toBeTruthy();
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toBe(
      "Current community: Cathedral Parish",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const dialog = await screen.findByRole("dialog", { name: "Menu" });
    expect(within(dialog).getByRole("button", { name: /Cathedral Parish/ })).toBeTruthy();
    expect(dialog.querySelector('[data-slot="community-name"]')?.textContent).toBe(
      "Current community: Cathedral Parish",
    );
  });

  it("b2 pin 30: a stored id that is not in the list is not used", async () => {
    sessionStorage.setItem(COMMUNITY_KEY, "00000000-0000-4000-8000-0000000000ff");
    const bodies: Record<string, unknown>[] = [];
    otherRoutes((path, body) => {
      bodies.push(body);
      return path === "/v1/access/capabilities"
        ? capabilities([])
        : new Response(null, { status: 404 });
    });
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    await showShell();
    await list.settled();

    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((body) => body.communitySlug === "st-marys")).toBe(true);
    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toBe(
      "Current community: St Mary's Parish",
    );
  });

  it("a slug stored before this chunk is not an id in the list, so the first community is chosen", async () => {
    sessionStorage.setItem(COMMUNITY_KEY, "cathedral");
    const bodies: Record<string, unknown>[] = [];
    otherRoutes((path, body) => {
      bodies.push(body);
      return capabilities([]);
    });
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    await showShell();
    await list.settled();

    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.every((body) => body.communitySlug === "st-marys")).toBe(true);
  });

  it("a role with no permissions has its community listed and selected and no entitled nav item", async () => {
    otherRoutes((path) =>
      path === "/v1/access/capabilities" ? capabilities([]) : new Response(null, { status: 404 }),
    );
    const list = installCommunitiesList([MARY]);

    await showShell();
    await list.settled();

    const names = navNames();
    expect(names).toContain("Dashboard");
    for (const hidden of ["All Contacts", "Groups", "Family Records", "Mass Times", "Bulletins"]) {
      expect(names).not.toContain(hidden);
    }
    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toContain(
      "St Mary's Parish",
    );
  });

  it("b2 pin 32: switching stores the id and returns to the Dashboard", async () => {
    otherRoutes((path) =>
      path === "/v1/access/capabilities" ? capabilities([]) : new Response(null, { status: 404 }),
    );
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    const { router } = await showShell();
    await list.settled();
    await act(async () => {
      await router.navigate("/settings/users");
    });
    expect(router.state.location.pathname).toBe("/settings/users");

    const nav = screen.getByRole("navigation", { name: "Admin" });
    await act(async () => {
      fireEvent.click(within(nav).getByRole("button", { name: /St Mary's Parish/ }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Cathedral Parish" }));
    });

    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBe(CATHEDRAL.id);
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toContain(
      "Cathedral Parish",
    );
  });

  it("b2 pin 29: a response from the previous community that arrives after a switch is ignored", async () => {
    const maryAccess = controlled<Response>();
    otherRoutes((path, body) => {
      if (path === "/v1/access/capabilities") {
        return body.communitySlug === "st-marys" ? maryAccess.promise : capabilities([]);
      }
      return new Response(null, { status: 404 });
    });
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    await showShell();
    await list.settled();
    expect(navNames()).not.toContain("All Contacts");

    const nav = screen.getByRole("navigation", { name: "Admin" });
    await act(async () => {
      fireEvent.click(within(nav).getByRole("button", { name: /St Mary's Parish/ }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Cathedral Parish" }));
    });

    // The answer for the community that was left arrives last and grants the people screens.
    await act(async () => {
      maryAccess.resolve(capabilities(["people.view"]));
    });

    expect(navNames()).not.toContain("All Contacts");
  });

  it("shows the error state when the list call fails, Try again calls it exactly once more", async () => {
    const { paths } = otherRoutes();
    const list = installCommunitiesList([MARY]);
    list.queue.push(() => json(500, { error: "database_down" }));

    await showShell();
    await list.settled();

    expect(screen.getByText(ERROR_TEXT)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(navNames()).toEqual([]);
    expect(list.calls).toHaveLength(1);
    expect(paths).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await list.settled();

    expect(list.calls).toHaveLength(2);
    expect(screen.queryByText(ERROR_TEXT)).toBeNull();
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
  });

  it("a3 b1: when Try again fails again, focus returns to the Try again button", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    const retry = controlled<Response>();
    list.queue.push(() => json(500, { error: "database_down" }));
    list.queue.push(() => retry.promise);

    await showShell();
    await list.settled();

    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    await act(async () => {});
    expect(screen.getByText(LOADING_TEXT)).toBeTruthy();

    await act(async () => {
      retry.resolve(json(500, { error: "database_down" }));
    });
    await list.settled();

    expect(screen.getByText(ERROR_TEXT)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again" }));
  });

  it("a3 b1: when Try again succeeds, focus moves to the screen title like a route change", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    const retry = controlled<Response>();
    list.queue.push(() => json(500, { error: "database_down" }));
    list.queue.push(() => retry.promise);

    const { view } = await showShell();
    await list.settled();

    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    await act(async () => {});

    await act(async () => {
      retry.resolve(json(200, { communities: [MARY] }));
    });
    await list.settled();

    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    const topBarTitle = view.container.querySelector("header h1");
    expect(topBarTitle).toBeTruthy();
    expect(document.activeElement).toBe(topBarTitle);
  });

  it("a3 b1: when Try again finds no community, focus moves to the screen title", async () => {
    otherRoutes();
    const list = installCommunitiesList([]);
    const retry = controlled<Response>();
    list.queue.push(() => json(500, { error: "database_down" }));
    list.queue.push(() => retry.promise);

    const { view } = await showShell();
    await list.settled();

    const button = screen.getByRole("button", { name: "Try again" });
    button.focus();
    fireEvent.click(button);
    await act(async () => {});

    await act(async () => {
      retry.resolve(json(200, { communities: [] }));
    });
    await list.settled();

    expect(screen.getByText(EMPTY_TEXT)).toBeTruthy();
    expect(document.activeElement).toBe(view.container.querySelector("header h1"));
  });

  it("a3 b2: the loading text has the status role while the list call is pending", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    const pending = controlled<Response>();
    list.queue.push(() => pending.promise);

    await showShell();

    expect(screen.getByRole("status").textContent).toBe(LOADING_TEXT);

    await act(async () => {
      pending.resolve(json(200, { communities: [MARY] }));
    });
    await list.settled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("a3 b3: choosing a community in the drawer closes the drawer and shows the Dashboard", async () => {
    otherRoutes((path) =>
      path === "/v1/access/capabilities" ? capabilities([]) : new Response(null, { status: 404 }),
    );
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    const { router } = await showShell();
    await list.settled();
    await act(async () => {
      await router.navigate("/settings/users");
    });

    fireEvent.click(screen.getByRole("button", { name: "Open menu" }));
    const dialog = await screen.findByRole("dialog", { name: "Menu" });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: /St Mary's Parish/ }));
    });
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Cathedral Parish" }));
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull();
    });
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: "Dashboard" })).toBeTruthy();
    expect(sessionStorage.getItem(COMMUNITY_KEY)).toBe(CATHEDRAL.id);
  });

  it("treats a non-200 answer as an error even when its JSON body looks like a list", async () => {
    const { paths } = otherRoutes();
    const list = installCommunitiesList([MARY]);
    list.queue.push(() => json(403, { communities: [MARY] }));

    await showShell();
    await list.settled();

    expect(screen.getByText(ERROR_TEXT)).toBeTruthy();
    expect(paths).toEqual([]);
  });

  it("shows the error state for a 200 body that is not a list, not JSON, or a refused request", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    list.queue.push(() => json(200, { communities: [{ id: 7, slug: "x", label: "X" }] }));
    list.queue.push(() => new Response("not json", { status: 200 }));
    list.queue.push(() => Promise.reject(new TypeError("network down")));

    await showShell();
    await list.settled();
    expect(screen.getByText(ERROR_TEXT)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await list.settled();
    expect(screen.getByText(ERROR_TEXT)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await list.settled();
    expect(screen.getByText(ERROR_TEXT)).toBeTruthy();
    expect(list.calls).toHaveLength(3);
  });

  it("ends the session on a 401: the person is sent to sign in with the notice, and no sign-out call is made", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);
    list.queue.push(() => json(401, {}));
    sessionStorage.setItem("community-hub.signout-handle", "handle-" + "1");

    const { router } = await showShell();
    await list.settled();

    expect(signOut).not.toHaveBeenCalled();
    expect(list.calls).toHaveLength(1);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    expect(router.state.location.search).toBe("?signout=ended");
    expect(screen.getByText("Your session ended. Sign in again to carry on.")).toBeTruthy();
    expect(sessionStorage.getItem("community-hub.access-token")).toBeNull();
    expect(sessionStorage.getItem("community-hub.signout-handle")).toBeNull();
    expect(sessionStorage.getItem("community-hub.return-path")).toBe("/");
  });

  it("has no text field for the community", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY, CATHEDRAL]);

    await showShell();
    await list.settled();

    expect(screen.queryByRole("textbox", { name: "Community" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Set" })).toBeNull();
  });

  it("keeps the community name across a route change within the shell", async () => {
    otherRoutes();
    const list = installCommunitiesList([MARY]);

    const { router } = await showShell();
    await list.settled();
    await act(async () => {
      await router.navigate("/settings/users");
    });

    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toContain(
      "St Mary's Parish",
    );
    expect(list.calls).toHaveLength(1);
  });
});
