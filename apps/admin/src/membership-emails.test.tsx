import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearCommunitySuspended } from "./suspended-communities";
import { chooseCommunity, communitiesLoaded } from "./test-support/communities-list";
import {
  accessFor,
  cleanup,
  deferred,
  EMAILS,
  EMAILS_REMOVE,
  emailsBody,
  installApi,
  json,
  LIST,
  listBody,
  makeEmail,
  OTHER_SLUG,
  renderMembership,
  SLUG,
  TEMPLATE_SAVE,
  TEMPLATE_TEST,
  TEMPLATES,
  templatesBody,
  shownDay,
  type Handler,
} from "./test-support/membership-harness";

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

/** As a real click does: the control takes focus first. */
const clickOn = (node: HTMLElement) => {
  node.focus();
  fireEvent.click(node);
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const click = (name: string | RegExp) => {
  clickOn(button(name));
};
const type = (label: string | RegExp, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const value = (label: string | RegExp) => (screen.getByLabelText(label) as HTMLInputElement).value;
const off = (node: HTMLElement) =>
  node.hasAttribute("disabled") || node.getAttribute("aria-disabled") === "true";
const tab = (name: string) => {
  clickOn(screen.getByRole("tab", { name }));
};
const dialog = (name: string | RegExp) => screen.findByRole("dialog", { name });
const press = (inside: HTMLElement, name: string) => {
  clickOn(within(inside).getByRole("button", { name }));
};
const noDialog = () =>
  waitFor(() => {
    expect(screen.queryByRole("dialog")).toBeNull();
  });
const axeClean = async (node: Element) => {
  const result = await axe.run(node, {
    rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
  });
  expect(result.violations).toEqual([]);
};

const jo = makeEmail({ name: "Jo Member", email: "jo@example.com", kind: "welcome" });
const sam = makeEmail({
  name: "Sam Waiting",
  email: "sam@example.com",
  kind: "renewal",
  status: "waiting",
});
const kit = makeEmail({
  name: "Kit Without",
  email: null,
  kind: "expired",
  status: "not_sent",
  reason: "no_address",
  // The next day in Sydney.
  date: "2026-07-01T20:00:00.000Z",
});

async function start(
  handlers: Record<string, Handler>,
  access = accessFor(),
  billing: "ok" | "read_only" = "ok",
) {
  const api = installApi({ [LIST]: () => json(200, listBody([])), ...handlers });
  const view = renderMembership(access, billing);
  await screen.findByText("No members yet");
  return { api, ...view };
}

async function openEmails(
  handlers: Record<string, Handler> = {},
  access = accessFor(),
  billing: "ok" | "read_only" = "ok",
) {
  const opened = await start(
    { [EMAILS]: () => json(200, emailsBody([jo, sam, kit])), ...handlers },
    access,
    billing,
  );
  tab("Emails");
  return opened;
}

async function openTemplates(
  handlers: Record<string, Handler> = {},
  access = accessFor(),
  billing: "ok" | "read_only" = "ok",
) {
  const opened = await start(
    { [TEMPLATES]: () => json(200, templatesBody()), ...handlers },
    access,
    billing,
  );
  tab("Email templates");
  await screen.findByLabelText("Welcome subject");
  return opened;
}

const tick = (name: RegExp) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
const choose = (...names: RegExp[]) => {
  for (const name of names) {
    clickOn(tick(name));
  }
};

beforeEach(() => {
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  clearCommunitySuspended(SLUG);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Membership: the email log", () => {
  it("lists each line with its words, how many were sent, and the date in the community's zone", async () => {
    const { container, api } = await openEmails({
      [EMAILS]: () => json(200, emailsBody([jo, sam, kit], { sent: 7 })),
    });
    const table = await screen.findByRole("table", { name: "Email log" });
    expect(screen.getByText("7 emails sent.")).toBeTruthy();
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Jo Member");
    expect(rows[0]?.textContent).toContain("jo@example.com");
    expect(rows[0]?.textContent).toContain("Welcome");
    expect(rows[0]?.textContent).toContain("Sent");
    expect(rows[1]?.textContent).toContain("Waiting");
    expect(rows[2]?.textContent).toContain("Not sent");
    expect(rows[2]?.textContent).toContain("No email address");
    expect(rows[2]?.textContent).toContain(shownDay("2026-07-02"));
    expect(
      within(rows[2] as HTMLElement)
        .getByText(shownDay("2026-07-02"))
        .closest("td")
        ?.getAttribute("data-label"),
    ).toBe("Date");
    expect(api.bodies(EMAILS)).toEqual([{ communitySlug: SLUG }]);
    await axeClean(container);
  });

  it.each([
    ["contact_unavailable", "Contact is inactive or deleted"],
    ["switched_off", "Switched off"],
    ["too_late", "Too late"],
  ] as const)("says %s in plain words", async (reason, words) => {
    await openEmails({
      [EMAILS]: () => json(200, emailsBody([makeEmail({ status: "not_sent", reason })])),
    });
    expect(await screen.findByText(words)).toBeTruthy();
  });

  it("says No emails yet", async () => {
    await openEmails({ [EMAILS]: () => json(200, emailsBody([])) });
    expect(await screen.findByText("No emails yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it.each([
    ["refused", () => json(500), "Couldn't load the email log. Try again."],
    [
      "offline",
      () => Promise.reject(new TypeError("offline")),
      "You seem to be offline. Check your connection and try again.",
    ],
  ])("offers Retry after a %s answer", async (_label, first, words) => {
    let calls = 0;
    await openEmails({ [EMAILS]: () => (++calls === 1 ? first() : json(200, emailsBody([]))) });
    expect(await screen.findByText(words)).toBeTruthy();
    click("Retry");
    expect(await screen.findByText("No emails yet")).toBeTruthy();
  });

  it("asks for the zone when the Members list has not answered", async () => {
    let lists = 0;
    installApi({
      [LIST]: () =>
        ++lists === 1 ? json(500) : json(200, listBody([], { timeZone: "America/Los_Angeles" })),
      [EMAILS]: () => json(200, emailsBody([jo])),
    });
    renderMembership();
    await screen.findByText("Couldn't load members. Try again.");
    tab("Emails");
    expect(await screen.findByText(shownDay("2026-06-30"))).toBeTruthy();
  });

  it("pages, and a choice never carries to another page or community", async () => {
    const { api } = await openEmails({
      [EMAILS]: (body) =>
        json(
          200,
          emailsBody([jo, sam], { nextCursor: body.cursor === undefined ? "next-1" : null }),
        ),
    });
    await screen.findByRole("table", { name: "Email log" });
    choose(/Jo Member/);
    click("Next page");
    await screen.findByRole("button", { name: "Previous page" });
    expect(api.bodies(EMAILS).at(-1)).toEqual({ communitySlug: SLUG, cursor: "next-1" });
    expect(tick(/Jo Member/).checked).toBe(false);
    expect(off(button("Remove"))).toBe(true);
    choose(/Jo Member/);
    click("Previous page");
    await screen.findByRole("button", { name: "Next page" });
    expect(tick(/Jo Member/).checked).toBe(false);
    choose(/Jo Member/);
    await chooseCommunity(OTHER_SLUG);
    await screen.findByText("No members yet");
    tab("Emails");
    await screen.findByRole("table", { name: "Email log" });
    expect(tick(/Jo Member/).checked).toBe(false);
  });

  it("drops an answer for a community that was left", async () => {
    const late = deferred<Response>();
    let calls = 0;
    await openEmails({
      [EMAILS]: () => (++calls === 1 ? late.promise : json(200, emailsBody([]))),
    });
    await chooseCommunity(OTHER_SLUG);
    await screen.findByText("No members yet");
    tab("Emails");
    await screen.findByText("No emails yet");
    await act(async () => {
      late.resolve(json(200, emailsBody([jo])));
    });
    await settle();
    expect(screen.queryByText("Jo Member")).toBeNull();
  });

  it("removes one line after asking, and says it does not send again", async () => {
    let lists = 0;
    const { api } = await openEmails({
      [EMAILS]: () => json(200, emailsBody(++lists === 1 ? [jo, sam] : [sam])),
      [EMAILS_REMOVE]: () => json(200, { removed: 1 }),
    });
    await screen.findByRole("table", { name: "Email log" });
    expect(off(button("Remove"))).toBe(true);
    choose(/Jo Member/);
    click("Remove");
    const confirm = await dialog("Remove 1 line?");
    expect(confirm.textContent).toContain("Removing a line does not send the email again.");
    expect(confirm.textContent).not.toContain("waiting");
    await axeClean(confirm);
    press(confirm, "Cancel");
    await noDialog();
    expect(api.count(EMAILS_REMOVE)).toBe(0);
    await waitFor(() => {
      expect(document.activeElement).toBe(button("Remove"));
    });
    click("Remove");
    press(await dialog("Remove 1 line?"), "Remove");
    expect(await screen.findByText("Removed 1 line.")).toBeTruthy();
    expect(api.bodies(EMAILS_REMOVE)).toEqual([{ communitySlug: SLUG, ids: [jo.id] }]);
    await waitFor(() => {
      expect(screen.queryByText("Jo Member")).toBeNull();
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Email log" }));
    });
  });

  it("chooses the whole page, and warns that a waiting email will be stopped", async () => {
    const { api } = await openEmails({ [EMAILS_REMOVE]: () => json(200, { removed: 3 }) });
    await screen.findByRole("table", { name: "Email log" });
    choose(/^Select all on this page$/);
    expect(tick(/Jo Member/).checked).toBe(true);
    expect(tick(/Kit Without/).checked).toBe(true);
    expect(screen.getByText("3 lines chosen")).toBeTruthy();
    click("Remove");
    const confirm = await dialog("Remove 3 lines?");
    expect(confirm.textContent).toContain(
      "1 email is still waiting. Removing it also stops it from being sent.",
    );
    press(confirm, "Remove");
    expect(await screen.findByText("Removed 3 lines.")).toBeTruthy();
    expect(api.bodies(EMAILS_REMOVE)).toEqual([
      { communitySlug: SLUG, ids: [jo.id, sam.id, kit.id] },
    ]);
  });

  it("clears the page's choice, and names every tick box apart", async () => {
    const twin = makeEmail({ name: "Jo Member", kind: "welcome" });
    await openEmails({ [EMAILS]: () => json(200, emailsBody([jo, twin])) });
    await screen.findByRole("table", { name: "Email log" });
    const names = screen.getAllByRole("checkbox").map((box) => box.parentElement?.textContent);
    expect(new Set(names).size).toBe(names.length);
    choose(/^Select all on this page$/);
    choose(/^Select all on this page$/);
    expect(off(button("Remove"))).toBe(true);
  });

  it("keeps the lines chosen and says why after a refused removal", async () => {
    await openEmails({ [EMAILS_REMOVE]: () => json(403) });
    await screen.findByRole("table", { name: "Email log" });
    choose(/Jo Member/);
    click("Remove");
    const confirm = await dialog("Remove 1 line?");
    press(confirm, "Remove");
    expect(await within(confirm).findByText("You do not have permission to do that.")).toBeTruthy();
    press(confirm, "Cancel");
    await noDialog();
    expect(tick(/Jo Member/).checked).toBe(true);
  });

  it.each([
    ["read-only", accessFor(), "read_only" as const],
    ["suspended", accessFor({ suspended: true }), "ok" as const],
  ])("shows the log and changes nothing in a %s community", async (_label, access, billing) => {
    await openEmails({}, access, billing);
    await screen.findByRole("table", { name: "Email log" });
    expect(off(tick(/Jo Member/))).toBe(true);
    expect(off(tick(/^Select all on this page$/))).toBe(true);
    expect(off(button("Remove"))).toBe(true);
  });
});

describe("Membership: email templates", () => {
  it("shows the three texts with their switches and the fill-ins explained", async () => {
    const { container, api } = await openTemplates({
      [TEMPLATES]: () => json(200, templatesBody({ renewal: { enabled: false } })),
    });
    for (const name of ["Welcome email", "Renewal email", "Expired email"]) {
      expect(screen.getByRole("heading", { name })).toBeTruthy();
    }
    expect(
      (screen.getByRole("switch", { name: "Send the renewal email" }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(value("Expired text")).toBe("expired text for {{member_name}}");
    for (const fillIn of [
      "member_name",
      "membership_number",
      "start_date",
      "renewal_date",
      "expiration_date",
    ]) {
      expect(screen.getByText(`{{${fillIn}}}`)).toBeTruthy();
    }
    expect(screen.getByText(/Don't include private details/)).toBeTruthy();
    for (const kind of ["welcome", "renewal", "expired"]) {
      expect(button(`Save the ${kind} email`)).toBeTruthy();
      expect(button(`Send me a test of the ${kind} email`)).toBeTruthy();
    }
    expect(api.bodies(TEMPLATES)).toEqual([{ communitySlug: SLUG }]);
    await axeClean(container);
  });

  it.each([
    ["refused", () => json(500), "Couldn't load the email templates. Try again."],
    [
      "offline",
      () => Promise.reject(new TypeError("offline")),
      "You seem to be offline. Check your connection and try again.",
    ],
  ])("offers Retry after a %s answer", async (_label, first, words) => {
    let calls = 0;
    await start({
      [TEMPLATES]: () => (++calls === 1 ? first() : json(200, templatesBody())),
    });
    tab("Email templates");
    expect(await screen.findByText(words)).toBeTruthy();
    click("Retry");
    expect(await screen.findByLabelText("Welcome subject")).toBeTruthy();
  });

  it("saves one email as the server reads it, and leaves what was typed in another", async () => {
    const { api } = await openTemplates({ [TEMPLATE_SAVE]: () => json(200, { updated: true }) });
    type("Welcome subject", "  Hello   there ");
    type("Welcome text", "Line one\n\tLine two  ");
    type("Renewal subject", "Still typing");
    fireEvent.click(screen.getByRole("switch", { name: "Send the welcome email" }));
    click("Save the welcome email");
    expect(await screen.findByText("Welcome email saved.")).toBeTruthy();
    expect(api.bodies(TEMPLATE_SAVE)).toEqual([
      {
        communitySlug: SLUG,
        kind: "welcome",
        enabled: false,
        subject: "Hello there",
        body: "Line one\n Line two",
      },
    ]);
    expect(value("Welcome subject")).toBe("Hello there");
    expect(value("Renewal subject")).toBe("Still typing");
    expect(off(button("Send me a test of the welcome email"))).toBe(false);
    expect(off(button("Send me a test of the renewal email"))).toBe(true);
    expect(document.activeElement).toBe(button("Save the welcome email"));
  });

  it("counts as the server does and refuses what is empty or too long", async () => {
    const { api } = await openTemplates();
    type("Welcome subject", "  🙂  🙂 ");
    expect(screen.getByText("3 of 150")).toBeTruthy();
    type("Welcome subject", "a".repeat(151));
    expect(screen.getByText("The subject must be 150 characters or fewer")).toBeTruthy();
    type("Welcome text", "b".repeat(10_001));
    expect(screen.getByText("The text must be 10,000 characters or fewer")).toBeTruthy();
    click("Save the welcome email");
    expect(document.activeElement).toBe(screen.getByLabelText("Welcome subject"));
    type("Welcome subject", " ");
    type("Welcome text", "");
    click("Save the welcome email");
    expect(screen.getByText("Enter a subject")).toBeTruthy();
    expect(screen.getByText("Enter the text")).toBeTruthy();
    expect(api.count(TEMPLATE_SAVE)).toBe(0);
  });

  it("names each unknown fill-in beside its field and keeps what was typed", async () => {
    await openTemplates({
      [TEMPLATE_SAVE]: () =>
        json(422, { code: "unknown_fill_ins", fillIns: ["{{first_name}}", "{{team}}"] }),
    });
    type("Welcome subject", "Hi {{team}}");
    type("Welcome text", "Dear {{first_name}}");
    click("Save the welcome email");
    expect(await screen.findByText("{{first_name}} isn't a fill-in.")).toBeTruthy();
    expect(screen.getByText("{{team}} isn't a fill-in.")).toBeTruthy();
    const subject = screen.getByLabelText("Welcome subject");
    const text = screen.getByLabelText("Welcome text");
    expect(subject.getAttribute("aria-invalid")).toBe("true");
    expect(text.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(subject);
    expect(value("Welcome subject")).toBe("Hi {{team}}");
    expect(value("Welcome text")).toBe("Dear {{first_name}}");
    type("Welcome subject", "Hi");
    expect(screen.queryByText("{{team}} isn't a fill-in.")).toBeNull();
    expect(screen.getByText("{{first_name}} isn't a fill-in.")).toBeTruthy();
  });

  it.each([
    [() => json(500), "The email could not be saved. Try again."],
    [
      () => Promise.reject(new TypeError("offline")),
      "You seem to be offline. Check your connection and try again.",
    ],
  ])("keeps what was typed when a save fails", async (answer, words) => {
    await openTemplates({ [TEMPLATE_SAVE]: answer });
    type("Welcome subject", "Mine");
    click("Save the welcome email");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(value("Welcome subject")).toBe("Mine");
  });

  it("says to save first, and sends no test of unsaved words", async () => {
    const { api } = await openTemplates();
    type("Welcome subject", "Mine");
    const test = button("Send me a test of the welcome email");
    expect(off(test)).toBe(true);
    const described = test.getAttribute("aria-describedby") as string;
    expect(document.getElementById(described)?.textContent).toBe(
      "Save first. A test sends the saved text.",
    );
    fireEvent.click(test);
    expect(api.count(TEMPLATE_TEST)).toBe(0);
  });

  it.each([
    [() => json(200, { sent: true }), "Test email sent to your own email address."],
    [
      () => json(503),
      "The test email can't be sent now. Email may be switched off here, or the service is busy.",
    ],
    [() => json(429), "You can send at most 10 test emails an hour. Try again later."],
    [() => json(500), "The test email could not be sent. Try again."],
    [
      () => Promise.reject(new TypeError("offline")),
      "You seem to be offline. Check your connection and try again.",
    ],
  ])("answers a test", async (answer, words) => {
    const { api } = await openTemplates({ [TEMPLATE_TEST]: answer });
    click("Send me a test of the expired email");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(api.bodies(TEMPLATE_TEST)).toEqual([{ communitySlug: SLUG, kind: "expired" }]);
  });

  it("asks before leaving the tab with unsaved changes", async () => {
    await openTemplates({ [EMAILS]: () => json(200, emailsBody([])) });
    type("Welcome subject", "Mine");
    tab("Emails");
    let confirm = await dialog("Leave without saving?");
    await axeClean(confirm);
    press(confirm, "Stay");
    await noDialog();
    expect(value("Welcome subject")).toBe("Mine");
    tab("Emails");
    confirm = await dialog("Leave without saving?");
    press(confirm, "Leave");
    expect(await screen.findByText("No emails yet")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Emails" }));
    tab("Email templates");
    await screen.findByLabelText("Welcome subject");
    expect(value("Welcome subject")).toBe("welcome subject");
  });

  const unload = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  /** Membership reached from another page, so that there is somewhere to go back to. */
  async function openTemplatesFromElsewhere() {
    const opened = await start({ [TEMPLATES]: () => json(200, templatesBody()) });
    await act(() => opened.router.navigate("/communication/broadcasts"));
    await act(() => opened.router.navigate("/membership"));
    await screen.findByText("No members yet");
    tab("Email templates");
    await screen.findByLabelText("Welcome subject");
    return opened;
  }

  it.each([
    ["by the side menu", "/communication/broadcasts" as const],
    ["by the back button", -1 as const],
  ])("asks before leaving the screen %s with unsaved changes", async (_label, to) => {
    const { router } = await openTemplatesFromElsewhere();
    type("Welcome subject", "Mine");
    const go = () =>
      act(async () => {
        await (typeof to === "number" ? router.navigate(to) : router.navigate(to));
      });
    await go();
    let confirm = await dialog("Leave without saving?");
    expect(confirm.textContent).toContain("Your changes to the email templates will be lost.");
    press(confirm, "Stay");
    await noDialog();
    expect(router.state.location.pathname).toBe("/membership");
    expect(value("Welcome subject")).toBe("Mine");
    await go();
    confirm = await dialog("Leave without saving?");
    press(confirm, "Leave");
    expect(await screen.findByText("Broadcast Messages page")).toBeTruthy();
  });

  it("leaves freely with nothing unsaved", async () => {
    const { router } = await openTemplatesFromElsewhere();
    expect(unload()).toBe(false);
    await act(() => router.navigate(-1));
    expect(await screen.findByText("Broadcast Messages page")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("has the browser warn on reload or close while there are unsaved changes", async () => {
    await openTemplates();
    expect(unload()).toBe(false);
    type("Welcome subject", "Mine");
    expect(unload()).toBe(true);
    type("Welcome subject", "welcome subject");
    expect(unload()).toBe(false);
  });

  it("does not ask when nothing changed or the change was undone", async () => {
    await openTemplates({ [EMAILS]: () => json(200, emailsBody([])) });
    type("Welcome subject", "Mine");
    type("Welcome subject", "welcome subject");
    tab("Emails");
    expect(await screen.findByText("No emails yet")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    ["read-only", accessFor(), "read_only" as const],
    ["suspended", accessFor({ suspended: true }), "ok" as const],
  ])("shows the texts and changes nothing in a %s community", async (_label, access, billing) => {
    await openTemplates({}, access, billing);
    expect((screen.getByLabelText("Welcome subject") as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByLabelText("Welcome text") as HTMLTextAreaElement).readOnly).toBe(true);
    expect(off(screen.getByRole("switch", { name: "Send the welcome email" }))).toBe(true);
    expect(off(button("Save the welcome email"))).toBe(true);
    expect(off(button("Send me a test of the welcome email"))).toBe(true);
  });
});

describe("Membership: Email members", () => {
  it("opens Broadcast Messages for active members, with no name or id in the state", async () => {
    const { router } = await start({});
    const link = screen.getByRole("link", { name: "Email members" });
    expect(link.getAttribute("href")).toBe("/communication/broadcasts");
    fireEvent.click(link);
    expect(await screen.findByText("Broadcast Messages page")).toBeTruthy();
    expect(router.state.location.state).toEqual({ audience: "members" });
    expect(router.state.location.search).toBe("");
  });

  it("is offered without people.view", async () => {
    await start({}, accessFor({ view: false }));
    expect(screen.getByRole("link", { name: "Email members" })).toBeTruthy();
  });

  it.each([{ send: false }, { email: false }])("is not offered with %o", async (who) => {
    await start({}, accessFor(who));
    await communitiesLoaded();
    expect(screen.queryByRole("link", { name: "Email members" })).toBeNull();
  });
});
