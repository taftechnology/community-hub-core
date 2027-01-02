import { cleanup, render, type RenderResult } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";

import { CommunityProvider, useCommunity } from "../community";
import type { DonationDetail, DonationRow } from "../giving/api";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";

export { cleanup };
export { installApi, json, type Handler } from "./notices-harness";

export const SLUG = "parish-test";

export interface Who {
  view?: boolean;
  manage?: boolean;
  refund?: boolean;
  export?: boolean;
  settings?: boolean;
  entitled?: boolean;
  /** May see contacts, in a community that has them. */
  people?: boolean;
}

/** The capabilities a person holds. Everything is false unless named. */
export function givingAccess(who: Who = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "giving.view": who.view ?? false,
      "giving.manage": who.manage ?? false,
      "giving.refund": who.refund ?? false,
      "giving.export": who.export ?? false,
      "giving.settings": who.settings ?? false,
      "people.view": who.people ?? false,
    },
    entitlements: {
      ...defaultAccess.entitlements,
      "module.giving": who.entitled ?? true,
      "people.directory": who.people ?? false,
    },
  };
}

export const everything = givingAccess({
  view: true,
  manage: true,
  refund: true,
  export: true,
  settings: true,
});
export const viewOnly = givingAccess({ view: true });

// The screen mounts once a community is ready, as it does in the real shell.
function MountWhenReady({ children }: { children: ReactNode }) {
  const { status, slug } = useCommunity();
  return status === "ready" && slug !== "" ? children : null;
}

export function renderGiving(element: ReactNode, access: PeopleAccess = everything): RenderResult {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG]);
  const router = createMemoryRouter([
    { path: "/", element: <MountWhenReady>{element}</MountWhenReady> },
  ]);
  return render(
    <PeopleAccessContext.Provider value={{ access }}>
      <CommunityProvider>
        <RouterProvider router={router} />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
}

let counter = 0;
const id = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

export function donationRow(over: Partial<DonationRow> = {}): DonationRow {
  return {
    id: id(),
    donor: "Ada Example",
    anonymous: false,
    campaignId: id(),
    campaignTitle: "Roof appeal",
    campaignDeleted: false,
    frequency: "once",
    amountCents: 5000,
    refundedCents: 0,
    status: "paid",
    createdAt: "2026-12-10T01:00:00.000Z",
    receiptStatus: "sent",
    receiptNumber: "R-1",
    method: "card",
    ...over,
  };
}

export function donationDetail(over: Partial<DonationDetail> = {}): DonationDetail {
  return {
    ...donationRow(),
    donorName: "Ada Example",
    donorEmail: "ada@example.test",
    reference: "gv_synth_1",
    splits: [],
    receiptSentAt: "2026-12-10T01:05:00.000Z",
    refunds: [],
    refundableCents: 5000,
    pendingRefund: null,
    recurring: null,
    note: null,
    ...over,
  };
}
