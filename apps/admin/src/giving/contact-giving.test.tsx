import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { createMemoryRouter, Link, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AllContactsPage } from "../all-contacts";
import { BillingStatusContext } from "../billing-status";
import { CommunityProvider } from "../community";
import { defaultAccess, type PeopleAccess, PeopleAccessContext } from "../people-access";
import { chooseCommunity, installCommunitiesList } from "../test-support/communities-list";
import { deferred, installApi, json, type Handler } from "../test-support/events-harness";
import { ChooseCommunityControls } from "../test-support/test-shell";

// Everything here is synthetic.

const SLUG = "parish-test";
const OTHER_SLUG = "parish-other";
const MARY = "00000000-0000-4000-8000-0000000000b1";
const NOEL = "00000000-0000-4000-8000-0000000000b2";
const GIFT = "00000000-0000-4000-8000-0000000000c1";

const CONTACT = "/v1/giving/contact";
const READ = "/v1/giving/statement/read";

const gift = (over: Record<string, unknown> = {}) => ({
  id: GIFT,
  receivedOn: "2026-08-03",
  campaignTitle: "Roof appeal",
  method: "cheque",
  amountCents: 10_000_000,
  refundedCents: 0,
  status: "paid",
  receiptNumber: "R12",
  ...over,
});

const gifts = (rows: unknown[] = [gift()], over: Record<string, unknown> = {}) =>
  json(200, {
    financialYear: 2027,
    thisYearCents: 12_500,
    lastYearCents: 0,
    gifts: rows,
    ...over,
  });

type Options = {
  view?: boolean;
  manage?: boolean;
  people?: boolean;
  entitled?: boolean;
  minor?: boolean;
  support?: boolean;
  api?: Record<string, Handler>;
};

function show(options: Options = {}) {
  const access: PeopleAccess = {
    ...defaultAccess,
    permissions: {
      ...defaultAccess.permissions,
      "people.view": options.people ?? true,
      "giving.view": options.view ?? true,
      "giving.manage": options.manage ?? true,
    },
    entitlements: {
      ...defaultAccess.entitlements,
      "people.directory": true,
      "module.giving": options.entitled ?? true,
    },
    ...(options.support === true ? { supportSession: { communityName: "Test" } } : {}),
  };
  const api = installApi({
    "/v1/people/list": () => json(200, { items: [], nextCursor: null }),
    "/v1/people/summary": () => json(500),
    "/v1/people/read": (body) =>
      json(200, {
        personId: body.personId,
        isMinor: options.minor === true,
        givenName: body.personId === MARY ? "Mary" : "Noel",
        familyName: "Quill",
        version: 1,
        status: "active",
        source: "manual",
      }),
    "/v1/people/activity": () => json(200, { items: [] }),
    "/v1/newsletter/subscribers/status": () => json(500),
    [CONTACT]: () => gifts(),
    ...options.api,
  });
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  const router = createMemoryRouter(
    [
      {
        path: "/contacts",
        element: (
          <>
            <Link to={`/contacts?person=${NOEL}`}>Open Noel</Link>
            <AllContactsPage />
          </>
        ),
      },
    ],
    { initialEntries: [`/contacts?person=${MARY}`] },
  );
  installCommunitiesList([SLUG, OTHER_SLUG]);
  render(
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
  return { api, router };
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const openPanel = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Show giving" }));
};

async function axeFindsNothing(): Promise<void> {
  const results = await axe.run(document.body, { rules: { region: { enabled: false } } });
  expect(results.violations.map((v) => v.id)).toEqual([]);
}

describe("Giving on a contact's page", () => {
  it("is closed at first and asks for nothing until Show giving is pressed", async () => {
    const { api, router } = show();
    await screen.findByRole("button", { name: "Show giving" });
    await act(async () => {});
    expect(api.count(CONTACT)).toBe(0);
    await openPanel();
    expect(await screen.findByText("This financial year (2026-27): $125.00")).toBeTruthy();
    expect(screen.getByText("Last financial year (2025-26): $0.00")).toBeTruthy();
    const table = screen.getByRole("table", { name: "Gifts from this contact" });
    for (const words of ["3 Aug 2026", "Roof appeal", "Cheque", "$100,000.00", "R12", "Paid"]) {
      expect(within(table).getByText(words)).toBeTruthy();
    }
    expect(screen.queryByText(/newest 100/)).toBeNull();
    expect(api.calls.find((call) => call.path === CONTACT)?.body).toEqual({
      communitySlug: SLUG,
      personId: MARY,
    });
    expect(JSON.stringify(router.state.location)).not.toContain("giving");
    await axeFindsNothing();
    fireEvent.click(screen.getByRole("button", { name: "Hide giving" }));
    expect(screen.queryByRole("table", { name: "Gifts from this contact" })).toBeNull();
  });

  it.each<[string, Options]>([
    ["without people.view", { people: false }],
    ["without giving.view", { view: false }],
    ["without the Giving module", { entitled: false }],
    ["for a child", { minor: true }],
    ["in a support session", { support: true }],
  ])("is not shown %s", async (_name, options) => {
    const { api } = show(options);
    await act(async () => {});
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Show giving" })).toBeNull();
    expect(api.count(CONTACT)).toBe(0);
  });

  it("offers Yearly statement with giving.manage only", async () => {
    show({ manage: false });
    await openPanel();
    await screen.findByText("This financial year (2026-27): $125.00");
    expect(screen.queryByRole("button", { name: "Yearly statement" })).toBeNull();
  });

  it("says when only the newest 100 are listed", async () => {
    const rows = Array.from({ length: 100 }, (_, index) =>
      gift({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}` }),
    );
    show({ api: { [CONTACT]: () => gifts(rows) } });
    await openPanel();
    expect(await screen.findByText("Only the newest 100 gifts are shown.")).toBeTruthy();
  });

  it("says when there are none, and offers to try again after a failure", async () => {
    let calls = 0;
    show({ api: { [CONTACT]: () => (++calls === 1 ? json(500, {}) : gifts([])) } });
    await openPanel();
    expect(await screen.findByText("Giving could not be loaded")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No gifts are linked to this contact.")).toBeTruthy();
  });

  it("closes for another contact and never shows a late answer for the earlier one", async () => {
    const late = deferred<Response>();
    const { api } = show({
      api: { [CONTACT]: (body) => (body.personId === MARY ? late.promise : gifts([])) },
    });
    await openPanel();
    fireEvent.click(screen.getByRole("link", { name: "Open Noel" }));
    await screen.findByText("Noel");
    await screen.findByRole("button", { name: "Show giving" });
    await openPanel();
    await screen.findByText("No gifts are linked to this contact.");
    await act(async () => {
      late.resolve(gifts());
    });
    expect(screen.queryByText("Roof appeal")).toBeNull();
    expect(api.count(CONTACT)).toBe(2);
  });

  it("closes when the community changes", async () => {
    show();
    await openPanel();
    await screen.findByText("Roof appeal");
    await chooseCommunity(OTHER_SLUG);
    expect(screen.queryByText("Roof appeal")).toBeNull();
  });

  it("shows the contact's statement in place of the page and comes back to its button", async () => {
    const { api } = show({
      api: {
        [READ]: () =>
          json(200, {
            financialYear: 2027,
            years: [],
            madeOn: "2027-01-01",
            donorName: "Mary Quill",
            email: null,
            legalName: "Test Parish",
            abn: null,
            lines: [],
            totalCents: 0,
            subject: "Your giving statement",
            text: "Giving statement 2026-27",
          }),
      },
    });
    await openPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Yearly statement" }));
    expect(await screen.findByText("No gifts in this year.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Contact Details" })).toBeNull();
    expect(api.calls.find((call) => call.path === READ)?.body).toEqual({
      communitySlug: SLUG,
      personId: MARY,
    });
    fireEvent.click(screen.getByRole("button", { name: "Back to the contact" }));
    expect(document.activeElement).toBe(
      await screen.findByRole("button", { name: "Yearly statement" }),
    );
  });
});
