import { describe, expect, it } from "vitest";

import {
  noticeDetail,
  noticeRecentRow,
  noticeRow,
  noticesApproveBody,
  noticesCollectionItem,
  noticesCreateBody,
  noticesDeleteBody,
  noticesDeleteResponse,
  noticesDuplicateBody,
  noticesExportBody,
  noticesGetBody,
  noticesListBody,
  noticesListResponse,
  noticesPinBody,
  noticesRecentBody,
  noticesRecentResponse,
  noticesRejectBody,
  noticesUnpinBody,
  noticesUpdateBody,
  noticesViewBody,
} from "./notices.js";

const ID = "00000000-0000-4000-8000-000000000001";

const item = {
  id: ID,
  title: "Parish picnic",
  html: "<p>Bring a plate.</p>",
  category: "general",
  priority: "medium",
  date: "2026-06-10",
  pinned: false,
} as const;

describe("notices collection item contract", () => {
  it("pin 56: the item is strict: an extra key is refused", () => {
    expect(noticesCollectionItem.safeParse(item).success).toBe(true);
    for (const extra of [
      "author",
      "authorUserId",
      "status",
      "approvalStatus",
      "expiryDate",
      "approvedAt",
      "approvedBy",
      "rejectReason",
      "views",
      "pinnedAt",
      "isActive",
      "orgId",
      "communityId",
      "excerpt",
    ]) {
      expect(noticesCollectionItem.safeParse({ ...item, [extra]: "x" }).success).toBe(false);
    }
  });

  it("link is optional, and an https address when present", () => {
    expect(noticesCollectionItem.safeParse(item).success).toBe(true);
    expect(
      noticesCollectionItem.safeParse({ ...item, link: "https://example.org/a?b=1" }).success,
    ).toBe(true);
    expect(noticesCollectionItem.safeParse({ ...item, link: "http://example.org" }).success).toBe(
      false,
    );
    expect(noticesCollectionItem.safeParse({ ...item, link: null }).success).toBe(false);
  });

  it("the id is a UUID, and every field is required except the link", () => {
    expect(noticesCollectionItem.safeParse({ ...item, id: "not-an-id" }).success).toBe(false);
    for (const key of Object.keys(item)) {
      const { [key as keyof typeof item]: _dropped, ...rest } = item;
      void _dropped;
      expect(noticesCollectionItem.safeParse(rest).success).toBe(false);
    }
  });

  it("category, priority and date are closed or shaped", () => {
    expect(noticesCollectionItem.safeParse({ ...item, category: "other" }).success).toBe(false);
    expect(noticesCollectionItem.safeParse({ ...item, priority: "urgent" }).success).toBe(false);
    expect(noticesCollectionItem.safeParse({ ...item, date: "10/06/2026" }).success).toBe(false);
    expect(noticesCollectionItem.safeParse({ ...item, pinned: "yes" }).success).toBe(false);
    for (const category of [
      "announcement",
      "ministry",
      "facility",
      "event",
      "general",
      "emergency",
    ]) {
      expect(noticesCollectionItem.safeParse({ ...item, category }).success).toBe(true);
    }
    for (const priority of ["high", "medium", "low"]) {
      expect(noticesCollectionItem.safeParse({ ...item, priority }).success).toBe(true);
    }
  });

  it("an item shaped as the projection builds it parses, with and without a link", () => {
    const projected = [
      { ...item, pinned: true, link: "https://example.org/" },
      { ...item, id: "00000000-0000-4000-8000-000000000002", priority: "low", category: "event" },
    ];
    for (const entry of projected) {
      expect(noticesCollectionItem.safeParse(entry).success).toBe(true);
    }
  });
});

const SLUG = "parish-of-st-mary";
const ZONE = "Australia/Sydney";
const VERSION = "2026-12-12T02:00:00.000Z";

const create = {
  communitySlug: SLUG,
  timeZone: ZONE,
  title: "Parish picnic",
  html: "<p>Bring a plate.</p>",
  category: "general",
  priority: "medium",
  publishDate: "2026-12-12",
  isActive: true,
};
const update = { ...create, id: ID, expectedUpdatedAt: VERSION };
const one = { communitySlug: SLUG, timeZone: ZONE, id: ID };

/** Every request body of the twelve routes, each with a body that parses (the positive control). */
const BODIES = [
  ["list", noticesListBody, { communitySlug: SLUG, timeZone: ZONE }],
  ["get", noticesGetBody, one],
  ["view", noticesViewBody, one],
  ["export", noticesExportBody, { communitySlug: SLUG, timeZone: ZONE }],
  ["create", noticesCreateBody, create],
  ["update", noticesUpdateBody, update],
  ["duplicate", noticesDuplicateBody, one],
  ["delete", noticesDeleteBody, { communitySlug: SLUG, ids: [ID] }],
  ["approve", noticesApproveBody, { ...one, expectedUpdatedAt: VERSION }],
  ["reject", noticesRejectBody, { ...one, expectedUpdatedAt: VERSION }],
  ["pin", noticesPinBody, one],
  ["unpin", noticesUnpinBody, one],
] as const;

describe("notice request bodies", () => {
  it("every body parses its positive control", () => {
    for (const [name, schema, body] of BODIES) {
      expect(schema.safeParse(body).success, name).toBe(true);
    }
  });

  it("pin 61: a create or update body cannot carry an approval, status, author, pin or version field", () => {
    for (const field of [
      "approvalStatus",
      "approval",
      "approved",
      "approvedBy",
      "approvedAt",
      "canApprove",
      "status",
      "authorUserId",
      "author",
      "pinned",
      "pinnedAt",
      "rejectReason",
      "updatedAt",
      "createdAt",
    ]) {
      expect(noticesCreateBody.safeParse({ ...create, [field]: "x" }).success, field).toBe(false);
      expect(noticesUpdateBody.safeParse({ ...update, [field]: "x" }).success, field).toBe(false);
    }
    expect(noticesCreateBody.safeParse({ ...create, approvalStatus: "approved" }).success).toBe(
      false,
    );
  });

  it("pin 97: no create or update body can set views", () => {
    expect(noticesCreateBody.safeParse(create).success).toBe(true);
    expect(noticesCreateBody.safeParse({ ...create, views: 5 }).success).toBe(false);
    expect(noticesUpdateBody.safeParse(update).success).toBe(true);
    expect(noticesUpdateBody.safeParse({ ...update, views: 5 }).success).toBe(false);
  });

  it("pin 66: every body is strict and carries no organisation or community id", () => {
    for (const [name, schema, body] of BODIES) {
      expect(schema.safeParse(body).success, name).toBe(true);
      for (const field of ["orgId", "organisationId", "communityId", "extra"]) {
        expect(schema.safeParse({ ...body, [field]: ID }).success, `${name} ${field}`).toBe(false);
      }
    }
  });

  it("pin 73: the title is 1 to 30 code points, trimmed", () => {
    const title = (value: string) =>
      noticesCreateBody.safeParse({ ...create, title: value }).success;
    expect(title("x".repeat(30))).toBe(true);
    expect(title("x".repeat(31))).toBe(false);
    expect(title("\u{1F600}".repeat(30))).toBe(true);
    expect(title("\u{1F600}".repeat(31))).toBe(false);
    expect(title("")).toBe(false);
    expect(title("   ")).toBe(false);
    expect(title(` ${"x".repeat(30)} `)).toBe(true);
  });

  it("pin 73: the link is empty, absent, null or an https address of at most 2,048 characters", () => {
    const link = (value: unknown) =>
      noticesCreateBody.safeParse({ ...create, link: value }).success;
    expect(link("https://example.org/a?b=1")).toBe(true);
    expect(link(null)).toBe(true);
    expect(link("")).toBe(true);
    expect(link("http://example.org")).toBe(false);
    expect(link("ftp://example.org")).toBe(false);
    expect(link("javascript:alert(1)")).toBe(false);
    expect(link("//example.org")).toBe(false);
    expect(link(`https://example.org/${"a".repeat(2_048)}`)).toBe(false);
    expect(noticesCreateBody.safeParse(create).success).toBe(true);
  });

  it("pin 73: dates, the zone, the description and the category are checked", () => {
    const body = (overrides: Record<string, unknown>) =>
      noticesCreateBody.safeParse({ ...create, ...overrides }).success;
    expect(body({ publishDate: "2026-12-12", expiryDate: "2026-12-12" })).toBe(true);
    expect(body({ publishDate: "2026-12-12", expiryDate: null })).toBe(true);
    expect(body({ publishDate: "2026-12-12", expiryDate: "2026-12-11" })).toBe(false);
    expect(body({ publishDate: "12/12/2026" })).toBe(false);
    expect(body({ timeZone: "Not/AZone" })).toBe(false);
    expect(body({ timeZone: "" })).toBe(false);
    expect(body({ timeZone: "America/Los_Angeles" })).toBe(true);
    expect(body({ html: "" })).toBe(false);
    expect(body({ html: "x".repeat(60_000) })).toBe(true);
    expect(body({ html: "x".repeat(60_001) })).toBe(false);
    expect(body({ category: "other" })).toBe(false);
    expect(body({ priority: "urgent" })).toBe(false);
    expect(body({ isActive: "yes" })).toBe(false);
    const { timeZone: _zone, ...noZone } = create;
    void _zone;
    expect(noticesCreateBody.safeParse(noZone).success).toBe(false);
  });

  it("pin 73: an update needs a UUID and an instant for the version", () => {
    expect(noticesUpdateBody.safeParse({ ...update, id: "not-a-uuid" }).success).toBe(false);
    expect(noticesUpdateBody.safeParse({ ...update, expectedUpdatedAt: "yesterday" }).success).toBe(
      false,
    );
    const { expectedUpdatedAt: _version, ...noVersion } = update;
    void _version;
    expect(noticesUpdateBody.safeParse(noVersion).success).toBe(false);
    expect(noticesApproveBody.safeParse({ ...one, expectedUpdatedAt: "2026-12-12" }).success).toBe(
      false,
    );
  });

  it("pin 73: the list takes a page of 1 to 100,000, a search and closed filters", () => {
    const list = (overrides: Record<string, unknown>) =>
      noticesListBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, ...overrides }).success;
    expect(list({ page: 1 })).toBe(true);
    expect(list({ page: 100_000 })).toBe(true);
    expect(list({ page: 0 })).toBe(false);
    expect(list({ page: 100_001 })).toBe(false);
    expect(list({ page: 1.5 })).toBe(false);
    expect(list({ search: "50%", category: "event", status: "live" })).toBe(true);
    expect(list({ status: "draft" })).toBe(false);
    expect(list({ category: "other" })).toBe(false);
    expect(list({ search: "x".repeat(201) })).toBe(false);
    for (const status of ["pending", "rejected", "scheduled", "live", "expired", "inactive"]) {
      expect(list({ status })).toBe(true);
    }
    expect(
      noticesExportBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, page: 1 }).success,
    ).toBe(false);
  });

  it("pin 39: a delete takes 1 to 100 ids", () => {
    const ids = (count: number) =>
      noticesDeleteBody.safeParse({
        communitySlug: SLUG,
        ids: Array.from({ length: count }, () => ID),
      }).success;
    expect(ids(1)).toBe(true);
    expect(ids(100)).toBe(true);
    expect(ids(101)).toBe(false);
    expect(ids(0)).toBe(false);
    expect(noticesDeleteBody.safeParse({ communitySlug: SLUG, ids: ["nope"] }).success).toBe(false);
    expect(
      noticesDeleteBody.safeParse({ communitySlug: SLUG, timeZone: ZONE, ids: [ID] }).success,
    ).toBe(false);
  });

  it("pin 28: a reject reason is at most 500 characters", () => {
    const reject = (reason: unknown) =>
      noticesRejectBody.safeParse({ ...one, expectedUpdatedAt: VERSION, reason }).success;
    expect(reject("x".repeat(500))).toBe(true);
    expect(reject("x".repeat(501))).toBe(false);
    expect(reject("")).toBe(true);
    expect(reject(null)).toBe(true);
    expect(reject(5)).toBe(false);
  });
});

const row = {
  id: ID,
  title: "Parish picnic",
  excerpt: "Bring a plate.",
  category: "general",
  priority: "medium",
  status: "live",
  approvalStatus: "approved",
  isActive: true,
  pinned: false,
  publishDate: "2026-12-12",
  expiryDate: null,
  views: 0,
  author: "Unknown",
  createdAt: VERSION,
  updatedAt: VERSION,
};
const detail = {
  ...row,
  html: "<p>Bring a plate.</p>",
  link: null,
  approvedAt: null,
  rejectReason: null,
};

describe("notice responses", () => {
  it("a row and a detail are strict and hold views", () => {
    expect(noticeRow.safeParse(row).success).toBe(true);
    expect(noticeRow.safeParse({ ...row, extra: 1 }).success).toBe(false);
    expect(noticeRow.safeParse({ ...row, html: "<p>x</p>" }).success).toBe(false);
    expect(noticeRow.safeParse({ ...row, views: -1 }).success).toBe(false);
    const { views: _views, ...noViews } = row;
    void _views;
    expect(noticeRow.safeParse(noViews).success).toBe(false);
    expect(noticeDetail.safeParse(detail).success).toBe(true);
    expect(noticeDetail.safeParse({ ...detail, extra: 1 }).success).toBe(false);
    expect(noticeDetail.safeParse(row).success).toBe(false);
  });

  it("the excerpt is at most 163 characters", () => {
    expect(noticeRow.safeParse({ ...row, excerpt: "x".repeat(163) }).success).toBe(true);
    expect(noticeRow.safeParse({ ...row, excerpt: "x".repeat(164) }).success).toBe(false);
  });

  it("the list and delete answers are strict", () => {
    const list = {
      notices: [row],
      page: 1,
      pageSize: 25,
      total: 1,
      timeZone: null,
      stats: { total: 1, active: 1, pending: 0, pinned: 0 },
    };
    expect(noticesListResponse.safeParse(list).success).toBe(true);
    expect(noticesListResponse.safeParse({ ...list, extra: 1 }).success).toBe(false);
    expect(noticesDeleteResponse.safeParse({ deleted: 100 }).success).toBe(true);
    expect(noticesDeleteResponse.safeParse({ deleted: 101 }).success).toBe(false);
    expect(noticesDeleteResponse.safeParse({ deleted: 1, extra: 1 }).success).toBe(false);
  });
});

describe("dashboard recent notices contracts", () => {
  const recentRow = {
    id: ID,
    title: "Parish picnic",
    excerpt: "Bring a plate.",
    createdAt: "2026-12-06T01:00:00.000Z",
  };

  it("the recent body is the community slug only, strict", () => {
    expect(noticesRecentBody.safeParse({ communitySlug: "parish-au" }).success).toBe(true);
    expect(noticesRecentBody.safeParse({}).success).toBe(false);
    for (const field of ["timeZone", "orgId", "communityId", "extra"]) {
      expect(
        noticesRecentBody.safeParse({ communitySlug: "parish-au", [field]: "x" }).success,
        field,
      ).toBe(false);
    }
  });

  it("a recent row has exactly the dashboard fields and refuses the body, the status and the pin", () => {
    expect(noticeRecentRow.safeParse(recentRow).success).toBe(true);
    for (const field of ["html", "bodyHtml", "status", "pinned", "authorUserId", "category"]) {
      expect(noticeRecentRow.safeParse({ ...recentRow, [field]: "x" }).success, field).toBe(false);
    }
    expect(noticeRecentRow.safeParse({ ...recentRow, excerpt: "x".repeat(164) }).success).toBe(
      false,
    );
  });

  it("the recent response is strict and holds at most three notices", () => {
    expect(noticesRecentResponse.safeParse({ notices: [recentRow] }).success).toBe(true);
    expect(
      noticesRecentResponse.safeParse({ notices: [recentRow, recentRow, recentRow] }).success,
    ).toBe(true);
    expect(
      noticesRecentResponse.safeParse({
        notices: [recentRow, recentRow, recentRow, recentRow],
      }).success,
    ).toBe(false);
    expect(noticesRecentResponse.safeParse({ notices: [], extra: 1 }).success).toBe(false);
  });
});
