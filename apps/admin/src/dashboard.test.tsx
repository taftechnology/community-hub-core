import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DashboardPage } from "./dashboard";
import { markCommunitySuspended, resetSuspendedCommunities } from "./suspended-communities";
import { router } from "./shell";
import { beginSupportSession } from "./support-session";
import {
  chooseCommunity,
  communitiesLoaded,
  installCommunitiesList,
} from "./test-support/communities-list";
import { TestShell } from "./test-support/test-shell";

const WELCOME = "Welcome back. Here's what's happening at Parish.";
const NOTHING =
  "There is nothing to show here yet. Ask your administrator if you need access to more.";
const CAPS = "/v1/access/capabilities";
const BILLING = "/v1/billing/status";
const EVENTS = "/v1/engagement/events/recent";
const FINANCE = "/v1/giving/finance/week";
const BULLETINS = "/v1/engagement/bulletins/recent";
const NOTICES = "/v1/engagement/notices/recent";
const ENQUIRIES = "/v1/enquiries/recent";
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

type Caps = { perms?: string[]; ents?: string[]; suspended?: boolean; hasPlan?: boolean };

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
    ...(caps.hasPlan === undefined ? {} : { hasPlan: caps.hasPlan }),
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
    if (path === BULLETINS) {
      return Response.json({ bulletins: [] });
    }
    if (path === NOTICES) {
      return Response.json({ notices: [] });
    }
    if (path === ENQUIRIES) {
      return Response.json({ rows: [] });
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

async function openDashboard(): Promise<HTMLElement> {
  const { container } = render(<TestShell />);
  await communitiesLoaded();
  return container;
}

const FULL = { perms: EVERYTHING_PERMS, ents: EVERYTHING_ENTS };
const EVENTS_ONLY = { perms: ["events.manage"], ents: ["module.engagement"] };
const ENQUIRIES_ONLY = { perms: ["enquiries.view"], ents: ["module.forms"] };
// The "now" the panel tests use: a fixed instant, never the real clock.
const NOW = "2026-12-17T03:00:00.000Z";
const EVENT_ID = "00000000-0000-4000-8000-0000000000e1";
const BULLETIN_ID = "00000000-0000-4000-8000-0000000000b1";
const NOTICE_ID = "00000000-0000-4000-8000-0000000000a1";
const ENQUIRY_ID = "00000000-0000-4000-8000-0000000000c1";
const CHILD_ID = "00000000-0000-4000-8000-0000000000c2";

// Synthetic rows, shaped as the four recent routes answer them.
function eventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    title: "Synthetic Fete",
    lifecycle: "upcoming",
    startDate: "2026-12-20",
    startTime: "10:00",
    locationType: "physical",
    address: "1 Test Street",
    city: "Testville",
    capacity: 40,
    organiser: "Synthetic Organiser",
    ...overrides,
  };
}

function bulletinRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: BULLETIN_ID,
    title: "Synthetic Bulletin",
    publishDate: "2026-12-05",
    views: 1,
    author: "Synthetic Author",
    ...overrides,
  };
}

function noticeRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: NOTICE_ID,
    title: "Synthetic Notice",
    excerpt: "Synthetic excerpt text",
    createdAt: "2026-12-17T00:00:00.000Z",
    ...overrides,
  };
}

function enquiryRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ENQUIRY_ID,
    reference: "SYN-0001",
    formTitle: "Synthetic Form",
    submittedAt: "2026-12-17T02:30:00.000Z",
    isMinor: false,
    preview: [{ label: "Topic", text: "Synthetic question" }],
    ...overrides,
  };
}

function childRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: CHILD_ID,
    reference: "SYN-0002",
    formTitle: "Synthetic Children Form",
    submittedAt: "2026-12-17T02:55:00.000Z",
    isMinor: true,
    preview: [],
    ...overrides,
  };
}

function eventsPanel(events: unknown[]): Response {
  return Response.json({ activeCount: events.length, startingThisMonth: 0, events });
}

// The panel with this heading, found by its heading: the section that holds it.
async function panel(title: string, wait?: { timeout: number }): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { level: 2, name: title }, wait);
  const section = heading.closest("section");
  if (section === null) {
    throw new Error(`no section holds ${title}`);
  }
  return section;
}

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

  it("dash pin 30e: the create actions go once a write here was refused as suspended", async () => {
    serve({ grants: { parish: FULL } });
    await openDashboard();
    expect(await screen.findByRole("link", { name: "Create event" })).toBeTruthy();

    act(() => {
      markCommunitySuspended("parish");
    });

    expect(screen.queryByRole("link", { name: "Create event" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Post notice" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add bulletin" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Add contact" })).toBeNull();
    expect(screen.getByRole("link", { name: "View all enquiries" })).toBeTruthy();
    resetSuspendedCommunities();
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

describe("Recent panels", () => {
  beforeEach(() => {
    // Only the clock is faked, so the relative times read from a fixed instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Pins 26e to 26h: a panel is hidden without its permission or entitlement, and then no request
  // is made for it. The other card or panel is the ready mark, so the count is final when checked.
  it("dash pin 26e: no Recent Events panel and no events request without events.manage", async () => {
    serve({
      grants: { parish: { perms: ["giving.view"], ents: ["module.engagement", "module.giving"] } },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(FINANCE)).toHaveLength(1));

    expect(pathCalls(EVENTS)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "Recent Events" })).toBeNull();
  });

  it("dash pin 26f: no Recent Bulletins panel and no bulletins request without bulletins.manage", async () => {
    serve({
      grants: {
        parish: { perms: ["events.manage", "notices.manage"], ents: ["module.engagement"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(EVENTS)).toHaveLength(1));

    expect(pathCalls(BULLETINS)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "Recent Bulletins" })).toBeNull();
  });

  it("dash pin 26g: no Recent Notices panel and no notices request without notices.manage or notices.approve", async () => {
    serve({
      grants: {
        parish: { perms: ["events.manage", "bulletins.manage"], ents: ["module.engagement"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(EVENTS)).toHaveLength(1));

    expect(pathCalls(NOTICES)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "Recent Notices" })).toBeNull();
  });

  it("dash pin 26h: no New Enquiries panel and no enquiries request without enquiries.view", async () => {
    serve({
      grants: {
        parish: { perms: ["events.manage"], ents: ["module.engagement", "module.forms"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(EVENTS)).toHaveLength(1));

    expect(pathCalls(ENQUIRIES)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "New Enquiries" })).toBeNull();
  });

  // Pins 26i to 26k: the permission is held, but the community does not have the module. The
  // giving card's request is the ready mark.
  it("dash pin 26i: no New Enquiries panel and no enquiries request without module.forms", async () => {
    serve({
      grants: {
        parish: { perms: ["enquiries.view", "giving.view"], ents: ["module.giving"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(FINANCE)).toHaveLength(1));

    expect(pathCalls(ENQUIRIES)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "New Enquiries" })).toBeNull();
  });

  it("dash pin 26j: no Recent Bulletins panel and no bulletins request without module.engagement", async () => {
    serve({
      grants: {
        parish: { perms: ["bulletins.manage", "giving.view"], ents: ["module.giving"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(FINANCE)).toHaveLength(1));

    expect(pathCalls(BULLETINS)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "Recent Bulletins" })).toBeNull();
  });

  it("dash pin 26k: no Recent Notices panel and no notices request without module.engagement", async () => {
    serve({
      grants: {
        parish: { perms: ["notices.manage", "giving.view"], ents: ["module.giving"] },
      },
    });
    await openDashboard();
    await vi.waitFor(() => expect(pathCalls(FINANCE)).toHaveLength(1));

    expect(pathCalls(NOTICES)).toHaveLength(0);
    expect(screen.queryByRole("heading", { name: "Recent Notices" })).toBeNull();
  });

  it("a person with notices.approve alone sees Recent Notices", async () => {
    serve({
      grants: { parish: { perms: ["notices.approve"], ents: ["module.engagement"] } },
      handlers: [
        (c) => (c.path === NOTICES ? Response.json({ notices: [noticeRow()] }) : undefined),
      ],
    });
    await openDashboard();

    const section = await panel("Recent Notices");
    expect(await within(section).findByText("Synthetic Notice")).toBeTruthy();
    expect(pathCalls(NOTICES, "parish")).toHaveLength(1);
  });

  // Pin 28, for the bulletins panel: a late answer for the old community, after the new one's, is
  // dropped and does not replace what is shown.
  it("dash pin 28: a late bulletins answer for the old community, after the new one, is dropped", async () => {
    const oldAnswer = deferred<Response>();
    const bulletins = { perms: ["bulletins.manage"], ents: ["module.engagement"] };
    serve({
      grants: { parish: bulletins, other: bulletins },
      handlers: [
        (c) => {
          if (c.path !== BULLETINS) return undefined;
          if (c.body.communitySlug === "parish") return oldAnswer.promise;
          return Response.json({ bulletins: [bulletinRow({ title: "Other Bulletin" })] });
        },
      ],
    });
    await openDashboard();
    await screen.findByRole("heading", { name: "Recent Bulletins" });
    chooseCommunity("other");

    const section = await panel("Recent Bulletins");
    expect(await within(section).findByText("Other Bulletin")).toBeTruthy();
    oldAnswer.resolve(Response.json({ bulletins: [bulletinRow({ title: "Old Bulletin" })] }));
    await new Promise((done) => setTimeout(done, 0));

    expect(within(section).getByText("Other Bulletin")).toBeTruthy();
    expect(within(section).queryByText("Old Bulletin")).toBeNull();
  });

  // Pin 29, the enquiries half: the panel is not shown in an admin session, though every permission
  // and entitlement is in the answer. The page check matters because the admin's send refuses the
  // call before fetch, which would show "Could not load" in the panel.
  it("dash pin 29c: an admin session never shows the New Enquiries panel, though the answer grants it", async () => {
    beginSupportSession(SUPPORT_TOKEN, { slug: "parish", name: SUPPORT_NAME });
    serve({ grants: { parish: FULL }, session: true });
    await openDashboard();
    // The bulletins panel answers with its empty sentence: by then the page has settled.
    expect(await screen.findByText("No bulletins published yet")).toBeTruthy();

    expect(screen.queryByRole("heading", { name: "New Enquiries" })).toBeNull();
    expect(screen.queryByText("Could not load")).toBeNull();
    expect(pathCalls(ENQUIRIES)).toHaveLength(0);
  });

  // Pin 31: a child's row holds the words and the time, and nothing else from the response.
  it("dash pin 31: a child's row shows the words and the time only", async () => {
    const sentinels = [
      "SENTINEL-FORM-TITLE",
      "SENTINEL-REFERENCE",
      "SENTINEL-PREVIEW-LABEL",
      "SENTINEL-PREVIEW-TEXT",
    ];
    serve({
      grants: { parish: ENQUIRIES_ONLY },
      handlers: [
        (c) =>
          c.path === ENQUIRIES
            ? Response.json({
                rows: [
                  childRow({
                    formTitle: "SENTINEL-FORM-TITLE",
                    reference: "SENTINEL-REFERENCE",
                    preview: [{ label: "SENTINEL-PREVIEW-LABEL", text: "SENTINEL-PREVIEW-TEXT" }],
                  }),
                ],
              })
            : undefined,
      ],
    });
    const container = await openDashboard();

    const section = await panel("New Enquiries");
    const row = await within(section).findByRole("link", { name: /Child's submission/ });
    expect(row.textContent).toContain("Child's submission");
    expect(row.textContent).toContain("5 minutes ago");
    for (const sentinel of sentinels) {
      expect(container.innerHTML).not.toContain(sentinel);
    }
  });

  // Pin 32: opening a row leaves exactly { open: id } in the navigation state, and no personal data
  // in the address, the page title, the console or the state. Every state the router passes through
  // is recorded, so a state the target clears is still seen.
  it("dash pin 32: opening each kind of row sends only { open: id } and no personal data", async () => {
    const SENTINEL = "SENTINEL-PERSONAL-TEXT";
    const states: unknown[] = [];
    const unsubscribe = router.subscribe((state) => {
      states.push(state.location.state);
    });
    const consoleArgs: unknown[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleArgs.push(args);
      });
    }
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) =>
          c.path === EVENTS ? eventsPanel([eventRow({ title: `${SENTINEL} event` })]) : undefined,
        (c) =>
          c.path === BULLETINS
            ? Response.json({ bulletins: [bulletinRow({ title: `${SENTINEL} bulletin` })] })
            : undefined,
        (c) =>
          c.path === NOTICES
            ? Response.json({ notices: [noticeRow({ title: `${SENTINEL} notice` })] })
            : undefined,
        (c) =>
          c.path === ENQUIRIES
            ? Response.json({
                rows: [enquiryRow({ formTitle: `${SENTINEL} form` }), childRow()],
              })
            : undefined,
      ],
    });
    await openDashboard();
    try {
      // Each panel answers after the page has rendered. Under a loaded suite that can pass the
      // default one second, so every row is awaited inside its own panel with a longer wait.
      const settled = { timeout: 5000 };
      const kinds = [
        {
          panel: "Recent Events",
          name: new RegExp(`${SENTINEL} event`),
          id: EVENT_ID,
          path: "/engagement/events",
        },
        {
          panel: "Recent Bulletins",
          name: new RegExp(`${SENTINEL} bulletin`),
          id: BULLETIN_ID,
          path: "/engagement/bulletins",
        },
        {
          panel: "Recent Notices",
          name: new RegExp(`${SENTINEL} notice`),
          id: NOTICE_ID,
          path: "/engagement/notices",
        },
        {
          panel: "New Enquiries",
          name: new RegExp(`${SENTINEL} form`),
          id: ENQUIRY_ID,
          path: "/enquiries",
        },
        { panel: "New Enquiries", name: /Child's submission/, id: CHILD_ID, path: "/enquiries" },
      ];
      for (const kind of kinds) {
        await router.navigate("/");
        states.length = 0;
        const section = await panel(kind.panel, settled);
        fireEvent.click(await within(section).findByRole("link", { name: kind.name }, settled));
        await vi.waitFor(() => expect(router.state.location.pathname).toBe(kind.path));

        const sent = states.filter((state) => state !== null);
        expect(sent.length).toBeGreaterThan(0);
        for (const state of sent) {
          expect(state).toEqual({ open: kind.id });
        }
        expect(JSON.stringify(states)).not.toContain(SENTINEL);
        expect(window.location.href).not.toContain(SENTINEL);
        expect(window.location.href).not.toContain(kind.id);
        expect(document.title).not.toContain(SENTINEL);
      }
      expect(JSON.stringify(consoleArgs)).not.toContain(SENTINEL);
    } finally {
      unsubscribe();
    }
  }, 30000);

  describe("Recent Events", () => {
    it("shows each event's date, title, lifecycle, time, place, capacity and organiser", async () => {
      serve({
        grants: { parish: EVENTS_ONLY },
        handlers: [(c) => (c.path === EVENTS ? eventsPanel([eventRow()]) : undefined)],
      });
      await openDashboard();

      const section = await panel("Recent Events");
      const link = await within(section).findByRole("link", { name: /Synthetic Fete/ });
      expect(link.getAttribute("href")).toBe("/engagement/events");
      for (const text of [
        "20 Dec 2026",
        "Upcoming",
        "10:00 am",
        "1 Test Street",
        "40 seats",
        "Synthetic Organiser",
      ]) {
        expect(link.textContent).toContain(text);
      }
      expect(within(section).getByRole("link", { name: "View all events" })).toBeTruthy();
    });

    it.each([
      ["upcoming", "Upcoming"],
      ["ongoing", "On now"],
      ["completed", "Completed"],
    ])("a %s event reads %s", async (lifecycle, label) => {
      serve({
        grants: { parish: EVENTS_ONLY },
        handlers: [(c) => (c.path === EVENTS ? eventsPanel([eventRow({ lifecycle })]) : undefined)],
      });
      await openDashboard();

      const section = await panel("Recent Events");
      const link = await within(section).findByRole("link", { name: /Synthetic Fete/ });
      expect(within(link).getByText(label)).toBeTruthy();
    });

    it.each([
      ["physical", null, "To be confirmed"],
      ["online", null, "Online"],
      ["hybrid", null, "Online"],
      ["physical", "1 Test Street", "1 Test Street"],
      ["hybrid", "2 Test Street", "2 Test Street"],
    ])("a %s event with address %s shows %s as its place", async (locationType, address, place) => {
      serve({
        grants: { parish: EVENTS_ONLY },
        handlers: [
          (c) =>
            c.path === EVENTS
              ? eventsPanel([eventRow({ locationType, address, city: null })])
              : undefined,
        ],
      });
      await openDashboard();

      const section = await panel("Recent Events");
      const link = await within(section).findByRole("link", { name: /Synthetic Fete/ });
      expect(link.textContent).toContain(place);
    });

    it.each([
      [1, "1 seat"],
      [40, "40 seats"],
    ])("a capacity of %i reads %s", async (capacity, words) => {
      serve({
        grants: { parish: EVENTS_ONLY },
        handlers: [(c) => (c.path === EVENTS ? eventsPanel([eventRow({ capacity })]) : undefined)],
      });
      await openDashboard();

      const section = await panel("Recent Events");
      const link = await within(section).findByRole("link", { name: /Synthetic Fete/ });
      expect(link.textContent).toContain(words);
    });

    it("leaves the capacity out when there is none", async () => {
      serve({
        grants: { parish: EVENTS_ONLY },
        handlers: [
          (c) => (c.path === EVENTS ? eventsPanel([eventRow({ capacity: null })]) : undefined),
        ],
      });
      await openDashboard();

      const section = await panel("Recent Events");
      const link = await within(section).findByRole("link", { name: /Synthetic Fete/ });
      expect(link.textContent).not.toMatch(/seat/);
    });

    it("says there are no upcoming events when the list is empty", async () => {
      serve({
        grants: { parish: EVENTS_ONLY },
        handlers: [(c) => (c.path === EVENTS ? eventsPanel([]) : undefined)],
      });
      await openDashboard();

      const section = await panel("Recent Events");
      expect(await within(section).findByText("No upcoming events")).toBeTruthy();
    });

    it("one failed events read shows Could not load in the card and the panel, and one Try again asks once", async () => {
      let failing = true;
      serve({
        grants: { parish: FULL },
        handlers: [
          (c) => {
            if (c.path !== EVENTS) return undefined;
            return failing ? new Response("{}", { status: 500 }) : eventsPanel([eventRow()]);
          },
        ],
      });
      await openDashboard();
      const section = await panel("Recent Events");
      expect(await within(section).findByText("Could not load")).toBeTruthy();
      const card = screen.getByRole("group", { name: "Active events" });
      expect(within(card).getByText("Could not load")).toBeTruthy();

      failing = false;
      const eventsBefore = pathCalls(EVENTS).length;
      const bulletinsBefore = pathCalls(BULLETINS).length;
      fireEvent.click(within(section).getByRole("button", { name: "Try again" }));

      expect(await within(section).findByRole("link", { name: /Synthetic Fete/ })).toBeTruthy();
      expect(pathCalls(EVENTS)).toHaveLength(eventsBefore + 1);
      expect(pathCalls(BULLETINS)).toHaveLength(bulletinsBefore);
    });
  });

  describe("New Enquiries", () => {
    it("shows an adult's form title, time and the first two answers, and opens the enquiries screen", async () => {
      serve({
        grants: { parish: ENQUIRIES_ONLY },
        handlers: [
          (c) =>
            c.path === ENQUIRIES
              ? Response.json({
                  rows: [
                    enquiryRow({
                      preview: [
                        { label: "Topic", text: "Synthetic question" },
                        { label: "Day", text: "Sunday" },
                      ],
                    }),
                  ],
                })
              : undefined,
        ],
      });
      await openDashboard();

      const section = await panel("New Enquiries");
      const link = await within(section).findByRole("link", { name: /Synthetic Form/ });
      expect(link.getAttribute("href")).toBe("/enquiries");
      expect(link.textContent).toContain("30 minutes ago");
      expect(link.textContent).toContain("Topic: Synthetic question");
      expect(link.textContent).toContain("Day: Sunday");
      expect(within(section).getByRole("link", { name: "View all new enquiries" })).toBeTruthy();
    });

    it("dash pin 31b: two answers with the same label both show, and no console method receives the label", async () => {
      const SENTINEL = "SENTINEL-SAME-LABEL";
      const consoleArgs: unknown[] = [];
      for (const method of ["log", "info", "warn", "error", "debug"] as const) {
        vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
          consoleArgs.push(args);
        });
      }
      serve({
        grants: { parish: ENQUIRIES_ONLY },
        handlers: [
          (c) =>
            c.path === ENQUIRIES
              ? Response.json({
                  rows: [
                    enquiryRow({
                      preview: [
                        { label: SENTINEL, text: "First answer" },
                        { label: SENTINEL, text: "Second answer" },
                      ],
                    }),
                  ],
                })
              : undefined,
        ],
      });
      await openDashboard();

      const section = await panel("New Enquiries");
      const link = await within(section).findByRole("link", { name: /Synthetic Form/ });
      expect(link.textContent).toContain("First answer");
      expect(link.textContent).toContain("Second answer");
      expect(JSON.stringify(consoleArgs)).not.toContain(SENTINEL);
    });

    it("says there are no new enquiries when the list is empty", async () => {
      serve({ grants: { parish: ENQUIRIES_ONLY } });
      await openDashboard();

      const section = await panel("New Enquiries");
      expect(await within(section).findByText("No new enquiries")).toBeTruthy();
    });
  });

  describe("Recent Bulletins", () => {
    it("shows the title, author, publish date and views, and opens the bulletins screen", async () => {
      serve({
        grants: { parish: { perms: ["bulletins.manage"], ents: ["module.engagement"] } },
        handlers: [
          (c) =>
            c.path === BULLETINS
              ? Response.json({ bulletins: [bulletinRow({ views: 2 })] })
              : undefined,
        ],
      });
      await openDashboard();

      const section = await panel("Recent Bulletins");
      const link = await within(section).findByRole("link", { name: /Synthetic Bulletin/ });
      expect(link.getAttribute("href")).toBe("/engagement/bulletins");
      expect(link.textContent).toContain("Synthetic Author");
      expect(link.textContent).toContain("5 Dec 2026");
      expect(link.textContent).toContain("2 views");
      expect(within(section).getByRole("link", { name: "View all bulletins" })).toBeTruthy();
    });

    it.each([
      [0, null],
      [1, "1 view"],
      [2, "2 views"],
    ])("%i views reads %s", async (views, words) => {
      serve({
        grants: { parish: { perms: ["bulletins.manage"], ents: ["module.engagement"] } },
        handlers: [
          (c) =>
            c.path === BULLETINS
              ? Response.json({ bulletins: [bulletinRow({ views })] })
              : undefined,
        ],
      });
      await openDashboard();

      const section = await panel("Recent Bulletins");
      const link = await within(section).findByRole("link", { name: /Synthetic Bulletin/ });
      if (words === null) {
        expect(link.textContent).not.toMatch(/view/);
      } else {
        expect(link.textContent).toContain(words);
      }
    });

    it("says no bulletins are published when the list is empty", async () => {
      serve({ grants: { parish: { perms: ["bulletins.manage"], ents: ["module.engagement"] } } });
      await openDashboard();

      const section = await panel("Recent Bulletins");
      expect(await within(section).findByText("No bulletins published yet")).toBeTruthy();
    });
  });

  describe("Recent Notices", () => {
    it("shows the title, the age and the excerpt, and opens the notices screen", async () => {
      serve({
        grants: { parish: { perms: ["notices.manage"], ents: ["module.engagement"] } },
        handlers: [
          (c) =>
            c.path === NOTICES
              ? Response.json({
                  notices: [noticeRow({ createdAt: "2026-12-17T00:00:00.000Z" })],
                })
              : undefined,
        ],
      });
      await openDashboard();

      const section = await panel("Recent Notices");
      const link = await within(section).findByRole("link", { name: /Synthetic Notice/ });
      expect(link.getAttribute("href")).toBe("/engagement/notices");
      expect(link.textContent).toContain("3 hours ago");
      expect(link.textContent).toContain("Synthetic excerpt text");
      expect(within(section).getByRole("link", { name: "View all notices" })).toBeTruthy();
    });

    it("says there are no live notices when the list is empty", async () => {
      serve({ grants: { parish: { perms: ["notices.manage"], ents: ["module.engagement"] } } });
      await openDashboard();

      const section = await panel("Recent Notices");
      expect(await within(section).findByText("No live notices")).toBeTruthy();
    });
  });

  it("one failing panel leaves the others working", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) => (c.path === BULLETINS ? new Response("{}", { status: 500 }) : undefined),
        (c) => (c.path === EVENTS ? eventsPanel([eventRow()]) : undefined),
        (c) => (c.path === NOTICES ? Response.json({ notices: [noticeRow()] }) : undefined),
      ],
    });
    await openDashboard();

    const bulletins = await panel("Recent Bulletins");
    expect(await within(bulletins).findByText("Could not load")).toBeTruthy();
    expect(
      await within(await panel("Recent Events")).findByRole("link", { name: /Synthetic Fete/ }),
    ).toBeTruthy();
    expect(
      await within(await panel("Recent Notices")).findByRole("link", { name: /Synthetic Notice/ }),
    ).toBeTruthy();
  });

  it("axe finds nothing on the full page with every panel filled", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) => (c.path === EVENTS ? eventsPanel([eventRow()]) : undefined),
        (c) => (c.path === BULLETINS ? Response.json({ bulletins: [bulletinRow()] }) : undefined),
        (c) => (c.path === NOTICES ? Response.json({ notices: [noticeRow()] }) : undefined),
        (c) =>
          c.path === ENQUIRIES ? Response.json({ rows: [enquiryRow(), childRow()] }) : undefined,
      ],
    });
    const container = await openDashboard();
    await screen.findByRole("link", { name: /Synthetic Fete/ });
    await screen.findByRole("link", { name: /Child's submission/ });

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("axe finds nothing on the empty page", async () => {
    serve({ grants: { parish: {} } });
    const container = await openDashboard();
    expect(await screen.findByText(NOTHING)).toBeTruthy();

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("axe finds nothing on the error state", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) => (c.path === EVENTS ? new Response("{}", { status: 500 }) : undefined),
        (c) => (c.path === BULLETINS ? new Response("{}", { status: 500 }) : undefined),
      ],
    });
    const container = await openDashboard();
    await within(await panel("Recent Events")).findByText("Could not load");

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });
});

describe("Keyboard focus", () => {
  const FOCUS_RING = [
    "focus-visible:outline-2",
    "focus-visible:outline-solid",
    "focus-visible:outline-ring",
    "focus-visible:outline-offset-2",
  ];

  it("dash pin 36: every Dashboard link carries the app's focus ring", async () => {
    serve({
      grants: { parish: FULL },
      handlers: [
        (c) => (c.path === EVENTS ? eventsPanel([eventRow()]) : undefined),
        (c) => (c.path === BULLETINS ? Response.json({ bulletins: [bulletinRow()] }) : undefined),
        (c) => (c.path === NOTICES ? Response.json({ notices: [noticeRow()] }) : undefined),
        (c) => (c.path === ENQUIRIES ? Response.json({ rows: [enquiryRow()] }) : undefined),
      ],
    });
    await openDashboard();
    await screen.findByRole("link", { name: /Synthetic Fete/ });
    await screen.findByRole("link", { name: /Synthetic Bulletin/ });
    await screen.findByRole("link", { name: /Synthetic Notice/ });
    await screen.findByRole("link", { name: /Synthetic Form/ });

    // The page is the Dashboard's own content, so the shell's navigation links are left out.
    const page = screen.getByText(WELCOME).parentElement?.parentElement;
    if (!page) {
      throw new Error("no page holds the Dashboard");
    }
    const quickList = screen.getByRole("list", { name: "Quick Actions" });
    const links = Array.from(page.querySelectorAll("a"));
    const quick = links.filter((link) => quickList.contains(link));
    const viewAll = links.filter(
      (link) => !quickList.contains(link) && (link.textContent ?? "").startsWith("View all"),
    );
    const rows = links.filter(
      (link) => !quickList.contains(link) && !(link.textContent ?? "").startsWith("View all"),
    );
    expect(quick.length).toBeGreaterThan(0);
    expect(viewAll.length).toBeGreaterThan(0);
    expect(rows.length).toBeGreaterThan(0);

    for (const link of links) {
      expect({
        text: link.textContent,
        missing: FOCUS_RING.filter((name) => !link.classList.contains(name)),
      }).toEqual({ text: link.textContent, missing: [] });
    }
  });
});

describe("the Messages this month card", () => {
  const MONTH = "/v1/broadcasts/month-count";
  const SENDER = { perms: ["broadcasts.send"], ents: ["communications.email"] };
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows the count and links to Broadcast Messages", async () => {
    serve({
      grants: { parish: SENDER },
      handlers: [(call) => (call.path === MONTH ? Response.json({ count: 4 }) : undefined)],
    });
    await openDashboard();
    const link = await screen.findByRole("link", { name: "Open Broadcast Messages" });
    expect(link.getAttribute("href")).toBe("/communication/broadcasts");
    expect(link.getAttribute("tabindex")).not.toBe("-1");
    const card = screen.getByRole("group", { name: "Messages this month" });
    expect(card.contains(link)).toBe(true);
    // The card itself is the grid cell, so it is as tall as its neighbours.
    expect(card.parentElement?.className).toContain("grid");
    expect(card.querySelector('[data-slot="stat-card-value"]')?.textContent).toBe("4");
    expect(pathCalls(MONTH)).toEqual([{ path: MONTH, body: { communitySlug: "parish" } }]);
  });

  it("isn't read or shown without broadcasts.send", async () => {
    serve({ grants: { parish: FULL } });
    await openDashboard();
    await screen.findByRole("group", { name: "Active events" });
    expect(screen.queryByRole("group", { name: "Messages this month" })).toBeNull();
    expect(pathCalls(MONTH)).toEqual([]);
  });
});

const CHOOSE = "Choose a plan to start using Community Hub";
const NOT_SET_UP = "Your plan isn't set up yet. Contact Community Hub support.";
const ASK_OWNER = "Your organisation has no plan yet. Ask an organisation owner.";
const NOT_CHECKED = "We couldn't check your billing. Refresh to try again.";

function billingFor(state: string, canManage: boolean): Handler {
  return (call) =>
    call.path === BILLING
      ? Response.json({ state, trial_end: null, grace_until: null, canView: canManage, canManage })
      : undefined;
}

// Permissions that list modules in the menu by themselves, so a hidden item shows the rule.
const NO_PLAN = { perms: ["bulletins.manage", "events.manage", "forms.manage"], hasPlan: false };

// The panel's own words: the billing notice above the page uses one of them too.
function dashboardMain(): HTMLElement {
  return screen.getByRole("main");
}

describe("Dashboard greeting", () => {
  it("names the community as the switcher shows it, and the next one after a switch", async () => {
    serve({ grants: { parish: {}, other: {} } });
    await openDashboard();
    expect(screen.getByText(WELCOME)).toBeTruthy();

    chooseCommunity("other");
    expect(
      await screen.findByText("Welcome back. Here's what's happening at Other Parish."),
    ).toBeTruthy();
  });

  it("says only Welcome back while there is no name", () => {
    render(
      <MemoryRouter>
        <DashboardPage />
      </MemoryRouter>,
    );
    expect(screen.getByText("Welcome back.")).toBeTruthy();
  });

  it("names the community in an admin session", async () => {
    beginSupportSession(SUPPORT_TOKEN, { slug: "parish", name: SUPPORT_NAME });
    serve({ grants: { parish: {} }, session: true });
    await openDashboard();
    expect(screen.getByText(WELCOME)).toBeTruthy();
  });
});

describe("Dashboard without a plan", () => {
  it("asks a billing manager who pays by card to choose a plan, with a way there", async () => {
    serve({ grants: { parish: NO_PLAN }, handlers: [billingFor("none", true)] });
    await openDashboard();
    const link = await within(dashboardMain()).findByRole("link", {
      name: "Choose a plan",
      description: CHOOSE,
    });

    expect(link.getAttribute("href")).toBe("/settings/general");
    expect(screen.queryByText(NOTHING)).toBeNull();
    expect(screen.queryByRole("list", { name: "Quick Actions" })).toBeNull();
    expect(pathCalls(EVENTS)).toHaveLength(0);
    expect(pathCalls(BULLETINS)).toHaveLength(0);
  });

  it("tells a billing manager who pays by invoice to contact support", async () => {
    serve({ grants: { parish: NO_PLAN }, handlers: [billingFor("invoiced", true)] });
    await openDashboard();

    expect(await screen.findByText(NOT_SET_UP)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Choose a plan" })).toBeNull();
    expect(screen.queryByText(ASK_OWNER)).toBeNull();
  });

  it.each(["none", "invoiced"])(
    "tells anyone else to ask an organisation owner (billing %s)",
    async (state) => {
      serve({ grants: { parish: NO_PLAN }, handlers: [billingFor(state, false)] });
      await openDashboard();

      expect(await screen.findByText(ASK_OWNER)).toBeTruthy();
      expect(screen.queryByText(NOT_SET_UP)).toBeNull();
    },
  );

  it("says only that billing could not be checked, and checks again on Refresh", async () => {
    let fails = true;
    serve({
      grants: { parish: NO_PLAN },
      handlers: [
        (c) =>
          c.path === BILLING
            ? fails
              ? new Response("{}", { status: 500 })
              : billing("invoiced")
            : undefined,
      ],
    });
    await openDashboard();

    const said = await screen.findByText(NOT_CHECKED);
    expect(said.parentElement!.textContent).toBe(NOT_CHECKED);
    expect(screen.queryByText(ASK_OWNER)).toBeNull();
    fails = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText(NOT_SET_UP)).toBeTruthy();
    expect(screen.queryByText(NOT_CHECKED)).toBeNull();
  });

  it("shows no panel text while billing is still loading", async () => {
    const answer = deferred<Response>();
    serve({
      grants: { parish: NO_PLAN },
      handlers: [(c) => (c.path === BILLING ? answer.promise : undefined)],
    });
    await openDashboard();
    await screen.findByText("Loading the dashboard");

    expect(screen.queryByText(ASK_OWNER)).toBeNull();
    expect(screen.queryByText(NOT_SET_UP)).toBeNull();
    expect(screen.queryByText(CHOOSE)).toBeNull();
    expect(screen.queryByText(NOTHING)).toBeNull();
    answer.resolve(billing("invoiced"));
    expect(await screen.findByText(NOT_SET_UP)).toBeTruthy();
  });

  it("lists no module in the menu, and keeps the rest", async () => {
    serve({ grants: { parish: NO_PLAN } });
    await openDashboard();
    await vi.waitFor(() => expect(screen.queryByText("Loading the dashboard")).toBeNull());
    expect(screen.queryByRole("link", { name: "Bulletins" })).toBeNull();
    expect(screen.queryByText("Engagement")).toBeNull();
    expect(screen.queryByText("Forms")).toBeNull();
    expect(screen.getAllByRole("link", { name: "Dashboard" }).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Settings").length).toBeGreaterThan(0);
  });

  it.each([
    ["a plan with every module off", { hasPlan: true }],
    ["an answer without the field", {}],
  ])("keeps today's page for %s", async (_name, extra) => {
    serve({ grants: { parish: { perms: ["bulletins.manage"], ...extra } } });
    await openDashboard();

    expect(await screen.findByText(NOTHING)).toBeTruthy();
    expect(screen.queryByText(ASK_OWNER)).toBeNull();
    expect(screen.getAllByText("Engagement").length).toBeGreaterThan(0);
  });

  it("keeps today's page when access cannot be loaded", async () => {
    serve({
      grants: { parish: NO_PLAN },
      handlers: [(c) => (c.path === CAPS ? new Response("{}", { status: 500 }) : undefined)],
    });
    await openDashboard();

    expect(await screen.findByText(NOTHING)).toBeTruthy();
    expect(screen.queryByText(ASK_OWNER)).toBeNull();
  });

  it("tells an admin session to ask an organisation owner", async () => {
    beginSupportSession(SUPPORT_TOKEN, { slug: "parish", name: SUPPORT_NAME });
    serve({
      grants: { parish: NO_PLAN },
      session: true,
      handlers: [(c) => (c.path === BILLING ? new Response("{}", { status: 403 }) : undefined)],
    });
    await openDashboard();

    expect(await screen.findByText(ASK_OWNER)).toBeTruthy();
  });

  it("says it once: the billing notice is left out while the panel says the same", async () => {
    serve({ grants: { parish: NO_PLAN }, handlers: [billingFor("none", true)] });
    await openDashboard();
    await within(dashboardMain()).findByRole("link", { name: "Choose a plan" });

    expect(screen.getAllByText(CHOOSE)).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: "Choose a plan" })).toHaveLength(1);
  });

  it("keeps the billing notice on every other page", async () => {
    serve({ grants: { parish: NO_PLAN }, handlers: [billingFor("none", true)] });
    await openDashboard();
    await act(() => router.navigate("/settings/security"));

    expect(await screen.findByText(CHOOSE)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Choose a plan" })).toHaveLength(1);
    await act(() => router.navigate("/"));
  });

  it("axe finds nothing on the panel", async () => {
    serve({ grants: { parish: NO_PLAN }, handlers: [billingFor("none", true)] });
    const container = await openDashboard();
    await within(dashboardMain()).findByRole("link", {
      name: "Choose a plan",
      description: CHOOSE,
    });

    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(results.violations).toEqual([]);
  });
});
