import { describe, expect, it } from "vitest";

import manifest from "../module.manifest.js";
import {
  PUBLIC_BULLETIN_COLUMNS,
  PUBLIC_BULLETIN_STRUCTURAL_COLUMNS,
  toPublicBulletins,
  type BulletinSourceRow,
} from "./bulletins-projection.js";

const BASE_URL = "https://files.example.test";
const KEY_A = "p/11111111-1111-4111-8111-111111111111.pdf";
const KEY_B = "p/22222222-2222-4222-8222-222222222222.pdf";

function row(over: Partial<BulletinSourceRow> & Record<string, unknown>): BulletinSourceRow {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    title: "Weekly bulletin",
    kind: "pdf",
    body_html: null,
    status: "published",
    publish_date: "2026-06-07",
    published_at: new Date("2026-06-06T22:00:00.000Z"),
    public_object_key: KEY_A,
    ...over,
  } as BulletinSourceRow;
}

// The draft, scheduled and archived rows keep a published time and a copy key, as a bulletin that
// was published and then withdrawn would, so only the status filter keeps them out.
// Every row also carries restricted fields a spread would leak.
const restricted = {
  views: 41,
  downloads: 7,
  author_user_id: "00000000-0000-4000-8000-0000000000aa",
  file_id: "00000000-0000-4000-8000-0000000000bb",
  org_id: "00000000-0000-4000-8000-0000000000cc",
  community_id: "00000000-0000-4000-8000-0000000000dd",
  publish_at: new Date("2026-06-20T00:00:00.000Z"),
};

const fixture = [
  row({ ...restricted, id: "00000000-0000-4000-8000-000000000001", title: "Bulletin 7 June" }),
  row({
    ...restricted,
    id: "00000000-0000-4000-8000-000000000002",
    kind: "text",
    title: "Notices",
    body_html: "<p>Parish picnic</p>",
    public_object_key: null,
    publish_date: "2026-06-14",
    published_at: new Date("2026-06-13T22:00:00.000Z"),
  }),
  row({
    ...restricted,
    id: "00000000-0000-4000-8000-000000000003",
    status: "draft",
    title: "Baptism of Ava Testchild, 4",
  }),
  row({
    ...restricted,
    id: "00000000-0000-4000-8000-000000000004",
    status: "scheduled",
    title: "Baptism of Ava Testchild, 4 (scheduled)",
  }),
  row({
    ...restricted,
    id: "00000000-0000-4000-8000-000000000005",
    status: "archived",
    title: "Old bulletin",
  }),
];

describe("bulletins projection (spec setting 9)", () => {
  it("returns exactly the published items, newest first, with only the allow-listed keys", () => {
    const out = toPublicBulletins(fixture, BASE_URL);
    expect(out.map((i) => i.title)).toEqual(["Notices", "Bulletin 7 June"]);
    expect(Object.keys(out[0]!).sort()).toEqual([
      "date",
      "html",
      "id",
      "kind",
      "publishedAt",
      "title",
    ]);
    expect(Object.keys(out[1]!).sort()).toEqual([
      "date",
      "id",
      "kind",
      "pdfUrl",
      "publishedAt",
      "title",
    ]);
    expect(out[1]).toEqual({
      id: "00000000-0000-4000-8000-000000000001",
      title: "Bulletin 7 June",
      date: "2026-06-07",
      publishedAt: "2026-06-06T22:00:00.000Z",
      kind: "pdf",
      pdfUrl: `${BASE_URL}/${KEY_A}`,
    });
  });

  it("never shows a draft, a scheduled or an archived bulletin, nor a minor's name, nor counts or author", () => {
    const text = JSON.stringify(toPublicBulletins(fixture, BASE_URL));
    expect(text).not.toContain("Ava");
    expect(text).not.toContain("Testchild");
    for (const word of [
      "views",
      "downloads",
      "author",
      "file_id",
      "org_id",
      "community_id",
      "publish_at",
      restricted.author_user_id,
    ]) {
      expect(text).not.toContain(word);
    }
  });

  it("orders by publish date, then published time, newest first", () => {
    const a = row({
      id: "00000000-0000-4000-8000-0000000000a1",
      title: "A",
      publish_date: "2026-06-07",
      published_at: new Date("2026-06-07T01:00:00Z"),
    });
    const b = row({
      id: "00000000-0000-4000-8000-0000000000a2",
      title: "B",
      publish_date: "2026-06-07",
      published_at: new Date("2026-06-07T05:00:00Z"),
      public_object_key: KEY_B,
    });
    const c = row({
      id: "00000000-0000-4000-8000-0000000000a3",
      title: "C",
      publish_date: "2026-06-01",
      published_at: new Date("2026-06-09T05:00:00Z"),
    });
    expect(toPublicBulletins([a, c, b], BASE_URL).map((i) => i.title)).toEqual(["B", "A", "C"]);
  });

  it("skips a published PDF with no public copy, and trims a trailing slash from the base URL", () => {
    expect(toPublicBulletins([row({ public_object_key: null })], BASE_URL)).toEqual([]);
    expect(toPublicBulletins([row({})], `${BASE_URL}/`)[0]).toMatchObject({
      pdfUrl: `${BASE_URL}/${KEY_A}`,
    });
  });

  it("derives its allow-list from the manifest: only public columns, and only structural extras", () => {
    const publicColumns = Object.entries(manifest.dataClasses ?? {})
      .filter(([key, cls]) => key.startsWith("bulletins.") && cls === "public")
      .map(([key]) => key.replace("bulletins.", ""))
      .sort();
    expect([...PUBLIC_BULLETIN_COLUMNS].sort()).toEqual(publicColumns);
    expect([...PUBLIC_BULLETIN_STRUCTURAL_COLUMNS].sort()).toEqual([
      "id",
      "kind",
      "public_object_key",
      "status",
    ]);
    for (const column of PUBLIC_BULLETIN_STRUCTURAL_COLUMNS) {
      expect(["views", "downloads", "author_user_id", "file_id"]).not.toContain(column);
    }
  });
});
