import { describe, expect, it } from "vitest";

import { noticesCollectionItem } from "./notices.js";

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
