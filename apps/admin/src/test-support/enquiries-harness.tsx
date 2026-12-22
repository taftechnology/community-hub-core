import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider, useCommunity } from "../community";
import { EnquiriesPage } from "../enquiries";
import type { EnquiriesList, EnquiriesSummary, EnquiryDetail, EnquiryRow } from "../enquiries-api";
import { PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./events-harness";

export { cleanup, csv, deferred, installApi, json, OTHER_SLUG, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export interface Who {
  view?: boolean;
  export?: boolean;
  entitled?: boolean;
  communityAdmin?: boolean;
  restricted?: boolean;
  peopleView?: boolean;
  manage?: boolean;
}

/** The capabilities a viewer holds. `entitled` is `module.forms`. */
export function accessFor({
  view = false,
  export: exportable = false,
  entitled = true,
  communityAdmin = false,
  restricted = false,
  peopleView = false,
  manage = false,
}: Who): PeopleAccess {
  return {
    permissions: {
      "people.view": peopleView,
      "people.manage": false,
      "people.restricted.read": restricted,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": false,
      "forms.manage": manage,
      "enquiries.view": view,
      "enquiries.export": exportable,
    },
    entitlements: {
      "people.directory": true,
      "people.households": true,
      "module.engagement": true,
      "module.forms": entitled,
    },
    userId: null,
    roles: { communityAdmin, orgOwner: false, orgAdmin: false },
    suspended: false,
  };
}

export const reader = accessFor({ view: true });
export const exporter = accessFor({ view: true, export: true });
export const communityAdmin = accessFor({ view: true, export: true, communityAdmin: true });
export const unentitledReader = accessFor({ view: true, entitled: false });
export const noAccess = accessFor({});

const BASE = "/v1/enquiries";
export const LIST = `${BASE}/list`;
export const SUMMARY = `${BASE}/summary`;
export const GET = `${BASE}/get`;
export const EXPORT = `${BASE}/export`;
export const DELETE = `${BASE}/delete`;
export const CHILD_VIEW = `${BASE}/child-field/view`;
export const CHILD_OPEN = `${BASE}/child-attachment/open`;
export const ATTACHMENT_OPEN = `${BASE}/attachment/open`;
export const FORMS_LIST = "/v1/forms/list";
export const SECOND_FACTOR = "/v1/auth/second-factor";
export const FRESH = "/v1/auth/second-factor/fresh";

let counter = 0;

function nextId(prefix: string): string {
  counter += 1;
  return `${prefix}-${String(counter).padStart(12, "0")}`;
}

export function makeRow(over: Partial<EnquiryRow> = {}): EnquiryRow {
  counter += 1;
  return {
    id: `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`,
    reference: `20261215-A${String(counter).padStart(5, "0")}`,
    formId: "00000000-0000-4000-8000-0000000000f1",
    formTitle: "Contact Us",
    submittedAt: "2026-12-10T01:00:00.000Z",
    isMinor: false,
    name: `Sentinel Alpha ${counter}`,
    email: `sentinel.${counter}@example.org`,
    phone: "0491 570 101",
    ...over,
  };
}

export function makeChildRow(over: Partial<EnquiryRow> = {}): EnquiryRow {
  return makeRow({ isMinor: true, name: null, email: null, phone: null, ...over });
}

export function listBody(
  rows: readonly EnquiryRow[],
  over: { total?: number; nextCursor?: string | null } = {},
): EnquiriesList {
  return {
    rows: [...rows],
    total: over.total ?? rows.length,
    nextCursor: over.nextCursor ?? null,
  };
}

export function summaryBody(over: Partial<EnquiriesSummary> = {}): EnquiriesSummary {
  return { total: 7, thisWeek: 3, today: 1, ...over };
}

export function detailOf(row: EnquiryRow, over: Partial<EnquiryDetail> = {}): EnquiryDetail {
  return {
    id: row.id,
    reference: row.reference,
    formId: row.formId,
    formTitle: row.formTitle,
    versionNumber: 2,
    submittedAt: row.submittedAt,
    isMinor: row.isMinor,
    personId: null,
    view: row.isMinor
      ? { kind: "child", fields: [] }
      : {
          kind: "adult",
          items: [
            { kind: "heading", key: nextId("h"), text: "About you" },
            {
              kind: "answer",
              key: "k-name",
              type: "name",
              label: "Your name",
              state: "answered",
              text: "Sentinel Alpha",
              value: { first: "Sentinel", last: "Alpha" },
            },
            {
              kind: "answer",
              key: "k-note",
              type: "textarea",
              label: "Your message",
              state: "empty",
            },
          ],
        },
    ...over,
  };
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

export function renderEnquiries(
  access: PeopleAccess = reader,
  options: { initialState?: unknown; loaded?: boolean } = {},
): RenderResult & {
  router: ReturnType<typeof createMemoryRouter>;
  setLoaded: (loaded: boolean) => void;
  setAccess: (access: PeopleAccess) => void;
} {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      { path: "/enquiries", element: <EnquiriesPage /> },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    {
      initialEntries: [{ pathname: "/enquiries", state: options.initialState ?? null }],
    },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  let current = { access, loaded: options.loaded ?? true };
  const page = () => (
    <PeopleAccessContext.Provider value={{ access: current.access, loaded: current.loaded }}>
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
  const rendered = render(page());
  return {
    ...rendered,
    router,
    setLoaded: (loaded: boolean) => {
      current = { ...current, loaded };
      rendered.rerender(page());
    },
    setAccess: (next: PeopleAccess) => {
      current = { ...current, access: next };
      rendered.rerender(page());
    },
  };
}
