import { render, type RenderResult } from "@testing-library/react";
import type { BroadcastDetail, BroadcastRow } from "@community-hub/contracts/broadcasts";
import { createMemoryRouter, RouterProvider } from "react-router";

import { BroadcastsPage } from "../broadcasts";
import { CommunityProvider } from "../community";
import { PeopleAccessContext, type PeopleAccess, defaultAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./notices-harness";

export function accessFor({ send = true, entitled = true } = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: { ...defaultAccess.permissions, "broadcasts.send": send },
    entitlements: { ...defaultAccess.entitlements, "communications.email": entitled },
  };
}

const BASE = "/v1/broadcasts";
export const LIST = `${BASE}/list`;
export const READ = `${BASE}/read`;
export const COUNT = `${BASE}/audience-count`;
export const CREATE = `${BASE}/create`;
export const DELETE = `${BASE}/delete`;

export const ZONE = "Australia/Perth";

let counter = 0;

export function makeRow(over: Partial<BroadcastRow> = {}): BroadcastRow {
  counter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    status: "sent",
    stopReason: null,
    subject: `Subject ${String(counter)}`,
    sender: "Ada Example",
    scheduledAt: "2026-01-05T01:00:00.000Z",
    startedAt: "2026-01-05T01:00:05.000Z",
    finishedAt: "2026-01-05T01:30:00.000Z",
    counts: { people: 10, sent: 7, failed: 1, unsure: 2, notSent: 0 },
    ...over,
  };
}

export function listBody(
  rows: readonly BroadcastRow[],
  over: {
    nextCursor?: string | null;
    totals?: { total: number; sent: number; scheduled: number };
    sendingEnabled?: boolean;
    timeZone?: string;
  } = {},
) {
  return {
    broadcasts: rows,
    nextCursor: over.nextCursor ?? null,
    totals: over.totals ?? {
      total: rows.length,
      sent: rows.filter((r) => r.status === "sent").length,
      scheduled: rows.filter((r) => r.status === "scheduled").length,
    },
    sendingEnabled: over.sendingEnabled ?? true,
    timeZone: over.timeZone ?? ZONE,
  };
}

export function detailOf(row: BroadcastRow, over: Partial<BroadcastDetail> = {}): BroadcastDetail {
  return { ...row, body: "Hello all", mayHaveIt: 0, ...over };
}

export function renderBroadcasts(
  access: PeopleAccess = accessFor(),
  initialState: unknown = null,
): RenderResult & {
  router: ReturnType<typeof createMemoryRouter>;
} {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [{ path: "/communication/broadcasts", element: <BroadcastsPage /> }],
    { initialEntries: [{ pathname: "/communication/broadcasts", state: initialState }] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const rendered = render(
    <PeopleAccessContext.Provider value={{ access, loaded: true }}>
      <CommunityProvider>
        <RouterProvider router={router} />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  return { ...rendered, router };
}
