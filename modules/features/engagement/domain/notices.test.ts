import { describe, expect, it } from "vitest";

import { todayInZone } from "./bulletins.js";
import {
  NOTICE_BULK_DELETE_MAX,
  NOTICE_CATEGORIES,
  NOTICE_EXPORT_MAX,
  NOTICE_HTML_MAX,
  NOTICE_LINK_MAX,
  NOTICE_PAGE_SIZE,
  NOTICE_PRIORITIES,
  NOTICE_RAW_HTML_MAX,
  NOTICE_REASON_MAX,
  NOTICE_STATUSES,
  NOTICE_TITLE_MAX,
  NOTICE_APPROVALS,
  cleanNoticeHtml,
  decideApprove,
  decideCreate,
  decideDuplicate,
  decideEdit,
  decidePin,
  decideReject,
  noticeStatus,
  validateDates,
  validateLink,
  validateReason,
  validateTitle,
  type NoticeApproval,
  type NoticeInput,
  type NoticeRecord,
  type NoticeStatusRow,
} from "./notices.js";
import { NoticesError } from "./notices-error.js";

// One fixed instant, injected everywhere. 12:00 on 10 June in Sydney, 19:00 on 9 June in Los Angeles.
const NOW = new Date("2026-06-10T02:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const LOS_ANGELES = "America/Los_Angeles";
const TODAY = todayInZone(NOW, SYDNEY);

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const YESTERDAY = shift(TODAY, -1);
const TOMORROW = shift(TODAY, 1);

const APPROVER = "00000000-0000-4000-8000-0000000000a1";
const MANAGER = "00000000-0000-4000-8000-0000000000a2";
const PREVIOUS_APPROVER = "00000000-0000-4000-8000-0000000000a3";

const LATER = new Date(NOW.getTime() + 3_600_000);
const EARLIER = new Date(NOW.getTime() - 86_400_000);
const VERSION = new Date("2026-06-09T00:00:00.000Z");

function codePoints(n: number, ch = "\u{1F600}"): string {
  return ch.repeat(n);
}

function status(overrides: Partial<NoticeStatusRow> = {}): NoticeStatusRow {
  return {
    approval: "approved",
    isActive: true,
    publishDate: TODAY,
    expiryDate: null,
    ...overrides,
  };
}

function record(overrides: Partial<NoticeRecord> = {}): NoticeRecord {
  return {
    title: "Parish picnic",
    html: "<p>Bring a plate.</p>",
    link: "https://example.org/picnic",
    category: "event",
    priority: "medium",
    publishDate: TODAY,
    expiryDate: shift(TODAY, 7),
    isActive: true,
    approval: "approved",
    approvedBy: PREVIOUS_APPROVER,
    approvedAt: EARLIER,
    rejectReason: null,
    pinnedAt: null,
    updatedAt: VERSION,
    ...overrides,
  };
}

function pending(overrides: Partial<NoticeRecord> = {}): NoticeRecord {
  return record({
    approval: "pending",
    approvedBy: null,
    approvedAt: null,
    rejectReason: null,
    ...overrides,
  });
}

function rejected(overrides: Partial<NoticeRecord> = {}): NoticeRecord {
  return record({
    approval: "rejected",
    approvedBy: null,
    approvedAt: null,
    rejectReason: "Please shorten it",
    ...overrides,
  });
}

/** The form's values for a record, so a test changes one field at a time. */
function inputOf(r: NoticeRecord, overrides: Partial<NoticeInput> = {}): NoticeInput {
  return {
    title: r.title,
    html: r.html,
    link: r.link,
    category: r.category,
    priority: r.priority,
    publishDate: r.publishDate,
    expiryDate: r.expiryDate,
    isActive: r.isActive,
    ...overrides,
  };
}

function refused(fn: () => unknown, code = "invalid_input"): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(NoticesError);
  expect((caught as NoticesError).code).toBe(code);
}

describe("constants", () => {
  it("holds the limits and lists the spec names", () => {
    expect(NOTICE_TITLE_MAX).toBe(30);
    expect(NOTICE_HTML_MAX).toBe(20_000);
    expect(NOTICE_RAW_HTML_MAX).toBe(60_000);
    expect(NOTICE_LINK_MAX).toBe(2_048);
    expect(NOTICE_REASON_MAX).toBe(500);
    expect(NOTICE_BULK_DELETE_MAX).toBe(100);
    expect(NOTICE_PAGE_SIZE).toBe(25);
    expect(NOTICE_EXPORT_MAX).toBe(5_000);
    expect(NOTICE_CATEGORIES).toEqual([
      "announcement",
      "ministry",
      "facility",
      "event",
      "general",
      "emergency",
    ]);
    expect(NOTICE_PRIORITIES).toEqual(["high", "medium", "low"]);
    expect(NOTICE_APPROVALS).toEqual(["pending", "approved", "rejected"]);
    expect(NOTICE_STATUSES).toEqual([
      "pending",
      "rejected",
      "scheduled",
      "live",
      "expired",
      "inactive",
    ]);
  });
});

describe("noticeStatus", () => {
  it("pin 15: Inactive beats Expired", () => {
    expect(noticeStatus(status({ isActive: false, expiryDate: YESTERDAY }), TODAY)).toBe(
      "inactive",
    );
  });

  it("pin 15: Inactive beats Scheduled, and Expired beats Scheduled", () => {
    expect(noticeStatus(status({ isActive: false, publishDate: TOMORROW }), TODAY)).toBe(
      "inactive",
    );
    // a publish date after the expiry date cannot be saved, but an old row must still read as Expired
    expect(noticeStatus(status({ publishDate: TOMORROW, expiryDate: YESTERDAY }), TODAY)).toBe(
      "expired",
    );
  });

  it("Pending beats everything", () => {
    expect(
      noticeStatus(
        status({
          approval: "pending",
          isActive: false,
          publishDate: TOMORROW,
          expiryDate: YESTERDAY,
        }),
        TODAY,
      ),
    ).toBe("pending");
  });

  it("Rejected beats Inactive, Expired and Scheduled", () => {
    expect(
      noticeStatus(
        status({
          approval: "rejected",
          isActive: false,
          publishDate: TOMORROW,
          expiryDate: YESTERDAY,
        }),
        TODAY,
      ),
    ).toBe("rejected");
  });

  it("pin 16: an expiry date equal to today is Live, the day before is Expired", () => {
    expect(noticeStatus(status({ expiryDate: TODAY }), TODAY)).toBe("live");
    expect(noticeStatus(status({ expiryDate: YESTERDAY }), TODAY)).toBe("expired");
    expect(noticeStatus(status({ expiryDate: TOMORROW }), TODAY)).toBe("live");
  });

  it("pin 16: a publish date equal to today is Live, the day after is Scheduled", () => {
    expect(noticeStatus(status({ publishDate: TODAY }), TODAY)).toBe("live");
    expect(noticeStatus(status({ publishDate: TOMORROW }), TODAY)).toBe("scheduled");
    expect(noticeStatus(status({ publishDate: YESTERDAY }), TODAY)).toBe("live");
  });

  it("Approved, active, no expiry is Live", () => {
    expect(noticeStatus(status(), TODAY)).toBe("live");
  });

  it("reads the same row differently on the two sides of the date line, from an explicit today", () => {
    const sydneyToday = todayInZone(NOW, SYDNEY);
    const losAngelesToday = todayInZone(NOW, LOS_ANGELES);
    expect(losAngelesToday).toBe(shift(sydneyToday, -1));
    const dated = status({ publishDate: sydneyToday });
    expect(noticeStatus(dated, sydneyToday)).toBe("live");
    expect(noticeStatus(dated, losAngelesToday)).toBe("scheduled");
  });
});

describe("validateTitle", () => {
  it("pin 22: 30 emoji are accepted and 31 are refused (code points, as the database counts)", () => {
    expect(validateTitle(codePoints(30))).toBe(codePoints(30));
    refused(() => validateTitle(codePoints(31)));
  });

  it("accepts 30 letters and refuses 31", () => {
    expect(validateTitle("a".repeat(30))).toBe("a".repeat(30));
    refused(() => validateTitle("a".repeat(31)));
  });

  it("trims, and counts after trimming", () => {
    expect(validateTitle("  Picnic  ")).toBe("Picnic");
    expect(validateTitle(` ${"a".repeat(30)} `)).toBe("a".repeat(30));
  });

  it("refuses an empty, whitespace-only or non-text title", () => {
    refused(() => validateTitle(""));
    refused(() => validateTitle("   \t\n "));
    refused(() => validateTitle(undefined));
    refused(() => validateTitle(null));
    refused(() => validateTitle(12));
  });
});

describe("validateLink", () => {
  it("accepts an https address and stores the canonical form", () => {
    expect(validateLink("https://example.org/a?b=1")).toBe("https://example.org/a?b=1");
    expect(validateLink("https://example.org")).toBe("https://example.org/");
    expect(validateLink("  https://example.org/x  ")).toBe("https://example.org/x");
    expect(validateLink("HTTPS://EXAMPLE.ORG/Path")).toBe("https://example.org/Path");
  });

  it("treats no link as none", () => {
    expect(validateLink(undefined)).toBeNull();
    expect(validateLink(null)).toBeNull();
    expect(validateLink("")).toBeNull();
    expect(validateLink("   ")).toBeNull();
  });

  it("pin 23: http, javascript and other schemes are refused", () => {
    refused(() => validateLink("http://example.org"));
    refused(() => validateLink("javascript:alert(1)"));
    refused(() => validateLink("ftp://example.org/x"));
    refused(() => validateLink("data:text/html,hi"));
    refused(() => validateLink("//example.org"));
    refused(() => validateLink("example.org"));
  });

  it("pin 23: an address with no host is refused", () => {
    refused(() => validateLink("https://"));
    refused(() => validateLink("https:///"));
  });

  it("pin 23: a user name or password in the address is refused", () => {
    refused(() => validateLink("https://user:pw@example.org"));
    refused(() => validateLink("https://user@example.org"));
    refused(() => validateLink("https://:pw@example.org"));
  });

  it("pin 23: whitespace or a control character inside the address is refused", () => {
    refused(() => validateLink("https://exa mple.org"));
    refused(() => validateLink("https://example.org/a\tb"));
    refused(() => validateLink("https://example.org/a\nb"));
    refused(() => validateLink("https://example.org/\u0000"));
    refused(() => validateLink("https://example.org/\u007f"));
    refused(() => validateLink("https://example.org/a\u00a0b"));
  });

  it("pin 23: 2,048 characters are accepted and 2,049 are refused, counted on the stored value", () => {
    const base = "https://example.org/";
    const ok = base + "a".repeat(NOTICE_LINK_MAX - base.length);
    expect(ok).toHaveLength(2_048);
    expect(validateLink(ok)).toBe(ok);
    refused(() => validateLink(ok + "a"));
  });

  it("refuses a value that is not text", () => {
    refused(() => validateLink(5));
    refused(() => validateLink({}));
  });
});

describe("validateReason", () => {
  it("turns an empty or missing reason into none and trims the rest", () => {
    expect(validateReason(undefined)).toBeNull();
    expect(validateReason(null)).toBeNull();
    expect(validateReason("")).toBeNull();
    expect(validateReason("   ")).toBeNull();
    expect(validateReason("  Too long  ")).toBe("Too long");
  });

  it("pin 28: 500 characters are accepted and 501 are refused", () => {
    expect(validateReason("r".repeat(500))).toBe("r".repeat(500));
    refused(() => validateReason("r".repeat(501)));
  });

  it("counts code points, as the database does", () => {
    expect(validateReason(codePoints(500))).toBe(codePoints(500));
    refused(() => validateReason(codePoints(501)));
  });

  it("refuses a value that is not text", () => {
    refused(() => validateReason(5));
  });
});

describe("validateDates", () => {
  it("accepts a publish date alone and an expiry on or after it", () => {
    expect(validateDates(TODAY, null)).toEqual({ publishDate: TODAY, expiryDate: null });
    expect(validateDates(TODAY, undefined)).toEqual({ publishDate: TODAY, expiryDate: null });
    expect(validateDates(TODAY, TODAY)).toEqual({ publishDate: TODAY, expiryDate: TODAY });
    expect(validateDates(TODAY, TOMORROW)).toEqual({ publishDate: TODAY, expiryDate: TOMORROW });
  });

  it("refuses an expiry before the publish date", () => {
    refused(() => validateDates(TODAY, YESTERDAY));
  });

  it("refuses a missing, malformed or impossible date", () => {
    refused(() => validateDates(null, null));
    refused(() => validateDates(undefined, null));
    refused(() => validateDates("2026-6-1", null));
    refused(() => validateDates("2026-02-30", null));
    refused(() => validateDates(TODAY, "2026-13-01"));
    refused(() => validateDates(TODAY, "tomorrow"));
    refused(() => validateDates(5, null));
  });
});

describe("cleanNoticeHtml", () => {
  it("pin 24: removes script, event handlers, links, images and frames", () => {
    expect(cleanNoticeHtml("<p>Hi</p><script>alert(1)</script>")).toBe("<p>Hi</p>");
    expect(cleanNoticeHtml('<p onclick="x()">Hi</p>')).toBe("<p>Hi</p>");
    expect(cleanNoticeHtml('<p>Hi <img src="x" onerror="alert(1)"></p>')).toBe("<p>Hi </p>");
    expect(cleanNoticeHtml('<p>See <a href="https://example.org">here</a></p>')).toBe(
      "<p>See here</p>",
    );
    expect(cleanNoticeHtml('<p>Hi</p><iframe src="https://example.org"></iframe>')).toBe(
      "<p>Hi</p>",
    );
  });

  it("turns b into strong and i into em, and keeps the allowed tags", () => {
    expect(cleanNoticeHtml("<p><b>Bold</b> and <i>italic</i></p>")).toBe(
      "<p><strong>Bold</strong> and <em>italic</em></p>",
    );
    expect(cleanNoticeHtml("<h1>A</h1><h4>B</h4><ul><li>c</li></ul><ol><li>d</li></ol>")).toBe(
      "<h1>A</h1><h4>B</h4><ul><li>c</li></ul><ol><li>d</li></ol>",
    );
  });

  it("refuses a description that is empty after sanitising", () => {
    refused(() => cleanNoticeHtml(""));
    refused(() => cleanNoticeHtml("<p></p>"));
    refused(() => cleanNoticeHtml("<p><br></p>"));
    refused(() => cleanNoticeHtml("<script>alert(1)</script>"));
    refused(() => cleanNoticeHtml("   "));
    refused(() => cleanNoticeHtml(undefined));
    refused(() => cleanNoticeHtml(4));
  });

  it("refuses 60,001 raw characters, even when little is left after sanitising", () => {
    refused(() => cleanNoticeHtml("a".repeat(NOTICE_RAW_HTML_MAX + 1)));
    refused(() => cleanNoticeHtml(`<p>Hi</p><script>${"a".repeat(NOTICE_RAW_HTML_MAX)}</script>`));
  });

  it("accepts exactly 20,000 sanitised characters and refuses 20,001", () => {
    const fill = NOTICE_HTML_MAX - "<p></p>".length;
    const exact = `<p>${"a".repeat(fill)}</p>`;
    expect(exact).toHaveLength(NOTICE_HTML_MAX);
    expect(cleanNoticeHtml(exact)).toBe(exact);
    refused(() => cleanNoticeHtml(`<p>${"a".repeat(fill + 1)}</p>`));
  });

  it("accepts a raw description of 60,000 characters that sanitises to a short one", () => {
    const raw = `<p>Hi</p><script>${"a".repeat(NOTICE_RAW_HTML_MAX - 40)}</script>`;
    expect(raw.length).toBeLessThanOrEqual(NOTICE_RAW_HTML_MAX);
    expect(cleanNoticeHtml(raw)).toBe("<p>Hi</p>");
  });
});

describe("decideCreate", () => {
  it("pin 17: an approver's notice is Approved at once, stamped with the approver and now", () => {
    expect(decideCreate({ canApprove: true, now: NOW, actorUserId: APPROVER })).toEqual({
      approval: "approved",
      approvedBy: APPROVER,
      approvedAt: NOW,
    });
  });

  it("pin 17: a non-approver's notice starts Pending with no stamp", () => {
    expect(decideCreate({ canApprove: false, now: NOW, actorUserId: MANAGER })).toEqual({
      approval: "pending",
      approvedBy: null,
      approvedAt: null,
    });
  });
});

describe("decideEdit", () => {
  const approver = { canApprove: true, now: NOW, actorUserId: APPROVER };
  const manager = { canApprove: false, now: NOW, actorUserId: MANAGER };

  const contentChanges: ReadonlyArray<
    readonly [string, (r: NoticeRecord) => Partial<NoticeInput>]
  > = [
    ["title", () => ({ title: "New title" })],
    ["description", () => ({ html: "<p>New text</p>" })],
    ["link", () => ({ link: "https://example.org/new" })],
    ["category", (r) => ({ category: r.category === "event" ? "ministry" : "event" })],
    ["priority", (r) => ({ priority: r.priority === "high" ? "low" : "high" })],
    ["publish date", () => ({ publishDate: YESTERDAY })],
    ["expiry date", () => ({ expiryDate: shift(TODAY, 30) })],
  ];

  describe("a non-approver", () => {
    it.each(contentChanges)(
      "pin 18: a change of the %s sends an Approved notice back to Pending and clears the stamp",
      (_name, change) => {
        const existing = record();
        expect(decideEdit(existing, inputOf(existing, change(existing)), manager)).toEqual({
          changed: true,
          approval: "pending",
          approvedBy: null,
          approvedAt: null,
          rejectReason: null,
        });
      },
    );

    it("pin 18: clearing the link or the expiry also counts as a content change", () => {
      const existing = record();
      expect(decideEdit(existing, inputOf(existing, { link: null }), manager)).toMatchObject({
        changed: true,
        approval: "pending",
      });
      expect(decideEdit(existing, inputOf(existing, { expiryDate: null }), manager)).toMatchObject({
        changed: true,
        approval: "pending",
      });
    });

    it("pin 19: an Active-only change on an Approved notice keeps it Approved with its stamp", () => {
      const existing = record();
      expect(decideEdit(existing, inputOf(existing, { isActive: false }), manager)).toEqual({
        changed: true,
        approval: "approved",
        approvedBy: PREVIOUS_APPROVER,
        approvedAt: EARLIER,
        rejectReason: null,
      });
      const off = record({ isActive: false });
      expect(decideEdit(off, inputOf(off, { isActive: true }), manager)).toMatchObject({
        changed: true,
        approval: "approved",
        approvedBy: PREVIOUS_APPROVER,
      });
    });

    it("pin 19: saving with nothing changed is not saved", () => {
      for (const existing of [record(), pending(), rejected()]) {
        expect(decideEdit(existing, inputOf(existing), manager)).toEqual({ changed: false });
      }
    });

    it("pin 20: a content edit of a Rejected notice returns it to Pending and clears the reason", () => {
      const existing = rejected();
      expect(decideEdit(existing, inputOf(existing, { title: "Shorter" }), manager)).toEqual({
        changed: true,
        approval: "pending",
        approvedBy: null,
        approvedAt: null,
        rejectReason: null,
      });
    });

    it("pin 20: an Active-only change leaves a Rejected notice Rejected with its reason", () => {
      const existing = rejected();
      expect(decideEdit(existing, inputOf(existing, { isActive: false }), manager)).toEqual({
        changed: true,
        approval: "rejected",
        approvedBy: null,
        approvedAt: null,
        rejectReason: "Please shorten it",
      });
    });

    it("a content edit of a Pending notice keeps it Pending", () => {
      const existing = pending();
      expect(decideEdit(existing, inputOf(existing, { html: "<p>More</p>" }), manager)).toEqual({
        changed: true,
        approval: "pending",
        approvedBy: null,
        approvedAt: null,
        rejectReason: null,
      });
    });

    it("an Active-only change on a Pending notice keeps it Pending", () => {
      const existing = pending();
      expect(decideEdit(existing, inputOf(existing, { isActive: false }), manager)).toMatchObject({
        changed: true,
        approval: "pending",
      });
    });
  });

  describe("an approver", () => {
    it.each(contentChanges)(
      "pin 21: a change of the %s keeps an Approved notice Approved and stamps the editor and now",
      (_name, change) => {
        const existing = record();
        expect(decideEdit(existing, inputOf(existing, change(existing)), approver)).toEqual({
          changed: true,
          approval: "approved",
          approvedBy: APPROVER,
          approvedAt: NOW,
          rejectReason: null,
        });
      },
    );

    it("an Active-only change does not touch the stamp (Active never changes approval)", () => {
      const existing = record();
      expect(decideEdit(existing, inputOf(existing, { isActive: false }), approver)).toEqual({
        changed: true,
        approval: "approved",
        approvedBy: PREVIOUS_APPROVER,
        approvedAt: EARLIER,
        rejectReason: null,
      });
    });

    it("a content edit of a Pending notice leaves it Pending until Approve is pressed", () => {
      const existing = pending();
      expect(decideEdit(existing, inputOf(existing, { title: "Edited" }), approver)).toEqual({
        changed: true,
        approval: "pending",
        approvedBy: null,
        approvedAt: null,
        rejectReason: null,
      });
    });

    it("a content edit of a Rejected notice leaves it Rejected, with its reason", () => {
      const existing = rejected();
      expect(decideEdit(existing, inputOf(existing, { title: "Edited" }), approver)).toEqual({
        changed: true,
        approval: "rejected",
        approvedBy: null,
        approvedAt: null,
        rejectReason: "Please shorten it",
      });
    });

    it("saving with nothing changed is not saved", () => {
      const existing = record();
      expect(decideEdit(existing, inputOf(existing), approver)).toEqual({ changed: false });
    });
  });
});

describe("decideApprove and decideReject", () => {
  const approver = { now: NOW, actorUserId: APPROVER };

  it("approves a Pending notice with the right version, stamping the approver and now", () => {
    expect(decideApprove(pending(), VERSION, approver)).toEqual({
      changed: true,
      approval: "approved",
      approvedBy: APPROVER,
      approvedAt: NOW,
      rejectReason: null,
    });
  });

  it("approving a Rejected notice approves it and clears the reason", () => {
    expect(decideApprove(rejected(), VERSION, approver)).toEqual({
      changed: true,
      approval: "approved",
      approvedBy: APPROVER,
      approvedAt: NOW,
      rejectReason: null,
    });
  });

  it("approving twice is a no-op that keeps the first stamp", () => {
    const first = decideApprove(pending(), VERSION, approver);
    expect(first.changed).toBe(true);
    const approved = record({ approvedBy: APPROVER, approvedAt: NOW });
    expect(
      decideApprove(approved, VERSION, { now: LATER, actorUserId: PREVIOUS_APPROVER }),
    ).toEqual({
      changed: false,
    });
  });

  it("refuses a stale version on approve and on reject, with the stale code", () => {
    const stale = new Date(VERSION.getTime() - 1);
    refused(() => decideApprove(pending(), stale, approver), "stale");
    refused(() => decideReject(pending(), stale, "No"), "stale");
    // a stale version is refused even when the approve would have been a no-op
    refused(() => decideApprove(record(), stale, approver), "stale");
    refused(() => decideApprove(pending(), new Date(VERSION.getTime() + 1), approver), "stale");
  });

  it("compares the version by instant, not by object", () => {
    expect(decideApprove(pending(), new Date(VERSION.getTime()), approver).changed).toBe(true);
  });

  it("rejects a Pending notice with a reason and no stamp", () => {
    expect(decideReject(pending(), VERSION, "Not suitable")).toEqual({
      changed: true,
      approval: "rejected",
      approvedBy: null,
      approvedAt: null,
      rejectReason: "Not suitable",
    });
  });

  it("rejecting an Approved notice clears the stamp", () => {
    expect(decideReject(record(), VERSION, "Withdrawn")).toEqual({
      changed: true,
      approval: "rejected",
      approvedBy: null,
      approvedAt: null,
      rejectReason: "Withdrawn",
    });
  });

  it("an empty reason becomes none, and a missing one too", () => {
    expect(decideReject(pending(), VERSION, "   ")).toMatchObject({ rejectReason: null });
    expect(decideReject(pending(), VERSION, undefined)).toMatchObject({
      rejectReason: null,
    });
    expect(decideReject(pending(), VERSION, null)).toMatchObject({ rejectReason: null });
  });

  it("pin 28: a reason of 500 characters is accepted and 501 is refused", () => {
    expect(decideReject(pending(), VERSION, "r".repeat(500))).toMatchObject({
      rejectReason: "r".repeat(500),
    });
    refused(() => decideReject(pending(), VERSION, "r".repeat(501)));
  });

  it("rejecting a Rejected notice again replaces the reason", () => {
    expect(decideReject(rejected(), VERSION, "Different reason")).toMatchObject({
      changed: true,
      approval: "rejected",
      rejectReason: "Different reason",
    });
  });
});

describe("decidePin", () => {
  it("stamps now on an unpinned notice", () => {
    expect(decidePin({ pinnedAt: null }, NOW)).toEqual({ pinnedAt: NOW });
  });

  it("keeps the first stamp when pinned twice", () => {
    expect(decidePin({ pinnedAt: EARLIER }, NOW)).toEqual({ pinnedAt: EARLIER });
  });
});

describe("decideDuplicate", () => {
  const manager = { now: NOW, actorUserId: MANAGER };
  const approver = { now: NOW, actorUserId: APPROVER };

  it("pin 26: the copy is inactive, unpinned, dated today, with no expiry, by the actor", () => {
    const source = record({
      isActive: true,
      pinnedAt: EARLIER,
      publishDate: shift(TODAY, -40),
      expiryDate: shift(TODAY, -30),
    });
    const copy = decideDuplicate(source, TODAY, true, approver);
    expect(copy).toMatchObject({
      title: "Parish picnic (Copy)",
      html: source.html,
      link: source.link,
      category: source.category,
      priority: source.priority,
      publishDate: TODAY,
      expiryDate: null,
      isActive: false,
      pinnedAt: null,
      authorUserId: APPROVER,
    });
  });

  it("pin 26: the copy is inactive even when the source is inactive or active", () => {
    expect(decideDuplicate(record({ isActive: false }), TODAY, true, approver).isActive).toBe(
      false,
    );
    expect(decideDuplicate(record({ isActive: true }), TODAY, false, manager).isActive).toBe(false);
  });

  it("pin 26: cuts a 30-character title to 23 plus ' (Copy)' so it fits", () => {
    const copy = decideDuplicate(record({ title: "a".repeat(30) }), TODAY, true, approver);
    expect(copy.title).toBe(`${"a".repeat(23)} (Copy)`);
    expect(Array.from(copy.title)).toHaveLength(30);
  });

  it("pin 26: cuts on code points, so an emoji title is never split", () => {
    const copy = decideDuplicate(record({ title: codePoints(30) }), TODAY, true, approver);
    expect(copy.title).toBe(`${codePoints(23)} (Copy)`);
    expect(Array.from(copy.title)).toHaveLength(30);
  });

  it("does not change a short title except for the suffix", () => {
    expect(decideDuplicate(record({ title: "Hi" }), TODAY, true, approver).title).toBe("Hi (Copy)");
  });

  it("pin 100: an Approved source copied by an approver is Approved, stamped with the actor", () => {
    expect(decideDuplicate(record(), TODAY, true, approver)).toMatchObject({
      approval: "approved",
      approvedBy: APPROVER,
      approvedAt: NOW,
      rejectReason: null,
    });
  });

  it("pin 100: an Approved source copied by a manage-only actor is Pending", () => {
    expect(decideDuplicate(record(), TODAY, false, manager)).toMatchObject({
      approval: "pending",
      approvedBy: null,
      approvedAt: null,
      rejectReason: null,
    });
  });

  it("pin 100: a Pending source gives a Pending copy to an approver and to a manage-only actor", () => {
    for (const [canApprove, actor] of [
      [true, approver],
      [false, manager],
    ] as const) {
      expect(decideDuplicate(pending(), TODAY, canApprove, actor)).toMatchObject({
        approval: "pending",
        approvedBy: null,
        approvedAt: null,
        rejectReason: null,
      });
    }
  });

  it("pin 100: a Rejected source gives a Pending copy with no reason and no stamp, for every caller", () => {
    for (const [canApprove, actor] of [
      [true, approver],
      [false, manager],
    ] as const) {
      expect(decideDuplicate(rejected(), TODAY, canApprove, actor)).toMatchObject({
        approval: "pending",
        approvedBy: null,
        approvedAt: null,
        rejectReason: null,
      });
    }
  });

  it("never lets the copy carry a pin, a view count, an id or the source's author", () => {
    const copy = decideDuplicate(record({ pinnedAt: EARLIER }), TODAY, true, approver);
    expect(Object.keys(copy).sort()).toEqual(
      [
        "approval",
        "approvedAt",
        "approvedBy",
        "authorUserId",
        "category",
        "expiryDate",
        "html",
        "isActive",
        "link",
        "pinnedAt",
        "priority",
        "publishDate",
        "rejectReason",
        "title",
      ].sort(),
    );
  });
});

describe("types", () => {
  it("lists exactly the three approval states", () => {
    const all: NoticeApproval[] = ["pending", "approved", "rejected"];
    expect(all).toEqual([...NOTICE_APPROVALS]);
  });
});
