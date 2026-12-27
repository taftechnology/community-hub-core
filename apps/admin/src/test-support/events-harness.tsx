import { cleanup, render, type RenderResult } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider, useCommunity } from "../community";
import type { EventDetail, EventRow, RsvpRow, RsvpStats } from "../events-api";
import { EventsPage } from "../events";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";

export const SLUG = "parish-test";
export const OTHER_SLUG = "parish-other";

export interface Who {
  manage?: boolean;
  peopleView?: boolean;
  entitled?: boolean;
  peopleDirectory?: boolean;
}

/**
 * The capabilities a viewer holds:
 * - `manager`: `events.manage`, `people.view`, `module.engagement`, `people.directory`
 * - `contentEditor`: `events.manage` without `people.view`
 * - `none`: neither
 */
export function accessFor({
  manage = false,
  peopleView = false,
  entitled = true,
  peopleDirectory = true,
}: Who): PeopleAccess {
  return {
    permissions: {
      "people.view": peopleView,
      "people.manage": false,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": false,
      "notices.manage": false,
      "notices.approve": false,
      "events.manage": manage,
    },
    entitlements: {
      "people.directory": peopleDirectory,
      "people.households": true,
      "module.engagement": entitled,
    },
    userId: null,
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
    suspended: false,
  };
}

export const manager = accessFor({ manage: true, peopleView: true });
export const contentEditor = accessFor({ manage: true, peopleView: false });
export const withoutDirectory = accessFor({
  manage: true,
  peopleView: true,
  peopleDirectory: false,
});
export const unentitledManager = accessFor({
  manage: true,
  peopleView: true,
  entitled: false,
});
export const noAccess = accessFor({ manage: false, peopleView: false });

let counter = 0;

export function makeEvent(over: Partial<EventRow> = {}): EventRow {
  counter += 1;
  const n = String(counter).padStart(12, "0");
  return {
    id: `00000000-0000-4000-8000-${n}`,
    title: `Event ${counter}`,
    categories: ["Community"],
    status: "published",
    lifecycle: "upcoming",
    startDate: "2026-03-08",
    startTime: "11:30",
    endDate: "2026-03-08",
    endTime: "14:30",
    locationType: "physical",
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    onlinePlatform: null,
    capacity: 120,
    seatsTaken: 12,
    rsvpTotal: 14,
    views: 0,
    organiser: "Sam Example",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: `2026-03-01T00:00:${String(counter % 60).padStart(2, "0")}.000Z`,
    ...over,
  };
}

export function listBody(
  rows: readonly EventRow[],
  over: {
    page?: number;
    pageSize?: number;
    total?: number;
    stats?: { total: number; upcoming: number; draft: number; completed: number };
    categories?: string[];
  } = {},
) {
  const categories =
    over.categories ?? Array.from(new Set(rows.flatMap((row) => row.categories))).sort();
  return {
    events: rows,
    page: over.page ?? 1,
    pageSize: over.pageSize ?? 25,
    total: over.total ?? rows.length,
    stats: over.stats ?? {
      total: rows.length,
      upcoming: rows.filter((r) => r.lifecycle === "upcoming" && r.status !== "draft").length,
      draft: rows.filter((r) => r.status === "draft").length,
      completed: rows.filter((r) => r.lifecycle === "completed" && r.status !== "draft").length,
    },
    categories,
  };
}

export function detailOf(row: EventRow, extra: Partial<EventDetail> = {}): EventDetail {
  return {
    ...row,
    banner: null,
    gallery: [],
    description: "Join our parish gathering in the hall.",
    tags: ["Parish", "Family"],
    postcode: row.locationType === "online" ? null : "2000",
    meetingLink: row.locationType === "physical" ? null : "https://example.org/meet/parish",
    requireRsvp: true,
    externalTicketingUrl: null,
    videoUrl: null,
    publishAt: row.status === "draft" ? null : "2026-03-02T00:00:00.000Z",
    ...extra,
  };
}

export function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function csv(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/csv; charset=utf-8" } });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export type Handler = (body: Record<string, unknown>) => Response | Promise<Response>;

export interface Call {
  path: string;
  body: Record<string, unknown>;
}

/** Answers each API path from `handlers`; any other path fails the test. */
export function installApi(handlers: Record<string, Handler>): {
  calls: Call[];
  count: (path: string) => number;
  bodies: (path: string) => Record<string, unknown>[];
} {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ path: url.pathname, body });
    const handler = handlers[url.pathname];
    if (handler === undefined) {
      throw new Error(`unexpected request to ${url.pathname}`);
    }
    return handler(body);
  });
  return {
    calls,
    count: (path) => calls.filter((c) => c.path === path).length,
    bodies: (path) => calls.filter((c) => c.path === path).map((c) => c.body),
  };
}

const BASE = "/v1/engagement/events";
export const LIST = `${BASE}/list`;
export const GET = `${BASE}/get`;
export const VIEW = `${BASE}/view`;
export const EXPORT = `${BASE}/export`;
export const CREATE = `${BASE}/create`;
export const UPDATE = `${BASE}/update`;
export const UNPUBLISH = `${BASE}/unpublish`;
export const DUPLICATE = `${BASE}/duplicate`;
export const DELETE = `${BASE}/delete`;

export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function ChooseCommunityControls() {
  const { communities, setSlug } = useCommunity();
  return (
    <div hidden>
      {communities.map((community) => (
        <button
          key={community.id}
          type="button"
          aria-label={`Choose ${community.slug}`}
          onClick={() => {
            setSlug(community.slug);
          }}
        />
      ))}
    </div>
  );
}

function MountWhenCommunityReady({ children }: { children: ReactNode }) {
  const { status, slug } = useCommunity();
  return status === "ready" && slug !== "" ? children : null;
}

export function renderEvents(
  access: PeopleAccess = manager,
  options: { strict?: boolean; initialState?: unknown; loaded?: boolean } = {},
): RenderResult & {
  router: ReturnType<typeof createMemoryRouter>;
  setLoaded: (loaded: boolean) => void;
} {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      {
        path: "/engagement/events",
        element:
          options.strict === true ? (
            <MountWhenCommunityReady>
              <EventsPage />
            </MountWhenCommunityReady>
          ) : (
            <EventsPage />
          ),
      },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    {
      initialEntries: [{ pathname: "/engagement/events", state: options.initialState ?? null }],
    },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const page = (loaded: boolean) => {
    const tree = (
      <PeopleAccessContext.Provider value={{ access, loaded }}>
        <CommunityProvider>
          <BillingStatusContext.Provider
            value={{
              status: {
                state: "ok",
                trial_end: null,
                grace_until: null,
                canView: true,
                canManage: true,
              },
              readiness: "ready",
              refresh: vi.fn(),
              returnMessage: null,
            }}
          >
            <ChooseCommunityControls />
            <RouterProvider router={router} />
          </BillingStatusContext.Provider>
        </CommunityProvider>
      </PeopleAccessContext.Provider>
    );
    return options.strict === true ? <StrictMode>{tree}</StrictMode> : tree;
  };
  const rendered = render(page(options.loaded ?? true));
  return {
    ...rendered,
    router,
    setLoaded: (loaded: boolean) => {
      rendered.rerender(page(loaded));
    },
  };
}

export { cleanup };

export const RSVPS_LIST = `${BASE}/rsvps/list`;
export const RSVPS_EXPORT = `${BASE}/rsvps/export`;
export const RSVPS_ADD = `${BASE}/rsvps/add`;
export const RSVPS_DELETE = `${BASE}/rsvps/delete`;
export const PEOPLE_LIST = "/v1/people/list";

export function makeRsvp(over: Partial<RsvpRow> = {}): RsvpRow {
  counter += 1;
  const n = String(counter).padStart(12, "0");
  return {
    id: `00000000-0000-4000-a000-${n}`,
    kind: "contact",
    name: `Contact ${counter}`,
    email: `contact${counter}@example.test`,
    phone: "0491 570 006",
    status: "attending",
    source: "staff",
    appliedAt: "2026-03-01",
    ...over,
  };
}

/** The answer of `rsvps/list`. The counts default to those of the rows given. */
export function reportBody(
  event: EventDetail,
  rows: readonly RsvpRow[],
  over: {
    page?: number;
    pageSize?: number;
    total?: number;
    stats?: Partial<RsvpStats>;
  } = {},
) {
  const count = (status: RsvpRow["status"]) => rows.filter((r) => r.status === status).length;
  const taken = rows.length - count("declined");
  return {
    event,
    stats: {
      total: rows.length,
      attending: count("attending"),
      pending: count("pending"),
      maybe: count("maybe"),
      declined: count("declined"),
      seatsLeft: event.capacity === null ? null : Math.max(0, event.capacity - taken),
      ...over.stats,
    },
    rsvps: rows,
    page: over.page ?? 1,
    pageSize: over.pageSize ?? 50,
    total: over.total ?? rows.length,
  };
}
