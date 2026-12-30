import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  accessFor,
  COUNT,
  DELETE,
  detailOf,
  LIST,
  listBody,
  makeRow,
  READ,
  renderBroadcasts,
} from "./test-support/broadcasts-harness";
import { deferred, installApi, json, SLUG } from "./test-support/notices-harness";

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

async function expectNoViolations(element: Element = document.body) {
  const results = await axe.run(element, { rules: { region: { enabled: false } } });
  expect(results.violations).toEqual([]);
}

function rowOf(subject: string): HTMLElement {
  return screen.getByText(subject).closest("[role=row]") as HTMLElement;
}

async function chooseItem(subject: string, item: string) {
  fireEvent.click(screen.getByRole("button", { name: `Actions for ${subject}` }));
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

describe("Broadcast Messages: who sees it", () => {
  it("without the permission says so and calls no route", async () => {
    const api = installApi({});
    renderBroadcasts(accessFor({ send: false }));
    expect(await screen.findByText("You do not have access to this page.")).toBeTruthy();
    await settle();
    expect(api.calls.filter((c) => c.path.startsWith("/v1/broadcasts"))).toEqual([]);
  });

  it("without the plan shows the upgrade prompt and calls no broadcast route", async () => {
    const api = installApi({});
    renderBroadcasts(accessFor({ entitled: false }));
    expect(await screen.findByText(/Broadcast Messages is not included in your plan/)).toBeTruthy();
    await settle();
    expect(api.calls.filter((c) => c.path.startsWith("/v1/broadcasts"))).toEqual([]);
    await expectNoViolations();
  });
});

describe("Broadcast Messages: history", () => {
  it("shows loading, then the empty state", async () => {
    const answer = deferred<Response>();
    const api = installApi({ [LIST]: () => answer.promise });
    renderBroadcasts();
    expect(await screen.findByText("Loading messages")).toBeTruthy();
    await expectNoViolations();
    answer.resolve(json(200, listBody([])));
    expect(await screen.findByText("No messages yet")).toBeTruthy();
    expect(api.bodies(LIST)[0]).toEqual({ communitySlug: SLUG });
    await expectNoViolations();
  });

  it("shows an error with a retry, and an offline message", async () => {
    let call = 0;
    installApi({
      [LIST]: () => {
        call += 1;
        if (call === 1) return json(500);
        if (call === 2) return Promise.reject(new Error("offline"));
        return json(200, listBody([]));
      },
    });
    renderBroadcasts();
    expect(await screen.findByText("Messages could not be loaded")).toBeTruthy();
    await expectNoViolations();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/You seem to be offline/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No messages yet")).toBeTruthy();
  });

  it("shows the cards, the rows, the zone and counts as Sent, never Delivered", async () => {
    const rows = [
      makeRow({ subject: "Fete" }),
      makeRow({
        subject: "Later",
        status: "scheduled",
        startedAt: null,
        finishedAt: null,
        scheduledAt: "2031-01-05T01:00:00.000Z",
        counts: { people: 0, sent: 0, failed: 0, unsure: 0, notSent: 0 },
      }),
    ];
    installApi({
      [LIST]: () => json(200, listBody(rows, { totals: { total: 9, sent: 6, scheduled: 3 } })),
    });
    renderBroadcasts();
    await screen.findByText("Fete");
    for (const [label, value] of [
      ["Total", "9"],
      ["Sent", "6"],
      ["Scheduled", "3"],
    ]) {
      expect(within(screen.getByRole("group", { name: label! })).getByText(value!)).toBeTruthy();
    }
    expect(screen.getByText("Times are in Australia/Perth")).toBeTruthy();
    expect(screen.getByText(/“Sent” means our mail service accepted the email/)).toBeTruthy();
    const fete = rowOf("Fete");
    expect(within(fete).getByText("Ada Example")).toBeTruthy();
    // 01:30 UTC is 9:30 am in Perth.
    expect(fete.textContent).toMatch(/5 Jan 2026, 9:30\sam/);
    expect(fete.textContent).toContain("10 people");
    expect(fete.textContent).toContain("7 sent");
    expect(fete.textContent).toContain("1 failed");
    expect(fete.textContent).toContain("2 unsure");
    expect(fete.textContent).toContain("0 not sent");
    expect(rowOf("Later").textContent).toContain("Counted when sending starts");
    expect(document.body.textContent).not.toMatch(/delivered/i);
    await expectNoViolations();
  });

  it("shows a message to the active members as that", async () => {
    installApi({
      [LIST]: () =>
        json(
          200,
          listBody([makeRow({ subject: "To members", audience: { audience: "members" } })]),
        ),
    });
    renderBroadcasts();
    await screen.findByText("To members");
    expect(within(rowOf("To members")).getByText("Active members")).toBeTruthy();
  });

  it("says why a message stopped in plain words", async () => {
    installApi({
      [LIST]: () =>
        json(
          200,
          listBody(
            (["suspended", "read_only", "no_plan", "expired"] as const).map((stopReason) =>
              makeRow({ subject: stopReason, status: "stopped", stopReason }),
            ),
          ),
        ),
    });
    renderBroadcasts();
    await screen.findByText("suspended");
    expect(rowOf("suspended").textContent).toContain("The community was suspended");
    expect(rowOf("read_only").textContent).toContain("The subscription was read-only");
    expect(rowOf("no_plan").textContent).toContain("The plan did not include email");
    expect(rowOf("expired").textContent).toContain("Not finished within 48 hours");
  });

  it("filters by status and pages with the cursor", async () => {
    const first = makeRow({ subject: "Page one" });
    const second = makeRow({ subject: "Page two" });
    const api = installApi({
      [LIST]: (body) =>
        body.status === "stopped"
          ? json(200, listBody([], { totals: { total: 2, sent: 2, scheduled: 0 } }))
          : body.cursor === first.id
            ? json(200, listBody([second]))
            : json(200, listBody([first], { nextCursor: first.id })),
    });
    renderBroadcasts();
    await screen.findByText("Page one");
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await screen.findByText("Page two");
    expect(api.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG, cursor: first.id });
    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    await screen.findByText("Page one");
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "stopped" } });
    expect(await screen.findByText("No messages match this filter")).toBeTruthy();
    expect(api.bodies(LIST).at(-1)).toEqual({ communitySlug: SLUG, status: "stopped" });
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    await screen.findByText("Page one");
  });

  it.each([
    ["with messages", () => [makeRow()]],
    ["when empty", () => []],
  ])("offers Write a message only while sending is on, %s", async (_name, rows) => {
    let sendingEnabled = false;
    installApi({ [LIST]: () => json(200, listBody(rows(), { sendingEnabled })) });
    renderBroadcasts();
    expect(await screen.findByText(/Sending is switched off/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Write a message" })).toBeNull();
    cleanup();
    sendingEnabled = true;
    renderBroadcasts();
    expect(await screen.findAllByRole("button", { name: "Write a message" })).toHaveLength(1);
    expect(screen.queryByText(/Sending is switched off/)).toBeNull();
  });

  it("refreshes quietly while a message is sending, and stops when nothing is or the page is hidden", async () => {
    vi.useFakeTimers();
    let hidden = false;
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() =>
      hidden ? "hidden" : "visible",
    );
    const setHidden = async (value: boolean) => {
      hidden = value;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    const row = makeRow({ subject: "Going", status: "sending", finishedAt: null });
    let done = false;
    const api = installApi({
      [LIST]: () => json(200, listBody([done ? { ...row, status: "sent" } : row])),
    });
    renderBroadcasts();
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    await advance(50);
    expect(api.count(LIST)).toBe(1);
    await advance(10_000);
    expect(api.count(LIST)).toBe(2);
    expect(screen.queryByText("Loading messages")).toBeNull();
    await setHidden(true);
    await advance(60_000);
    expect(api.count(LIST)).toBe(2);
    await setHidden(false);
    done = true;
    await advance(10_000);
    expect(api.count(LIST)).toBe(3);
    await advance(60_000);
    expect(api.count(LIST)).toBe(3);
  });

  it("keeps the list and tries again when a quiet refresh fails", async () => {
    vi.useFakeTimers();
    let call = 0;
    const row = makeRow({ subject: "Going", status: "sending", finishedAt: null });
    const api = installApi({
      [LIST]: () => (++call === 2 ? json(500) : json(200, listBody([row]))),
    });
    renderBroadcasts();
    for (const ms of [50, 10_000, 10_000]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    }
    expect(api.count(LIST)).toBe(3);
    expect(screen.getByText("Going")).toBeTruthy();
  });
});

describe("Broadcast Messages: while the list refreshes", () => {
  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  it("watches a message that is due, but not while sending is switched off", async () => {
    vi.useFakeTimers();
    const row = makeRow({ status: "scheduled", startedAt: null, finishedAt: null });
    let enabled = true;
    const api = installApi({
      [LIST]: () => json(200, listBody([row], { sendingEnabled: enabled })),
    });
    renderBroadcasts();
    await advance(50);
    enabled = false;
    await advance(10_000);
    expect(api.count(LIST)).toBe(2);
    await advance(60_000);
    expect(api.count(LIST)).toBe(2);
  });

  it("a message still opens when a refresh runs while it is being read", async () => {
    vi.useFakeTimers();
    const row = makeRow({ subject: "Going", status: "sending", finishedAt: null });
    const answer = deferred<Response>();
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [READ]: () => answer.promise,
    });
    renderBroadcasts();
    await advance(50);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Going" }));
    await advance(50);
    fireEvent.click(screen.getByRole("menuitem", { name: "View" }));
    await advance(10_000);
    expect(api.count(LIST)).toBe(2);
    await act(async () => {
      answer.resolve(json(200, detailOf(row)));
    });
    await advance(50);
    expect(screen.getByTestId("broadcast-text")).toBeTruthy();
  });
});

describe("Broadcast Messages: delete", () => {
  async function open(
    status: "scheduled" | "sending" | "sent",
    mayHaveIt: number,
    deleteAnswer: () => Response = () => json(200, { deleted: true }),
  ) {
    const row = makeRow({ subject: "Doomed", status });
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [READ]: () => json(200, detailOf(row, { mayHaveIt })),
      [DELETE]: deleteAnswer,
    });
    renderBroadcasts();
    await screen.findByText("Doomed");
    await chooseItem("Doomed", "Delete");
    return { api, row, dialog: await screen.findByRole("dialog") };
  }

  it("asks first: a scheduled message is cancelled", async () => {
    const { api, dialog } = await open("scheduled", 0);
    expect(dialog.textContent).toContain("cancels it");
    expect(api.count(DELETE)).toBe(0);
    await expectNoViolations(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.count(DELETE)).toBe(0);
  });

  it("asks first: a sending message is stopped, and says how many may have it from a fresh read", async () => {
    const { api, row, dialog } = await open("sending", 37);
    expect(api.bodies(READ)).toEqual([{ communitySlug: SLUG, id: row.id }]);
    expect(dialog.textContent).toContain("stops it");
    expect(dialog.textContent).toContain("37 people may already have it");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Message deleted")).toBeTruthy();
    expect(api.bodies(DELETE)).toEqual([{ communitySlug: SLUG, id: row.id }]);
    expect(api.count(LIST)).toBe(2);
  });

  it("asks first: a finished message leaves the history for good", async () => {
    const { dialog } = await open("sent", 1);
    expect(dialog.textContent).toContain("removes it from the history");
    expect(dialog.textContent).toContain("can't be undone");
    expect(dialog.textContent).toContain("1 person may already have it");
  });

  it.each([
    [403, "You do not have permission to do that."],
    [404, "This message no longer exists."],
    [500, "The message could not be deleted. Try again."],
  ])("a %i on delete is said in the dialog", async (status, text) => {
    const { dialog } = await open("sent", 0, () => json(status));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await within(dialog).findByText(text)).toBeTruthy();
  });

  // Nothing more can be done from the dialog, so it closes and the page says why.
  it.each([
    [402, "Your subscription is read-only, so nothing was changed."],
    [423, "This community is suspended, so nothing was changed."],
  ])("a %i on delete closes the dialog and is said on the page", async (status, text) => {
    const { dialog } = await open("sent", 0, () => json(status));
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("says when the message has already gone", async () => {
    const row = makeRow({ subject: "Gone" });
    installApi({ [LIST]: () => json(200, listBody([row])), [READ]: () => json(404) });
    renderBroadcasts();
    await screen.findByText("Gone");
    await chooseItem("Gone", "Delete");
    expect(await screen.findByText("This message no longer exists.")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Broadcast Messages: view", () => {
  it("shows the text as written, with line breaks and never as HTML, and the counts", async () => {
    const row = makeRow({ subject: "Plain" });
    const body = "First line\n\n<b>not bold</b> <img src=x onerror=alert(1)>";
    const api = installApi({
      [LIST]: () => json(200, listBody([row])),
      [READ]: () => json(200, detailOf(row, { body })),
    });
    const { container, router } = renderBroadcasts();
    await screen.findByText("Plain");
    await chooseItem("Plain", "View");
    const text = await screen.findByTestId("broadcast-text");
    expect(text.textContent).toBe(body);
    expect(text.className).toContain("whitespace-pre-wrap");
    expect(text.children).toHaveLength(0);
    expect(container.querySelector("b, img")).toBeNull();
    expect(screen.getByText("We couldn't confirm these, and won't send them again")).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/delivered/i);
    expect(api.bodies(READ)).toEqual([{ communitySlug: SLUG, id: row.id }]);
    expect(router.state.location.pathname).toBe("/communication/broadcasts");
    expect(router.state.location.search + router.state.location.hash).toBe("");
    await expectNoViolations();
    fireEvent.click(screen.getByRole("button", { name: "Back to messages" }));
    expect(await screen.findByRole("table", { name: "Messages" })).toBeTruthy();
    expect(api.count(COUNT)).toBe(0);
  });
});
