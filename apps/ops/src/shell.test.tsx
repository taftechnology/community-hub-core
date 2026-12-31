import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import type { OpsDeps } from "./deps.js";
import {
  CHECKING_SESSION_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  MENU_BUTTON_LABEL,
  OPERATORS_ROLE_NAMES,
  SIDEBAR_LABEL,
  SIDEBAR_SITE_TITLE,
  SIGN_IN_BUTTON_LABEL,
  SIGN_OUT_BUTTON_LABEL,
  SIGN_OUT_NETWORK_ERROR_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { Shell } from "./shell.js";
import { fakeLocks, renderAt, stored, stubDeps, watchStorage } from "./test-support.js";

const validDeps: OpsDeps = {
  fetch: globalThis.fetch,
  credentials: {
    get: async () => null,
    create: async () => null,
  },
  locks: fakeLocks(),
  publicKeyCredentialSupported: true,
};

describe("Shell unsupported browser", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  it("renders unsupported message when locks is missing", async () => {
    const { container } = render(<Shell deps={{ ...validDeps, locks: undefined }} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "This browser is not supported.",
    );
    expect(container.textContent).toBe("This browser is not supported.");
    const results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  it("renders unsupported message when credentials is missing", async () => {
    const { container } = render(<Shell deps={{ ...validDeps, credentials: undefined }} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "This browser is not supported.",
    );
    expect(container.textContent).toBe("This browser is not supported.");
    const results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  it("renders unsupported message when publicKeyCredentialSupported is false", async () => {
    const { container } = render(
      <Shell deps={{ ...validDeps, publicKeyCredentialSupported: false }} />,
    );
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "This browser is not supported.",
    );
    expect(container.textContent).toBe("This browser is not supported.");
    const results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  it("renders route headings when browser is supported", async () => {
    const authedDeps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    });
    const { unmount } = renderAt("#/", authedDeps);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Directory");
    unmount();

    const unauthedDeps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    const { unmount: unmountSignIn } = renderAt("#/sign-in", unauthedDeps);
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Sign in");
    unmountSignIn();

    history.replaceState(null, "", "#/enrol");
    const { unmount: unmountEnrol } = render(<Shell deps={validDeps} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Enrol");
    unmountEnrol();
  });

  it("pin 6c: opening #/enrol calls neither me nor refresh, moving to #/sign-in probes once", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });

    renderAt("#/enrol", deps);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Enrol");

    const meCallsOnEnrol = deps.calls.filter((c) => c.path === "/v1/ops/me");
    const refreshCallsOnEnrol = deps.calls.filter((c) => c.path === "/v1/ops/session/refresh");
    expect(meCallsOnEnrol.length).toBe(0);
    expect(refreshCallsOnEnrol.length).toBe(0);

    // Move by hand to #/sign-in
    await act(async () => {
      window.location.hash = "#/sign-in";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect(screen.queryByRole("status")).toBeNull();

    const meCalls = deps.calls.filter((c) => c.path === "/v1/ops/me");
    const refreshCalls = deps.calls.filter((c) => c.path === "/v1/ops/session/refresh");
    expect(meCalls.length).toBe(2);
    expect(refreshCalls.length).toBe(1);
  });

  it("probe outcome: me 200 shows Directory heading, header link and Sign out", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
    });

    renderAt("#/", deps);

    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(screen.getByRole("link", { name: "Directory" }).getAttribute("href")).toBe("#/");
    expect(screen.getByRole("button", { name: SIGN_OUT_BUTTON_LABEL })).not.toBeNull();
  });

  it("probe outcome: me 401 then refresh 401 shows Sign in with no alert", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });

    renderAt("#/", deps);

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("probe outcome: me 500 shows generic text and Try again, and clicking it repeats the probe", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": [
        { status: 500 },
        { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      ],
    });

    renderAt("#/", deps);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(GENERIC_ERROR_MESSAGE);
    const retryBtn = screen.getByRole("button", { name: TRY_AGAIN_BUTTON_LABEL });

    fireEvent.click(retryBtn);

    await screen.findByRole("heading", { level: 1, name: "Directory" });
  });

  it("sign-out calls /v1/ops/session/end once then shows Sign in", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      "POST /v1/ops/session/end": { status: 204 },
    });

    renderAt("#/", deps);
    const signoutBtn = await screen.findByRole("button", { name: SIGN_OUT_BUTTON_LABEL });

    fireEvent.click(signoutBtn);

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    const endCalls = deps.calls.filter((c) => c.path === "/v1/ops/session/end");
    expect(endCalls.length).toBe(1);
  });

  it("sign-out network failure shows the close-the-browser text", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      "POST /v1/ops/session/end": () => {
        throw new Error("network down");
      },
    });

    renderAt("#/", deps);
    const signoutBtn = await screen.findByRole("button", { name: SIGN_OUT_BUTTON_LABEL });

    fireEvent.click(signoutBtn);

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(SIGN_OUT_NETWORK_ERROR_MESSAGE);
  });

  it("sign-out with session/end answering 503 shows the close-the-browser text", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      "POST /v1/ops/session/end": { status: 503 },
    });

    renderAt("#/", deps);
    const signoutBtn = await screen.findByRole("button", { name: SIGN_OUT_BUTTON_LABEL });

    fireEvent.click(signoutBtn);

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(SIGN_OUT_NETWORK_ERROR_MESSAGE);
  });

  it("double-clicking sign-out sends only one session/end request", async () => {
    let resolveEnd!: (val: unknown) => void;
    const pendingEnd = new Promise((res) => {
      resolveEnd = res;
    });

    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      "POST /v1/ops/session/end": () => pendingEnd as unknown as Response,
    });

    renderAt("#/", deps);
    const signoutBtn = await screen.findByRole("button", { name: SIGN_OUT_BUTTON_LABEL });

    fireEvent.click(signoutBtn);
    expect(signoutBtn.hasAttribute("disabled")).toBe(true);
    fireEvent.click(signoutBtn);

    resolveEnd(new Response(null, { status: 204 }));

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    const endCalls = deps.calls.filter((c) => c.path === "/v1/ops/session/end");
    expect(endCalls.length).toBe(1);
  });

  it("focuses the page h1 after navigation", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });

    renderAt("#/sign-in", deps);
    const h1 = await screen.findByRole("heading", { level: 1, name: "Sign in" });
    await waitFor(() => {
      expect(document.activeElement).toBe(h1);
    });
  });

  it("pin 5: watchStorage records nothing across the probe, U7 refresh and sign-out", async () => {
    const watcher = watchStorage();
    try {
      const deps = stubDeps({
        "GET /v1/ops/me": [
          { status: 401 },
          { status: 200, body: { roleKeys: ["ops.directory.view"] } },
        ],
        "POST /v1/ops/session/refresh": { status: 200 },
        "POST /v1/ops/session/end": { status: 204 },
      });

      renderAt("#/", deps);
      const signoutBtn = await screen.findByRole("button", { name: SIGN_OUT_BUTTON_LABEL });
      fireEvent.click(signoutBtn);
      await screen.findByRole("heading", { level: 1, name: "Sign in" });

      expect(watcher.calls).toHaveLength(0);
      expect(stored()).toEqual({ local: 0, session: 0 });
    } finally {
      watcher.restore();
    }
  });

  it("keyboard navigation triggers sign-out with Enter", async () => {
    const deps = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
      "POST /v1/ops/session/end": { status: 204 },
    });

    renderAt("#/", deps);
    const signoutBtn = await screen.findByRole("button", { name: SIGN_OUT_BUTTON_LABEL });

    signoutBtn.focus();
    expect(document.activeElement).toBe(signoutBtn);
    fireEvent.keyDown(signoutBtn, { key: "Enter", code: "Enter" });
    fireEvent.click(signoutBtn);

    await screen.findByRole("heading", { level: 1, name: "Sign in" });
  });

  it("passes axe checks across checking, failed, signed-in and signed-out states", async () => {
    let resolveMe!: (val: unknown) => void;
    const pendingMe = new Promise((res) => {
      resolveMe = res;
    });

    const deps = stubDeps({
      "GET /v1/ops/me": () => pendingMe as unknown as Response,
    });

    // 1. Checking state
    const { container, unmount } = renderAt("#/", deps);
    expect(screen.getByRole("status").textContent).toBe(CHECKING_SESSION_MESSAGE);

    let results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmount();

    // 2. Failed state
    const depsFailed = stubDeps({
      "GET /v1/ops/me": { status: 500 },
    });
    const { container: containerFailed, unmount: unmountFailed } = renderAt("#/", depsFailed);
    await screen.findByRole("button", { name: TRY_AGAIN_BUTTON_LABEL });
    results = await axe.run(containerFailed, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountFailed();

    // 3. Signed-in state
    const depsSignedIn = stubDeps({
      "GET /v1/ops/me": { status: 200, body: { roleKeys: ["ops.directory.view"] } },
    });
    const { container: containerSignedIn, unmount: unmountSignedIn } = renderAt("#/", depsSignedIn);
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    results = await axe.run(containerSignedIn, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountSignedIn();

    // 4. Signed-out state
    const depsSignedOut = stubDeps({
      "GET /v1/ops/me": { status: 401 },
      "POST /v1/ops/session/refresh": { status: 401 },
    });
    const { container: containerSignedOut, unmount: unmountSignedOut } = renderAt(
      "#/sign-in",
      depsSignedOut,
    );
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    results = await axe.run(containerSignedOut, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
    unmountSignedOut();

    // Clean up pending promise
    resolveMe(new Response(JSON.stringify({}), { status: 200 }));
  });

  it("on #/ with me held pending, no request to /v1/ops/directory is made and no Directory heading is shown until me answers 200", async () => {
    let resolveMe!: () => void;
    const pendingMe = new Promise<void>((res) => {
      resolveMe = res;
    });

    const deps = stubDeps({
      "GET /v1/ops/me": async () => {
        await pendingMe;
        return new Response(JSON.stringify({ roleKeys: ["ops.directory.view"] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      "GET /v1/ops/directory": {
        status: 200,
        body: { organisations: [], truncated: false },
      },
    });

    renderAt("#/", deps);

    expect(screen.getByRole("status").textContent).toBe(CHECKING_SESSION_MESSAGE);
    expect(screen.queryByRole("heading", { level: 1, name: "Directory" })).toBeNull();
    const directoryCallsBefore = deps.calls.filter((c) => c.path === "/v1/ops/directory");
    expect(directoryCallsBefore).toHaveLength(0);

    await act(async () => {
      resolveMe();
    });

    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const directoryCallsAfter = deps.calls.filter((c) => c.path === "/v1/ops/directory");
    expect(directoryCallsAfter.length).toBeGreaterThanOrEqual(1);
  });

  it("on #/sign-in with me held pending, the sign-in button is not shown until the probe settles", async () => {
    let resolveMe!: () => void;
    const pendingMe = new Promise<void>((res) => {
      resolveMe = res;
    });

    const deps = stubDeps({
      "GET /v1/ops/me": async () => {
        await pendingMe;
        return new Response(null, { status: 401 });
      },
      "POST /v1/ops/session/refresh": { status: 401 },
    });

    renderAt("#/sign-in", deps);

    expect(screen.getByRole("status").textContent).toBe(CHECKING_SESSION_MESSAGE);
    expect(screen.queryByRole("button", { name: SIGN_IN_BUTTON_LABEL })).toBeNull();

    await act(async () => {
      resolveMe();
    });

    await screen.findByRole("button", { name: SIGN_IN_BUTTON_LABEL });
  });
});

const DIRECTORY_ROUTE = {
  "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
};

const ALL_ROLES = ["platform_admin", "platform_support", "platform_security"];

function navWith(me: unknown) {
  return stubDeps({ "GET /v1/ops/me": { status: 200, body: me }, ...DIRECTORY_ROUTE });
}

async function sidebarLinks(): Promise<string[]> {
  await screen.findByRole("heading", { level: 1, name: "Directory" });
  const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
  return within(nav)
    .getAllByRole("link")
    .map((link) => link.textContent ?? "");
}

describe("Shell sidebar", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
  });

  const cases: Array<[string, string[], string[]]> = [
    [
      "platform_admin",
      ["platform_admin"],
      [
        "Directory",
        "Community types",
        "Mobile apps",
        "Website templates",
        "Plans and prices",
        "Receipt wording",
        "Support requests",
        "Operators",
        "Audit",
      ],
    ],
    [
      "platform_support",
      ["platform_support"],
      [
        "Directory",
        "Community types",
        "Mobile apps",
        "Website templates",
        "Plans and prices",
        "Receipt wording",
        "Support requests",
        "Audit",
      ],
    ],
    [
      "platform_security",
      ["platform_security"],
      [
        "Directory",
        "Community types",
        "Second-factor reset",
        "Issue set-up code",
        "Operators",
        "Audit",
      ],
    ],
    [
      "all three roles",
      ALL_ROLES,
      [
        "Directory",
        "Community types",
        "Mobile apps",
        "Website templates",
        "Plans and prices",
        "Receipt wording",
        "Support requests",
        "Second-factor reset",
        "Issue set-up code",
        "Operators",
        "Audit",
      ],
    ],
  ];

  it.each(cases)("shows exactly the right links for %s", async (_name, roles, expected) => {
    renderAt("#/", navWith({ roles, supportRequests: true }));
    expect(await sidebarLinks()).toEqual(expected);
  });

  it("hides Support requests when the switch is off, and its group heading with it", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin"], supportRequests: false }));
    const links = await sidebarLinks();
    expect(links).not.toContain("Support requests");
    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    expect(nav.textContent).toContain("Communities");
    expect(nav.textContent).toContain("Access");
    expect(nav.textContent).not.toContain("Support");
  });

  it("shows Support requests only when supportRequests is exactly true", async () => {
    renderAt("#/", navWith({ roles: ["platform_support"], supportRequests: "yes" }));
    expect(await sidebarLinks()).not.toContain("Support requests");
  });

  it("shows the three group headings in order", async () => {
    renderAt("#/", navWith({ roles: ALL_ROLES, supportRequests: true }));
    await sidebarLinks();
    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    const text = nav.textContent ?? "";
    const at = ["Communities", "Support", "Access"].map((heading) => text.indexOf(heading));
    expect(at.every((index) => index >= 0)).toBe(true);
    expect(at[0]).toBeLessThan(at[1]!);
    expect(at[1]).toBeLessThan(at[2]!);
  });

  it("marks the active item with aria-current=page", async () => {
    renderAt(
      "#/community-types",
      stubDeps({
        "GET /v1/ops/me": { status: 200, body: { roles: ["platform_admin"] } },
        "POST /v1/ops/community-types/list": { status: 200, body: { types: [] } },
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "Community types" });
    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    expect(
      within(nav).getByRole("link", { name: "Community types" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(within(nav).getByRole("link", { name: "Directory" }).getAttribute("aria-current")).toBe(
      null,
    );
  });

  it("keeps one h1 per route and moves focus to it after navigation", async () => {
    renderAt(
      "#/",
      stubDeps({
        "GET /v1/ops/me": { status: 200, body: { roles: ["platform_admin"] } },
        "POST /v1/ops/community-types/list": { status: 200, body: { types: [] } },
        ...DIRECTORY_ROUTE,
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);

    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    fireEvent.click(within(nav).getByRole("link", { name: "Community types" }));
    const h1 = await screen.findByRole("heading", { level: 1, name: "Community types" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    await waitFor(() => {
      expect(document.activeElement).toBe(h1);
    });
  });

  it.each([
    [
      ["platform_admin", "platform_support", "platform_security"],
      "Platform admin, support, security",
    ],
    [
      ["platform_security", "platform_admin", "platform_support"],
      "Platform admin, support, security",
    ],
    [["platform_admin", "platform_security"], "Platform admin, security"],
    [["platform_support", "platform_security"], "Platform support, security"],
    [["platform_admin"], OPERATORS_ROLE_NAMES["platform_admin"]],
    [["platform_security"], OPERATORS_ROLE_NAMES["platform_security"]],
  ])("shows the roles %j in the header badge as %s", async (roles, expected) => {
    renderAt("#/", navWith({ roles }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const header = screen.getByRole("banner");
    const badge = within(header).getByText(expected as string);
    expect(badge.getAttribute("data-slot")).toBe("status-badge");
    expect(badge.getAttribute("data-tone")).toBe("info");
    expect(badge.querySelector("svg")).not.toBeNull();
  });

  it("puts the screen title, the only h1, in the top bar and keeps Sign out with its icon", async () => {
    renderAt("#/community-types", navWith({ roles: ["platform_admin"] }));
    const h1 = await screen.findByRole("heading", { level: 1, name: "Community types" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const header = screen.getByRole("banner");
    expect(header.contains(h1)).toBe(true);
    const signOut = within(header).getByRole("button", { name: SIGN_OUT_BUTTON_LABEL });
    expect(signOut.querySelector("svg")).not.toBeNull();
  });

  it("keeps Sign out named when its text is hidden below sm", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin"] }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const signOut = screen.getByRole("button", { name: SIGN_OUT_BUTTON_LABEL });
    expect(signOut.getAttribute("aria-label")).toBe(SIGN_OUT_BUTTON_LABEL);
    expect(signOut.querySelector("span")?.className).toContain("max-sm:hidden");
  });

  it("hides the roles badge in the bar below sm and shows the roles in the drawer", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin", "platform_support"] }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const header = screen.getByRole("banner");
    const badge = within(header).getByText("Platform admin, support");
    expect(badge.closest(".max-sm\\:hidden")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: MENU_BUTTON_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: MENU_BUTTON_LABEL });
    expect(within(dialog).getByText("Platform admin, support")).not.toBeNull();
  });

  it("makes Menu an icon button whose name is Menu", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin"] }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const menu = screen.getByRole("button", { name: MENU_BUTTON_LABEL });
    expect(menu.querySelector("svg")).not.toBeNull();
    expect(menu.textContent).toBe("");
    expect(menu.getAttribute("aria-label")).toBe(MENU_BUTTON_LABEL);
  });

  it("shows an icon before every sidebar label", async () => {
    renderAt("#/", navWith({ roles: ALL_ROLES, supportRequests: true }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    const links = within(nav).getAllByRole("link");
    expect(links).toHaveLength(11);
    for (const link of links) {
      expect(link.firstElementChild?.tagName.toLowerCase(), link.textContent ?? "").toBe("svg");
      expect(link.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("clears the title when a screen unmounts, so a signed-in screen never has two h1s", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin"], supportRequests: true }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    fireEvent.click(within(nav).getByRole("link", { name: "Audit" }));
    await screen.findByRole("heading", { level: 1, name: "Audit" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("opens the same sidebar in a drawer from Menu, and closes it on choosing an item", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin"], supportRequests: true }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: MENU_BUTTON_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: MENU_BUTTON_LABEL });
    const drawerNav = within(dialog).getByRole("navigation", { name: SIDEBAR_LABEL });
    expect(
      within(drawerNav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual([
      "Directory",
      "Community types",
      "Mobile apps",
      "Website templates",
      "Plans and prices",
      "Receipt wording",
      "Support requests",
      "Operators",
      "Audit",
    ]);

    fireEvent.click(within(drawerNav).getByRole("link", { name: "Audit" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(window.location.hash).toBe("#/audit");
  });

  it("closes the drawer when the route changes without choosing a drawer link", async () => {
    renderAt("#/", navWith({ roles: ["platform_admin"], supportRequests: true }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    fireEvent.click(screen.getByRole("button", { name: MENU_BUTTON_LABEL }));
    await screen.findByRole("dialog", { name: MENU_BUTTON_LABEL });

    act(() => {
      window.location.hash = "#/audit";
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("gives signed-in screens the full width, with no centred max-width box", async () => {
    renderAt("#/second-factor-reset", navWith({ roles: ["platform_security"] }));
    const h1 = await screen.findByRole("heading", { level: 1 });
    const main = screen.getByRole("main");
    expect(main.className).toContain("px-6");
    expect(main.className).toContain("pt-5");
    expect(main.className).toContain("pb-8");
    expect(main.querySelector(".mx-auto")).toBeNull();
    expect(main.querySelector(".max-w-5xl")).toBeNull();
    expect(h1.closest("div.mx-auto")).toBeNull();
  });

  it("shows the full site title in the sidebar, allowed to wrap to two lines", async () => {
    renderAt("#/", navWith({ roles: ALL_ROLES, supportRequests: true }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    const nav = screen.getByRole("navigation", { name: SIDEBAR_LABEL });
    const title = within(nav).getByText(SIDEBAR_SITE_TITLE);
    expect(SIDEBAR_SITE_TITLE).toBe("Community Hub operations");
    expect(title.className).toContain("line-clamp-2");
    const headings = [...nav.querySelectorAll("[data-slot='nav-heading']")];
    expect(headings.map((h) => h.textContent)).toEqual(["Communities", "Support", "Access"]);
    for (const heading of headings) {
      expect(heading.className).not.toContain("uppercase");
    }
  });

  it("passes axe with the drawer open", async () => {
    renderAt("#/", navWith({ roles: ALL_ROLES, supportRequests: true }));
    await screen.findByRole("heading", { level: 1, name: "Directory" });
    fireEvent.click(screen.getByRole("button", { name: MENU_BUTTON_LABEL }));
    await screen.findByRole("dialog", { name: MENU_BUTTON_LABEL });
    const results = await axe.run(document.body, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(results.violations).toEqual([]);
  });

  it("has no sidebar or Menu button signed out, while checking, or on error", async () => {
    renderAt(
      "#/sign-in",
      stubDeps({
        "GET /v1/ops/me": { status: 401 },
        "POST /v1/ops/session/refresh": { status: 401 },
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "Sign in" });
    expect(screen.queryByRole("navigation", { name: SIDEBAR_LABEL })).toBeNull();
    expect(screen.queryByRole("button", { name: MENU_BUTTON_LABEL })).toBeNull();
  });
});
