import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BillingStatusContext } from "../billing-status";
import { communitiesLoaded } from "../test-support/communities-list";
import {
  cleanup,
  donationDetail,
  donationRow,
  givingAccess,
  installApi,
  json,
  renderGiving,
  SLUG,
  type Handler,
} from "../test-support/giving-harness";
import type { PeopleAccess } from "../people-access";
import { DonationsPage } from "./donations";

const LIST = "/v1/giving/donations/list";
const GET = "/v1/giving/donations/get";
const ADD = "/v1/giving/donations/add";
const LINK = "/v1/giving/donations/link";
const RESEND = "/v1/giving/donations/resend-receipt";
const PRINT = "/v1/giving/donations/receipt-print";
const DELETE = "/v1/giving/donations/delete";
const CAMPAIGNS = "/v1/giving/campaigns/list";
const PEOPLE = "/v1/people/list";
const READ = "/v1/giving/statement/read";
const SEND = "/v1/giving/statement/send";

const CAMPAIGN = "00000000-0000-4000-9000-000000000001";
const PERSON = "00000000-0000-4000-9000-000000000002";
const OTHER_PERSON = "00000000-0000-4000-9000-000000000003";
const GIFT = "00000000-0000-4000-9000-000000000004";

const staff = givingAccess({ view: true, manage: true, refund: true, people: true });
const treasurer = givingAccess({ view: true, manage: true, settings: true });

beforeEach(() => {
  vi.spyOn(window, "print").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const list = (donations: unknown[]) => ({
  donations,
  page: 1,
  pageSize: 25,
  total: donations.length,
});

const campaigns = () =>
  json(200, {
    campaigns: [{ id: CAMPAIGN, title: "Roof appeal", status: "ended" }],
    page: 1,
    pageSize: 25,
    total: 1,
  });

const people = () =>
  json(200, {
    items: [
      {
        id: PERSON,
        givenName: "Mary",
        familyName: "Quill",
        email: "mary@example.test",
        isMinor: false,
      },
      { id: OTHER_PERSON, givenName: "Noel", familyName: "Tarn", email: null, isMinor: false },
    ],
    nextCursor: null,
  });

const saved = (over: Record<string, unknown> = {}) =>
  json(200, {
    donationId: GIFT,
    receipt: { number: "R12", status: "sent" },
    legalNameMissing: false,
    repeated: false,
    ...over,
  });

async function axeFindsNothing(): Promise<void> {
  const results = await axe.run(document.body, { rules: { region: { enabled: false } } });
  expect(results.violations.map((v) => v.id)).toEqual([]);
}

const press = (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
};
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;

async function openForm(handlers: Record<string, Handler> = {}, who: PeopleAccess = treasurer) {
  const api = installApi({
    [LIST]: () => json(200, list([])),
    [CAMPAIGNS]: campaigns,
    [PEOPLE]: people,
    [ADD]: () => saved(),
    ...handlers,
  });
  renderGiving(<DonationsPage />, who);
  await communitiesLoaded();
  fireEvent.click(await screen.findByRole("button", { name: "Add gift" }));
  await screen.findByRole("option", { name: "Roof appeal" });
  return api;
}

function fillForm(amount = "50") {
  type("Campaign", CAMPAIGN);
  type("Amount", amount);
  type("Method", "cheque");
  type("Name", "Ada Example");
}

describe("Add gift", () => {
  it("is offered to giving.manage only, and not in a read-only community or a support session", async () => {
    const empty = { [LIST]: () => json(200, list([])) };
    installApi(empty);
    renderGiving(<DonationsPage />, givingAccess({ view: true }));
    await communitiesLoaded();
    await screen.findByText("No donations yet");
    expect(screen.queryByRole("button", { name: "Add gift" })).toBeNull();
    cleanup();

    installApi(empty);
    renderGiving(
      <BillingStatusContext.Provider
        value={{
          status: {
            state: "read_only",
            trial_end: null,
            grace_until: null,
            canView: true,
            canManage: true,
          },
          readiness: "ready",
          refresh: async () => {},
          returnMessage: null,
        }}
      >
        <DonationsPage />
      </BillingStatusContext.Provider>,
      treasurer,
    );
    await communitiesLoaded();
    await screen.findByText("No donations yet");
    expect(screen.queryByRole("button", { name: "Add gift" })).toBeNull();
    cleanup();

    installApi(empty);
    renderGiving(<DonationsPage />, { ...treasurer, supportSession: { communityName: "Test" } });
    await communitiesLoaded();
    await screen.findByText("No donations yet");
    expect(screen.queryByRole("button", { name: "Add gift" })).toBeNull();
  });

  it("dates the gift by the day in Sydney, not on this machine", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 07:00 on 1 January 2027 in Sydney.
    vi.setSystemTime(new Date("2026-12-31T20:00:00Z"));
    await openForm();
    const date = field("Date received");
    expect(date.value).toBe("2027-01-01");
    expect(date.max).toBe("2027-01-01");
    expect(date.min).toBe("2020-01-01");
  });

  it("has the fields and help words of the spec, and passes axe", async () => {
    await openForm({}, staff);
    expect(
      screen.getByText("If a child gave it, enter the parent or choose No name."),
    ).toBeTruthy();
    for (const name of ["A contact", "Someone else", "No name"]) {
      expect(screen.getByRole("radio", { name })).toBeTruthy();
    }
    const method = field("Method") as unknown as HTMLSelectElement;
    expect([...method.options].map((o) => o.textContent)).toEqual([
      "Choose a method",
      "Cash",
      "Cheque",
      "Bank transfer",
    ]);
    expect(screen.queryByLabelText("Email receipt")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "Someone else" }));
    type("Email", "ada@example.test");
    expect(field("Email receipt").checked).toBe(true);
    await axeFindsNothing();
  });

  it("offers no contact, and asks for none, without people.view", async () => {
    const api = await openForm();
    expect(screen.queryByRole("radio", { name: "A contact" })).toBeNull();
    expect(screen.getByLabelText("Name")).toBeTruthy();
    expect(api.count(PEOPLE)).toBe(0);
  });

  it("says what is missing and focuses the first of it, without asking the service", async () => {
    const api = await openForm();
    press("Save gift");
    for (const text of [
      "Choose a campaign.",
      "Enter an amount like 25 or 25.50.",
      "Choose how it was paid.",
      "Enter the name.",
    ]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(document.activeElement).toBe(screen.getByLabelText("Campaign"));
    type("Amount", "0.50");
    type("Email", "not an address");
    press("Save gift");
    expect(screen.getByText("Enter an amount from $1 to $100,000.")).toBeTruthy();
    expect(screen.getByText("Enter a whole email address, or leave it empty.")).toBeTruthy();
    type("Date received", "1999-01-01");
    press("Save gift");
    expect(screen.getByText("The date can't be more than 7 years ago.")).toBeTruthy();
    type("Date received", "2999-01-01");
    press("Save gift");
    expect(screen.getByText("The date can't be in the future.")).toBeTruthy();
    expect(api.count(ADD)).toBe(0);
  });

  it("saves the gift, keeps the campaign, method and date, and empties the rest", async () => {
    const api = await openForm();
    fillForm("100,000.00");
    type("Email", "ada@example.test");
    type("Note", "Cheque 101");
    fireEvent.click(screen.getByLabelText("Anonymous"));
    type("Date received", "2026-12-01");
    press("Save gift");
    expect(
      await screen.findByText(
        "Saved $100,000.00 from Ada Example. Receipt R12 was emailed to them.",
      ),
    ).toBeTruthy();
    const body = api.bodies(ADD)[0]!;
    expect(body).toEqual({
      communitySlug: SLUG,
      id: body.id,
      campaignId: CAMPAIGN,
      amountCents: 10_000_000,
      method: "cheque",
      receivedOn: "2026-12-01",
      donor: { kind: "other", name: "Ada Example", email: "ada@example.test" },
      anonymous: true,
      note: "Cheque 101",
      emailReceipt: true,
      confirmDuplicate: false,
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(field("Campaign").value).toBe(CAMPAIGN);
    expect(field("Method").value).toBe("cheque");
    expect(field("Date received").value).toBe("2026-12-01");
    for (const label of ["Amount", "Name", "Email", "Note"]) {
      expect(field(label).value).toBe("");
    }
    expect(field("Anonymous").checked).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Amount"));

    // The next gift has its own id.
    fillForm();
    press("Save gift");
    await waitFor(() => {
      expect(api.count(ADD)).toBe(2);
    });
    expect(api.bodies(ADD)[1]!.id).not.toBe(body.id);
    // Nothing about the donor is left in the address, the title or storage.
    expect(window.location.href).not.toContain("Ada");
    expect(document.title).not.toContain("Ada");
    expect(JSON.stringify({ ...sessionStorage, ...window.localStorage })).not.toContain("Ada");
  });

  it("sends the same id again after a failure, and keeps what was typed", async () => {
    let calls = 0;
    const api = await openForm({
      [ADD]: () => (++calls === 1 ? json(500, {}) : saved({ repeated: true })),
    });
    fillForm();
    press("Save gift");
    expect(
      await screen.findByText(
        "The gift could not be saved. Press Save gift again. It won't be added twice.",
      ),
    ).toBeTruthy();
    expect(field("Name").value).toBe("Ada Example");
    press("Save gift");
    await waitFor(() => {
      expect(field("Name").value).toBe("");
    });
    expect(api.bodies(ADD)[1]!.id).toBe(api.bodies(ADD)[0]!.id);
  });

  it("records one gift when Save is pressed twice", async () => {
    const api = await openForm();
    fillForm();
    press("Save gift");
    press("Save gift");
    await screen.findByText(/^Saved /);
    expect(api.count(ADD)).toBe(1);
  });

  it("asks before adding a gift that looks like one it has, and sends the same id", async () => {
    const api = await openForm({
      [ADD]: (body) =>
        body.confirmDuplicate === true ? saved() : json(409, { error: "likely_duplicate" }),
    });
    fillForm();
    press("Save gift");
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByText("This looks like a gift you already have. Add it anyway?"),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(field("Name").value).toBe("Ada Example");
    press("Save gift");
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Add it anyway" }),
    );
    await screen.findByText(/^Saved /);
    const bodies = api.bodies(ADD);
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).toMatchObject({ id: bodies[0]!.id, confirmDuplicate: true });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Amount"));
    });
  });

  it.each([
    [409, "campaign_gone", "That campaign has been deleted. Choose another."],
    [
      409,
      "contact_gone",
      "That contact can't be chosen. They may have been deleted. Choose another.",
    ],
    [409, "date_out_of_range", "The date can't be in the future or more than 7 years ago."],
    [
      409,
      "daily_limit",
      "300 gifts have been added by hand today, which is the most. Add the rest tomorrow.",
    ],
    [400, null, "Check the name, email and amount, then save again."],
    [403, null, "You do not have permission to do that."],
    [402, null, "Your subscription is read-only, so nothing was changed."],
  ])("says why a %s %s was refused, and keeps what was typed", async (status, error, words) => {
    await openForm({ [ADD]: () => json(status, error === null ? undefined : { error }) });
    fillForm();
    press("Save gift");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(field("Name").value).toBe("Ada Example");
    expect(field("Amount").value).toBe("50");
  });

  it("offers a way on when the form was saved before with other details", async () => {
    const api = await openForm({
      [ADD]: (body) =>
        body.id === api.bodies(ADD)[0]!.id ? json(409, { error: "id_conflict" }) : saved(),
    });
    fillForm();
    press("Save gift");
    expect(
      await screen.findByText(
        "This form was already saved with different details. Check the list before you save it again.",
      ),
    ).toBeTruthy();
    press("Save as a new gift");
    await screen.findByText(/^Saved /);
    expect(api.bodies(ADD)[1]!.id).not.toBe(api.bodies(ADD)[0]!.id);
  });

  it("says to fill in the legal name, with a link to Giving settings", async () => {
    await openForm({
      [ADD]: () =>
        saved({ receipt: { number: "R12", status: "not_sent" }, legalNameMissing: true }),
    });
    fillForm();
    press("Save gift");
    expect(
      await screen.findByText("Saved $50.00 from Ada Example. Receipt R12 has not been sent."),
    ).toBeTruthy();
    expect(
      screen.getByText(/Fill in your legal name before receipts can be sent or printed\./),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Giving settings" }).getAttribute("href")).toBe(
      "/giving/settings",
    );
  });

  it("adds a contact's gift by their id only, and a gift with no name", async () => {
    const api = await openForm(
      {
        [ADD]: (body) =>
          saved((body.donor as { kind: string }).kind === "none" ? { receipt: null } : {}),
      },
      staff,
    );
    type("Campaign", CAMPAIGN);
    type("Amount", "25");
    type("Method", "cash");
    press("Save gift");
    expect(screen.getByText("Choose a contact.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("checkbox", { name: /Noel Tarn/ }));
    expect(screen.queryByLabelText("Email receipt")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /Mary Quill/ }));
    expect(field("Email receipt").checked).toBe(true);
    press("Save gift");
    await screen.findByText("Saved $25.00 from Mary Quill. Receipt R12 was emailed to them.");
    expect(api.bodies(ADD)[0]).toMatchObject({
      donor: { kind: "contact", personId: PERSON },
      emailReceipt: true,
    });

    fireEvent.click(screen.getByRole("radio", { name: "No name" }));
    expect(screen.queryByLabelText("Anonymous")).toBeNull();
    type("Amount", "10");
    press("Save gift");
    expect(
      await screen.findByText("Saved $10.00 with no name. No receipt is made for it."),
    ).toBeTruthy();
    expect(api.bodies(ADD)[1]).toMatchObject({
      donor: { kind: "none" },
      anonymous: false,
      emailReceipt: false,
    });
  });

  it("asks before leaving with something typed", async () => {
    await openForm();
    press("Back to donations");
    await screen.findByText("No donations yet");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Add gift" }));
    press("Add gift");
    await screen.findByRole("option", { name: "Roof appeal" });
    type("Amount", "5");
    press("Back to donations");
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Leave without saving?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(field("Amount").value).toBe("5");
    const unload = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);
    press("Back to donations");
    dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("No donations yet")).toBeTruthy();
  });
});

describe("the list and the gift's page", () => {
  const cash = {
    id: GIFT,
    method: "cash",
    refundableCents: 0,
    receiptStatus: "not_sent",
    receiptNumber: "R12",
    receiptSentAt: null,
  } as const;

  async function openGift(
    over: Parameters<typeof donationDetail>[0] = {},
    who: PeopleAccess = staff,
    handlers: Record<string, Handler> = {},
  ) {
    const detail = donationDetail({ ...cash, ...over });
    const api = installApi({
      [LIST]: () => json(200, list([donationRow({ id: GIFT, method: detail.method })])),
      [GET]: () => json(200, detail),
      [PEOPLE]: people,
      ...handlers,
    });
    renderGiving(<DonationsPage />, who);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Ada Example" }));
    await screen.findByText("Reference");
    return api;
  }

  it("filters by the four methods and shows each gift's method", async () => {
    const api = installApi({
      [LIST]: () => json(200, list([donationRow({ method: "bank" })])),
    });
    renderGiving(<DonationsPage />, treasurer);
    await communitiesLoaded();
    const table = await screen.findByRole("table", { name: "Donations" });
    expect(within(table).getByRole("cell", { name: "Bank transfer" })).toBeTruthy();
    const select = field("Method") as unknown as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual([
      "All",
      "Card",
      "Cash",
      "Cheque",
      "Bank transfer",
    ]);
    type("Method", "cheque");
    press("Apply filters");
    await waitFor(() => {
      expect(api.bodies(LIST).at(-1)).toMatchObject({ method: "cheque" });
    });
  });

  it("names the receipt when a gift added by hand is deleted, and not for an online gift", async () => {
    const api = installApi({
      [LIST]: () =>
        json(
          200,
          list([
            donationRow({ donor: "Cash Giver", method: "cash", receiptNumber: "R12" }),
            donationRow({ donor: "Card Giver" }),
            donationRow({ donor: "No One", method: "cash", receiptNumber: null }),
          ]),
        ),
    });
    renderGiving(<DonationsPage />, treasurer);
    await communitiesLoaded();
    const question = async (donor: string) => {
      const box = await screen.findByRole("checkbox", { name: `Select donation from ${donor}` });
      fireEvent.click(box);
      press("Delete selected");
      const dialog = await screen.findByRole("dialog");
      const words = dialog.textContent ?? "";
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      fireEvent.click(box);
      return words;
    };
    expect(await question("Cash Giver")).toContain(
      "Receipt R12 was made for this gift. Tell the donor it is cancelled.",
    );
    expect(await question("Card Giver")).not.toContain("Receipt");
    expect(await question("No One")).not.toContain("Receipt");
    expect(api.count(DELETE)).toBe(0);
  });

  it("shows the method and note, and no Refund for a gift added by hand", async () => {
    await openGift({ note: "Envelope 7", refundableCents: 5000 });
    expect(screen.getByText("Envelope 7")).toBeTruthy();
    expect(screen.getByText("Cash")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
    await axeFindsNothing();
  });

  it("offers Email receipt for an unsent receipt with an address only", async () => {
    const api = await openGift({}, staff, { [RESEND]: () => json(200, { outcome: "sent" }) });
    press("Email receipt");
    expect(await screen.findByText("The receipt has been sent.")).toBeTruthy();
    expect(api.count(RESEND)).toBe(1);
    cleanup();

    await openGift({ donorEmail: null });
    expect(screen.queryByRole("button", { name: "Email receipt" })).toBeNull();
    expect(screen.getByRole("button", { name: "Print receipt" })).toBeTruthy();
  });

  it("shows no receipt buttons for a gift with no receipt", async () => {
    await openGift({ receiptStatus: "none", receiptNumber: null, donorName: null });
    expect(screen.queryByRole("button", { name: /receipt/i })).toBeNull();
  });

  it("says why a receipt could not be sent without the legal name", async () => {
    await openGift({}, treasurer, {
      [RESEND]: () => json(409, { error: "legal_name_required" }),
    });
    press("Email receipt");
    expect(
      await screen.findByText(/Fill in your legal name before receipts can be sent or printed\./),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "Giving settings" })).toBeTruthy();
  });

  it("prints the receipt on the print sheet with the server's words", async () => {
    const api = await openGift({}, treasurer, {
      [PRINT]: () =>
        json(200, {
          number: "R12",
          subject: "Your receipt R12",
          text: "Receipt R12\nPaid by: Cash",
        }),
    });
    press("Print receipt");
    await waitFor(() => {
      expect(window.print).toHaveBeenCalledTimes(1);
    });
    const sheet = document.querySelector('[data-slot="print-sheet"]')!;
    expect(sheet.textContent).toBe("Receipt R12\nPaid by: Cash");
    expect(api.bodies(PRINT)[0]).toEqual({ communitySlug: SLUG, id: GIFT });
    await axeFindsNothing();
    press("Back to the gift");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Print receipt" }));
  });

  it("shows nothing about contacts without people.view", async () => {
    const api = await openGift({}, treasurer);
    expect(screen.queryByText("Contact")).toBeNull();
    expect(screen.queryByRole("button", { name: "Link contact" })).toBeNull();
    expect(api.count(PEOPLE)).toBe(0);
  });

  it("links a contact, with the other gifts of the address only when ticked", async () => {
    const api = await openGift(
      { contact: null, sameEmail: { count: 3, names: ["Ada Example", "Bo Example"] } },
      staff,
      { [LINK]: () => json(200, { linked: 4, more: true }) },
    );
    expect(screen.getByText("Not linked to a contact.")).toBeTruthy();
    press("Link contact");
    const dialog = await screen.findByRole("dialog");
    const box = within(dialog).getByLabelText(
      "Also the other gifts from this email address that aren't linked",
    ) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(
      within(dialog).getByText("3 gifts. Names on them: Ada Example, Bo Example."),
    ).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(within(dialog).getByText("Choose a contact.")).toBeTruthy();
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Mary Quill/ }));
    fireEvent.click(box);
    await axeFindsNothing();
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    const line = await screen.findByText(
      "4 gifts are linked. Some gifts from this address are still not linked. Choose Change, tick the box and press Save to link them.",
    );
    expect(api.bodies(LINK)[0]).toEqual({
      communitySlug: SLUG,
      id: GIFT,
      personId: PERSON,
      includeSameEmail: true,
    });
    await waitFor(() => {
      expect(line.contains(document.activeElement) || document.activeElement === line).toBe(true);
    });
  });

  it("changes and removes a link, and names a deleted contact", async () => {
    const api = await openGift(
      { contact: { personId: PERSON, name: null }, sameEmail: { count: 0, names: [] } },
      staff,
      { [LINK]: () => json(200, { linked: 1, more: false }) },
    );
    expect(screen.getByText("Deleted contact")).toBeTruthy();
    press("Change contact");
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByLabelText(/Also the other gifts/)).toBeNull();
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Noel Tarn/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await screen.findByText("The gift is linked.");
    fireEvent.click(await screen.findByRole("button", { name: "Remove contact" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Remove the contact from this gift?")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    await screen.findByText("The contact has been removed.");
    expect(api.bodies(LINK).map((body) => body.personId)).toEqual([OTHER_PERSON, null]);
  });

  it("says a contact can't be linked, and keeps the dialog", async () => {
    await openGift({ contact: null, sameEmail: { count: 0, names: [] } }, staff, {
      [LINK]: () => json(409, { error: "contact_gone" }),
    });
    press("Link contact");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(await within(dialog).findByRole("checkbox", { name: /Mary Quill/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(
        "That contact can't be chosen. They may have been deleted. Choose another.",
      ),
    ).toBeTruthy();
  });
});

describe("yearly statement", () => {
  const statement = (over: Record<string, unknown> = {}) =>
    json(200, {
      financialYear: 2027,
      years: [2027, 2026],
      madeOn: "2027-01-01",
      donorName: "Ada Example",
      email: "ada@example.test",
      legalName: "Test Parish",
      abn: null,
      lines: [
        {
          receivedOn: "2026-08-01",
          campaignTitle: "Roof appeal",
          method: "cash",
          receiptNumber: "R12",
          amountCents: 5000,
          refundedCents: 0,
          donorName: "Ada Example",
        },
      ],
      totalCents: 5000,
      subject: "Your giving statement",
      text: "Giving statement 2026-27\nTotal: $50.00",
      ...over,
    });

  async function openStatement(handlers: Record<string, Handler>, who: PeopleAccess = treasurer) {
    const api = installApi({
      [LIST]: () => json(200, list([donationRow({ id: GIFT })])),
      [GET]: () => json(200, donationDetail({ id: GIFT })),
      ...handlers,
    });
    renderGiving(<DonationsPage />, who);
    await communitiesLoaded();
    fireEvent.click(await screen.findByRole("button", { name: "Ada Example" }));
    fireEvent.click(await screen.findByRole("button", { name: "Yearly statement" }));
    return api;
  }

  it("shows the years, the words and prints them, and passes axe", async () => {
    const api = await openStatement({
      [READ]: (body) =>
        statement(body.financialYear === 2026 ? { financialYear: 2026, text: "Older" } : {}),
    });
    expect(await screen.findByText(/Total: \$50\.00/)).toBeTruthy();
    const years = field("Financial year") as unknown as HTMLSelectElement;
    expect([...years.options].map((o) => o.textContent)).toEqual([
      "2026-27 (1 July 2026 to 30 June 2027)",
      "2025-26 (1 July 2025 to 30 June 2026)",
    ]);
    expect(api.bodies(READ)[0]).toEqual({ communitySlug: SLUG, donationId: GIFT });
    await axeFindsNothing();
    press("Print");
    expect(window.print).toHaveBeenCalledTimes(1);
    type("Financial year", "2026");
    expect(await screen.findByText("Older")).toBeTruthy();
    expect(api.bodies(READ)[1]).toMatchObject({ financialYear: 2026 });
    press("Back to the gift");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Yearly statement" }));
  });

  it("shows the address and asks once before emailing", async () => {
    const api = await openStatement({
      [READ]: () => statement(),
      [SEND]: () => json(200, { outcome: "sent" }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Email statement" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("It will be sent to ada@example.test.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Send statement" }));
    expect(
      await screen.findByText("The statement has been sent to ada@example.test."),
    ).toBeTruthy();
    expect(api.bodies(SEND)[0]).toEqual({
      communitySlug: SLUG,
      donationId: GIFT,
      financialYear: 2027,
    });
  });

  it("offers printing when there is no address", async () => {
    await openStatement({ [READ]: () => statement({ email: null }) });
    expect(
      await screen.findByText(
        "There is no email address for this donor. Print the statement instead.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Email statement" })).toBeNull();
    expect(screen.getByRole("button", { name: "Print" })).toBeTruthy();
  });

  it("says there are no gifts in this year", async () => {
    await openStatement({ [READ]: () => statement({ years: [], lines: [], totalCents: 0 }) });
    expect(await screen.findByText("No gifts in this year.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Print" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Email statement" })).toBeNull();
  });

  it.each([
    [409, "link_first", "Link this gift to a contact first."],
    [409, "legal_name_required", /Fill in your legal name/],
    [409, "contact_gone", "This contact has been deleted, so there is no statement."],
    [
      403,
      null,
      "This gift is linked to a contact. Someone who may see contacts can make the statement.",
    ],
  ])("says why there is no statement (%s %s)", async (status, error, words) => {
    await openStatement({ [READ]: () => json(status, error === null ? undefined : { error }) });
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it("says when the email could not be sent", async () => {
    await openStatement({
      [READ]: () => statement(),
      [SEND]: () => json(200, { outcome: "failed" }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Email statement" }));
    await act(async () => {
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Send statement" }),
      );
    });
    expect(
      await screen.findByText("The statement could not be sent. Try again, or print it."),
    ).toBeTruthy();
  });

  it.each([
    [
      200,
      { outcome: "unsure" },
      "We can't tell whether it was sent. Check before you send it again.",
    ],
    [
      409,
      { error: "statement_queued" },
      "This donor is in the run that is going now. Print the statement, or wait.",
    ],
  ])("says what happened to the email (%s %o)", async (status, answer, words) => {
    await openStatement({
      [READ]: () => statement(),
      [SEND]: () => json(status, answer),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Email statement" }));
    await act(async () => {
      fireEvent.click(
        within(await screen.findByRole("dialog")).getByRole("button", { name: "Send statement" }),
      );
    });
    expect(await screen.findByText(words)).toBeTruthy();
  });
});
