import { describe, expect, it } from "vitest";

import {
  bulletinRecentRow,
  bulletinsCollectionItem,
  bulletinsDeleteBody,
  bulletinsListResponse,
  bulletinsRecentBody,
  bulletinsRecentResponse,
  bulletinsSaveBody,
  bulletinsSetStatusBody,
} from "./bulletins.js";

const ID = "00000000-0000-4000-8000-000000000001";
const FILE = "00000000-0000-4000-8000-000000000002";

const pdfSave = {
  communitySlug: "parish-au",
  title: "Weekly bulletin",
  kind: "pdf",
  fileId: FILE,
  status: "publish",
  timeZone: "Australia/Sydney",
} as const;

describe("bulletins contracts", () => {
  it("accepts a PDF save and a text save, and refuses a mixed or incomplete one", () => {
    expect(bulletinsSaveBody.safeParse(pdfSave).success).toBe(true);
    expect(
      bulletinsSaveBody.safeParse({
        communitySlug: "parish-au",
        title: "Notices",
        kind: "text",
        html: "<p>Hi</p>",
        status: "draft",
        timeZone: "Australia/Sydney",
      }).success,
    ).toBe(true);
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, fileId: undefined }).success).toBe(false);
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, html: "<p>x</p>" }).success).toBe(false);
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, kind: "text" }).success).toBe(false);
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, title: "" }).success).toBe(false);
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, title: "x".repeat(256) }).success).toBe(false);
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, extra: 1 }).success).toBe(false);
  });

  it("needs publishAt whenever a publish carries a publishDate", () => {
    expect(bulletinsSaveBody.safeParse({ ...pdfSave, publishDate: "2026-06-20" }).success).toBe(
      false,
    );
    expect(
      bulletinsSaveBody.safeParse({
        ...pdfSave,
        publishDate: "2026-06-20",
        publishAt: "2026-06-19T14:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      bulletinsSaveBody.safeParse({ ...pdfSave, status: "draft", publishDate: "2026-06-20" })
        .success,
    ).toBe(true);
  });

  it("limits bulk delete to 1 to 100 IDs and the switch to published or draft", () => {
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(bulletinsDeleteBody.safeParse({ communitySlug: "p", ids: ids(100) }).success).toBe(true);
    expect(bulletinsDeleteBody.safeParse({ communitySlug: "p", ids: ids(101) }).success).toBe(
      false,
    );
    expect(bulletinsDeleteBody.safeParse({ communitySlug: "p", ids: [] }).success).toBe(false);
    expect(bulletinsDeleteBody.safeParse({ communitySlug: "p", ids: ["../x"] }).success).toBe(
      false,
    );
    for (const status of ["scheduled", "archived"]) {
      expect(
        bulletinsSetStatusBody.safeParse({ communitySlug: "p", id: ID, status, timeZone: "UTC" })
          .success,
      ).toBe(false);
    }
  });

  it("the collection item is an allow-list: no views, downloads, author or status", () => {
    const pdf = {
      id: ID,
      title: "T",
      date: "2026-06-07",
      publishedAt: "2026-06-06T22:00:00.000Z",
      kind: "pdf",
      pdfUrl: "https://files.example.test/p/x.pdf",
    };
    expect(bulletinsCollectionItem.safeParse(pdf).success).toBe(true);
    for (const extra of ["views", "downloads", "author", "status", "fileId"]) {
      expect(bulletinsCollectionItem.safeParse({ ...pdf, [extra]: 1 }).success).toBe(false);
    }
    expect(
      bulletinsCollectionItem.safeParse({ ...pdf, kind: "text", html: "<p>x</p>" }).success,
    ).toBe(false);
  });

  it("the list response carries stats and pending removals", () => {
    expect(
      bulletinsListResponse.safeParse({
        bulletins: [],
        stats: { total: 0, published: 0, draft: 0, views: 0, downloads: 0 },
        pendingRemovals: 0,
      }).success,
    ).toBe(true);
  });
});

describe("dashboard recent bulletins contracts", () => {
  const recentRow = {
    id: ID,
    title: "Weekly bulletin",
    publishDate: "2026-12-06",
    views: 3,
    author: "Ada Testwoman",
  };

  it("the recent body is the community slug only, strict", () => {
    expect(bulletinsRecentBody.safeParse({ communitySlug: "parish-au" }).success).toBe(true);
    expect(bulletinsRecentBody.safeParse({}).success).toBe(false);
    for (const field of ["timeZone", "orgId", "communityId", "extra"]) {
      expect(
        bulletinsRecentBody.safeParse({ communitySlug: "parish-au", [field]: "x" }).success,
        field,
      ).toBe(false);
    }
  });

  it("a recent row has exactly the dashboard fields and refuses the body, the author ID and the status", () => {
    expect(bulletinRecentRow.safeParse(recentRow).success).toBe(true);
    for (const field of ["html", "bodyHtml", "authorUserId", "status", "publishAt", "downloads"]) {
      expect(bulletinRecentRow.safeParse({ ...recentRow, [field]: "x" }).success, field).toBe(
        false,
      );
    }
  });

  it("the recent response is strict and holds at most four bulletins", () => {
    expect(bulletinsRecentResponse.safeParse({ bulletins: [recentRow] }).success).toBe(true);
    expect(bulletinsRecentResponse.safeParse({ bulletins: [] }).success).toBe(true);
    expect(
      bulletinsRecentResponse.safeParse({
        bulletins: [recentRow, recentRow, recentRow, recentRow],
      }).success,
    ).toBe(true);
    expect(
      bulletinsRecentResponse.safeParse({
        bulletins: [recentRow, recentRow, recentRow, recentRow, recentRow],
      }).success,
    ).toBe(false);
    expect(bulletinsRecentResponse.safeParse({ bulletins: [], extra: 1 }).success).toBe(false);
  });
});
