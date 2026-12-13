import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { router, Shell } from "./shell";
import { communitiesLoaded } from "./test-support/communities-list";
import {
  CONFIRM_ERROR,
  CONFIRM_LABEL,
  createStorage,
  deferred,
  empty,
  installSupportApi,
  json,
  MESSAGE_ID_1,
  MESSAGE_ID_2,
  message,
  MESSAGE_SENTINEL,
  REFERENCE,
  REQUEST_ID,
  signInTokens,
  SUBJECT_SENTINEL,
  thread,
} from "./test-support/support-harness";

const GET_PATH = "/v1/support/requests/get";
const REPLY_PATH = "/v1/support/requests/reply";
const CLOSE_PATH = "/v1/support/requests/close";
const LIST_PATH = "/v1/support/requests/list";
const REMOVE_PATH = "/v1/support/requests/remove-text";

function violationIds(results: axe.AxeResults): string[] {
  return results.violations.map((entry) => entry.id);
}

async function renderDetail(id = REQUEST_ID) {
  await router.navigate(`/help/${id}`);
  const view = render(<Shell />);
  await communitiesLoaded();
  return view;
}

async function renderReady(id = REQUEST_ID) {
  const view = await renderDetail(id);
  await screen.findByRole("heading", { level: 2, name: "Request" });
  return view;
}

const closedThread = () =>
  thread({ request: { status: "closed", closedAt: "2026-01-07T01:00:00.000Z" } });

describe("Support request screen", () => {
  beforeEach(async () => {
    vi.stubGlobal("localStorage", createStorage());
    sessionStorage.clear();
    signInTokens();
    await router.navigate("/");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("asks for the request by id in the body, shows the details and your messages in time order labelled You, and focuses the title", async () => {
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () =>
          json(
            200,
            thread({
              messages: [
                {
                  id: MESSAGE_ID_1,
                  author: "you",
                  removed: null,
                  body: "First message",
                  createdAt: "2026-01-05T09:15:00.000Z",
                },
                {
                  id: MESSAGE_ID_2,
                  author: "you",
                  removed: null,
                  body: "Second message",
                  createdAt: "2026-01-06T10:30:00.000Z",
                },
              ],
            }),
          ),
      },
    });
    const { container } = await renderReady();

    const h1 = container.querySelector("header h1");
    expect(h1?.textContent).toBe("Support request");
    expect(document.activeElement).toBe(h1);
    expect(screen.getByRole("link", { name: "Back to Help & Support" }).getAttribute("href")).toBe(
      "/help",
    );

    expect(supportCalls().map((call) => [call.path, call.body])).toEqual([
      [GET_PATH, { communitySlug: "parish", requestId: REQUEST_ID }],
    ]);

    const terms = Array.from(container.querySelectorAll("dt")).map((dt) => dt.textContent);
    expect(terms).toEqual(["Subject", "Reference", "Category", "Status", "Sent", "Last update"]);
    const values = Array.from(container.querySelectorAll("dd")).map((dd) => dd.textContent);
    expect(values).toEqual([
      `${SUBJECT_SENTINEL}Remove text`,
      REFERENCE,
      "Something isn't working",
      "Open",
      "5 Jan 2026",
      "6 Jan 2026",
    ]);

    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("You");
    expect(items[0]?.textContent).toContain("Monday 5 January 2026, 8:15 pm");
    expect(items[0]?.textContent).toContain("First message");
    expect(items[1]?.textContent).toContain("Tuesday 6 January 2026, 9:30 pm");
    expect(items[1]?.textContent).toContain("Second message");
  });

  it("pin 70: a message with markup shows as literal text, and line breaks are kept", async () => {
    const markup = '<img src=x onerror="document.title=1">';
    installSupportApi({
      handlers: {
        [GET_PATH]: () =>
          json(
            200,
            thread({
              messages: [
                {
                  id: MESSAGE_ID_1,
                  author: "you",
                  removed: null,
                  body: `${markup}\nline two <b>bold</b>`,
                  createdAt: "2026-01-05T09:15:00.000Z",
                },
              ],
            }),
          ),
      },
    });
    const { container } = await renderReady();

    expect(container.querySelector("main img, [data-slot='panel'] img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    const body = screen.getByText(
      (_, element) =>
        element?.tagName === "P" && element.textContent === `${markup}\nline two <b>bold</b>`,
    );
    expect(body.className).toContain("whitespace-pre-wrap");
    expect(document.title).not.toBe("1");
  });

  it("pin 71: a closed request shows the closed alert with a link to /help and no message field, checkbox, send or close control", async () => {
    installSupportApi({ handlers: { [GET_PATH]: () => json(200, closedThread()) } });
    await renderReady();

    const alert = screen.getByText(/This request is closed\./).closest('[data-slot="alert"]');
    expect(alert?.textContent).toBe(
      "This request is closed. If you still need help, send a new request.",
    );
    expect(
      within(alert as HTMLElement)
        .getByRole("link", { name: "send a new request" })
        .getAttribute("href"),
    ).toBe("/help");
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(screen.queryByLabelText(CONFIRM_LABEL)).toBeNull();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close request" })).toBeNull();
    expect(screen.getByText("Closed")).toBeTruthy();
    // The messages are still there to read.
    expect(screen.getByText(MESSAGE_SENTINEL)).toBeTruthy();
  });

  it("an open request has the message field, the confirmation, Send message and Close request", async () => {
    installSupportApi({ handlers: { [GET_PATH]: () => json(200, thread()) } });
    await renderReady();

    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).rows).toBe(6);
    expect(screen.getByText("0 of 5,000 characters")).toBeTruthy();
    expect(screen.getByLabelText(CONFIRM_LABEL)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send message" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close request" })).toBeTruthy();
    expect(screen.queryByText(/This request is closed/)).toBeNull();
  });

  it("pin 67: a follow-up unchecked sends nothing; checked it sends confirmedNoPersonalDetails true, reloads the thread and focuses the message field", async () => {
    let gets = 0;
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          gets += 1;
          return json(
            200,
            thread(
              gets === 1
                ? {}
                : {
                    messages: [
                      {
                        id: MESSAGE_ID_1,
                        author: "you",
                        removed: null,
                        body: MESSAGE_SENTINEL,
                        createdAt: "2026-01-05T09:15:00.000Z",
                      },
                      {
                        id: MESSAGE_ID_2,
                        author: "you",
                        removed: null,
                        body: "More detail",
                        createdAt: "2026-01-06T10:30:00.000Z",
                      },
                    ],
                  },
            ),
          );
        },
        [REPLY_PATH]: () => json(201, { id: MESSAGE_ID_2, createdAt: "2026-01-06T10:30:00.000Z" }),
      },
    });
    await renderReady();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "More detail" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText(CONFIRM_ERROR)).toBeTruthy();
    expect(supportCalls().filter((call) => call.path === REPLY_PATH)).toEqual([]);
    expect(document.activeElement).toBe(screen.getByLabelText(CONFIRM_LABEL));

    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByText("More detail")).toBeTruthy();
    const replies = supportCalls().filter((call) => call.path === REPLY_PATH);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.body).toEqual({
      communitySlug: "parish",
      requestId: REQUEST_ID,
      message: "More detail",
      confirmedNoPersonalDetails: true,
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText("Message"));
    });
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByLabelText(CONFIRM_LABEL) as HTMLInputElement).checked).toBe(false);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("a follow-up with no text or too much shows its error and sends nothing", async () => {
    const { supportCalls } = installSupportApi({
      handlers: { [GET_PATH]: () => json(200, thread()) },
    });
    await renderReady();

    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText("Enter a message")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Message"));

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "m".repeat(5001) } });
    expect(screen.getByText("5,001 of 5,000 characters")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText("Message must be 5,000 characters or fewer")).toBeTruthy();
    expect(supportCalls().filter((call) => call.path === REPLY_PATH)).toEqual([]);
  });

  it("a follow-up that fails shows its message and keeps what was typed", async () => {
    const answers: (() => Response)[] = [
      () => empty(429),
      () => empty(403),
      () => empty(500),
      () => {
        throw new TypeError("network down");
      },
    ];
    const expected = [
      "You've sent a lot of messages in the last hour. Try again later.",
      "Your account can't send support requests.",
      "Something went wrong. Try again.",
      "Something went wrong. Try again.",
    ];
    let index = 0;
    installSupportApi({
      handlers: {
        [GET_PATH]: () => json(200, thread()),
        [REPLY_PATH]: () => answers[index++]!(),
      },
    });
    await renderReady();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Still typing" } });
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    for (const text of expected) {
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(await screen.findByText(text)).toBeTruthy();
      expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Still typing");
      expect((screen.getByLabelText(CONFIRM_LABEL) as HTMLInputElement).checked).toBe(true);
    }
  });

  it("a follow-up refused with 409 because the request was closed reloads it as closed", async () => {
    let gets = 0;
    installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          gets += 1;
          return json(200, gets === 1 ? thread() : closedThread());
        },
        [REPLY_PATH]: () => json(409, { code: "request_closed" }),
      },
    });
    await renderReady();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Too late" } });
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    expect(await screen.findByText(/This request is closed\./)).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
  });

  it("Close request opens the dialog, Keep open leaves the request open, and Close request in the dialog closes it", async () => {
    let gets = 0;
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          gets += 1;
          return json(200, gets === 1 ? thread() : closedThread());
        },
        [CLOSE_PATH]: () => empty(204),
      },
    });
    await renderReady();

    fireEvent.click(screen.getByRole("button", { name: "Close request" }));
    const dialog = await screen.findByRole("dialog", { name: "Close this request?" });
    expect(within(dialog).getByText("If you need help again, send a new request.")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "Keep open" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(supportCalls().filter((call) => call.path === CLOSE_PATH)).toEqual([]);
    expect(screen.getByLabelText("Message")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Close request" }));
    const again = await screen.findByRole("dialog", { name: "Close this request?" });
    fireEvent.click(within(again).getByRole("button", { name: "Close request" }));

    expect(await screen.findByText(/This request is closed\./)).toBeTruthy();
    const closes = supportCalls().filter((call) => call.path === CLOSE_PATH);
    expect(closes).toHaveLength(1);
    expect(closes[0]?.body).toEqual({ communitySlug: "parish", requestId: REQUEST_ID });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a close that fails keeps the dialog open with the error", async () => {
    installSupportApi({
      handlers: { [GET_PATH]: () => json(200, thread()), [CLOSE_PATH]: () => empty(500) },
    });
    await renderReady();

    fireEvent.click(screen.getByRole("button", { name: "Close request" }));
    const dialog = await screen.findByRole("dialog", { name: "Close this request?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close request" }));
    expect(await within(dialog).findByText("Something went wrong. Try again.")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Close this request?" })).toBeTruthy();
  });

  it("a request that is not there, and an address that is not an id, show the same screen", async () => {
    const { supportCalls } = installSupportApi({ handlers: { [GET_PATH]: () => empty(404) } });
    await renderDetail();
    expect(await screen.findByText("We couldn't find that request.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Help & Support" })).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(supportCalls()).toHaveLength(1);
    cleanup();
    vi.restoreAllMocks();

    const none = installSupportApi({ handlers: { [GET_PATH]: () => empty(404) } });
    await renderDetail("not-a-request-id");
    expect(await screen.findByText("We couldn't find that request.")).toBeTruthy();
    expect(none.supportCalls()).toEqual([]);
  });

  it("a failed load shows an error with Retry", async () => {
    let attempt = 0;
    installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          attempt += 1;
          return attempt === 1 ? empty(500) : json(200, thread());
        },
      },
    });
    await renderDetail();
    expect(await screen.findByText("Could not load. Try again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Request" })).toBeTruthy();
  });

  it("shows a skeleton while the request loads", async () => {
    const pending = deferred<Response>();
    installSupportApi({ handlers: { [GET_PATH]: () => pending.promise } });
    const { container } = await renderDetail();
    await screen.findByRole("link", { name: "Back to Help & Support" });
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    pending.resolve(json(200, thread()));
    await screen.findByRole("heading", { level: 2, name: "Request" });
  });

  it("pin 72: read-only for billing or suspended, the message field, the confirmation, Send and Close are replaced by the notice, and the thread still shows", async () => {
    const cases = [
      { billingState: "read_only" as const },
      { billingState: "none" as const },
      { suspended: true },
    ];
    for (const options of cases) {
      installSupportApi({ ...options, handlers: { [GET_PATH]: () => json(200, thread()) } });
      await renderReady();

      const panel = screen
        .getByRole("heading", { level: 2, name: "Add a message" })
        .closest('[data-slot="panel"]') as HTMLElement;
      await waitFor(() => {
        expect(
          within(panel).queryByText(/Read-only until billing|This community is suspended/),
        ).not.toBeNull();
      });
      expect(screen.queryByLabelText("Message")).toBeNull();
      expect(screen.queryByLabelText(CONFIRM_LABEL)).toBeNull();
      expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Close request" })).toBeNull();
      expect(screen.getByText(MESSAGE_SENTINEL)).toBeTruthy();
      expect(screen.getByText(REFERENCE)).toBeTruthy();
      cleanup();
      vi.restoreAllMocks();
      await router.navigate("/");
    }
  });

  it("pin 72: a 402 on a follow-up or on Close swaps the controls for the billing notice; a 423 swaps them for the suspended notice", async () => {
    installSupportApi({
      handlers: { [GET_PATH]: () => json(200, thread()), [REPLY_PATH]: () => empty(402) },
    });
    await renderReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hello" } });
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close request" })).toBeNull();
    cleanup();
    vi.restoreAllMocks();

    installSupportApi({
      handlers: { [GET_PATH]: () => json(200, thread()), [CLOSE_PATH]: () => empty(402) },
    });
    await renderReady();
    fireEvent.click(screen.getByRole("button", { name: "Close request" }));
    const dialog = await screen.findByRole("dialog", { name: "Close this request?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close request" }));
    expect(await screen.findByText("Read-only until billing is settled")).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Close request" })).toBeNull();
    cleanup();
    vi.restoreAllMocks();

    installSupportApi({
      handlers: {
        [GET_PATH]: () => json(200, thread()),
        [REPLY_PATH]: () => json(423, { error: "community_suspended" }),
      },
    });
    await renderReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Hello" } });
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    });
    expect(screen.getAllByText(/This community is suspended/).length).toBeGreaterThan(0);
  });

  it("pin 73: every call has an address with no query string and a JSON body, and none carries the id or text in the address", async () => {
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () => json(200, thread()),
        [REPLY_PATH]: () => json(201, { id: MESSAGE_ID_2, createdAt: "2026-01-06T10:30:00.000Z" }),
        [CLOSE_PATH]: () => empty(204),
        [LIST_PATH]: () => json(200, { requests: [], nextCursor: null }),
      },
    });
    await renderReady();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: MESSAGE_SENTINEL } });
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => {
      expect(supportCalls().some((call) => call.path === REPLY_PATH)).toBe(true);
    });
    await waitFor(() => {
      expect(supportCalls().filter((call) => call.path === GET_PATH)).toHaveLength(2);
    });
    fireEvent.click(screen.getByRole("button", { name: "Close request" }));
    const dialog = await screen.findByRole("dialog", { name: "Close this request?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close request" }));
    await waitFor(() => {
      expect(supportCalls().some((call) => call.path === CLOSE_PATH)).toBe(true);
    });

    for (const call of supportCalls()) {
      expect(call.url).not.toContain("?");
      expect(call.url).not.toContain(REQUEST_ID);
      expect(call.url).not.toContain("SENTINEL");
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(typeof call.body).toBe("object");
    }
    expect(router.state.location.pathname).toBe(`/help/${REQUEST_ID}`);
    expect(router.state.location.search).toBe("");
  });

  it("passes axe on the request, the follow-up form and the close dialog, in light and dark", async () => {
    installSupportApi({ handlers: { [GET_PATH]: () => json(200, thread()) } });
    const { container } = await renderReady();

    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Enter a message");

    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
      expect(violationIds(results), `request ${theme}`).toEqual([]);
    }

    fireEvent.click(screen.getByRole("button", { name: "Close request" }));
    await screen.findByRole("dialog", { name: "Close this request?" });
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const results = await axe.run(document.body, {
        rules: { "color-contrast": { enabled: false } },
      });
      expect(violationIds(results), `dialog ${theme}`).toEqual([]);
    }
    cleanup();
    vi.restoreAllMocks();

    installSupportApi({ handlers: { [GET_PATH]: () => json(200, closedThread()) } });
    const closed = await renderReady();
    const results = await axe.run(closed.container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(violationIds(results), "closed").toEqual([]);
  });
});

const REMOVED_AT = "2026-01-08T02:00:00.000Z";
const SUPPORT_TEXT_BODY = "SUPPORT-" + "ANSWER-1";

const answeredThread = () =>
  thread({
    request: { status: "answered" },
    messages: [
      message(MESSAGE_ID_1, MESSAGE_SENTINEL),
      message(MESSAGE_ID_2, SUPPORT_TEXT_BODY, {
        author: "support",
        createdAt: "2026-01-06T10:30:00.000Z",
      }),
    ],
  });

function messageItem(text: string): HTMLElement {
  const item = screen.getByText(text).closest("li");
  if (item === null) {
    throw new Error("no message item");
  }
  return item;
}

async function axeClean(container: HTMLElement, label: string) {
  for (const theme of ["light", "dark"] as const) {
    document.documentElement.dataset.theme = theme;
    const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
    expect(violationIds(results), `${label} ${theme}`).toEqual([]);
  }
}

describe("Support request screen: answers and removing text", () => {
  beforeEach(async () => {
    vi.stubGlobal("localStorage", createStorage());
    sessionStorage.clear();
    signInTokens();
    await router.navigate("/");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("an answered request shows the Answered badge, labels each message You or Community Hub support, and keeps the follow-up form", async () => {
    installSupportApi({ handlers: { [GET_PATH]: () => json(200, answeredThread()) } });
    const { container } = await renderReady();

    const badge = screen.getByText("Answered").closest('[data-slot="status-badge"]');
    expect(badge).not.toBeNull();
    const mine = messageItem(MESSAGE_SENTINEL);
    expect(within(mine).getByText("You")).toBeTruthy();
    const theirs = messageItem(SUPPORT_TEXT_BODY);
    expect(within(theirs).getByText("Community Hub support")).toBeTruthy();
    expect(within(theirs).queryByText("You")).toBeNull();
    // Support's own text has no Remove text.
    expect(within(theirs).queryByRole("button", { name: /Remove text/ })).toBeNull();
    expect(within(mine).getByRole("button", { name: /Remove text/ })).toBeTruthy();
    // Not closed: the form and Close are there, and no closed alert.
    expect(screen.getByLabelText("Message")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close request" })).toBeTruthy();
    expect(screen.queryByText(/This request is closed/)).toBeNull();
    await axeClean(container, "answered");
  });

  it("a follow-up on an answered request is sent and the request shows Open afterwards", async () => {
    let gets = 0;
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          gets += 1;
          return json(200, gets === 1 ? answeredThread() : thread());
        },
        [REPLY_PATH]: () => json(201, { id: MESSAGE_ID_2 }),
      },
    });
    await renderReady();
    expect(screen.getByText("Answered")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Thank you" } });
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => {
      expect(screen.queryByText("Answered")).toBeNull();
    });
    expect(screen.getByText("Open")).toBeTruthy();
    expect(supportCalls().map((call) => call.path)).toEqual([GET_PATH, REPLY_PATH, GET_PATH]);
  });

  it("a removed subject shows Subject removed with no Remove text on it; removed messages show who removed them and when", async () => {
    installSupportApi({
      handlers: {
        [GET_PATH]: () =>
          json(
            200,
            thread({
              request: {
                subject: null,
                subjectRemoved: { by: "support", at: REMOVED_AT },
                status: "answered",
              },
              messages: [
                message(MESSAGE_ID_1, null, { removed: { by: "you", at: REMOVED_AT } }),
                message(MESSAGE_ID_2, null, {
                  author: "support",
                  removed: { by: "support", at: REMOVED_AT },
                  createdAt: "2026-01-06T10:30:00.000Z",
                }),
              ],
            }),
          ),
      },
    });
    const { container } = await renderReady();

    const values = Array.from(container.querySelectorAll("dd")).map((dd) => dd.textContent);
    expect(values[0]).toBe("Subject removed");
    expect(screen.getAllByText(/Text removed by you, 8 Jan 2026/)).toHaveLength(1);
    expect(screen.getAllByText(/Text removed by Community Hub support, 8 Jan 2026/)).toHaveLength(
      1,
    );
    expect(screen.queryByRole("button", { name: /Remove text/ })).toBeNull();
    await axeClean(container, "removed");
  });

  it("Remove text on the subject asks first, sends the subject target, shows Subject removed and keeps focus on the Request heading", async () => {
    let gets = 0;
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          gets += 1;
          return json(
            200,
            gets === 1
              ? thread()
              : thread({
                  request: { subject: null, subjectRemoved: { by: "you", at: REMOVED_AT } },
                }),
          );
        },
        [REMOVE_PATH]: () => empty(204),
      },
    });
    const { container } = await renderReady();

    fireEvent.click(screen.getByRole("button", { name: /Remove text.*subject/i }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this text?" });
    expect(dialog.textContent).toContain(
      "The text is deleted and can't be brought back. Community Hub support sees that you removed it.",
    );
    expect(within(dialog).getByRole("button", { name: "Keep text" })).toBeTruthy();
    expect(supportCalls().map((call) => call.path)).toEqual([GET_PATH]);
    await axeClean(document.body, "remove dialog");
    delete document.documentElement.dataset.theme;

    fireEvent.click(within(dialog).getByRole("button", { name: "Remove text" }));
    await waitFor(() => {
      expect(Array.from(container.querySelectorAll("dd"))[0]?.textContent).toBe("Subject removed");
    });
    expect(supportCalls().map((call) => [call.path, call.body])).toEqual([
      [GET_PATH, { communitySlug: "parish", requestId: REQUEST_ID }],
      [
        REMOVE_PATH,
        { communitySlug: "parish", requestId: REQUEST_ID, target: { kind: "subject" } },
      ],
      [GET_PATH, { communitySlug: "parish", requestId: REQUEST_ID }],
    ]);
    expect(screen.queryByRole("dialog")).toBeNull();
    const heading = screen.getByRole("heading", { level: 2, name: "Request" });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
  });

  it("Remove text on a message sends its id, shows the removed line and keeps focus on the Messages heading; Keep text sends nothing", async () => {
    let gets = 0;
    const { supportCalls } = installSupportApi({
      handlers: {
        [GET_PATH]: () => {
          gets += 1;
          return json(
            200,
            gets === 1
              ? answeredThread()
              : thread({
                  request: { status: "answered" },
                  messages: [
                    message(MESSAGE_ID_1, null, { removed: { by: "you", at: REMOVED_AT } }),
                    message(MESSAGE_ID_2, SUPPORT_TEXT_BODY, { author: "support" }),
                  ],
                }),
          );
        },
        [REMOVE_PATH]: () => empty(204),
      },
    });
    await renderReady();

    const button = within(messageItem(MESSAGE_SENTINEL)).getByRole("button", {
      name: /Remove text/,
    });
    fireEvent.click(button);
    let dialog = await screen.findByRole("dialog", { name: "Remove this text?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Keep text" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(supportCalls().map((call) => call.path)).toEqual([GET_PATH]);

    fireEvent.click(button);
    dialog = await screen.findByRole("dialog", { name: "Remove this text?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove text" }));

    await screen.findByText(/Text removed by you, 8 Jan 2026/);
    expect(screen.queryByText(MESSAGE_SENTINEL)).toBeNull();
    expect(supportCalls()[1]).toMatchObject({
      path: REMOVE_PATH,
      body: {
        communitySlug: "parish",
        requestId: REQUEST_ID,
        target: { kind: "message", messageId: MESSAGE_ID_1 },
      },
    });
    const heading = screen.getByRole("heading", { level: 2, name: "Messages" });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
  });

  it("a remove that fails keeps the dialog open with the error and the text in place", async () => {
    installSupportApi({
      handlers: {
        [GET_PATH]: () => json(200, thread()),
        [REMOVE_PATH]: () => empty(500),
      },
    });
    await renderReady();

    fireEvent.click(screen.getByRole("button", { name: /Remove text.*message/i }));
    const dialog = await screen.findByRole("dialog", { name: "Remove this text?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove text" }));
    await within(dialog).findByText("Something went wrong. Try again.");
    expect(screen.getByText(MESSAGE_SENTINEL)).toBeTruthy();
  });

  it("Remove text is still offered while read-only or suspended, where the follow-up form is replaced by the notice", async () => {
    const cases = [
      { billingState: "read_only" as const },
      { billingState: "none" as const },
      { suspended: true },
    ];
    for (const options of cases) {
      installSupportApi({
        ...options,
        handlers: {
          [GET_PATH]: () => json(200, answeredThread()),
          [REMOVE_PATH]: () => empty(204),
        },
      });
      const { container } = await renderReady();
      await waitFor(() => {
        expect(
          screen.queryAllByText(/Read-only until billing|This community is suspended/).length,
        ).toBeGreaterThan(0);
      });
      expect(screen.queryByLabelText("Message")).toBeNull();
      expect(screen.getByRole("button", { name: /Remove text.*subject/i })).toBeTruthy();
      expect(
        within(messageItem(MESSAGE_SENTINEL)).getByRole("button", { name: /Remove text/ }),
      ).toBeTruthy();
      await axeClean(container, "read-only");
      delete document.documentElement.dataset.theme;
      cleanup();
      vi.restoreAllMocks();
      await router.navigate("/");
    }
  });

  it("a closed request still lets you remove your own text", async () => {
    installSupportApi({ handlers: { [GET_PATH]: () => json(200, closedThread()) } });
    await renderReady();
    expect(screen.getByRole("button", { name: /Remove text.*subject/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Remove text.*message/i })).toBeTruthy();
  });
});
