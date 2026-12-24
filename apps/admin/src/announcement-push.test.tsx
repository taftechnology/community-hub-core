import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { AnnouncementState } from "@community-hub/contracts/announcements";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BulletinForm } from "./bulletin-form";
import { NoticeForm } from "./notice-form";
import { EventForm } from "./event-form";
import { PeopleAccessContext, type PeopleAccess } from "./people-access";
import {
  accessWith,
  bothCounted,
  click,
  CONTACTS,
  COUNT,
  GROUPS,
  ID_A,
  ID_B,
  noViolations,
  pushOf,
  pushSwitch,
  settle,
  stateOf,
  turnOn,
} from "./test-support/announcement-harness";
import * as bulletins from "./test-support/bulletins-harness";
import * as events from "./test-support/events-harness";
import * as notices from "./test-support/notices-harness";

const SLUG = "parish-test";
const GET = "/v1/engagement/bulletins/get";
const SAVE = "/v1/engagement/bulletins/save";
const CREATE = "/v1/engagement/notices/create";
const ITEM = "00000000-0000-4000-8000-000000000001";
const QUESTION = "Send this to your community?";
const OFF = "No notification will be sent.";
const SWITCHED_OFF = "Notifications aren't switched on yet, so nothing will be sent.";
const EVERYONE =
  "84 phones will get this once, when it's first published. Only people who turned on your notifications in the app are included.";
const TITLES = "The title shows on phones, even when they're locked. Don't name a child in it.";
const CHOSEN =
  "Sent once, when this is first published. It only reaches the people you choose who are signed in to the app and have turned on notifications.";
const PUSH_UNCOUNTED = "We couldn't count who would be notified, so nothing was saved. Try again.";
const json = notices.json;

const access = (over: Parameters<typeof accessWith>[0] = {}) => accessWith({ push: true, ...over });

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", "test-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function inAccess(who: PeopleAccess, element: React.ReactElement) {
  render(
    <PeopleAccessContext.Provider value={{ access: who }}>{element}</PeopleAccessContext.Provider>,
  );
}

const section = () => screen.getByRole("group", { name: "Notify people in the app" });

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

async function openBulletin(
  announcement: AnnouncementState | undefined,
  options: {
    who?: PeopleAccess;
    handlers?: Parameters<typeof notices.installApi>[0];
    over?: Record<string, unknown>;
  } = {},
) {
  const api = notices.installApi({
    [GET]: () => json(200, detail(announcement, options.over)),
    [SAVE]: () => json(200, detail(announcement, options.over)),
    [COUNT]: bothCounted(),
    ...options.handlers,
  });
  inAccess(
    options.who ?? access(),
    <BulletinForm communitySlug={SLUG} editingId={ITEM} onSaved={vi.fn()} onCancel={vi.fn()} />,
  );
  await settle();
  return api;
}

async function newNotice(
  options: {
    who?: PeopleAccess;
    handlers?: Parameters<typeof notices.installApi>[0];
    canApprove?: boolean;
  } = {},
) {
  const row = notices.makeNotice({ status: "pending", approvalStatus: "pending" });
  const api = notices.installApi({
    [CREATE]: () => json(200, notices.detailOf(row)),
    [COUNT]: bothCounted(),
    ...options.handlers,
  });
  inAccess(
    options.who ?? access(),
    <NoticeForm
      communitySlug={SLUG}
      editingId={null}
      canApprove={options.canApprove ?? true}
      onSaved={vi.fn()}
      onCancel={vi.fn()}
      timeZone="Australia/Sydney"
    />,
  );
  await settle();
  fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Fete" } });
  screen.getByRole("textbox", { name: "Description" }).innerHTML = "<p>The fete moves.</p>";
  await settle();
  return api;
}

const submit = () => click(/^(Publish|Save|Submit|Create)/);
const created = (api: ReturnType<typeof notices.installApi>) => api.bodies(CREATE)[0]!;
const saved = (api: ReturnType<typeof notices.installApi>) => api.bodies(SAVE)[0]!;
const pushCounts = (api: ReturnType<typeof notices.installApi>) =>
  api.bodies(COUNT).filter((body) => body.channel === "push");
const publish = () =>
  fireEvent.change(screen.getByLabelText("Status"), { target: { value: "publish" } });
const dialogText = () => screen.getByRole("dialog", { name: QUESTION }).textContent ?? "";

describe("the notification section of a new item", () => {
  it("is on, counts the phones and reminds staff about titles", async () => {
    const api = await newNotice();
    expect(pushSwitch().checked).toBe(true);
    expect(within(section()).getByText(EVERYONE)).toBeTruthy();
    expect(within(section()).getByText(TITLES)).toBeTruthy();
    expect(pushCounts(api)[0]).toEqual({
      communitySlug: SLUG,
      channel: "push",
      audience: "everyone",
      ids: [],
    });
    await noViolations();
  });

  it("says so when no phone has notifications on", async () => {
    await newNotice({ handlers: { [COUNT]: bothCounted({ phones: 0 }) } });
    expect(within(section()).getByText(/Nobody has notifications on yet/)).toBeTruthy();
    await noViolations();
  });

  it("shows off and disabled while nothing can be sent, and saves it off", async () => {
    const api = await newNotice({
      handlers: { [COUNT]: bothCounted({ pushSending: false }) },
    });
    expect(pushSwitch().checked).toBe(false);
    expect(pushSwitch().disabled).toBe(true);
    expect(within(section()).getByText(SWITCHED_OFF)).toBeTruthy();
    expect(within(section()).queryByRole("group", { name: /Who should get/ })).toBeNull();
    await noViolations();
    await submit();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(created(api).announcement).toEqual({ email: false, push: { on: false } });
    expect(created(api)).not.toHaveProperty("pushConfirmed");
  });

  it("keeps the choice the person sees when the phones can't be counted", async () => {
    const api = await newNotice({
      who: access({ approve: false }),
      canApprove: false,
      handlers: { [COUNT]: () => json(500) },
    });
    expect(pushSwitch().checked).toBe(true);
    expect(within(section()).getByText("We couldn't count the phones.")).toBeTruthy();
    await noViolations();
    await submit();
    expect(created(api).announcement).toEqual({
      email: false,
      push: { on: true, audience: "everyone", ids: [] },
    });
  });

  it("is left out of the save without communications.push, with the upgrade prompt", async () => {
    const api = await newNotice({ who: accessWith({ push: false }) });
    expect(screen.getByText(/Upgrade your plan to notify them/)).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "Notify people in the app" })).toBeNull();
    expect(pushCounts(api)).toEqual([]);
    await noViolations();
    await submit();
    expect(created(api)).not.toHaveProperty("announcement");
  });

  it("works for a plan with notifications and no email", async () => {
    const api = await newNotice({ who: access({ email: false }) });
    expect(screen.getByText(/Upgrade your plan to email/)).toBeTruthy();
    await submit();
    await click("Send");
    expect(created(api).announcement).toEqual({
      email: false,
      push: { on: true, audience: "everyone", ids: [] },
    });
    expect(created(api).pushConfirmed).toBe(true);
    expect(created(api)).not.toHaveProperty("emailConfirmed");
    await noViolations();
  });

  it("keeps the two sections apart", async () => {
    await newNotice();
    await turnOn();
    const radios = screen.getAllByRole("radio", { name: "Everyone" }) as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(new Set(radios.map((radio) => radio.name)).size).toBe(2);
    expect(screen.getByRole("group", { name: "Who should get it" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Who should get the notification" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Email this to your community" })).toBeTruthy();
    await noViolations();
  });
});

describe("the notification section of a stored item", () => {
  it("uses the stored state, never the default", async () => {
    await openBulletin(stateOf());
    expect(pushSwitch().checked).toBe(false);
    expect(within(section()).getByText(OFF)).toBeTruthy();
    await noViolations();
  });

  it.each([
    [
      "waiting",
      { state: "waiting", at: "2026-12-24T00:00:00.000Z", timeZone: "Australia/Perth" },
      "This will be sent on 24 December 2026 at 8:00 am (Australia/Perth).",
    ],
    [
      "sending",
      { state: "sending", sent: 2000, people: 3150 },
      "Sending: 2,000 of 3,150 phones so far.",
    ],
    [
      "finished",
      { state: "finished", sent: 81, failed: 3, unsure: 2, notSent: 0 },
      "Sent to 81 phones. 3 couldn't be reached. 2 unsure.",
    ],
    [
      "finished with nobody to reach",
      { state: "finished", sent: 0, failed: 0, unsure: 0, notSent: 0 },
      "Nobody in this audience had notifications on.",
    ],
    [
      "stopped",
      { state: "stopped", reason: "withdrawn", sent: 2000, people: 3150 },
      "Stopped after 2,000 of 3,150 phones: it was unpublished.",
    ],
    ["sending to chosen people", { state: "sending_uncounted" }, "Sending to the people chosen."],
    [
      "finished to chosen people",
      { state: "finished_uncounted" },
      "Sent to the people chosen who had notifications on.",
    ],
    [
      "stopped to chosen people",
      { state: "stopped_uncounted", reason: "withdrawn" },
      "Stopped before it finished: it was unpublished.",
    ],
    [
      "never",
      { state: "never" },
      "No notification was sent. An item can only be sent when it's first published.",
    ],
  ] as const)("shows what happened when %s", async (name, progress, note) => {
    await openBulletin(
      stateOf({ push: pushOf({ on: true, canChange: name === "waiting", progress }) }),
      { over: { status: name === "waiting" ? "scheduled" : "published" } },
    );
    expect(within(section()).getByText(note)).toBeTruthy();
    expect(pushSwitch().disabled).toBe(name !== "waiting");
    await noViolations();
  });

  it("shows off, and saves off, a waiting notification that can't be sent", async () => {
    const api = await openBulletin(
      stateOf({ push: pushOf({ on: true, sendingEnabled: false, progress: { state: "on" } }) }),
    );
    expect(pushSwitch().checked).toBe(false);
    expect(pushSwitch().disabled).toBe(true);
    expect(within(section()).getByText(SWITCHED_OFF)).toBeTruthy();
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: false, push: { on: false } });
    await noViolations();
  });

  it("chooses contacts, without counting them", async () => {
    const api = await openBulletin(
      stateOf({
        push: pushOf({
          on: true,
          audience: { audience: "contacts", contacts: [{ id: ID_A, label: "Ada Example" }] },
          progress: { state: "on" },
        }),
      }),
      {
        handlers: {
          [CONTACTS]: () =>
            json(200, {
              items: [{ id: ID_B, givenName: "Bea", familyName: "Example", email: null }],
            }),
        },
      },
    );
    expect(within(section()).getByText(CHOSEN)).toBeTruthy();
    expect(within(section()).getByRole("group", { name: "Contacts to notify" })).toBeTruthy();
    expect(pushCounts(api)).toEqual([]);
    fireEvent.click(screen.getByRole("checkbox", { name: /Bea Example/ }));
    await settle();
    await noViolations();
    await click("Save");
    expect(saved(api).announcement).toEqual({
      email: false,
      push: { on: true, audience: "contacts", ids: [ID_A, ID_B] },
    });
  });

  it("asks for at least one group", async () => {
    const api = await openBulletin(
      stateOf({
        push: pushOf({
          on: true,
          audience: { audience: "groups", groups: [] },
          progress: { state: "on" },
        }),
      }),
      { handlers: { [GROUPS]: () => json(200, { items: [], total: 0 }) } },
    );
    await click("Save");
    expect(api.count(SAVE)).toBe(0);
    expect(within(section()).getByRole("alert").textContent).toContain("Choose at least one group");
    await noViolations();
  });

  it("offers only Everyone without people.view, and sends the switch alone", async () => {
    const api = await openBulletin(
      stateOf({ push: pushOf({ on: true, progress: { state: "on" } }) }),
      {
        who: access({ view: false }),
      },
    );
    expect(within(section()).getByRole("radio", { name: "Everyone" })).toBeTruthy();
    expect(within(section()).queryByRole("radio", { name: "Specific contacts" })).toBeNull();
    await noViolations();
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: false, push: { on: true } });
  });

  it("never overwrites a hidden audience", async () => {
    const api = await openBulletin(
      stateOf({
        push: pushOf({ on: true, audience: { audience: "hidden" }, progress: { state: "on" } }),
      }),
      { who: access({ view: false }) },
    );
    expect(within(section()).getByText(/already chosen by someone else/)).toBeTruthy();
    expect(pushCounts(api)).toEqual([]);
    await click("Save");
    expect(saved(api).announcement).toEqual({ email: false, push: { on: true } });
    await noViolations();
  });

  it("is read-only for a support session, and sends nothing", async () => {
    const api = await openBulletin(
      stateOf({
        canChange: false,
        push: pushOf({ on: true, canChange: false, progress: { state: "on" } }),
      }),
      { who: access({ support: true }) },
    );
    expect(pushSwitch().checked).toBe(true);
    expect(pushSwitch().disabled).toBe(true);
    await noViolations();
    await click("Save");
    expect(saved(api)).not.toHaveProperty("announcement");
    expect(api.count(COUNT)).toBe(0);
  });
});

const BOTH = stateOf({
  email: true,
  progress: { state: "on" },
  push: pushOf({ on: true, progress: { state: "on" } }),
});

describe("the question", () => {
  it("lists both channels and the title, and confirms both", async () => {
    const api = await openBulletin(BOTH);
    publish();
    await click("Save");
    expect(dialogText()).toContain("Email: 214 people");
    expect(dialogText()).toContain("Notification: 84 phones");
    expect(dialogText()).toContain("Sunday news");
    expect(dialogText()).toContain("The title shows on phones, even when they're locked.");
    expect(api.count(SAVE)).toBe(0);
    await noViolations();
    await click("Send");
    expect(saved(api).emailConfirmed).toBe(true);
    expect(saved(api).pushConfirmed).toBe(true);
  });

  it("lists only the notification when the email is off", async () => {
    const api = await openBulletin(
      stateOf({ push: pushOf({ on: true, progress: { state: "on" } }) }),
    );
    publish();
    await click("Save");
    expect(dialogText()).toContain("Notification: 84 phones");
    expect(dialogText()).not.toContain("Email:");
    await noViolations();
    await click("Send");
    expect(saved(api).pushConfirmed).toBe(true);
    expect(saved(api)).not.toHaveProperty("emailConfirmed");
  });

  it("is today's email question when the notification is off", async () => {
    const api = await openBulletin(stateOf({ email: true, progress: { state: "on" } }));
    publish();
    await click("Save");
    expect(screen.getByRole("dialog", { name: "Email 214 people?" })).toBeTruthy();
    await click("Email 214 people");
    expect(saved(api).emailConfirmed).toBe(true);
    expect(saved(api)).not.toHaveProperty("pushConfirmed");
  });

  it("is today's email question when no phone would be reached, and confirms both", async () => {
    const api = await openBulletin(BOTH, { handlers: { [COUNT]: bothCounted({ phones: 0 }) } });
    publish();
    await click("Save");
    await click("Email 214 people");
    expect(saved(api).emailConfirmed).toBe(true);
    expect(saved(api).pushConfirmed).toBe(true);
  });

  it("isn't asked when both are off", async () => {
    const api = await openBulletin(stateOf());
    publish();
    await click("Save");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saved(api)).not.toHaveProperty("emailConfirmed");
    expect(saved(api)).not.toHaveProperty("pushConfirmed");
  });

  it("isn't asked when the email is off and no phone would be reached", async () => {
    const api = await openBulletin(
      stateOf({ push: pushOf({ on: true, progress: { state: "on" } }) }),
      {
        handlers: { [COUNT]: bothCounted({ phones: 0 }) },
      },
    );
    publish();
    await click("Save");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(saved(api).pushConfirmed).toBe(true);
  });

  it("says the people you chose, with no number", async () => {
    const api = await openBulletin(
      stateOf({
        push: pushOf({
          on: true,
          audience: { audience: "all_groups" },
          progress: { state: "on" },
        }),
      }),
    );
    publish();
    await click("Save");
    expect(dialogText()).toContain("Notification: the people you chose");
    expect(pushCounts(api)).toEqual([]);
    await click("Send");
    expect(saved(api).pushConfirmed).toBe(true);
  });

  it("sends nothing when the phones can't be counted", async () => {
    let calls = 0;
    const api = await openBulletin(
      stateOf({ push: pushOf({ on: true, progress: { state: "on" } }) }),
      {
        handlers: { [COUNT]: (body) => (++calls === 1 ? bothCounted()(body) : json(500)) },
      },
    );
    publish();
    await click("Save");
    expect(screen.getByText(PUSH_UNCOUNTED)).toBeTruthy();
    expect(api.count(SAVE)).toBe(0);
  });

  it("asks once for both when the page was out of date", async () => {
    let saves = 0;
    const api = await openBulletin(BOTH, {
      over: { status: "scheduled", publishAt: "2030-01-05T09:00:00.000Z" },
      handlers: {
        [SAVE]: () =>
          ++saves === 1 ? json(409, { error: "email_confirm_required" }) : json(200, detail()),
      },
    });
    await click("Save");
    expect(dialogText()).toContain("Email: 214 people");
    expect(dialogText()).toContain("Notification: 84 phones");
    await click("Send");
    expect(api.bodies(SAVE)[1]!.emailConfirmed).toBe(true);
    expect(api.bodies(SAVE)[1]!.pushConfirmed).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the email confirmation when a notification needs one too, and can't loop", async () => {
    const api = await openBulletin(stateOf({ email: true, progress: { state: "on" } }), {
      handlers: {
        // A service that never accepts the confirmation.
        [SAVE]: () => json(409, { error: "push_confirm_required" }),
      },
    });
    publish();
    await click("Save");
    await click("Email 214 people");
    expect(dialogText()).toContain("Notification: 84 phones");
    expect(dialogText()).not.toContain("Email:");
    await click("Send");
    expect(api.count(SAVE)).toBe(2);
    expect(api.bodies(SAVE)[1]!.emailConfirmed).toBe(true);
    expect(api.bodies(SAVE)[1]!.pushConfirmed).toBe(true);
    expect(screen.getByText(/Who would be notified has changed/)).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks when a waiting notification moves to another time", async () => {
    await openBulletin(
      stateOf({
        push: pushOf({ on: true, progress: { state: "on" } }),
      }),
      { over: { status: "scheduled", publishAt: "2030-01-05T09:00:00.000Z" } },
    );
    await click("Save");
    expect(screen.queryByRole("dialog")).toBeNull();
    cleanup();
    vi.restoreAllMocks();
    const api = await openBulletin(
      stateOf({ push: pushOf({ on: true, progress: { state: "on" } }) }),
      { over: { status: "scheduled", publishAt: "2030-01-05T09:00:00.000Z" } },
    );
    fireEvent.change(screen.getByLabelText("Publish date"), { target: { value: "2030-02-01" } });
    await click("Save");
    expect(screen.getByRole("dialog", { name: QUESTION })).toBeTruthy();
    expect(api.count(SAVE)).toBe(0);
  });
});

describe("the bulletin list switch", () => {
  async function toggle(
    pushRow: { on: boolean; settled: boolean },
    handlers: Parameters<typeof notices.installApi>[0] = {},
    who: PeopleAccess = access(),
  ) {
    const row = bulletins.makeRow({ status: "draft", publishedAt: null, title: "Sunday news" });
    const api = notices.installApi({
      [bulletins.LIST]: () =>
        json(200, bulletins.listBody([{ ...row, pushSwitch: pushRow } as typeof row])),
      [bulletins.SET_STATUS]: () => json(200, bulletins.detailOf(row)),
      [COUNT]: bothCounted(),
      ...handlers,
    });
    bulletins.renderBulletins(who);
    await settle();
    fireEvent.click(screen.getByRole("switch", { name: /Sunday news/ }));
    await settle();
    return { api, row };
  }

  it("asks about the notification and confirms", async () => {
    const { api, row } = await toggle({ on: true, settled: false });
    expect(dialogText()).toContain("Notification: 84 phones");
    expect(dialogText()).toContain("Sunday news");
    expect(api.bodies(COUNT)[0]).toEqual({
      communitySlug: SLUG,
      itemType: "bulletin",
      itemId: row.id,
      channel: "push",
    });
    await click("Send");
    expect(api.bodies(bulletins.SET_STATUS)[0]!.pushConfirmed).toBe(true);
    expect(api.bodies(bulletins.SET_STATUS)[0]).not.toHaveProperty("emailConfirmed");
  });

  it("says the people you chose when the count is refused", async () => {
    await toggle(
      { on: true, settled: false },
      {
        [COUNT]: (body) =>
          "itemType" in body ? json(409, { error: "audience_not_counted" }) : bothCounted()(body),
      },
    );
    expect(dialogText()).toContain("Notification: the people you chose");
  });

  it("asks nothing for chosen people while notifications can't be sent", async () => {
    const { api } = await toggle(
      { on: true, settled: false },
      {
        [COUNT]: (body) =>
          "itemType" in body
            ? json(409, { error: "audience_not_counted" })
            : bothCounted({ pushSending: false })(body),
      },
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.bodies(bulletins.SET_STATUS)[0]!.pushConfirmed).toBe(true);
  });

  it.each([
    { on: false, settled: false },
    { on: true, settled: true },
  ])("doesn't ask when the switch is %o", async (pushRow) => {
    const { api } = await toggle(pushRow);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.count(COUNT)).toBe(0);
  });

  it("changes nothing when the count fails", async () => {
    const { api } = await toggle({ on: true, settled: false }, { [COUNT]: () => json(500) });
    expect(screen.getByText(PUSH_UNCOUNTED)).toBeTruthy();
    expect(api.count(bulletins.SET_STATUS)).toBe(0);
  });
});

describe("approving a notice", () => {
  const row = {
    ...notices.makeNotice({ status: "pending", approvalStatus: "pending", title: "Fete" }),
    emailSwitch: { on: true, settled: false },
    pushSwitch: { on: true, settled: false },
  };

  it("asks about both from the list", async () => {
    const api = notices.installApi({
      [notices.LIST]: () => json(200, notices.listBody([row])),
      [notices.APPROVE]: () => json(200, notices.detailOf(row)),
      [COUNT]: bothCounted(),
    });
    notices.renderNotices(access());
    await settle();
    await click(`Actions for ${row.title}`);
    fireEvent.click(screen.getByRole("menuitem", { name: "Approve" }));
    await settle();
    expect(dialogText()).toContain("Email: 214 people");
    expect(dialogText()).toContain("Notification: 84 phones");
    await click("Send");
    const body = api.bodies(notices.APPROVE)[0]!;
    expect(body.emailConfirmed).toBe(true);
    expect(body.pushConfirmed).toBe(true);
  });

  it("asks about both from the notice's own page", async () => {
    const detail = { ...notices.detailOf(row), announcement: BOTH };
    const api = notices.installApi({
      [notices.LIST]: () => json(200, notices.listBody([row])),
      [notices.VIEW]: () => json(200, detail),
      [notices.APPROVE]: () => json(200, detail),
      [COUNT]: bothCounted(),
    });
    notices.renderNotices(access());
    await settle();
    await click(`Actions for ${row.title}`);
    fireEvent.click(screen.getByRole("menuitem", { name: "View" }));
    await settle();
    await click("Approve notice");
    expect(dialogText()).toContain("Notification: 84 phones");
    await click("Send");
    expect(api.bodies(notices.APPROVE)[0]!.pushConfirmed).toBe(true);
  });
});

describe("the event form", () => {
  it("asks about the notification when publishing", async () => {
    const row = events.makeEvent({
      status: "draft",
      title: "Parish Fete",
      startDate: "2030-03-08",
      endDate: "2030-03-08",
    });
    const stored = events.detailOf(row, {
      announcement: stateOf({ push: pushOf({ on: true, progress: { state: "on" } }) }),
    });
    const api = events.installApi({
      [events.GET]: () => events.json(200, stored),
      [events.UPDATE]: () => events.json(200, stored),
      [COUNT]: bothCounted(),
    });
    inAccess(
      access(),
      <EventForm communitySlug={SLUG} editingId={row.id} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    await settle();
    for (let i = 0; i < 4; i += 1) {
      await click("Next");
    }
    await noViolations();
    await click("Publish event");
    expect(dialogText()).toContain("Parish Fete");
    expect(dialogText()).toContain("Notification: 84 phones");
    await click("Send");
    expect(api.bodies(events.UPDATE)[0]!.pushConfirmed).toBe(true);
  });
});
