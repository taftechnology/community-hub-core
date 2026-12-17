import { cleanup, render, type RenderResult } from "@testing-library/react";
import { type ReactNode, StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider, useCommunity } from "../community";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { BulletinsPage } from "../bulletins";
import { installCommunitiesList } from "./communities-list";
import { ChooseCommunityControls } from "./test-shell";

export const SLUG = "parish-test";
export const OTHER_SLUG = "parish-other";

export const manageAccess: PeopleAccess = {
  permissions: {
    "people.view": true,
    "people.manage": true,
    "people.restricted.read": false,
    "people.delete": false,
    "service_times.manage": true,
    "bulletins.manage": true,
  },
  entitlements: { "people.directory": true, "people.households": true, "module.engagement": true },
  userId: null,
  roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
  suspended: false,
};

export interface TestRow {
  id: string;
  title: string;
  kind: "pdf" | "text";
  status: "draft" | "scheduled" | "published" | "archived";
  publishDate: string;
  publishAt: string | null;
  publishedAt: string | null;
  views: number;
  downloads: number;
  author: string;
  createdAt: string;
}

let counter = 0;

export function makeRow(over: Partial<TestRow> = {}): TestRow {
  counter += 1;
  const n = String(counter).padStart(12, "0");
  return {
    id: `00000000-0000-4000-8000-${n}`,
    title: `Bulletin ${counter}`,
    kind: "pdf",
    status: "published",
    publishDate: "2026-12-01",
    publishAt: null,
    publishedAt: "2026-12-01T00:00:00.000Z",
    views: 0,
    downloads: 0,
    author: "Ada Example",
    createdAt: "2026-11-30T00:00:00.000Z",
    ...over,
  };
}

export function listBody(rows: TestRow[]) {
  return {
    bulletins: rows,
    stats: {
      total: rows.length,
      published: rows.filter((r) => r.status === "published").length,
      draft: rows.filter((r) => r.status === "draft").length,
      views: rows.reduce((sum, r) => sum + r.views, 0),
      downloads: rows.reduce((sum, r) => sum + r.downloads, 0),
    },
    pendingRemovals: 0,
  };
}

export function detailOf(
  row: TestRow,
  extra: { html?: string | null; fileId?: string | null } = {},
) {
  return { ...row, html: extra.html ?? null, fileId: extra.fileId ?? null };
}

export function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export type Handler = (body: Record<string, unknown>) => Response | Promise<Response>;

export interface Call {
  path: string;
  body: Record<string, unknown>;
}

/** Answers each API path from `handlers`; any other path fails the test. */
export function installApi(handlers: Record<string, Handler>): {
  calls: Call[];
  calledPaths: () => string[];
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
  return { calls, calledPaths: () => calls.map((c) => c.path) };
}

export const LIST = "/v1/engagement/bulletins/list";
export const GET = "/v1/engagement/bulletins/get";
export const VIEW = "/v1/engagement/bulletins/view";
export const OPEN = "/v1/engagement/bulletins/open";
export const DOWNLOAD = "/v1/engagement/bulletins/download";
export const SAVE = "/v1/engagement/bulletins/save";
export const SET_STATUS = "/v1/engagement/bulletins/set-status";
export const DUPLICATE = "/v1/engagement/bulletins/duplicate";
export const DELETE = "/v1/engagement/bulletins/delete";
export const FILES_UPLOADS = "/v1/files/uploads";
export const FILES_COMPLETE = "/v1/files/uploads/complete";

// The real shell shows the "loading your communities" screen until a community is ready and only
// then mounts the screen, so a mount effect never runs before the community is known.
function MountWhenCommunityReady({ children }: { children: ReactNode }) {
  const { status, slug } = useCommunity();
  return status === "ready" && slug !== "" ? children : null;
}

export function renderBulletins(
  access: PeopleAccess = manageAccess,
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
        path: "/engagement/bulletins",
        element:
          options.strict === true ? (
            <MountWhenCommunityReady>
              <BulletinsPage />
            </MountWhenCommunityReady>
          ) : (
            <BulletinsPage />
          ),
      },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    {
      initialEntries: [{ pathname: "/engagement/bulletins", state: options.initialState ?? null }],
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

/** A stand-in for XMLHttpRequest that a test drives by hand. */
export class FakeXhr {
  static instances: FakeXhr[] = [];
  method = "";
  url = "";
  body: FormData | null = null;
  status = 0;
  headers: string[] = [];
  aborted = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  upload: {
    onprogress:
      ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
  } = {
    onprogress: null,
  };

  constructor() {
    FakeXhr.instances.push(this);
  }
  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string): void {
    this.headers.push(name);
  }
  send(body: FormData): void {
    this.body = body;
  }
  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }
  progress(loaded: number, total: number): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total });
  }
  finish(status: number): void {
    this.status = status;
    this.onload?.();
  }
  static reset(): void {
    FakeXhr.instances = [];
  }
}
