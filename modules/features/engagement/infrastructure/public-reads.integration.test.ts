import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";

import {
  PUBLIC_BULLETIN_COLUMNS,
  PUBLIC_BULLETIN_STRUCTURAL_COLUMNS,
  PUBLIC_EVENT_COLUMNS,
  PUBLIC_EVENT_STRUCTURAL_COLUMNS,
  PUBLIC_NOTICE_COLUMNS,
  PUBLIC_NOTICE_STRUCTURAL_COLUMNS,
  listCurrentNoticesIn,
  listPublishedBulletinsIn,
  listPublishedEventsIn,
  readPublishedServiceTimesIn,
} from "../public/index.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";

// Task 6 of the mobile compatibility router plan: the public reads, over a real database.
// Everything here is synthetic.

const NOW = new Date("2026-12-14T02:00:00Z"); // 13:00 on 14 December 2026 in Sydney
const ZONE = "Australia/Sydney";
const BASE = "https://files.example.test";

const runtime = loadRuntime();
const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
const app = createPlaintextAppSql(roleUrl(runtime, "app"));
const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));

type Scope = { orgId: string; communityId: string };
const scopes: Scope[] = [];

beforeAll(async () => {
  await applyProductMigrations(direct);
});
afterAll(async () => {
  for (const scope of scopes) {
    await cleanScope(direct, scope).catch(() => undefined);
  }
  await app.end({ timeout: 1 });
  await platform.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

async function scope(): Promise<Scope> {
  const made = await createScope(platform);
  scopes.push(made);
  return made;
}

const read = <T>(
  s: Scope,
  run: (tx: Parameters<Parameters<typeof withAppTransaction>[2]>[0]) => Promise<T>,
) =>
  withRequest({ requestId: newId() }, () => withAppTransaction(app, s, run as never)) as Promise<T>;

async function event(
  s: Scope,
  over: {
    title: string;
    start: string;
    end?: string;
    time?: string | null;
    status?: "published" | "draft";
    publishAt?: Date | null;
    rsvp?: boolean;
  },
): Promise<string> {
  const id = newId();
  const status = over.status ?? "published";
  await direct`
    insert into app.events (org_id, community_id, id, title, description, categories, start_date, start_time, end_date,
                            location_type, address, require_rsvp, status, publish_at, author_user_id, created_at, updated_at)
    values (${s.orgId}::uuid, ${s.communityId}::uuid, ${id}::uuid, ${over.title}, 'About it', ${["general"]}::text[],
            ${over.start}::date, ${over.time ?? null}::time, ${over.end ?? over.start}::date,
            'physical', '1 Church St', ${over.rsvp ?? true}, ${status},
            ${status === "published" ? (over.publishAt ?? new Date("2026-12-01T00:00:00Z")).toISOString() : null}::timestamptz,
            ${newId()}::uuid, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
  `;
  return id;
}

async function bulletin(
  s: Scope,
  over: { title: string; date: string; status?: string; key?: string | null },
): Promise<string> {
  const id = newId();
  const status = over.status ?? "published";
  await direct`
    insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at, published_at,
                               public_object_key, author_user_id, created_at, updated_at)
    values (${s.orgId}::uuid, ${s.communityId}::uuid, ${id}::uuid, ${over.title}, ${over.key === undefined ? "text" : "pdf"},
            ${over.key === undefined ? "<p>Readings</p>" : null}, ${status}, ${over.date}::date, null,
            ${status === "published" ? new Date(`${over.date}T00:00:00Z`).toISOString() : null}::timestamptz,
            ${over.key ?? null}, ${newId()}::uuid, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
  `;
  return id;
}

async function notice(
  s: Scope,
  over: {
    title: string;
    date: string;
    pinned?: boolean;
    approved?: boolean;
    active?: boolean;
    expiry?: string | null;
  },
): Promise<string> {
  const id = newId();
  const approved = over.approved ?? true;
  await direct`
    insert into app.notices (org_id, community_id, id, title, body_html, link, category, priority, publish_date, expiry_date,
                             is_active, approval_status, approved_by, approved_at, pinned_at, author_user_id, created_at, updated_at)
    values (${s.orgId}::uuid, ${s.communityId}::uuid, ${id}::uuid, ${over.title}, '<p>Body</p>', null, 'announcement', 'medium',
            ${over.date}::date, ${over.expiry ?? null}::date, ${over.active ?? true}, ${approved ? "approved" : "pending"},
            ${approved ? newId() : null}::uuid, ${approved ? NOW.toISOString() : null}::timestamptz, ${over.pinned === true ? NOW.toISOString() : null}::timestamptz,
            ${newId()}::uuid, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
  `;
  return id;
}

describe("public reads, real database", { timeout: 120_000 }, () => {
  it("lists published events from today, soonest first, and no draft, past or other community's", async () => {
    const s = await scope();
    const other = await scope();
    const later = await event(s, { title: "Later", start: "2026-12-30", time: "10:00" });
    const sooner = await event(s, { title: "Sooner", start: "2026-12-20", time: "09:00" });
    const ongoing = await event(s, { title: "Ongoing", start: "2026-12-10", end: "2026-12-15" });
    await event(s, { title: "Past", start: "2026-12-01" });
    await event(s, { title: "Draft", start: "2026-12-25", status: "draft" });
    await event(s, {
      title: "Not yet",
      start: "2026-12-26",
      publishAt: new Date("2027-01-01T00:00:00Z"),
    });
    await event(other, { title: "Elsewhere", start: "2026-12-22" });
    const result = await read(s, (tx) =>
      listPublishedEventsIn(tx, s, { now: NOW, timeZone: ZONE }),
    );
    expect(result.today).toBe("2026-12-14");
    expect(result.items.map((e) => e.id)).toEqual([ongoing, sooner, later]);
    expect(result.items[1]).toMatchObject({
      title: "Sooner",
      startDate: "2026-12-20",
      startTime: "09:00",
      requireRsvp: true,
      address: "1 Church St",
    });
  });

  it("lists the latest published bulletins, newest first, at most the limit, with a pdf's public address", async () => {
    const s = await scope();
    const other = await scope();
    const ids: string[] = [];
    for (let day = 1; day <= 5; day += 1) {
      ids.push(await bulletin(s, { title: `B${day}`, date: `2026-12-0${day}` }));
    }
    const pdf = await bulletin(s, { title: "Pdf", date: "2026-12-10", key: "pub/abc.pdf" });
    await bulletin(s, { title: "Draft", date: "2026-12-11", status: "draft" });
    await bulletin(s, { title: "Scheduled", date: "2026-12-12", status: "scheduled" });
    await bulletin(s, { title: "Archived", date: "2026-12-13", status: "archived" });
    await bulletin(other, { title: "Elsewhere", date: "2026-12-14" });
    const all = await read(s, (tx) =>
      listPublishedBulletinsIn(tx, s, { publicBaseUrl: BASE, limit: 20 }),
    );
    expect(all.map((b) => b.id)).toEqual([pdf, ...ids.slice().reverse()]);
    expect(all[0]).toMatchObject({ kind: "pdf", pdfUrl: `${BASE}/pub/abc.pdf` });
    const limited = await read(s, (tx) =>
      listPublishedBulletinsIn(tx, s, { publicBaseUrl: BASE, limit: 3 }),
    );
    expect(limited).toHaveLength(3);
  });

  it("lists current notices, pinned first and then newest, and no pending, inactive, expired or other community's", async () => {
    const s = await scope();
    const other = await scope();
    const old = await notice(s, { title: "Old", date: "2026-12-01" });
    const fresh = await notice(s, { title: "Fresh", date: "2026-12-12" });
    const pinned = await notice(s, { title: "Pinned", date: "2026-12-02", pinned: true });
    await notice(s, { title: "Pending", date: "2026-12-12", approved: false });
    await notice(s, { title: "Off", date: "2026-12-12", active: false });
    await notice(s, { title: "Expired", date: "2026-12-01", expiry: "2026-12-10" });
    await notice(s, { title: "Future", date: "2026-12-20" });
    await notice(other, { title: "Elsewhere", date: "2026-12-12" });
    const items = await read(s, (tx) => listCurrentNoticesIn(tx, s, { now: NOW, timeZone: ZONE }));
    expect(items.map((n) => n.id)).toEqual([pinned, fresh, old]);
    expect(items[0]).toMatchObject({ pinned: true, category: "announcement", priority: "medium" });
  });

  it("reads the Mass Times HTML, and nothing for a community that has none", async () => {
    const s = await scope();
    const empty = await scope();
    await direct`
      insert into app.service_times (org_id, community_id, content_html, version, created_at, updated_at)
      values (${s.orgId}::uuid, ${s.communityId}::uuid, '<p>Sunday 9am</p>', 1, ${NOW.toISOString()}::timestamptz, ${NOW.toISOString()}::timestamptz)
    `;
    expect(await read(s, (tx) => readPublishedServiceTimesIn(tx))).toBe("<p>Sunday 9am</p>");
    expect(await read(empty, (tx) => readPublishedServiceTimesIn(tx))).toBe("");
  });

  describe("only public columns are selected", () => {
    /** Runs a read with a transaction that records the SQL text of every statement. */
    async function statements<T>(
      s: Scope,
      run: (tx: never) => Promise<T>,
    ): Promise<{ result: T; sql: string[] }> {
      const sql: string[] = [];
      const result = await withRequest({ requestId: newId() }, () =>
        withAppTransaction(app, s, async (tx) => {
          const spy = new Proxy(tx as unknown as (...a: unknown[]) => unknown, {
            apply(target, thisArg, args) {
              const first = args[0] as TemplateStringsArray | undefined;
              if (first !== undefined && "raw" in first) {
                sql.push(first.join("?"));
              }
              return Reflect.apply(target, thisArg, args);
            },
          });
          return run(spy as never);
        }),
      );
      return { result: result as T, sql };
    }

    /** The names in a statement's select list: an alias, else the plain column. */
    function selected(statement: string): string[] {
      const list = /select([\s\S]*?)\sfrom\s/i.exec(statement)?.[1] ?? "";
      const parts: string[] = [];
      let depth = 0;
      let current = "";
      for (const char of list) {
        if (char === "(") depth += 1;
        if (char === ")") depth -= 1;
        if (char === "," && depth === 0) {
          parts.push(current);
          current = "";
        } else {
          current += char;
        }
      }
      parts.push(current);
      return parts
        .map((part) => part.trim())
        .filter((part) => part !== "")
        .map((part) => {
          const alias = /\sas\s+([a-z_]+)\s*$/i.exec(part)?.[1];
          return alias ?? part;
        });
    }

    it("events", async () => {
      const s = await scope();
      const { sql } = await statements(s, (tx) =>
        listPublishedEventsIn(tx, s, { now: NOW, timeZone: ZONE }),
      );
      const columns = selected(sql[0] ?? "");
      expect(columns.length).toBeGreaterThan(10);
      const allowed = new Set<string>([
        ...PUBLIC_EVENT_COLUMNS,
        ...PUBLIC_EVENT_STRUCTURAL_COLUMNS,
      ]);
      expect(columns.filter((c) => !allowed.has(c))).toEqual([]);
    });

    it("bulletins", async () => {
      const s = await scope();
      const { sql } = await statements(s, (tx) =>
        listPublishedBulletinsIn(tx, s, { publicBaseUrl: BASE, limit: 20 }),
      );
      const columns = selected(sql[0] ?? "");
      expect(columns.length).toBeGreaterThan(4);
      const allowed = new Set<string>([
        ...PUBLIC_BULLETIN_COLUMNS,
        ...PUBLIC_BULLETIN_STRUCTURAL_COLUMNS,
      ]);
      expect(columns.filter((c) => !allowed.has(c))).toEqual([]);
    });

    it("notices", async () => {
      const s = await scope();
      const { sql } = await statements(s, (tx) =>
        listCurrentNoticesIn(tx, s, { now: NOW, timeZone: ZONE }),
      );
      const columns = selected(sql[0] ?? "");
      expect(columns.length).toBeGreaterThan(6);
      const allowed = new Set<string>([
        ...PUBLIC_NOTICE_COLUMNS,
        ...PUBLIC_NOTICE_STRUCTURAL_COLUMNS,
      ]);
      expect(columns.filter((c) => !allowed.has(c))).toEqual([]);
    });
  });
});
