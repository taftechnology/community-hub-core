import { describe, expect, it } from "vitest";

import manifest from "../module.manifest.js";
import {
  PUBLIC_NOTICE_COLUMNS,
  PUBLIC_NOTICE_DERIVED,
  PUBLIC_NOTICE_STRUCTURAL_COLUMNS,
  toPublicNotices,
  type NoticeSourceRow,
} from "./notices-projection.js";

// Every date rule here takes an explicit `today`. No test reads the real clock.
const TODAY = "2026-06-10";

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const YESTERDAY = shift(TODAY, -1);
const TOMORROW = shift(TODAY, 1);

const AUTHOR = "00000000-0000-4000-8000-0000000000aa";
const APPROVER = "00000000-0000-4000-8000-0000000000ab";
const ORG = "00000000-0000-4000-8000-0000000000cc";
const COMMUNITY = "00000000-0000-4000-8000-0000000000dd";
const REASON = "REASON-" + "SENTINEL";
const CREATED = "2025-01-02T03:04:05.000Z";
const UPDATED = "2025-02-03T04:05:06.000Z";
const APPROVED_AT = "2025-03-04T05:06:07.000Z";

const MINOR = "Ava Testchild, 4";

let counter = 0;

/** A live notice by default. Rows also carry every internal field a spread would leak. */
function row(over: Record<string, unknown> = {}): NoticeSourceRow {
  counter += 1;
  const id = `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  return {
    id,
    title: `Notice ${counter}`,
    body_html: `<p>Text ${counter}</p>`,
    link: null,
    category: "general",
    priority: "medium",
    publish_date: TODAY,
    expiry_date: null,
    is_active: true,
    approval_status: "approved",
    pinned_at: null,
    // Internal fields: never part of the item.
    author_user_id: AUTHOR,
    approved_by: APPROVER,
    approved_at: new Date(APPROVED_AT),
    reject_reason: null,
    org_id: ORG,
    community_id: COMMUNITY,
    created_at: new Date(CREATED),
    updated_at: new Date(UPDATED),
    views: 41,
    ...over,
  } as NoticeSourceRow;
}

const ID_PINNED_LATER = "00000000-0000-4000-8000-00000000f001";
const ID_PINNED_EARLIER = "00000000-0000-4000-8000-00000000f002";
const ID_NEWEST = "00000000-0000-4000-8000-00000000f003";
const ID_EXPIRES_TODAY = "00000000-0000-4000-8000-00000000f004";
const ID_OLDER = "00000000-0000-4000-8000-00000000f005";

/** The live notices: two pinned (one with a link), then three unpinned. */
const live: NoticeSourceRow[] = [
  row({
    id: ID_PINNED_EARLIER,
    title: "Pinned earlier",
    pinned_at: new Date("2026-06-02T01:00:00.000Z"),
    publish_date: shift(TODAY, -3),
  }),
  row({
    id: ID_PINNED_LATER,
    title: "Pinned later",
    pinned_at: new Date("2026-06-05T01:00:00.000Z"),
    publish_date: shift(TODAY, -10),
    body_html: "<p>Pinned <strong>text</strong></p>",
    link: "https://example.org/pin",
    priority: "high",
    category: "emergency",
  }),
  row({ id: ID_OLDER, title: "Older", publish_date: shift(TODAY, -30) }),
  row({
    id: ID_NEWEST,
    title: "Newest",
    publish_date: TODAY,
    link: "https://example.org/newest",
  }),
  row({
    id: ID_EXPIRES_TODAY,
    title: "Expires today",
    publish_date: shift(TODAY, -5),
    expiry_date: TODAY,
  }),
];

const LIVE_TITLES = ["Pinned later", "Pinned earlier", "Newest", "Expires today", "Older"];

type Excluded = "pending" | "rejected" | "inactive" | "scheduled" | "expired";

/** A notice that is live except for one condition, and names the synthetic minor. */
function excluded(kind: Excluded): NoticeSourceRow {
  const base = {
    title: `Baptism of ${MINOR} (${kind})`,
    body_html: `<p>${MINOR} will be baptised on Sunday.</p>`,
    link: "https://example.org/minor",
    // The pin is set too, so only the condition under test keeps it out.
    pinned_at: new Date("2026-06-09T01:00:00.000Z"),
  };
  switch (kind) {
    case "pending":
      return row({ ...base, approval_status: "pending", approved_by: null, approved_at: null });
    case "rejected":
      return row({
        ...base,
        approval_status: "rejected",
        approved_by: null,
        approved_at: null,
        reject_reason: REASON,
      });
    case "inactive":
      return row({ ...base, is_active: false });
    case "scheduled":
      return row({ ...base, publish_date: TOMORROW });
    case "expired":
      return row({ ...base, publish_date: shift(TODAY, -8), expiry_date: YESTERDAY });
  }
}

const ALL_EXCLUDED: Excluded[] = ["pending", "rejected", "inactive", "scheduled", "expired"];

function titles(rows: readonly NoticeSourceRow[]): string[] {
  return toPublicNotices(rows, TODAY).map((item) => item.title);
}

describe("notices projection: what is live", () => {
  it("returns exactly the live items, in order", () => {
    const rows = [...ALL_EXCLUDED.map(excluded), ...live];
    expect(titles(rows)).toEqual(LIVE_TITLES);
  });

  it("pin 45: a pending notice never appears", () => {
    expect(titles([...live, excluded("pending")])).toEqual(LIVE_TITLES);
  });

  it("pin 46: a rejected notice never appears", () => {
    expect(titles([...live, excluded("rejected")])).toEqual(LIVE_TITLES);
  });

  it("pin 47: an inactive notice never appears", () => {
    expect(titles([...live, excluded("inactive")])).toEqual(LIVE_TITLES);
  });

  it("pin 48: a scheduled notice (publish date after today) never appears", () => {
    expect(titles([...live, excluded("scheduled")])).toEqual(LIVE_TITLES);
  });

  it("pin 49: an expired notice never appears", () => {
    expect(titles([...live, excluded("expired")])).toEqual(LIVE_TITLES);
  });

  it("pin 50: the expiry day is inclusive, the day before is out", () => {
    const onDay = row({ title: "Expiry today", expiry_date: TODAY });
    const dayBefore = row({ title: "Expiry yesterday", expiry_date: YESTERDAY });
    const dayAfter = row({ title: "Expiry tomorrow", expiry_date: TOMORROW });
    expect(titles([onDay, dayBefore, dayAfter]).sort()).toEqual([
      "Expiry today",
      "Expiry tomorrow",
    ]);
  });

  it("pin 50: the publish day is inclusive, the day after is out", () => {
    const onDay = row({ title: "Publish today", publish_date: TODAY });
    const dayAfter = row({ title: "Publish tomorrow", publish_date: TOMORROW });
    const dayBefore = row({ title: "Publish yesterday", publish_date: YESTERDAY });
    expect(titles([onDay, dayAfter, dayBefore]).sort()).toEqual([
      "Publish today",
      "Publish yesterday",
    ]);
  });

  it("an empty list gives an empty answer", () => {
    expect(toPublicNotices([], TODAY)).toEqual([]);
  });
});

describe("notices projection: the item", () => {
  it("pin 51: builds each item field by field, with link only when set", () => {
    const [pinnedLater, pinnedEarlier, newest] = toPublicNotices(live, TODAY);
    expect(pinnedLater).toEqual({
      id: ID_PINNED_LATER,
      title: "Pinned later",
      html: "<p>Pinned <strong>text</strong></p>",
      category: "emergency",
      priority: "high",
      date: shift(TODAY, -10),
      pinned: true,
      link: "https://example.org/pin",
    });
    expect(Object.keys(pinnedEarlier!).sort()).toEqual([
      "category",
      "date",
      "html",
      "id",
      "pinned",
      "priority",
      "title",
    ]);
    expect(pinnedEarlier).not.toHaveProperty("link");
    expect(Object.keys(newest!).sort()).toEqual([
      "category",
      "date",
      "html",
      "id",
      "link",
      "pinned",
      "priority",
      "title",
    ]);
  });

  it("pin 51 and 52: the key set of every item is the public columns (renamed) plus the derived fields, link only when set", () => {
    const publicColumns = Object.entries(manifest.dataClasses ?? {})
      .filter(([key, cls]) => key.startsWith("notices.") && cls === "public")
      .map(([key]) => key.replace("notices.", ""));
    const rename: Record<string, string> = { body_html: "html", publish_date: "date" };
    const expectedWithLink = [
      ...publicColumns.map((c) => rename[c] ?? c),
      ...PUBLIC_NOTICE_DERIVED,
    ].sort();
    const expectedWithoutLink = expectedWithLink.filter((k) => k !== "link");
    const items = toPublicNotices(live, TODAY);
    expect(items).toHaveLength(live.length);
    for (const item of items) {
      const keys = Object.keys(item).sort();
      expect(keys).toEqual(item.link === undefined ? expectedWithoutLink : expectedWithLink);
    }
    expect(items.some((item) => item.link !== undefined)).toBe(true);
    expect(items.some((item) => item.link === undefined)).toBe(true);
    // Adding any other key (pinnedAt, author, views...) would make the lists differ.
    expect(expectedWithLink).toEqual([
      "category",
      "date",
      "html",
      "id",
      "link",
      "pinned",
      "priority",
      "title",
    ]);
  });

  it("pin 53: no internal field and no minor's name reaches the serialised output", () => {
    const rows = [...ALL_EXCLUDED.map(excluded), ...live];
    const text = JSON.stringify(toPublicNotices(rows, TODAY));
    expect(text).not.toContain("Ava");
    expect(text).not.toContain("Testchild");
    expect(text).not.toContain("Baptism");
    for (const word of [
      "author",
      "approved",
      "reject",
      "status",
      "expiry",
      "pinned_at",
      "pinnedAt",
      "org_id",
      "community_id",
      "is_active",
      "isActive",
      "views",
      "created_at",
      "updated_at",
      // internal values
      AUTHOR,
      APPROVER,
      ORG,
      COMMUNITY,
      REASON,
      CREATED,
      UPDATED,
      APPROVED_AT,
      "2026-06-02T01:00:00.000Z",
      "2026-06-05T01:00:00.000Z",
    ]) {
      expect(text).not.toContain(word);
    }
  });

  it("the item never holds a Date or an internal value, whatever the row carries", () => {
    for (const item of toPublicNotices(live, TODAY)) {
      for (const value of Object.values(item)) {
        expect(["string", "boolean"]).toContain(typeof value);
      }
    }
  });
});

describe("notices projection: order", () => {
  it("pin 54: pinned first with the later pin first, then publish date newest first", () => {
    expect(titles(live)).toEqual(LIVE_TITLES);
    expect(titles([...live].reverse())).toEqual(LIVE_TITLES);
  });

  it("pin 54: a pinned notice with an old date still sorts above a newer unpinned one", () => {
    const oldPinned = row({
      title: "Old pinned",
      publish_date: shift(TODAY, -100),
      pinned_at: new Date("2026-01-01T00:00:00.000Z"),
    });
    const newUnpinned = row({ title: "New unpinned", publish_date: TODAY });
    expect(titles([newUnpinned, oldPinned])).toEqual(["Old pinned", "New unpinned"]);
  });

  it("notices with the same date are ordered by id, so the answer is stable", () => {
    const a = row({ id: "00000000-0000-4000-8000-0000000000e1", title: "A" });
    const b = row({ id: "00000000-0000-4000-8000-0000000000e2", title: "B" });
    expect(titles([b, a])).toEqual(["A", "B"]);
    expect(titles([a, b])).toEqual(["A", "B"]);
  });
});

describe("notices projection: the allow-list", () => {
  it("pin 52: PUBLIC_NOTICE_COLUMNS equals the manifest's public columns for notices", () => {
    const publicColumns = Object.entries(manifest.dataClasses ?? {})
      .filter(([key, cls]) => key.startsWith("notices.") && cls === "public")
      .map(([key]) => key.replace("notices.", ""))
      .sort();
    expect([...PUBLIC_NOTICE_COLUMNS].sort()).toEqual(publicColumns);
    expect([...PUBLIC_NOTICE_COLUMNS].sort()).toEqual([
      "body_html",
      "category",
      "link",
      "priority",
      "publish_date",
      "title",
    ]);
  });

  it("pin 52: the structural columns are exactly the five named and none is a person field", () => {
    expect([...PUBLIC_NOTICE_STRUCTURAL_COLUMNS].sort()).toEqual([
      "approval_status",
      "expiry_date",
      "id",
      "is_active",
      "pinned_at",
    ]);
    for (const column of PUBLIC_NOTICE_STRUCTURAL_COLUMNS) {
      expect(["author_user_id", "approved_by", "reject_reason", "views"]).not.toContain(column);
    }
    expect([...PUBLIC_NOTICE_DERIVED]).toEqual(["id", "pinned"]);
  });

  it("no column of notices is restricted, so the minor in every excluded notice is the must-fail case", () => {
    const classes = Object.entries(manifest.dataClasses ?? {})
      .filter(([key]) => key.startsWith("notices."))
      .map(([, cls]) => cls);
    expect(classes).not.toContain("restricted");
  });
});
