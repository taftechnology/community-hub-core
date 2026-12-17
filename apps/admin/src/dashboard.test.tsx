import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router } from "./shell";
import { beginSupportSession } from "./support-session";
import {
  chooseCommunity,
  communitiesLoaded,
  installCommunitiesList,
} from "./test-support/communities-list";
import { TestShell } from "./test-support/test-shell";

const WELCOME = "Welcome back. Here's what's happening at Community Hub.";
const NOTHING =
  "There is nothing to show here yet. Ask your administrator if you need access to more.";
const CAPS = "/v1/access/capabilities";
const BILLING = "/v1/billing/status";
const EVENTS = "/v1/engagement/events/recent";
const FINANCE = "/v1/giving/finance/week";
const SUPPORT_TOKEN = "synthetic-support-access";
const SUPPORT_NAME = "St Brigid's";

const COMMUNITIES = [
  { id: "c1", slug: "parish", label: "Parish" },
  { id: "c2", slug: "other", label: "Other Parish" },
];

// Every permission and entitlement a card or action reads, for the one that holds them all.
const EVERYTHING_PERMS = [
  "events.manage",
  "notices.manage",
  "bulletins.manage",
  "notices.approve",
  "enquiries.view",
  "giving.view",
  "people.view",
  "people.manage",
  "service_times.manage",
];
const EVERYTHING_ENTS = ["module.engagement", "module.forms", "module.giving", "people.directory"];

type Caps = { perms?: string[]; ents?: string[]; suspended?: boolean };

type Call = { path: string; body: Record<string, unknown> };
type Answer = Response | Promise<Response> | undefined;
type Handler = (call: Call) => Answer;

// What the service answers for one community, as the admin reads it.
function capabilities(caps: Caps, session: boolean): Response {
  return Response.json({
    userId: "00000000-0000-4000-8000-000000000001",
    permissions: Object.fromEntries((caps.perms ?? []).map((p) => [p, true])),
    entitlements: Object.fromEntries((caps.ents ?? []).map((e) => [e, true])),
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
    suspended: caps.suspended ?? false,
    supportRequests: false,
    ...(session ? { supportSession: { communityName: SUPPORT_NAME } } : {}),
  });
}

function billing(state: string): Response {
  return Response.json({
    state,
    trial_end: null,
    grace_until: null,
    canView: true,
    canManage: true,
  });
}

function eventsAnswer(activeCount: number, startingThisMonth: number): Response {
  return Response.json({ activeCount, startingThisMonth, events: [] });
}

function weekAnswer(thisWeekCents: number, lastWeekCents: number): Response {
  return Response.json({ thisWeekCents, lastWeekCents });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

let calls: Call[] = [];

// Every call the page makes, by path. The overrides go first; a call nobody answers is a 404. The
// community list is answered by the double from `installCommunitiesList` and never reaches this.
function serve(options: {
  grants?: Record<string, Caps>;
  session?: boolean;
  handlers?: Handler[];
}): void {
  calls = [];
  const grants = options.grants ?? {};
  const session = options.session === true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = String(input).replace(/^https?:\/\/[^/]+/, "");
    const body: Record<string, unknown> =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const call: Call = { path, body };
    calls.push(call);
    for (const handler of options.handlers ?? []) {
      const answer = handler(call);
      if (answer !== undefined) {
        return answer;
      }
    }
    const slug = String(body.communitySlug ?? "");
    if (path === CAPS) {
      return capabilities(grants[slug] ?? {}, session);
    }
    if (path === BILLING) {
      return billing("ok");
    }
    if (path === EVENTS) {
      return eventsAnswer(3, 1);
    }
    if (path === FINANCE) {
      return weekAnswer(150_000, 100_000);
    }
    return new Response("{}", { status: 404 });
  });
  installCommunitiesList(COMMUNITIES);
}

function pathCalls(path: string, slug?: string): Call[] {
  return calls.filter(
    (call) => call.path === path && (slug === undefined || call.body.communitySlug === slug),
  );
}

async function openDashboard(): Promise<void> {
  render(<TestShell />);
  await communitiesLoaded();
}

const FULL = { perms: EVERYTHING_PERMS, ents: EVERYTHING_ENTS };
const EVENTS_ONLY = { perms: ["events.manage"], ents: ["module.engagement"] };

beforeEach(async () => {
  sessionStorage.clear();
  // Signed in: the shell shows its screens only to a visitor with a session.
  sessionStorage.setItem("community-hub.access-token", "synthetic-dashboard-token");
  await router.navigate("/");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Dashboard frame", () => {
  it("shows the title, the welcome line and Refresh while the permissions are still loading", async () => {
    const access = deferred<Response>();
    serve({
      grants: { parish: FULL },
      handlers: [(call) => (call.path === CAPS ? access.promise : undefined)],
    });
    await openDashboard();

    expect(screen.getByRole("heading", { level: 1, name: "Dashboard" })).toBeTruthy();
    expect(screen.getByText(WELCOME)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(pathCalls(EVENTS)).toHaveLength(0);
    expect(pathCalls(FINANCE)).toHaveLength(0);
    access.resolve(capabilities(FULL, false));
    await screen.findByRole("group", { name: "Active events" });
  });

  it("Refresh asks for the visible cards again, without a reload and without new permissions", async () => {
    const reload = vi.fn();
    serve({ grants: { parish: FULL } });
    const location = window.location;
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
      assign: location.assign.bind(location),
      replace: location.replace.bind(location),
      reload,
    });
    await openDashboard();
    await screen.findByRole("group", { name: "Donations this week" });
    const capsBefore = pathCalls(CAPS).length;
    const eventsBefore = pathCalls(EVENTS).length;
    const financeBefore = pathCalls(FINANCE).length;

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));

    expect(reload).not.toHaveBeenCalled();
    expect(pathCalls(CAPS)).toHaveLength(capsBefore);
    await vi.waitFor(() => expect(pathCalls(EVENTS)).toHaveLength(eventsBefore + 1));
    expect(pathCalls(FINANCE)).toHaveLength(financeBefore + 1);
    expect(screen.getByText(WELCOME)).toBeTruthy();
  });

  it("says in one sentence that there is nothing to show, and shows no empty boxes", async () => {
    serve({ grants: { parish: {} } });
    await openDashboard();

    expect(await screen.findByText(NOTHING)).toBeTruthy();
    expect(screen.queryByRole("group")).toBeNull();
    expect(pathCalls(EVENTS)).toHaveLength(0);
    expect(pathCalls(FINANCE)).toHaveLength(0);
  });
});

describe("Stat cards", () => {
  it("shows the active events count, with the month caption", async () => {
    serve({
      grants: { parish: EVENTS_ONLY },
      handlers: [(c) => (c.path === EVENTS ? eventsAnswer(12, 3) : undefined)],
    });
    await openDashboard();

    const card = await screen.findByRole("group", { name: "Active events" });
    expect(within(card).getByText("12")).toBeTruthy();
    expect(within(card).getByText("3 start this month")).toBeTruthy();
  });

  it.each([
    [0, "0 start this month"],
    [1, "1 starts this month"],
    [2, "2 start this month"],
  ])("the month caption for %i starting this month reads %s", async (starting, caption) => {
    serve({
      grants: { parish: EVENTS_ONLY },
      handlers: [(c) => (c.path === EVENTS ? eventsAnswer(5, starting) : undefined)],
    });
    await openDashboard();

    const card = await screen.findByRole("group", { name: "Active events" });
    expect(within(card).getByText(caption)).toBeTruthy();
  });

  // Pins 26a to 26d: a card is hidden without its permission or its entitlement, and then no request
  // is made for it. The other card is the ready mark: once its request is made, the hidden card's
  // request count is final, so a weakened check shows as a call and not as a set-up failure.
  it("dash pin 26a: no Active events request without events.manage", async () => {
    serve({
      grants: { parish: { perms: ["giving.view"], ents: ["module.engagement", "module.giving"] } },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(FINANCE)).toHaveLength(1));

    expect(pathCalls(EVENTS)).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "Active events" })).toBeNull();
  });

  it("dash pin 26b: no Active events request without the engagement module", async () => {
    serve({
      grants: { parish: { perms: ["events.manage", "giving.view"], ents: ["module.giving"] } },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(FINANCE)).toHaveLength(1));

    expect(pathCalls(EVENTS)).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "Active events" })).toBeNull();
  });

  // Pins 26c and 26d: the same for the donations card, with the events card as the ready mark.
  it("dash pin 26c: no Donations request without giving.view", async () => {
    serve({
      grants: {
        parish: { perms: ["events.manage"], ents: ["module.engagement", "module.giving"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(EVENTS)).toHaveLength(1));

    expect(pathCalls(FINANCE)).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "Donations this week" })).toBeNull();
  });

  it("dash pin 26d: no Donations request without the giving module", async () => {
    serve({
      grants: { parish: { perms: ["events.manage", "giving.view"], ents: ["module.engagement"] } },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(EVENTS)).toHaveLength(1));

    expect(pathCalls(FINANCE)).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "Donations this week" })).toBeNull();
  });

  describe("donations this week", () => {
    const GIVING = { perms: ["giving.view"], ents: ["module.giving"] };

    async function donations(thisWeek: number, lastWeek: number): Promise<HTMLElement> {
      serve({
        grants: { parish: GIVING },
        handlers: [(c) => (c.path === FINANCE ? weekAnswer(thisWeek, lastWeek) : undefined)],
      });
      await openDashboard();
      return screen.findByRole("group", { name: "Donations this week" });
    }

    it.each([
      [-40, "$0"],
      [40, "$0"],
      [0, "$0"],
    ])("a week of %i cents reads %s, never negative zero", async (cents, text) => {
      const card = await donations(cents, 0);
      expect(within(card).getByText(text)).toBeTruthy();
      expect(card.textContent).not.toMatch(/-\$/);
    });

    it("shows the week in whole dollars, in Australian dollars", async () => {
      const card = await donations(123_456, 0);
      expect(within(card).getByText("$1,235")).toBeTruthy();
    });

    it("leaves the comparison out when last week is zero", async () => {
      const card = await donations(5_000, 0);
      expect(card.textContent).not.toMatch(/this time last week/);
    });

    it("leaves the comparison out when last week is negative", async () => {
      const card = await donations(5_000, -2_000);
      expect(card.textContent).not.toMatch(/this time last week/);
    });

    it("says the same when the two weeks are equal", async () => {
      const card = await donations(40_000, 40_000);
      expect(within(card).getByText("Same as this time last week")).toBeTruthy();
    });

    it("says the same when the difference rounds to 0%", async () => {
      const card = await donations(100_100, 100_000);
      expect(within(card).getByText("Same as this time last week")).toBeTruthy();
    });

    it("gives the rounded percentage up when this week is more, and above 100%", async () => {
      const card = await donations(35_000, 10_000);
      expect(within(card).getByText("250% more than this time last week")).toBeTruthy();
    });

    it("gives the rounded percentage down when this week is less, and counts a negative week", async () => {
      const card = await donations(-10_000, 40_000);
      expect(within(card).getByText("125% less than this time last week")).toBeTruthy();
      expect(within(card).getByText("-$100")).toBeTruthy();
    });
  });

  // Pin 29, the admin-session half: no card, no request and no error text, though every permission
  // and entitlement is in the answer. The page check matters because the admin's send refuses the
  // call before fetch, which would otherwise show "Could not load".
  it("dash pin 29: an admin session never shows the donations card, though the answer grants it", async () => {
    beginSupportSession(SUPPORT_TOKEN, { slug: "parish", name: SUPPORT_NAME });
    serve({ grants: { parish: FULL }, session: true });
    await openDashboard();
    await screen.findByRole("group", { name: "Active events" });

    expect(screen.queryByRole("group", { name: "Donations this week" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Donations this week" })).toBeNull();
    expect(screen.queryByText("Could not load")).toBeNull();
    expect(pathCalls(FINANCE)).toHaveLength(0);
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
    expect(screen.queryByRole("link", { name: "View all enquiries" })).toBeNull();
  });
});

describe("Stat card failures", () => {
  it("a failed read shows Could not load and Try again, which asks for that card only", async () => {
    let failing = true;
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) => {
          if (c.path !== EVENTS) return undefined;
          if (failing) return new Response("{}", { status: 500 });
          return eventsAnswer(8, 2);
        },
      ],
    });
    await openDashboard();
    const card = await screen.findByRole("group", { name: "Active events" });
    expect(within(card).getByText("Could not load")).toBeTruthy();

    failing = false;
    const financeBefore = pathCalls(FINANCE).length;
    fireEvent.click(within(card).getByRole("button", { name: "Try again" }));

    await vi.waitFor(() =>
      expect(
        within(screen.getByRole("group", { name: "Active events" })).getByText("8"),
      ).toBeTruthy(),
    );
    expect(pathCalls(FINANCE)).toHaveLength(financeBefore);
  });

  it("an answer of the wrong shape is an error card, not a crash", async () => {
    serve({
      grants: { parish: EVENTS_ONLY },
      handlers: [(c) => (c.path === EVENTS ? Response.json({ activeCount: "many" }) : undefined)],
    });
    await openDashboard();

    const card = await screen.findByRole("group", { name: "Active events" });
    expect(within(card).getByText("Could not load")).toBeTruthy();
  });
});

describe("Switching community and late answers", () => {
  // Pin 27: the new community's cards are not asked for until its own permissions have arrived.
  // The old community's permissions are still in hand while the new answer is open.
  it("dash pin 27: nothing is requested for the new community before its permissions arrive", async () => {
    const other = deferred<Response>();
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) => (c.path === CAPS && c.body.communitySlug === "other" ? other.promise : undefined),
      ],
    });
    await openDashboard();
    await screen.findByRole("group", { name: "Active events" });
    const eventsParish = pathCalls(EVENTS, "parish").length;

    chooseCommunity("other");

    expect(pathCalls(EVENTS, "other")).toHaveLength(0);
    expect(pathCalls(FINANCE, "other")).toHaveLength(0);
    expect(pathCalls(EVENTS, "parish")).toHaveLength(eventsParish);
    other.resolve(capabilities(FULL, false));
    await vi.waitFor(() => expect(pathCalls(EVENTS, "other")).toHaveLength(1));
  });

  // Pin 28: the late answer for the old community arrives after the new community's answer, and
  // then the one for the older Refresh; neither may replace what is shown.
  it("dash pin 28: a late answer for the old community, after the new one, is dropped", async () => {
    const oldAnswer = deferred<Response>();
    serve({
      grants: { parish: EVENTS_ONLY, other: EVENTS_ONLY },
      handlers: [
        (c) => {
          if (c.path !== EVENTS) return undefined;
          return c.body.communitySlug === "parish" ? oldAnswer.promise : eventsAnswer(50, 5);
        },
      ],
    });
    await openDashboard();
    await screen.findByText("Active events");
    chooseCommunity("other");
    const card = await screen.findByRole("group", { name: "Active events" });
    expect(await within(card).findByText("50")).toBeTruthy();

    oldAnswer.resolve(eventsAnswer(99, 9));
    await new Promise((done) => setTimeout(done, 0));

    expect(within(card).getByText("50")).toBeTruthy();
    expect(within(card).queryByText("99")).toBeNull();
  });

  it("a late answer for the old community, before the new one, gives way to the new answer", async () => {
    const oldAnswer = deferred<Response>();
    const newAnswer = deferred<Response>();
    serve({
      grants: { parish: EVENTS_ONLY, other: EVENTS_ONLY },
      handlers: [
        (c) => {
          if (c.path !== EVENTS) return undefined;
          return c.body.communitySlug === "parish" ? oldAnswer.promise : newAnswer.promise;
        },
      ],
    });
    await openDashboard();
    await screen.findByText("Active events");
    chooseCommunity("other");
    await vi.waitFor(() => expect(pathCalls(EVENTS, "other")).toHaveLength(1));

    oldAnswer.resolve(eventsAnswer(99, 9));
    newAnswer.resolve(eventsAnswer(7, 1));

    const card = await screen.findByRole("group", { name: "Active events" });
    expect(await within(card).findByText("7")).toBeTruthy();
    expect(within(card).queryByText("99")).toBeNull();
  });

  it("a late answer from an older Refresh is dropped", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    let turn = 0;
    serve({
      grants: { parish: EVENTS_ONLY },
      handlers: [
        (c) => {
          if (c.path !== EVENTS) return undefined;
          turn += 1;
          if (turn === 1) return eventsAnswer(1, 0);
          return turn === 2 ? first.promise : second.promise;
        },
      ],
    });
    await openDashboard();
    const card = await screen.findByRole("group", { name: "Active events" });
    expect(await within(card).findByText("1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await vi.waitFor(() => expect(turn).toBe(3));
    second.resolve(eventsAnswer(60, 6));
    expect(await within(card).findByText("60")).toBeTruthy();

    first.resolve(eventsAnswer(44, 4));
    await new Promise((done) => setTimeout(done, 0));
    expect(within(card).getByText("60")).toBeTruthy();
    expect(within(card).queryByText("44")).toBeNull();
  });
});

describe("Quick Actions", () => {
  // Pin 30: the four create actions are hidden while billing is loading, when it is none or
  // read_only, and while the community is suspended. The other two stay.
  it("dash pin 30a: the create actions are hidden while billing is loading", async () => {
    const pending = deferred<Response>();
    serve({
      grants: { parish: FULL },
      handlers: [(c) => (c.path === BILLING ? pending.promise : undefined)],
    });
    await openDashboard();
    await screen.findByRole("group", { name: "Active events" });

    expect(screen.queryByRole("link", { name: "Create event" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Post notice" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add bulletin" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
    expect(screen.getByRole("link", { name: "View all enquiries" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Update Mass Times" })).toBeTruthy();
    pending.resolve(billing("ok"));
  });

  it("dash pin 30b: the create actions are hidden when billing is none", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [(c) => (c.path === BILLING ? billing("none") : undefined)],
    });
    await openDashboard();
    // Wait for the notice billing shows once it has answered: "Update Mass Times" is also there
    // while billing is still loading, so it cannot be the mark.
    expect(await screen.findByText("Choose a plan to start using Community Hub")).toBeTruthy();

    expect(screen.queryByRole("link", { name: "Create event" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Post notice" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add bulletin" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
    expect(screen.getByRole("link", { name: "Update Mass Times" })).toBeTruthy();
  });

  it("dash pin 30c: the create actions are hidden when billing is read_only", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [(c) => (c.path === BILLING ? billing("read_only") : undefined)],
    });
    await openDashboard();
    // The notice for a subscription that has ended shows once billing has answered (see 30b).
    expect(await screen.findByText("Subscription ended")).toBeTruthy();

    expect(screen.queryByRole("link", { name: "Create event" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Post notice" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add bulletin" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
    expect(screen.getByRole("link", { name: "Update Mass Times" })).toBeTruthy();
  });

  it("dash pin 30d: the create actions are hidden while the community is suspended", async () => {
    // Billing is answered "retrying", which hides nothing here, and its notice is the mark that the
    // answer has settled: while billing is loading the create actions would be hidden for that reason.
    serve({
      grants: { parish: { ...FULL, suspended: true } },
      handlers: [(c) => (c.path === BILLING ? billing("retrying") : undefined)],
    });
    await openDashboard();
    expect(await screen.findByText("Payment failed, update your card")).toBeTruthy();

    expect(screen.queryByRole("link", { name: "Create event" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Post notice" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add bulletin" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
    expect(screen.getByRole("link", { name: "View all enquiries" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Update Mass Times" })).toBeTruthy();
  });

  it("shows the create actions when billing cannot be read", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [(c) => (c.path === BILLING ? new Response("{}", { status: 500 }) : undefined)],
    });
    await openDashboard();

    expect(await screen.findByRole("link", { name: "Create event" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Post notice" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add bulletin" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add contact" })).toBeTruthy();
  });

  it("lists the six actions in canvas order, each with its description and route", async () => {
    serve({ grants: { parish: FULL } });
    await openDashboard();
    const list = await screen.findByRole("list", { name: "Quick Actions" });
    const names = within(list)
      .getAllByRole("link")
      .map((link) => link.textContent);
    expect(names).toEqual([
      "View all enquiries",
      "Create event",
      "Post notice",
      "Add bulletin",
      "Add contact",
      "Update Mass Times",
    ]);
    expect(within(list).getByRole("link", { name: "Create event" }).getAttribute("href")).toBe(
      "/engagement/events",
    );
    expect(within(list).getByText("Schedule new event")).toBeTruthy();
    expect(within(list).getByText("Set service times")).toBeTruthy();
  });

  it("an admin session gets the engagement actions but never enquiries or Add contact", async () => {
    beginSupportSession(SUPPORT_TOKEN, { slug: "parish", name: SUPPORT_NAME });
    serve({ grants: { parish: FULL }, session: true });
    await openDashboard();
    await screen.findByRole("group", { name: "Active events" });

    expect(await screen.findByRole("link", { name: "Create event" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Post notice" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add bulletin" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Update Mass Times" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "View all enquiries" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
  });
});
