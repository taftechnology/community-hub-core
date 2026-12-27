import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { StrictMode } from "react";
import { afterEach, beforeEach } from "vitest";

import { endSession } from "./api";
import { clearInviteToken, getInviteToken, setInviteToken } from "./invite-token";
import { router, Shell } from "./shell";
import {
  type CommunitiesListMock,
  type CommunityInput,
  installCommunitiesList,
} from "./test-support/communities-list";

// Built at run time, so no token-shaped literal is committed.
const INVITE = "v1." + "A".repeat(107);
const SESSION = "session-" + "1";
// An email code gives a pre-2FA session first; the second step then gives SESSION.
const PRE_SESSION = "pre-session-" + "1";
const TOTP_CODE = "654321";
const ADDRESS = "invitee@example.test";
const CODE = "123456";
// Built at run time, so no code-shaped literal is committed. Typed with lower case and hyphens:
// the service normalises it, so the screen sends it as typed.
const INVITATION_CODE = ["wxyz", "2345", "abcd", "efgh"].join("-");
const FIELD = "Invitation code";
const ACCEPT_URL = "https://au.api.example.test/v1/invitations/accept";

const SENTENCE = {
  signIn: "Sign in with the address this invitation was sent to",
  heading: "Accept invitation",
  accepted: "Your invitation was accepted. An administrator will give you access.",
  wrongAddress:
    "This invitation was sent to a different address. Sign out and sign in with that address.",
  noLongerValid: "This invitation is no longer valid. Ask for a new one.",
  readOnly: "Read-only until billing is settled",
  generic: "Something went wrong. Try again.",
  codeMissing: "Enter the invitation code.",
  codeInvalid: "That code is not valid. Check it, or ask the person who invited you for a new one.",
};

type Call = { url: string; method: string | undefined; body: string | undefined };

function resultIds(
  results: axe.AxeResults,
  bucket: "passes" | "violations" | "incomplete" | "inapplicable",
): string[] {
  return results[bucket].map((entry) => entry.id);
}

function json(body: unknown, status = 200): Response {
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

type FetchOptions = {
  accept: () => Response | Promise<Response>;
  capabilities?: () => Response;
  // What the list holds once the invitation is accepted. Default: the invited community alone.
  listed?: readonly CommunityInput[];
};

// The double for the list route that the last installFetch put in place.
let listMock: CommunitiesListMock;

function installFetch(options: FetchOptions): Call[] {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    calls.push({
      url,
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (url.includes("/v1/invitations/accept")) {
      return options.accept();
    }
    if (url.endsWith("/v1/access/capabilities")) {
      return options.capabilities?.() ?? json({ permissions: {}, entitlements: {} });
    }
    if (url.endsWith("/v1/auth/email-otp/start")) {
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/v1/auth/email-otp/verify")) {
      return json({
        secondFactor: "verify",
        methods: ["totp"],
        passkeysAvailable: false,
        accessToken: PRE_SESSION,
        expiresIn: 900,
      });
    }
    if (url.endsWith("/v1/auth/second-factor/verify")) {
      return json({
        userId: "00000000-0000-4000-8000-000000000002",
        accessToken: SESSION,
        refreshToken: "refresh-" + "1",
        expiresIn: 900,
      });
    }
    if (url.endsWith("/v1/auth/session/end")) {
      return new Response(null, { status: 204 });
    }
    if (url.endsWith("/v1/billing/status")) {
      return json({
        state: "ok",
        canView: true,
        canManage: true,
        trial_end: null,
        grace_until: null,
      });
    }
    return new Response(null, { status: 404 });
  });
  // A person who holds an invitation has no community yet. Once it is accepted, the list asked for
  // has the invited community in it. A person who signs in with no invitation has one already.
  const accepted = options.listed ?? ["parish"];
  listMock = installCommunitiesList(() => (getInviteToken() === undefined ? accepted : []));
  return calls;
}

function acceptCalls(calls: Call[]): Call[] {
  return calls.filter((call) => call.url.includes("/v1/invitations/accept"));
}

function capabilityCalls(calls: Call[]): Call[] {
  return calls.filter((call) => call.url.endsWith("/v1/access/capabilities"));
}

function captureConsole(): string[] {
  const writes: string[] = [];
  for (const method of ["log", "info", "debug", "warn", "error", "trace"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      writes.push(args.map((value) => String(value)).join(" "));
    });
  }
  return writes;
}

async function mountAccept(strict = false): Promise<HTMLElement> {
  sessionStorage.setItem("community-hub.access-token", SESSION);
  sessionStorage.setItem("community-hub.signout-handle", SESSION);
  setInviteToken(INVITE);
  await router.navigate("/");
  const view = render(
    strict ? (
      <StrictMode>
        <Shell />
      </StrictMode>
    ) : (
      <Shell />
    ),
  );
  await screen.findByRole("button", { name: SENTENCE.heading });
  return view.container;
}

async function typeCode(value: string = INVITATION_CODE): Promise<HTMLInputElement> {
  const field = (await screen.findByRole("textbox", { name: FIELD })) as HTMLInputElement;
  fireEvent.change(field, { target: { value } });
  return field;
}

async function clickAccept(): Promise<void> {
  await typeCode();
  fireEvent.click(await screen.findByRole("button", { name: SENTENCE.heading }));
}

// The second step after a right email code. The invitation token is not touched by it.
async function completeSecondStep(): Promise<void> {
  fireEvent.change(await screen.findByRole("textbox", { name: "Authenticator code" }), {
    target: { value: TOTP_CODE },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
}

async function signInThroughForm(): Promise<void> {
  await router.navigate("/sign-in");
  render(<Shell />);
  fireEvent.change(await screen.findByRole("textbox", { name: "Email" }), {
    target: { value: ADDRESS },
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Code" }), { target: { value: CODE } });
  fireEvent.click(screen.getByRole("button", { name: "Verify" }));
  await completeSecondStep();
}

// Loads the app the way the browser does: through main.tsx, with the fragment in the address.
async function loadThroughMain(): Promise<{
  loadedRouter: typeof router;
  heldToken: () => string | undefined;
}> {
  sessionStorage.setItem("community-hub.access-token", SESSION);
  document.body.innerHTML = '<div id="root"></div>';
  window.history.replaceState(null, "", `/#invite=${INVITE}`);
  vi.resetModules();
  await import("./main");
  const shell = await import("./shell");
  const holder = await import("./invite-token");
  return { loadedRouter: shell.router, heldToken: holder.getInviteToken };
}

beforeEach(async () => {
  sessionStorage.clear();
  clearInviteToken();
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  sessionStorage.clear();
  clearInviteToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("loading from the emailed link", () => {
  it("pin 47a: after load with #invite=<token>, location.hash and router.state.location.hash are both empty", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    const { loadedRouter, heldToken } = await loadThroughMain();

    expect(await screen.findByRole("heading", { name: SENTENCE.heading })).toBeTruthy();
    expect(window.location.hash).toBe("");
    expect(loadedRouter.state.location.hash).toBe("");
    expect(window.location.pathname).toBe("/");
    expect(heldToken()).toBe(INVITE);
  });

  it("pin 47b: neither localStorage.setItem nor sessionStorage.setItem ever receives the token", async () => {
    // jsdom has no usable localStorage here, so it is a plain recording stand-in, as in shell.test.
    const store = new Map<string, string>();
    const local = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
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
    const localSetItem = vi.spyOn(local, "setItem");
    vi.stubGlobal("localStorage", local);
    const sessionSetItem = vi.spyOn(Object.getPrototypeOf(window.sessionStorage), "setItem");
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await loadThroughMain();

    await clickAccept();
    await waitFor(() => {
      expect(sessionStorage.getItem("community-hub.community")).toBe("parish");
    });

    // The spy sees real writes: the access token and the community slug.
    expect(sessionSetItem.mock.calls.length).toBeGreaterThan(0);
    for (const args of [...sessionSetItem.mock.calls, ...localSetItem.mock.calls]) {
      for (const value of args) {
        expect(String(value)).not.toContain(INVITE);
      }
    }
    expect(store.size).toBe(0);
    expect(document.cookie).toBe("");
  });

  it("the token appears in no request URL and in no console call", async () => {
    const writes = captureConsole();
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await clickAccept();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/users");
    });

    expect(acceptCalls(calls)).toHaveLength(1);
    for (const call of calls) {
      expect(call.url).not.toContain(INVITE);
      expect(call.url).not.toContain("?");
    }
    expect(writes.join("\n")).not.toContain(INVITE);
    expect(window.location.href).not.toContain(INVITE);
  });
});

describe("signing in with a token held", () => {
  it("signed out with a token, the sign-in screen is headed with the invitation sentence", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    setInviteToken(INVITE);
    await router.navigate("/");
    render(<Shell />);

    expect(await screen.findByRole("heading", { level: 1, name: SENTENCE.signIn })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/sign-in");
    expect(screen.queryByRole("heading", { level: 1, name: "Sign in" })).toBeNull();
  });

  it("after sign-in with a token held, the accept screen shows and not Users and Roles", async () => {
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    setInviteToken(INVITE);
    await signInThroughForm();

    expect(await screen.findByRole("heading", { name: SENTENCE.heading })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/");
    expect(screen.queryByRole("heading", { name: "Users & Roles" })).toBeNull();
    expect(acceptCalls(calls)).toHaveLength(0);
  });

  it("a normal sign-in with no token still lands on Users and Roles", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await signInThroughForm();

    expect(await screen.findByRole("heading", { name: "Users & Roles" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/settings/users");
    expect(screen.queryByRole("heading", { name: SENTENCE.heading })).toBeNull();
  });
});

describe("the accept screen", () => {
  it("sends exactly { token, code } in the body of a POST to /v1/invitations/accept", async () => {
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await clickAccept();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/users");
    });

    const sent = acceptCalls(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe(ACCEPT_URL);
    expect(sent[0]?.method).toBe("POST");
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual({ token: INVITE, code: INVITATION_CODE });
  });

  it("200 switches to the returned community, loads capabilities and lands on Users and Roles", async () => {
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByRole("heading", { name: "Users & Roles" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/settings/users");
    expect(sessionStorage.getItem("community-hub.community")).toBe("parish");
    // One request from the accept screen, which needs the status, and one from the shell's own
    // capabilities loader when the community changes.
    const loads = capabilityCalls(calls);
    expect(loads).toHaveLength(2);
    for (const load of loads) {
      expect(JSON.parse(load.body ?? "null")).toEqual({ communitySlug: "parish" });
    }
  });

  it("200 asks for the list exactly once more and selects the invited community, not the first listed", async () => {
    const other = { id: "id-other", slug: "other", label: "Other Parish" };
    const invited = { id: "id-parish", slug: "parish", label: "Invited Parish" };
    installFetch({
      accept: () => json({ communitySlug: "parish" }),
      listed: [other, invited],
    });
    await mountAccept();
    await listMock.settled();
    expect(listMock.calls).toHaveLength(1);

    await clickAccept();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/users");
    });
    await listMock.settled();

    expect(listMock.calls).toHaveLength(2);
    expect(sessionStorage.getItem("community-hub.community")).toBe(invited.id);
    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toContain(
      "Invited Parish",
    );
  });

  it("200 then a failed list reload shows the error state with Try again and Sign out", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await listMock.settled();
    listMock.queue.push(() => json({ error: "database_down" }, 500));

    await clickAccept();
    expect(await screen.findByText("We could not load your communities. Try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(listMock.calls).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await listMock.settled();

    expect(listMock.calls).toHaveLength(3);
    expect(screen.queryByText("We could not load your communities. Try again.")).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Admin" });
    expect(nav.querySelector('[data-slot="community-name"]')?.textContent).toContain("parish");
  });

  it("200 then capabilities 403 shows that the invitation was accepted", async () => {
    installFetch({
      accept: () => json({ communitySlug: "parish" }),
      capabilities: () => new Response(null, { status: 403 }),
    });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.accepted)).toBeTruthy();
    expect(router.state.location.pathname).toBe("/");
    expect(sessionStorage.getItem("community-hub.community")).toBe("parish");
  });

  it("403 wrong_address shows the different-address sentence and a Sign out button, never an address", async () => {
    installFetch({
      accept: () => json({ error: "wrong_address", email: ADDRESS }, 403),
    });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.wrongAddress)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(ADDRESS);
    expect(screen.queryByText(SENTENCE.generic)).toBeNull();
  });

  it("the Sign out button on the wrong-address screen ends the session", async () => {
    const calls = installFetch({ accept: () => json({ error: "wrong_address" }, 403) });
    const assign = vi.fn();
    const here = window.location;
    vi.stubGlobal("location", {
      ancestorOrigins: here.ancestorOrigins,
      href: here.href,
      origin: here.origin,
      protocol: here.protocol,
      host: here.host,
      hostname: here.hostname,
      port: here.port,
      pathname: here.pathname,
      search: here.search,
      hash: here.hash,
      assign,
      replace: here.replace.bind(here),
      reload: here.reload.bind(here),
    });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.wrongAddress);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));

    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith("/sign-in");
    });
    expect(calls.filter((call) => call.url.endsWith("/v1/auth/session/end"))).toHaveLength(1);
  });

  it("404 invitation_invalid shows the no longer valid sentence", async () => {
    installFetch({ accept: () => json({ error: "invitation_invalid" }, 404) });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.noLongerValid)).toBeTruthy();
    expect(screen.queryByRole("button", { name: SENTENCE.heading })).toBeNull();
  });

  it("409 invitation_void shows the no longer valid sentence", async () => {
    installFetch({ accept: () => json({ error: "invitation_void" }, 409) });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.noLongerValid)).toBeTruthy();
    expect(screen.queryByRole("button", { name: SENTENCE.heading })).toBeNull();
  });

  it("402 shows the billing read-only notice", async () => {
    installFetch({ accept: () => new Response(null, { status: 402 }) });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.readOnly)).toBeTruthy();
    expect(screen.queryByText(SENTENCE.generic)).toBeNull();
  });

  it("a 500 shows the generic sentence", async () => {
    installFetch({ accept: () => new Response(null, { status: 500 }) });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.generic)).toBeTruthy();
    expect(screen.getByRole("button", { name: SENTENCE.heading })).toBeTruthy();
  });

  it("a network failure shows the generic sentence", async () => {
    installFetch({
      accept: () => {
        throw new TypeError("network down");
      },
    });
    await mountAccept();
    await clickAccept();

    expect(await screen.findByText(SENTENCE.generic)).toBeTruthy();
    expect(screen.getByRole("button", { name: SENTENCE.heading })).toBeTruthy();
  });
});

describe("no community, invitation held", () => {
  const EMPTY_TEXT =
    "Your account is not part of any community yet. Ask your community's administrator to invite you.";

  function navLinks(): string[] {
    const nav = screen.getByRole("navigation", { name: "Admin" });
    return within(nav)
      .queryAllByRole("link")
      .map((link) => link.textContent ?? "");
  }

  function communityCalls(calls: Call[]): Call[] {
    return calls.filter(
      (call) =>
        call.url.endsWith("/v1/access/capabilities") || call.url.endsWith("/v1/billing/status"),
    );
  }

  it("b2 pin 35: the sidebar has no nav items while the accept screen shows", async () => {
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await listMock.settled();

    expect(navLinks()).toEqual([]);
    expect(screen.getByRole("button", { name: SENTENCE.heading })).toBeTruthy();
    expect(communityCalls(calls)).toEqual([]);
  });

  it("another path shows the no-community message and calls no community route", async () => {
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await listMock.settled();

    await act(async () => {
      await router.navigate("/settings/users");
    });
    await listMock.settled();

    expect(screen.getByText(EMPTY_TEXT)).toBeTruthy();
    expect(screen.queryByRole("button", { name: SENTENCE.heading })).toBeNull();
    expect(navLinks()).toEqual([]);
    expect(communityCalls(calls)).toEqual([]);
    expect(acceptCalls(calls)).toEqual([]);
  });

  it("an answer with a list that stays empty is still shown, with no nav items", async () => {
    installFetch({
      accept: () => json({ communitySlug: "parish" }),
      capabilities: () => json({ error: "forbidden" }, 403),
      listed: [],
    });
    await mountAccept();
    await listMock.settled();

    await clickAccept();
    await screen.findByText(SENTENCE.accepted);
    await listMock.settled();

    expect(getInviteToken()).toBeUndefined();
    expect(screen.getByText(SENTENCE.accepted)).toBeTruthy();
    expect(screen.queryByText(EMPTY_TEXT)).toBeNull();
    expect(navLinks()).toEqual([]);
  });
});

describe("the token after an answer", () => {
  it("clears the token after 200", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    await clickAccept();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/users");
    });

    expect(getInviteToken()).toBeUndefined();
  });

  it("clears the token after wrong_address", async () => {
    installFetch({ accept: () => json({ error: "wrong_address" }, 403) });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.wrongAddress);

    expect(getInviteToken()).toBeUndefined();
  });

  it("clears the token after invitation_invalid", async () => {
    installFetch({ accept: () => json({ error: "invitation_invalid" }, 404) });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.noLongerValid);

    expect(getInviteToken()).toBeUndefined();
  });

  it("clears the token after invitation_void", async () => {
    installFetch({ accept: () => json({ error: "invitation_void" }, 409) });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.noLongerValid);

    expect(getInviteToken()).toBeUndefined();
  });

  it("clears the token after 402", async () => {
    installFetch({ accept: () => new Response(null, { status: 402 }) });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.readOnly);

    expect(getInviteToken()).toBeUndefined();
  });

  it("keeps the token after a 500 and sends it again on retry", async () => {
    let answers = 0;
    const calls = installFetch({
      accept: () => {
        answers += 1;
        return answers === 1
          ? new Response(null, { status: 500 })
          : json({ communitySlug: "parish" });
      },
    });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.generic);

    expect(getInviteToken()).toBe(INVITE);

    await clickAccept();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/users");
    });
    const sent = acceptCalls(calls);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]?.body ?? "null")).toEqual({ token: INVITE, code: INVITATION_CODE });
    expect(getInviteToken()).toBeUndefined();
  });

  it("keeps the token after a network failure", async () => {
    installFetch({
      accept: () => {
        throw new TypeError("network down");
      },
    });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.generic);

    expect(getInviteToken()).toBe(INVITE);
  });
});

describe("signed out", () => {
  async function fillSignInOnScreen(): Promise<void> {
    fireEvent.change(await screen.findByRole("textbox", { name: "Email" }), {
      target: { value: ADDRESS },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Code" }), { target: { value: CODE } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await completeSecondStep();
  }

  it("a 401 sends the person to sign in and keeps the invitation", async () => {
    const store = new Map<string, string>();
    const local = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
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
    const localSetItem = vi.spyOn(local, "setItem");
    vi.stubGlobal("localStorage", local);
    const sessionSetItem = vi.spyOn(Object.getPrototypeOf(window.sessionStorage), "setItem");
    installFetch({ accept: () => new Response(null, { status: 401 }) });
    await mountAccept();
    await clickAccept();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    expect(router.state.historyAction).toBe("REPLACE");
    expect(await screen.findByRole("heading", { level: 1, name: SENTENCE.signIn })).toBeTruthy();
    expect(getInviteToken()).toBe(INVITE);
    expect(window.location.hash).toBe("");
    expect(JSON.stringify(window.history.state)).not.toContain(INVITE);
    for (const args of [...sessionSetItem.mock.calls, ...localSetItem.mock.calls]) {
      for (const value of args) {
        expect(String(value)).not.toContain(INVITE);
      }
    }
  });

  it("with no session it goes to sign in without sending", async () => {
    const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
    await mountAccept();
    sessionStorage.removeItem("community-hub.access-token");
    await clickAccept();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    expect(router.state.historyAction).toBe("REPLACE");
    expect(await screen.findByRole("heading", { level: 1, name: SENTENCE.signIn })).toBeTruthy();
    expect(acceptCalls(calls)).toHaveLength(0);
    expect(getInviteToken()).toBe(INVITE);
  });

  it("after a failed attempt, a lost session goes to sign in without sending", async () => {
    const calls = installFetch({
      accept: () => {
        throw new TypeError("network down");
      },
    });
    await mountAccept();
    await clickAccept();
    await screen.findByText(SENTENCE.generic);
    expect(getInviteToken()).toBe(INVITE);

    sessionStorage.removeItem("community-hub.access-token");
    await clickAccept();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    expect(acceptCalls(calls)).toHaveLength(1);
    expect(getInviteToken()).toBe(INVITE);
  });

  it("after a 401 and sign-in the person can accept", async () => {
    let answers = 0;
    const calls = installFetch({
      accept: () => {
        answers += 1;
        return answers === 1
          ? new Response(null, { status: 401 })
          : json({ communitySlug: "parish" });
      },
    });
    await mountAccept();
    await clickAccept();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/sign-in");
    });
    expect(await screen.findByRole("heading", { level: 1, name: SENTENCE.signIn })).toBeTruthy();

    await fillSignInOnScreen();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(await screen.findByRole("button", { name: SENTENCE.heading })).toBeTruthy();

    await clickAccept();

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/users");
    });
    const sent = acceptCalls(calls);
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[0]?.body ?? "null")).toEqual({ token: INVITE, code: INVITATION_CODE });
    expect(JSON.parse(sent[1]?.body ?? "null")).toEqual({ token: INVITE, code: INVITATION_CODE });
    expect(getInviteToken()).toBeUndefined();
  });
});

describe("one request per click", () => {
  it("sends one accept request per click under StrictMode", async () => {
    const calls = installFetch({ accept: () => json({ error: "invitation_invalid" }, 404) });
    await mountAccept(true);
    await clickAccept();
    await screen.findByText(SENTENCE.noLongerValid);

    expect(acceptCalls(calls)).toHaveLength(1);
  });

  it("a second click while the first is in flight sends nothing", async () => {
    const pending = deferred<Response>();
    const calls = installFetch({ accept: () => pending.promise });
    await mountAccept(true);
    const button = await screen.findByRole("button", { name: SENTENCE.heading });
    await typeCode();

    fireEvent.click(button);
    fireEvent.click(button);
    await act(async () => {});
    expect(acceptCalls(calls)).toHaveLength(1);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);

    await act(async () => {
      pending.resolve(json({ error: "invitation_invalid" }, 404));
    });
    await screen.findByText(SENTENCE.noLongerValid);
    expect(acceptCalls(calls)).toHaveLength(1);
  });
});

describe("accessibility", () => {
  it("has no axe violations on the accept screen", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    const container = await mountAccept();

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });

  it("has no axe violations on the token sign-in heading", async () => {
    installFetch({ accept: () => json({ communitySlug: "parish" }) });
    setInviteToken(INVITE);
    await router.navigate("/sign-in");
    const { container } = render(<Shell />);
    await screen.findByRole("heading", { level: 1, name: SENTENCE.signIn });

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });
});

describe("the invitation code", () => {
  const invalid = () => json({ error: "invitation_code_invalid" }, 403);

  function description(field: HTMLElement): string {
    return (field.getAttribute("aria-describedby") ?? "")
      .split(" ")
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
  }

  function announced(): string {
    return Array.from(document.querySelectorAll('[aria-live="assertive"]'))
      .map((node) => node.textContent ?? "")
      .join(" ");
  }

  it.each(["", "   "])(
    "an empty field (%j) sends nothing, says so on the field and takes focus",
    async (value) => {
      const calls = installFetch({ accept: () => json({ communitySlug: "parish" }) });
      await mountAccept();
      const field = await typeCode(value);
      fireEvent.click(screen.getByRole("button", { name: SENTENCE.heading }));

      expect(field.getAttribute("aria-invalid")).toBe("true");
      expect(description(field)).toContain(SENTENCE.codeMissing);
      expect(announced()).toContain(SENTENCE.codeMissing);
      expect(document.activeElement).toBe(field);
      expect(acceptCalls(calls)).toHaveLength(0);
      expect(getInviteToken()).toBe(INVITE);
    },
  );

  it("403 invitation_code_invalid shows the message on the field and keeps the link and the text", async () => {
    let answers = 0;
    const calls = installFetch({
      accept: () => (++answers === 1 ? invalid() : json({ communitySlug: "parish" })),
    });
    await mountAccept();
    const typed = await typeCode("wrong code");
    fireEvent.click(screen.getByRole("button", { name: SENTENCE.heading }));

    await waitFor(() => {
      expect(description(typed)).toContain(SENTENCE.codeInvalid);
    });
    expect(typed.getAttribute("aria-invalid")).toBe("true");
    expect(announced()).toContain(SENTENCE.codeInvalid);
    expect(typed.value).toBe("wrong code");
    expect(getInviteToken()).toBe(INVITE);
    await waitFor(() => {
      expect(document.activeElement).toBe(typed);
    });
    expect(screen.queryByText(SENTENCE.generic)).toBeNull();

    // Typing clears the message; the same link is sent again with the new code.
    await typeCode();
    expect(typed.getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByText(SENTENCE.codeInvalid)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: SENTENCE.heading }));
    await waitFor(() => {
      expect(acceptCalls(calls)).toHaveLength(2);
    });
    expect(JSON.parse(acceptCalls(calls)[1]?.body ?? "")).toEqual({
      token: INVITE,
      code: INVITATION_CODE,
    });
  });

  it.each([
    ["a 500", () => new Response(null, { status: 500 })],
    ["a network failure", () => Promise.reject(new TypeError("network"))],
  ])("after %s the typed code stays in the field and focus is not lost", async (_name, answer) => {
    installFetch({ accept: answer });
    await mountAccept();
    const field = await typeCode();
    const button = screen.getByRole("button", { name: SENTENCE.heading });
    button.focus();
    fireEvent.click(button);
    expect(await screen.findByText(SENTENCE.generic)).toBeTruthy();
    expect(field.value).toBe(INVITATION_CODE);
    expect(document.activeElement).toBe(button);
  });

  it("the code is in no address, storage, title or console call", async () => {
    const writes = captureConsole();
    installFetch({ accept: invalid });
    await mountAccept();
    await clickAccept();
    await screen.findAllByText(SENTENCE.codeInvalid);
    for (const text of [
      window.location.href,
      JSON.stringify(router.state.location),
      JSON.stringify({ ...sessionStorage }),
      JSON.stringify({ ...localStorage }),
      document.title,
      writes.join("\n"),
      Array.from(document.querySelectorAll("[title]"))
        .map((node) => node.getAttribute("title"))
        .join(" "),
    ]) {
      expect(text).not.toContain(INVITATION_CODE);
    }
  });

  it("the typed code is gone after signing out from the accept screen", async () => {
    installFetch({ accept: invalid });
    await mountAccept();
    await clickAccept();
    await screen.findAllByText(SENTENCE.codeInvalid);
    act(() => {
      endSession();
    });
    await screen.findByRole("textbox", { name: "Email" });
    expect(document.body.innerHTML).not.toContain(INVITATION_CODE);
  });

  it.each([
    ["wrong_address", () => json({ error: "wrong_address" }, 403), SENTENCE.wrongAddress],
    ["invitation_void", () => json({ error: "invitation_void" }, 409), SENTENCE.noLongerValid],
    ["402", () => new Response(null, { status: 402 }), SENTENCE.readOnly],
  ])(
    "after %s the field goes and focus moves to the message, not the page",
    async (_name, answer, sentence) => {
      installFetch({ accept: answer });
      await mountAccept();
      await clickAccept();
      const message = await screen.findByText(sentence);
      expect(screen.queryByRole("textbox", { name: FIELD })).toBeNull();
      await waitFor(() => {
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement?.contains(message)).toBe(true);
      });
    },
  );

  it("has no axe violations with the field error shown", async () => {
    installFetch({ accept: invalid });
    const container = await mountAccept();
    await clickAccept();
    await screen.findAllByText(SENTENCE.codeInvalid);
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(resultIds(results, "violations")).toEqual([]);
  });
});
