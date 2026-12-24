import { describe, expect, it } from "vitest";

import {
  announcementAudienceUnknownBody,
  announcementListSwitch,
  announcementRefusedBody,
  announcementSetting,
  announcementState,
  announcementsAudienceCountBody,
  announcementsAudienceCountResponse,
} from "./announcements.js";
import { bulletinsDuplicateBody, bulletinsSaveBody, bulletinsSetStatusBody } from "./bulletins.js";
import { eventsCreateBody, eventsDuplicateBody, eventsUpdateBody } from "./events.js";
import {
  noticesApproveBody,
  noticesCreateBody,
  noticesDuplicateBody,
  noticesUpdateBody,
} from "./notices.js";

const communitySlug = "synthetic-parish";
const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const many = (count: number) =>
  Array.from({ length: count }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const at = "2026-12-23T22:00:00.000Z";

describe("the email setting in a request", () => {
  it("takes the switch alone, or with an audience and its ids", () => {
    for (const setting of [
      { email: false },
      { email: true },
      { email: true, audience: "everyone" },
      { email: true, audience: "everyone", ids: [] },
      { email: true, audience: "all_groups" },
      { email: false, audience: "contacts", ids: [id, other] },
      { email: true, audience: "contacts", ids: many(500) },
      { email: true, audience: "groups", ids: many(100) },
    ]) {
      expect(announcementSetting.safeParse(setting).success, JSON.stringify(setting)).toBe(true);
    }
  });

  it("gives an audience that takes no ids an empty list", () => {
    expect(announcementSetting.parse({ email: true, audience: "all_groups" })).toEqual({
      email: true,
      audience: "all_groups",
      ids: [],
    });
    expect(announcementSetting.parse({ email: true })).toEqual({ email: true });
  });

  it("refuses a choice that doesn't hold together", () => {
    for (const setting of [
      {},
      { email: "yes" },
      { email: true, ids: [id] },
      { email: true, ids: [] },
      { email: true, audience: "contacts" },
      { email: true, audience: "contacts", ids: [] },
      { email: true, audience: "groups", ids: [] },
      { email: true, audience: "everyone", ids: [id] },
      { email: true, audience: "all_groups", ids: [id] },
      { email: true, audience: "event_rsvps", ids: [id] },
      { email: true, audience: "contacts", ids: [id, id] },
      { email: true, audience: "contacts", ids: ["1"] },
      { email: true, audience: "contacts", ids: many(501) },
      { email: true, audience: "groups", ids: many(101) },
      { email: true, setBy: id },
    ]) {
      expect(announcementSetting.safeParse(setting).success, JSON.stringify(setting)).toBe(false);
    }
  });
});

const bulletin = {
  communitySlug,
  title: "Synthetic",
  kind: "text",
  html: "<p>Body</p>",
  status: "publish",
  timeZone: "Australia/Perth",
};
const notice = {
  communitySlug,
  timeZone: "Australia/Perth",
  title: "Synthetic",
  html: "<p>Body</p>",
  category: "general",
  priority: "low",
  publishDate: "2026-12-24",
  isActive: true,
};
const event = { communitySlug, timeZone: "Australia/Perth", title: "Synthetic", action: "draft" };
const versioned = { id, expectedUpdatedAt: at };

describe("the item writes", () => {
  const writes = [
    ["bulletin save", bulletinsSaveBody, bulletin],
    [
      "bulletin switch",
      bulletinsSetStatusBody,
      { communitySlug, id, status: "published", timeZone: "Australia/Perth" },
    ],
    ["notice create", noticesCreateBody, notice],
    ["notice update", noticesUpdateBody, { ...notice, ...versioned }],
    [
      "notice approve",
      noticesApproveBody,
      { communitySlug, timeZone: "Australia/Perth", ...versioned },
    ],
    ["event create", eventsCreateBody, event],
    ["event update", eventsUpdateBody, { ...event, ...versioned }],
  ] as const;

  it("take an old body unchanged, and the setting and the confirmation", () => {
    for (const [name, schema, body] of writes) {
      expect(schema.parse(body), name).toEqual(body);
      const asked = {
        ...body,
        announcement: { email: true, audience: "contacts", ids: [id] },
        emailConfirmed: true,
      };
      expect(schema.parse(asked), name).toEqual(asked);
      expect(schema.safeParse({ ...body, emailConfirmed: "yes" }).success, name).toBe(false);
      expect(
        schema.safeParse({ ...body, announcement: { email: true, audience: "groups" } }).success,
        name,
      ).toBe(false);
    }
  });

  it("take neither on a duplicate, whose copy starts switched off", () => {
    for (const [schema, body] of [
      [bulletinsDuplicateBody, { communitySlug, id }],
      [noticesDuplicateBody, { communitySlug, timeZone: "Australia/Perth", id }],
      [eventsDuplicateBody, { communitySlug, timeZone: "Australia/Perth", id }],
    ] as const) {
      expect(schema.safeParse(body).success).toBe(true);
      expect(schema.safeParse({ ...body, announcement: { email: true } }).success).toBe(false);
      expect(schema.safeParse({ ...body, emailConfirmed: true }).success).toBe(false);
    }
  });
});

describe("the email state in a read", () => {
  const state = {
    email: true,
    canChange: true,
    sendingEnabled: true,
    audience: { audience: "everyone" },
    progress: { state: "on" },
  };

  it("has one shape for each row of the note", () => {
    for (const progress of [
      { state: "off" },
      { state: "on" },
      { state: "waiting", at, timeZone: "Australia/Perth" },
      { state: "sending", sent: 75, people: 214 },
      { state: "finished", sent: 211, failed: 2, unsure: 1, notSent: 0 },
      { state: "stopped", reason: "withdrawn", sent: 75, people: 214 },
      { state: "never" },
    ]) {
      expect(announcementState.safeParse({ ...state, progress }).success, progress.state).toBe(
        true,
      );
    }
    for (const progress of [
      { state: "waiting", at },
      { state: "sending", sent: 75 },
      { state: "stopped", sent: 1, people: 2 },
      { state: "stopped", reason: "deleted", sent: 1, people: 2 },
      { state: "never", sent: 1 },
      { state: "queued" },
    ]) {
      expect(
        announcementState.safeParse({ ...state, progress }).success,
        JSON.stringify(progress),
      ).toBe(false);
    }
  });

  it("names the chosen people, or only says that some were chosen", () => {
    for (const audience of [
      { audience: "all_groups" },
      { audience: "contacts", contacts: [{ id, label: "Synthetic Person" }] },
      { audience: "groups", groups: [{ id, label: null }] },
      { audience: "hidden" },
    ]) {
      expect(announcementState.safeParse({ ...state, audience }).success).toBe(true);
    }
    for (const audience of [
      { audience: "hidden", contacts: [] },
      { audience: "hidden", count: 3 },
      { audience: "hidden", ids: [id] },
      { audience: "contacts" },
      { audience: "everyone", ids: [] },
    ]) {
      expect(
        announcementState.safeParse({ ...state, audience }).success,
        JSON.stringify(audience),
      ).toBe(false);
    }
  });

  it("gives a list row only the switch and whether it's settled", () => {
    expect(announcementListSwitch.safeParse({ on: true, settled: false }).success).toBe(true);
    expect(Object.keys(announcementListSwitch.shape).sort()).toEqual(["on", "settled"]);
  });
});

describe("refusals and counts", () => {
  it("name the refusal and no id", () => {
    for (const error of ["announcement_needs_staff", "email_confirm_required"]) {
      expect(announcementRefusedBody.safeParse({ error }).success).toBe(true);
    }
    expect(announcementAudienceUnknownBody.safeParse({ error: "audience_unknown" }).success).toBe(
      true,
    );
    expect(
      announcementAudienceUnknownBody.safeParse({ error: "audience_unknown", id }).success,
    ).toBe(false);
  });

  it("counts an item's stored audience, and never both at once", () => {
    for (const itemType of ["bulletin", "notice", "event"]) {
      const body = { communitySlug, itemType, itemId: id };
      expect(announcementsAudienceCountBody.parse(body)).toEqual(body);
    }
    const item = { communitySlug, itemType: "notice", itemId: id };
    for (const body of [
      { communitySlug, itemType: "notice" },
      { communitySlug, itemId: id },
      { ...item, itemType: "article" },
      { ...item, itemId: "1" },
      { ...item, audience: "everyone" },
      { ...item, ids: [] },
      { communitySlug, audience: "contacts", ids: [id], itemId: id },
    ]) {
      expect(announcementsAudienceCountBody.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
  });

  it("counts an audience of the four choices", () => {
    for (const body of [
      { communitySlug, audience: "everyone" },
      { communitySlug, audience: "all_groups", ids: [] },
      { communitySlug, audience: "contacts", ids: [id] },
    ]) {
      expect(announcementsAudienceCountBody.safeParse(body).success).toBe(true);
    }
    expect(announcementsAudienceCountBody.parse({ communitySlug, audience: "everyone" })).toEqual({
      communitySlug,
      audience: "everyone",
      ids: [],
    });
    for (const body of [
      { communitySlug },
      { communitySlug, audience: "groups" },
      { communitySlug, audience: "everyone", ids: [id] },
      { communitySlug, audience: "everyone", orgId: id },
    ]) {
      expect(announcementsAudienceCountBody.safeParse(body).success, JSON.stringify(body)).toBe(
        false,
      );
    }
    expect(
      announcementsAudienceCountResponse.safeParse({
        recipients: 214,
        unsubscribed: 3,
        sendingEnabled: true,
      }).success,
    ).toBe(true);
  });
});
