import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import type {
  ListedVolunteerDocument,
  VolunteerCheck,
  VolunteerDetail,
  VolunteerDocument,
  VolunteerRow,
} from "../volunteers-api";
import { VolunteersPage } from "../volunteers";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./events-harness";
import { ChooseCommunityControls } from "./test-shell";

export { cleanup, deferred, installApi, json, OTHER_SLUG, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export const ME = "00000000-0000-4000-8000-0000000000aa";

export function accessFor({
  manage = true,
  entitled = true,
  suspended = false,
} = {}): PeopleAccess {
  return {
    ...defaultAccess,
    userId: ME,
    permissions: { ...defaultAccess.permissions, "volunteers.manage": manage },
    entitlements: { ...defaultAccess.entitlements, "module.volunteers": entitled },
    suspended,
  };
}

const BASE = "/v1/volunteers";
export const LIST = `${BASE}/list`;
export const READ = `${BASE}/read`;
export const CREATE = `${BASE}/create`;
export const UPDATE = `${BASE}/update`;
export const STATUS = `${BASE}/status`;
export const DELETE = `${BASE}/delete`;
export const IDENTITY = `${BASE}/identity-checked`;
export const CHECK_ADD = `${BASE}/checks/add`;
export const CHECK_REMOVE = `${BASE}/checks/remove`;
export const CHECK_NUMBER = `${BASE}/checks/number`;
export const DOCS = `${BASE}/documents/list`;
export const ADD = `${BASE}/documents/add`;
export const OPEN = `${BASE}/documents/open`;
export const REMOVE = `${BASE}/documents/remove`;
export const UPLOADS = "/v1/files/uploads";
export const COMPLETE = "/v1/files/uploads/complete";

let counter = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

export function makeRow(over: Partial<VolunteerRow> = {}): VolunteerRow {
  const id = uuid();
  return {
    id,
    version: 1,
    name: `Alex Sample ${String(counter)}`,
    email: `alex${String(counter)}@example.com`,
    phone: "0400000000",
    contactDeleted: false,
    roleTitle: "Reader",
    ministryAreas: ["hospitality"],
    worksWithChildren: false,
    status: "pending_review",
    check: null,
    createdAt: "2026-12-10T01:00:00.000Z",
    ...over,
  };
}

export function makeDetail(over: Partial<VolunteerDetail> = {}): VolunteerDetail {
  return {
    ...makeRow(),
    birthDate: "1990-05-01",
    previousNames: null,
    emergencyContact: null,
    notes: null,
    statusChangedAt: null,
    statusChangedBy: null,
    identityCheckedAt: null,
    identityCheckedBy: null,
    checks: [],
    ...over,
  };
}

export function makeCheck(over: Partial<VolunteerCheck> = {}): VolunteerCheck {
  return {
    id: uuid(),
    kind: "working_with_children",
    state: "NSW",
    hasNumber: true,
    result: "cleared",
    checkedOn: "2026-12-01",
    expiresOn: "2029-12-01",
    checkedName: "Alex Sample",
    checkedBirthDate: "1990-05-01",
    recordedBy: ME,
    createdAt: "2026-12-01T01:00:00.000Z",
    ...over,
  };
}

export function makeDocument(over: Partial<VolunteerDocument> = {}): VolunteerDocument {
  return {
    id: uuid(),
    volunteerId: uuid(),
    name: `Certificate ${String(counter)}.pdf`,
    contentType: "application/pdf",
    sizeBytes: 2048,
    createdAt: "2026-12-10T01:00:00.000Z",
    ...over,
  };
}

export const makeListed = (
  over: Partial<ListedVolunteerDocument> = {},
): ListedVolunteerDocument => ({
  ...makeDocument(),
  volunteerName: "Alex Sample",
  ...over,
});

export const listBody = (rows: readonly VolunteerRow[], timeZone = "Australia/Sydney") => ({
  volunteers: [...rows],
  timeZone,
});

export const docsBody = (
  documents: readonly ListedVolunteerDocument[],
  next: { createdAt: string; id: string } | null = null,
) => ({ documents: [...documents], next, timeZone: "Australia/Sydney" });

/** The store's side of an upload: every send answers 204 at once. */
export function stubStore(): void {
  class Store {
    upload = {};
    status = 204;
    onload: (() => void) | null = null;
    open() {}
    send() {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("XMLHttpRequest", Store);
}

export function renderVolunteers(
  access: PeopleAccess = accessFor(),
  billing: "ok" | "read_only" = "ok",
): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter([{ path: "/volunteers", element: <VolunteersPage /> }], {
    initialEntries: ["/volunteers"],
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
            refresh: vi.fn(async () => {}),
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
