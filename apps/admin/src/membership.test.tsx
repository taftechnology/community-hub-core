import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { centsToInput, formatMoney, parseMoney } from "./membership-api";
import { dayIn } from "./records-api";
import { clearCommunitySuspended } from "./suspended-communities";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  cleanup,
  CREATE,
  deferred,
  DELETE,
  installApi,
  json,
  LIST,
  listBody,
  makeDetail,
  makePlan,
  makeRow,
  makeTerm,
  OTHER_SLUG,
  PEOPLE,
  PEOPLE_CREATE,
  PLAN_CREATE,
  PLAN_DELETE,
  PLAN_UPDATE,
  PLANS,
  QUOTE,
  quoteBody,
  READ,
  RENEW,
  renderMembership,
  SLUG,
  STATUS,
  UPDATE,
  uuid,
  shownDay,
  type Handler,
} from "./test-support/membership-harness";

const CONTACT_ID = "00000000-0000-4000-8000-0000000000bb";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

/** As a real click does: the button takes focus first. */
const clickOn = (node: HTMLElement) => {
  node.focus();
  fireEvent.click(node);
};
const click = (name: string | RegExp) => {
  clickOn(screen.getByRole("button", { name }));
};
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const dialog = (name: string) => screen.findByRole("dialog", { name });
const press = (inside: HTMLElement, name: string) => {
  clickOn(within(inside).getByRole("button", { name }));
};

async function menu(label: string, item: string): Promise<void> {
  click(`Actions for ${label}`);
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

const bodiesOf = (api: ReturnType<typeof installApi>, path: string) =>
  api.calls.filter((call) => call.path === path).map((call) => call.body);

const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};

const people = () =>
  json(200, {
    items: [
      { id: CONTACT_ID, givenName: "Jamie", familyName: "Sample", isMinor: false, email: null },
      { id: uuid(), givenName: "Kid", familyName: "Sample", isMinor: true, email: null },
    ],
  });

const published = makePlan({ name: "Family" });
const monthly = makePlan({ name: "Single", type: "monthly", priceCents: 1000 });
const draft = makePlan({ name: "Hidden", status: "draft" });
const settings = { pricesIncludeGst: false, hasAbn: false };
const plansAnswer = () => json(200, { plans: [published, monthly, draft], settings });

/** Opens Add member and chooses the contact and the plan. */
async function openAdd(more: Record<string, Handler> = {}) {
  const api = installApi({
    [LIST]: () => json(200, listBody([])),
    [PLANS]: plansAnswer,
    [PEOPLE]: people,
    [QUOTE]: () => json(200, quoteBody()),
    ...more,
  });
  const view = renderMembership();
  await screen.findByText("No members yet");
  click("Add member");
  const form = await dialog("Add member");
  await within(form).findByRole("checkbox", { name: /Jamie Sample/ });
  await within(form).findByRole("option", { name: /Family/ });
  return { api, view, form };
}

const choosePlan = (plan = published) => {
  fireEvent.change(screen.getByLabelText("Plan"), { target: { value: plan.id } });
};
const chooseContact = () => {
  fireEvent.click(screen.getByRole("checkbox", { name: /Jamie Sample/ }));
};

describe("money", () => {
  it.each([
    ["120", 12000],
    ["120.5", 12050],
    ["120.50", 12050],
    ["1,200", 120000],
    ["A$1,200.05", 120005],
    ["0", 0],
    ["0.07", 7],
    ["100000", 10_000_000],
  ])("reads %s as %i cents", (text, cents) => {
    expect(parseMoney(text)).toBe(cents);
  });

  it.each(["12.345", "abc", "", "-1", "12,34", "1.2.3", "1e3"])("refuses %j", (text) => {
    expect(parseMoney(text)).toBeNull();
  });

  it("writes cents as A$ without adding fractions", () => {
    expect(formatMoney(0)).toBe("A$0.00");
    expect(formatMoney(7)).toBe("A$0.07");
    expect(formatMoney(120005)).toBe("A$1,200.05");
    expect(centsToInput(12000)).toBe("120");
    expect(centsToInput(12005)).toBe("120.05");
  });
});

describe("Membership screen", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    clearCommunitySuspended(SLUG);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("access and states", () => {
    it.each([
      [{ manage: false }, "You do not have access to this page."],
      [{ entitled: false }, /Membership is not included in your plan/],
    ])("asks the service nothing for %o", async (who, words) => {
      const api = installApi({});
      renderMembership(accessFor(who));
      await communitiesLoaded();
      await settle();
      expect(screen.getByText(words)).toBeTruthy();
      expect(api.calls).toHaveLength(0);
    });

    it("has the four tabs, and says No members yet", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderMembership();
      expect(await screen.findByText("No members yet")).toBeTruthy();
      expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
        "Members",
        "Plans",
        "Emails",
        "Email templates",
      ]);
    });

    it.each([
      ["refused", () => json(500), "Couldn't load members. Try again."],
      [
        "offline",
        () => Promise.reject(new TypeError("offline")),
        "You seem to be offline. Check your connection and try again.",
      ],
    ])("offers Retry after a %s list", async (_label, first, words) => {
      let calls = 0;
      installApi({ [LIST]: () => (++calls === 1 ? first() : json(200, listBody([]))) });
      renderMembership();
      expect(await screen.findByText(words)).toBeTruthy();
      click("Retry");
      expect(await screen.findByText("No members yet")).toBeTruthy();
    });

    it.each([
      ["read-only", accessFor(), "read_only" as const],
      ["suspended", accessFor({ suspended: true }), "ok" as const],
    ])("turns the write buttons off in a %s community", async (_label, access, billing) => {
      const row = makeRow();
      installApi({ [LIST]: () => json(200, listBody([row])), [PLANS]: plansAnswer });
      renderMembership(access, billing);
      const add = await screen.findByRole("button", { name: "Add member" });
      expect(add.getAttribute("aria-disabled") ?? String(add.hasAttribute("disabled"))).toBe(
        "true",
      );
      fireEvent.click(
        await screen.findByRole("button", { name: `Actions for ${row.name}, ${row.number}` }),
      );
      const item = await screen.findByRole("menuitem", { name: "Delete" });
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(
        screen.getByRole("menuitem", { name: "View" }).getAttribute("aria-disabled"),
      ).toBeNull();
    });

    it("offers no Add member without people.view", async () => {
      installApi({ [LIST]: () => json(200, listBody([])) });
      renderMembership(accessFor({ view: false }));
      await screen.findByText("No members yet");
      expect(screen.queryByRole("button", { name: "Add member" })).toBeNull();
    });

    it("drops an answer for a community that was left", async () => {
      const late = deferred<Response>();
      let calls = 0;
      installApi({
        [LIST]: () => (++calls === 1 ? late.promise : json(200, listBody([]))),
      });
      renderMembership();
      await communitiesLoaded();
      await settle();
      await chooseCommunity(OTHER_SLUG);
      await screen.findByText("No members yet");
      await act(async () => {
        late.resolve(json(200, listBody([makeRow({ name: "Old Community" })])));
      });
      await settle();
      expect(screen.queryByText("Old Community")).toBeNull();
    });
  });

  describe("members", () => {
    it("shows the four cards, the help on fees and a labelled row", async () => {
      const row = makeRow({ name: "Jo Member", renewalDate: "2027-07-01" });
      installApi({
        [LIST]: () =>
          json(
            200,
            listBody([row], {
              cards: {
                total: 4,
                joinedThisMonth: 2,
                active: 3,
                publishedPlans: 5,
                monthlyFeesCents: 123450,
              },
            }),
          ),
      });
      const view = renderMembership();
      await screen.findByRole("button", { name: `Jo Member, ${row.number}` });
      const card = (name: string) => screen.getByRole("group", { name }).textContent;
      expect(card("Total members")).toContain("2 joined this month");
      expect(card("Active members")).toContain("75% of members");
      expect(card("Published plans")).toContain("5");
      expect(card("Monthly plan fees")).toContain("A$1,234.50");
      expect(card("Monthly plan fees")).toContain("What the plans add up to, not money received.");
      const table = screen.getByRole("table", { name: "Members" });
      const cell = within(table).getByText(shownDay("2027-07-01"));
      expect(cell.className).toContain("whitespace-nowrap");
      expect(cell.closest("td")?.getAttribute("data-label")).toBe("Renewal date");
      expect(within(table).getByText(row.invoiceNumber)).toBeTruthy();
      await axeClean(view.container);
    });

    it.each(["pending", "active", "expired", "inactive"] as const)(
      "shows the last term's dates as the duration of a %s membership",
      async (status) => {
        const row = makeRow({ status, startsOn: "2026-12-28", endsOn: "2027-03-31" });
        installApi({ [LIST]: () => json(200, listBody([row])) });
        renderMembership();
        const table = await screen.findByRole("table", { name: "Members" });
        const from = within(table).getByText("28 Dec 2026");
        const to = within(table).getByText("31 Mar 2027");
        expect(from.className).toContain("whitespace-nowrap");
        expect(to.className).toContain("whitespace-nowrap");
        const cell = from.closest("td") as HTMLElement;
        expect(cell.getAttribute("data-label")).toBe("Duration");
        expect(cell.textContent).toBe("28 Dec 2026 to 31 Mar 2027");
      },
    );

    it("puts the email under the name, with room for whole words", async () => {
      const row = makeRow({ name: "Jo Member", email: "jo@example.com", planName: "Friends" });
      installApi({ [LIST]: () => json(200, listBody([row])) });
      renderMembership();
      const table = await screen.findByRole("table", { name: "Members" });
      expect(within(table).queryByRole("columnheader", { name: "Email" })).toBeNull();
      const button = within(table).getByRole("button", { name: `Jo Member, ${row.number}` });
      const cell = button.closest("td") as HTMLElement;
      expect(cell.getAttribute("data-label")).toBe("Name");
      expect(within(cell).getByText("jo@example.com")).toBeTruthy();
      expect(button.parentElement?.className).toContain("min-w-");
      expect(within(table).getByText("Friends").className).toContain("min-w-");
    });

    it("searches, filters and pages, with nothing in the address", async () => {
      const first = makeRow();
      const api = installApi({
        [LIST]: (body) =>
          json(200, listBody([first], { nextCursor: body.cursor === undefined ? "next-1" : null })),
      });
      renderMembership();
      await screen.findByRole("table", { name: "Members" });
      click("Next page");
      await waitFor(() => {
        expect(bodiesOf(api, LIST).at(-1)).toMatchObject({ cursor: "next-1" });
      });
      await screen.findByRole("button", { name: "Previous page" });
      click("Previous page");
      await screen.findByRole("button", { name: "Next page" });
      expect(bodiesOf(api, LIST).at(-1)).not.toHaveProperty("cursor");
      type("Search by name, membership number or email", " mem000001 ");
      click("Search");
      await waitFor(() => {
        expect(bodiesOf(api, LIST).at(-1)).toEqual({
          communitySlug: SLUG,
          search: "mem000001",
        });
      });
      type("Status", "expired");
      await waitFor(() => {
        expect(bodiesOf(api, LIST).at(-1)).toMatchObject({ status: "expired" });
      });
      expect(window.location.href).not.toContain("mem000001");
    });

    it("says No members match when a filter finds none", async () => {
      installApi({
        [LIST]: (body) => json(200, listBody(body.status === undefined ? [makeRow()] : [])),
      });
      renderMembership();
      await screen.findByRole("table", { name: "Members" });
      type("Status", "pending");
      expect(await screen.findByText("No members match")).toBeTruthy();
    });

    it("names two memberships of one person apart", async () => {
      const one = makeRow({ name: "Sam Twice" });
      const two = makeRow({ name: "Sam Twice" });
      installApi({ [LIST]: () => json(200, listBody([one, two])) });
      renderMembership();
      expect(
        await screen.findByRole("button", { name: `Actions for Sam Twice, ${one.number}` }),
      ).toBeTruthy();
      expect(
        screen.getByRole("button", { name: `Actions for Sam Twice, ${two.number}` }),
      ).toBeTruthy();
    });
  });

  describe("adding a member", () => {
    it("starts today in the community's zone, offers published plans and adults only", async () => {
      const { form } = await openAdd();
      expect((screen.getByLabelText("Start date") as HTMLInputElement).value).toBe(
        dayIn(new Date(), "Australia/Sydney"),
      );
      expect(within(form).queryByRole("option", { name: /Hidden/ })).toBeNull();
      expect(within(form).queryByRole("checkbox", { name: /Kid/ })).toBeNull();
      expect(
        (screen.getByRole("checkbox", { name: "Send the welcome email" }) as HTMLInputElement)
          .checked,
      ).toBe(true);
      fireEvent.change(within(form).getByLabelText("Status"), { target: { value: "pending" } });
      expect(screen.queryByRole("checkbox", { name: "Send the welcome email" })).toBeNull();
      await axeClean(form);
    });

    it("shows the quote, asks again when the plan or date changes, and sends no amount", async () => {
      const { api, form } = await openAdd({
        [QUOTE]: (body) =>
          json(200, quoteBody(body.planId === monthly.id ? 1000 : 9000, body.startsOn as string)),
        [CREATE]: () => json(200, { id: uuid() }),
      });
      chooseContact();
      choosePlan();
      expect(await within(form).findByText(/Price A\$90\.00/)).toBeTruthy();
      choosePlan(monthly);
      expect(await within(form).findByText(/Price A\$10\.00/)).toBeTruthy();
      type("Start date", "2027-01-15");
      expect(await within(form).findByText(/Starts 15 Jan 2027/)).toBeTruthy();
      expect(bodiesOf(api, QUOTE).at(-1)).toEqual({
        communitySlug: SLUG,
        kind: "join",
        planId: monthly.id,
        startsOn: "2027-01-15",
      });
      press(form, "Save");
      expect(await screen.findByText("Member added.")).toBeTruthy();
      expect(bodiesOf(api, CREATE)).toEqual([
        {
          communitySlug: SLUG,
          personId: CONTACT_ID,
          planId: monthly.id,
          startsOn: "2027-01-15",
          status: "active",
          notes: null,
          sendWelcome: true,
        },
      ]);
      // Focus returns to the button that opened the dialog.
      await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add member" }));
      });
    });

    it("never shows an older quote that arrives late, and waits for the price before saving", async () => {
      const slow = deferred<Response>();
      const newer = deferred<Response>();
      const answers = [slow.promise, newer.promise];
      const { api, form } = await openAdd({ [QUOTE]: () => answers.shift() as Promise<Response> });
      chooseContact();
      choosePlan();
      choosePlan(monthly);
      expect(within(form).getByText("Working out the price")).toBeTruthy();
      expect(within(form).getByRole("button", { name: "Save" }).getAttribute("aria-disabled")).toBe(
        "true",
      );
      press(form, "Save");
      await act(async () => {
        newer.resolve(json(200, quoteBody(1000)));
      });
      await act(async () => {
        slow.resolve(json(200, quoteBody(9999)));
      });
      await settle();
      expect(within(form).getByText(/Price A\$10\.00/)).toBeTruthy();
      expect(within(form).queryByText(/99\.99/)).toBeNull();
      expect(bodiesOf(api, CREATE)).toHaveLength(0);
    });

    it.each([
      [409, "plan_unavailable", "Plan", "This plan can't be chosen now. Choose another plan."],
      [400, undefined, "Start date", "Choose a start date no more than a year ahead."],
      [
        409,
        "overlaps_term",
        "Start date",
        "The start date is inside an earlier term. Choose a later date.",
      ],
    ])("puts a %i %s quote refusal beside the field", async (status, code, label, words) => {
      const { api, form } = await openAdd({
        [QUOTE]: () => json(status, code === undefined ? undefined : { code }),
      });
      chooseContact();
      choosePlan();
      expect(await within(form).findByText(words)).toBeTruthy();
      const input = screen.getByLabelText(label);
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(input.getAttribute("aria-describedby")).toBeTruthy();
      press(form, "Save");
      expect(document.activeElement).toBe(input);
      expect(bodiesOf(api, CREATE)).toHaveLength(0);
    });

    it("focuses the first thing that is missing", async () => {
      const { form } = await openAdd();
      press(form, "Save");
      expect(within(form).getByText("Choose a contact.")).toBeTruthy();
      expect(document.activeElement?.tagName).toBe("FIELDSET");
      chooseContact();
      press(form, "Save");
      expect(within(form).getByText("Choose a plan.")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Plan"));
    });

    it.each([
      ["already_member", "This person already has this membership. Renew it instead."],
      ["contact_gone", "This contact can't be a member. Check the contact in All Contacts."],
      ["plan_unavailable", "This plan can't be chosen now. Choose another plan."],
    ])("keeps what was typed after %s", async (code, words) => {
      const { form } = await openAdd({ [CREATE]: () => json(409, { code }) });
      chooseContact();
      choosePlan();
      type("Notes (optional)", "Paid in cash");
      await within(form).findByText(/Price A\$/);
      press(form, "Save");
      expect(await within(form).findByText(words)).toBeTruthy();
      expect((screen.getByLabelText("Notes (optional)") as HTMLTextAreaElement).value).toBe(
        "Paid in cash",
      );
    });

    it("keeps the form when offline", async () => {
      const { form } = await openAdd({
        [CREATE]: () => Promise.reject(new TypeError("offline")),
      });
      chooseContact();
      choosePlan();
      await within(form).findByText(/Price A\$/);
      press(form, "Save");
      expect(
        await within(form).findByText(
          "You seem to be offline. Check your connection and try again.",
        ),
      ).toBeTruthy();
      expect(screen.getByRole("dialog", { name: "Add member" })).toBeTruthy();
    });

    it("saves a new contact first and chooses them, keeping the plan", async () => {
      const made = uuid();
      const { api, form } = await openAdd({
        [PEOPLE_CREATE]: () => json(201, { personId: made }),
        [CREATE]: () => json(200, { id: uuid() }),
      });
      choosePlan();
      press(form, "New contact");
      expect(document.activeElement).toBe(screen.getByLabelText("Given name"));
      type("Given name", "Nia");
      type("Family name", "Newcomer");
      type("Date of birth", "2020-01-01");
      press(form, "Save contact");
      expect(
        await within(form).findByText(
          "Members must be 18 or over. A person under 18 can't be added here.",
        ),
      ).toBeTruthy();
      expect(bodiesOf(api, PEOPLE_CREATE)).toHaveLength(0);
      type("Date of birth", "");
      press(form, "Save contact");
      const chosen = await within(form).findByRole("checkbox", { name: /Nia Newcomer/ });
      expect((chosen as HTMLInputElement).checked).toBe(true);
      await within(form).findByText(/Price A\$/);
      press(form, "Save");
      await screen.findByText("Member added.");
      expect(bodiesOf(api, CREATE)[0]).toMatchObject({ personId: made, planId: published.id });
    });

    async function saveNewContact(answer: Handler) {
      const { form } = await openAdd({ [PEOPLE_CREATE]: answer });
      press(form, "New contact");
      type("Given name", "Nia");
      type("Family name", "Newcomer");
      type("Email", "nia@example.com");
      press(form, "Save contact");
      return form;
    }

    it.each([
      [
        "an email or phone already in use",
        () => new Response(null, { status: 409 }),
        "A contact with this email or phone already exists. Go back and choose them.",
      ],
      [
        "a deleted contact",
        () => json(409, { code: "duplicate_deleted" }),
        "A deleted contact has this email (or phone).",
      ],
    ])("says what to do about %s", async (_label, answer, words) => {
      const form = await saveNewContact(answer);
      expect(await within(form).findByText(words)).toBeTruthy();
    });

    it("clears the new contact's refusal once something is changed", async () => {
      const { form } = await openAdd();
      press(form, "New contact");
      press(form, "Save contact");
      expect(within(form).getByText("Enter the given name and family name.")).toBeTruthy();
      type("Given name", "Nia");
      expect(within(form).queryByText("Enter the given name and family name.")).toBeNull();
    });

    it("clears each missing-field error once that field is filled", async () => {
      const { form } = await openAdd();
      type("Start date", "");
      press(form, "Save");
      for (const words of ["Choose a contact.", "Choose a plan.", "Enter a start date."]) {
        expect(within(form).getByText(words)).toBeTruthy();
      }
      chooseContact();
      expect(within(form).queryByText("Choose a contact.")).toBeNull();
      expect(within(form).getByText("Choose a plan.")).toBeTruthy();
      choosePlan();
      expect(within(form).queryByText("Choose a plan.")).toBeNull();
      type("Start date", "2027-01-15");
      expect(within(form).queryByText("Enter a start date.")).toBeNull();
    });

    it("offers no new contact without people.manage", async () => {
      installApi({
        [LIST]: () => json(200, listBody([])),
        [PLANS]: plansAnswer,
        [PEOPLE]: people,
      });
      renderMembership(accessFor({ create: false }));
      await screen.findByText("No members yet");
      click("Add member");
      const form = await dialog("Add member");
      await within(form).findByRole("checkbox", { name: /Jamie Sample/ });
      expect(within(form).queryByRole("button", { name: "New contact" })).toBeNull();
    });
  });

  /** A list with one member, and their page's answer. */
  function oneMember(
    over: Parameters<typeof makeDetail>[0] = {},
    more: Record<string, Handler> = {},
  ) {
    const detail = makeDetail({ name: "Jo Member", planId: published.id, ...over });
    const row = makeRow({
      id: detail.id,
      name: detail.name,
      number: detail.number,
      status: detail.status,
      startsOn: detail.startsOn,
      endsOn: detail.endsOn,
    });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [READ]: () => json(200, { membership: detail, timeZone: "Australia/Sydney" }),
      [PLANS]: plansAnswer,
      [QUOTE]: (body) =>
        json(200, quoteBody(12000, (body.startsOn as string | undefined) ?? "2099-07-01")),
      ...more,
    });
    const label = `${detail.name}, ${detail.number}`;
    return { api, detail, label };
  }

  async function openPage(label: string) {
    fireEvent.click(await screen.findByRole("button", { name: label }));
    const name = await screen.findByRole("heading", { name: "Jo Member" });
    // The page puts focus on the name just after it appears. A click before that would lose it.
    await waitFor(() => {
      expect(document.activeElement).toBe(name);
    });
  }

  describe("one member", () => {
    it("shows details, notes and every term, with focus on the name", async () => {
      const { label } = oneMember({
        notes: "Paid\nin cash",
        terms: [
          makeTerm({ invoiceNumber: "INV000002", amountCents: 12000 }),
          makeTerm({ invoiceNumber: "INV000001", amountCents: 9000 }),
        ],
      });
      const view = renderMembership();
      await openPage(label);
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Jo Member" }));
      expect(screen.queryByRole("tab")).toBeNull();
      const terms = screen.getByRole("table", { name: "Terms" });
      expect(within(terms).getByText("A$90.00")).toBeTruthy();
      expect(within(terms).getByText("INV000002")).toBeTruthy();
      expect(screen.getByText(/in cash/).className).toContain("whitespace-pre-line");
      await axeClean(view.container);
      click("Back to members");
      await screen.findByRole("table", { name: "Members" });
    });

    it("edits notes and the email switch, with a fresh quote for a new plan", async () => {
      const { api, detail, label } = oneMember(
        {},
        { [UPDATE]: () => json(200, { updated: true }) },
      );
      renderMembership();
      await openPage(label);
      click("Edit");
      const form = await dialog("Edit Jo Member");
      await within(form).findByText(/Price A\$/);
      choosePlan(monthly);
      await waitFor(() => {
        expect(bodiesOf(api, QUOTE).at(-1)).toEqual({
          communitySlug: SLUG,
          kind: "edit",
          membershipId: detail.id,
          planId: monthly.id,
          startsOn: detail.startsOn,
        });
      });
      type("Notes (optional)", "New note");
      fireEvent.click(within(form).getByRole("checkbox", { name: "Send membership emails" }));
      await within(form).findByText(/Price A\$/);
      press(form, "Save");
      expect(await screen.findByText("Membership saved.")).toBeTruthy();
      expect(bodiesOf(api, UPDATE)).toEqual([
        {
          communitySlug: SLUG,
          id: detail.id,
          version: detail.version,
          planId: monthly.id,
          startsOn: detail.startsOn,
          notes: "New note",
          emailsEnabled: false,
        },
      ]);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit" }));
    });

    it("keeps what was typed when someone else changed it, and takes their other changes", async () => {
      let reads = 0;
      let saves = 0;
      const { api, detail, label } = oneMember(
        {},
        {
          [UPDATE]: () =>
            ++saves === 1 ? json(409, { code: "conflict" }) : json(200, { updated: true }),
        },
      );
      const first = { ...detail };
      const newer = { ...detail, version: 7, emailsEnabled: false, notes: "Theirs" };
      const answers = () =>
        json(200, { membership: ++reads <= 2 ? first : newer, timeZone: "Australia/Sydney" });
      installApi({
        [LIST]: () =>
          json(
            200,
            listBody([makeRow({ id: detail.id, name: "Jo Member", number: detail.number })]),
          ),
        [READ]: answers,
        [PLANS]: plansAnswer,
        [QUOTE]: () => json(200, quoteBody()),
        [UPDATE]: (body) => {
          api.calls.push({ path: UPDATE, body } as never);
          return ++saves === 1 ? json(409, { code: "conflict" }) : json(200, { updated: true });
        },
      });
      renderMembership();
      await openPage(label);
      click("Edit");
      const form = await dialog("Edit Jo Member");
      await within(form).findByText(/Price A\$/);
      type("Notes (optional)", "Mine");
      press(form, "Save");
      expect(await within(form).findByText("Someone else changed this membership.")).toBeTruthy();
      expect((screen.getByLabelText("Notes (optional)") as HTMLTextAreaElement).value).toBe("Mine");
      press(form, "Load the newer version");
      await within(form).findByText(/The newer version is loaded/);
      expect((screen.getByLabelText("Notes (optional)") as HTMLTextAreaElement).value).toBe("Mine");
      expect(
        (within(form).getByRole("checkbox", { name: "Send membership emails" }) as HTMLInputElement)
          .checked,
      ).toBe(false);
      press(form, "Save");
      await screen.findByText("Membership saved.");
      expect(api.calls.filter((call) => call.path === UPDATE).at(-1)?.body).toMatchObject({
        version: 7,
        notes: "Mine",
      });
    });

    it("renews with the same plan, and the start and price from the quote", async () => {
      const { api, detail, label } = oneMember({}, { [RENEW]: () => json(200, { renewed: true }) });
      renderMembership();
      await openPage(label);
      click("Renew");
      const form = await dialog("Renew Jo Member");
      await within(form).findByText(/Price A\$120\.00/);
      expect((screen.getByLabelText("Plan") as HTMLSelectElement).value).toBe(published.id);
      expect((screen.getByLabelText("Start date") as HTMLInputElement).value).toBe("2099-07-01");
      expect(bodiesOf(api, QUOTE)[0]).toEqual({
        communitySlug: SLUG,
        kind: "renew",
        membershipId: detail.id,
        planId: published.id,
      });
      type("Start date", "2099-08-01");
      await waitFor(() => {
        expect(bodiesOf(api, QUOTE).at(-1)).toMatchObject({ startsOn: "2099-08-01" });
      });
      await within(form).findByText(/Starts 1 Aug 2099/);
      press(form, "Renew");
      expect(await screen.findByText("Membership renewed.")).toBeTruthy();
      expect(bodiesOf(api, RENEW)).toEqual([
        {
          communitySlug: SLUG,
          id: detail.id,
          version: detail.version,
          planId: published.id,
          startsOn: "2099-08-01",
        },
      ]);
    });

    it("says why a membership can't be renewed yet", async () => {
      const { label } = oneMember({}, { [QUOTE]: () => json(409, { code: "term_not_started" }) });
      renderMembership();
      await openPage(label);
      click("Renew");
      const form = await dialog("Renew Jo Member");
      expect(
        await within(form).findByText(
          "This membership already has a term that hasn't started, so it can't be renewed yet.",
        ),
      ).toBeTruthy();
    });

    it.each([
      [true, true],
      [false, false],
    ])("activates with the welcome tick %s", async (ticked, sent) => {
      const { api, detail, label } = oneMember(
        { status: "pending" },
        { [STATUS]: () => json(200, { updated: true }) },
      );
      renderMembership();
      await openPage(label);
      click("Activate");
      const form = await dialog("Activate Jo Member");
      const box = within(form).getByRole("checkbox", { name: "Send the welcome email" });
      expect((box as HTMLInputElement).checked).toBe(true);
      if (!ticked) {
        fireEvent.click(box);
      }
      press(form, "Activate");
      expect(await screen.findByText("Membership activated.")).toBeTruthy();
      expect(bodiesOf(api, STATUS)).toEqual([
        { communitySlug: SLUG, id: detail.id, status: "active", sendWelcome: sent },
      ]);
    });

    it("offers no Activate once the term has ended", async () => {
      const { label } = oneMember({ status: "inactive", endsOn: "2020-01-01" });
      renderMembership();
      await openPage(label);
      expect(screen.queryByRole("button", { name: "Activate" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Make inactive" })).toBeNull();
      expect(screen.getByRole("button", { name: "Renew" })).toBeTruthy();
    });

    it("makes a membership inactive from the menu", async () => {
      const { api, detail, label } = oneMember(
        {},
        { [STATUS]: () => json(200, { updated: true }) },
      );
      renderMembership();
      await screen.findByRole("button", { name: label });
      await menu(label, "Make inactive");
      press(await dialog("Make membership inactive?"), "Make inactive");
      expect(await screen.findByText("Membership made inactive.")).toBeTruthy();
      expect(bodiesOf(api, STATUS)).toEqual([
        { communitySlug: SLUG, id: detail.id, status: "inactive" },
      ]);
    });

    it("says what goes and what stays before deleting", async () => {
      const { api, label } = oneMember({}, { [DELETE]: () => json(200, { deleted: true }) });
      renderMembership();
      await screen.findByRole("button", { name: label });
      await menu(label, "Delete");
      const confirm = await dialog("Delete membership?");
      expect(confirm.textContent).toContain(
        "The membership, all its terms and its lines in the email log are removed for good. The contact stays in All Contacts, and so does the record of any payment made online.",
      );
      press(confirm, "Cancel");
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      expect(bodiesOf(api, DELETE)).toHaveLength(0);
      await waitFor(() => {
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: `Actions for ${label}` }),
        );
      });
      await menu(label, "Delete");
      press(await dialog("Delete membership?"), "Delete");
      expect(await screen.findByText("Membership deleted.")).toBeTruthy();
    });
  });

  describe("plans", () => {
    async function openPlans(plans = [published, monthly], more: Record<string, Handler> = {}) {
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [PLANS]: () => json(200, { plans, settings }),
        ...more,
      });
      const view = renderMembership();
      fireEvent.click(await screen.findByRole("tab", { name: "Plans" }));
      return { api, view };
    }

    it("shows a card for each plan, with buttons named after it", async () => {
      const { view } = await openPlans([
        makePlan({ name: "Family", activeMembers: 1, features: ["Newsletter"] }),
        makePlan({ name: "Single", type: "monthly", priceCents: 1050, status: "draft" }),
      ]);
      const list = await screen.findByRole("list", { name: "Plans" });
      expect(within(list).getByText("A$120.00 a year")).toBeTruthy();
      expect(within(list).getByText("A$10.50 a month")).toBeTruthy();
      expect(within(list).getByText("Draft")).toBeTruthy();
      expect(within(list).getByText(/1 active member$/)).toBeTruthy();
      expect(within(list).getByText("Newsletter")).toBeTruthy();
      expect(within(list).getByRole("list", { name: "Features of Family" }).className).toContain(
        "list-disc",
      );
      for (const name of ["Edit Family", "Delete Family", "Edit Single", "Delete Single"]) {
        expect(screen.getByRole("button", { name })).toBeTruthy();
      }
      await axeClean(view.container);
    });

    it("says No plans yet", async () => {
      await openPlans([]);
      expect(await screen.findByText("No plans yet")).toBeTruthy();
    });

    it.each([
      ["120", 12000],
      ["120.50", 12050],
      ["1,200", 120000],
    ])("adds a plan priced %s", async (text, cents) => {
      const { api } = await openPlans([], { [PLAN_CREATE]: () => json(200, { id: uuid() }) });
      await screen.findByText("No plans yet");
      click("Add plan");
      const form = await dialog("Add plan");
      type("Name", "Family");
      type("Price in A$", text);
      press(form, "Save");
      expect(await screen.findByText("Plan added.")).toBeTruthy();
      expect(bodiesOf(api, PLAN_CREATE)).toEqual([
        {
          communitySlug: SLUG,
          name: "Family",
          type: "annual",
          priceCents: cents,
          partYearPrice: false,
          termStartMonth: null,
          description: null,
          features: [],
          status: "draft",
        },
      ]);
    });

    it.each([
      ["12.345", "Enter a price in dollars, such as 120 or 120.50."],
      ["abc", "Enter a price in dollars, such as 120 or 120.50."],
      ["100,001", "The price can be A$100,000 at most."],
    ])("refuses the price %s", async (text, words) => {
      const { api } = await openPlans([]);
      await screen.findByText("No plans yet");
      click("Add plan");
      const form = await dialog("Add plan");
      type("Name", "Family");
      type("Price in A$", text);
      press(form, "Save");
      expect(within(form).getByText(words)).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Price in A$"));
      expect(bodiesOf(api, PLAN_CREATE)).toHaveLength(0);
    });

    it("clears each field's error once that field is changed", async () => {
      await openPlans([]);
      await screen.findByText("No plans yet");
      click("Add plan");
      const form = await dialog("Add plan");
      fireEvent.click(within(form).getByRole("checkbox", { name: "Part-year price" }));
      type("Features (optional)", "x".repeat(121));
      press(form, "Save");
      const errors = [
        "Enter a name.",
        "Enter a price in dollars, such as 120 or 120.50.",
        "Choose the month the year starts in.",
        "Each feature can be up to 120 characters.",
      ];
      const shown = () => errors.filter((words) => within(form).queryByText(words) !== null);
      expect(shown()).toEqual(errors);
      type("Name", "Family");
      expect(shown()).toEqual(errors.slice(1));
      type("Price in A$", "120");
      expect(shown()).toEqual(errors.slice(2));
      type("Year starts in", "7");
      expect(shown()).toEqual(errors.slice(3));
      type("Features (optional)", "Newsletter");
      expect(shown()).toEqual([]);
    });

    it("offers a part-year price on an Annual plan only, and asks for its month", async () => {
      await openPlans([]);
      await screen.findByText("No plans yet");
      click("Add plan");
      const form = await dialog("Add plan");
      const box = within(form).getByRole("checkbox", { name: "Part-year price" });
      expect(form.textContent).toContain("someone who joins in October pays A$90");
      expect(within(form).queryByLabelText("Year starts in")).toBeNull();
      fireEvent.click(box);
      type("Name", "Family");
      type("Price in A$", "120");
      press(form, "Save");
      expect(within(form).getByText("Choose the month the year starts in.")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Year starts in"));
      type("Type", "monthly");
      expect(within(form).queryByRole("checkbox", { name: "Part-year price" })).toBeNull();
      expect(within(form).queryByLabelText("Year starts in")).toBeNull();
      await axeClean(form);
    });

    it("shows a taken name beside the name and keeps the form", async () => {
      await openPlans([], { [PLAN_CREATE]: () => json(409, { code: "name_taken" }) });
      await screen.findByText("No plans yet");
      click("Add plan");
      const form = await dialog("Add plan");
      type("Name", "Family");
      type("Price in A$", "120");
      press(form, "Save");
      expect(await within(form).findByText("Another plan already has this name.")).toBeTruthy();
      expect(document.activeElement).toBe(screen.getByLabelText("Name"));
    });

    it("keeps what was typed when someone else changed the plan", async () => {
      const plan = makePlan({ name: "Family", description: "Old" });
      let lists = 0;
      let saves = 0;
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [PLANS]: () =>
          json(200, {
            plans: [++lists === 1 ? plan : { ...plan, version: 3, description: "Theirs" }],
            settings,
          }),
        [PLAN_UPDATE]: () =>
          ++saves === 1 ? json(409, { code: "conflict" }) : json(200, { updated: true }),
      });
      renderMembership();
      fireEvent.click(await screen.findByRole("tab", { name: "Plans" }));
      clickOn(await screen.findByRole("button", { name: "Edit Family" }));
      const form = await dialog("Edit plan");
      type("Price in A$", "150");
      press(form, "Save");
      expect(await within(form).findByText("Someone else changed this plan.")).toBeTruthy();
      press(form, "Load the newer version");
      await within(form).findByText(/The newer version is loaded/);
      expect((screen.getByLabelText("Price in A$") as HTMLInputElement).value).toBe("150");
      expect((screen.getByLabelText("Description (optional)") as HTMLTextAreaElement).value).toBe(
        "Theirs",
      );
      press(form, "Save");
      await screen.findByText("Plan saved.");
      expect(bodiesOf(api, PLAN_UPDATE).at(-1)).toMatchObject({ version: 3, priceCents: 15000 });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit Family" }));
    });

    it("asks before deleting a plan", async () => {
      const { api } = await openPlans([published], {
        [PLAN_DELETE]: () => json(200, { deleted: true }),
      });
      const button = await screen.findByRole("button", { name: "Delete Family" });
      button.focus();
      fireEvent.click(button);
      const confirm = await dialog("Delete plan?");
      expect(confirm.textContent).toContain(
        "Members who have it keep their terms and their price.",
      );
      press(confirm, "Cancel");
      await waitFor(() => {
        expect(document.activeElement).toBe(button);
      });
      expect(bodiesOf(api, PLAN_DELETE)).toHaveLength(0);
      fireEvent.click(button);
      press(await dialog("Delete plan?"), "Delete");
      expect(await screen.findByText("Plan deleted.")).toBeTruthy();
      expect(bodiesOf(api, PLAN_DELETE)).toEqual([{ communitySlug: SLUG, id: published.id }]);
    });
  });
});
