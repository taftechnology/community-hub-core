import { render, type RenderResult } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { MembershipPage } from "../membership";
import type {
  AttentionRequest,
  EmailLine,
  MemberDetail,
  MemberRow,
  MemberTerm,
  Plan,
  Template,
} from "../membership-api";
import { defaultAccess, PeopleAccessContext, type PeopleAccess } from "../people-access";
import { installCommunitiesList } from "./communities-list";
import {
  installApi as installAnyApi,
  json,
  OTHER_SLUG,
  SLUG,
  type Handler,
} from "./events-harness";
import { ChooseCommunityControls } from "./test-shell";

export { cleanup, deferred, json, OTHER_SLUG, SLUG } from "./events-harness";
export type { Handler } from "./events-harness";

export function accessFor({
  manage = true,
  entitled = true,
  suspended = false,
  view = true,
  create = true,
  send = true,
  email = true,
  refund = true,
  givingSettings = true,
  giving = true,
} = {}): PeopleAccess {
  return {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "membership.manage": manage,
      "people.view": view,
      "people.manage": create,
      "broadcasts.send": send,
      "giving.refund": refund,
      "giving.settings": givingSettings,
    },
    entitlements: {
      ...defaultAccess.entitlements,
      "module.membership": entitled,
      "communications.email": email,
      "module.giving": giving,
    },
    suspended,
  };
}

const BASE = "/v1/memberships";
export const LIST = `${BASE}/list`;
export const READ = `${BASE}/read`;
export const QUOTE = `${BASE}/quote`;
export const CREATE = `${BASE}/create`;
export const UPDATE = `${BASE}/update`;
export const RENEW = `${BASE}/renew`;
export const STATUS = `${BASE}/status`;
export const DELETE = `${BASE}/delete`;
export const PLANS = `${BASE}/plans/list`;
export const PLAN_CREATE = `${BASE}/plans/create`;
export const PLAN_UPDATE = `${BASE}/plans/update`;
export const PLAN_DELETE = `${BASE}/plans/delete`;
export const EMAILS = `${BASE}/emails/list`;
export const EMAILS_REMOVE = `${BASE}/emails/remove`;
export const TEMPLATES = `${BASE}/templates/list`;
export const TEMPLATE_SAVE = `${BASE}/templates/save`;
export const TEMPLATE_TEST = `${BASE}/templates/test`;
export const ATTENTION = `${BASE}/attention/list`;
export const RESOLVE = `${BASE}/attention/resolve`;
export const REMOVE = `${BASE}/attention/remove`;
export const REFUND = `${BASE}/payments/refund`;
export const CANCEL_REPEAT = `${BASE}/payments/cancel-repeat`;
export const RESEND = `${BASE}/payments/resend-receipt`;
export const SETTINGS_SAVE = `${BASE}/settings/save`;
export const FACTORS = "/v1/auth/second-factor";
export const FRESH = "/v1/auth/second-factor/fresh";
export const PEOPLE = "/v1/people/list";
export const PEOPLE_CREATE = "/v1/people/create";

let counter = 0;
export const uuid = () => `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

export const attentionBody = (
  requests: readonly AttentionRequest[],
  more: { nextCursor?: string | null; total?: number } = {},
) => ({
  requests: [...requests],
  nextCursor: more.nextCursor ?? null,
  total: more.total ?? requests.length,
});

/** The Members tab asks what needs attention; nothing does, unless a test says so. */
export function installApi(handlers: Record<string, Handler>) {
  return installAnyApi({ [ATTENTION]: () => json(200, attentionBody([])), ...handlers });
}

export function makeRequest(over: Partial<AttentionRequest> = {}): AttentionRequest {
  return {
    id: uuid(),
    name: "Pat Payer",
    email: "pat@example.com",
    phone: "0400000001",
    planName: "Family",
    planType: "annual",
    startsOn: "2026-07-01",
    endsOn: "2027-06-30",
    amountCents: 12000,
    takenCents: 12000,
    paidAt: "2026-07-01T01:00:00.000Z",
    refundedCents: 0,
    reason: "no_single_contact",
    repeats: false,
    canRefund: true,
    canFinish: true,
    canRemove: false,
    ...over,
  };
}

export function makePlan(over: Partial<Plan> = {}): Plan {
  return {
    id: uuid(),
    version: 1,
    name: "Family",
    type: "annual",
    priceCents: 12000,
    partYearPrice: false,
    termStartMonth: null,
    description: null,
    features: [],
    status: "published",
    activeMembers: 0,
    ...over,
  };
}

export function makeRow(over: Partial<MemberRow> = {}): MemberRow {
  const id = uuid();
  return {
    id,
    version: 1,
    number: `MEM${String(counter).padStart(6, "0")}`,
    personId: uuid(),
    name: `Alex Sample ${String(counter)}`,
    email: `alex${String(counter)}@example.com`,
    planId: uuid(),
    planName: "Family",
    planType: "annual",
    startsOn: "2026-07-01",
    endsOn: "2099-06-30",
    renewalDate: "2099-07-01",
    invoiceNumber: `INV${String(counter).padStart(6, "0")}`,
    status: "active",
    emailsEnabled: true,
    createdAt: "2026-07-01T01:00:00.000Z",
    ...over,
  };
}

export function makeTerm(over: Partial<MemberTerm> = {}): MemberTerm {
  return {
    id: uuid(),
    planId: uuid(),
    planName: "Family",
    planType: "annual",
    startsOn: "2026-07-01",
    endsOn: "2099-06-30",
    renewalDate: "2099-07-01",
    amountCents: 12000,
    invoiceNumber: "INV000001",
    createdAt: "2026-07-01T01:00:00.000Z",
    payment: null,
    ...over,
  };
}

export function makeDetail(over: Partial<MemberDetail> = {}): MemberDetail {
  const row = makeRow(over);
  return {
    ...row,
    phone: "0400000000",
    notes: null,
    terms: [
      makeTerm({
        planId: row.planId,
        planName: row.planName,
        startsOn: row.startsOn,
        endsOn: row.endsOn,
      }),
    ],
    repeat: null,
    ...over,
  };
}

export const listBody = (
  rows: readonly MemberRow[],
  more: { nextCursor?: string | null; timeZone?: string; cards?: object } = {},
) => ({
  memberships: [...rows],
  nextCursor: more.nextCursor ?? null,
  cards: {
    total: rows.length,
    joinedThisMonth: 0,
    active: rows.length,
    publishedPlans: 1,
    monthlyFeesCents: 0,
    ...more.cards,
  },
  timeZone: more.timeZone ?? "Australia/Sydney",
});

export function makeEmail(over: Partial<EmailLine> = {}): EmailLine {
  const id = uuid();
  return {
    id,
    membershipId: uuid(),
    kind: "welcome",
    status: "sent",
    reason: null,
    name: `Alex Sample ${String(counter)}`,
    email: `alex${String(counter)}@example.com`,
    date: "2026-07-01T01:00:00.000Z",
    ...over,
  };
}

export const emailsBody = (
  emails: readonly EmailLine[],
  more: { nextCursor?: string | null; sent?: number } = {},
) => ({
  emails: [...emails],
  nextCursor: more.nextCursor ?? null,
  sent: more.sent ?? emails.filter((line) => line.status === "sent").length,
});

export const templatesBody = (over: Partial<Record<Template["kind"], Partial<Template>>> = {}) => ({
  templates: (["welcome", "renewal", "expired"] as const).map((kind) => ({
    kind,
    enabled: true,
    subject: `${kind} subject`,
    body: `${kind} text for {{member_name}}`,
    ...over[kind],
  })),
});

export const quoteBody = (amountCents = 12000, startsOn = "2026-12-27") => ({
  startsOn,
  endsOn: "2027-12-26",
  renewalDate: "2027-12-27",
  amountCents,
});

export function renderMembership(
  access: PeopleAccess = accessFor(),
  billing: "ok" | "read_only" = "ok",
): RenderResult & { router: ReturnType<typeof createMemoryRouter> } {
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      { path: "/membership", element: <MembershipPage /> },
      { path: "/communication/broadcasts", element: <p>Broadcast Messages page</p> },
    ],
    { initialEntries: ["/membership"] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  const rendered = render(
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
  return { ...rendered, router };
}

/**
 * A fixed day as this Node writes it in en-AU. ICU versions spell some short months differently
 * ("Jul" or "July"). The day itself stays the one the test names: UTC, so no zone moves it.
 */
export function shownDay(isoDay: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDay}T00:00:00Z`));
}
