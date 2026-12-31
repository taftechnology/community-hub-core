import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BillingStatusProvider } from "./billing-status";
import { CommunityProvider } from "./community";
import { defaultAccess, PeopleAccessContext } from "./people-access";
import { router, Shell } from "./shell";
import { communitiesLoaded, installCommunitiesList } from "./test-support/communities-list";
import {
  CONFIRM_ERROR,
  CONFIRM_LABEL,
  createStorage,
  deferred,
  empty,
  installSupportApi,
  json,
  KEPT,
  MESSAGE_SENTINEL,
  OTHER_ID,
  REFERENCE,
  REQUEST_ID,
  signInTokens,
  SUBJECT_SENTINEL,
  summary,
  WARNING,
} from "./test-support/support-harness";

function violationIds(results: axe.AxeResults): string[] {
  return results.violations.map((entry) => entry.id);
}

const SUSPENDED_NOTICE = /This community is suspended/;
const LIST_PATH = "/v1/support/requests/list";
const CREATE_PATH = "/v1/support/requests/create";

async function openHelp(): Promise<void> {
  await router.navigate("/help");
}

async function renderHelp() {
  await openHelp();
  const view = render(<Shell />);
  await communitiesLoaded();
  await screen.findByRole("heading", { level: 2, name: "Ask for help" });
  return view;
}

function fillForm(
  values: { category?: string; subject?: string; message?: string; confirm?: boolean } = {},
): void {
  fireEvent.change(screen.getByLabelText("What is this about?"), {
    target: { value: values.category ?? "problem" },
  });
  fireEvent.change(screen.getByLabelText("Subject"), {
    target: { value: values.subject ?? SUBJECT_SENTINEL },
  });
  fireEvent.change(screen.getByLabelText("Message"), {
    target: { value: values.message ?? MESSAGE_SENTINEL },
  });
  if (values.confirm !== false) {
    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
  }
}

function askPanel(): HTMLElement {
  const heading = screen.getByRole("heading", { level: 2, name: "Ask for help" });
  const panel = heading.closest('[data-slot="panel"]');
  if (!(panel instanceof HTMLElement)) {
    throw new Error("no Ask for help panel");
  }
  return panel;
}

function listAnswer(requests: unknown[] = [], nextCursor: string | null = null) {
  return () => json(200, { requests, nextCursor });
}

describe("Help & Support: the account menu and the switch", () => {
  beforeEach(async () => {
    vi.stubGlobal("localStorage", createStorage());
    sessionStorage.clear();
    await router.navigate("/");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pin 68: the menu lists Help & Support after Profile Settings and before Sign out once a community is ready and the switch is on", async () => {
    signInTokens();
    const { calls } = installSupportApi({ supportRequests: true });

    render(<Shell />);
    await communitiesLoaded();
    await waitFor(() => {
      expect(calls.some((call) => call.path === "/v1/access/capabilities")).toBe(true);
    });

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    const menu = await screen.findByRole("menu");
    await within(menu).findByRole("menuitem", { name: "Help & Support" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["Profile Settings", "Help & Support", "Sign out"]);
  });

  it("pin 68: the menu has no Help & Support item while the shell is loading, empty or in error, even if the switch reads on", async () => {
    function Forced() {
      return (
        <CommunityProvider>
          <BillingStatusProvider>
            <PeopleAccessContext.Provider
              value={{ access: { ...defaultAccess, supportRequests: true }, loaded: true }}
            >
              <RouterProvider router={router} />
            </PeopleAccessContext.Provider>
          </BillingStatusProvider>
        </CommunityProvider>
      );
    }

    async function menuItems(): Promise<(string | null)[]> {
      fireEvent.click(await screen.findByRole("button", { name: "Account" }));
      const menu = await screen.findByRole("menu");
      return within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent);
    }

    // Loading: the communities list has not answered.
    signInTokens();
    installSupportApi();
    const pending = deferred<Response>();
    const loadingList = installCommunitiesList(["parish"]);
    loadingList.queue.push(() => pending.promise);
    render(<Forced />);
    expect(await menuItems()).toEqual(["Profile Settings", "Sign out"]);
    cleanup();

    // Empty: the person has no community.
    installSupportApi({ communities: [] });
    render(<Forced />);
    await communitiesLoaded();
    expect(await menuItems()).toEqual(["Profile Settings", "Sign out"]);
    cleanup();

    // Error: the list failed.
    installSupportApi();
    const failing = installCommunitiesList(["parish"]);
    failing.queue.push(() => json(500, {}));
    render(<Forced />);
    await communitiesLoaded();
    expect(await menuItems()).toEqual(["Profile Settings", "Sign out"]);
  });

  it("pin 69: with the switch off or absent the menu has no item, /help and /help/:id go to the Dashboard, and no /v1/support call is made", async () => {
    for (const supportRequests of [false, "absent"] as const) {
      for (const path of ["/help", `/help/${REQUEST_ID}`]) {
        signInTokens();
        const { calls, supportCalls } = installSupportApi({ supportRequests });
        await router.navigate(path);

        render(<Shell />);
        await communitiesLoaded();
        await waitFor(() => {
          expect(router.state.location.pathname).toBe("/");
        });
        expect(supportCalls(), `${String(supportRequests)} ${path}`).toEqual([]);
        expect(calls.some((call) => call.path === "/v1/access/capabilities")).toBe(true);

        fireEvent.click(screen.getByRole("button", { name: "Account" }));
        const menu = await screen.findByRole("menu");
        expect(within(menu).queryByRole("menuitem", { name: "Help & Support" })).toBeNull();
        cleanup();
        vi.restoreAllMocks();
        await router.navigate("/");
      }
    }
  });

  it("pin 69: a failed capabilities answer also reads as off, and a pending one waits instead of redirecting", async () => {
    signInTokens();
    const failing = installSupportApi({ capabilities: () => empty(500) });
    await router.navigate("/help");
    render(<Shell />);
    await communitiesLoaded();
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(failing.supportCalls()).toEqual([]);
    cleanup();
    vi.restoreAllMocks();

    // While the answer is on its way the screen waits, and when it says on, the screen opens.
    const pending = deferred<Response>();
    installSupportApi({
      capabilities: () => pending.promise,
      handlers: { [LIST_PATH]: listAnswer() },
    });
    await router.navigate("/help");
    render(<Shell />);
    await communitiesLoaded();
    expect(router.state.location.pathname).toBe("/help");
    expect(screen.queryByRole("heading", { level: 2, name: "Ask for help" })).toBeNull();
    await act(async () => {
      pending.resolve(
        json(200, {
          permissions: {},
          entitlements: {},
          roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
          userId: null,
          suspended: false,
          supportRequests: true,
        }),
      );
    });
    expect(await screen.findByRole("heading", { level: 2, name: "Ask for help" })).toBeTruthy();
    expect(router.state.location.pathname).toBe("/help");
  });

  it("Help & Support in the menu opens the screen with the title focused", async () => {
    signInTokens();
    installSupportApi({ handlers: { [LIST_PATH]: listAnswer() } });

    const { container } = render(<Shell />);
    await communitiesLoaded();

    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Help & Support" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/help");
    });
    await screen.findByRole("heading", { level: 2, name: "Ask for help" });
    const h1 = container.querySelector("header h1");
    expect(h1?.textContent).toBe("Help & Support");
    expect(document.title).toBe("Help & Support · Community Hub");
    expect(document.activeElement).toBe(h1);
  });
});

describe("Help & Support screen", () => {
  beforeEach(async () => {
    vi.stubGlobal("localStorage", createStorage());
    sessionStorage.clear();
    signInTokens();
    await router.navigate("/");
  });

  afterEach(() => {
    cleanup();
    sessionStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("pin 66: the warning and the Australia line come before every field, with the spec's words", async () => {
    installSupportApi({ handlers: { [LIST_PATH]: listAnswer() } });
    await renderHelp();

    const warning = screen.getByText(WARNING);
    expect(warning.getAttribute("data-slot")).toBe("alert");
    const kept = screen.getByText(KEPT);
    expect(warning.compareDocumentPosition(kept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    for (const field of [
      screen.getByLabelText("What is this about?"),
      screen.getByLabelText("Subject"),
      screen.getByLabelText("Message"),
      screen.getByLabelText(CONFIRM_LABEL),
    ]) {
      expect(
        warning.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(kept.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
  });

  it("the form has the five categories, a six-row message, counters, and the button names what happens", async () => {
    installSupportApi({ handlers: { [LIST_PATH]: listAnswer() } });
    await renderHelp();

    const select = screen.getByLabelText("What is this about?") as HTMLSelectElement;
    expect(
      within(select)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual([
      "Choose…",
      "A question about using Community Hub",
      "Something isn't working",
      "Sign-in, users and roles",
      "Billing and plan",
      "Something else",
    ]);
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).rows).toBe(6);
    expect(screen.getByText("0 of 150 characters")).toBeTruthy();
    expect(screen.getByText("0 of 5,000 characters")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send request" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Subject"), { target: { value: "Hello \u{1F600}" } });
    expect(screen.getByText("7 of 150 characters")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "a\r\nb" } });
    expect(screen.getByText("3 of 5,000 characters")).toBeTruthy();
  });

  it("pin 67: unchecked, the send is refused on the screen and nothing is sent; checked, the body carries confirmedNoPersonalDetails true", async () => {
    const { supportCalls } = installSupportApi({
      handlers: {
        [LIST_PATH]: listAnswer(),
        [CREATE_PATH]: () =>
          json(201, {
            id: REQUEST_ID,
            reference: REFERENCE,
            status: "open",
            createdAt: "2026-01-05T09:15:00.000Z",
          }),
      },
    });
    await renderHelp();

    fillForm({ confirm: false });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText(CONFIRM_ERROR)).toBeTruthy();
    expect(supportCalls().filter((call) => call.path === CREATE_PATH)).toEqual([]);
    expect(document.activeElement).toBe(screen.getByLabelText(CONFIRM_LABEL));

    fireEvent.click(screen.getByLabelText(CONFIRM_LABEL));
    expect(screen.queryByText(CONFIRM_ERROR)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText(`Request sent. Your reference is ${REFERENCE}.`);

    const creates = supportCalls().filter((call) => call.path === CREATE_PATH);
    expect(creates).toHaveLength(1);
    expect(creates[0]?.body).toEqual({
      communitySlug: "parish",
      category: "problem",
      subject: SUBJECT_SENTINEL,
      message: MESSAGE_SENTINEL,
      confirmedNoPersonalDetails: true,
    });
  });

  it("an empty form shows every error under its field and sends nothing", async () => {
    const { supportCalls } = installSupportApi({ handlers: { [LIST_PATH]: listAnswer() } });
    await renderHelp();

    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("Choose what this is about")).toBeTruthy();
    expect(screen.getByText("Enter a subject")).toBeTruthy();
    expect(screen.getByText("Enter a message")).toBeTruthy();
    expect(screen.getByText(CONFIRM_ERROR)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("What is this about?"));
    expect(supportCalls().filter((call) => call.path === CREATE_PATH)).toEqual([]);

    // A blank subject and message are empty too.
    fillForm({ subject: "   ", message: "\n\n" });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("Enter a subject")).toBeTruthy();
    expect(screen.getByText("Enter a message")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("Subject"));
  });

  it("a subject over 150 characters and a message over 5,000 are refused on the screen", async () => {
    const { supportCalls } = installSupportApi({ handlers: { [LIST_PATH]: listAnswer() } });
    await renderHelp();

    fillForm({ subject: "s".repeat(151), message: "m".repeat(5001) });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    expect(await screen.findByText("Subject must be 150 characters or fewer")).toBeTruthy();
    expect(screen.getByText("Message must be 5,000 characters or fewer")).toBeTruthy();
    expect(supportCalls().filter((call) => call.path === CREATE_PATH)).toEqual([]);

    // Exactly at the limits is allowed.
    fillForm({ subject: "s".repeat(150), message: "m".repeat(5000), confirm: false });
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => {
      expect(supportCalls().filter((call) => call.path === CREATE_PATH)).toHaveLength(1);
    });
  });

  it("after a send the form clears, the success line shows the reference and takes focus, and the list reloads", async () => {
    let lists = 0;
    installSupportApi({
      handlers: {
        [LIST_PATH]: () => {
          lists += 1;
          return json(200, { requests: lists === 1 ? [] : [summary()], nextCursor: null });
        },
        [CREATE_PATH]: () =>
          json(201, {
            id: REQUEST_ID,
            reference: REFERENCE,
            status: "open",
            createdAt: "2026-01-05T09:15:00.000Z",
          }),
      },
    });
    await renderHelp();
    await screen.findByText("You haven't sent a request yet.");

    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    const line = await screen.findByText(`Request sent. Your reference is ${REFERENCE}.`);
    expect(line.getAttribute("role")).toBe("status");
    await waitFor(() => {
      expect(document.activeElement).toBe(line);
    });
    expect((screen.getByLabelText("Subject") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("");
    expect((screen.getByLabelText("What is this about?") as HTMLSelectElement).value).toBe("");
    expect((screen.getByLabelText(CONFIRM_LABEL) as HTMLInputElement).checked).toBe(false);
    // The new request is in the list.
    expect(await screen.findByRole("link", { name: REFERENCE })).toBeTruthy();
    expect(lists).toBe(2);
    // No claim that an email was sent.
    expect(screen.queryByText(/email/i)).toBeNull();
  });

  it("429, 403 and a server error show their messages and keep what was typed; so does a network failure", async () => {
    const answers: (() => Response)[] = [
      () => empty(429),
      () => empty(403),
      () => empty(500),
      () => {
        throw new TypeError("network down");
      },
    ];
    const expected = [
      "You've sent a lot of requests in the last hour. Try again later.",
      "Your account can't send support requests.",
      "Something went wrong. Try again.",
      "Something went wrong. Try again.",
    ];
    let index = 0;
    installSupportApi({
      handlers: { [LIST_PATH]: listAnswer(), [CREATE_PATH]: () => answers[index++]!() },
    });
    await renderHelp();

    fillForm();
    for (const text of expected) {
      fireEvent.click(screen.getByRole("button", { name: "Send request" }));
      expect(await screen.findByText(text)).toBeTruthy();
      expect((screen.getByLabelText("Subject") as HTMLInputElement).value).toBe(SUBJECT_SENTINEL);
      expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(
        MESSAGE_SENTINEL,
      );
      expect((screen.getByLabelText(CONFIRM_LABEL) as HTMLInputElement).checked).toBe(true);
      expect(screen.queryByText(/Request sent/)).toBeNull();
    }
  });

  it("pin 72: a 402 on send swaps the form for the billing notice, and a 423 swaps it for the suspended notice", async () => {
    installSupportApi({
      handlers: { [LIST_PATH]: listAnswer(), [CREATE_PATH]: () => empty(402) },
    });
    await renderHelp();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));

    await waitFor(() => {
      expect(within(askPanel()).getByText("Read-only until billing is settled")).toBeTruthy();
    });
    const link = within(askPanel()).getByRole("link", { name: "General Settings" });
    expect(link.getAttribute("href")).toBe("/settings/general");
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull();
    expect(screen.queryByLabelText("Subject")).toBeNull();
    cleanup();
    vi.restoreAllMocks();

    installSupportApi({
      handlers: {
        [LIST_PATH]: listAnswer(),
        [CREATE_PATH]: () => json(423, { error: "community_suspended" }),
      },
    });
    await renderHelp();
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await waitFor(() => {
      expect(screen.getAllByText(SUSPENDED_NOTICE)).toHaveLength(1);
    });
    expect(within(askPanel()).queryByText(SUSPENDED_NOTICE)).toBeNull();
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull();
    expect(screen.queryByLabelText("Subject")).toBeNull();
  });

  it("pin 72: read-only for billing or suspended, the form is not rendered and the notice is; the list still shows", async () => {
    const cases = [
      { billingState: "read_only" as const },
      { billingState: "none" as const },
      { suspended: true },
    ];
    for (const options of cases) {
      installSupportApi({
        ...options,
        handlers: { [LIST_PATH]: listAnswer([summary()]) },
      });
      await renderHelp();

      const panel = askPanel();
      await waitFor(() => {
        if (options.suspended === true) {
          // The shell's banner says so once; the panel only leaves the form out.
          expect(screen.getAllByText(SUSPENDED_NOTICE)).toHaveLength(1);
        } else {
          expect(within(panel).queryByText(/Read-only until billing/)).not.toBeNull();
        }
      });
      expect(within(panel).queryByText(SUSPENDED_NOTICE)).toBeNull();
      expect(within(panel).queryByRole("button", { name: "Send request" })).toBeNull();
      expect(screen.queryByLabelText("What is this about?")).toBeNull();
      expect(screen.queryByLabelText("Subject")).toBeNull();
      expect(screen.queryByLabelText("Message")).toBeNull();
      expect(screen.queryByLabelText(CONFIRM_LABEL)).toBeNull();
      expect(screen.queryByText(WARNING)).toBeNull();
      expect(await screen.findByRole("link", { name: REFERENCE })).toBeTruthy();
      if (options.billingState !== undefined) {
        expect(within(panel).getByRole("link", { name: "General Settings" })).toBeTruthy();
      }
      cleanup();
      vi.restoreAllMocks();
      await router.navigate("/");
    }
  });

  it("B1: a suspended community shows the suspended notice once on /help and no form", async () => {
    installSupportApi({ suspended: true, handlers: { [LIST_PATH]: listAnswer([summary()]) } });
    await renderHelp();

    await waitFor(() => {
      expect(screen.getAllByText(SUSPENDED_NOTICE)).toHaveLength(1);
    });
    expect(screen.getByText(SUSPENDED_NOTICE).closest('[data-slot="panel"]')).toBeNull();
    expect(screen.queryByLabelText("Subject")).toBeNull();
    expect(screen.queryByRole("button", { name: "Send request" })).toBeNull();
    expect(await screen.findByRole("link", { name: REFERENCE })).toBeTruthy();
  });

  it("the list shows its columns, status badges, categories and dates, newest first, and links each row to its page", async () => {
    installSupportApi({
      handlers: {
        [LIST_PATH]: listAnswer([
          summary(),
          summary({
            id: OTHER_ID,
            reference: "SR-AAAA-BBBB-CCCC",
            category: "billing",
            subject: "Second request",
            status: "closed",
            createdAt: "2025-12-01T00:00:00.000Z",
            updatedAt: "2025-12-02T00:00:00.000Z",
          }),
        ]),
      },
    });
    await renderHelp();

    const table = await screen.findByRole("table", { name: "Your support requests" });
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((header) => header.textContent),
    ).toEqual(["Reference", "Subject", "Category", "Status", "Sent", "Last update"]);
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    const first = within(rows[0]!)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
    expect(first).toEqual([
      REFERENCE,
      SUBJECT_SENTINEL,
      "Something isn't working",
      "Open",
      "5 Jan 2026",
      "6 Jan 2026",
    ]);
    const second = within(rows[1]!)
      .getAllByRole("cell")
      .map((cell) => cell.textContent);
    expect(second).toEqual([
      "SR-AAAA-BBBB-CCCC",
      "Second request",
      "Billing and plan",
      "Closed",
      "1 Dec 2025",
      "2 Dec 2025",
    ]);
    expect(within(rows[0]!).getByRole("link", { name: REFERENCE }).getAttribute("href")).toBe(
      `/help/${REQUEST_ID}`,
    );
    expect(
      (within(rows[1]!).getByText("Closed").closest('[data-slot="status-badge"]') as HTMLElement)
        .dataset.tone,
    ).toBe("neutral");
    expect(
      (within(rows[0]!).getByText("Open").closest('[data-slot="status-badge"]') as HTMLElement)
        .dataset.tone,
    ).toBe("success");
  });

  it("the list asks for the first page without a cursor, and Show more asks with the cursor and adds the rows", async () => {
    const bodies: unknown[] = [];
    installSupportApi({
      handlers: {
        [LIST_PATH]: (body) => {
          bodies.push(body);
          const cursor = (body as { cursor?: string }).cursor;
          return cursor === undefined
            ? json(200, { requests: [summary()], nextCursor: "opaque-cursor-1" })
            : json(200, {
                requests: [
                  summary({ id: OTHER_ID, reference: "SR-AAAA-BBBB-CCCC", subject: "Older" }),
                ],
                nextCursor: null,
              });
        },
      },
    });
    await renderHelp();

    await screen.findByRole("link", { name: REFERENCE });
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("link", { name: "SR-AAAA-BBBB-CCCC" })).toBeTruthy();
    expect(screen.getByRole("link", { name: REFERENCE })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(bodies).toEqual([
      { communitySlug: "parish" },
      { communitySlug: "parish", cursor: "opaque-cursor-1" },
    ]);
  });

  it("says when requests are deleted, on a list with rows and on an empty one", async () => {
    const line = "Requests are deleted 24 months after they are closed.";
    installSupportApi({ handlers: { [LIST_PATH]: listAnswer([summary()]) } });
    await renderHelp();
    expect(await screen.findByRole("table")).toBeTruthy();
    expect(screen.getAllByText(line)).toHaveLength(1);
    cleanup();
    vi.restoreAllMocks();

    installSupportApi({
      handlers: { [LIST_PATH]: () => json(200, { requests: [], nextCursor: null }) },
    });
    await renderHelp();
    expect(await screen.findByText("You haven't sent a request yet.")).toBeTruthy();
    expect(screen.getAllByText(line)).toHaveLength(1);
  });

  it("an empty list says so, a failed list shows an error panel with Retry, and Show more failing says so", async () => {
    let attempt = 0;
    installSupportApi({
      handlers: {
        [LIST_PATH]: () => {
          attempt += 1;
          if (attempt === 1) {
            return empty(500);
          }
          return json(200, { requests: [], nextCursor: null });
        },
      },
    });
    await renderHelp();

    expect(await screen.findByText("Could not load. Try again.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("You haven't sent a request yet.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    cleanup();
    vi.restoreAllMocks();

    let more = 0;
    installSupportApi({
      handlers: {
        [LIST_PATH]: (body) => {
          if ((body as { cursor?: string }).cursor === undefined) {
            return json(200, { requests: [summary()], nextCursor: "c1" });
          }
          more += 1;
          return empty(500);
        },
      },
    });
    await renderHelp();
    await screen.findByRole("link", { name: REFERENCE });
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => {
      expect(
        within(
          screen
            .getByRole("heading", { level: 2, name: "Your requests" })
            .closest('[data-slot="panel"]') as HTMLElement,
        ).getByText("Something went wrong. Try again."),
      ).toBeTruthy();
    });
    expect(more).toBe(1);
    // The rows already shown stay, and Show more can be tried again.
    expect(screen.getByRole("link", { name: REFERENCE })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Show more" })).toBeTruthy();
  });

  it("shows a skeleton while the list loads", async () => {
    const pending = deferred<Response>();
    installSupportApi({ handlers: { [LIST_PATH]: () => pending.promise } });
    await openHelp();
    const { container } = render(<Shell />);
    await communitiesLoaded();
    await screen.findByRole("heading", { level: 2, name: "Your requests" });
    expect(container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    await act(async () => {
      pending.resolve(json(200, { requests: [], nextCursor: null }));
    });
    await screen.findByText("You haven't sent a request yet.");
  });

  it("offers no control to see anyone else's requests", async () => {
    installSupportApi({ handlers: { [LIST_PATH]: listAnswer([summary()]) } });
    await renderHelp();
    await screen.findByRole("link", { name: REFERENCE });

    expect(screen.queryByRole("searchbox")).toBeNull();
    // The only fields are the form's own: category, subject, message and the confirmation.
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(screen.getAllByRole("textbox")).toHaveLength(2);
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    expect(screen.getAllByRole("button").map((b) => b.textContent)).not.toContainEqual(
      expect.stringMatching(/all requests|everyone|colleague|filter|search|export/i),
    );
    expect(screen.queryByRole("link", { name: /all requests|everyone|colleague/i })).toBeNull();
  });

  it("pin 73: every call to /v1/support has an address with no query string and a JSON body, and a row opens /help/<id>", async () => {
    const { supportCalls } = installSupportApi({
      handlers: {
        [LIST_PATH]: listAnswer([summary()]),
        [CREATE_PATH]: () =>
          json(201, {
            id: REQUEST_ID,
            reference: REFERENCE,
            status: "open",
            createdAt: "2026-01-05T09:15:00.000Z",
          }),
      },
    });
    await renderHelp();
    await screen.findByRole("link", { name: REFERENCE });

    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText(`Request sent. Your reference is ${REFERENCE}.`);

    await waitFor(() => {
      expect(supportCalls().length).toBeGreaterThanOrEqual(3);
    });
    const all = supportCalls();
    for (const call of all) {
      expect(call.url).not.toContain("?");
      expect(call.url).not.toContain("SENTINEL");
      expect(call.headers.get("content-type")).toBe("application/json");
      expect(typeof call.body).toBe("object");
      expect(call.body).not.toBeNull();
    }
    expect(router.state.location.search).toBe("");

    const [link] = await screen.findAllByRole("link", { name: REFERENCE });
    fireEvent.click(link!);
    await waitFor(() => {
      expect(router.state.location.pathname).toMatch(
        /^\/help\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    });
    expect(router.state.location.search).toBe("");
  });

  it("passes axe on the screen with the form, the notice and the list, in light and dark", async () => {
    installSupportApi({ handlers: { [LIST_PATH]: listAnswer([summary()]) } });
    const { container } = await renderHelp();
    await screen.findByRole("link", { name: REFERENCE });

    // With field errors showing.
    fireEvent.click(screen.getByRole("button", { name: "Send request" }));
    await screen.findByText("Enter a subject");

    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
      expect(violationIds(results), theme).toEqual([]);
    }
    delete document.documentElement.dataset.theme;
    cleanup();
    vi.restoreAllMocks();

    installSupportApi({ billingState: "read_only", handlers: { [LIST_PATH]: listAnswer() } });
    const readOnly = await renderHelp();
    await screen.findByText("Read-only until billing is settled");
    const results = await axe.run(readOnly.container, {
      rules: { "color-contrast": { enabled: false } },
    });
    expect(violationIds(results)).toEqual([]);
  });
});

describe("Help & Support: answered and removed subjects in the list", () => {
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

  it("shows an Answered badge, and Subject removed for a request whose subject was removed", async () => {
    installSupportApi({
      handlers: {
        [LIST_PATH]: listAnswer([
          summary({ status: "answered" }),
          summary({
            id: OTHER_ID,
            reference: "SR-AAAA-BBBB-CCCC",
            subject: null,
            status: "open",
          }),
        ]),
      },
    });
    const { container } = await renderHelp();

    const table = await screen.findByRole("table", { name: "Your support requests" });
    const rows = within(table).getAllByRole("row").slice(1);
    const answered = within(rows[0]!).getByText("Answered");
    expect(answered.closest('[data-slot="status-badge"]')).not.toBeNull();
    expect(
      within(rows[0]!)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toContain(SUBJECT_SENTINEL);
    expect(
      within(rows[1]!)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    ).toEqual([
      "SR-AAAA-BBBB-CCCC",
      "Subject removed",
      "Something isn't working",
      "Open",
      "5 Jan 2026",
      "6 Jan 2026",
    ]);

    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
      expect(violationIds(results), theme).toEqual([]);
    }
    delete document.documentElement.dataset.theme;
  });
});
