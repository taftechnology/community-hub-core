import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { StrictMode } from "react";
import { afterEach, beforeEach } from "vitest";

import { router } from "./shell";
import {
  chooseCommunity,
  communitiesLoaded,
  installCommunitiesList,
} from "./test-support/communities-list";
import { TestShell } from "./test-support/test-shell";

const TOKEN = "token-1";
const EMAIL = "ada@example.com";

function resultIds(
  results: axe.AxeResults,
  bucket: "passes" | "violations" | "incomplete" | "inapplicable",
): string[] {
  return results[bucket].map((entry) => entry.id);
}

async function showModules(): Promise<HTMLElement> {
  await router.navigate("/settings/modules");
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
  await showModules();
  expect(await screen.findByRole("heading", { name: "Sign in", level: 1 })).toBeTruthy();
  expect(router.state.location.pathname).toBe("/sign-in");
  expect(sessionStorage.getItem("community-hub.return-path")).toBe("/settings/modules");
  expect(screen.queryByRole("heading", { name: "Module Toggles" })).toBeNull();
  expect(fetchSpy).not.toHaveBeenCalled();
});

it("loads the community and shows no modules when none are allocated", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify({ keys: [], canManage: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showModules();
  expect(screen.queryByText("No modules are allocated.")).toBeNull();
  await communitiesLoaded();
  expect(await screen.findByText("No modules are allocated.")).toBeTruthy();
  expect(document.body.textContent).not.toContain("Upgrade");
  expect(document.body.textContent).not.toContain("$");

  const call = fetchSpy.mock.calls[0];
  expect(String(call?.[0])).toBe("https://au.api.example.test/v1/entitlements/list");
  expect(String(call?.[0])).not.toContain("parish");
  expect(String(call?.[0])).not.toContain(TOKEN);
  const init = call?.[1] as RequestInit;
  expect(init.method).toBe("POST");
  expect(init.body).toBe(JSON.stringify({ communitySlug: "parish" }));
  expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
});

it("names a switch with the key when the caller can manage", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        keys: [
          {
            key: "people.directory",
            enabled: true,
            email: EMAIL,
            givenName: "Ada Person",
            phone: "+61400000000",
          },
        ],
        canManage: true,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();
  expect(document.body.textContent).not.toContain(EMAIL);
  expect(document.body.textContent).not.toContain("Ada Person");
  expect(document.body.textContent).not.toContain("+61400000000");
  expect(document.body.textContent).not.toContain("Upgrade");
  expect(document.body.textContent).not.toContain("$");
});

it("shows the catalogue name and description, and the raw key for an unknown key", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        keys: [
          { key: "module.engagement", enabled: true },
          { key: "module.not_in_catalogue", enabled: false },
        ],
        canManage: true,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  const named = await screen.findByRole("switch", { name: "Engagement" });
  expect(screen.getByText("Events, notices, bulletins and service times.")).toBeTruthy();
  expect(named.getAttribute("aria-describedby")).toBeTruthy();
  expect(screen.getByRole("switch", { name: "module.not_in_catalogue" })).toBeTruthy();
  expect(document.body.textContent).not.toContain("module.engagement");
});

it("renders the key without a switch when canManage is false or missing", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(
        JSON.stringify({ keys: [{ key: "people.directory", enabled: true }], canManage: false }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  expect(await screen.findByText("Contacts and members")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();

  cleanup();
  fetchSpy.mockResolvedValue(
    new Response(JSON.stringify({ keys: [{ key: "people.directory", enabled: false }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  expect(await screen.findByText("Contacts and members")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

it("shows the module error for 403", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 403 }));
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  expect(await screen.findByText("You cannot manage modules")).toBeTruthy();
});

it("shows a rejected change and a network failure", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.endsWith("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 400 }));
  });
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  fireEvent.click(await screen.findByRole("switch", { name: "Contacts and members" }));
  expect(await screen.findByText("That change was rejected")).toBeTruthy();
  expect(screen.queryByRole("switch", { name: "people.households" })).toBeNull();

  cleanup();
  fetchSpy.mockRejectedValue(new Error("offline"));
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  expect(await screen.findByText("Directory unavailable")).toBeTruthy();
});

it("posts the toggle and keeps the slug out of the url", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.endsWith("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();
  fireEvent.click(await screen.findByRole("switch", { name: "Contacts and members" }));

  const call = fetchSpy.mock.calls.find((c) => String(c[0]).includes("/v1/entitlements/toggle"));
  expect(String(call?.[0])).toBe("https://au.api.example.test/v1/entitlements/toggle");
  expect(String(call?.[0])).not.toContain("parish");
  expect(String(call?.[0])).not.toContain(TOKEN);
  expect(String(call?.[0])).not.toContain("people.directory");
  const init = call?.[1] as RequestInit;
  expect(init.method).toBe("POST");
  expect(init.body).toBe(
    JSON.stringify({ communitySlug: "parish", key: "people.directory", enabled: false }),
  );
});

it("reports no axe violations with switches and without", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        keys: [{ key: "people.directory", enabled: true }],
        canManage: true,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  installCommunitiesList(["parish"]);
  const withSwitches = await showModules();
  await communitiesLoaded();
  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();
  const managed = await axe.run(withSwitches, {
    rules: { "color-contrast": { enabled: false } },
  });
  expect(resultIds(managed, "violations")).toEqual([]);

  cleanup();
  fetchSpy.mockResolvedValue(
    new Response(
      JSON.stringify({
        keys: [{ key: "people.directory", enabled: true }],
        canManage: false,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  installCommunitiesList(["parish"]);
  const withoutSwitches = await showModules();
  await communitiesLoaded();
  expect(await screen.findByText("Contacts and members")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  const viewOnly = await axe.run(withoutSwitches, {
    rules: { "color-contrast": { enabled: false } },
  });
  expect(resultIds(viewOnly, "violations")).toEqual([]);
});

it("loads from the context slug with no slug field of its own", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  sessionStorage.setItem("community-hub.community", "parish");
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      JSON.stringify({
        keys: [{ key: "people.directory", enabled: true }],
        canManage: true,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  installCommunitiesList(["parish"]);
  await showModules();
  expect(within(screen.getByRole("main")).queryByRole("textbox", { name: "Community" })).toBeNull();
  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();
});

it("clears rows and switches when switching to a community that answers 403", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    const body = JSON.parse(String((init as RequestInit).body));
    if (body.communitySlug === "parish") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 403 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showModules();
  await communitiesLoaded();

  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();

  chooseCommunity("cathedral");

  expect(await screen.findByText("You cannot manage modules")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("Contacts and members")).toBeNull();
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
        new Response(JSON.stringify({ keys: [], canManage: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["cathedral", "abbey"]);
  await showModules();

  await communitiesLoaded();

  chooseCommunity("abbey");

  expect(await screen.findByText("No modules are allocated.")).toBeTruthy();

  resolveCathedral(
    new Response(
      JSON.stringify({
        keys: [{ key: "people.directory", enabled: true }],
        canManage: true,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );

  await act(async () => {
    await cathedralPromise;
  });

  expect(screen.getByText("No modules are allocated.")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("Contacts and members")).toBeNull();
});

it("retries fetching when Set is pressed again with the same slug", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let attempts = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    if (String(input).includes("/v1/entitlements/list")) {
      attempts++;
      if (attempts === 1) {
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ keys: [], canManage: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  });

  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();

  expect(await screen.findByText("You cannot manage modules")).toBeTruthy();
  expect(attempts).toBe(1);

  chooseCommunity("parish");

  expect(await screen.findByText("No modules are allocated.")).toBeTruthy();
  expect(attempts).toBe(2);
});

it("ignores a write that finishes after switching to a forbidden community", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveToggle!: (value: Response) => void;
  const togglePromise = new Promise<Response>((resolve) => {
    resolveToggle = resolve;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/entitlements/toggle")) {
      return togglePromise;
    }
    const body = JSON.parse(String((init as RequestInit).body));
    if (body.communitySlug === "parish") {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 403 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showModules();
  await communitiesLoaded();

  const toggle = await screen.findByRole("switch", { name: "Contacts and members" });
  fireEvent.click(toggle);

  chooseCommunity("cathedral");

  expect(await screen.findByText("You cannot manage modules")).toBeTruthy();

  resolveToggle(new Response(null, { status: 200 }));
  await act(async () => {
    await togglePromise;
  });

  expect(screen.getByText("You cannot manage modules")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("Contacts and members")).toBeNull();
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
  "hides toggle switch and shows read-only alert in %s (pin 16)",
  async (state) => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/v1/billing/status")) {
        return Promise.resolve(billingStatusResponse(state));
      }
      if (url.includes("/v1/entitlements/list")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              keys: [{ key: "people.directory", enabled: true }],
              canManage: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    installCommunitiesList(["parish"]);
    const container = await showModules();
    await communitiesLoaded();

    const readOnlyAlert = (
      await screen.findByText("Read-only until billing is settled")
    ).closest<HTMLElement>('[data-slot="alert"]')!;
    expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("Contacts and members")).toBeTruthy();

    const results = await axe.run(container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(resultIds(results, "violations")).toEqual([]);
  },
);

it.each(["grace", "retrying", "ok", "invoiced"])(
  "shows toggle switch and no alert in %s",
  async (state) => {
    sessionStorage.setItem("community-hub.access-token", TOKEN);
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.includes("/v1/billing/status")) {
        return Promise.resolve(billingStatusResponse(state));
      }
      if (url.includes("/v1/entitlements/list")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              keys: [{ key: "people.directory", enabled: true }],
              canManage: true,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      }
      return Promise.resolve(new Response(null, { status: 404 }));
    });

    installCommunitiesList(["parish"]);
    await showModules();
    await communitiesLoaded();

    expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();
    expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  },
);

it("keeps switch visible and hides read-only alert when billing status is unknown or fails", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      return Promise.resolve(new Response(null, { status: 403 }));
    }
    if (url.includes("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();

  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
});

it("hides the switch while status is loading after switching to a read_only community", async () => {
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
    if (url.includes("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showModules();
  await communitiesLoaded();

  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();

  chooseCommunity("cathedral");

  expect(await screen.findByText("Contacts and members")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();

  resolveCathedralStatus(billingStatusResponse("read_only"));
  await act(async () => {
    await cathedralStatusPromise;
  });

  expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

it("handles 402 on toggle by showing read-only alert, hiding switch, and calling refresh exactly once", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let statusCalls = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      statusCalls++;
      return Promise.resolve(billingStatusResponse("ok"));
    }
    if (url.includes("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    if (url.includes("/v1/entitlements/toggle")) {
      return Promise.resolve(new Response(null, { status: 402 }));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish"]);
  await showModules();
  await communitiesLoaded();

  const toggle = await screen.findByRole("switch", { name: "Contacts and members" });
  expect(statusCalls).toBe(1);

  fireEvent.click(toggle);

  const readOnlyAlert = (
    await screen.findByText("Read-only until billing is settled")
  ).closest<HTMLElement>('[data-slot="alert"]')!;
  expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");
  expect(statusCalls).toBe(2);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByText("Contacts and members")).toBeTruthy();
});

it("ignores a 402 toggle response that arrives after switching community", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let resolveToggle!: (value: Response) => void;
  const togglePromise = new Promise<Response>((resolve) => {
    resolveToggle = resolve;
  });
  let statusCalls = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      statusCalls++;
      return Promise.resolve(billingStatusResponse("ok"));
    }
    if (url.includes("/v1/entitlements/toggle")) {
      return togglePromise;
    }
    if (url.includes("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showModules();
  await communitiesLoaded();

  const toggle = await screen.findByRole("switch", { name: "Contacts and members" });
  expect(statusCalls).toBe(1);

  fireEvent.click(toggle);

  chooseCommunity("cathedral");

  await screen.findByRole("switch", { name: "Contacts and members" });
  expect(statusCalls).toBe(2);

  resolveToggle(new Response(null, { status: 402 }));
  await act(async () => {
    await togglePromise;
  });

  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(screen.getByRole("switch", { name: "Contacts and members" })).toBeTruthy();
  expect(statusCalls).toBe(2);
});

it("resets read-only blocked state when switching community after a 402 toggle", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  let statusCalls = 0;
  let toggleCalls = 0;
  let listCalls = 0;

  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      statusCalls++;
      return Promise.resolve(billingStatusResponse("ok"));
    }
    if (url.includes("/v1/entitlements/toggle")) {
      toggleCalls++;
      return Promise.resolve(new Response(null, { status: 402 }));
    }
    if (url.includes("/v1/entitlements/list")) {
      listCalls++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  installCommunitiesList(["parish", "cathedral"]);
  await showModules();
  await communitiesLoaded();

  const toggle = await screen.findByRole("switch", { name: "Contacts and members" });
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(statusCalls).toBe(1);
  expect(listCalls).toBe(1);

  fireEvent.click(toggle);

  const readOnlyAlert = (
    await screen.findByText("Read-only until billing is settled")
  ).closest<HTMLElement>('[data-slot="alert"]')!;
  expect(within(readOnlyAlert).getByRole("link").getAttribute("href")).toBe("/settings/general");
  expect(statusCalls).toBe(2);
  expect(toggleCalls).toBe(1);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByText("Contacts and members")).toBeTruthy();

  chooseCommunity("cathedral");

  expect(await screen.findByRole("switch", { name: "Contacts and members" })).toBeTruthy();
  expect(screen.queryByText("Read-only until billing is settled")).toBeNull();
  expect(statusCalls).toBe(3);
  expect(listCalls).toBe(2);
  expect(toggleCalls).toBe(1);
});

it("renders Module Toggles in StrictMode cleanly", async () => {
  sessionStorage.setItem("community-hub.access-token", TOKEN);
  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    const url = String(input);
    if (url.includes("/v1/billing/status")) {
      return Promise.resolve(billingStatusResponse("none"));
    }
    if (url.includes("/v1/entitlements/list")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            keys: [{ key: "people.directory", enabled: true }],
            canManage: true,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  });

  await router.navigate("/settings/modules");
  installCommunitiesList(["parish"]);
  render(
    <StrictMode>
      <TestShell />
    </StrictMode>,
  );
  await communitiesLoaded();

  expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});
