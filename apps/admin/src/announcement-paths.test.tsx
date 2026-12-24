import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EventForm } from "./event-form";
import { NoticeForm } from "./notice-form";
import { PeopleAccessContext, type PeopleAccess } from "./people-access";
import {
  accessWith,
  ASK,
  click,
  COUNT,
  COUNT_FAILED,
  counted,
  noViolations,
  settle,
  stateOf,
  turnOn,
} from "./test-support/announcement-harness";
import * as bulletins from "./test-support/bulletins-harness";
import * as events from "./test-support/events-harness";
import * as notices from "./test-support/notices-harness";

const SLUG = "parish-test";

beforeEach(() => {
  sessionStorage.clear();
  sessionStorage.setItem("community-hub.access-token", "test-token");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function within(access: PeopleAccess, element: React.ReactElement) {
  render(<PeopleAccessContext.Provider value={{ access }}>{element}</PeopleAccessContext.Provider>);
}

describe("the bulletin list switch", () => {
  async function open(emailSwitch: { on: boolean; settled: boolean }) {
    const row = bulletins.makeRow({ status: "draft", publishedAt: null });
    const api = notices.installApi({
      [bulletins.LIST]: () => json(bulletins.listBody([{ ...row, emailSwitch } as typeof row])),
      [bulletins.SET_STATUS]: () => json(bulletins.detailOf(row)),
      [COUNT]: counted(),
    });
    bulletins.renderBulletins(accessWith());
    await settle();
    fireEvent.click(screen.getByRole("switch", { name: new RegExp(row.title) }));
    await settle();
    return { api, row };
  }
  const json = (body: unknown) => bulletins.json(200, body);

  it("asks with the item's own audience before publishing", async () => {
    const { api, row } = await open({ on: true, settled: false });
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.bodies(COUNT)[0]).toEqual({
      communitySlug: SLUG,
      itemType: "bulletin",
      itemId: row.id,
    });
    expect(api.count(bulletins.SET_STATUS)).toBe(0);
    await noViolations();
    await click("Email 214 people");
    expect(api.bodies(bulletins.SET_STATUS)[0]!.emailConfirmed).toBe(true);
  });

  it("changes nothing when cancelled", async () => {
    const { api } = await open({ on: true, settled: false });
    await click("Cancel");
    expect(api.count(bulletins.SET_STATUS)).toBe(0);
  });

  it.each([
    { on: false, settled: false },
    { on: true, settled: true },
  ])("doesn't ask when the switch is %o", async (emailSwitch) => {
    const { api } = await open(emailSwitch);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.bodies(bulletins.SET_STATUS)[0]).not.toHaveProperty("emailConfirmed");
  });
});

describe("the notice form", () => {
  const row = notices.makeNotice({
    status: "pending",
    approvalStatus: "pending",
    publishDate: "2030-01-05",
  });

  async function open(canApprove: boolean, editing = false) {
    const api = notices.installApi({
      [`/v1/engagement/notices/create`]: () => notices.json(200, notices.detailOf(row)),
      [`/v1/engagement/notices/get`]: () =>
        notices.json(200, {
          ...notices.detailOf(row),
          announcement: stateOf({ email: true, progress: { state: "on" } }),
        }),
      [`/v1/engagement/notices/update`]: () => notices.json(200, notices.detailOf(row)),
      [COUNT]: counted(),
    });
    within(
      accessWith({ approve: canApprove }),
      <NoticeForm
        communitySlug={SLUG}
        editingId={editing ? row.id : null}
        canApprove={canApprove}
        onSaved={vi.fn()}
        onCancel={vi.fn()}
        timeZone="Australia/Sydney"
      />,
    );
    await settle();
    return api;
  }

  async function fill() {
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Fete" } });
    const box = screen.getByRole("textbox", { name: "Description" });
    box.innerHTML = "<p>The fete moves to the hall.</p>";
    await settle();
  }

  const submit = () => click(/^(Publish|Save|Submit|Create)/);

  it("asks before an approver publishes, and sends nothing until then", async () => {
    const api = await open(true);
    await fill();
    await turnOn();
    await noViolations();
    await submit();
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.count("/v1/engagement/notices/create")).toBe(0);
    await click("Email 214 people");
    const body = api.bodies("/v1/engagement/notices/create")[0]!;
    expect(body.emailConfirmed).toBe(true);
    expect(body.announcement).toEqual({ email: true, audience: "everyone", ids: [] });
  });

  it("doesn't ask when the notice still needs approval", async () => {
    const api = await open(false);
    await fill();
    await turnOn();
    await submit();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.count("/v1/engagement/notices/create")).toBe(1);
  });

  it("sends nothing when the count fails", async () => {
    const api = await open(true);
    await fill();
    await turnOn();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(notices.json(500));
    await submit();
    expect(screen.getByText(COUNT_FAILED)).toBeTruthy();
    expect(api.count("/v1/engagement/notices/create")).toBe(0);
  });
});

describe("approving a notice", () => {
  const row = (on: boolean) => ({
    ...notices.makeNotice({ status: "pending", approvalStatus: "pending" }),
    emailSwitch: { on, settled: false },
  });

  async function openList(on: boolean) {
    const one = row(on);
    const api = notices.installApi({
      [notices.LIST]: () => notices.json(200, notices.listBody([one])),
      [notices.APPROVE]: () => notices.json(200, notices.detailOf(one)),
      [COUNT]: counted(),
    });
    notices.renderNotices(accessWith());
    await settle();
    await click(`Actions for ${one.title}`);
    fireEvent.click(screen.getByRole("menuitem", { name: "Approve" }));
    await settle();
    return { api, one };
  }

  it("asks from the list, with the item's own audience", async () => {
    const { api, one } = await openList(true);
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.bodies(COUNT)[0]).toEqual({
      communitySlug: SLUG,
      itemType: "notice",
      itemId: one.id,
    });
    expect(api.count(notices.APPROVE)).toBe(0);
    await click("Email 214 people");
    expect(api.bodies(notices.APPROVE)[0]!.emailConfirmed).toBe(true);
  });

  it("doesn't ask when the switch is off", async () => {
    const { api } = await openList(false);
    expect(api.bodies(notices.APPROVE)[0]).not.toHaveProperty("emailConfirmed");
  });

  it("asks from the notice's own page", async () => {
    const one = row(true);
    const detail = {
      ...notices.detailOf(one),
      announcement: stateOf({ email: true, progress: { state: "on" } }),
    };
    const api = notices.installApi({
      [notices.LIST]: () => notices.json(200, notices.listBody([one])),
      [notices.VIEW]: () => notices.json(200, detail),
      [notices.APPROVE]: () => notices.json(200, detail),
      [COUNT]: counted(),
    });
    notices.renderNotices(accessWith());
    await settle();
    await click(`Actions for ${one.title}`);
    fireEvent.click(screen.getByRole("menuitem", { name: "View" }));
    await settle();
    await click("Approve notice");
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.count(notices.APPROVE)).toBe(0);
    await click("Email 214 people");
    expect(api.bodies(notices.APPROVE)[0]!.emailConfirmed).toBe(true);
  });
});

describe("the event form", () => {
  const row = events.makeEvent({
    status: "draft",
    startDate: "2030-03-08",
    endDate: "2030-03-08",
  });

  async function open() {
    const detail = events.detailOf(row, {
      announcement: stateOf({ email: true, progress: { state: "on" } }),
    });
    const api = events.installApi({
      [events.GET]: () => events.json(200, detail),
      [events.UPDATE]: () => events.json(200, detail),
      [COUNT]: counted(),
    });
    within(
      accessWith(),
      <EventForm communitySlug={SLUG} editingId={row.id} onSaved={vi.fn()} onCancel={vi.fn()} />,
    );
    await settle();
    return api;
  }

  async function toLastStep() {
    for (let i = 0; i < 4; i += 1) {
      await click("Next");
    }
  }

  it("asks before publishing, and confirms", async () => {
    const api = await open();
    await toLastStep();
    await noViolations();
    await click("Publish event");
    expect(screen.getByRole("dialog", { name: ASK })).toBeTruthy();
    expect(api.count(events.UPDATE)).toBe(0);
    await click("Email 214 people");
    expect(api.bodies(events.UPDATE)[0]!.emailConfirmed).toBe(true);
  });

  it("saves a draft without asking", async () => {
    const api = await open();
    await click("Save draft");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.count(events.UPDATE)).toBe(1);
  });
});
