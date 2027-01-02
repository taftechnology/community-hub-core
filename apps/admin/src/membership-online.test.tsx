import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearCommunitySuspended } from "./suspended-communities";
import {
  accessFor,
  ATTENTION,
  attentionBody,
  CANCEL_REPEAT,
  cleanup,
  deferred,
  DELETE,
  FACTORS,
  FRESH,
  installApi,
  json,
  LIST,
  listBody,
  makeDetail,
  makePlan,
  makeRequest,
  makeRow,
  makeTerm,
  PEOPLE,
  PEOPLE_CREATE,
  PLANS,
  READ,
  REFUND,
  REMOVE,
  renderMembership,
  RESEND,
  RESOLVE,
  SETTINGS_SAVE,
  SLUG,
  STATUS,
  TEMPLATES,
  templatesBody,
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
const dialog = (name: string) => screen.findByRole("dialog", { name });
const press = (inside: HTMLElement, name: string | RegExp) => {
  clickOn(within(inside).getByRole("button", { name }));
};
const noDialog = () =>
  waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
const focused = (node: () => Element) =>
  waitFor(() => {
    expect(document.activeElement).toBe(node());
  });
const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};
const bodiesOf = (api: ReturnType<typeof installApi>, path: string) =>
  api.calls.filter((call) => call.path === path).map((call) => call.body);

const factors = {
  [FACTORS]: () => json(200, { totp: {}, passkeys: [] }),
  [FRESH]: () => new Response(null, { status: 204 }),
};

/** Types the code and confirms. */
async function passCheck() {
  fireEvent.change(await screen.findByLabelText("Authenticator code"), {
    target: { value: "123456" },
  });
  click("Confirm");
}

/** The Members tab with these requests; `after` is what the list answers once a write is made. */
async function withRequests(
  requests: ReturnType<typeof makeRequest>[],
  more: Record<string, Handler> = {},
  after: ReturnType<typeof makeRequest>[] = [],
  access = accessFor(),
  billing: "ok" | "read_only" = "ok",
) {
  let reads = 0;
  const api = installApi({
    [LIST]: () => json(200, listBody([])),
    [ATTENTION]: () => json(200, attentionBody(++reads === 1 ? requests : after)),
    [PEOPLE]: () =>
      json(200, {
        items: [
          { id: CONTACT_ID, givenName: "Jamie", familyName: "Sample", isMinor: false },
          { id: uuid(), givenName: "Kid", familyName: "Sample", isMinor: true },
        ],
      }),
    ...factors,
    ...more,
  });
  const view = renderMembership(access, billing);
  await screen.findByRole("heading", { name: /^Needs attention/ });
  return { api, view };
}

const item = (name: string) => screen.getByRole("heading", { name }).closest("li") as HTMLElement;

function oneMember(
  over: Parameters<typeof makeDetail>[0] = {},
  more: Record<string, Handler> = {},
) {
  const detail = makeDetail({ name: "Jo Member", ...over });
  const label = `Jo Member, ${detail.number}`;
  const api = installApi({
    [LIST]: () =>
      json(200, listBody([makeRow({ id: detail.id, name: "Jo Member", number: detail.number })])),
    [READ]: () => json(200, { membership: detail, timeZone: "Australia/Sydney" }),
    ...factors,
    ...more,
  });
  return { api, detail, label };
}

async function openPage(label: string) {
  fireEvent.click(await screen.findByRole("button", { name: label }));
  await screen.findByRole("heading", { name: "Jo Member" });
}

const paid = (over: object = {}) => ({
  requestId: uuid(),
  paidAt: "2026-07-01T01:00:00.000Z",
  takenCents: 12000,
  refundedCents: 0,
  disputed: false,
  refundableCents: 12000,
  receiptStatus: "sent" as const,
  ...over,
});

const monthly = (over: object = {}) => ({
  amountCents: 1000,
  nextPaymentAt: "2026-08-01T01:00:00.000Z",
  status: "active" as "pending" | "active" | "past_due" | "cancelled",
  cancelPending: false,
  ...over,
});

describe("Membership paid online", () => {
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

  describe("needs attention", () => {
    it("is not there when nothing needs it", async () => {
      const api = installApi({ [LIST]: () => json(200, listBody([])) });
      renderMembership();
      await screen.findByText("No members yet");
      await settle();
      expect(bodiesOf(api, ATTENTION)).toEqual([{ communitySlug: SLUG }]);
      expect(screen.queryByRole("heading", { name: /Needs attention/ })).toBeNull();
    });

    it("shows each request with what is known about it", async () => {
      const { view } = await withRequests([
        makeRequest({
          reason: "amount_differs",
          takenCents: 9000,
          refundedCents: 1000,
          repeats: true,
        }),
      ]);
      expect(screen.getByRole("heading", { name: "Needs attention (1)" })).toBeTruthy();
      expect(
        screen.getByText(
          "Online payments and requests that couldn't be finished. Choose what to do with each one.",
        ),
      ).toBeTruthy();
      const one = item("Pat Payer");
      for (const words of [
        "pat@example.com",
        "0400000001",
        "Family, Annual",
        `${shownDay("2026-07-01")} to ${shownDay("2027-06-30")}`,
        "A$120.00",
        "A$90.00",
        shownDay("2026-07-01"),
        "A$10.00",
        "Pays every month",
        "The amount taken is different from the price.",
      ]) {
        expect(within(one).getByText(words)).toBeTruthy();
      }
      expect(within(one).getByText("Amount taken")).toBeTruthy();
      expect(within(one).getByText("Refunded so far")).toBeTruthy();
      await axeClean(view.container);
    });

    it("leaves out the amount taken when it is what was asked", async () => {
      await withRequests([makeRequest()]);
      const one = item("Pat Payer");
      expect(within(one).queryByText("Amount taken")).toBeNull();
      expect(within(one).queryByText("Refunded so far")).toBeNull();
      expect(within(one).queryByText("Pays every month")).toBeNull();
    });

    it.each([
      ["no_single_contact", "We couldn't match this to one contact."],
      ["already_has_plan", "This person already has this plan, so it needs your decision."],
      ["amount_differs", "The amount taken is different from the price."],
      [
        "second_repeat",
        "A membership already pays every month, so these new monthly payments are being cancelled.",
      ],
      ["membership_gone", "The membership this payment was for can't be found."],
    ] as const)("gives the reason %s in plain words", async (reason, words) => {
      await withRequests([makeRequest({ reason })]);
      expect(within(item("Pat Payer")).getByText(words)).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/deleted|hidden|child|minor/i);
    });

    it("says so when the name and the amount were not kept, and offers no refund", async () => {
      await withRequests([
        makeRequest({
          name: null,
          email: null,
          phone: null,
          takenCents: null,
          paidAt: null,
          canFinish: false,
          canRefund: false,
          canRemove: false,
        }),
      ]);
      const one = item("Name not kept");
      expect(
        within(one).getByText(
          "The payment came more than 7 days after the form was sent. Find the payer in Stripe.",
        ),
      ).toBeTruthy();
      expect(
        within(one).getByText("The amount isn't known here. Check it in Stripe."),
      ).toBeTruthy();
      expect(within(one).getAllByText("Not kept")).toHaveLength(2);
      expect(within(one).queryByText("None")).toBeNull();
      expect(within(one).queryByText("We couldn't match this to one contact.")).toBeNull();
      expect(within(one).queryByRole("button")).toBeNull();
      expect([...one.querySelectorAll("dd")].every((each) => each.textContent !== "")).toBe(true);
    });

    it("keeps the other reasons when the name wasn't kept", async () => {
      await withRequests([makeRequest({ name: null, reason: "amount_differs" })]);
      expect(
        within(item("Name not kept")).getByText("The amount taken is different from the price."),
      ).toBeTruthy();
    });

    it("says None for a phone that was not given", async () => {
      await withRequests([makeRequest({ phone: null })]);
      expect(within(item("Pat Payer")).getByText("None")).toBeTruthy();
    });

    it("says Not paid for a request that never was", async () => {
      await withRequests([
        makeRequest({ takenCents: 0, paidAt: null, canRefund: false, canRemove: true }),
      ]);
      expect(within(item("Pat Payer")).getByText("Not paid")).toBeTruthy();
    });

    it("names each request's buttons apart", async () => {
      await withRequests([makeRequest({ canRemove: true }), makeRequest({ canRemove: true })]);
      for (const n of [1, 2]) {
        for (const words of ["Choose contact", "Refund", "Remove"]) {
          expect(
            screen.getByRole("button", { name: `${words} for Pat Payer, request ${String(n)}` }),
          ).toBeTruthy();
        }
      }
    });

    it("shows 50 and then more", async () => {
      const first = makeRequest({ name: "First Payer" });
      const second = makeRequest({ name: "Second Payer" });
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [ATTENTION]: (body) =>
          json(
            200,
            body.cursor === undefined
              ? attentionBody([first], { nextCursor: "next", total: 2 })
              : attentionBody([second], { total: 2 }),
          ),
      });
      renderMembership();
      await screen.findByRole("heading", { name: "Needs attention (2)" });
      click("Show more");
      await screen.findByRole("heading", { name: "Second Payer" });
      expect(screen.getByRole("heading", { name: "First Payer" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
      await focused(() => screen.getByRole("heading", { name: "Second Payer" }));
      expect(bodiesOf(api, ATTENTION).at(-1)).toEqual({ communitySlug: SLUG, cursor: "next" });
    });

    it("offers Retry when offline", async () => {
      let reads = 0;
      installApi({
        [LIST]: () => json(200, listBody([])),
        [ATTENTION]: () =>
          ++reads === 1
            ? Promise.reject(new TypeError("offline"))
            : json(200, attentionBody([makeRequest()])),
      });
      renderMembership();
      expect(
        await screen.findByText("You seem to be offline. Check your connection and try again."),
      ).toBeTruthy();
      click("Retry");
      await screen.findByRole("heading", { name: "Pat Payer" });
    });

    it.each([
      ["read-only", accessFor(), "read_only" as const],
      ["suspended", accessFor({ suspended: true }), "ok" as const],
    ])("turns the buttons off when %s", async (_label, access, billing) => {
      await withRequests([makeRequest({ canRemove: true })], {}, [], access, billing);
      for (const button of within(item("Pat Payer")).getAllByRole("button")) {
        expect(button.getAttribute("aria-disabled")).toBe("true");
      }
    });

    it("offers no Choose contact without people.view, and says who can", async () => {
      await withRequests([makeRequest()], {}, [], accessFor({ view: false }));
      expect(screen.queryByRole("button", { name: /^Choose contact/ })).toBeNull();
      expect(screen.getByText("Someone who can see People can choose the contact.")).toBeTruthy();
    });

    it("offers no Refund without giving.refund, and says who can", async () => {
      await withRequests([makeRequest()], {}, [], accessFor({ refund: false }));
      expect(screen.queryByRole("button", { name: /^Refund/ })).toBeNull();
      expect(screen.getByText("Someone who can refund gifts can refund this.")).toBeTruthy();
    });

    it.each([
      [12000, "The person you choose becomes an active member, or gets the term added."],
      [0, "The person you choose is saved as a Pending member. Activate them once they have paid."],
    ])("says what choosing a contact does when %i was taken", async (takenCents, words) => {
      const request = makeRequest({ takenCents });
      const { api, view } = await withRequests([request], {
        [RESOLVE]: () => json(200, { finished: true }),
      });
      click("Choose contact for Pat Payer, request 1");
      const form = await dialog("Choose contact");
      expect(within(form).getByText(words)).toBeTruthy();
      await within(form).findByRole("checkbox", { name: /Jamie Sample/ });
      expect(within(form).queryByRole("checkbox", { name: /Kid Sample/ })).toBeNull();
      await axeClean(view.baseElement);
      press(form, "Use this contact");
      expect(within(form).getByText("Choose a contact.")).toBeTruthy();
      fireEvent.click(within(form).getByRole("checkbox", { name: /Jamie Sample/ }));
      press(form, "Use this contact");
      expect(await screen.findByText("Request finished.")).toBeTruthy();
      expect(bodiesOf(api, RESOLVE)).toEqual([
        { communitySlug: SLUG, id: request.id, personId: CONTACT_ID },
      ]);
      // The section went with its last request: focus goes to the screen's title.
      await focused(() => screen.getByRole("heading", { name: "Membership" }));
      expect(screen.queryByRole("heading", { name: /Needs attention/ })).toBeNull();
      expect(bodiesOf(api, LIST)).toHaveLength(2);
    });

    it("says whose request it is above the contacts", async () => {
      await withRequests([makeRequest({ takenCents: 9000 })]);
      click("Choose contact for Pat Payer, request 1");
      const form = await dialog("Choose contact");
      for (const words of [
        "Pat Payer",
        "pat@example.com",
        "0400000001",
        "Family, Annual",
        "Amount taken",
        "A$90.00",
      ]) {
        expect(within(form).getByText(words)).toBeTruthy();
      }
    });

    it("says what is known when the name wasn't kept", async () => {
      await withRequests([makeRequest({ name: null, email: null, phone: null })]);
      click("Choose contact for Name not kept, request 1");
      const form = await dialog("Choose contact");
      for (const words of [
        "Family, Annual",
        "A$120.00",
        shownDay("2026-07-01"),
        "Find the payer in Stripe.",
      ]) {
        expect(within(form).getByText(words)).toBeTruthy();
      }
      expect(within(form).queryByText("Email")).toBeNull();
      expect(within(form).queryByText("Phone")).toBeNull();
    });

    it("adds a new contact first", async () => {
      const made = uuid();
      const { api } = await withRequests([makeRequest()], {
        [PEOPLE_CREATE]: () => json(201, { personId: made }),
        [RESOLVE]: () => json(200, { finished: true }),
      });
      click("Choose contact for Pat Payer, request 1");
      const form = await dialog("Choose contact");
      press(form, "New contact");
      fireEvent.change(within(form).getByLabelText(/Given name/), { target: { value: "New" } });
      fireEvent.change(within(form).getByLabelText(/Family name/), { target: { value: "Adult" } });
      press(form, "Save contact");
      await within(form).findByRole("checkbox", { name: /New Adult/ });
      press(form, "Use this contact");
      await screen.findByText("Request finished.");
      expect(bodiesOf(api, RESOLVE)[0]).toMatchObject({ personId: made });
    });

    it.each([
      ["contact_gone", 12000, "This contact can't be a member. Check the contact in All Contacts."],
      [
        "already_member",
        12000,
        "This person already has this membership. Choose another contact, or refund the payment.",
      ],
      [
        "already_member",
        0,
        "This person already has this membership. Choose another contact, or remove the request.",
      ],
      [
        "invalid_status",
        12000,
        "This person's membership of this plan is Pending. Delete that membership first, or refund the payment.",
      ],
      [
        "term_not_started",
        12000,
        "This person's membership already has a term that hasn't started. Refund the payment instead.",
      ],
      [
        "overlaps_term",
        12000,
        "The dates paid for overlap this person's membership, and part of a year can't be moved. Refund the payment instead.",
      ],
    ])("explains %s with %i taken", async (code, takenCents, words) => {
      await withRequests([makeRequest({ takenCents })], {
        [RESOLVE]: () => json(409, { code }),
      });
      click("Choose contact for Pat Payer, request 1");
      const form = await dialog("Choose contact");
      fireEvent.click(await within(form).findByRole("checkbox", { name: /Jamie Sample/ }));
      press(form, "Use this contact");
      expect(await within(form).findByText(words)).toBeTruthy();
    });

    it.each([
      [409, { code: "conflict" }],
      [404, {}],
    ])("reloads when choosing answers %i", async (status, body) => {
      const { api } = await withRequests([makeRequest()], { [RESOLVE]: () => json(status, body) }, [
        makeRequest({ name: "Newer Payer" }),
      ]);
      click("Choose contact for Pat Payer, request 1");
      const form = await dialog("Choose contact");
      fireEvent.click(await within(form).findByRole("checkbox", { name: /Jamie Sample/ }));
      press(form, "Use this contact");
      expect(
        await screen.findByText("This request has changed. The list has been loaded again."),
      ).toBeTruthy();
      await noDialog();
      await screen.findByRole("heading", { name: "Newer Payer" });
      expect(bodiesOf(api, ATTENTION)).toHaveLength(2);
      await focused(() => screen.getByRole("heading", { name: "Needs attention (1)" }));
    });

    it("asks before removing, and gives focus back on Keep it", async () => {
      const request = makeRequest({
        takenCents: 0,
        paidAt: null,
        canRefund: false,
        canRemove: true,
      });
      const { api, view } = await withRequests(
        [request],
        { [REMOVE]: () => json(200, { removed: true }) },
        [makeRequest({ name: "Other Payer" })],
      );
      const name = "Remove for Pat Payer, request 1";
      click(name);
      const confirm = await dialog("Remove request?");
      expect(confirm.textContent).toContain(
        "Remove the request from Pat Payer? It leaves this list. This cannot be undone.",
      );
      await axeClean(view.baseElement);
      press(confirm, "Keep it");
      await noDialog();
      await focused(() => screen.getByRole("button", { name }));
      expect(bodiesOf(api, REMOVE)).toHaveLength(0);
      click(name);
      press(await dialog("Remove request?"), "Remove");
      expect(await screen.findByText("Request removed.")).toBeTruthy();
      expect(bodiesOf(api, REMOVE)).toEqual([{ communitySlug: SLUG, id: request.id }]);
      await focused(() => screen.getByRole("heading", { name: "Needs attention (1)" }));
    });

    it("says the payment's record stays, and monthly payments stop", async () => {
      await withRequests([makeRequest({ canRemove: true, canRefund: false, repeats: true })]);
      click("Remove for Pat Payer, request 1");
      expect((await dialog("Remove request?")).textContent).toContain(
        "Remove the request from Pat Payer? It leaves this list. The record of the payment is kept. Any monthly payments for it are stopped if no member has them. This cannot be undone.",
      );
    });

    it("reloads when a removal finds the request changed", async () => {
      await withRequests([makeRequest({ canRemove: true })], {
        [REMOVE]: () => json(409, { code: "conflict" }),
      });
      click("Remove for Pat Payer, request 1");
      press(await dialog("Remove request?"), "Remove");
      expect(
        await screen.findByText("This request has changed. The list has been loaded again."),
      ).toBeTruthy();
      await noDialog();
    });
  });

  describe("refund", () => {
    const open = async (
      more: Record<string, Handler> = {},
      over: Parameters<typeof makeRequest>[0] = {},
      after: ReturnType<typeof makeRequest>[] = [],
    ) => {
      const request = makeRequest(over);
      const made = await withRequests(
        [request],
        { [REFUND]: () => json(200, { refundedCents: 12000, status: "refunded" }), ...more },
        after,
      );
      click("Refund for Pat Payer, request 1");
      return { ...made, request, form: await dialog("Refund payment") };
    };

    it.each([
      [{ takenCents: 9000 }, "Pat Payer", "Pat Payer"],
      [{ takenCents: 9000, name: null }, "Name not kept", "Name not kept"],
    ])("says whose payment it is %#", async (over, button, who) => {
      const request = makeRequest(over);
      await withRequests([request]);
      click(`Refund for ${button}, request 1`);
      const form = await dialog("Refund payment");
      for (const words of [who, shownDay("2026-07-01"), "Amount taken", "A$90.00"]) {
        expect(within(form).getByText(words)).toBeTruthy();
      }
    });

    it("refunds all of what is left, without sending an amount", async () => {
      const { api, request, form, view } = await open({}, { repeats: true });
      expect(form.textContent).toContain("The money goes back to the payer's card.");
      expect(form.textContent).toContain(
        "A full refund closes this request and stops its monthly payments if no member has them.",
      );
      expect(
        (
          within(form).getByRole("radio", {
            name: "All of what is left, A$120.00",
          }) as HTMLInputElement
        ).checked,
      ).toBe(true);
      await axeClean(view.baseElement);
      press(form, "Refund");
      expect(await screen.findByText("Refunded. A$120.00 has gone back.")).toBeTruthy();
      expect(bodiesOf(api, REFUND)).toEqual([{ communitySlug: SLUG, id: request.id }]);
      await focused(() => screen.getByRole("heading", { name: "Membership" }));
    });

    it("refunds a part, in cents, and focus returns to Refund", async () => {
      const left = makeRequest({ refundedCents: 2500 });
      let reads = 0;
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [ATTENTION]: () => {
          reads += 1;
          return json(200, attentionBody([reads === 1 ? { ...left, refundedCents: 0 } : left]));
        },
        [REFUND]: () => json(200, { refundedCents: 2500, status: "partly_refunded" }),
      });
      renderMembership();
      await screen.findByRole("heading", { name: "Pat Payer" });
      click("Refund for Pat Payer, request 1");
      const form = await dialog("Refund payment");
      fireEvent.click(within(form).getByRole("radio", { name: "Part of it" }));
      const amount = within(form).getByLabelText("Amount to refund in A$");
      for (const [typed, words] of [
        ["abc", "Enter an amount, such as 25 or 25.50."],
        ["0", "Enter an amount, such as 25 or 25.50."],
        ["121", "You can refund up to A$120.00."],
      ] as const) {
        fireEvent.change(amount, { target: { value: typed } });
        press(form, "Refund");
        expect(within(form).getByText(words)).toBeTruthy();
        expect(document.activeElement).toBe(amount);
      }
      fireEvent.change(amount, { target: { value: "25" } });
      press(form, "Refund");
      expect(
        await screen.findByText("Refunded. A$25.00 of this payment has gone back so far."),
      ).toBeTruthy();
      expect(bodiesOf(api, REFUND)).toEqual([
        { communitySlug: SLUG, id: left.id, amountCents: 2500 },
      ]);
      await within(item("Pat Payer")).findByText("Refunded so far");
      await focused(() => screen.getByRole("button", { name: "Refund for Pat Payer, request 1" }));
    });

    it("asks for the second factor, then sends the refund once more", async () => {
      let sends = 0;
      const ways = deferred<Response>();
      const { api, form } = await open({
        // Held back: the panel says it is checking, and the reason comes only afterwards.
        [FACTORS]: () => ways.promise,
        [REFUND]: () =>
          ++sends === 1
            ? json(403, { error: "fresh_required" })
            : json(200, { refundedCents: 12000, status: "refunded" }),
      });
      press(form, "Refund");
      expect(await screen.findByRole("heading", { name: "Confirm it's you" })).toBeTruthy();
      expect(screen.getByText("Checking how you confirm it's you…")).toBeTruthy();
      ways.resolve(json(200, { totp: {}, passkeys: [] }));
      expect(await screen.findByText("Do this before you refund a payment.")).toBeTruthy();
      await passCheck();
      expect(await screen.findByText("Refunded. A$120.00 has gone back.")).toBeTruthy();
      expect(api.count(REFUND)).toBe(2);
    });

    it("sends nothing again when the check is refused or left", async () => {
      const { api, form } = await open({
        [REFUND]: () => json(403, { error: "fresh_required" }),
        [FRESH]: () => new Response(null, { status: 401 }),
      });
      press(form, "Refund");
      await passCheck();
      await screen.findByText(/code/i, { selector: "[role=alert] *, [role=alert]" });
      expect(api.count(REFUND)).toBe(1);
      click("Cancel");
      const back = await dialog("Refund payment");
      expect(within(back).getByRole("button", { name: "Refund" })).toBeTruthy();
      expect(api.count(REFUND)).toBe(1);
    });

    it.each([
      [403, "recovery_session", "Sign in again with your authenticator before you do this."],
      [409, "amount_too_large", "That is more than can still be refunded."],
      [409, "already_refunded", "This payment has already been refunded in full."],
      [
        409,
        "refund_pending",
        "A refund of a different amount is still waiting to finish. Choose “All of what is left” to finish it.",
      ],
      [409, "not_refundable", "This payment can't be refunded."],
      [
        409,
        "payments_not_ready",
        "Your community's payment account isn't ready, so nothing was refunded.",
      ],
      [
        502,
        "provider_unavailable",
        "The payment provider did not answer, so the refund may or may not have gone through. Try the same refund again. It won't be made twice.",
      ],
      [403, "", "You do not have permission to do that."],
      [500, "", "The refund did not go through. Try again."],
    ])("explains %i %s and loads the list again", async (status, error, words) => {
      const { api, form } = await open(
        { [REFUND]: () => json(status, error === "" ? {} : { error }) },
        {},
        [makeRequest()],
      );
      press(form, "Refund");
      expect(await screen.findByText(words)).toBeTruthy();
      await noDialog();
      await waitFor(() => {
        expect(api.count(ATTENTION)).toBe(2);
      });
    });

    it("says to check what was refunded when the answer never came", async () => {
      const { form } = await open({ [REFUND]: () => Promise.reject(new TypeError("offline")) });
      press(form, "Refund");
      expect(
        await screen.findByText(
          "We couldn't confirm the refund. Check what has been refunded before you try again.",
        ),
      ).toBeTruthy();
    });

    it("says the request changed when it has gone", async () => {
      const { form } = await open({ [REFUND]: () => json(404, {}) });
      press(form, "Refund");
      expect(
        await screen.findByText("This request has changed. The list has been loaded again."),
      ).toBeTruthy();
    });
  });

  describe("the member's page", () => {
    const terms = () => screen.getByRole("table", { name: "Terms" });

    it("shows how a term was paid", async () => {
      const { label } = oneMember({
        terms: [
          makeTerm({
            invoiceNumber: "INV000002",
            payment: paid({ refundedCents: 2000, refundableCents: 10000, disputed: true }),
          }),
          makeTerm({ invoiceNumber: "INV000001", payment: paid({ receiptStatus: "pending" }) }),
          makeTerm({ invoiceNumber: "INV000000" }),
        ],
      });
      const view = renderMembership();
      await openPage(label);
      for (const words of [
        "A$20.00 refunded",
        "Disputed",
        "Receipt sent",
        "Receipt waiting",
        "Not paid online",
      ]) {
        expect(within(terms()).getByText(words)).toBeTruthy();
      }
      expect(
        within(terms()).getAllByText(`Paid online on ${shownDay("2026-07-01")}, A$120.00`),
      ).toHaveLength(2);
      expect(within(terms()).queryByRole("button", { name: /Send receipt again/ })).toBeNull();
      await axeClean(view.container);
    });

    it("has no Payment column when nothing was paid online", async () => {
      const { label } = oneMember();
      renderMembership();
      await openPage(label);
      expect(within(terms()).queryByText("Not paid online")).toBeNull();
      expect(screen.queryByRole("heading", { name: "Monthly payment" })).toBeNull();
    });

    it("sends a failed receipt again", async () => {
      const payment = paid({ receiptStatus: "failed" });
      const { api, label } = oneMember(
        { terms: [makeTerm({ payment })] },
        { [RESEND]: () => json(200, { queued: true }) },
      );
      renderMembership();
      await openPage(label);
      expect(within(terms()).getByText("Receipt failed")).toBeTruthy();
      click("Send receipt again for INV000001");
      expect(await screen.findByText("The receipt will be sent again shortly.")).toBeTruthy();
      expect(bodiesOf(api, RESEND)).toEqual([{ communitySlug: SLUG, id: payment.requestId }]);
      // The message shows before the membership is read again.
      await waitFor(() => {
        expect(api.count(READ)).toBe(2);
      });
      await focused(() => screen.getByRole("heading", { name: "Terms" }));
    });

    it.each([
      [409, "invalid_status", "This receipt is no longer marked as failed."],
      [404, "", "This has changed. The membership has been loaded again."],
    ])("explains a resend that answers %i", async (status, code, words) => {
      const { label } = oneMember(
        { terms: [makeTerm({ payment: paid({ receiptStatus: "failed" }) })] },
        { [RESEND]: () => json(status, { code }) },
      );
      renderMembership();
      await openPage(label);
      click("Send receipt again for INV000001");
      expect(await screen.findByText(words)).toBeTruthy();
    });

    it("refunds a term, and says the membership stays", async () => {
      const payment = paid();
      const { api, label } = oneMember(
        { terms: [makeTerm({ payment })] },
        { [REFUND]: () => json(200, { refundedCents: 12000, status: "refunded" }) },
      );
      renderMembership();
      await openPage(label);
      click("Refund INV000001");
      const form = await dialog("Refund payment");
      expect(form.textContent).toContain("This doesn't end the membership.");
      expect(form.textContent).not.toContain("monthly payments");
      expect(form.textContent).not.toContain("closes this request");
      for (const words of [
        "Invoice",
        "INV000001",
        shownDay("2026-07-01"),
        "Amount taken",
        "A$120.00",
      ]) {
        expect(within(form).getByText(words)).toBeTruthy();
      }
      press(form, "Refund");
      expect(await screen.findByText("Refunded. A$120.00 has gone back.")).toBeTruthy();
      expect(bodiesOf(api, REFUND)).toEqual([{ communitySlug: SLUG, id: payment.requestId }]);
      // The message shows before the membership is read again.
      await waitFor(() => {
        expect(api.count(READ)).toBe(2);
      });
    });

    it.each([
      ["is running", monthly(), true],
      ["is being cancelled", monthly({ cancelPending: true }), false],
      ["was cancelled", monthly({ status: "cancelled" }), false],
    ])("says after a term's refund whether a monthly payment that %s goes on", async (...row) => {
      const [, repeat, goesOn] = row;
      const { label } = oneMember({ terms: [makeTerm({ payment: paid() })], repeat });
      renderMembership();
      await openPage(label);
      click("Refund INV000001");
      const form = await dialog("Refund payment");
      const more = "Their monthly payments go on. To stop them, use Cancel monthly payments.";
      expect(form.textContent).toContain(
        `This doesn't end the membership.${goesOn ? ` ${more}` : ""}`,
      );
      expect(form.textContent!.includes(more)).toBe(goesOn);
    });

    it("speaks of the membership when a term's refund finds it gone", async () => {
      const { label } = oneMember(
        { terms: [makeTerm({ payment: paid() })] },
        { [REFUND]: () => json(404, {}) },
      );
      renderMembership();
      await openPage(label);
      click("Refund INV000001");
      press(await dialog("Refund payment"), "Refund");
      expect(
        await screen.findByText("This has changed. The membership has been loaded again."),
      ).toBeTruthy();
    });

    it("offers no term refund without giving.refund", async () => {
      const { label } = oneMember({ terms: [makeTerm({ payment: paid() })] });
      renderMembership(accessFor({ refund: false }));
      await openPage(label);
      expect(screen.queryByRole("button", { name: /^Refund/ })).toBeNull();
    });

    it("turns the payment buttons off in a read-only community", async () => {
      const { label } = oneMember({
        terms: [makeTerm({ payment: paid({ receiptStatus: "failed" }) })],
        repeat: monthly(),
      });
      renderMembership(accessFor(), "read_only");
      await openPage(label);
      for (const name of [
        "Refund INV000001",
        "Send receipt again for INV000001",
        "Cancel monthly payments",
      ]) {
        expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
      }
    });

    it.each([
      [monthly(), "Active", true],
      [monthly({ status: "past_due" }), "Payment overdue", true],
      [monthly({ status: "pending", nextPaymentAt: null }), "Not started yet", true],
      [monthly({ status: "cancelled" }), "Cancelled", false],
    ])("shows the monthly payment %#", async (repeat, state, canCancel) => {
      const { label } = oneMember({ repeat });
      renderMembership();
      await openPage(label);
      const panel = screen
        .getByRole("heading", { name: "Monthly payment" })
        .closest("section") as HTMLElement;
      expect(within(panel).getByText("A$10.00 a month")).toBeTruthy();
      expect(within(panel).getByText(state)).toBeTruthy();
      expect(within(panel).queryByText("1 Aug 2026") !== null).toBe(
        repeat.status !== "cancelled" && repeat.nextPaymentAt !== null,
      );
      expect(
        within(panel).queryByRole("button", { name: "Cancel monthly payments" }) !== null,
      ).toBe(canCancel);
    });

    it("says a cancel is waiting", async () => {
      const { label } = oneMember({ repeat: monthly({ cancelPending: true }) });
      renderMembership();
      await openPage(label);
      expect(screen.getByText("Being cancelled")).toBeTruthy();
      expect(screen.queryByText("Active", { selector: "dd" })).toBeNull();
      expect(screen.getByText("Cancelling. We're waiting for confirmation.")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Cancel monthly payments" })).toBeNull();
    });

    async function openCancel(more: Record<string, Handler>) {
      const made = oneMember({ repeat: monthly() }, more);
      const view = renderMembership();
      await openPage(made.label);
      click("Cancel monthly payments");
      return { ...made, view, form: await dialog("Cancel monthly payments?") };
    }

    it("asks first, asks for the second factor, and then cancels", async () => {
      let sends = 0;
      const { api, detail, form, view } = await openCancel({
        [CANCEL_REPEAT]: () =>
          ++sends === 1 ? json(403, { error: "fresh_required" }) : json(200, { cancelled: true }),
      });
      expect(form.textContent).toContain(
        "They stop at once. The member keeps the month they paid for.",
      );
      expect(api.count(CANCEL_REPEAT)).toBe(0);
      await axeClean(view.baseElement);
      press(form, "Cancel monthly payments");
      expect(await screen.findByText("Do this before you cancel monthly payments.")).toBeTruthy();
      await passCheck();
      expect(await screen.findByText("Monthly payments cancelled.")).toBeTruthy();
      expect(bodiesOf(api, CANCEL_REPEAT)).toEqual([
        { communitySlug: SLUG, id: detail.id },
        { communitySlug: SLUG, id: detail.id },
      ]);
      await focused(() => screen.getByRole("heading", { name: "Monthly payment" }));
    });

    it("gives focus back on Keep them", async () => {
      const { api, form } = await openCancel({});
      press(form, "Keep them");
      await noDialog();
      await focused(() => screen.getByRole("button", { name: "Cancel monthly payments" }));
      expect(api.count(CANCEL_REPEAT)).toBe(0);
    });

    it("says nothing was changed when the cancel can't be confirmed", async () => {
      const { form } = await openCancel({
        [CANCEL_REPEAT]: () => json(502, { error: "provider_unavailable" }),
      });
      press(form, "Cancel monthly payments");
      expect(
        await screen.findByText(
          "We couldn't confirm that the payments have stopped, so nothing was changed. Try again in a few minutes.",
        ),
      ).toBeTruthy();
    });
  });

  describe("Make inactive and Delete stop monthly payments", () => {
    it.each([
      [
        monthly(),
        "Make the membership of Jo Member inactive? Their monthly payment of A$10.00 stops too, and Activate doesn't start it again.",
        "Their monthly payment of A$10.00 stops too.",
      ],
      [null, "Make the membership of Jo Member inactive?", null],
      [monthly({ status: "cancelled" }), "Make the membership of Jo Member inactive?", null],
    ])("asks on the page %#", async (repeat, inactive, deleting) => {
      const { api, label } = oneMember({ repeat });
      renderMembership();
      await openPage(label);
      click("Make inactive");
      const confirm = await dialog("Make membership inactive?");
      expect(confirm.textContent).toContain(inactive);
      expect(confirm.textContent).not.toContain("Any monthly payments");
      if (deleting === null) {
        expect(confirm.textContent).not.toContain("monthly");
      }
      press(confirm, "Cancel");
      await noDialog();
      await focused(() => screen.getByRole("button", { name: "Make inactive" }));
      expect(api.count(STATUS)).toBe(0);
      click("Delete");
      const remove = await dialog("Delete membership?");
      if (deleting === null) {
        expect(remove.textContent).not.toContain("stops too");
        expect(remove.textContent).not.toContain("stopped too");
      } else {
        expect(remove.textContent).toContain(deleting);
      }
    });

    it("says a monthly payment being cancelled is already stopping", async () => {
      const { label } = oneMember({ repeat: monthly({ cancelPending: true }) });
      renderMembership();
      await openPage(label);
      click("Make inactive");
      const confirm = await dialog("Make membership inactive?");
      expect(confirm.textContent).toContain(
        "Make the membership of Jo Member inactive? Their monthly payment is already being cancelled, and Activate doesn't start it again.",
      );
      expect(confirm.textContent).not.toContain("stops too");
      press(confirm, "Cancel");
      await noDialog();
      click("Delete");
      const remove = await dialog("Delete membership?");
      expect(remove.textContent).toContain("Their monthly payment is already being cancelled.");
      expect(remove.textContent).not.toContain("stops too");
    });

    async function fromList(item: string, more: Record<string, Handler>) {
      const made = oneMember({}, more);
      renderMembership();
      const trigger = `Actions for ${made.label}`;
      fireEvent.click(await screen.findByRole("button", { name: trigger }));
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
      return made;
    }

    it("asks from the list, and focus goes to the title once the list reloads", async () => {
      const { api } = await fromList("Make inactive", {
        [STATUS]: () => json(200, { updated: true }),
      });
      const confirm = await dialog("Make membership inactive?");
      expect(confirm.textContent).toContain(
        "Any monthly payments are stopped too, and Activate doesn't start them again.",
      );
      expect(api.count(STATUS)).toBe(0);
      press(confirm, "Make inactive");
      expect(await screen.findByText("Membership made inactive.")).toBeTruthy();
      await focused(() => screen.getByRole("heading", { name: "Membership" }));
    });

    it("says it of Delete from the list", async () => {
      await fromList("Delete", {});
      expect((await dialog("Delete membership?")).textContent).toContain(
        "Any monthly payments are stopped too.",
      );
    });

    it.each([
      ["Make inactive", "Make membership inactive?", STATUS, "Make inactive"],
      ["Delete", "Delete membership?", DELETE, "Delete"],
    ])("explains a 502 from %s", async (item, title, path, confirm) => {
      await fromList(item, {
        [path]: () => json(502, { error: "provider_unavailable" }),
      });
      const open = await dialog(title);
      press(open, confirm);
      expect(
        await within(open).findByText(
          "We couldn't confirm that the payments have stopped, so nothing was changed. Try again in a few minutes.",
        ),
      ).toBeTruthy();
    });
  });

  describe("GST switch", () => {
    async function plans(
      settings: { pricesIncludeGst: boolean; hasAbn: boolean },
      more: Record<string, Handler> = {},
      access = accessFor(),
      billing: "ok" | "read_only" = "ok",
    ) {
      const state = { ...settings };
      const api = installApi({
        [LIST]: () => json(200, listBody([])),
        [PLANS]: () => json(200, { plans: [makePlan()], settings: state }),
        ...more,
      });
      const view = renderMembership(access, billing);
      fireEvent.click(await screen.findByRole("tab", { name: "Plans" }));
      await screen.findByRole("switch", { name: "Our prices include GST" });
      return { api, view, state };
    }
    const gst = () =>
      screen.getByRole("switch", { name: "Our prices include GST" }) as HTMLInputElement;

    it("turns on with an ABN, and the price field then says including GST", async () => {
      const made = await plans(
        { pricesIncludeGst: false, hasAbn: true },
        {
          [SETTINGS_SAVE]: (body) => {
            made.state.pricesIncludeGst = body.pricesIncludeGst as boolean;
            return json(200, { saved: true });
          },
        },
      );
      const help = document.getElementById(gst().getAttribute("aria-describedby") as string);
      expect(help?.textContent).toBe(
        "When this is on, receipts are headed “Tax invoice” and show the GST.",
      );
      await axeClean(made.view.container);
      click("Add plan");
      expect(screen.getByLabelText("Price in A$")).toBeTruthy();
      press(await dialog("Add plan"), "Cancel");
      await noDialog();
      fireEvent.click(gst());
      expect(await screen.findByText("GST setting saved.")).toBeTruthy();
      expect(bodiesOf(made.api, SETTINGS_SAVE)).toEqual([
        { communitySlug: SLUG, pricesIncludeGst: true },
      ]);
      await waitFor(() => {
        expect(gst().checked).toBe(true);
      });
      click("Add plan");
      expect(screen.getByLabelText("Price in A$, including GST")).toBeTruthy();
    });

    it.each([
      [true, "To turn this on, add your ABN in the giving settings"],
      [false, null],
    ])("can't be turned on without an ABN, link %s", async (mayOpen, link) => {
      const { api, view } = await plans(
        { pricesIncludeGst: false, hasAbn: false },
        {},
        accessFor({ givingSettings: mayOpen }),
      );
      expect(gst().getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(gst());
      expect(gst().checked).toBe(false);
      if (link === null) {
        expect(screen.queryByRole("link", { name: /ABN/ })).toBeNull();
        expect(
          screen.getByText(
            "To turn this on, someone who manages the giving settings must add your ABN there.",
          ),
        ).toBeTruthy();
      } else {
        expect(screen.getByRole("link", { name: link }).getAttribute("href")).toBe(
          "/giving/settings",
        );
      }
      await axeClean(view.container);
      expect(api.count(SETTINGS_SAVE)).toBe(0);
    });

    it("can always be turned off", async () => {
      const made = await plans(
        { pricesIncludeGst: true, hasAbn: false },
        { [SETTINGS_SAVE]: () => json(200, { saved: true }) },
      );
      expect(gst().getAttribute("aria-disabled")).toBeNull();
      gst().focus();
      fireEvent.click(gst());
      await screen.findByText("GST setting saved.");
      expect(bodiesOf(made.api, SETTINGS_SAVE)[0]).toMatchObject({ pricesIncludeGst: false });
    });

    it("keeps the focus while it saves and reads again, and takes no second change", async () => {
      const answer = deferred<Response>();
      // jsdom leaves the focus on a disabled control, where a browser drops it: so the switch is
      // also checked never to be disabled.
      const made = await plans(
        { pricesIncludeGst: true, hasAbn: false },
        { [SETTINGS_SAVE]: () => answer.promise },
      );
      const focusKept = () => {
        expect(document.activeElement).toBe(gst());
        expect(gst().disabled).toBe(false);
      };
      gst().focus();
      fireEvent.click(gst());
      focusKept();
      expect(gst().getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(gst());
      expect(made.api.count(SETTINGS_SAVE)).toBe(1);
      made.state.pricesIncludeGst = false;
      await act(async () => {
        answer.resolve(json(200, { saved: true }));
      });
      await screen.findByText("GST setting saved.");
      await waitFor(() => {
        expect(gst().checked).toBe(false);
      });
      // Off and no ABN: it can't be turned on again, and the focus is still here.
      focusKept();
      expect(gst().getAttribute("aria-disabled")).toBe("true");
    });

    it.each([
      [
        () => Promise.reject(new TypeError("offline")),
        "You seem to be offline. Check your connection and try again.",
      ],
      [() => json(500, {}), "The GST setting could not be saved. Try again."],
      [
        () => json(409, { code: "abn_missing" }),
        "Add your ABN in the giving settings before you turn this on.",
      ],
    ])("keeps the old setting when saving fails %#", async (answer, words) => {
      await plans({ pricesIncludeGst: false, hasAbn: true }, { [SETTINGS_SAVE]: answer });
      gst().focus();
      fireEvent.click(gst());
      expect(await screen.findByText(words)).toBeTruthy();
      expect(gst().checked).toBe(false);
      expect(document.activeElement).toBe(gst());
      expect(gst().disabled).toBe(false);
    });

    it("is off in a read-only community", async () => {
      const { api } = await plans(
        { pricesIncludeGst: true, hasAbn: true },
        {},
        accessFor(),
        "read_only",
      );
      expect(gst().getAttribute("aria-disabled")).toBe("true");
      fireEvent.click(gst());
      expect(gst().checked).toBe(true);
      expect(api.count(SETTINGS_SAVE)).toBe(0);
    });
  });

  it("says who gets which email when the member joins online or pays every month", async () => {
    installApi({
      [LIST]: () => json(200, listBody([])),
      [TEMPLATES]: () => json(200, templatesBody()),
    });
    renderMembership();
    fireEvent.click(await screen.findByRole("tab", { name: "Email templates" }));
    for (const words of [
      "Goes when a membership is added as Active or activated, if the welcome box is ticked, and when somebody joins online.",
      "Goes 30 days before the end, or 5 days before for a term of 60 days or less. A member who pays every month doesn't get it.",
      "Goes the day after a membership ends. For a member who pays every month, it goes on the 4th day.",
    ]) {
      expect(await screen.findByText(words)).toBeTruthy();
    }
  });
});
