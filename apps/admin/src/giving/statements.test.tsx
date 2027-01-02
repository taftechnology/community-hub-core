import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { CommunityProvider, useCommunity } from "../community";
import { type PeopleAccess, PeopleAccessContext } from "../people-access";
import {
  chooseCommunity,
  communitiesLoaded,
  installCommunitiesList,
} from "../test-support/communities-list";
import { ChooseCommunityControls } from "../test-support/test-shell";
import {
  cleanup,
  givingAccess,
  installApi,
  json,
  renderGiving,
  SLUG,
  type Handler,
} from "../test-support/giving-harness";
import { formatPlainDay } from "./api";
import { DonationsPage } from "./donations";

const DONATIONS = "/v1/giving/donations/list";
const LIST = "/v1/giving/statements/list";
const START = "/v1/giving/statements/start";
const STOP = "/v1/giving/statements/stop";
const SETTLE = "/v1/giving/statements/settle";
const PRINT = "/v1/giving/statements/print";
const READ = "/v1/giving/statement/read";

const OTHER = "parish-other";
const ID = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`;

const staff = givingAccess({ view: true, manage: true, people: true });

let visibility: DocumentVisibilityState = "visible";

beforeEach(() => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  vi.spyOn(window, "print").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const STATES = {
  to_email: 0,
  to_print: 0,
  waiting: 0,
  sent: 0,
  changed: 0,
  not_sent: 0,
  unsure: 0,
};

const donor = (n: number, over: Record<string, unknown> = {}) => ({
  key: ID(n),
  personId: ID(n),
  donationId: null,
  name: `Donor ${String(n)}`,
  gifts: 2,
  totalCents: 5000,
  state: "to_email",
  sentOn: null,
  ...over,
});

const run = (over: Record<string, unknown> = {}) => ({
  financialYear: 2027,
  startedAt: "2027-08-02T02:00:00.000Z",
  endedAt: null,
  endReason: null,
  waiting: 200,
  sent: 12,
  failed: 0,
  unsure: 0,
  held: false,
  ...over,
});

interface Answer {
  states?: Partial<typeof STATES>;
  nobodyGifts?: number;
  deletedContacts?: number;
  mixedAddresses?: number;
  changedToEmail?: number;
  donors?: unknown[];
  nextCursor?: string | null;
  run?: unknown;
  financialYear?: number | null;
  years?: number[];
  legalNameMissing?: boolean;
}

const body = (over: Answer = {}) => ({
  financialYear: over.financialYear === undefined ? 2027 : over.financialYear,
  years: over.years ?? [2027, 2025],
  legalNameMissing: over.legalNameMissing ?? false,
  counts: {
    states: { ...STATES, ...over.states },
    nobodyGifts: over.nobodyGifts ?? 0,
    deletedContacts: over.deletedContacts ?? 0,
    mixedAddresses: over.mixedAddresses ?? 0,
    changedToEmail: over.changedToEmail ?? 0,
  },
  donors: over.donors ?? [],
  nextCursor: over.nextCursor ?? null,
  run: over.run ?? null,
});

const answers = (over: Answer = {}): Handler => {
  return (request) =>
    json(200, body(request.progressOnly === true ? { ...over, donors: [] } : over));
};

const ready = (over: Answer = {}): Answer => ({
  states: { to_email: 212, to_print: 14, changed: 9 },
  changedToEmail: 8,
  donors: [donor(1)],
  ...over,
});

const handlers = (more: Record<string, Handler>): Record<string, Handler> => ({
  [DONATIONS]: () => json(200, { donations: [], page: 1, pageSize: 25, total: 0 }),
  [LIST]: answers(ready()),
  ...more,
});

const press = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};

const heading = (name: string) => screen.getByRole("heading", { name });

async function open(more: Record<string, Handler> = {}, who: PeopleAccess = staff) {
  const api = installApi(handlers(more));
  renderGiving(<DonationsPage />, who);
  await communitiesLoaded();
  fireEvent.click(await screen.findByRole("button", { name: "Yearly statements" }));
  await screen.findByRole("button", { name: "Back to donations" });
  await waitFor(() => {
    expect(screen.queryByText("Loading yearly statements")).toBeNull();
  });
  return api;
}

function MountWhenReady() {
  const { status, slug } = useCommunity();
  return status === "ready" && slug !== "" ? <DonationsPage /> : null;
}

/** As `open`, with a second community that can be chosen while the screen stays. */
async function openTwo(more: Record<string, Handler>, who: PeopleAccess = staff) {
  const api = installApi(handlers(more));
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG, OTHER]);
  const router = createMemoryRouter([
    {
      path: "/",
      element: (
        <>
          <ChooseCommunityControls />
          <MountWhenReady />
        </>
      ),
    },
  ]);
  render(
    <PeopleAccessContext.Provider value={{ access: who }}>
      <CommunityProvider>
        <RouterProvider router={router} />
      </CommunityProvider>
    </PeopleAccessContext.Provider>,
  );
  await communitiesLoaded();
  fireEvent.click(await screen.findByRole("button", { name: "Yearly statements" }));
  await screen.findByRole("button", { name: "Back to donations" });
  return api;
}

const readOnly = async (more: Record<string, Handler> = {}) => {
  const api = installApi(handlers(more));
  sessionStorage.setItem("community-hub.access-token", "test-token");
  sessionStorage.setItem("community-hub.community", SLUG);
  installCommunitiesList([SLUG]);
  const router = createMemoryRouter([{ path: "/", element: <MountWhenReady /> }]);
  render(
    <BillingStatusContext.Provider
      value={{
        status: { state: "read_only" } as never,
        readiness: "ready",
        returnMessage: "",
        refresh: async () => {},
      }}
    >
      <PeopleAccessContext.Provider value={{ access: staff }}>
        <CommunityProvider>
          <RouterProvider router={router} />
        </CommunityProvider>
      </PeopleAccessContext.Provider>
    </BillingStatusContext.Provider>,
  );
  await communitiesLoaded();
  fireEvent.click(await screen.findByRole("button", { name: "Yearly statements" }));
  await screen.findByRole("group", { name: "To email" });
  return api;
};

async function axeFindsNothing(): Promise<void> {
  const results = await axe.run(document.body, { rules: { region: { enabled: false } } });
  expect(results.violations.map((v) => v.id)).toEqual([]);
}

const CHANGED_WHY =
  "Their total has changed since the last one, or one of these gifts was on somebody else's statement.";

/** The text a screen reader reads after the control's name. */
const describedBy = (control: HTMLElement) =>
  document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent;

const stat = (name: string) => within(screen.getByRole("group", { name }));
const row = (name: string) => within(screen.getByRole("button", { name }).closest("tr")!);
const dialog = () => within(screen.getByRole("dialog"));

describe("the button in Donations", () => {
  it.each([
    ["no giving.manage", givingAccess({ view: true, people: true })],
    ["no people.view", givingAccess({ view: true, manage: true })],
    [
      "no contact directory",
      {
        ...staff,
        entitlements: { ...staff.entitlements, "people.directory": false },
      },
    ],
    ["a support session", { ...staff, supportSession: { communityName: "Parish" } }],
  ])("is not offered with %s", async (_label, who) => {
    installApi(handlers({}));
    renderGiving(<DonationsPage />, who);
    await communitiesLoaded();
    await screen.findByText("No donations yet");
    expect(screen.queryByRole("button", { name: "Yearly statements" })).toBeNull();
  });

  it("is not there without the Giving module", async () => {
    installApi(handlers({}));
    renderGiving(<DonationsPage />, givingAccess({ manage: true, people: true, entitled: false }));
    await communitiesLoaded();
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Yearly statements" })).toBeNull();
    });
  });

  it("opens the screen and gives the focus back on return", async () => {
    await open();
    expect(document.activeElement).toBe(heading("Yearly statements"));
    press("Back to donations");
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Yearly statements" }),
      );
    });
  });
});

describe("the numbers and the list", () => {
  it("shows the year, the numbers in order, and nothing about what is none", async () => {
    const api = await open({
      [LIST]: answers(
        ready({
          states: {
            to_email: 212,
            to_print: 14,
            waiting: 1,
            sent: 2,
            changed: 3,
            not_sent: 4,
            unsure: 5,
          },
        }),
      ),
    });
    expect((screen.getByLabelText("Financial year") as HTMLSelectElement).value).toBe("2027");
    expect(
      [...(screen.getByLabelText("Financial year") as HTMLSelectElement).options].map(
        (o) => o.text,
      ),
    ).toEqual(["2026-27", "2024-25"]);
    expect(screen.getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual([
      "To email",
      "To print",
      "Waiting",
      "Sent",
      "Changed since",
      "Not sent",
      "May have been sent",
    ]);
    expect(stat("To email").getByText("212")).toBeTruthy();
    expect(stat("May have been sent").getByText("5")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open Donations" })).toBeNull();
    expect(screen.queryByText(/deleted contact/)).toBeNull();
    expect(screen.queryByText(/two statements/)).toBeNull();
    expect(api.bodies(LIST)).toEqual([{ communitySlug: SLUG }]);
    await axeFindsNothing();
  });

  it("says what belongs to nobody, which contacts are deleted and who gets two", async () => {
    await open({
      [LIST]: answers(ready({ nobodyGifts: 3, deletedContacts: 2, mixedAddresses: 1 })),
    });
    expect(
      screen.getByText(
        "3 gifts belong to nobody: they have only a name or nothing, or their donor was erased. Link them to a contact so they are on a statement.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "2 deleted contacts have gifts this year. They get no statement unless you restore them.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "1 address has gifts both linked to a contact and not linked. Link the other gifts first, or these donors get two statements.",
      ),
    ).toBeTruthy();
  });

  it("shows each donor with gifts, total and state, in words", async () => {
    await open({
      [LIST]: answers(
        ready({
          donors: [
            donor(1),
            donor(2, { name: null, state: "to_print" }),
            donor(3, { state: "sent", sentOn: "2027-07-05", totalCents: 123456 }),
            donor(4, { state: "changed" }),
            donor(5, { state: "not_sent" }),
            donor(6, { state: "unsure" }),
            donor(7, { state: "waiting" }),
          ],
        }),
      ),
    });
    expect(row("Donor 1").getByText("To email")).toBeTruthy();
    expect(row("Donor 1").getByText("$50.00")).toBeTruthy();
    expect(row("Not given").getByText("To print")).toBeTruthy();
    expect(row("Donor 3").getByText(`Sent ${formatPlainDay("2027-07-05")}`)).toBeTruthy();
    expect(row("Donor 3").getByText("$1,234.56")).toBeTruthy();
    expect(row("Donor 4").getByText("Changed since")).toBeTruthy();
    expect(
      row("Donor 4").getByText("Open the statement to print or email a new one."),
    ).toBeTruthy();
    expect(row("Donor 5").getByText("Not sent")).toBeTruthy();
    expect(
      row("Donor 5").getByText("The mail service refused it. Check the address, then try again."),
    ).toBeTruthy();
    expect(row("Donor 6").getByText("May have been sent")).toBeTruthy();
    expect(
      row("Donor 6").getByText("Ask the donor. Then mark it as sent, or send it again."),
    ).toBeTruthy();
    expect(row("Donor 7").getByText("Waiting")).toBeTruthy();
    expect(screen.queryByText(/@/)).toBeNull();
    await axeFindsNothing();
  });

  it("filters by state, and pages by 50 with the focus on the list", async () => {
    const api = await open({
      [LIST]: (request) =>
        json(
          200,
          body(
            ready({
              donors: [donor(request.cursor === undefined ? 1 : 2)],
              nextCursor: request.cursor === undefined ? "9_next" : null,
            }),
          ),
        ),
    });
    press("Next page");
    await screen.findByRole("button", { name: "Donor 2" });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading("Donors"));
    });
    expect(api.bodies(LIST).at(-1)).toMatchObject({ cursor: "9_next", financialYear: 2027 });
    press("Previous page");
    await screen.findByRole("button", { name: "Donor 1" });
    fireEvent.change(screen.getByLabelText("Show"), { target: { value: "sent" } });
    await waitFor(() => {
      expect(api.bodies(LIST).at(-1)).toMatchObject({ state: "sent" });
    });
    expect(api.bodies(LIST).at(-1)).not.toHaveProperty("cursor");
  });

  it("says when a state has nobody, and when a year has no gifts", async () => {
    let none = false;
    await open({
      [LIST]: (request) =>
        json(
          200,
          body(
            none
              ? { financialYear: null, years: [] }
              : ready({ donors: request.state === undefined ? [donor(1)] : [] }),
          ),
        ),
    });
    fireEvent.change(screen.getByLabelText("Show"), { target: { value: "unsure" } });
    expect(await screen.findByText("No donors in this state.")).toBeTruthy();
    cleanup();
    sessionStorage.clear();
    none = true;
    await open({ [LIST]: () => json(200, body({ financialYear: null, years: [] })) });
    expect(screen.getByText("No gifts in this year.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Email|Print)/ })).toBeNull();
    await axeFindsNothing();
  });

  it("keeps the year and offers Retry after a failed load", async () => {
    let failing = false;
    const api = await open({
      [LIST]: (request) =>
        failing
          ? json(500)
          : json(200, body(ready({ financialYear: request.financialYear as number }))),
    });
    failing = true;
    fireEvent.change(screen.getByLabelText("Financial year"), { target: { value: "2025" } });
    expect(await screen.findByText("Yearly statements could not be loaded.")).toBeTruthy();
    expect((screen.getByLabelText("Financial year") as HTMLSelectElement).value).toBe("2025");
    await axeFindsNothing();
    failing = false;
    press("Retry");
    await screen.findByRole("group", { name: "To email" });
    expect(api.bodies(LIST).at(-1)).toMatchObject({ financialYear: 2025 });
  });

  it("shows the legal name notice and offers nothing to send or print", async () => {
    await open({
      [LIST]: answers(ready({ legalNameMissing: true, donors: [donor(1, { state: "not_sent" })] })),
    });
    expect(screen.getByText(/Fill in your legal name/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^(Email|Print|Try again)/ })).toBeNull();
    await axeFindsNothing();
  });

  it("opens the donor's statement for the year on screen, and comes back to the row", async () => {
    const api = await open({
      [LIST]: answers(ready({ financialYear: 2025, donors: [donor(1)] })),
      [READ]: () => json(500),
    });
    press("Donor 1");
    expect(await screen.findByRole("button", { name: "Back to yearly statements" })).toBeTruthy();
    expect(api.bodies(READ)).toEqual([
      { communitySlug: SLUG, personId: ID(1), financialYear: 2025 },
    ]);
    press("Back to yearly statements");
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Donor 1" }));
    });
  });
});

describe("the gifts that belong to nobody", () => {
  const WORDS = "Gifts of 2024-25 that belong to nobody";
  const gift = {
    id: ID(40),
    donor: null,
    anonymous: false,
    campaignId: ID(41),
    campaignTitle: "Roof fund",
    campaignDeleted: false,
    frequency: "once",
    amountCents: 5000,
    refundedCents: 0,
    status: "paid",
    createdAt: "2025-02-01T01:00:00.000Z",
    receiptStatus: "none",
    receiptNumber: null,
    method: "cash",
  };
  const page = (donations: unknown[]) =>
    json(200, { donations, page: 1, pageSize: 25, total: donations.length });
  const lastBody = (api: Awaited<ReturnType<typeof open>>, path: string) => api.bodies(path).at(-1);
  const owner = givingAccess({ view: true, manage: true, people: true, export: true });

  /** Yearly statements of 2024-25, then its Open Donations. */
  async function openNobody(donations: () => unknown[] = () => [gift]) {
    const api = await open(
      {
        [DONATIONS]: () => page(donations()),
        [LIST]: (request) =>
          json(
            200,
            body(
              ready({
                financialYear: (request.financialYear as number | undefined) ?? 2027,
                nobodyGifts: 1,
              }),
            ),
          ),
        "/v1/giving/donations/get": () => json(500),
      },
      owner,
    );
    fireEvent.change(screen.getByLabelText("Financial year"), { target: { value: "2025" } });
    await waitFor(() => {
      expect(screen.queryByText("Loading yearly statements")).toBeNull();
    });
    press("Open Donations");
    await screen.findByText(WORDS);
    return api;
  }

  it("lists them only, says so in words, and offers no export of them", async () => {
    const api = await openNobody();
    await screen.findByRole("button", { name: "Not given" });
    expect(lastBody(api, DONATIONS)).toEqual({
      communitySlug: SLUG,
      nobodyInYear: 2025,
      page: 1,
    });
    expect(screen.queryByRole("button", { name: "Export CSV" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Yearly statements" })).toBeNull();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Back to yearly statements" }),
    );
    await axeFindsNothing();
  });

  it("goes back to the year staff came from", async () => {
    const api = await openNobody();
    press("Back to yearly statements");
    await screen.findByRole("button", { name: "Back to donations" });
    await waitFor(() => {
      expect(lastBody(api, LIST)).toEqual({ communitySlug: SLUG, financialYear: 2025 });
    });
    press("Back to donations");
    await screen.findByRole("button", { name: "Export CSV" });
    expect(screen.queryByText(WORDS)).toBeNull();
    // Opened from Donations again, it starts on the latest year.
    press("Yearly statements");
    await waitFor(() => {
      expect(lastBody(api, LIST)).toEqual({ communitySlug: SLUG });
    });
  });

  it("shows all donations again, without the filters", async () => {
    const api = await openNobody();
    fireEvent.change(screen.getByLabelText("Method"), { target: { value: "cash" } });
    press("Apply filters");
    await waitFor(() => {
      expect(lastBody(api, DONATIONS)).toEqual({
        communitySlug: SLUG,
        method: "cash",
        nobodyInYear: 2025,
        page: 1,
      });
    });
    press("Show all donations");
    await waitFor(() => {
      expect(lastBody(api, DONATIONS)).toEqual({ communitySlug: SLUG, page: 1 });
    });
    expect(screen.queryByText(WORDS)).toBeNull();
    expect(screen.getByLabelText<HTMLSelectElement>("Method").value).toBe("");
    expect(screen.getByRole("button", { name: "Yearly statements" })).toBe(document.activeElement);
  });

  it("keeps to them after a filter is cleared, and when none is left", async () => {
    const api = await openNobody(() => []);
    await screen.findByText("No gifts of 2024-25 belong to nobody");
    fireEvent.change(screen.getByLabelText("Method"), { target: { value: "cash" } });
    press("Apply filters");
    await screen.findByText("No donations match these filters");
    press("Clear filters");
    await screen.findByText("No gifts of 2024-25 belong to nobody");
    expect(lastBody(api, DONATIONS)).toEqual({
      communitySlug: SLUG,
      nobodyInYear: 2025,
      page: 1,
    });
  });

  it("reads them again after a gift, so that a linked one has gone", async () => {
    let listed: unknown[] = [gift];
    const api = await openNobody(() => listed);
    fireEvent.click(await screen.findByRole("button", { name: "Not given" }));
    listed = [];
    press("Back to donations");
    await screen.findByText("No gifts of 2024-25 belong to nobody");
    expect(screen.getByText(WORDS)).toBeTruthy();
    expect(lastBody(api, DONATIONS)).toEqual({
      communitySlug: SLUG,
      nobodyInYear: 2025,
      page: 1,
    });
  });
});

describe("emailing", () => {
  it("asks, then sends without the changed ones unless the box is ticked", async () => {
    const api = await open({ [START]: () => json(200, { queued: 212 }) });
    press("Email 212 statements");
    expect(dialog().getByRole("heading", { name: "Email 212 statements?" })).toBeTruthy();
    expect(
      dialog().getByText(
        "Each donor gets their own statement for 2026-27 by email. You can't take an email back.",
      ),
    ).toBeTruthy();
    const box = dialog().getByRole("checkbox", {
      name: "Also send a new one to the 8 donors marked Changed since.",
    }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(describedBy(box)).toBe(CHANGED_WHY);
    await axeFindsNothing();
    fireEvent.click(dialog().getByRole("button", { name: "Send 212 statements" }));
    expect(await screen.findByText("Sending has started: 212 statements.")).toBeTruthy();
    expect(api.bodies(START)).toEqual([
      { communitySlug: SLUG, financialYear: 2027, includeChanged: false },
    ]);
    await waitFor(() => {
      expect(document.activeElement).toBe(heading("Donors"));
    });
  });

  it("counts the changed ones in when the box is ticked", async () => {
    const api = await open({ [START]: () => json(200, { queued: 220 }) });
    press("Email 212 statements");
    fireEvent.click(dialog().getByRole("checkbox"));
    fireEvent.click(dialog().getByRole("button", { name: "Send 220 statements" }));
    await waitFor(() => {
      expect(api.bodies(START)).toEqual([
        { communitySlug: SLUG, financialYear: 2027, includeChanged: true },
      ]);
    });
  });

  it("says 1 statement, and has no box when none has changed", async () => {
    await open({ [LIST]: answers(ready({ states: { to_email: 1 }, changedToEmail: 0 })) });
    press("Email 1 statement");
    expect(dialog().getByRole("button", { name: "Send 1 statement" })).toBeTruthy();
    expect(dialog().queryByRole("checkbox")).toBeNull();
  });

  it("says it of one donor marked Changed since", async () => {
    await open({ [LIST]: answers(ready({ changedToEmail: 1 })) });
    press("Email 212 statements");
    const box = dialog().getByRole("checkbox", {
      name: "Also send a new one to the donor marked Changed since.",
    });
    expect(describedBy(box)).toBe(CHANGED_WHY);
  });

  it("still lets staff send the changed ones when nobody else is to be emailed", async () => {
    const api = await open({
      [LIST]: answers(ready({ states: { changed: 9 }, changedToEmail: 8 })),
      [START]: () => json(200, { queued: 8 }),
    });
    press("Email 8 changed statements");
    expect(
      dialog().getByText(
        `Each of these donors gets a new statement for 2026-27 by email. ${CHANGED_WHY} You can't take an email back.`,
      ),
    ).toBeTruthy();
    expect(dialog().queryByRole("checkbox")).toBeNull();
    fireEvent.click(dialog().getByRole("button", { name: "Send 8 statements" }));
    await waitFor(() => {
      expect(api.bodies(START)).toEqual([
        { communitySlug: SLUG, financialYear: 2027, includeChanged: true },
      ]);
    });
  });

  it("is not offered when nobody is to be emailed, or changed ones have no address", async () => {
    await open({
      [LIST]: answers(ready({ states: { to_print: 2, changed: 1 }, changedToEmail: 0 })),
    });
    expect(screen.queryByRole("button", { name: /^Email/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Print 2 statements" })).toBeTruthy();
  });

  it("gives the focus back to the button on Cancel", async () => {
    await open();
    const button = screen.getByRole("button", { name: "Email 212 statements" });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it.each([
    [
      409,
      "run_going",
      "Statements are already being sent. Wait for that run to finish, or stop it.",
    ],
    [409, "nobody_to_email", "There is nobody left to email."],
    [409, "year_not_ended", "This year hasn't ended yet. Statements can be sent after 30 June."],
    [409, "legal_name_required", "Add the legal name in Giving settings first."],
    [502, "provider_unavailable", "Email isn't available right now. Try again in a moment."],
    [402, null, "Your subscription is read-only, so nothing was changed."],
    [423, null, "This community is suspended, so nothing was changed."],
    [403, null, "You do not have permission to do that."],
    [500, null, "That did not work. Try again."],
  ])("says what a refused start means: %s %s", async (status, error, words) => {
    await open({ [START]: () => json(status, error === null ? undefined : { error }) });
    press("Email 212 statements");
    fireEvent.click(dialog().getByRole("button", { name: "Send 212 statements" }));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/[a-z]_[a-z]/)).toBeNull();
  });
});

describe("a row's actions", () => {
  const rows = [
    donor(5, { state: "not_sent", name: "Rae Nott" }),
    donor(6, { state: "unsure", name: "Una Shore", personId: null, donationId: ID(6) }),
  ];
  const settling = (outcome: string, more: Record<string, Handler> = {}) =>
    open({
      [LIST]: answers(ready({ donors: rows })),
      [SETTLE]: () => json(200, { outcome }),
      ...more,
    });

  it("tries a failed one again", async () => {
    const api = await settling("sent");
    press("Try again, Rae Nott");
    expect(await screen.findByText("The statement has been sent to Rae Nott.")).toBeTruthy();
    expect(api.bodies(SETTLE)).toEqual([
      { communitySlug: SLUG, financialYear: 2027, personId: ID(5), action: "try_again" },
    ]);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rae Nott" }));
    });
    expect(api.count(LIST)).toBe(2);
  });

  it("asks before sending again, and marks as sent without asking", async () => {
    const api = await settling("sent");
    press("Send again, Una Shore");
    expect(dialog().getByRole("heading", { name: "Send it again?" })).toBeTruthy();
    expect(
      dialog().getByText(
        "Una Shore may already have this statement. Sending it again could give them a second one.",
      ),
    ).toBeTruthy();
    expect(api.count(SETTLE)).toBe(0);
    await axeFindsNothing();
    fireEvent.click(dialog().getByRole("button", { name: "Send again" }));
    await waitFor(() => {
      expect(api.bodies(SETTLE)).toEqual([
        { communitySlug: SLUG, financialYear: 2027, donationId: ID(6), action: "send_again" },
      ]);
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Una Shore" }));
    });
    press("Mark as sent, Una Shore");
    expect(await screen.findByText("Una Shore is marked as sent.")).toBeTruthy();
    expect(api.bodies(SETTLE).at(-1)).toMatchObject({ action: "mark_sent" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("gives the focus back when staff do not send again", async () => {
    const api = await settling("sent");
    const button = screen.getByRole("button", { name: "Send again, Una Shore" });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    expect(api.count(SETTLE)).toBe(0);
  });

  it.each([
    ["failed", "The statement could not be sent. Try again, or print it."],
    ["unsure", "We can't tell whether it was sent. Check before you send it again."],
  ])("says when the send came back %s", async (outcome, words) => {
    await settling(outcome);
    press("Try again, Rae Nott");
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it.each([
    [
      "statement_changed",
      "This donor's statement has changed since you looked. The list has been read again.",
    ],
    ["statement_queued", "This donor is in the run that is going now. Wait for it to finish."],
    ["no_email", "There is no email address for this donor. Print the statement instead."],
    ["no_gifts", "This donor has no gifts in this year any more."],
    ["contact_gone", "This contact has been deleted, so there is no statement."],
    ["link_first", "This gift is linked to a contact now. The list has been read again."],
  ])("says what %s means, and reads the list again", async (error, words) => {
    const api = await settling("sent", { [SETTLE]: () => json(409, { error }) });
    press("Try again, Rae Nott");
    expect(await screen.findByText(words)).toBeTruthy();
    await waitFor(() => {
      expect(api.count(LIST)).toBe(2);
    });
  });

  it("offers nothing that sends or stops in a read-only community, and still prints", async () => {
    await readOnly({
      [LIST]: answers(ready({ donors: rows, run: run() })),
    });
    expect(screen.queryByRole("button", { name: /^(Email|Stop|Try|Send|Mark)/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Print 14 statements" })).toBeTruthy();
    expect(screen.getByText("The run waits while your community can't make changes.")).toBeTruthy();
    await axeFindsNothing();
  });
});

describe("a run", () => {
  const timers = () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
  };
  const tick = async (ms = 15_000) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };
  const progress = (api: Awaited<ReturnType<typeof open>>) =>
    api.bodies(LIST).filter((each) => each.progressOnly === true);

  it("shows how many have gone, that the page can be closed, and when it waits", async () => {
    await open({
      [LIST]: answers(
        ready({ run: run({ waiting: 200, sent: 12, failed: 2, unsure: 1, held: true }) }),
      ),
    });
    expect(screen.getByText("12 of 215 statements for 2026-27 sent.")).toBeTruthy();
    expect(screen.getByText("2 not sent. 1 may have been sent.")).toBeTruthy();
    expect(screen.getByText("You can close this page. Sending carries on.")).toBeTruthy();
    expect(
      screen.getByText(
        "Waiting for the daily email limit, so that sign-in codes and receipts still go. A large run can take more than a day.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Email/ })).toBeNull();
    await axeFindsNothing();
  });

  it("says that the list is read again when sending ends, only for the year shown", async () => {
    const LATER = "The list below is read again when sending ends.";
    await open({ [LIST]: answers(ready({ run: run() })) });
    expect(screen.getByText(LATER)).toBeTruthy();
    cleanup();
    await open({ [LIST]: answers(ready({ run: run({ financialYear: 2025 }) })) });
    expect(screen.getByRole("heading", { name: "Sending" })).toBeTruthy();
    expect(screen.queryByText(LATER)).toBeNull();
    cleanup();
    await open({
      [LIST]: answers(
        ready({ run: run({ endedAt: "2027-08-02T03:00:00.000Z", endReason: "finished" }) }),
      ),
    });
    expect(screen.queryByText(LATER)).toBeNull();
  });

  it("does not announce the run again when staff change the year", async () => {
    await open({ [LIST]: answers(ready({ run: run() })) });
    const region = screen.getByTestId("run-announcement");
    const said = region.firstChild;
    fireEvent.change(screen.getByLabelText("Financial year"), { target: { value: "2025" } });
    expect(region.textContent).toBe("The statements are being sent.");
    await screen.findByRole("group", { name: "To email" });
    expect(region.firstChild).toBe(said);
  });

  it("says which year another run is for", async () => {
    await open({ [LIST]: answers(ready({ run: run({ financialYear: 2025 }) })) });
    expect(screen.getByText("12 of 212 statements for 2024-25 sent.")).toBeTruthy();
    expect(
      screen.getByText("Only one run goes at a time. You can email 2026-27 when this one ends."),
    ).toBeTruthy();
  });

  it("refreshes every 15 seconds without the donors, and says the state only when it changes", async () => {
    timers();
    let sent = 12;
    let held = false;
    const api = await open({
      [LIST]: (request) =>
        answers(ready({ run: run({ sent, waiting: 212 - sent, held }) }))(request),
    });
    const region = screen.getByTestId("run-announcement");
    expect(region.textContent).toBe("The statements are being sent.");
    sent = 20;
    await tick(14_000);
    expect(progress(api)).toHaveLength(0);
    await tick(1000);
    expect(progress(api)).toEqual([
      { communitySlug: SLUG, financialYear: 2027, progressOnly: true },
    ]);
    expect(screen.getByText("20 of 212 statements for 2026-27 sent.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Donor 1" })).toBeTruthy();
    expect(region.textContent).toBe("The statements are being sent.");
    held = true;
    await tick();
    expect(region.textContent).toBe("Sending is waiting for the daily email limit.");
    expect(progress(api)).toHaveLength(2);
  });

  it("does not refresh while the page is hidden", async () => {
    timers();
    const api = await open({ [LIST]: answers(ready({ run: run() })) });
    visibility = "hidden";
    fireEvent(document, new Event("visibilitychange"));
    await tick(60_000);
    expect(progress(api)).toHaveLength(0);
    visibility = "visible";
    fireEvent(document, new Event("visibilitychange"));
    await tick();
    expect(progress(api)).toHaveLength(1);
  });

  it("never asks twice at once, even after the page was hidden", async () => {
    timers();
    let release: (() => void) | undefined;
    const api = await open({
      [LIST]: (request) =>
        request.progressOnly === true
          ? new Promise<Response>((resolve) => {
              release = () => resolve(answers(ready({ run: run() }))(request) as Response);
            })
          : answers(ready({ run: run() }))(request),
    });
    await tick(60_000);
    visibility = "hidden";
    fireEvent(document, new Event("visibilitychange"));
    visibility = "visible";
    fireEvent(document, new Event("visibilitychange"));
    await tick(60_000);
    expect(progress(api)).toHaveLength(1);
    release?.();
    await tick();
    expect(progress(api)).toHaveLength(2);
  });

  it("stops asking once the screen is left", async () => {
    timers();
    const api = await open({ [LIST]: answers(ready({ run: run() })) });
    press("Back to donations");
    await tick(60_000);
    expect(progress(api)).toHaveLength(0);
  });

  const ENDED = { endedAt: "2027-08-02T03:00:00.000Z", endReason: "finished", waiting: 0 };
  const STARTED = "Sending has started: 212 statements.";

  async function startThen(after: () => unknown, before: unknown = null) {
    let started = false;
    const api = await open({
      [LIST]: (request) => answers(ready({ run: started ? after() : before }))(request),
      [START]: () => {
        started = true;
        return json(200, { queued: 212 });
      },
    });
    press("Email 212 statements");
    fireEvent.click(dialog().getByRole("button", { name: "Send 212 statements" }));
    return api;
  }

  it("takes away that sending has started once a refresh finds the run ended", async () => {
    timers();
    let ended = false;
    await startThen(() => run(ended ? ENDED : {}), run(ENDED));
    await screen.findByRole("button", { name: "Stop sending" });
    expect(screen.getByText(STARTED)).toBeTruthy();
    ended = true;
    await tick();
    await waitFor(() => {
      expect(screen.queryByText(STARTED)).toBeNull();
    });
    // On the screen and announced, each once.
    expect(screen.getAllByText("The run for 2026-27 finished. 12 sent.")).toHaveLength(2);
  });

  it("takes it away too when the first read already finds the run ended", async () => {
    await startThen(() => run(ENDED));
    await screen.findByText("The run for 2026-27 finished. 12 sent.");
    await waitFor(() => {
      expect(screen.queryByText(STARTED)).toBeNull();
    });
  });

  it("leaves another action's message when the run ends", async () => {
    timers();
    let ended = false;
    await open({
      [LIST]: (request) =>
        answers(
          ready({
            donors: [donor(6, { state: "unsure", name: "Una Shore" })],
            run: run(ended ? ENDED : {}),
          }),
        )(request),
      [SETTLE]: () => json(200, { outcome: "sent" }),
    });
    press("Mark as sent, Una Shore");
    await screen.findByText("Una Shore is marked as sent.");
    ended = true;
    await tick();
    await screen.findByRole("heading", { name: "Last run" });
    expect(screen.getByText("Una Shore is marked as sent.")).toBeTruthy();
  });

  it("reads the list again when the run ends, and keeps the focus somewhere", async () => {
    timers();
    let ended = false;
    const api = await open({
      [LIST]: (request) =>
        answers(
          ready({
            run: ended
              ? run({ endedAt: "2027-08-02T03:00:00.000Z", endReason: "finished", waiting: 0 })
              : run(),
          }),
        )(request),
    });
    screen.getByRole("button", { name: "Stop sending" }).focus();
    ended = true;
    await tick();
    await waitFor(() => {
      expect(api.bodies(LIST).filter((each) => each.progressOnly !== true)).toHaveLength(2);
    });
    // On the screen, and said once.
    expect(screen.getAllByText("The run for 2026-27 finished. 12 sent.")).toHaveLength(2);
    await waitFor(() => {
      expect(document.activeElement).toBe(heading("Last run"));
    });
    expect(screen.getByTestId("run-announcement").textContent).toBe(
      "The run for 2026-27 finished. 12 sent.",
    );
    await tick(60_000);
    expect(progress(api)).toHaveLength(1);
  });

  it.each([
    [
      "finished",
      { failed: 2, unsure: 1 },
      "The run for 2026-27 finished. 12 sent, 2 not sent, 1 may have been sent.",
      null,
    ],
    [
      "stopped",
      {},
      "The run for 2026-27 was stopped. 12 sent.",
      "Nobody else was sent one by this run. You can email them again.",
    ],
    [
      "too_old",
      {},
      "The run for 2026-27 did not finish in 14 days, so it ended. 12 sent.",
      "Nobody else was sent one by this run. You can email them again.",
    ],
  ])("says what a run came to: %s", async (endReason, over, words, more) => {
    await open({
      [LIST]: answers(
        ready({
          run: run({ endedAt: "2027-08-02T03:00:00.000Z", endReason, waiting: 0, ...over }),
        }),
      ),
    });
    expect(screen.getByText(words)).toBeTruthy();
    if (more !== null) {
      expect(screen.getByText(more)).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "Stop sending" })).toBeNull();
    // Nothing is announced for a run that was already over.
    expect(screen.getByTestId("run-announcement").textContent).toBe("");
  });

  it("stops after a question", async () => {
    let going = true;
    const api = await open({
      [LIST]: (request) =>
        answers(
          ready({
            run: going
              ? run()
              : run({ endedAt: "2027-08-02T03:00:00.000Z", endReason: "stopped", waiting: 0 }),
          }),
        )(request),
      [STOP]: () => {
        going = false;
        return json(200, { stopped: true });
      },
    });
    press("Stop sending");
    expect(dialog().getByRole("heading", { name: "Stop sending?" })).toBeTruthy();
    expect(
      dialog().getByText(
        "Statements that haven't gone are held back. Those already sent stay sent.",
      ),
    ).toBeTruthy();
    expect(api.count(STOP)).toBe(0);
    await axeFindsNothing();
    fireEvent.click(dialog().getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("Sending has been stopped.")).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(heading("Last run"));
    });
  });

  it("gives the focus back when staff keep sending", async () => {
    await open({ [LIST]: answers(ready({ run: run() })) });
    const button = screen.getByRole("button", { name: "Stop sending" });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(dialog().getByRole("button", { name: "Keep sending" }));
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });

  it("says when no run was going any more", async () => {
    await open({
      [LIST]: answers(ready({ run: run() })),
      [STOP]: () => json(200, { stopped: false }),
    });
    press("Stop sending");
    fireEvent.click(dialog().getByRole("button", { name: "Stop" }));
    expect(await screen.findByText("No statements were being sent.")).toBeTruthy();
  });
});

describe("printing", () => {
  const made = (n: number) => ({
    key: ID(n),
    subject: `Statement ${String(n)}`,
    text: `Statement of Donor ${String(n)}`,
  });
  const pages = () => [...(document.querySelector('[data-slot="print-pages"]')?.children ?? [])];
  const printing = (print: Handler) => open({ [PRINT]: print });

  it("fetches every page, also an empty one, and prints one donor to a page", async () => {
    const api = await printing((request) =>
      request.cursor === undefined
        ? json(200, { statements: [made(1), made(2)], nextCursor: "1_a" })
        : request.cursor === "1_a"
          ? json(200, { statements: [], nextCursor: "2_b" })
          : json(200, { statements: [made(3)], nextCursor: null }),
    );
    press("Print 14 statements");
    expect(await screen.findByText("3 statements are ready to print.")).toBeTruthy();
    expect(api.bodies(PRINT)).toEqual([
      { communitySlug: SLUG, financialYear: 2027 },
      { communitySlug: SLUG, financialYear: 2027, cursor: "1_a" },
      { communitySlug: SLUG, financialYear: 2027, cursor: "2_b" },
    ]);
    expect(pages().map((p) => p.textContent)).toEqual([
      "Statement of Donor 1",
      "Statement of Donor 2",
      "Statement of Donor 3",
    ]);
    expect(window.print).not.toHaveBeenCalled();
    press("Print");
    expect(window.print).toHaveBeenCalledTimes(1);
    await axeFindsNothing();
    press("Back to yearly statements");
    expect(document.querySelector('[data-slot="print-pages"]')).toBeNull();
    await waitFor(() => {
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Print 14 statements" }),
      );
    });
  });

  it("shows how far it has got", async () => {
    let release: (() => void) | undefined;
    await printing((request) =>
      request.cursor === undefined
        ? json(200, { statements: [made(1), made(2)], nextCursor: "1_a" })
        : new Promise<Response>((resolve) => {
            release = () => resolve(json(200, { statements: [], nextCursor: null }));
          }),
    );
    press("Print 14 statements");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Back to yearly statements" }),
    );
    expect(await screen.findByText("Loading statements: 2 of 14.")).toBeTruthy();
    expect(pages()).toEqual([]);
    await axeFindsNothing();
    release?.();
    expect(await screen.findByText("2 statements are ready to print.")).toBeTruthy();
  });

  it("prints nothing when a page fails, says so, and can try again", async () => {
    let failing = true;
    await printing((request) =>
      request.cursor === undefined
        ? json(200, { statements: [made(1)], nextCursor: "1_a" })
        : failing
          ? json(500)
          : json(200, { statements: [made(2)], nextCursor: null }),
    );
    press("Print 14 statements");
    expect(
      await screen.findByText(
        "The statements could not all be loaded, so nothing is ready to print. Try again.",
      ),
    ).toBeTruthy();
    expect(pages()).toEqual([]);
    expect(screen.queryByRole("button", { name: "Print" })).toBeNull();
    await axeFindsNothing();
    failing = false;
    press("Retry");
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Back to yearly statements" }),
    );
    expect(await screen.findByText("2 statements are ready to print.")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Print" }));
  });

  it("says when nothing is left to print", async () => {
    await printing(() => json(200, { statements: [], nextCursor: null }));
    press("Print 14 statements");
    expect(await screen.findByText("There is nothing to print now.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Print" })).toBeNull();
  });

  it("stops asking once staff go back", async () => {
    let release: (() => void) | undefined;
    const api = await printing(
      () =>
        new Promise<Response>((resolve) => {
          release = () => resolve(json(200, { statements: [made(1)], nextCursor: "1_a" }));
        }),
    );
    press("Print 14 statements");
    press("Back to yearly statements");
    await act(async () => {
      release?.();
    });
    expect(api.count(PRINT)).toBe(1);
    expect(pages()).toEqual([]);
  });
});

describe("choosing another community", () => {
  const theirs = (request: Record<string, unknown>) =>
    json(
      200,
      body(
        ready({
          donors: [donor(1, { name: request.communitySlug === SLUG ? "First" : "Second" })],
        }),
      ),
    );

  it("shows nothing of the first community that arrives late", async () => {
    let release: (() => void) | undefined;
    await openTwo({
      [LIST]: (request) =>
        request.communitySlug === SLUG
          ? new Promise<Response>((resolve) => {
              release = () => resolve(theirs(request));
            })
          : theirs(request),
    });
    chooseCommunity(OTHER);
    await screen.findByText("No donations yet");
    await act(async () => {
      release?.();
    });
    expect(screen.queryByRole("button", { name: "First" })).toBeNull();
  });

  it("closes an open question", async () => {
    await openTwo({ [LIST]: theirs });
    fireEvent.click(await screen.findByRole("button", { name: "Email 212 statements" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    chooseCommunity(OTHER);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("drops a print that is still being fetched", async () => {
    let release: (() => void) | undefined;
    const api = await openTwo({
      [LIST]: theirs,
      [PRINT]: () =>
        new Promise<Response>((resolve) => {
          release = () =>
            resolve(
              json(200, {
                statements: [{ key: ID(1), subject: "s", text: "First's" }],
                nextCursor: "1_a",
              }),
            );
        }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Print 14 statements" }));
    chooseCommunity(OTHER);
    await screen.findByText("No donations yet");
    await act(async () => {
      release?.();
    });
    expect(api.count(PRINT)).toBe(1);
    expect(document.querySelector('[data-slot="print-pages"]')).toBeNull();
  });
});
