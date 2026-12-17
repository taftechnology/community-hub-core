import { cleanup, render, type RenderResult } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider, useCommunity } from "../community";
import type { NoticeRow } from "../notices-api";
import { NoticesPage } from "../notices";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";

export const SLUG = "parish-test";
export const OTHER_SLUG = "parish-other";

export interface Who {
  manage?: boolean;
  approve?: boolean;
  entitled?: boolean;
}

/** The capabilities a person holds: `manage`, `approve`, both or neither. */
export function accessFor({ manage = false, approve = false, entitled = true }: Who): PeopleAccess {
  return {
    permissions: {
      "people.view": true,
      "people.manage": true,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": false,
      "notices.manage": manage,
      "notices.approve": approve,
    },
    entitlements: {
      "people.directory": true,
      "people.households": true,
      "module.engagement": entitled,
    },
    userId: null,
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
    suspended: false,
  };
}

export const manageOnly = accessFor({ manage: true });
export const approveOnly = accessFor({ approve: true });
export const both = accessFor({ manage: true, approve: true });
export const neither = accessFor({});

let counter = 0;

export function makeNotice(over: Partial<NoticeRow> = {}): NoticeRow {
  counter += 1;
  const n = String(counter).padStart(12, "0");
  return {
    id: `00000000-0000-4000-8000-${n}`,
    title: `Notice ${counter}`,
    excerpt: `Excerpt of notice ${counter}`,
    category: "general",
    priority: "medium",
    status: "live",
    approvalStatus: "approved",
    isActive: true,
    pinned: false,
    publishDate: "2026-01-05",
    expiryDate: null,
    views: 0,
    author: "Ada Example",
    createdAt: "2026-01-04T00:00:00.000Z",
    updatedAt: `2026-01-04T00:00:${String(counter % 60).padStart(2, "0")}.000Z`,
    ...over,
  };
}

export function listBody(
  rows: readonly NoticeRow[],
  over: {
    page?: number;
    pageSize?: number;
    total?: number;
    timeZone?: string | null;
    stats?: { total: number; active: number; pending: number; pinned: number };
  } = {},
) {
  return {
    notices: rows,
    page: over.page ?? 1,
    pageSize: over.pageSize ?? 25,
    total: over.total ?? rows.length,
    timeZone: over.timeZone ?? null,
    stats: over.stats ?? {
      total: rows.length,
      active: rows.filter((r) => r.status === "live").length,
      pending: rows.filter((r) => r.approvalStatus === "pending").length,
      pinned: rows.filter((r) => r.pinned).length,
    },
  };
}

export function detailOf(row: NoticeRow, extra: { html?: string; link?: string | null } = {}) {
  return {
    ...row,
    html: extra.html ?? "<p>Body</p>",
    link: extra.link ?? null,
    approvedAt: row.approvalStatus === "approved" ? "2026-01-04T00:00:00.000Z" : null,
    rejectReason: null,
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

const BASE = "/v1/engagement/notices";
export const LIST = `${BASE}/list`;
export const VIEW = `${BASE}/view`;
export const EXPORT = `${BASE}/export`;
export const APPROVE = `${BASE}/approve`;
export const REJECT = `${BASE}/reject`;
export const PIN = `${BASE}/pin`;
export const UNPIN = `${BASE}/unpin`;
export const DUPLICATE = `${BASE}/duplicate`;
export const DELETE = `${BASE}/delete`;

export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

// A hidden control for each listed community, so a test can change community while the screen
// stays where it is (the admin has no other way to do it without leaving the page).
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

// The real shell shows the "loading your communities" screen until a community is ready and only
// then mounts the screen. React runs the effects of a component twice when it MOUNTS in StrictMode,
// not when it later updates, so a screen that is mounted before the community is known never has
// its list effect run twice. This keeps the screen unmounted until the community is chosen.
function MountWhenCommunityReady({ children }: { children: ReactNode }) {
  const { status, slug } = useCommunity();
  return status === "ready" && slug !== "" ? children : null;
}

export function renderNotices(
  access: PeopleAccess = both,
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
        path: "/engagement/notices",
        element:
          options.strict === true ? (
            <MountWhenCommunityReady>
              <NoticesPage />
            </MountWhenCommunityReady>
          ) : (
            <NoticesPage />
          ),
      },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    {
      initialEntries: [{ pathname: "/engagement/notices", state: options.initialState ?? null }],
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
