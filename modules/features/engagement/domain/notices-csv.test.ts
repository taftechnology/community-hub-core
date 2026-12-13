import { describe, expect, it } from "vitest";

import { NOTICE_CSV_HEADER, noticesCsv, type NoticeCsvRow } from "./notices-csv.js";

const AUTHOR_ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER_ID = "00000000-0000-4000-8000-0000000000a2";

const names = new Map<string, string>([[AUTHOR_ID, "Pat Example"]]);

function row(overrides: Partial<NoticeCsvRow> = {}): NoticeCsvRow {
  return {
    title: "Parish picnic",
    category: "event",
    priority: "high",
    status: "live",
    approval: "approved",
    isActive: true,
    pinned: false,
    authorUserId: AUTHOR_ID,
    publishDate: "2026-03-01",
    expiryDate: "2026-03-14",
    views: 3,
    link: "https://example.org/picnic",
    ...overrides,
  };
}

const HEADER_LINE =
  '"Title","Category","Priority","Status","Approval","Active","Pinned","Author","Publish date","Expiry date","Views","Link"\n';

describe("noticesCsv", () => {
  it("writes the header with Views after Expiry date, then the cells, every cell in double quotes", () => {
    expect(NOTICE_CSV_HEADER).toEqual([
      "Title",
      "Category",
      "Priority",
      "Status",
      "Approval",
      "Active",
      "Pinned",
      "Author",
      "Publish date",
      "Expiry date",
      "Views",
      "Link",
    ]);
    expect(noticesCsv([row()], names)).toBe(
      HEADER_LINE +
        '"Parish picnic","Event","High","Live","Approved","Yes","No","Pat Example","2026-03-01","2026-03-14","3","https://example.org/picnic"\n',
    );
  });

  it("writes only the header for no rows", () => {
    expect(noticesCsv([], names)).toBe(HEADER_LINE);
  });

  it("pin 98: the Views column carries each notice's real count, after Expiry date", () => {
    const out = noticesCsv([row({ views: 3 }), row({ title: "Other", views: 0 })], names);
    const lines = out.split("\n");
    const header = lines[0] ?? "";
    expect(header).toContain('"Expiry date","Views","Link"');
    expect(lines[1]).toContain('"2026-03-14","3","https://example.org/picnic"');
    expect(lines[2]).toContain('"2026-03-14","0","https://example.org/picnic"');
  });

  it("writes dates as plain YYYY-MM-DD and an empty expiry as No expiry", () => {
    const out = noticesCsv([row({ expiryDate: null })], names);
    expect(out).toContain('"2026-03-01","No expiry","3"');
    expect(out).not.toContain("T00:00");
  });

  it("writes an empty cell for no link, Yes and No for the switches, and a label for each value", () => {
    const out = noticesCsv(
      [
        row({
          link: null,
          isActive: false,
          pinned: true,
          category: "announcement",
          priority: "low",
          status: "scheduled",
          approval: "pending",
        }),
      ],
      names,
    );
    expect(out).toContain(
      '"Parish picnic","Announcement","Low","Scheduled","Pending","No","Yes","Pat Example","2026-03-01","2026-03-14","3",""\n',
    );
  });

  it("reads Unknown for an author with no name", () => {
    const out = noticesCsv([row({ authorUserId: OTHER_ID })], names);
    expect(out).toContain('"Unknown"');
    expect(out).not.toContain(OTHER_ID);
  });

  it("pin 27: cells that start with a formula character are neutralised, quotes are doubled", () => {
    const titles = ["=SUM(A1)", "+1", "-1", "@x", "\tx", "\uff1dSUM(A1)"];
    const lines = noticesCsv(
      titles.map((title) => row({ title })),
      names,
    ).split("\n");
    titles.forEach((title, i) => {
      expect(lines[i + 1]?.startsWith(`"'${title}"`)).toBe(true);
    });
    expect(lines[1]?.startsWith(`"'=SUM(A1)","Event"`)).toBe(true);

    const quoted = noticesCsv([row({ title: 'Say "hi"' })], names);
    expect(quoted).toContain('"Say ""hi"""');
  });

  it("neutralises a formula in an author name or a link as well", () => {
    const out = noticesCsv(
      [row({ link: "=HYPERLINK(1)" }), row({ authorUserId: OTHER_ID })],
      new Map([[OTHER_ID, "@cmd"]]),
    );
    expect(out).toContain(`"'=HYPERLINK(1)"`);
    expect(out).toContain(`"'@cmd"`);
  });

  it("does not export the reject reason or any id", () => {
    const withExtras = { ...row(), rejectReason: "REASON-" + "SENTINEL", id: "ID-" + "SENTINEL" };
    const out = noticesCsv([withExtras], names);
    expect(out).not.toContain("REASON-SENTINEL");
    expect(out).not.toContain("ID-SENTINEL");
    expect(out).not.toContain(AUTHOR_ID);
    expect(out.split("\n")[0]?.toLowerCase()).not.toContain("reason");
  });
});
