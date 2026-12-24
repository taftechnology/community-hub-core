import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AnnouncementState } from "@community-hub/contracts/announcements";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BulletinForm } from "./bulletin-form";
import { PeopleAccessContext, type PeopleAccess } from "./people-access";
import {
  accessWith,
  ASK,
  click,
  CONTACTS,
  COUNT,
  COUNT_FAILED,
  counted,
  emailSwitch,
  GROUPS,
  ID_A,
  ID_B,
  noViolations,
  settle,
  stateOf,
  turnOn,
} from "./test-support/announcement-harness";
import { installApi, json } from "./test-support/notices-harness";

const GET = "/v1/engagement/bulletins/get";
const SAVE = "/v1/engagement/bulletins/save";
const ITEM = "00000000-0000-4000-8000-000000000001";

function detail(announcement?: AnnouncementState, over: Record<string, unknown> = {}) {
  return {
    id: ITEM,
    title: "Sunday news",
    kind: "pdf",
    status: "draft",
    publishDate: "2026-01-05",
    publishAt: null,
    publishedAt: null,
    fileId: ID_A,
    html: null,
    views: 0,
    downloads: 0,
    author: "Ada Example",
    createdAt: "2026-01-04T00:00:00.000Z",
    updatedAt: "2026-01-04T00:00:00.000Z",
    ...(announcement !== undefined ? { announcement } : {}),
    ...over,
  };
}

async function open(
  announcement: AnnouncementState | undefined,
  options: {
    access?: PeopleAccess;
    handlers?: Parameters<typeof installApi>[0];
    over?: Record<string, unknown>;
  } = {},
) {
  const api = installApi({
    [GET]: () => json(200, detail(announcement, options.over)),
    [SAVE]: () => json(200, detail(announcement, options.over)),
    [COUNT]: counted(),
    ...options.handlers,
  });
  const onSaved = vi.fn();
  render(
    <PeopleAccessContext.Provider value={{ access: options.access ?? accessWith() }}>
      <BulletinForm
        communitySlug="parish-test"
        editingId={ITEM}
        onSaved={onSaved}
        onCancel={vi.fn()}
      />
    </PeopleAccessContext.Provider>,
  );
  await settle();
  return { api, onSaved };
}

const publish = () =>
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "publish" } });
const saved = (api: ReturnType<typeof installApi>) => api.bodies(SAVE)[0]!;

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", "test-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the email section", () => {
  it("is off for an item that isn't emailed, and says so", async () => {
    await open(stateOf());
    expect(emailSwitch().checked).toBe(false);
    expect(screen.getByText("Nobody will be emailed.")).toBeTruthy();
    expect(screen.getByText(/Don't include private details, such as a child's name/)).toBeTruthy();
    await noViolations();
  });

  it("counts who would be emailed once it is on", async () => {
    const { api } = await open(stateOf());
    await turnOn();
    expect(
      screen.getByText(
        "214 people will be emailed once, when this is first published. 3 people are left out because they unsubscribed.",
      ),
    ).toBeTruthy();
    expect(api.bodies(COUNT).at(-1)).toEqual({
      communitySlug: "parish-test",
      audience: "everyone",
      ids: [],
    });
    await noViolations();
  });

  it("says that no one can be emailed, rather than counting to 0", async () => {
    await open(stateOf(), { handlers: { [COUNT]: counted(0, 3) } });
    await turnOn();
    expect(
      screen.getByText(
        "No one in this audience can be emailed. 3 people are left out because they unsubscribed.",
      ),
    ).toBeTruthy();
  });

  it.each([
    [
      "waiting",
      { state: "waiting", at: "2026-12-24T00:00:00.000Z", timeZone: "Australia/Perth" },
      "This will be emailed on 24 December 2026 at 8:00 am (Australia/Perth).",
    ],
    ["sending", { state: "sending", sent: 75, people: 214 }, "Sending: 75 of 214 so far."],
    [
      "finished",
      { state: "finished", sent: 211, failed: 2, unsure: 1, notSent: 0 },
      "Emailed to 211 people. 2 failed. 1 unsure.",
    ],
    [
      "stopped",
      { state: "stopped", reason: "withdrawn", sent: 75, people: 214 },
      "Stopped after 75 of 214 people: it was unpublished.",
    ],
    [
      "never",
      { state: "never" },
      "This wasn't emailed. An item can only be emailed when it's first published.",
    ],
  ] as const)(
    "shows what happened when %s, read-only, and sends nothing",
    async (_, progress, note) => {
      const { api } = await open(stateOf({ email: true, canChange: false, progress }), {
        over: { status: "published" },
      });
      expect(screen.getByText(note)).toBeTruthy();
      expect(emailSwitch().disabled).toBe(true);
      expect(screen.queryByRole("group", { name: "Who should get it" })).toBeNull();
      await noViolations();
      await click("Save");
      expect(saved(api)).not.toHaveProperty("announcement");
      expect(api.count(COUNT)).toBe(0);
    },
  );

  it("says when sending is switched off", async () => {
    await open(stateOf({ email: true, sendingEnabled: false, progress: { state: "on" } }));
    expect(
      screen.getByText("Sending is switched off at the moment, so nothing will be emailed."),
    ).toBeTruthy();
    await noViolations();
  });

  it("shows the upgrade prompt in place of its controls without email on the plan", async () => {
    const { api } = await open(stateOf(), { access: accessWith({ email: false }) });
    expect(screen.getByText(/Upgrade your plan to email/)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    await noViolations();
    await click("Save");
    expect(saved(api)).not.toHaveProperty("announcement");
  });

  it("offers only Everyone without people.view", async () => {
    await open(stateOf(), { access: accessWith({ view: false }) });
    await turnOn();
    expect(screen.getByRole("radio", { name: "Everyone" })).toBeTruthy();
    expect(screen.queryByRole("radio", { name: "Specific contacts" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Specific groups" })).toBeNull();
    await noViolations();
  });

  it("sends the switch alone when someone else chose the people", async () => {
    const { api } = await open(
      stateOf({ email: true, audience: { audience: "hidden" }, progress: { state: "on" } }),
      { access: accessWith({ view: false }) },
    );
    expect(screen.getByText(/already chosen by someone else/)).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Who should get it" })).toBeNull();
    expect(api.bodies(COUNT).at(-1)).toEqual({
      communitySlug: "parish-test",
      itemType: "bulletin",
      itemId: ITEM,
    });
    await noViolations();
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: true });
  });

  it("is read-only for a support session, names nobody and sends nothing", async () => {
    const { api } = await open(
      stateOf({
        email: true,
        canChange: false,
        audience: { audience: "hidden" },
        progress: { state: "on" },
      }),
      { access: accessWith({ support: true }) },
    );
    expect(emailSwitch().checked).toBe(true);
    expect(emailSwitch().disabled).toBe(true);
    expect(screen.queryByText(/chosen by someone else/)).toBeNull();
    expect(screen.queryByRole("group", { name: "Who should get it" })).toBeNull();
    await noViolations();
    await click("Save");
    expect(saved(api)).not.toHaveProperty("announcement");
    expect(api.count(COUNT)).toBe(0);
  });

  it("opens and saves an item whose read has no email state", async () => {
    const { api, onSaved } = await open(undefined);
    expect(emailSwitch().checked).toBe(false);
    await click("Save");
    expect(saved(api)).not.toHaveProperty("announcement");
    expect(onSaved).toHaveBeenCalled();
  });

  it("finds contacts by search and lets a gone one be removed", async () => {
    const { api } = await open(
      stateOf({
        email: true,
        audience: { audience: "contacts", contacts: [{ id: ID_A, label: null }] },
        progress: { state: "on" },
      }),
      {
        handlers: {
          [CONTACTS]: () =>
            json(200, {
              items: [
                { id: ID_B, givenName: "Bea", familyName: "Example", email: "bea@example.org" },
              ],
            }),
        },
      },
    );
    const gone = screen.getByRole("checkbox", { name: /No longer a contact/ });
    fireEvent.click(screen.getByRole("checkbox", { name: /Bea Example/ }));
    fireEvent.click(gone);
    await settle();
    await noViolations();
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: true, audience: "contacts", ids: [ID_B] });
  });

  it("chooses groups, keeps a gone one removable and asks for at least one", async () => {
    const { api } = await open(
      stateOf({
        email: true,
        audience: { audience: "groups", groups: [{ id: ID_A, label: null }] },
        progress: { state: "on" },
      }),
      {
        handlers: {
          [GROUPS]: () =>
            json(200, {
              items: [{ id: ID_B, name: "Choir", status: "active" }],
              total: 1,
              page: 1,
              pageSize: 25,
            }),
        },
      },
    );
    fireEvent.click(screen.getByRole("checkbox", { name: /No longer available/ }));
    await settle();
    await click("Save");
    expect(api.count(SAVE)).toBe(0);
    expect(screen.getByRole("alert").textContent).toContain("Choose at least one group");
    fireEvent.click(screen.getByRole("checkbox", { name: "Choir" }));
    await settle();
    await noViolations();
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: true, audience: "groups", ids: [ID_B] });
  });
});

describe("asking before an email goes", () => {
  it("saves a draft with the switch on without asking", async () => {
    const { api } = await open(stateOf());
    await turnOn();
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: true, audience: "everyone", ids: [] });
    expect(saved(api)).not.toHaveProperty("emailConfirmed");
  });

  it("asks before publishing, with a fresh count, and then confirms", async () => {
    const { api, onSaved } = await open(stateOf());
    await turnOn();
    publish();
    const before = api.count(COUNT);
    await click("Save");
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.count(COUNT)).toBe(before + 1);
    expect(api.count(SAVE)).toBe(0);
    await noViolations();
    await click("Email 214 people");
    expect(saved(api).emailConfirmed).toBe(true);
    expect(onSaved).toHaveBeenCalled();
  });

  it("sends nothing when the person cancels", async () => {
    const { api } = await open(stateOf());
    await turnOn();
    publish();
    await click("Save");
    await click("Cancel");
    expect(api.count(SAVE)).toBe(0);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sends nothing and says why when the count fails", async () => {
    let calls = 0;
    const { api } = await open(stateOf(), {
      handlers: { [COUNT]: () => (++calls === 1 ? counted()() : json(500)) },
    });
    await turnOn();
    publish();
    await click("Save");
    expect(screen.getByText(COUNT_FAILED)).toBeTruthy();
    expect(api.count(SAVE)).toBe(0);
  });

  it("says nobody will be emailed and still lets them publish", async () => {
    const { api } = await open(stateOf(), { handlers: { [COUNT]: counted(0, 0) } });
    await turnOn();
    publish();
    await click("Save");
    expect(screen.getByRole("dialog", { name: "Nobody will be emailed" })).toBeTruthy();
    await click("Publish anyway");
    expect(saved(api).emailConfirmed).toBe(true);
  });

  it("doesn't offer to email anyone while sending is off", async () => {
    const { api } = await open(stateOf(), { handlers: { [COUNT]: counted(214, 3, false) } });
    await turnOn();
    publish();
    await click("Save");
    const dialog = screen.getByRole("dialog", { name: "Nothing will be emailed" });
    expect(dialog.textContent).toContain(
      "Sending is switched off at the moment, so nothing will be emailed.",
    );
    await noViolations();
    await click("Publish anyway");
    expect(saved(api).emailConfirmed).toBe(true);
  });

  it("asks and sends again when the page was out of date", async () => {
    let saves = 0;
    const { api, onSaved } = await open(
      stateOf({ canChange: false, email: true, progress: { state: "never" } }),
      {
        handlers: {
          [SAVE]: () =>
            ++saves === 1 ? json(409, { error: "email_confirm_required" }) : json(200, detail()),
        },
      },
    );
    await click("Save");
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.bodies(COUNT)[0]).toEqual({
      communitySlug: "parish-test",
      itemType: "bulletin",
      itemId: ITEM,
    });
    await click("Email 214 people");
    expect(api.bodies(SAVE)[1]!.emailConfirmed).toBe(true);
    expect(onSaved).toHaveBeenCalled();
  });

  it.each([
    ["announcement_needs_staff", /A staff member of your community has to publish it/],
    ["audience_unknown", /Someone you chose is no longer available. Choose again/],
    ["conflict", /Reload the page/],
  ])("explains %s", async (error, message) => {
    await open(stateOf(), { handlers: { [SAVE]: () => json(409, { error }) } });
    await click("Save");
    expect(screen.getByText(message)).toBeTruthy();
  });

  it("doesn't ask again for a scheduled bulletin whose time and audience stay", async () => {
    const { api } = await open(stateOf({ email: true, progress: { state: "on" } }), {
      over: { status: "scheduled", publishAt: "2030-01-05T09:00:00.000Z" },
    });
    await click("Save");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.count(SAVE)).toBe(1);
  });

  it("asks when a scheduled email's time moves", async () => {
    const { api } = await open(stateOf({ email: true, progress: { state: "on" } }), {
      over: { status: "scheduled", publishAt: "2030-01-05T09:00:00.000Z" },
    });
    fireEvent.change(screen.getByLabelText("Publish date"), { target: { value: "2030-02-01" } });
    await click("Save");
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.count(SAVE)).toBe(0);
  });
});
