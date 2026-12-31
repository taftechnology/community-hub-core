import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import { WebsitePage } from "../website";
import type { Website } from "../website-api";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./events-harness";
import { ChooseCommunityControls } from "./test-shell";

export { cleanup, deferred, installApi, json, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

const BASE = "/v1/website";
export const GET = `${BASE}/get`;
export const CHECK = `${BASE}/address/check`;
export const CREATE = `${BASE}/create`;
export const REMOVE = `${BASE}/remove`;

export function websiteAccess({
  manage = true,
  edit = true,
  entitled = true,
  suspended = false,
} = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "website.manage": manage,
      "website.edit": edit,
    },
    entitlements: { ...defaultAccess.entitlements, "website.jellycube": entitled },
    suspended,
  };
}

export const website = (over: Partial<Website> = {}): Website => ({
  state: "none",
  label: null,
  address: null,
  problem: null,
  percent: null,
  stage: null,
  publishedAt: null,
  reachable: true,
  suggestedLabel: "st-anne",
  ...over,
});

export const made = (over: Partial<Website> = {}): Website =>
  website({ state: "ready", label: "st-anne", address: "https://st-anne.example.test", ...over });

export function renderWebsite(
  access: PeopleAccess = websiteAccess(),
  billing: "ok" | "read_only" = "ok",
  refresh: () => Promise<void> = vi.fn(async () => {}),
): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter([{ path: "/website", element: <WebsitePage /> }], {
    initialEntries: ["/website"],
  });
  installCommunitiesList([SLUG, OTHER_SLUG]);
  return render(
    <PeopleAccessContext.Provider value={{ access, loaded: true }}>
      <CommunityProvider>
        <BillingStatusContext.Provider
          value={{
            status: {
              state: billing,
              trial_end: null,
              grace_until: null,
              canView: true,
              canManage: true,
            },
            readiness: "ready",
            refresh,
            returnMessage: null,
          }}
        >
          <ChooseCommunityControls />
          <RouterProvider router={router} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}
