import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GENERIC_ERROR_MESSAGE,
  SUPPORT_ANSWER_EMPTY_MESSAGE,
  SUPPORT_ANSWER_HELP,
  SUPPORT_ANSWER_LABEL,
  SUPPORT_ANSWER_SEND_LABEL,
  SUPPORT_ANSWER_TOO_LONG_MESSAGE,
  SUPPORT_BACK_LABEL,
  SUPPORT_CLOSE_BUTTON_LABEL,
  SUPPORT_CLOSE_DIALOG_DESCRIPTION,
  SUPPORT_CLOSE_DIALOG_TITLE,
  SUPPORT_CLOSE_KEEP_LABEL,
  SUPPORT_CLOSED_NOTICE,
  SUPPORT_DETAILS_HEADING,
  SUPPORT_NOT_FOUND_MESSAGE,
  SUPPORT_NOT_OPENED_MESSAGE,
  SUPPORT_OPEN_NOTICE,
  SUPPORT_PASSKEY_FAILED_MESSAGE,
  SUPPORT_REMOVE_DIALOG_DESCRIPTION,
  SUPPORT_REMOVE_DIALOG_TITLE,
  SUPPORT_REMOVE_KEEP_LABEL,
  SUPPORT_REMOVE_SUBJECT_ARIA,
  SUPPORT_REMOVE_TEXT_LABEL,
  SUPPORT_REQUEST_CLOSED_MESSAGE,
  SUPPORT_REQUEST_HEADING,
  SUPPORT_SHOW_REQUEST_LABEL,
} from "./messages.js";
import { renderAt, stored, stubDeps, watchStorage, type StubRoutes } from "./test-support.js";

const LIST = "/v1/ops/support/requests/list";
const OPTIONS = "/v1/ops/support/requests/options";
const OPEN = "/v1/ops/support/requests/open";
const ANSWER = "/v1/ops/support/requests/answer";
const CLOSE = "/v1/ops/support/requests/close";
const REMOVE = "/v1/ops/support/requests/remove-text";

const ORG = "00000000-0000-4000-8000-0000000000a1";
const COMMUNITY = "00000000-0000-4000-8000-0000000000c1";
const REQ = "00000000-0000-4000-8000-0000000000d1";
const OTHER_REQ = "00000000-0000-4000-8000-0000000000d2";
const MSG_STAFF = "00000000-0000-4000-8000-0000000000e1";
const MSG_SUPPORT = "00000000-0000-4000-8000-0000000000e2";
const MSG_REMOVED = "00000000-0000-4000-8000-0000000000e3";
const MSG_NEW = "00000000-0000-4000-8000-0000000000e4";

const REFERENCE = "SR-7KQ4-M2XD-9H3W";
const HASH = `#/support/${ORG}/${REQ}`;

const SUBJECT = "Cannot find our rota";
const STAFF_TEXT = "Where is the rota?\nIt was here <b>yesterday</b>.";
const SUPPORT_TEXT = "Try the Mass Times page.";

const axeOptions = { rules: { "color-contrast": { enabled: false } } };
const sampleOptions = { challenge: "dGVzdC1jaGFsbGVuZ2U", rpId: "ops.example.test" };

function row(over: Record<string, unknown> = {}) {
  return {
    orgId: ORG,
    communityId: COMMUNITY,
    id: REQ,
    reference: REFERENCE,
    organisationName: "Diocese One",
    organisationSlug: "diocese-one",
    communityName: "St Mary",
    communitySlug: "st-mary",
    category: "problem",
    status: "open",
    createdAt: "2026-12-05T01:00:00.000Z",
    updatedAt: "2026-12-06T02:00:00.000Z",
    ...over,
  };
}

function opened(over: { request?: Record<string, unknown>; messages?: unknown[] } = {}) {
  return {
    request: {
      ...row(),
      subject: SUBJECT,
      subjectRemoved: null,
      closedAt: null,
      ...over.request,
    },
    messages: over.messages ?? [
      {
        id: MSG_STAFF,
        author: "staff",
        body: STAFF_TEXT,
        removed: null,
        createdAt: "2026-12-05T01:00:00.000Z",
      },
      {
        id: MSG_SUPPORT,
        author: "support",
        body: SUPPORT_TEXT,
        removed: null,
        createdAt: "2026-12-06T02:00:00.000Z",
      },
      {
        id: MSG_REMOVED,
        author: "staff",
        body: null,
        removed: { by: "staff", at: "2026-12-07T03:00:00.000Z" },
        createdAt: "2026-12-06T05:00:00.000Z",
      },
    ],
  };
}

const supportMe = { status: 200, body: { roles: ["platform_support"], supportRequests: true } };

function routesFor(extra: StubRoutes = {}): StubRoutes {
  return {
    "GET /v1/ops/me": supportMe,
    "GET /v1/ops/directory": { status: 200, body: { organisations: [], truncated: false } },
    [`POST ${LIST}`]: { status: 200, body: { requests: [row()], nextCursor: null } },
    [`POST ${OPTIONS}`]: { status: 200, body: sampleOptions },
    ...extra,
  };
}

type Deps = ReturnType<typeof stubDeps>;

function callsTo(deps: Deps, path: string) {
  return deps.calls.filter((c) => c.path === path);
}

async function openPage(deps: Deps) {
  const view = renderAt(HASH, deps);
  await screen.findByRole("heading", { level: 1, name: SUPPORT_REQUEST_HEADING });
  return view;
}

async function showRequest(deps: Deps) {
  const view = await openPage(deps);
  fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
  await screen.findByText(SUBJECT);
  return view;
}

function messageItem(text: string): HTMLElement {
  return screen.getByText(text, { exact: false }).closest("li") as HTMLElement;
}

describe("Support request", () => {
  afterEach(() => {
    history.replaceState(null, "", "#/");
    vi.restoreAllMocks();
  });

  describe("before the text is shown", () => {
    it("shows the notice and Show request, and no text, with no read of the request", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      await openPage(deps);
      expect(screen.getByText(SUPPORT_OPEN_NOTICE)).not.toBeNull();
      expect(screen.getByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL })).not.toBeNull();
      expect(screen.queryByText(SUBJECT)).toBeNull();
      expect(screen.queryByLabelText(SUPPORT_ANSWER_LABEL)).toBeNull();
      expect(callsTo(deps, OPEN)).toHaveLength(0);
      expect(deps.credentials.get).not.toHaveBeenCalled();
      expect(screen.getByRole("link", { name: SUPPORT_BACK_LABEL }).getAttribute("href")).toBe(
        "#/support",
      );
    });

    it("shows the inbox's details when it was reached from the inbox", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      renderAt("#/support", deps);
      fireEvent.click(await screen.findByRole("link", { name: REFERENCE }));
      await screen.findByRole("heading", { level: 1, name: SUPPORT_REQUEST_HEADING });
      const terms = screen.getAllByRole("term").map((term) => term.textContent);
      expect(terms).toEqual([
        "Reference",
        "Organisation",
        "Community",
        "Category",
        "Status",
        "Sent",
        "Last update",
      ]);
      const list = screen.getAllByRole("term")[0]!.closest("dl")!;
      expect(within(list).getByText(REFERENCE)).not.toBeNull();
      expect(within(list).getByText("Diocese One")).not.toBeNull();
      expect(within(list).getByText("St Mary")).not.toBeNull();
      expect(within(list).getByText("Something isn't working")).not.toBeNull();
      expect(within(list).getByText("Waiting on support")).not.toBeNull();
      expect(within(list).getByText("5 Dec 2026")).not.toBeNull();
      expect(within(list).getByText("6 Dec 2026")).not.toBeNull();
      expect(screen.queryByText(SUBJECT)).toBeNull();

      // The seven fields sit in the side panel, apart from the Show request column.
      const side = screen
        .getByRole("heading", { level: 2, name: SUPPORT_DETAILS_HEADING })
        .closest("section")!;
      expect(within(side).getAllByRole("term")).toHaveLength(7);
      expect(within(side).queryByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL })).toBeNull();
      expect(screen.getByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL })).not.toBeNull();
    });

    it("stacks each detail term above its value in the narrow desktop column", async () => {
      const deps = stubDeps(routesFor());
      renderAt("#/support", deps);
      fireEvent.click(await screen.findByRole("link", { name: REFERENCE }));
      const heading = await screen.findByRole("heading", {
        level: 2,
        name: SUPPORT_DETAILS_HEADING,
      });
      const rows = Array.from(heading.closest("section")!.querySelectorAll("dl > div"));
      expect(rows).toHaveLength(7);
      for (const row of rows) {
        // jsdom has no layout: the class is what keeps the term column from taking the panel.
        expect(row.classList.contains("lg:grid-cols-1")).toBe(true);
      }
    });
  });

  describe("layout", () => {
    it("titles the right panel Request, and the answer panel Answer, with icons on the actions", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      renderAt("#/support", deps);
      fireEvent.click(await screen.findByRole("link", { name: REFERENCE }));
      await screen.findByRole("heading", { level: 1, name: SUPPORT_REQUEST_HEADING });
      expect(SUPPORT_DETAILS_HEADING).toBe("Request");
      const side = screen
        .getByRole("heading", { level: 2, name: "Request" })
        .closest("section") as HTMLElement;
      // The reference is mono, and the status badge has the clock icon.
      expect(within(side).getByText(REFERENCE).className).toContain("font-mono");
      const badge = within(side).getByText("Waiting on support");
      expect(badge.querySelector("svg")).not.toBeNull();

      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByText(SUBJECT);
      expect(screen.getByRole("heading", { level: 2, name: "Answer" })).not.toBeNull();
      expect(
        screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }).querySelector("svg"),
      ).not.toBeNull();
      for (const button of screen.getAllByRole("button", { name: /^Remove text/ })) {
        expect(button.querySelector("svg")).not.toBeNull();
      }
      expect(document.querySelectorAll("h1")).toHaveLength(1);
    });
  });

  describe("Show request", () => {
    it("runs the passkey step, then shows the subject and the thread as plain text", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      await showRequest(deps);

      expect(callsTo(deps, OPTIONS)).toHaveLength(1);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);
      const call = callsTo(deps, OPEN)[0]!;
      expect(call.url).toBe(OPEN);
      const body = call.body as Record<string, unknown>;
      expect(body.orgId).toBe(ORG);
      expect(body.requestId).toBe(REQ);
      expect(Object.keys(body.assertion as object).sort()).toEqual([
        "authenticatorData",
        "clientDataJSON",
        "credentialId",
        "signature",
      ]);
      expect(Object.keys(body).sort()).toEqual(["assertion", "orgId", "requestId"]);

      expect(screen.queryByText(SUPPORT_OPEN_NOTICE)).toBeNull();
      expect(screen.queryByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL })).toBeNull();
      expect(screen.getByRole("heading", { level: 2, name: "Subject" })).not.toBeNull();

      // In order, labelled by author; the text is text, with its line break kept.
      const items = screen.getAllByRole("listitem");
      expect(items).toHaveLength(3);
      expect(within(items[0]!).getByText("Staff member")).not.toBeNull();
      expect(within(items[1]!).getByText("Community Hub support")).not.toBeNull();
      const staff = within(items[0]!).getByText(/Where is the rota\?/);
      expect(staff.textContent).toBe(STAFF_TEXT);
      expect(staff.querySelector("b")).toBeNull();
      expect(staff.className).toContain("whitespace-pre-wrap");
      expect(within(items[1]!).getByText(SUPPORT_TEXT)).not.toBeNull();

      // Removed text shows who removed it and when, and no text.
      expect(within(items[2]!).getByText("Text removed by the staff member")).not.toBeNull();
      expect(within(items[2]!).getByText("7 Dec 2026")).not.toBeNull();
      expect(within(items[2]!).queryByRole("button")).toBeNull();

      // Focus goes to the subject, so it is not lost with the button.
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("heading", { level: 2, name: "Subject" }),
        ),
      );
    });

    it("shows a subject that support removed", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${OPEN}`]: {
            status: 200,
            body: opened({
              request: {
                subject: null,
                subjectRemoved: { by: "support", at: "2026-12-08T03:00:00.000Z" },
              },
              messages: [],
            }),
          },
        }),
      );
      await openPage(deps);
      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByText("Text removed by Community Hub support");
      expect(screen.queryByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA })).toBeNull();
    });

    it("shows the error and no text when the passkey is refused on the device", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      deps.credentials.get.mockRejectedValueOnce(new Error("cancelled"));
      await openPage(deps);
      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByText(SUPPORT_PASSKEY_FAILED_MESSAGE);
      expect(callsTo(deps, OPEN)).toHaveLength(0);
      expect(screen.queryByText(SUBJECT)).toBeNull();
      expect(screen.getByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL })).not.toBeNull();
    });

    it("shows the error and no text when the server refuses the assertion (403 fresh_required)", async () => {
      const deps = stubDeps(
        routesFor({ [`POST ${OPEN}`]: { status: 403, body: { error: "fresh_required" } } }),
      );
      await openPage(deps);
      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByText(SUPPORT_PASSKEY_FAILED_MESSAGE);
      expect(screen.queryByText(SUBJECT)).toBeNull();
      expect(screen.getByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL })).not.toBeNull();
    });

    it("says the request is not found on a 404", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 404 } }));
      await openPage(deps);
      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByText(SUPPORT_NOT_FOUND_MESSAGE);
      expect(screen.queryByText(SUBJECT)).toBeNull();
    });

    it("says something went wrong on a 5xx or a network failure", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: [{ status: 500 }, { status: 502 }] }));
      await openPage(deps);
      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByText(GENERIC_ERROR_MESSAGE);
      expect(screen.queryByText(SUBJECT)).toBeNull();
    });

    it("keeps the text out of the URL, the title, storage and cookies, and drops it on leaving", async () => {
      const watcher = watchStorage();
      const titleBefore = document.title;
      try {
        const deps = stubDeps(
          routesFor({
            [`POST ${OPEN}`]: { status: 200, body: opened() },
          }),
        );
        renderAt("#/support", deps);
        fireEvent.click(await screen.findByRole("link", { name: REFERENCE }));
        fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
        await screen.findByText(SUBJECT);

        expect(window.location.href).not.toContain("rota");
        expect(window.location.href).not.toContain(SUBJECT);
        expect(JSON.stringify(history.state ?? null)).not.toContain("rota");
        expect(document.title).toBe(titleBefore);
        expect(document.title).not.toContain("rota");
        expect(watcher.calls).toHaveLength(0);
        expect(stored()).toEqual({ local: 0, session: 0 });

        // Leave and come back: Show request again, and no text.
        fireEvent.click(screen.getByRole("link", { name: SUPPORT_BACK_LABEL }));
        fireEvent.click(await screen.findByRole("link", { name: REFERENCE }));
        await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL });
        expect(screen.queryByText(SUBJECT)).toBeNull();
        expect(screen.queryByText(SUPPORT_TEXT)).toBeNull();
        expect(document.body.textContent).not.toContain("Where is the rota?");
        expect(watcher.calls).toHaveLength(0);
      } finally {
        watcher.restore();
      }
    });

    it("drops the text when the operator moves to another request", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      await showRequest(deps);
      window.location.hash = `#/support/${ORG}/${OTHER_REQ}`;
      await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }, { timeout: 5000 });
      expect(screen.queryByText(SUBJECT)).toBeNull();
    }, 20_000);
  });

  describe("Answer", () => {
    function answerRoutes(answer: StubRoutes[string]) {
      return routesFor({
        [`POST ${OPEN}`]: { status: 200, body: opened() },
        [`POST ${ANSWER}`]: answer,
      });
    }
    const created = { status: 201, body: { id: MSG_NEW, createdAt: "2026-12-09T04:00:00.000Z" } };

    it("shows the field, its help and its counter", async () => {
      const deps = stubDeps(answerRoutes(created));
      await showRequest(deps);
      const field = screen.getByLabelText(SUPPORT_ANSWER_LABEL) as HTMLTextAreaElement;
      expect(field.rows).toBe(6);
      expect(field.getAttribute("aria-describedby")).toBeTruthy();
      expect(screen.getByText(SUPPORT_ANSWER_HELP)).not.toBeNull();
      expect(screen.getByText("0 / 5,000")).not.toBeNull();
      fireEvent.change(field, { target: { value: "Hello 👋" } });
      expect(screen.getByText("7 / 5,000")).not.toBeNull();
    });

    it("runs the passkey step, adds the message, sets Answered, clears the field and focuses the message", async () => {
      const deps = stubDeps(answerRoutes(created));
      await showRequest(deps);
      fireEvent.change(screen.getByLabelText(SUPPORT_ANSWER_LABEL), {
        target: { value: "  Use Mass Times.\nThanks  " },
      });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }));
      await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(4));

      expect(callsTo(deps, OPTIONS)).toHaveLength(2);
      expect(deps.credentials.get).toHaveBeenCalledTimes(2);
      const body = callsTo(deps, ANSWER)[0]!.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["assertion", "message", "orgId", "requestId"]);
      expect(body.orgId).toBe(ORG);
      expect(body.requestId).toBe(REQ);
      expect(body.message).toBe("  Use Mass Times.\nThanks  ");

      const fresh = screen.getAllByRole("listitem")[3]!;
      expect(within(fresh).getByText("Community Hub support")).not.toBeNull();
      expect(within(fresh).getByText(/Use Mass Times\./).textContent).toBe(
        "Use Mass Times.\nThanks",
      );
      expect((screen.getByLabelText(SUPPORT_ANSWER_LABEL) as HTMLTextAreaElement).value).toBe("");
      expect(screen.getByText("Answered")).not.toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(fresh));
    });

    it("refuses an empty message and one that is too long, without a passkey step", async () => {
      const deps = stubDeps(answerRoutes(created));
      await showRequest(deps);
      fireEvent.change(screen.getByLabelText(SUPPORT_ANSWER_LABEL), { target: { value: "   " } });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }));
      const empty = await screen.findByText(SUPPORT_ANSWER_EMPTY_MESSAGE);
      expect(
        screen.getByLabelText(SUPPORT_ANSWER_LABEL).getAttribute("aria-describedby"),
      ).toContain(empty.id);

      fireEvent.change(screen.getByLabelText(SUPPORT_ANSWER_LABEL), {
        target: { value: "a".repeat(5001) },
      });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }));
      await screen.findByText(SUPPORT_ANSWER_TOO_LONG_MESSAGE);
      expect(callsTo(deps, ANSWER)).toHaveLength(0);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    });

    const failures: [string, StubRoutes[string], string][] = [
      [
        "a refused passkey (403 fresh_required)",
        { status: 403, body: { error: "fresh_required" } },
        SUPPORT_PASSKEY_FAILED_MESSAGE,
      ],
      ["a request that is gone (404)", { status: 404 }, SUPPORT_NOT_FOUND_MESSAGE],
      [
        "a follow-up racing a close (409 request_closed)",
        { status: 409, body: { code: "request_closed" } },
        SUPPORT_REQUEST_CLOSED_MESSAGE,
      ],
      ["a server error (5xx)", { status: 500 }, GENERIC_ERROR_MESSAGE],
    ];
    for (const [name, answer, message] of failures) {
      it(`shows the words for ${name} and keeps what was typed`, async () => {
        const deps = stubDeps(answerRoutes(answer));
        await showRequest(deps);
        fireEvent.change(screen.getByLabelText(SUPPORT_ANSWER_LABEL), {
          target: { value: "My answer" },
        });
        fireEvent.click(screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }));
        await screen.findByText(message);
        expect((screen.getByLabelText(SUPPORT_ANSWER_LABEL) as HTMLTextAreaElement).value).toBe(
          "My answer",
        );
        expect(screen.getAllByRole("listitem")).toHaveLength(3);
        expect(screen.queryByText("Answered")).toBeNull();
      });
    }

    it("keeps what was typed when the passkey is refused on the device", async () => {
      const deps = stubDeps(answerRoutes(created));
      await showRequest(deps);
      deps.credentials.get.mockRejectedValueOnce(new Error("cancelled"));
      fireEvent.change(screen.getByLabelText(SUPPORT_ANSWER_LABEL), {
        target: { value: "My answer" },
      });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }));
      await screen.findByText(SUPPORT_PASSKEY_FAILED_MESSAGE);
      expect(callsTo(deps, ANSWER)).toHaveLength(0);
      expect((screen.getByLabelText(SUPPORT_ANSWER_LABEL) as HTMLTextAreaElement).value).toBe(
        "My answer",
      );
    });
  });

  describe("Close request", () => {
    it("asks first, then runs the passkey step, and then shows the request as closed", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${OPEN}`]: { status: 200, body: opened() },
          [`POST ${CLOSE}`]: { status: 204 },
        }),
      );
      await showRequest(deps);
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
      const dialog = await screen.findByRole("dialog", { name: SUPPORT_CLOSE_DIALOG_TITLE });
      expect(within(dialog).getByText(SUPPORT_CLOSE_DIALOG_DESCRIPTION)).not.toBeNull();
      expect(callsTo(deps, CLOSE)).toHaveLength(0);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);

      fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
      const notice = await screen.findByText(SUPPORT_CLOSED_NOTICE);
      expect(deps.credentials.get).toHaveBeenCalledTimes(2);
      const body = callsTo(deps, CLOSE)[0]!.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["assertion", "orgId", "requestId"]);
      expect(screen.queryByLabelText(SUPPORT_ANSWER_LABEL)).toBeNull();
      expect(screen.queryByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL })).toBeNull();
      expect(screen.getByText("Closed")).not.toBeNull();
      // Remove text stays available.
      expect(screen.getAllByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA })).toHaveLength(1);
      await waitFor(() => expect(document.activeElement).toBe(notice.closest("[role]")));
    });

    it("does nothing when the operator keeps the request open", async () => {
      const deps = stubDeps(routesFor({ [`POST ${OPEN}`]: { status: 200, body: opened() } }));
      await showRequest(deps);
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
      const dialog = await screen.findByRole("dialog", { name: SUPPORT_CLOSE_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_CLOSE_KEEP_LABEL }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(callsTo(deps, CLOSE)).toHaveLength(0);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);
    });

    it("shows the words for a refused passkey, a 404 and a 5xx, and the request stays open", async () => {
      for (const [answer, message] of [
        [{ status: 403, body: { error: "fresh_required" } }, SUPPORT_PASSKEY_FAILED_MESSAGE],
        [{ status: 404 }, SUPPORT_NOT_FOUND_MESSAGE],
        [{ status: 500 }, GENERIC_ERROR_MESSAGE],
      ] as const) {
        const deps = stubDeps(
          routesFor({
            [`POST ${OPEN}`]: { status: 200, body: opened() },
            [`POST ${CLOSE}`]: answer,
          }),
        );
        const view = await showRequest(deps);
        fireEvent.click(screen.getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
        const dialog = await screen.findByRole("dialog", { name: SUPPORT_CLOSE_DIALOG_TITLE });
        fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
        await screen.findByText(message);
        expect(screen.queryByText(SUPPORT_CLOSED_NOTICE)).toBeNull();
        expect(screen.getByLabelText(SUPPORT_ANSWER_LABEL)).not.toBeNull();
        view.unmount();
        history.replaceState(null, "", "#/");
      }
    });

    it("shows a closed request with the notice and no message field", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${OPEN}`]: {
            status: 200,
            body: opened({ request: { status: "closed", closedAt: "2026-12-08T00:00:00.000Z" } }),
          },
        }),
      );
      await showRequest(deps);
      expect(screen.getByText(SUPPORT_CLOSED_NOTICE)).not.toBeNull();
      expect(screen.queryByLabelText(SUPPORT_ANSWER_LABEL)).toBeNull();
      expect(screen.queryByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL })).toBeNull();
      expect(screen.getAllByRole("button", { name: /Remove text/ }).length).toBeGreaterThan(0);
    });
  });

  describe("Remove text", () => {
    function removeRoutes(answer: StubRoutes[string]) {
      return routesFor({
        [`POST ${OPEN}`]: { status: 200, body: opened() },
        [`POST ${REMOVE}`]: answer,
      });
    }

    it("is offered on the subject and on each message that still has text, and not on removed text", async () => {
      const deps = stubDeps(removeRoutes({ status: 204 }));
      await showRequest(deps);
      expect(screen.getByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA })).not.toBeNull();
      expect(within(messageItem(STAFF_TEXT.split("\n")[0]!)).getAllByRole("button")).toHaveLength(
        1,
      );
      expect(within(messageItem(SUPPORT_TEXT)).getAllByRole("button")).toHaveLength(1);
      expect(screen.getAllByRole("button", { name: /^Remove text/ })).toHaveLength(2);
    });

    it("asks first, then runs the passkey step and shows the message as removed by support", async () => {
      const deps = stubDeps(removeRoutes({ status: 204 }));
      await showRequest(deps);
      fireEvent.click(
        within(messageItem(SUPPORT_TEXT)).getByRole("button", { name: /Remove text/ }),
      );
      const dialog = await screen.findByRole("dialog", { name: SUPPORT_REMOVE_DIALOG_TITLE });
      expect(within(dialog).getByText(SUPPORT_REMOVE_DIALOG_DESCRIPTION)).not.toBeNull();
      expect(callsTo(deps, REMOVE)).toHaveLength(0);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);

      fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_REMOVE_TEXT_LABEL }));
      await screen.findByText("Text removed by Community Hub support");
      expect(deps.credentials.get).toHaveBeenCalledTimes(2);
      const body = callsTo(deps, REMOVE)[0]!.body as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["assertion", "orgId", "requestId", "target"]);
      expect(body.target).toEqual({ kind: "message", messageId: MSG_SUPPORT });
      expect(screen.queryByText(SUPPORT_TEXT)).toBeNull();
      // The other text is untouched.
      expect(screen.getByText(/Where is the rota\?/)).not.toBeNull();
      await waitFor(() =>
        expect(document.activeElement?.textContent).toContain(
          "Text removed by Community Hub support",
        ),
      );
    });

    it("removes the subject", async () => {
      const deps = stubDeps(removeRoutes({ status: 204 }));
      await showRequest(deps);
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA }));
      const dialog = await screen.findByRole("dialog", { name: SUPPORT_REMOVE_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_REMOVE_TEXT_LABEL }));
      await waitFor(() => expect(screen.queryByText(SUBJECT)).toBeNull());
      expect(callsTo(deps, REMOVE)[0]!.body).toMatchObject({ target: { kind: "subject" } });
      expect(screen.getByText("Text removed by Community Hub support")).not.toBeNull();
      expect(screen.queryByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA })).toBeNull();
    });

    it("keeps the text, with no passkey step, when the operator chooses Keep text", async () => {
      const deps = stubDeps(removeRoutes({ status: 204 }));
      await showRequest(deps);
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA }));
      const dialog = await screen.findByRole("dialog", { name: SUPPORT_REMOVE_DIALOG_TITLE });
      fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_REMOVE_KEEP_LABEL }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(callsTo(deps, REMOVE)).toHaveLength(0);
      expect(deps.credentials.get).toHaveBeenCalledTimes(1);
      expect(screen.getByText(SUBJECT)).not.toBeNull();
    });

    it("shows the words for a refused passkey, a request not opened, a 404 and a 5xx, and the text stays", async () => {
      for (const [answer, message] of [
        [{ status: 403, body: { error: "fresh_required" } }, SUPPORT_PASSKEY_FAILED_MESSAGE],
        [{ status: 403, body: { code: "not_opened" } }, SUPPORT_NOT_OPENED_MESSAGE],
        [{ status: 404 }, SUPPORT_NOT_FOUND_MESSAGE],
        [{ status: 503 }, GENERIC_ERROR_MESSAGE],
      ] as const) {
        const deps = stubDeps(removeRoutes(answer));
        const view = await showRequest(deps);
        fireEvent.click(screen.getByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA }));
        const dialog = await screen.findByRole("dialog", { name: SUPPORT_REMOVE_DIALOG_TITLE });
        fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_REMOVE_TEXT_LABEL }));
        await screen.findByText(message);
        expect(screen.getByText(SUBJECT)).not.toBeNull();
        view.unmount();
        history.replaceState(null, "", "#/");
      }
    });
  });

  it("passes axe in each state: hidden, shown, an error, each dialog, and closed", async () => {
    const deps = stubDeps(
      routesFor({
        [`POST ${OPEN}`]: [{ status: 404 }, { status: 200, body: opened() }],
        [`POST ${CLOSE}`]: { status: 204 },
      }),
    );
    const { container } = await openPage(deps);
    let results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
    await screen.findByText(SUPPORT_NOT_FOUND_MESSAGE);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
    await screen.findByText(SUBJECT);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: SUPPORT_REMOVE_SUBJECT_ARIA }));
    await screen.findByRole("dialog", { name: SUPPORT_REMOVE_DIALOG_TITLE });
    results = await axe.run(document.body, axeOptions);
    expect(results.violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: SUPPORT_REMOVE_KEEP_LABEL }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
    const dialog = await screen.findByRole("dialog", { name: SUPPORT_CLOSE_DIALOG_TITLE });
    results = await axe.run(document.body, axeOptions);
    expect(results.violations).toEqual([]);
    fireEvent.click(within(dialog).getByRole("button", { name: SUPPORT_CLOSE_BUTTON_LABEL }));
    await screen.findByText(SUPPORT_CLOSED_NOTICE);
    results = await axe.run(container, axeOptions);
    expect(results.violations).toEqual([]);
  }, 30_000);
  describe("activity", () => {
    function activityPanel(): HTMLElement {
      return screen.getByRole("heading", { level: 2, name: "Activity" }).closest("section")!;
    }

    it("lists what happened, oldest first, in words and times only", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${OPEN}`]: {
            status: 200,
            body: opened({
              request: {
                status: "closed",
                subject: null,
                subjectRemoved: { by: "support", at: "2026-12-05T06:00:00.000Z" },
                closedAt: "2026-12-08T04:00:00.000Z",
              },
            }),
          },
        }),
      );
      renderAt(HASH, deps);
      fireEvent.click(await screen.findByRole("button", { name: SUPPORT_SHOW_REQUEST_LABEL }));
      await screen.findByRole("heading", { level: 2, name: "Activity" });
      const panel = activityPanel();
      expect(
        within(panel)
          .getAllByRole("term")
          .map((term) => term.textContent),
      ).toEqual([
        "Sent by the community",
        "Text removed by support",
        "Answer from Community Hub support",
        "Reply from the community",
        "Text removed by the community",
        "Request closed",
      ]);
      // Words and times: none of the request's text, and no name of a person.
      expect(panel.textContent).not.toContain(SUBJECT);
      expect(panel.textContent).not.toContain("rota");
      expect(panel.textContent).not.toContain(SUPPORT_TEXT);
    });

    it("adds the answer and the close to the list as they happen", async () => {
      const deps = stubDeps(
        routesFor({
          [`POST ${OPEN}`]: { status: 200, body: opened() },
          [`POST ${ANSWER}`]: {
            status: 200,
            body: { id: MSG_NEW, createdAt: "2026-12-09T01:00:00.000Z" },
          },
          [`POST ${CLOSE}`]: { status: 204 },
        }),
      );
      await showRequest(deps);
      const before = within(activityPanel()).getAllByRole("term").length;
      fireEvent.change(screen.getByLabelText(SUPPORT_ANSWER_LABEL), {
        target: { value: "Thanks" },
      });
      fireEvent.click(screen.getByRole("button", { name: SUPPORT_ANSWER_SEND_LABEL }));
      await waitFor(() =>
        expect(within(activityPanel()).getAllByRole("term")).toHaveLength(before + 1),
      );
      const terms = within(activityPanel()).getAllByRole("term");
      expect(terms[terms.length - 1]!.textContent).toBe("Answer from Community Hub support");
      expect(within(activityPanel()).queryByText("Thanks")).toBeNull();
    });
  });
});
