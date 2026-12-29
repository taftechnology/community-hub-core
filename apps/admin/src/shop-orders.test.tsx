import { composeStatusEmail } from "@community-hub/commerce/emails";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { formatMoney } from "./membership-api";
import { browserTimeZone } from "./bulletins-api";
import { formatAdded } from "./records-api";
import { clearCommunitySuspended } from "./suspended-communities";
import { communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  ALERT,
  ALERT_SAVE,
  allowed,
  cleanup,
  deferred,
  FACTORS,
  FRESH,
  installApi,
  json,
  makeOrder,
  makeOrderRow,
  money,
  ORDER,
  ORDER_ACCEPT,
  ORDER_DELETE,
  ORDER_RECEIPT,
  ORDER_REFUND,
  ORDER_STATUS,
  ORDERS,
  ordersBody,
  PAID_AT,
  renderOrders,
  SETTINGS,
  settingsBody,
  SLUG,
  uuid,
  type Handler,
} from "./test-support/shop-harness";

const settle = async () => {
  await act(async () => {});
  await act(async () => {});
};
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
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
const press = (inside: HTMLElement, name: string | RegExp) => {
  clickOn(within(inside).getByRole("button", { name }));
};
const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};
const day = formatAdded(PAID_AT, browserTimeZone());
const focused = (node: () => Element) =>
  waitFor(() => {
    expect(document.activeElement).toBe(node());
  });

const SEARCH = "Search by order number or whole email";

function api(handlers: Record<string, Handler> = {}) {
  return installApi({
    [ORDERS]: () => json(200, ordersBody([])),
    [ALERT]: () => json(200, { on: false }),
    [SETTINGS]: () => json(200, settingsBody({ pickupText: "From the parish office." })),
    [FACTORS]: () => json(200, { totp: {}, passkeys: [] }),
    [FRESH]: () => new Response(null, { status: 204 }),
    ...handlers,
  });
}

/** One order's page, opened by its address. `order` may change between reads. */
async function openOrder(
  over: Parameters<typeof makeOrder>[0] = {},
  handlers: Record<string, Handler> = {},
  access = accessFor(),
  billing: "ok" | "read_only" = "ok",
) {
  const order = makeOrder(over);
  const current = { order };
  const service = api({ [ORDER]: () => json(200, { order: current.order }), ...handlers });
  const view = renderOrders(`/shop/orders/${order.id}`, access, billing);
  await screen.findByRole("heading", { level: 1, name: `Order ${String(order.number)}` });
  await settle();
  return { ...view, service, order, current };
}

beforeEach(() => {
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  clearCommunitySuspended(SLUG);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the orders list", () => {
  it.each([
    [{ manage: false }, "You do not have access to this page."],
    [{ entitled: false }, /is not included in your plan/],
  ])("asks the service nothing for %o", async (who, words) => {
    const service = installApi({});
    renderOrders("/shop/orders", accessFor(who));
    await communitiesLoaded();
    await settle();
    expect(screen.getByText(words)).toBeTruthy();
    expect(service.calls).toHaveLength(0);
  });

  it("shows the cards and each order, with words for every mark", async () => {
    const plain = makeOrderRow({ number: 41, name: "Pat Buyer", totalCents: 120005, itemCount: 3 });
    const held = makeOrderRow({ number: 40, name: null, needsCheck: true });
    const marked = makeOrderRow({
      number: 39,
      status: "cancelled",
      refunded: true,
      disputed: true,
    });
    api({
      [ORDERS]: () =>
        json(
          200,
          ordersBody([plain, held, marked], {
            cards: { new: 5, ready: 2, completed: 7, cancelled: 1, needsCheck: 1 },
          }),
        ),
    });
    const view = renderOrders();
    const table = await screen.findByRole("table", { name: "Orders" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const rows = within(table).getAllByRole("row").slice(1);
    const [first, second, third] = rows as [HTMLElement, HTMLElement, HTMLElement];
    for (const words of ["Pat Buyer", formatMoney(120005), "3", day, "New"]) {
      expect(within(first).getByText(words)).toBeTruthy();
    }
    expect(within(first).getByRole("link", { name: "Order 41" }).getAttribute("href")).toBe(
      `/shop/orders/${plain.id}`,
    );
    expect(within(first).queryByText("Check the payment")).toBeNull();
    expect(within(second).getByText("Details erased")).toBeTruthy();
    expect(within(second).getByText("Check the payment")).toBeTruthy();
    // Held, it is not yet a New order.
    expect(within(second).queryByText("New")).toBeNull();
    for (const words of ["Cancelled", "Refund made", "Disputed"]) {
      expect(within(third).getByText(words)).toBeTruthy();
    }
    for (const [name, count] of [
      ["New", "5"],
      ["Ready to collect", "2"],
      ["Completed", "7"],
      ["Cancelled", "1"],
    ]) {
      expect(screen.getByRole("button", { name: `${name!}: ${count!}` })).toBeTruthy();
    }
    expect(screen.getByText("1 order needs its payment checked.")).toBeTruthy();
    await axeClean(view.container);
  });

  it("filters by a card, by the status list and from the notice", async () => {
    const service = api({
      [ORDERS]: () => json(200, ordersBody([makeOrderRow()], { cards: { needsCheck: 2 } })),
    });
    renderOrders();
    await screen.findByRole("table", { name: "Orders" });
    const last = () => service.bodies(ORDERS).at(-1);
    click("Ready to collect: 0");
    await settle();
    expect(last()).toEqual({ communitySlug: SLUG, status: "ready" });
    expect(
      screen.getByRole("button", { name: "Ready to collect: 0" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe("ready");
    click("Ready to collect: 0");
    await settle();
    expect(last()).toEqual({ communitySlug: SLUG });
    type("Status", "cancelled");
    await settle();
    expect(last()).toEqual({ communitySlug: SLUG, status: "cancelled" });
    expect(screen.getByRole("option", { name: "Check the payment" })).toBeTruthy();
    expect(screen.getByText("2 orders need their payment checked.")).toBeTruthy();
    click("Show these orders");
    await settle();
    expect(last()).toEqual({ communitySlug: SLUG, status: "check" });
  });

  it("searches without putting anything typed in the address or the browser's storage", async () => {
    const logged = vi.spyOn(console, "log");
    const service = api({ [ORDERS]: () => json(200, ordersBody([makeOrderRow()])) });
    const view = renderOrders();
    await screen.findByRole("table", { name: "Orders" });
    expect(screen.getByText("Part of an email, or a name, finds nothing.")).toBeTruthy();
    type(SEARCH, "  pat.buyer@example.com ");
    click("Search");
    await settle();
    expect(service.bodies(ORDERS).at(-1)).toEqual({
      communitySlug: SLUG,
      search: "pat.buyer@example.com",
    });
    const stored = JSON.stringify([
      view.router.state.location,
      window.history.state,
      { ...sessionStorage },
      { ...(window.localStorage ?? {}) },
      logged.mock.calls,
    ]);
    expect(stored).not.toContain("pat.buyer");
    expect(view.router.state.location.search).toBe("");
  });

  it("says when there are no orders, when nothing matches, and offers Retry", async () => {
    let calls = 0;
    api({ [ORDERS]: () => (++calls === 1 ? json(500) : json(200, ordersBody([]))) });
    renderOrders();
    expect(await screen.findByText("Couldn't load orders. Try again.")).toBeTruthy();
    click("Retry");
    expect(await screen.findByText("No orders yet")).toBeTruthy();
    expect(screen.queryByText(/payment checked/)).toBeNull();
    type(SEARCH, "99");
    click("Search");
    expect(await screen.findByText("No orders match")).toBeTruthy();
  });

  it("pages by cursor", async () => {
    const service = api({
      [ORDERS]: (body) =>
        json(
          200,
          ordersBody([makeOrderRow()], {
            nextCursor: body.cursor === undefined ? "page-2" : null,
          }),
        ),
    });
    renderOrders();
    await screen.findByRole("table", { name: "Orders" });
    click("Next page");
    await screen.findByRole("button", { name: "Previous page" });
    expect(service.bodies(ORDERS).at(-1)).toEqual({ communitySlug: SLUG, cursor: "page-2" });
    click("Previous page");
    await screen.findByRole("button", { name: "Next page" });
    expect(service.bodies(ORDERS).at(-1)).toEqual({ communitySlug: SLUG });
  });

  it("drops a late answer to an earlier search", async () => {
    const slow = deferred<Response>();
    api({
      [ORDERS]: (body) =>
        body.search === "1"
          ? slow.promise
          : json(
              200,
              ordersBody([makeOrderRow({ name: `Found ${String(body.search ?? "all")}` })]),
            ),
    });
    renderOrders();
    await screen.findByText("Found all");
    type(SEARCH, "1");
    click("Search");
    await settle();
    type(SEARCH, "2");
    click("Search");
    await screen.findByText("Found 2");
    slow.resolve(json(200, ordersBody([makeOrderRow({ name: "Late buyer" })])));
    await settle();
    await settle();
    expect(screen.queryByText("Late buyer")).toBeNull();
    expect(screen.getByText("Found 2")).toBeTruthy();
  });

  it("never shows a late answer from the community that was left", async () => {
    const slow = deferred<Response>();
    api({
      [ORDERS]: (body) =>
        body.communitySlug === SLUG
          ? slow.promise
          : json(200, ordersBody([makeOrderRow({ name: "Other parish buyer" })])),
    });
    renderOrders();
    await communitiesLoaded();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Choose parish-other", hidden: true }));
    await screen.findByText("Other parish buyer");
    slow.resolve(json(200, ordersBody([makeOrderRow({ name: "Left behind" })])));
    await settle();
    expect(screen.queryByText("Left behind")).toBeNull();
  });

  it("comes back from an order to the same filter and page, and back a page when it emptied", async () => {
    const first = makeOrderRow({ name: "First page buyer" });
    const last = makeOrderRow({ name: "Last buyer", number: 7, status: "completed" });
    const order = makeOrder({
      id: last.id,
      number: 7,
      status: "completed",
      actions: allowed({ delete: true }),
    });
    let gone = false;
    const service = api({
      [ORDERS]: (body) =>
        json(
          200,
          body.cursor === undefined
            ? ordersBody([first], { nextCursor: gone ? null : "page-2" })
            : ordersBody(gone ? [] : [last]),
        ),
      [ORDER]: () => json(200, { order }),
      [ORDER_DELETE]: () => {
        gone = true;
        return json(200, { deleted: true });
      },
    });
    const view = renderOrders();
    await screen.findByText("First page buyer");
    type("Status", "completed");
    await screen.findByRole("button", { name: "Next page" });
    click("Next page");
    fireEvent.click(await screen.findByRole("link", { name: "Order 7" }));
    await screen.findByRole("heading", { level: 1, name: "Order 7" });
    await settle();
    click("Delete order");
    press(await dialog("Delete order 7?"), "Delete order");
    expect(await screen.findByText("First page buyer")).toBeTruthy();
    expect(view.router.state.location.pathname).toBe("/shop/orders");
    expect(screen.getByText("Order 7 was deleted.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Previous page" })).toBeNull();
    expect((screen.getByLabelText("Status") as HTMLSelectElement).value).toBe("completed");
    expect(service.bodies(ORDERS).at(-1)).toEqual({ communitySlug: SLUG, status: "completed" });
    await focused(() => screen.getByRole("heading", { level: 1 }));
  });
});

describe("Tell me about new orders", () => {
  const name = "Tell me about new orders";
  const box = () => screen.getByRole("switch", { name }) as HTMLInputElement;

  it("is each person's own switch, and says what the email holds", async () => {
    const saved = deferred<Response>();
    const service = api({ [ALERT_SAVE]: () => saved.promise });
    renderOrders();
    await waitFor(() => {
      expect(box().disabled).toBe(false);
    });
    expect(box().checked).toBe(false);
    expect(
      screen.getByText(
        "You get an email for each paid order. It has the parish's name, the order number and a link, and nothing about the buyer or what they bought.",
      ),
    ).toBeTruthy();
    fireEvent.click(box());
    fireEvent.click(box());
    await settle();
    expect(service.bodies(ALERT_SAVE)).toEqual([{ communitySlug: SLUG, on: true }]);
    saved.resolve(json(200, { saved: true }));
    await waitFor(() => {
      expect(box().checked).toBe(true);
    });
  });

  it("says when it could not be saved, and stays as it was", async () => {
    api({ [ALERT]: () => json(200, { on: true }), [ALERT_SAVE]: () => json(500) });
    renderOrders();
    await waitFor(() => {
      expect(box().checked).toBe(true);
    });
    fireEvent.click(box());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Your setting could not be saved. Try again.",
    );
    expect(box().checked).toBe(true);
  });

  it("can't be changed in a read-only community", async () => {
    api();
    renderOrders("/shop/orders", accessFor(), "read_only");
    await screen.findByText("No orders yet");
    await settle();
    expect(screen.getByText("Read-only until billing is settled.")).toBeTruthy();
    expect(box().disabled).toBe(true);
  });
});

describe("one order", () => {
  it("shows the buyer, the products, the money, the receipt and each change", async () => {
    const personId = uuid();
    const { container } = await openOrder({
      personId,
      payment: money({ refundedCents: 500, refundableCents: 2500, dispute: "open" }),
      changes: [
        { status: "new", at: PAID_AT, by: "system", byName: null, emailRequested: false },
        { status: "ready", at: PAID_AT, by: "staff", byName: "Sam Staff", emailRequested: true },
        { status: "new", at: PAID_AT, by: "staff", byName: null, emailRequested: false },
      ],
    });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    for (const words of [
      "Pat Buyer",
      "pat.buyer@example.com",
      "0400 000 000",
      "Please wrap it.",
      "Prayer candle",
      "CAN-1",
      formatMoney(1500),
      formatMoney(273),
      "GST included in the total",
      "Open",
    ]) {
      expect(screen.getAllByText(words).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("link", { name: "View contact" }).getAttribute("href")).toBe(
      `/contacts?person=${personId}`,
    );
    const changes = within(screen.getByRole("list", { name: "Changes" })).getAllByRole("listitem");
    expect(changes.map((li) => li.textContent)).toEqual([
      expect.stringContaining("New, by Stripe"),
      expect.stringContaining("Ready to collect, by Sam Staff"),
      expect.stringContaining("New, by A staff member"),
    ]);
    expect(changes[1]!.textContent).toContain("Email to the buyer asked for");
    expect(changes[0]!.textContent).not.toContain("Email to the buyer");
    expect(screen.queryByText("Amount paid")).toBeNull();
    expect(screen.getByRole("link", { name: "Back to orders" }).getAttribute("href")).toBe(
      "/shop/orders",
    );
    await axeClean(container);
  });

  it("shows no GST unless it was included, and no contact link without one", async () => {
    await openOrder({ gstIncluded: false, gstCents: 0 });
    expect(screen.queryByText(/GST/)).toBeNull();
    expect(screen.queryByRole("link", { name: "View contact" })).toBeNull();
  });

  it("shows the products' total and the amount paid when they differ", async () => {
    await openOrder({ totalCents: 1000, payment: money({ takenCents: 1000 }) });
    expect(screen.getByText("Products").nextElementSibling?.textContent).toBe(formatMoney(3000));
    expect(screen.getByText("Amount paid").nextElementSibling?.textContent).toBe(formatMoney(1000));
    expect(screen.queryByText("Total")).toBeNull();
  });

  it("says Details erased for a buyer who is gone", async () => {
    await openOrder({
      name: null,
      email: null,
      phone: null,
      note: null,
      actions: allowed({ resendReceipt: false }),
    });
    expect(screen.getByText("Details erased")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send the receipt again" })).toBeNull();
  });

  it.each([
    ["an unknown, deleted or other parish's order", uuid(), 1],
    ["an address that is not an order's", "not-an-order", 0],
  ])("says plainly that %s was not found", async (_label, id, asked) => {
    const service = api({ [ORDER]: () => json(404) });
    renderOrders(`/shop/orders/${id}`);
    expect(
      await screen.findByText(
        /This order was not found\. If you work in more than one community, check that you're in the right one\./,
      ),
    ).toBeTruthy();
    await settle();
    expect(screen.getByRole("link", { name: "Back to orders" }).getAttribute("href")).toBe(
      "/shop/orders",
    );
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(service.count(ORDER)).toBe(asked);
  });

  it("offers Retry after a failed read", async () => {
    let calls = 0;
    const order = makeOrder();
    api({ [ORDER]: () => (++calls === 1 ? json(500) : json(200, { order })) });
    renderOrders(`/shop/orders/${order.id}`);
    expect(await screen.findByText("Couldn't load the order. Try again.")).toBeTruthy();
    click("Retry");
    expect(await screen.findByText("Pat Buyer")).toBeTruthy();
  });

  it("never shows a late answer from the community that was left", async () => {
    const slow = deferred<Response>();
    const order = makeOrder();
    api({
      [ORDER]: (body) => (body.communitySlug === SLUG ? slow.promise : json(404)),
    });
    renderOrders(`/shop/orders/${order.id}`);
    await communitiesLoaded();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Choose parish-other", hidden: true }));
    await screen.findByText(/This order was not found/);
    slow.resolve(json(200, { order }));
    await settle();
    expect(screen.queryByText("Pat Buyer")).toBeNull();
  });

  const BUTTONS = [
    "Mark as ready to collect",
    "Mark as completed",
    "Mark as cancelled",
    "Accept the payment",
    "Refund",
    "Send the receipt again",
    "Delete order",
  ];

  it("offers only what the service allows: a New order has no Delete and no Accept", async () => {
    await openOrder();
    expect(BUTTONS.filter((name) => screen.queryByRole("button", { name }) !== null)).toEqual([
      "Mark as ready to collect",
      "Mark as completed",
      "Mark as cancelled",
      "Refund",
      "Send the receipt again",
    ]);
    expect(screen.queryByRole("button", { name: "Mark as new" })).toBeNull();
  });

  it("offers nothing when the service allows nothing", async () => {
    await openOrder({
      actions: {
        changeStatus: false,
        accept: false,
        refund: false,
        delete: false,
        resendReceipt: false,
      },
    });
    for (const name of [...BUTTONS, "Mark as new"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("hides Refund without giving.refund, and says who can", async () => {
    await openOrder({}, {}, accessFor({ refund: false }));
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
    expect(screen.getByText("Someone who can refund gifts can refund this.")).toBeTruthy();
  });

  it.each([
    ["a read-only community", accessFor(), "read_only" as const],
    ["a suspended community", accessFor({ suspended: true }), "ok" as const],
  ])("shows everything and changes nothing in %s", async (_label, access, billing) => {
    await openOrder(
      { status: "completed", actions: allowed({ accept: true, delete: true }) },
      {},
      access,
      billing,
    );
    expect(screen.getByText("pat.buyer@example.com")).toBeTruthy();
    for (const name of [
      "Mark as new",
      "Mark as ready to collect",
      "Accept the payment",
      "Refund",
      "Send the receipt again",
      "Delete order",
    ]) {
      expect(screen.getByRole("button", { name }).getAttribute("aria-disabled")).toBe("true");
    }
  });
});

describe("changing the status", () => {
  const changed = (email: "queued" | "no_address" | "none") => () =>
    json(200, { changed: true, version: 5, email });

  it.each([
    ["ready", "Mark as ready to collect", "Mark order 12 as Ready to collect?"],
    ["completed", "Mark as completed", "Mark order 12 as Completed?"],
    ["cancelled", "Mark as cancelled", "Mark order 12 as Cancelled?"],
  ] as const)("shows the very words of the email for %s", async (kind, button, title) => {
    const { service, order } = await openOrder({}, { [ORDER_STATUS]: changed("queued") });
    click(button);
    const window = await dialog(title);
    const words = composeStatusEmail({
      kind,
      number: 12,
      communityName: SLUG,
      pickupText: "From the parish office.",
      canReply: null,
    });
    await waitFor(() => {
      expect(within(window).getByTestId("email-text").textContent).toBe(words.text);
    });
    expect(within(window).getByText(words.subject)).toBeTruthy();
    const tick = within(window).getByRole("checkbox", { name: "Email the buyer" });
    expect((tick as HTMLInputElement).checked).toBe(true);
    await axeClean(window);
    press(window, button);
    await settle();
    expect(service.bodies(ORDER_STATUS)).toEqual([
      { communitySlug: SLUG, id: order.id, version: 4, status: kind, emailBuyer: true },
    ]);
    expect(screen.getByText(/The buyer will be emailed\./)).toBeTruthy();
  });

  it("sends no email when the tick is off", async () => {
    const { service } = await openOrder({}, { [ORDER_STATUS]: changed("none") });
    click("Mark as completed");
    const window = await dialog("Mark order 12 as Completed?");
    fireEvent.click(within(window).getByRole("checkbox", { name: "Email the buyer" }));
    expect(within(window).queryByTestId("email-text")).toBeNull();
    expect(within(window).getByText("The buyer won't be emailed.")).toBeTruthy();
    press(window, "Mark as completed");
    await settle();
    expect(service.bodies(ORDER_STATUS)[0]).toMatchObject({ emailBuyer: false });
  });

  it.each([
    ["New", { status: "ready" as const }, "Mark as new", "The buyer isn't emailed."],
    [
      "an order with no email address",
      { email: null },
      "Mark as completed",
      "This order has no email address, so the buyer can't be emailed.",
    ],
  ])("has no tick for %s", async (_label, over, button, words) => {
    const { service } = await openOrder(over, { [ORDER_STATUS]: changed("none") });
    click(button);
    const window = await dialog(/^Mark order 12 as/);
    expect(within(window).queryByRole("checkbox")).toBeNull();
    expect(within(window).getByText(words)).toBeTruthy();
    press(window, button);
    await settle();
    expect(service.bodies(ORDER_STATUS)[0]).toMatchObject({ emailBuyer: false });
  });

  it("says cancelling refunds nothing, and offers Refund next", async () => {
    const { current } = await openOrder(
      {},
      {
        [ORDER_STATUS]: () => {
          current.order = { ...current.order, status: "cancelled", version: 5 };
          return json(200, { changed: true, version: 5, email: "queued" });
        },
      },
    );
    click("Mark as cancelled");
    const window = await dialog("Mark order 12 as Cancelled?");
    expect(within(window).getByText("Cancelling refunds nothing.")).toBeTruthy();
    press(window, "Mark as cancelled");
    const next = await dialog("Refund order 12 now?");
    expect(
      within(next).getByText(
        `Nothing has been refunded by cancelling. ${formatMoney(3000)} can still be refunded.`,
      ),
    ).toBeTruthy();
    await axeClean(next);
    press(next, "Refund");
    expect(await dialog("Refund order 12")).toBeTruthy();
    // The button that started all this is gone: focus goes to the answer.
    press(await dialog("Refund order 12"), "Cancel");
    const said = screen.getByText(/^Order 12 is now Cancelled\./);
    await focused(() => said.parentElement!);
  });

  it.each([
    ["without giving.refund", {}, accessFor({ refund: false })],
    ["with nothing to refund", { actions: allowed({ refund: false }) }, accessFor()],
  ])("offers no Refund after cancelling %s", async (_label, over, access) => {
    await openOrder(over, { [ORDER_STATUS]: changed("none") }, access);
    click("Mark as cancelled");
    press(await dialog("Mark order 12 as Cancelled?"), "Mark as cancelled");
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Order 12 is now Cancelled.")).toBeTruthy();
  });

  it("keeps what was chosen when someone else changed it, and reloads", async () => {
    let sends = 0;
    const { service, current } = await openOrder(
      {},
      {
        [ORDER_STATUS]: () => {
          if (++sends === 1) {
            current.order = { ...current.order, version: 9, status: "ready" };
            return json(409, { code: "conflict" });
          }
          return json(200, { changed: true, version: 10, email: "none" });
        },
      },
    );
    click("Mark as completed");
    const window = await dialog("Mark order 12 as Completed?");
    fireEvent.click(within(window).getByRole("checkbox", { name: "Email the buyer" }));
    press(window, "Mark as completed");
    const said = await within(window).findByRole("alert");
    expect(said.textContent).toBe(
      "Someone else changed this order. It has been loaded again. Check it, then try again.",
    );
    await focused(() => said.parentElement!);
    await settle();
    expect(service.count(ORDER)).toBe(2);
    expect(
      (within(window).getByRole("checkbox", { name: "Email the buyer" }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    press(window, "Mark as completed");
    await settle();
    expect(service.bodies(ORDER_STATUS)[1]).toMatchObject({ version: 9, emailBuyer: false });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is sent once however often it is pressed, and then gives focus to the answer", async () => {
    const answer = deferred<Response>();
    const { service, current } = await openOrder({}, { [ORDER_STATUS]: () => answer.promise });
    click("Mark as completed");
    const window = await dialog("Mark order 12 as Completed?");
    press(window, "Mark as completed");
    press(window, "Mark as completed");
    await settle();
    expect(service.count(ORDER_STATUS)).toBe(1);
    // The button that opened the window is gone once the order has its new status.
    current.order = { ...current.order, status: "completed", version: 5 };
    answer.resolve(json(200, { changed: true, version: 5, email: "no_address" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await settle();
    const said = screen.getByText(
      "Order 12 is now Completed. The buyer has no email address, so no email goes.",
    );
    await focused(() => said.parentElement!);
    expect(screen.queryByRole("button", { name: "Mark as completed" })).toBeNull();
  });

  it("gives focus back to its button when the window is left", async () => {
    await openOrder();
    click("Mark as completed");
    press(await dialog("Mark order 12 as Completed?"), "Keep as it is");
    await focused(() => screen.getByRole("button", { name: "Mark as completed" }));
  });

  it.each([
    [500, {}, "The status could not be changed. Try again."],
    [403, {}, "You do not have permission to do that."],
    [423, {}, "This community is suspended, so nothing was changed."],
    [402, {}, "Read-only until billing is settled."],
  ])("says why in the window for %i", async (status, body, words) => {
    await openOrder({}, { [ORDER_STATUS]: () => json(status, body) });
    click("Mark as completed");
    const window = await dialog("Mark order 12 as Completed?");
    press(window, "Mark as completed");
    expect((await within(window).findByRole("alert")).textContent).toBe(words);
  });

  it.each([
    [
      409,
      { code: "needs_checking" },
      "This order's payment still needs checking, so its status can't change.",
    ],
    [404, {}, "This order was not found."],
  ])("closes, says why and reloads for %i %o", async (status, body, words) => {
    const { service } = await openOrder({}, { [ORDER_STATUS]: () => json(status, body) });
    click("Mark as completed");
    press(await dialog("Mark order 12 as Completed?"), "Mark as completed");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await settle();
    expect(screen.getByText(words, { selector: "[role=alert]" })).toBeTruthy();
    expect(service.count(ORDER)).toBe(2);
  });
});

describe("refunding", () => {
  async function refunding(
    over: Parameters<typeof makeOrder>[0] = {},
    handlers: Record<string, Handler> = {},
  ) {
    const opened = await openOrder(over, {
      [ORDER_REFUND]: () => json(200, { refundedCents: 3000, status: "refunded" }),
      ...handlers,
    });
    click("Refund");
    const window = await dialog("Refund order 12");
    return { ...opened, window };
  }

  it("refunds the whole of what is left, sending no amount", async () => {
    const { service, order, window } = await refunding();
    await axeClean(window);
    expect(
      within(window).getByRole("radio", { name: `All of what is left, ${formatMoney(3000)}` }),
    ).toBeTruthy();
    press(window, "Refund");
    expect(await screen.findByText(`Refunded. ${formatMoney(3000)} has gone back.`)).toBeTruthy();
    expect(service.bodies(ORDER_REFUND)).toEqual([{ communitySlug: SLUG, id: order.id }]);
    expect(service.count(ORDER)).toBe(2);
  });

  it("checks a typed part before it is sent, and prefills nothing after a part refund", async () => {
    const { service, order, window } = await refunding(
      { payment: money({ refundedCents: 1000, refundableCents: 2000 }) },
      { [ORDER_REFUND]: () => json(200, { refundedCents: 1550, status: "partly_refunded" }) },
    );
    fireEvent.click(within(window).getByRole("radio", { name: "Part of it" }));
    const amount = () =>
      within(window).getByLabelText("Amount to refund in A$") as HTMLInputElement;
    expect(amount().value).toBe("");
    for (const [typed, words] of [
      ["", "Enter an amount, such as 25 or 25.50."],
      ["abc", "Enter an amount, such as 25 or 25.50."],
      ["0", "Enter an amount, such as 25 or 25.50."],
      ["20.01", `You can refund up to ${formatMoney(2000)}.`],
    ]) {
      fireEvent.change(amount(), { target: { value: typed } });
      press(window, "Refund");
      expect(within(window).getByText(words!)).toBeTruthy();
      expect(document.activeElement).toBe(amount());
    }
    expect(service.count(ORDER_REFUND)).toBe(0);
    fireEvent.change(amount(), { target: { value: "5.50" } });
    press(window, "Refund");
    expect(
      await screen.findByText(
        `Refunded. ${formatMoney(1550)} of this payment has gone back so far.`,
      ),
    ).toBeTruthy();
    expect(service.bodies(ORDER_REFUND)).toEqual([
      { communitySlug: SLUG, id: order.id, amountCents: 550 },
    ]);
  });

  it("finishes a refund that is still waiting, for its own amount", async () => {
    const { service, window } = await refunding({
      payment: money({ pendingRefundCents: 700 }),
    });
    expect(within(window).queryByRole("radio")).toBeNull();
    expect(
      within(window).getByText(`A refund of ${formatMoney(700)} is still waiting to finish.`),
    ).toBeTruthy();
    press(window, "Finish the refund");
    await settle();
    expect(service.bodies(ORDER_REFUND)[0]).toMatchObject({ amountCents: 700 });
  });

  it("asks for the second factor, then sends the refund once more", async () => {
    let sends = 0;
    const { service, window } = await refunding(
      {},
      {
        [ORDER_REFUND]: () =>
          ++sends === 1
            ? json(403, { error: "fresh_required" })
            : json(200, { refundedCents: 3000, status: "refunded" }),
      },
    );
    press(window, "Refund");
    expect(await screen.findByText("Do this before you refund a payment.")).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Authenticator code"), {
      target: { value: "123456" },
    });
    click("Confirm");
    expect(await screen.findByText(`Refunded. ${formatMoney(3000)} has gone back.`)).toBeTruthy();
    expect(service.count(ORDER_REFUND)).toBe(2);
  });

  it.each([
    [403, "recovery_session", "Sign in again with your authenticator before you do this."],
    [409, "amount_too_large", "That is more than can still be refunded."],
    [409, "already_refunded", "This payment has already been refunded in full."],
    [409, "not_refundable", "This payment can't be refunded."],
    [
      409,
      "refund_pending",
      "A refund of a different amount is still waiting to finish. Check it, then try again.",
    ],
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
    [500, "other", "The refund did not go through. Try again."],
    [404, "gone", "This order has changed. It has been loaded again."],
  ])("says why for %i %s", async (status, error, words) => {
    const { service, window } = await refunding(
      {},
      { [ORDER_REFUND]: () => json(status, { error }) },
    );
    press(window, "Refund");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await settle();
    const said = screen.getByText(words, { selector: "[role=alert]" });
    await focused(() => said.parentElement!);
    expect(service.count(ORDER)).toBe(2);
  });

  it("says when it can't tell whether the refund went through", async () => {
    const { window } = await refunding(
      {},
      {
        [ORDER_REFUND]: () => {
          throw new TypeError("network");
        },
      },
    );
    press(window, "Refund");
    expect(
      await screen.findByText(
        "We couldn't confirm the refund. Check what has been refunded before you try again.",
      ),
    ).toBeTruthy();
  });
});

describe("a payment to check", () => {
  const held = (over: Parameters<typeof makeOrder>[0] = {}) => ({
    needsCheck: true,
    payment: money({ takenCents: 1000, refundableCents: 1000 }),
    changes: [],
    actions: allowed({ changeStatus: false, accept: true, resendReceipt: false }),
    ...over,
  });

  it("says what was taken and what the order asked, then accepts", async () => {
    const answer = deferred<Response>();
    const { service, order, current } = await openOrder(held(), {
      [ORDER_ACCEPT]: () => answer.promise,
    });
    const words = `${formatMoney(1000)} was taken, and the order asked for ${formatMoney(3000)}.`;
    expect(screen.getByText(words, { exact: false })).toBeTruthy();
    click("Accept the payment");
    const window = await dialog("Accept the payment for order 12?");
    expect(
      within(window).getByText(
        `${words} Accepting makes it a New order for ${formatMoney(1000)}, and the buyer gets the receipt.`,
      ),
    ).toBeTruthy();
    await axeClean(window);
    press(window, "Accept");
    press(window, "Accept");
    await settle();
    expect(service.bodies(ORDER_ACCEPT)).toEqual([{ communitySlug: SLUG, id: order.id }]);
    current.order = makeOrder({ id: order.id, totalCents: 1000 });
    answer.resolve(json(200, { accepted: true }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await settle();
    const said = screen.getByText("Order 12 was accepted. It is now a New order.");
    await focused(() => said.parentElement!);
  });

  it("says when the payment came after the buyer's details were erased", async () => {
    await openOrder(held({ name: null, email: null, phone: null, note: null, payment: money() }));
    expect(
      screen.getByText(/came after the buyer's details were erased\. Find the payer in Stripe\./),
    ).toBeTruthy();
    click("Accept the payment");
    const window = await dialog("Accept the payment for order 12?");
    expect(
      within(window).getByText(
        `The amount taken, ${formatMoney(3000)}, is what the order asked. Accepting makes it a New order. No receipt is sent, as the buyer's email is gone.`,
      ),
    ).toBeTruthy();
  });

  it("says to refund in Stripe when the amount is not known", async () => {
    await openOrder(
      held({
        payment: money({ takenCents: null, refundableCents: 0 }),
        actions: allowed({ changeStatus: false, accept: false, refund: false }),
      }),
    );
    expect(
      screen.getByText(
        /The amount taken isn't known here, so this order can't be accepted\. Refund it in Stripe\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Accept the payment" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Refund" })).toBeNull();
  });

  it.each([
    ["not_held", "This payment no longer waits to be checked."],
    [
      "amount_unknown",
      "The amount taken isn't known here, so this order can't be accepted. Refund it in Stripe.",
    ],
    ["refunded", "This payment has been refunded in full, so the order can't be accepted."],
    ["disputed", "This payment is disputed, so the order can't be accepted."],
  ])("says why for %s", async (code, words) => {
    const { service } = await openOrder(held(), { [ORDER_ACCEPT]: () => json(409, { code }) });
    click("Accept the payment");
    press(await dialog("Accept the payment for order 12?"), "Accept");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await settle();
    expect(screen.getByText(words, { selector: "[role=alert]" })).toBeTruthy();
    expect(service.count(ORDER)).toBe(2);
  });
});

describe("deleting and the receipt", () => {
  const finished = { status: "completed" as const, actions: allowed({ delete: true }) };

  it("says what is lost and what is kept before deleting", async () => {
    const { service } = await openOrder(finished);
    click("Delete order");
    const window = await dialog("Delete order 12?");
    expect(
      within(window).getByText(
        "It leaves every screen, and its phone number and note are erased. The buyer's name and email, the products and the payment are kept as a record for 7 years. This can't be undone.",
      ),
    ).toBeTruthy();
    await axeClean(window);
    press(window, "Keep it");
    await focused(() => screen.getByRole("button", { name: "Delete order" }));
    expect(service.count(ORDER_DELETE)).toBe(0);
  });

  it.each([
    ["not_finished", "Only a completed or cancelled order can be deleted."],
    ["refund_pending", "A refund is still waiting to finish, so the order can't be deleted yet."],
    ["disputed", "An order with an open dispute can't be deleted."],
  ])("says why it was not deleted: %s", async (code, words) => {
    const { router } = await openOrder(finished, { [ORDER_DELETE]: () => json(409, { code }) });
    click("Delete order");
    press(await dialog("Delete order 12?"), "Delete order");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await settle();
    expect(screen.getByText(words, { selector: "[role=alert]" })).toBeTruthy();
    expect(router.state.location.pathname).toMatch(/^\/shop\/orders\/.+/);
  });

  it("sends the receipt again, once, to the address it names", async () => {
    const answer = deferred<Response>();
    const { service, order } = await openOrder({}, { [ORDER_RECEIPT]: () => answer.promise });
    expect(screen.getByText("It goes to pat.buyer@example.com.")).toBeTruthy();
    click("Send the receipt again");
    click("Send the receipt again");
    await settle();
    expect(service.bodies(ORDER_RECEIPT)).toEqual([{ communitySlug: SLUG, id: order.id }]);
    answer.resolve(json(200, { queued: true }));
    const said = await screen.findByText(
      "The receipt is waiting to be sent to pat.buyer@example.com.",
    );
    await focused(() => said.parentElement!);
  });

  it.each([
    ["no_receipt", "This order has no receipt to send."],
    ["no_buyer_email", "The buyer's email address is gone, so no receipt can be sent."],
    ["receipt_pending", "The receipt is already waiting to be sent."],
  ])("says why the receipt was not sent: %s", async (code, words) => {
    await openOrder({}, { [ORDER_RECEIPT]: () => json(409, { code }) });
    click("Send the receipt again");
    const said = await screen.findByText(words, { selector: "[role=alert]" });
    await focused(() => said.parentElement!);
  });
});
