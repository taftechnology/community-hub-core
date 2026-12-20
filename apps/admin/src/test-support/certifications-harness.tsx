import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CertificationsPage } from "../certifications";
import type { CertificationRow, CertificationsList } from "../certifications-api";
import { CommunityProvider } from "../community";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./events-harness";

export { cleanup, deferred, installApi, json, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export interface Who {
  manage?: boolean;
  entitled?: boolean;
  communityAdmin?: boolean;
}

export function accessFor({
  manage = false,
  entitled = true,
  communityAdmin = false,
}: Who): PeopleAccess {
  return {
    permissions: {
      "people.view": false,
      "people.manage": false,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": false,
      "certifications.manage": manage,
    },
    entitlements: {
      "people.directory": false,
      "people.households": entitled,
      "module.engagement": false,
    },
    userId: null,
    roles: { communityAdmin, orgOwner: false, orgAdmin: false },
    suspended: false,
  };
}

export const manager = accessFor({ manage: true });
export const admin = accessFor({ manage: true, communityAdmin: true });
export const unentitled = accessFor({ manage: true, entitled: false });
export const noAccess = accessFor({});

const BASE = "/v1/certifications";
export const LIST = `${BASE}/list`;
export const READ = `${BASE}/read`;
export const STATUS = `${BASE}/status`;
export const ATTACH = `${BASE}/attach`;
export const OPEN = `${BASE}/open`;
export const DELETE = `${BASE}/delete`;
export const CHILD_VIEW = `${BASE}/child-field/view`;
export const SECOND_FACTOR = "/v1/auth/second-factor";
export const FRESH = "/v1/auth/second-factor/fresh";

let counter = 0;

export function makeRow(over: Partial<CertificationRow> = {}): CertificationRow {
  counter += 1;
  const n = String(counter).padStart(6, "0");
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    referenceNo: `REQ-${n}`,
    isChild: false,
    documentType: "Baptismal Certificate",
    deliveryMethod: "EMAIL",
    status: "PENDING",
    estimatedDays: 5,
    hasPdf: false,
    createdAt: "2026-12-10T01:00:00.000Z",
    requester: { name: `Sentinel Alpha ${n}`, email: `sentinel.${n}@example.org`, deleted: false },
    ...over,
  };
}

export function makeChildRow(over: Partial<CertificationRow> = {}): CertificationRow {
  return makeRow({ isChild: true, documentType: null, ...over });
}

export function listBody(
  rows: readonly CertificationRow[],
  over: Partial<Omit<CertificationsList, "rows">> = {},
): CertificationsList {
  return {
    rows: [...rows],
    truncated: false,
    stats: { total: rows.length, pending: 0, processing: 0, completed: 0 },
    timeZone: null,
    ...over,
  };
}

export function renderCertifications(access: PeopleAccess = manager): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      { path: "/certifications", element: <CertificationsPage /> },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    { initialEntries: ["/certifications"] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  return render(
    <PeopleAccessContext.Provider value={{ access, loaded: true }}>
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
          <RouterProvider router={router} />
        </BillingStatusContext.Provider>
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}
