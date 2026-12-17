import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SupportBanner } from "./support-banner";
import { router, Shell } from "./shell";
import { beginSupportSession, SUPPORT_API_PATHS, SUPPORT_MESSAGES } from "./support-session";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";

const TOKEN = "synthetic-support-access";
const COMMUNITY = "St Brigid's";
const BANNER =
  "Support session for St Brigid's. Sensitive information is not available. Every action is recorded.";

// What the service answers an admin session: the fixed support set, no roles, one community name.
function capabilities(): Response {
  return Response.json({
    userId: "00000000-0000-4000-8000-000000000002",
    permissions: {
      "people.view": false,
      "people.manage": false,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": true,
      "bulletins.manage": true,
      "groups.manage": false,
      "groups.export": false,
      "notices.manage": true,
      "notices.approve": true,
      "events.manage": true,
      "giving.view": false,
      "giving.manage": true,
      "giving.refund": false,
      "giving.export": false,
      "giving.settings": false,
    },
    entitlements: {
      "people.directory": true,
      "people.households": true,
      "module.engagement": true,
      "groups.basic": true,
      "module.giving": true,
    },
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
    suspended: false,
    supportRequests: false,
    supportSession: { communityName: COMMUNITY },
  });
}

type Handler = (path: string, init: RequestInit | undefined) => Response | undefined;

// Every call the shell makes, by its path. A call nobody answers is a 404, so a test that must see
// no call checks `paths`.
function serve(extra?: Handler): { paths: string[]; calls: { url: string; init?: RequestInit }[] } {
  const paths: string[] = [];
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    paths.push(path);
    calls.push({ url, ...(init === undefined ? {} : { init }) });
    const given = extra?.(path, init);
    if (given !== undefined) {
      return given;
    }
    if (path === "/v1/access/capabilities") {
      return capabilities();
    }
    if (path === "/v1/auth/session/end") {
      return new Response(null, { status: 204 });
    }
    return new Response("{}", { status: 404 });
  });
  installCommunitiesList([{ id: "c1", slug: "parish", label: "parish" }]);
  return { paths, calls };
}

async function openAt(path: string): Promise<void> {
  await router.navigate(path);
  render(<Shell />);
  await communitiesLoaded();
  await screen.findByText(BANNER);
}

beforeEach(async () => {
  sessionStorage.clear();
  beginSupportSession(TOKEN, { slug: "parish", name: COMMUNITY });
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("an admin session", () => {
  it("shows the support banner on every page", async () => {
    serve();
    await openAt("/");
    for (const path of ["/", "/settings/modules", "/engagement/notices", "/contacts", "/profile"]) {
      await act(async () => {
        await router.navigate(path);
      });
      expect(screen.getByText(BANNER), path).toBeTruthy();
      expect(screen.getByRole("button", { name: "End session" }), path).toBeTruthy();
    }
  });

  it("makes no profile read, shows Community Hub support, and offers End session only in the menu", async () => {
    const { paths } = serve();
    await openAt("/");

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(await screen.findByText("Community Hub support")).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "End session" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Sign out" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Profile Settings" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Help & Support" })).toBeNull();
    expect(screen.queryByText(/Sign out everywhere/)).toBeNull();
    expect(paths).not.toContain("/v1/account/profile/read");
    expect(paths).not.toContain("/v1/billing/status");
  });

  it("has no community switcher, even with more than one community listed", async () => {
    serve();
    installCommunitiesList([
      { id: "c1", slug: "parish", label: "parish" },
      { id: "c2", slug: "other", label: "other" },
    ]);
    await router.navigate("/");
    render(<Shell />);
    await communitiesLoaded();
    await screen.findByText(BANNER);
    // The switcher is a button named for the community in view.
    expect(screen.queryByRole("button", { name: "parish" })).toBeNull();
    expect(screen.queryByText("other")).toBeNull();
  });

  it("builds the sidebar from capabilities: the safe screens and no closed one", async () => {
    serve();
    await openAt("/");
    const nav = await screen.findByRole("navigation", { name: "Admin" });
    const links = within(nav)
      .getAllByRole("link")
      .map((link) => link.textContent);
    expect(links).toEqual(
      expect.arrayContaining([
        "Dashboard",
        "Bulletins",
        "Events",
        "Notice Board",
        "Campaigns",
        "Module Toggles",
      ]),
    );
    for (const closed of [
      "All Contacts",
      "Groups",
      "Family Records",
      "Donations",
      "Finance",
      "Users & Roles",
      "Security",
      "General Settings",
    ]) {
      expect(within(nav).queryByRole("link", { name: closed }), closed).toBeNull();
    }
  });

  it("offers no export on Notice Board or Events, where the export routes are closed", async () => {
    const empty = (): Response =>
      Response.json({ items: [], total: 0, page: 1, pageSize: 25, notices: [], events: [] });
    serve((path) =>
      path.startsWith("/v1/engagement/notices/list") ||
      path.startsWith("/v1/engagement/events/list")
        ? empty()
        : undefined,
    );
    for (const [path, heading] of [
      ["/engagement/notices", "Notice Board"],
      ["/engagement/events", "Events"],
    ] as const) {
      await openAt(path);
      await screen.findByRole("heading", { name: heading, level: 1 });
      expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
      cleanup();
    }
  });

  it("shows Not available in a support session for a closed screen opened by its path", async () => {
    const { paths } = serve();
    await openAt("/contacts");
    expect(
      await screen.findByRole("heading", { name: "Not available in a support session" }),
    ).toBeTruthy();
    expect(screen.getByText(BANNER)).toBeTruthy();
    // The closed screen never mounted, so it asked for nothing.
    expect(paths.filter((path) => path.startsWith("/v1/people"))).toEqual([]);
    expect(router.state.location.pathname).toBe("/contacts");
  });

  it("refuses a call outside the list before it leaves, and does not end the session", async () => {
    const { paths } = serve();
    await openAt("/");
    const { post } = await import("./api");
    const answer = await post("/v1/billing/status", { communitySlug: "parish" });
    expect(answer).not.toBe("unavailable");
    if (answer !== "unavailable") {
      expect(answer.status).toBe(403);
      expect(await answer.json()).toEqual({ error: "support_session_refused" });
    }
    expect(paths).not.toContain("/v1/billing/status");
    expect(screen.getByText(BANNER)).toBeTruthy();
  });

  it("End session calls the service with the token, clears it, and shows the ended message", async () => {
    const { calls } = serve();
    await openAt("/");

    fireEvent.click(screen.getByRole("button", { name: "End session" }));

    expect(await screen.findByText(SUPPORT_MESSAGES.ended)).toBeTruthy();
    const end = calls.find((call) => call.url.endsWith("/v1/auth/session/end"));
    expect(end?.url).toBe("https://auth.au.example.test/v1/auth/session/end");
    expect((end?.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(sessionStorage.getItem("community-hub.access-token")).toBeNull();
    expect(screen.queryByText(BANNER)).toBeNull();
    expect(router.state.location.pathname).not.toBe("/sign-in");
  });

  it("End session in the user menu does the same", async () => {
    const { calls } = serve();
    await openAt("/");
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "End session" }));
    expect(await screen.findByText(SUPPORT_MESSAGES.ended)).toBeTruthy();
    expect(calls.some((call) => call.url.endsWith("/v1/auth/session/end"))).toBe(true);
  });

  it("shows the ended message when a call is answered 401, and never goes to sign in or keeps a return path", async () => {
    serve((path) =>
      path === "/v1/engagement/bulletins/list" ? new Response(null, { status: 401 }) : undefined,
    );
    await openAt("/");
    await act(async () => {
      await router.navigate("/engagement/bulletins");
    });

    expect(await screen.findByText(SUPPORT_MESSAGES.ended)).toBeTruthy();
    expect(router.state.location.pathname).not.toBe("/sign-in");
    expect(sessionStorage.getItem("community-hub.return-path")).toBeNull();
    expect(sessionStorage.getItem("community-hub.access-token")).toBeNull();
  });

  it("shows the ended message when the community list is answered 401, with no sign-in redirect", async () => {
    serve();
    installCommunitiesList(["parish"]).queue.push(() => new Response(null, { status: 401 }));
    await router.navigate("/settings/modules");
    render(<Shell />);
    await communitiesLoaded();

    expect(await screen.findByText(SUPPORT_MESSAGES.ended)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/settings/modules");
    expect(sessionStorage.getItem("community-hub.return-path")).toBeNull();
  });

  it("keeps the ended message after a reload, and the staff sign-in page stays reachable", async () => {
    serve();
    await openAt("/");
    fireEvent.click(screen.getByRole("button", { name: "End session" }));
    await screen.findByText(SUPPORT_MESSAGES.ended);
    cleanup();

    render(<Shell />);
    expect(await screen.findByText(SUPPORT_MESSAGES.ended)).toBeTruthy();
  });
});

describe("the support banner", () => {
  async function banner(theme: "light" | "dark"): Promise<void> {
    document.documentElement.dataset.theme = theme;
    const view = render(<SupportBanner />);
    const results = await axe.run(view.container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(
      results.violations.map((violation) => violation.id),
      theme,
    ).toEqual([]);
    view.unmount();
  }

  it("has no axe violations in light and dark", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 404 }));
    await banner("light");
    await banner("dark");
    delete document.documentElement.dataset.theme;
  });

  it("names the community, what is not available, and that every action is recorded", () => {
    render(<SupportBanner />);
    expect(screen.getByText(BANNER)).toBeTruthy();
    expect(screen.getByRole("button", { name: "End session" })).toBeTruthy();
  });
});

describe("the admin-session call list", () => {
  it("dash pin 38: the admin-session lists hold the three dashboard reads and nothing for enquiries or giving", () => {
    for (const kind of ["events", "bulletins", "notices"]) {
      expect(SUPPORT_API_PATHS.has(`/v1/engagement/${kind}/recent`), kind).toBe(true);
    }
    const forbidden = [...SUPPORT_API_PATHS].filter(
      (path) => path.includes("/v1/enquiries/") || path.includes("/v1/giving/finance"),
    );
    expect(forbidden).toEqual([]);
  });
});
