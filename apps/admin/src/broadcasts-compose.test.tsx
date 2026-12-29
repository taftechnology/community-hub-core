import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { BroadcastCompose } from "./broadcasts-compose";
import {
  COUNT,
  CREATE,
  LIST,
  listBody,
  renderBroadcasts,
  ZONE,
} from "./test-support/broadcasts-harness";
import { deferred, type Handler, installApi, json, SLUG } from "./test-support/notices-harness";

const ID = "00000000-0000-4000-8000-0000000000aa";
const made = () => json(200, { id: ID, created: true });

beforeEach(() => {
  sessionStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T00:00:00.000Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function expectNoViolations(element: Element = document.body) {
  const results = await axe.run(element, { rules: { region: { enabled: false } } });
  expect(results.violations).toEqual([]);
}

async function openCompose(
  options: {
    recipients?: number;
    unsubscribed?: number;
    sendingEnabled?: boolean;
    create?: Handler;
    count?: Handler;
  } = {},
) {
  const api = installApi({
    [LIST]: () => json(200, listBody([], { sendingEnabled: options.sendingEnabled ?? true })),
    [COUNT]:
      options.count ??
      (() =>
        json(200, {
          recipients: options.recipients ?? 214,
          unsubscribed: options.unsubscribed ?? 3,
        })),
    [CREATE]: options.create ?? made,
  });
  const view = renderBroadcasts();
  fireEvent.click(await screen.findByRole("button", { name: "Write a message" }));
  await screen.findByLabelText("Subject");
  return { api, ...view };
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function fill(subject = "Fete", message = "Come along") {
  type("Subject", subject);
  type("Message", message);
}

async function confirmDialog(button = "Send message"): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: button }));
  return screen.findByRole("dialog");
}

async function send() {
  const dialog = await confirmDialog();
  fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

function schedule(date: string, time: string) {
  fireEvent.click(screen.getByRole("radio", { name: "Schedule" }));
  type("Date", date);
  type("Time", time);
}

const keys = (api: { bodies: (path: string) => Record<string, unknown>[] }) =>
  api.bodies(CREATE).map((body) => body.clientKey);

describe("Broadcast Messages: compose", () => {
  it("says how many will get it, how many unsubscribed, and not to include private details", async () => {
    const { api } = await openCompose();
    expect(await screen.findByText(/214 people will get this/)).toBeTruthy();
    expect(screen.getByText(/3 people are left out because they unsubscribed/)).toBeTruthy();
    expect(screen.getByText(/Don't include private details/)).toBeTruthy();
    expect(api.bodies(COUNT)).toEqual([{ communitySlug: SLUG }]);
    await expectNoViolations();
  });

  it("counts characters as code points after trimming", async () => {
    await openCompose();
    type("Subject", "  🙂🙂  ");
    type("Message", "  one\ntwo \n ");
    expect(screen.getByText("2 of 150")).toBeTruthy();
    expect(screen.getByText("7 of 10,000")).toBeTruthy();
  });

  it("refuses an empty or over-long subject and message on the page", async () => {
    const { api } = await openCompose();
    await screen.findByText(/214 people will get this/);
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(screen.getByText("Enter a subject")).toBeTruthy();
    expect(screen.getByText("Enter a message")).toBeTruthy();
    await expectNoViolations();
    fill("a".repeat(151), "b".repeat(10_001));
    expect(screen.getByText("The subject must be 150 characters or fewer")).toBeTruthy();
    expect(screen.getByText("The message must be 10,000 characters or fewer")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    fill("🙂".repeat(150), "b".repeat(10_000));
    expect(screen.queryByText(/characters or fewer/)).toBeNull();
    expect(api.count(CREATE)).toBe(0);
  });

  it("the confirm step names the count, and nothing is sent before it", async () => {
    const { api } = await openCompose();
    fill("  Fete ", " Come\nalong ");
    const dialog = await confirmDialog();
    expect(within(dialog).getByText("Send to 214 people?")).toBeTruthy();
    expect(dialog.textContent).toContain("The list is made when sending starts");
    expect(api.count(CREATE)).toBe(0);
    await expectNoViolations(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Your message is queued to send")).toBeTruthy();
    expect(api.bodies(CREATE)).toEqual([
      {
        communitySlug: SLUG,
        clientKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
        subject: "Fete",
        body: "Come\nalong",
        schedule: null,
      },
    ]);
    expect(api.count(LIST)).toBe(2);
  });

  it("one person reads as 1 person", async () => {
    await openCompose({ recipients: 1, unsubscribed: 0 });
    fill();
    const dialog = await confirmDialog();
    expect(within(dialog).getByText("Send to 1 person?")).toBeTruthy();
  });

  it("a schedule names the date, time and zone, and is sent as written", async () => {
    const { api } = await openCompose();
    fill();
    schedule("2026-04-01", "09:30");
    const dialog = await confirmDialog("Schedule message");
    expect(within(dialog).getByText("Send to 214 people?")).toBeTruthy();
    expect(dialog.textContent).toMatch(/1 April 2026 at 9:30\sam/);
    expect(dialog.textContent).toContain(ZONE);
    expect(dialog.textContent).toContain("The list is made when sending starts");
    fireEvent.click(within(dialog).getByRole("button", { name: "Schedule" }));
    expect(await screen.findByText("Your message is scheduled")).toBeTruthy();
    expect(api.bodies(CREATE)[0]?.schedule).toEqual({ date: "2026-04-01", time: "09:30" });
  });

  it("refuses a schedule under 5 minutes or over 1 year ahead, on the community's clock", async () => {
    const { api } = await openCompose();
    fill();
    await screen.findByText(/214 people will get this/);
    const press = () => fireEvent.click(screen.getByRole("button", { name: "Schedule message" }));
    fireEvent.click(screen.getByRole("radio", { name: "Schedule" }));
    press();
    expect(screen.getByText("Enter a date and time")).toBeTruthy();
    // Now is 8:00 am on 1 March in Perth.
    schedule("2026-03-01", "08:04");
    press();
    expect(screen.getByText("Choose a time at least 5 minutes from now")).toBeTruthy();
    schedule("2027-03-01", "08:01");
    press();
    expect(screen.getByText("Choose a time no more than 1 year from now")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
    schedule("2026-03-01", "08:05");
    press();
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(api.count(CREATE)).toBe(0);
  });

  it("with nobody to send to, offers no send and says why", async () => {
    await openCompose({ recipients: 0, unsubscribed: 0 });
    expect(await screen.findByText(/no active adult contact has an email address/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    await expectNoViolations();
  });

  it("with everyone unsubscribed, says that", async () => {
    await openCompose({ recipients: 0, unsubscribed: 4 });
    expect(await screen.findByText(/everyone who could get it has unsubscribed/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  });

  it("does not offer send until the count is known, and can try the count again", async () => {
    let call = 0;
    await openCompose({
      count: () => (++call === 1 ? json(500) : json(200, { recipients: 2, unsubscribed: 0 })),
    });
    expect(await screen.findByText("We couldn't count who will get it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send message" }).hasAttribute("disabled")).toBe(
      true,
    );
    fireEvent.click(screen.getByRole("button", { name: "Count again" }));
    expect(await screen.findByText(/2 people will get this/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send message" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("a double click sends one request", async () => {
    const answer = deferred<Response>();
    const { api } = await openCompose({ create: () => answer.promise });
    fill();
    const dialog = await confirmDialog();
    const button = within(dialog).getByRole("button", { name: "Send" });
    act(() => {
      button.click();
      button.click();
    });
    fireEvent.click(button);
    expect(api.count(CREATE)).toBe(1);
    await act(async () => {
      answer.resolve(made());
    });
    expect(api.count(CREATE)).toBe(1);
  });

  it("a lost answer says it may be queued, and an unchanged retry keeps the key", async () => {
    let call = 0;
    const { api } = await openCompose({
      create: () => {
        call += 1;
        if (call === 1) return Promise.reject(new Error("network"));
        if (call === 2) return json(504);
        return json(200, { id: ID, created: false });
      },
    });
    fill();
    await send();
    expect(await screen.findByText(/may have been queued/)).toBeTruthy();
    expect(screen.getByText(/pressing Send again is safe/)).toBeTruthy();
    await send();
    expect(screen.getByText(/may have been queued/)).toBeTruthy();
    fill("Fete ", "Come along ");
    await send();
    expect(await screen.findByText("Your message is queued to send")).toBeTruthy();
    expect(new Set(keys(api)).size).toBe(1);
  });

  it.each([
    ["the subject", () => type("Subject", "Changed")],
    ["the message", () => type("Message", "Changed")],
    ["the time", () => schedule("2026-04-01", "09:30")],
  ])("changing %s after a failed attempt makes a new key", async (_name, change) => {
    const { api } = await openCompose({ create: () => json(500) });
    fill();
    await send();
    change();
    const scheduled = screen.queryByRole("button", { name: "Schedule message" });
    fireEvent.click(scheduled ?? screen.getByRole("button", { name: "Send message" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: scheduled ? "Schedule" : "Send" }));
    await waitFor(() => expect(api.count(CREATE)).toBe(2));
    expect(keys(api)[1]).not.toBe(keys(api)[0]);
  });

  it("an unchanged retry of a scheduled message is not refused once its time is close", async () => {
    const { api } = await openCompose({ create: () => Promise.reject(new Error("network")) });
    fill();
    schedule("2026-03-01", "08:10");
    const press = async () => {
      const dialog = await confirmDialog("Schedule message");
      fireEvent.click(within(dialog).getByRole("button", { name: "Schedule" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    };
    await press();
    vi.setSystemTime(new Date("2026-03-01T00:08:00.000Z"));
    await press();
    expect(api.count(CREATE)).toBe(2);
    expect(new Set(keys(api)).size).toBe(1);
  });

  it.each([
    [400, undefined, /could not be queued/],
    [402, undefined, /subscription is read-only/],
    [403, undefined, /do not have permission to send/],
    [404, undefined, /could not be queued/],
    [409, "key_reused", /Check the history before sending again/],
    [413, undefined, /too large/],
    [423, undefined, /community is suspended/],
    [503, "sending_off", /Sending is switched off, so your message was not queued/],
    [503, undefined, /may have been queued/],
  ])("a %i %s on create is said on the page", async (status, error, text) => {
    await openCompose({ create: () => json(status, error ? { error } : undefined) });
    fill();
    await send();
    expect(await screen.findByText(text)).toBeTruthy();
    expect((screen.getByLabelText("Subject") as HTMLInputElement).value).toBe("Fete");
  });

  it("if sending goes off while composing, keeps the text, says so at the top and offers no send", async () => {
    await openCompose({ create: () => json(503, { error: "sending_off" }) });
    fill();
    await send();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Send message" })).toBeNull());
    const notice = screen.getByText(/Messages can't be sent or scheduled/);
    expect(
      notice.compareDocumentPosition(screen.getByLabelText("Subject")) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("Come along");
  });

  it("shows a failure between the message and the buttons, announces it and brings it into view", async () => {
    const scrolled: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this);
    };
    onTestFinished(() => {
      Element.prototype.scrollIntoView = original;
    });
    await openCompose({ create: () => json(500) });
    fill();
    await send();
    const alert = (await screen.findByText(/may have been queued/)).closest("[role=alert]")!;
    expect(alert).toBeTruthy();
    const after = Node.DOCUMENT_POSITION_FOLLOWING;
    expect(screen.getByLabelText("Message").compareDocumentPosition(alert) & after).toBeTruthy();
    for (const name of ["Send message", "Cancel"]) {
      expect(
        alert.compareDocumentPosition(screen.getByRole("button", { name })) & after,
      ).toBeTruthy();
    }
    await waitFor(() => expect(scrolled.some((element) => element.contains(alert))).toBe(true));
    await expectNoViolations();
  });

  it("leaves no subject, text or name in the address, storage or console", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name),
    );
    const writes = vi.spyOn(Object.getPrototypeOf(sessionStorage) as Storage, "setItem");
    const { router } = await openCompose({ create: () => json(500) });
    fill("Secret subject", "Secret message");
    await send();
    expect(JSON.stringify(writes.mock.calls)).not.toMatch(/Secret/);
    expect(JSON.stringify(router.state.location)).not.toMatch(/Secret/);
    expect(JSON.stringify(logs.flatMap((spy) => spy.mock.calls))).not.toMatch(/Secret/);
  });

  it("Cancel goes back to the history without asking, as the Notice Board form does", async () => {
    await openCompose();
    fill();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByText("No messages yet")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Broadcast Messages: compose for active members", () => {
  async function openForMembers(count: Handler, create: Handler = made) {
    const api = installApi({
      [LIST]: () => json(200, listBody([])),
      [COUNT]: count,
      [CREATE]: create,
    });
    const view = renderBroadcasts(undefined, { audience: "members" });
    await screen.findByLabelText("Subject");
    return { api, ...view };
  }

  const five = () => json(200, { recipients: 5, unsubscribed: 0 });

  it("says who it is for, counts them and sends the audience with no event", async () => {
    const { api, router } = await openForMembers(five);
    expect(screen.getByText("To: Active members")).toBeTruthy();
    expect(await screen.findByText(/5 people will get this/)).toBeTruthy();
    expect(api.bodies(COUNT)).toEqual([{ communitySlug: SLUG, audience: "members" }]);
    // The state is used once.
    await waitFor(() => expect(router.state.location.state).toBeNull());
    fill();
    await send();
    expect(api.bodies(CREATE)).toEqual([
      {
        communitySlug: SLUG,
        clientKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
        subject: "Fete",
        body: "Come along",
        schedule: null,
        audience: "members",
      },
    ]);
  });

  it("writes to everyone again after the members message", async () => {
    const { api } = await openForMembers(five);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(await screen.findByRole("button", { name: "Write a message" }));
    await screen.findByLabelText("Subject");
    expect(screen.queryByText("To: Active members")).toBeNull();
    await screen.findByText(/5 people will get this/);
    expect(api.bodies(COUNT).at(-1)).toEqual({ communitySlug: SLUG });
  });

  it.each([
    [0, "Nobody can get this message: no adult with an active membership has an email address."],
    [2, "Nobody can get this message: everyone who could get it has unsubscribed."],
  ])("has its own words when nobody can get it (%i unsubscribed)", async (unsubscribed, words) => {
    await openForMembers(() => json(200, { recipients: 0, unsubscribed }));
    expect(await screen.findByText(words)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
  });

  it("makes a new key when the audience of the same text changes", async () => {
    const api = installApi({ [COUNT]: five, [CREATE]: () => json(409, {}) });
    sessionStorage.setItem("community-hub.access-token", "test-token");
    const props = {
      communitySlug: SLUG,
      timeZone: ZONE,
      sendingEnabled: true,
      onSendingOff: () => {},
      onQueued: () => {},
      onCancel: () => {},
    };
    const view = render(<BroadcastCompose {...props} />);
    fill();
    await send();
    view.rerender(<BroadcastCompose {...props} members />);
    await screen.findByText(/5 people will get this/);
    await send();
    const [first, second] = keys(api);
    expect(second).not.toBe(first);
  });
});
