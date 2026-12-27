import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import type { ListedDocument, ParishRecord, RecordDocument } from "../records-api";
import { RecordsPage } from "../records";
import { installCommunitiesList } from "./communities-list";
import { OTHER_SLUG, SLUG } from "./events-harness";
import { ChooseCommunityControls } from "./test-shell";

export { cleanup, deferred, installApi, json, OTHER_SLUG, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export function accessFor({
  manage = true,
  entitled = true,
  suspended = false,
} = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: { ...defaultAccess.permissions, "records.manage": manage },
    entitlements: { ...defaultAccess.entitlements, "module.records": entitled },
    suspended,
  };
}

const BASE = "/v1/records";
export const LIST = `${BASE}/list`;
export const READ = `${BASE}/read`;
export const CREATE = `${BASE}/create`;
export const UPDATE = `${BASE}/update`;
export const DELETE = `${BASE}/delete`;
export const DOCS = `${BASE}/documents/list`;
export const ADD = `${BASE}/documents/add`;
export const OPEN = `${BASE}/documents/open`;
export const REMOVE = `${BASE}/documents/remove`;
export const UPLOADS = "/v1/files/uploads";
export const COMPLETE = "/v1/files/uploads/complete";

let counter = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

export function makeRecord(over: Partial<ParishRecord> = {}): ParishRecord {
  return {
    id: uuid(),
    version: 1,
    title: `Building insurance ${String(counter)}`,
    dueDate: "2027-03-12",
    notifyBeforeDays: 5,
    autoRenewal: false,
    state: "open",
    status: "upcoming",
    createdAt: "2026-12-10T01:00:00.000Z",
    ...over,
  };
}

export function makeDocument(over: Partial<RecordDocument> = {}): RecordDocument {
  return {
    id: uuid(),
    recordId: uuid(),
    name: `Policy ${String(counter)}.pdf`,
    contentType: "application/pdf",
    sizeBytes: 2048,
    createdAt: "2026-12-10T01:00:00.000Z",
    ...over,
  };
}

export const makeListed = (over: Partial<ListedDocument> = {}): ListedDocument => ({
  ...makeDocument(),
  recordTitle: "Building insurance",
  ...over,
});

export const listBody = (records: readonly ParishRecord[], timeZone = "Australia/Sydney") => ({
  records: [...records],
  timeZone,
});

export const docsBody = (
  documents: readonly ListedDocument[],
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

export function renderRecords(
  access: PeopleAccess = accessFor(),
  billing: "ok" | "read_only" = "ok",
): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter([{ path: "/records", element: <RecordsPage /> }], {
    initialEntries: ["/records"],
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
