import { randomUUID } from "node:crypto";
import type { Sql } from "postgres";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import {
  NOTICE_BULK_DELETE_MAX,
  NOTICE_CATEGORIES,
  NOTICE_EXPORT_MAX,
  NOTICE_PAGE_SIZE,
  NOTICE_STATUSES,
  noticeStatus,
  todayInZone,
  type NoticeApproval,
  type NoticeCategory,
  type NoticePriority,
  type NoticeStatus,
} from "../domain/notices.js";
import { NoticesError } from "../domain/notices-error.js";
import { cleanScope, createScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import {
  createNoticesRepository,
  type CreateNoticeInput,
  type NoticeDeleteHooks,
  type NoticeDetail,
  type NoticesLogEvent,
  type NoticesRepository,
  type NoticeWriteHooks,
} from "./notices.js";
import { recordNoticeUsage } from "./notices-usage.js";
import * as engagementPublic from "../public/index.js";

// One fixed instant, injected everywhere. 12:00 on 10 June in Sydney, 19:00 on 9 June in Los Angeles.
const T0 = new Date("2026-06-10T02:00:00.000Z");
const SYDNEY = "Australia/Sydney";
const LOS_ANGELES = "America/Los_Angeles";
const TODAY = todayInZone(T0, SYDNEY);

function shift(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const YESTERDAY = shift(TODAY, -1);
const TOMORROW = shift(TODAY, 1);
const LOS_ANGELES_TODAY = todayInZone(T0, LOS_ANGELES);

const MANAGER_ID = randomUUID();
const APPROVER_ID = randomUUID();
const OTHER_APPROVER_ID = randomUUID();
const manager = { userId: MANAGER_ID, canApprove: false };
const approver = { userId: APPROVER_ID, canApprove: true };
const both = { userId: OTHER_APPROVER_ID, canApprove: true };

type Scope = { orgId: string; communityId: string };

let platform: ReturnType<typeof createPlaintextPlatformSql>;
let app: ReturnType<typeof createPlaintextAppSql>;
let direct: ReturnType<typeof createPlaintextDirectSql>;
let probe: ReturnType<typeof createPlaintextDirectSql>;
let a1: Scope;
let a2: Scope;
let b1: Scope;
let clock: Date;
let logs: NoticesLogEvent[];
let repo: NoticesRepository;

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

function build(sql: Sql): NoticesRepository {
  return createNoticesRepository({
    sql,
    now: () => clock,
    logger: { log: (event) => logs.push(event) },
  });
}

beforeEach(async () => {
  const runtime = loadRuntime();
  platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  app = createPlaintextAppSql(roleUrl(runtime, "app"));
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  probe = createPlaintextDirectSql(runtime.productOnlyUrl);
  a1 = await createScope(platform);
  b1 = await createScope(platform);
  const secondId = newId();
  await platform`
    insert into platform.communities (id, organisation_id, slug, region)
    values (${secondId}, ${a1.orgId}, ${`scope-${secondId}`}, 'au')
  `;
  a2 = { orgId: a1.orgId, communityId: secondId };
  clock = new Date(T0);
  logs = [];
  repo = build(app);
});

afterEach(async () => {
  try {
    await direct`delete from app.notices where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])`;
    await cleanScope(direct, a1);
    await cleanScope(direct, b1);
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
    await probe.end({ timeout: 1 });
  }
});

function tick(ms = 60_000): Date {
  clock = new Date(clock.getTime() + ms);
  return clock;
}

function inRequest<T>(fn: () => Promise<T>): Promise<T> {
  return withRequest({ requestId: newId() }, fn);
}

function fields(over: Partial<CreateNoticeInput> = {}): CreateNoticeInput {
  return {
    title: "Parish picnic",
    html: "<p>Bring a plate.</p>",
    link: null,
    category: "general",
    priority: "medium",
    publishDate: TODAY,
    expiryDate: null,
    isActive: true,
    timeZone: SYDNEY,
    ...over,
  };
}

interface Seed {
  title?: string;
  html?: string;
  link?: string | null;
  category?: NoticeCategory;
  priority?: NoticePriority;
  publishDate?: string;
  expiryDate?: string | null;
  isActive?: boolean;
  approval?: NoticeApproval;
  approvedBy?: string;
  rejectReason?: string | null;
  pinnedAt?: Date | null;
  authorUserId?: string;
  createdAt?: Date;
  views?: number;
  updatedAt?: Date;
}

/** A row exactly as given, written through the app role under the scope. */
async function seed(scope: Scope, o: Seed = {}): Promise<string> {
  const id = newId();
  const approval = o.approval ?? "approved";
  const approvedBy = approval === "approved" ? (o.approvedBy ?? APPROVER_ID) : null;
  const createdAt = o.createdAt ?? clock;
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.notices (
        org_id, community_id, id, title, body_html, link, category, priority, publish_date,
        expiry_date, is_active, approval_status, approved_by, approved_at, reject_reason,
        pinned_at, author_user_id, created_at, views, updated_at
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid, ${o.title ?? "Seeded"},
        ${o.html ?? "<p>Seeded text.</p>"}, ${o.link ?? null}, ${o.category ?? "general"},
        ${o.priority ?? "medium"}, ${o.publishDate ?? TODAY}::date,
        ${o.expiryDate ?? null}::date, ${o.isActive ?? true}, ${approval},
        ${approvedBy}::uuid, ${approvedBy === null ? null : createdAt},
        ${approval === "rejected" ? (o.rejectReason ?? null) : null}, ${o.pinnedAt ?? null},
        ${o.authorUserId ?? MANAGER_ID}::uuid, ${createdAt}, ${o.views ?? 0},
        ${o.updatedAt ?? createdAt}
      )
    `;
  });
  return id;
}

/** A live notice written on the RLS-bypassing connection under any organisation and community. */
async function plant(orgId: string, communityId: string, title: string): Promise<string> {
  const id = newId();
  await direct`
    insert into app.notices (
      org_id, community_id, id, title, body_html, category, priority, publish_date, is_active,
      approval_status, approved_by, approved_at, author_user_id, created_at, views, updated_at
    ) values (
      ${orgId}::uuid, ${communityId}::uuid, ${id}::uuid, ${title}, '<p>Planted.</p>', 'general',
      'medium', ${TODAY}::date, true, 'approved', ${APPROVER_ID}::uuid, ${clock},
      ${MANAGER_ID}::uuid, ${clock}, 0, ${clock}
    )
  `;
  return id;
}

async function seedMany(scope: Scope, count: number): Promise<void> {
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.notices (
        org_id, community_id, id, title, body_html, category, priority, publish_date, is_active,
        approval_status, approved_by, approved_at, author_user_id, created_at, views, updated_at
      )
      select ${scope.orgId}::uuid, ${scope.communityId}::uuid, gen_random_uuid(),
             'Notice ' || n, '<p>Bulk text</p>', 'general', 'medium', ${TODAY}::date, true,
             'approved', ${APPROVER_ID}::uuid, ${clock}, ${MANAGER_ID}::uuid,
             ${clock}::timestamptz + (n || ' seconds')::interval, 0, ${clock}
      from generate_series(1, ${count}::int) as n
    `;
  });
}

interface RawRow {
  deleted_at: Date | null;
  title: string;
  body_html: string;
  link: string | null;
  approval_status: string;
  approved_by: string | null;
  approved_at: Date | null;
  reject_reason: string | null;
  pinned_at: Date | null;
  author_user_id: string;
  created_at: Date;
  views: number;
  updated_at: Date;
  is_active: boolean;
  publish_date: string;
  expiry_date: string | null;
}

async function raw(id: string): Promise<RawRow | undefined> {
  const rows = await direct<RawRow[]>`
    select title, body_html, link, approval_status, approved_by, approved_at, reject_reason,
           pinned_at, author_user_id, created_at, views, updated_at, is_active, deleted_at,
           publish_date::text as publish_date, expiry_date::text as expiry_date
    from app.notices where id = ${id}::uuid
  `;
  return rows[0];
}

async function snapshot(): Promise<string> {
  const rows = await direct<{ j: unknown }[]>`
    select to_jsonb(n) as j from app.notices n
    where org_id = any(${[a1.orgId, b1.orgId]}::uuid[])
    order by id
  `;
  return JSON.stringify(rows.map((r) => r.j));
}

async function usageCount(scope: Scope): Promise<number> {
  const rows = await direct<{ n: string }[]>`
    select coalesce(sum(success_count), 0)::text as n
    from app.usage_facts_daily
    where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
      and feature_key = 'engagement.notices'
  `;
  return Number(rows[0]?.n);
}

function updateOf(item: NoticeDetail, over: Partial<CreateNoticeInput> = {}) {
  return {
    ...fields({
      title: item.title,
      html: item.html,
      link: item.link,
      category: item.category,
      priority: item.priority,
      publishDate: item.publishDate,
      expiryDate: item.expiryDate,
      isActive: item.isActive,
    }),
    id: item.id,
    expectedUpdatedAt: item.updatedAt,
    ...over,
  };
}

function failingDeleteHook(): NoticeDeleteHooks {
  return { onCommitting: () => Promise.reject(new Error("audit down")) };
}

function failingHook(): NoticeWriteHooks {
  return { onCommitting: () => Promise.reject(new Error("audit down")) };
}

const SENTINEL_TITLE = "TITLE-" + "SENTINEL";
const SENTINEL_BODY = "BODY-" + "SENTINEL";
const SENTINEL_LINK = "https://example.org/link-" + "sentinel";
const SENTINEL_REASON = "REASON-" + "SENTINEL";

// ---------------------------------------------------------------------------------------------

describe("round trip and sanitising", () => {
  it("round-trips every field through create and get", async () => {
    const created = await repo.create(
      a1,
      fields({
        title: "Winter coats",
        html: "<h2>Coats</h2><p>Bring <b>warm</b> coats.</p>",
        link: "https://example.org/coats?x=1",
        category: "ministry",
        priority: "high",
        publishDate: TODAY,
        expiryDate: shift(TODAY, 5),
        isActive: false,
      }),
      approver,
    );
    expect(created).toMatchObject({
      title: "Winter coats",
      html: "<h2>Coats</h2><p>Bring <strong>warm</strong> coats.</p>",
      link: "https://example.org/coats?x=1",
      category: "ministry",
      priority: "high",
      publishDate: TODAY,
      expiryDate: shift(TODAY, 5),
      isActive: false,
      approval: "approved",
      approvedBy: APPROVER_ID,
      approvedAt: T0,
      rejectReason: null,
      pinnedAt: null,
      authorUserId: APPROVER_ID,
      views: 0,
      createdAt: T0,
      updatedAt: T0,
      status: "inactive",
    });
    expect(created.excerpt).toBe("Coats Bring warm coats.");
    expect(await repo.get(a1, { id: created.id, timeZone: SYDNEY })).toEqual(created);

    const stored = await raw(created.id);
    expect(stored).toMatchObject({
      link: "https://example.org/coats?x=1",
      views: 0,
      pinned_at: null,
      created_at: T0,
      updated_at: T0,
    });
  });

  it("pin 43: create and update store the sanitised description whatever the caller passes", async () => {
    const created = await repo.create(
      a1,
      fields({ html: "<p>Hello</p><script>alert(1)</script><img src=x onerror=alert(1)>" }),
      manager,
    );
    expect(created.html).toBe("<p>Hello</p>");
    expect((await raw(created.id))?.body_html).toBe("<p>Hello</p>");

    tick();
    const updated = await repo.update(
      a1,
      updateOf(created, {
        html: '<p onclick="x">Changed</p><iframe src="https://example.org"></iframe>',
      }),
      manager,
    );
    expect(updated.html).toBe("<p>Changed</p>");
    expect((await raw(created.id))?.body_html).toBe("<p>Changed</p>");
  });

  it("refuses invalid input before any write, from the domain rules", async () => {
    const bad: Partial<CreateNoticeInput>[] = [
      { title: "   " },
      { title: "x".repeat(31) },
      { html: "<p></p>" },
      { link: "http://example.org" },
      { publishDate: "2026-02-30" },
      { publishDate: TODAY, expiryDate: YESTERDAY },
      { category: "other" as never },
      { priority: "urgent" as never },
      { timeZone: "Mars/Olympus" },
    ];
    for (const over of bad) {
      await expect(repo.create(a1, fields(over), manager)).rejects.toMatchObject({
        code: "invalid_input",
      });
    }
    await expect(
      repo.create({ orgId: "not-a-uuid", communityId: a1.communityId }, fields(), manager),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.create(a1, fields(), { userId: "nope", canApprove: false }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(0);
  });

  it("never takes views from an input", async () => {
    const created = await repo.create(a1, { ...fields(), views: 99 } as never, manager);
    expect(created.views).toBe(0);
    tick();
    const updated = await repo.update(
      a1,
      { ...updateOf(created, { title: "Renamed" }), views: 99 } as never,
      manager,
    );
    expect(updated.views).toBe(0);
    const source = await seed(a1, { views: 7, approval: "approved" });
    const copy = await repo.duplicate(a1, { id: source, timeZone: SYDNEY }, approver);
    expect(copy.views).toBe(0);
    expect((await raw(source))?.views).toBe(7);
  });
});

// ---------------------------------------------------------------------------------------------

type IsolationCase = {
  name: string;
  /** Called with the owning scope and its own row first (the positive control). */
  run: (
    r: NoticesRepository,
    scope: Scope,
    row: { id: string; updatedAt: Date },
  ) => Promise<unknown>;
  /** The state the own row must reach after the positive control. */
  seedOver?: Seed;
};

const ISOLATION: IsolationCase[] = [
  { name: "get", run: (r, s, row) => r.get(s, { id: row.id, timeZone: SYDNEY }) },
  { name: "view", run: (r, s, row) => r.view(s, { id: row.id, timeZone: SYDNEY }) },
  {
    name: "update",
    run: (r, s, row) =>
      r.update(
        s,
        { ...fields({ title: "Changed" }), id: row.id, expectedUpdatedAt: row.updatedAt },
        both,
      ),
  },
  {
    name: "approve",
    seedOver: { approval: "pending" },
    run: (r, s, row) =>
      r.approve(s, { id: row.id, expectedUpdatedAt: row.updatedAt, timeZone: SYDNEY }, approver),
  },
  {
    name: "reject",
    seedOver: { approval: "pending" },
    run: (r, s, row) =>
      r.reject(
        s,
        { id: row.id, expectedUpdatedAt: row.updatedAt, reason: "No", timeZone: SYDNEY },
        approver,
      ),
  },
  { name: "pin", run: (r, s, row) => r.pin(s, { id: row.id, timeZone: SYDNEY }) },
  {
    name: "unpin",
    seedOver: { pinnedAt: T0 },
    run: (r, s, row) => r.unpin(s, { id: row.id, timeZone: SYDNEY }),
  },
  {
    name: "duplicate",
    run: (r, s, row) => r.duplicate(s, { id: row.id, timeZone: SYDNEY }, both),
  },
];

async function checkIsolation(name: string): Promise<void> {
  const c = ISOLATION.find((x) => x.name === name);
  if (c === undefined) {
    throw new Error("unknown case");
  }

  const own = await seed(a1, { title: "Own", ...c.seedOver });
  const sameOrg = await seed(a2, { title: "Other community", ...c.seedOver });
  const otherOrg = await seed(b1, { title: "Other organisation", ...c.seedOver });
  const version = async (id: string) => ({ id, updatedAt: (await raw(id))!.updated_at });

  // Positive control: the same call on the scope's own row works.
  await c.run(repo, a1, await version(own));
  tick();

  const foreignBefore = JSON.stringify([await raw(sameOrg), await raw(otherOrg)]);
  for (const foreign of [sameOrg, otherOrg]) {
    await expect(c.run(repo, a1, await version(foreign))).rejects.toMatchObject({
      code: "not_found",
    });
  }
  expect(JSON.stringify([await raw(sameOrg), await raw(otherOrg)])).toBe(foreignBefore);
  if (c.name === "duplicate") {
    // The own row and the copy made by the positive control, and nothing from elsewhere.
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(2);
  }
}

describe("isolation between organisations and communities", () => {
  it("pin 29 and 30: get cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("get"));

  it("pin 29 and 30: view cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("view"));

  it("pin 29 and 30: update cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("update"));

  it("pin 29 and 30: approve cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("approve"));

  it("pin 29 and 30: reject cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("reject"));

  it("pin 29 and 30: pin cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("pin"));

  it("pin 29 and 30: unpin cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("unpin"));

  it("pin 29 and 30: duplicate cannot reach another organisation's or community's notice (positive control first)", () =>
    checkIsolation("duplicate"));

  it("pin 29 and 30: list sees only its own community's notices (positive control first)", async () => {
    const own = await seed(a1, { title: "Own" });
    await seed(a2, { title: "Other community" });
    await seed(b1, { title: "Other organisation" });
    const listed = await repo.list(a1, { timeZone: SYDNEY });
    expect(listed.notices.map((n) => n.id)).toEqual([own]);
    expect(listed.total).toBe(1);
    expect(listed.stats.total).toBe(1);
    expect((await repo.list(a2, { timeZone: SYDNEY })).total).toBe(1);
    expect((await repo.list(b1, { timeZone: SYDNEY })).total).toBe(1);
  });

  it("pin 29 and 30: export sees only its own community's notices (positive control first)", async () => {
    await seed(a1, { title: "Own" });
    await seed(a2, { title: "Other community" });
    await seed(b1, { title: "Other organisation" });
    const rows = await repo.listForExport(a1, { timeZone: SYDNEY });
    expect(rows.map((r) => r.title)).toEqual(["Own"]);
  });

  it("pin 29 and 30: deleteMany ignores other communities' and organisations' ids (positive control first)", async () => {
    const own = await seed(a1, { title: "Own" });
    const sameOrg = await seed(a2, { title: "Other community" });
    const otherOrg = await seed(b1, { title: "Other organisation" });
    const control = await seed(a1, { title: "Control" });
    expect(await repo.deleteMany(a1, [control], undefined, { actorUserId: MANAGER_ID })).toBe(1);
    expect(
      await repo.deleteMany(a1, [sameOrg, otherOrg], undefined, { actorUserId: MANAGER_ID }),
    ).toBe(0);
    expect(await raw(sameOrg)).toBeDefined();
    expect(await raw(otherOrg)).toBeDefined();
    expect(await raw(own)).toBeDefined();
  });

  it("pin 40: deleteMany touches only this community, in this organisation", async () => {
    const own = await seed(a1, { title: "Own" });
    const sameOrg = await seed(a2, { title: "Other community" });
    const otherOrg = await seed(b1, { title: "Other organisation" });
    const deleted = await repo.deleteMany(a1, [own, sameOrg, otherOrg], undefined, {
      actorUserId: MANAGER_ID,
    });
    expect(deleted).toBe(1);
    expect((await raw(own))?.deleted_at).toBeInstanceOf(Date);
    expect(await raw(sameOrg)).toBeDefined();
    expect(await raw(otherOrg)).toBeDefined();
  });
});

describe("a mismatched organisation and community pair, on a connection that bypasses row level security", () => {
  it("pin 31: every function changes nothing and answers not_found", async () => {
    const unsafe = build(direct);
    const own = await seed(a1, { title: "Own" });
    const sameOrgOtherCommunity = await seed(a2, { title: "Other community", approval: "pending" });
    const otherOrg = await seed(b1, { title: "Other organisation", approval: "pending" });

    // Positive control: the bypassing connection with the right pair reaches the row.
    expect((await unsafe.get(a1, { id: own, timeZone: SYDNEY })).id).toBe(own);

    const mismatches: { scope: Scope; id: string; version: Date }[] = [
      {
        scope: { orgId: a1.orgId, communityId: b1.communityId },
        id: otherOrg,
        version: (await raw(otherOrg))!.updated_at,
      },
      // The right organisation and a community of its own, aimed at another community's row.
      {
        scope: a1,
        id: sameOrgOtherCommunity,
        version: (await raw(sameOrgOtherCommunity))!.updated_at,
      },
    ];
    // The wrong organisation with the right community, too.
    mismatches.push({
      scope: { orgId: b1.orgId, communityId: a2.communityId },
      id: sameOrgOtherCommunity,
      version: (await raw(sameOrgOtherCommunity))!.updated_at,
    });

    const before = await snapshot();
    tick();
    for (const { scope, id, version } of mismatches) {
      await expect(
        unsafe.update(
          scope,
          { ...fields({ title: "Tampered" }), id, expectedUpdatedAt: version },
          both,
        ),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.approve(scope, { id, expectedUpdatedAt: version, timeZone: SYDNEY }, approver),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        unsafe.reject(
          scope,
          { id, expectedUpdatedAt: version, reason: "No", timeZone: SYDNEY },
          approver,
        ),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(unsafe.pin(scope, { id, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(unsafe.unpin(scope, { id, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(unsafe.duplicate(scope, { id, timeZone: SYDNEY }, both)).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(unsafe.view(scope, { id, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
      await expect(unsafe.get(scope, { id, timeZone: SYDNEY })).rejects.toMatchObject({
        code: "not_found",
      });
      expect(await unsafe.deleteMany(scope, [id], undefined, { actorUserId: MANAGER_ID })).toBe(0);
    }
    expect(await snapshot()).toBe(before);
  });

  it("pin 94: a mismatched pair counts no view", async () => {
    const unsafe = build(direct);
    const sameOrgOtherCommunity = await seed(a2, { title: "Other community", views: 4 });
    const otherOrg = await seed(b1, { title: "Other organisation", views: 5 });
    await expect(
      unsafe.view(
        { orgId: a1.orgId, communityId: b1.communityId },
        { id: otherOrg, timeZone: SYDNEY },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      unsafe.view(a1, { id: sameOrgOtherCommunity, timeZone: SYDNEY }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect((await raw(otherOrg))?.views).toBe(5);
    expect((await raw(sameOrgOtherCommunity))?.views).toBe(4);
  });
});

// ---------------------------------------------------------------------------------------------

describe("paging, filters, stats and order", () => {
  it("pin 32: 61 rows give pages of 25, 25 and 11; page 4 is empty; a far page is not an error", async () => {
    await seedMany(a1, 61);
    const first = await repo.list(a1, { timeZone: SYDNEY });
    expect(first.page).toBe(1);
    expect(first.pageSize).toBe(25);
    expect(first.pageSize).toBe(NOTICE_PAGE_SIZE);
    expect(first.total).toBe(61);
    expect(first.notices).toHaveLength(25);
    expect(first.notices[0]?.title).toBe("Notice 61");
    const second = await repo.list(a1, { timeZone: SYDNEY, page: 2 });
    expect(second.notices).toHaveLength(25);
    expect(second.notices[0]?.title).toBe("Notice 36");
    const third = await repo.list(a1, { timeZone: SYDNEY, page: 3 });
    expect(third.notices).toHaveLength(11);
    expect(third.notices[10]?.title).toBe("Notice 1");
    const fourth = await repo.list(a1, { timeZone: SYDNEY, page: 4 });
    expect(fourth.notices).toEqual([]);
    expect(fourth.total).toBe(61);
    const far = await repo.list(a1, { timeZone: SYDNEY, page: 99_999 });
    expect(far.notices).toEqual([]);
    expect(far.total).toBe(61);
    const ids = new Set([...first.notices, ...second.notices, ...third.notices].map((n) => n.id));
    expect(ids.size).toBe(61);
    await expect(repo.list(a1, { timeZone: SYDNEY, page: 0 })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(repo.list(a1, { timeZone: SYDNEY, page: 1.5 })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("filters by category", async () => {
    const event = await seed(a1, { category: "event" });
    await seed(a1, { category: "general" });
    await seed(a1, { category: "emergency" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, category: "event" });
    expect(listed.notices.map((n) => n.id)).toEqual([event]);
    expect(listed.total).toBe(1);
    for (const category of NOTICE_CATEGORIES) {
      await expect(repo.list(a1, { timeZone: SYDNEY, category })).resolves.toBeDefined();
    }
    await expect(
      repo.list(a1, { timeZone: SYDNEY, category: "other" as never }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pin 33: for each of the six statuses the filter returns exactly the rows noticeStatus gives", async () => {
    interface Row {
      name: string;
      approval: NoticeApproval;
      isActive: boolean;
      publishDate: string;
      expiryDate: string | null;
    }
    const rows: Row[] = [
      {
        name: "pending",
        approval: "pending",
        isActive: true,
        publishDate: TODAY,
        expiryDate: null,
      },
      {
        name: "pending and expired-looking",
        approval: "pending",
        isActive: false,
        publishDate: shift(TODAY, -9),
        expiryDate: YESTERDAY,
      },
      {
        name: "rejected",
        approval: "rejected",
        isActive: true,
        publishDate: TODAY,
        expiryDate: null,
      },
      {
        name: "rejected and inactive",
        approval: "rejected",
        isActive: false,
        publishDate: TODAY,
        expiryDate: null,
      },
      {
        name: "inactive and expired",
        approval: "approved",
        isActive: false,
        publishDate: shift(TODAY, -9),
        expiryDate: YESTERDAY,
      },
      {
        name: "expiry the day before",
        approval: "approved",
        isActive: true,
        publishDate: shift(TODAY, -9),
        expiryDate: YESTERDAY,
      },
      {
        name: "publish the day after",
        approval: "approved",
        isActive: true,
        publishDate: TOMORROW,
        expiryDate: null,
      },
      {
        name: "scheduled with an expiry",
        approval: "approved",
        isActive: true,
        publishDate: TOMORROW,
        expiryDate: shift(TODAY, 8),
      },
      {
        name: "publish today",
        approval: "approved",
        isActive: true,
        publishDate: TODAY,
        expiryDate: null,
      },
      {
        name: "expiry today",
        approval: "approved",
        isActive: true,
        publishDate: YESTERDAY,
        expiryDate: TODAY,
      },
      {
        name: "no expiry",
        approval: "approved",
        isActive: true,
        publishDate: YESTERDAY,
        expiryDate: null,
      },
      {
        name: "inside its window",
        approval: "approved",
        isActive: true,
        publishDate: shift(TODAY, -7),
        expiryDate: shift(TODAY, 7),
      },
    ];
    const ids = new Map<string, Row>();
    for (const row of rows) {
      ids.set(await seed(a1, { title: row.name, ...row }), row);
    }
    expect(ids.size).toBe(12);

    for (const status of NOTICE_STATUSES) {
      const expected = [...ids.entries()]
        .filter(([, row]) => noticeStatus(row, TODAY) === status)
        .map(([id]) => id)
        .sort();
      expect(expected.length).toBeGreaterThan(0);
      const listed = await repo.list(a1, { timeZone: SYDNEY, status });
      expect(listed.notices.map((n) => n.id).sort()).toEqual(expected);
      expect(listed.total).toBe(expected.length);
      expect(new Set(listed.notices.map((n) => n.status))).toEqual(new Set([status]));
      const exported = await repo.listForExport(a1, { timeZone: SYDNEY, status });
      expect(exported).toHaveLength(expected.length);
    }
    // Every row's reported status is the domain's.
    const all = await repo.list(a1, { timeZone: SYDNEY });
    for (const n of all.notices) {
      expect(n.status).toBe(noticeStatus(ids.get(n.id)!, TODAY));
    }
    await expect(
      repo.list(a1, { timeZone: SYDNEY, status: "draft" as never }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pin 33: title search treats % as a plain character", async () => {
    const hit = await seed(a1, { title: "Fete 50% off" });
    await seed(a1, { title: "Fete 5000 off" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "50%" });
    expect(listed.notices.map((n) => n.id)).toEqual([hit]);
    expect(listed.total).toBe(1);
  });

  it("pin 33: title search treats _ and \\ as plain characters", async () => {
    const underscore = await seed(a1, { title: "Room a_b" });
    await seed(a1, { title: "Room axb" });
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "a_b" })).notices.map((n) => n.id),
    ).toEqual([underscore]);
    const slash = await seed(a1, { title: "Path c\\d" });
    await seed(a1, { title: "Path cd" });
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "c\\d" })).notices.map((n) => n.id),
    ).toEqual([slash]);
  });

  it("pin 96: description search treats % as a plain character", async () => {
    const hit = await seed(a1, { title: "One", html: "<p>100% sure</p>" });
    await seed(a1, { title: "Two", html: "<p>1000 sure</p>" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "0% s" });
    expect(listed.notices.map((n) => n.id)).toEqual([hit]);
  });

  it("pin 96: description search treats _ as a plain character", async () => {
    const hit = await seed(a1, { title: "One", html: "<p>snake_case word</p>" });
    await seed(a1, { title: "Two", html: "<p>snakexcase word</p>" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "ke_c" });
    expect(listed.notices.map((n) => n.id)).toEqual([hit]);
  });

  it("pin 96: description search treats \\ as a plain character", async () => {
    const hit = await seed(a1, { title: "One", html: "<p>Folder C:\\temp here</p>" });
    await seed(a1, { title: "Two", html: "<p>Folder C:temp here</p>" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "C:\\temp" });
    expect(listed.notices.map((n) => n.id)).toEqual([hit]);
  });

  it("pin 95: a word only in the description's text finds the notice", async () => {
    const hit = await seed(a1, { title: "Notice one", html: "<p>The lantern festival.</p>" });
    await seed(a1, { title: "Notice two", html: "<p>Something else.</p>" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "lantern" });
    expect(listed.notices.map((n) => n.id)).toEqual([hit]);
  });

  it("pin 95: a word only in the title finds the notice", async () => {
    const hit = await seed(a1, { title: "Lantern night", html: "<p>Come along.</p>" });
    await seed(a1, { title: "Other", html: "<p>Come along.</p>" });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "lantern" });
    expect(listed.notices.map((n) => n.id)).toEqual([hit]);
  });

  it("pin 95: a word that is only a tag name finds nothing, and the same word in the text finds the notice", async () => {
    await seed(a1, {
      title: "Notice one",
      html: "<h2>Head</h2><p>Some <strong>bold</strong> and <em>slanted</em><br></p><ul><li>one</li></ul>",
    });
    for (const tag of ["strong", "p", "h2", "ul", "li", "em", "br"]) {
      const listed = await repo.list(a1, { timeZone: SYDNEY, search: tag });
      expect(listed.total, `search ${tag}`).toBe(0);
    }
    const textual = await seed(a1, {
      title: "Text holds it",
      html: "<p>A strong wind is forecast.</p>",
    });
    const listed = await repo.list(a1, { timeZone: SYDNEY, search: "strong" });
    expect(listed.notices.map((n) => n.id)).toEqual([textual]);
  });

  it("pin 95: a word split across two paragraphs is not joined; & is found as written", async () => {
    await seed(a1, { title: "Split", html: "<p>foo</p><p>bar</p>" });
    expect((await repo.list(a1, { timeZone: SYDNEY, search: "foobar" })).total).toBe(0);
    expect((await repo.list(a1, { timeZone: SYDNEY, search: "foo" })).total).toBe(1);

    const stored = await repo.create(
      a1,
      fields({ title: "Amp", html: "<p>Tom & Jerry</p>" }),
      manager,
    );
    expect(stored.html).toBe("<p>Tom &amp; Jerry</p>");
    const found = await repo.list(a1, { timeZone: SYDNEY, search: "Tom & Jerry" });
    expect(found.notices.map((n) => n.id)).toEqual([stored.id]);
    const literal = await repo.create(
      a1,
      fields({ title: "Lt", html: "<p>Write &lt;b&gt; here</p>" }),
      manager,
    );
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "<b>" })).notices.map((n) => n.id),
    ).toEqual([literal.id]);
  });

  it("search is case-insensitive and an empty search is no filter", async () => {
    const hit = await seed(a1, { title: "Lantern Night" });
    await seed(a1, { title: "Other" });
    expect(
      (await repo.list(a1, { timeZone: SYDNEY, search: "lANTERN" })).notices.map((n) => n.id),
    ).toEqual([hit]);
    expect((await repo.list(a1, { timeZone: SYDNEY, search: "   " })).total).toBe(2);
  });

  it("pin 34: stats count the whole community with a filter set, and Active is Live", async () => {
    await seed(a1, { title: "Live 1" });
    await seed(a1, { title: "Live 2", category: "event" });
    await seed(a1, { title: "Live 3", category: "event", pinnedAt: T0 });
    await seed(a1, { title: "Expired", expiryDate: TODAY, publishDate: shift(TODAY, -3) });
    await seed(a1, {
      title: "Expired 2",
      publishDate: shift(TODAY, -3),
      expiryDate: YESTERDAY,
      category: "event",
    });
    await seed(a1, { title: "Pending 1", approval: "pending" });
    await seed(a1, { title: "Pending 2", approval: "pending", pinnedAt: T0 });
    await seed(a1, { title: "Rejected", approval: "rejected" });
    await seed(a1, { title: "Inactive", isActive: false });
    await seed(a2, { title: "Other community" });
    await seed(b1, { title: "Other organisation" });

    const filtered = await repo.list(a1, { timeZone: SYDNEY, category: "event", status: "live" });
    expect(filtered.total).toBe(2);
    // Live: Live 1, Live 2, Live 3 and the one expiring today.
    expect(filtered.stats).toEqual({ total: 9, active: 4, pending: 2, pinned: 2 });
    const unfiltered = await repo.list(a1, { timeZone: SYDNEY });
    expect(unfiltered.stats).toEqual(filtered.stats);
  });

  it("pin 35: pinned first (the later pin first), then publish date, then creation time", async () => {
    const earlyPin = await seed(a1, {
      title: "Pinned early",
      pinnedAt: new Date(T0.getTime() - 3_600_000),
      createdAt: new Date(T0.getTime() - 9_000_000),
      publishDate: shift(TODAY, -5),
    });
    const latePin = await seed(a1, {
      title: "Pinned late",
      pinnedAt: new Date(T0.getTime() - 60_000),
      createdAt: new Date(T0.getTime() - 9_100_000),
      publishDate: shift(TODAY, -6),
    });
    const olderDate = await seed(a1, {
      title: "Older date",
      publishDate: YESTERDAY,
      createdAt: new Date(T0.getTime() - 1_000),
    });
    const todayEarlier = await seed(a1, {
      title: "Today, created earlier",
      publishDate: TODAY,
      createdAt: new Date(T0.getTime() - 20_000),
    });
    const todayLater = await seed(a1, {
      title: "Today, created later",
      publishDate: TODAY,
      createdAt: new Date(T0.getTime() - 10_000),
    });
    const listed = await repo.list(a1, { timeZone: SYDNEY });
    expect(listed.notices.map((n) => n.id)).toEqual([
      latePin,
      earlyPin,
      todayLater,
      todayEarlier,
      olderDate,
    ]);
    const exported = await repo.listForExport(a1, { timeZone: SYDNEY });
    expect(exported.map((r) => r.title)).toEqual([
      "Pinned late",
      "Pinned early",
      "Today, created later",
      "Today, created earlier",
      "Older date",
    ]);
  });

  it("each list row carries views, an excerpt and no markup", async () => {
    await seed(a1, {
      title: "With markup",
      html: "<h2>Head</h2><p>Some <strong>bold</strong> text &amp; more.</p>",
      views: 12,
    });
    const row = (await repo.list(a1, { timeZone: SYDNEY })).notices[0];
    expect(row?.views).toBe(12);
    expect(row?.excerpt).toBe("Head Some bold text & more.");
    expect(row).not.toHaveProperty("html");
  });

  it("export refuses more than 5,000 rows without returning any, and returns every matching row without paging", async () => {
    await seedMany(a1, 60);
    expect((await repo.listForExport(a1, { timeZone: SYDNEY })).length).toBe(60);
    expect(NOTICE_EXPORT_MAX).toBe(5_000);
    await seedMany(a1, NOTICE_EXPORT_MAX - 60 + 1);
    await expect(repo.listForExport(a1, { timeZone: SYDNEY })).rejects.toMatchObject({
      code: "too_many_rows",
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe("time", () => {
  it("pin 41: one instant, two zones, different statuses; no write", async () => {
    // Sydney is on 10 June at the instant, Los Angeles still on 9 June.
    expect(TODAY).toBe("2026-06-10");
    expect(LOS_ANGELES_TODAY).toBe("2026-06-09");
    const startsInSydney = await seed(a1, { title: "Starts today", publishDate: TODAY });
    const endsInLosAngeles = await seed(a1, {
      title: "Ends in LA today",
      publishDate: shift(TODAY, -4),
      expiryDate: LOS_ANGELES_TODAY,
    });
    const statusIn = async (zone: string, id: string) =>
      (await repo.list(a1, { timeZone: zone })).notices.find((n) => n.id === id)?.status;

    expect(await statusIn(SYDNEY, startsInSydney)).toBe("live");
    expect(await statusIn(LOS_ANGELES, startsInSydney)).toBe("scheduled");
    expect(await statusIn(SYDNEY, endsInLosAngeles)).toBe("expired");
    expect(await statusIn(LOS_ANGELES, endsInLosAngeles)).toBe("live");
    expect((await repo.get(a1, { id: startsInSydney, timeZone: LOS_ANGELES })).status).toBe(
      "scheduled",
    );
    const filtered = await repo.list(a1, { timeZone: LOS_ANGELES, status: "scheduled" });
    expect(filtered.notices.map((n) => n.id)).toEqual([startsInSydney]);
    await expect(repo.list(a1, { timeZone: "Mars/Olympus" })).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("pin 41: moving the injected clock changes the status with no write", async () => {
    const id = await seed(a1, { title: "Ends today", publishDate: YESTERDAY, expiryDate: TODAY });
    const before = await raw(id);
    expect((await repo.get(a1, { id, timeZone: SYDNEY })).status).toBe("live");
    tick(24 * 3_600_000);
    expect((await repo.get(a1, { id, timeZone: SYDNEY })).status).toBe("expired");
    expect((await repo.list(a1, { timeZone: SYDNEY, status: "expired" })).total).toBe(1);
    expect(await raw(id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------

describe("views", () => {
  it("pin 94: view counts once per call, from 0 to 1 to 2, and leaves updated_at alone", async () => {
    const created = await repo.create(a1, fields(), manager);
    const before = (await raw(created.id))!.updated_at;
    tick();
    expect((await repo.view(a1, { id: created.id, timeZone: SYDNEY })).views).toBe(1);
    expect((await repo.view(a1, { id: created.id, timeZone: SYDNEY })).views).toBe(2);
    const stored = await raw(created.id);
    expect(stored?.views).toBe(2);
    expect(stored?.updated_at).toEqual(before);
  });

  it("pin 94: get, list and export count nothing", async () => {
    const id = await seed(a1, { views: 3 });
    await repo.get(a1, { id, timeZone: SYDNEY });
    await repo.get(a1, { id, timeZone: SYDNEY });
    await repo.list(a1, { timeZone: SYDNEY });
    await repo.listForExport(a1, { timeZone: SYDNEY });
    expect((await raw(id))?.views).toBe(3);
    expect((await repo.list(a1, { timeZone: SYDNEY })).notices[0]?.views).toBe(3);
  });

  it("pin 94: view in the scope of another community or organisation counts nothing", async () => {
    const own = await seed(a1, { views: 1 });
    const sameOrg = await seed(a2, { views: 4 });
    const otherOrg = await seed(b1, { views: 5 });
    expect((await repo.view(a1, { id: own, timeZone: SYDNEY })).views).toBe(2);
    await expect(repo.view(a1, { id: sameOrg, timeZone: SYDNEY })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(repo.view(a1, { id: otherOrg, timeZone: SYDNEY })).rejects.toMatchObject({
      code: "not_found",
    });
    expect((await raw(sameOrg))?.views).toBe(4);
    expect((await raw(otherOrg))?.views).toBe(5);
    await expect(repo.view(a1, { id: randomUUID(), timeZone: SYDNEY })).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

// ---------------------------------------------------------------------------------------------

describe("approval flows with the real database", () => {
  it("pin 17: a manager creates Pending; an approver creates Approved with the approver as approver", async () => {
    const pending = await repo.create(a1, fields({ title: "Manager's" }), manager);
    expect(pending).toMatchObject({
      approval: "pending",
      approvedBy: null,
      approvedAt: null,
      authorUserId: MANAGER_ID,
      status: "pending",
    });
    const approved = await repo.create(a1, fields({ title: "Approver's" }), approver);
    expect(approved).toMatchObject({
      approval: "approved",
      approvedBy: APPROVER_ID,
      approvedAt: T0,
      authorUserId: APPROVER_ID,
      status: "live",
    });
  });

  it("pin 18: a manager's content edit of an Approved notice sends it to Pending and clears the stamp", async () => {
    const created = await repo.create(a1, fields(), approver);
    tick();
    const edited = await repo.update(a1, updateOf(created, { title: "Renamed" }), manager);
    expect(edited).toMatchObject({
      title: "Renamed",
      approval: "pending",
      approvedBy: null,
      approvedAt: null,
      updatedAt: clock,
    });
    const stored = await raw(created.id);
    expect(stored).toMatchObject({
      approval_status: "pending",
      approved_by: null,
      approved_at: null,
    });
  });

  it("pin 19: an Active-only change keeps an Approved notice Approved", async () => {
    const created = await repo.create(a1, fields(), approver);
    tick();
    const edited = await repo.update(a1, updateOf(created, { isActive: false }), manager);
    expect(edited).toMatchObject({
      approval: "approved",
      approvedBy: APPROVER_ID,
      approvedAt: T0,
      isActive: false,
      status: "inactive",
    });
  });

  it("pin 19: updating with nothing changed writes nothing and calls no hook", async () => {
    const created = await repo.create(a1, fields(), approver);
    const before = await raw(created.id);
    tick();
    let calls = 0;
    const same = await repo.update(a1, updateOf(created), manager, {
      onCommitting: () => {
        calls += 1;
        return Promise.resolve();
      },
    });
    expect(same.updatedAt).toEqual(T0);
    expect(calls).toBe(0);
    expect(await raw(created.id)).toEqual(before);
  });

  it("pin 20: a manager's content edit of a Rejected notice returns it to Pending and clears the reason; an Active-only change leaves it Rejected", async () => {
    const id = await seed(a1, { approval: "rejected", rejectReason: "Too long" });
    const rejected = await repo.get(a1, { id, timeZone: SYDNEY });
    expect(rejected).toMatchObject({ approval: "rejected", rejectReason: "Too long" });
    tick();
    const activeOnly = await repo.update(a1, updateOf(rejected, { isActive: false }), manager);
    expect(activeOnly).toMatchObject({ approval: "rejected", rejectReason: "Too long" });
    tick();
    const resubmitted = await repo.update(a1, updateOf(activeOnly, { title: "Shorter" }), manager);
    expect(resubmitted).toMatchObject({
      approval: "pending",
      rejectReason: null,
      approvedBy: null,
      status: "pending",
    });
    expect(await raw(id)).toMatchObject({ approval_status: "pending", reject_reason: null });
  });

  it("pin 21: an approver's edit keeps an Approved notice Approved and re-stamps it; a Pending notice stays Pending", async () => {
    const created = await repo.create(a1, fields(), approver);
    tick();
    const edited = await repo.update(a1, updateOf(created, { title: "Retitled" }), both);
    expect(edited).toMatchObject({
      approval: "approved",
      approvedBy: OTHER_APPROVER_ID,
      approvedAt: clock,
    });
    const pending = await repo.create(a1, fields({ title: "Waiting" }), manager);
    tick();
    const editedPending = await repo.update(
      a1,
      updateOf(pending, { title: "Waiting 2" }),
      approver,
    );
    expect(editedPending).toMatchObject({ approval: "pending", approvedBy: null });
  });

  it("pin 36: update, approve and reject refuse a stale version and change nothing; the current one works", async () => {
    const created = await repo.create(a1, fields(), manager);
    const stale = created.updatedAt;
    tick();
    const edited = await repo.update(a1, updateOf(created, { title: "Edited" }), manager);
    expect(edited.updatedAt).not.toEqual(stale);
    const before = await raw(created.id);

    await expect(
      repo.update(a1, updateOf(created, { title: "From a stale form" }), manager),
    ).rejects.toMatchObject({ code: "stale" });
    await expect(
      repo.approve(a1, { id: created.id, expectedUpdatedAt: stale, timeZone: SYDNEY }, approver),
    ).rejects.toMatchObject({ code: "stale" });
    await expect(
      repo.reject(
        a1,
        { id: created.id, expectedUpdatedAt: stale, reason: "No", timeZone: SYDNEY },
        approver,
      ),
    ).rejects.toMatchObject({ code: "stale" });
    expect(await raw(created.id)).toEqual(before);

    tick();
    const approved = await repo.approve(
      a1,
      { id: created.id, expectedUpdatedAt: edited.updatedAt, timeZone: SYDNEY },
      approver,
    );
    expect(approved).toMatchObject({
      approval: "approved",
      approvedBy: APPROVER_ID,
      approvedAt: clock,
      updatedAt: clock,
    });
  });

  it("pin 37: reject stores the reason and clears the stamp; approve after reject clears the reason; approving twice keeps the first stamp", async () => {
    const created = await repo.create(a1, fields(), approver);
    expect(created.approvedBy).toBe(APPROVER_ID);
    tick();
    const rejected = await repo.reject(
      a1,
      {
        id: created.id,
        expectedUpdatedAt: created.updatedAt,
        reason: "  Needs work  ",
        timeZone: SYDNEY,
      },
      approver,
    );
    expect(rejected).toMatchObject({
      approval: "rejected",
      rejectReason: "Needs work",
      approvedBy: null,
      approvedAt: null,
      updatedAt: clock,
      status: "rejected",
    });
    expect(await raw(created.id)).toMatchObject({
      approval_status: "rejected",
      reject_reason: "Needs work",
      approved_by: null,
      approved_at: null,
    });

    tick();
    const approved = await repo.approve(
      a1,
      { id: created.id, expectedUpdatedAt: rejected.updatedAt, timeZone: SYDNEY },
      both,
    );
    expect(approved).toMatchObject({
      approval: "approved",
      approvedBy: OTHER_APPROVER_ID,
      approvedAt: clock,
      rejectReason: null,
    });

    tick();
    const again = await repo.approve(
      a1,
      { id: created.id, expectedUpdatedAt: approved.updatedAt, timeZone: SYDNEY },
      approver,
    );
    expect(again).toMatchObject({ approvedBy: OTHER_APPROVER_ID, updatedAt: approved.updatedAt });
    expect((await raw(created.id))?.approved_by).toBe(OTHER_APPROVER_ID);

    const emptyReason = await repo.create(a1, fields({ title: "Blank reason" }), manager);
    const noReason = await repo.reject(
      a1,
      {
        id: emptyReason.id,
        expectedUpdatedAt: emptyReason.updatedAt,
        reason: "",
        timeZone: SYDNEY,
      },
      approver,
    );
    expect(noReason.rejectReason).toBeNull();
    await expect(
      repo.reject(
        a1,
        {
          id: emptyReason.id,
          expectedUpdatedAt: noReason.updatedAt,
          reason: "x".repeat(501),
          timeZone: SYDNEY,
        },
        approver,
      ),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("pin 38: pinning twice keeps the first stamp; unpinning clears it", async () => {
    const id = await seed(a1);
    const first = await repo.pin(a1, { id, timeZone: SYDNEY });
    expect(first.pinnedAt).toEqual(T0);
    tick();
    const second = await repo.pin(a1, { id, timeZone: SYDNEY });
    expect(second.pinnedAt).toEqual(T0);
    expect((await raw(id))?.pinned_at).toEqual(T0);
    tick();
    const unpinned = await repo.unpin(a1, { id, timeZone: SYDNEY });
    expect(unpinned.pinnedAt).toBeNull();
    expect((await raw(id))?.pinned_at).toBeNull();
    tick();
    expect((await repo.pin(a1, { id, timeZone: SYDNEY })).pinnedAt).toEqual(clock);
  });

  it("pin 38: pin and unpin leave updated_at unchanged, and an approve with the version read before a pin still succeeds", async () => {
    const created = await repo.create(a1, fields(), manager);
    const version = created.updatedAt;
    tick();
    await repo.pin(a1, { id: created.id, timeZone: SYDNEY });
    expect((await raw(created.id))?.updated_at).toEqual(version);
    tick();
    await repo.unpin(a1, { id: created.id, timeZone: SYDNEY });
    expect((await raw(created.id))?.updated_at).toEqual(version);
    tick();
    await repo.pin(a1, { id: created.id, timeZone: SYDNEY });
    tick();
    const approved = await repo.approve(
      a1,
      { id: created.id, expectedUpdatedAt: version, timeZone: SYDNEY },
      approver,
    );
    expect(approved.approval).toBe("approved");
    expect(approved.pinnedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------

describe("locking and the version in the write", () => {
  /** Runs while the function holds the row. Reports how a competing update fared. */
  async function competingUpdate(id: string): Promise<string> {
    try {
      await probe.begin(async (t) => {
        await t`set local lock_timeout = '200ms'`;
        await t`update app.notices set title = 'Competing' where id = ${id}::uuid`;
      });
      return "updated";
    } catch (error) {
      return (error as { code?: string }).code ?? "unknown";
    }
  }

  async function expectLocked(
    run: (hooks: NoticeWriteHooks, id: string, version: Date) => Promise<unknown>,
    over: Seed,
    finalTitle = "Locked",
  ): Promise<void> {
    const id = await seed(a1, { title: "Locked", ...over });
    const version = (await raw(id))!.updated_at;
    let outcome = "never ran";
    const result = await run(
      {
        afterRead: async () => {
          outcome = await competingUpdate(id);
        },
      },
      id,
      version,
    );
    expect(outcome).toBe("55P03");
    expect(result).toBeDefined();
    // The competing change never happened.
    expect((await raw(id))?.title).toBe(finalTitle);
  }

  it("pin 103: approve holds the row for the whole read, check and write", async () => {
    await expectLocked(
      (hooks, id, version) =>
        repo.approve(a1, { id, expectedUpdatedAt: version, timeZone: SYDNEY }, approver, hooks),
      { approval: "pending" },
    );
  });

  it("pin 103: reject holds the row for the whole read, check and write", async () => {
    await expectLocked(
      (hooks, id, version) =>
        repo.reject(
          a1,
          { id, expectedUpdatedAt: version, reason: "No", timeZone: SYDNEY },
          approver,
          hooks,
        ),
      { approval: "pending" },
    );
  });

  it("pin 103: pin holds the row for the whole read and write", async () => {
    await expectLocked((hooks, id) => repo.pin(a1, { id, timeZone: SYDNEY }, hooks), {});
  });

  it("pin 103: unpin holds the row for the whole read and write", async () => {
    await expectLocked((hooks, id) => repo.unpin(a1, { id, timeZone: SYDNEY }, hooks), {
      pinnedAt: T0,
    });
  });

  it("update holds the row for the whole read and write", async () => {
    await expectLocked(
      (hooks, id, version) =>
        repo.update(
          a1,
          { ...fields({ title: "Mine" }), id, expectedUpdatedAt: version },
          both,
          hooks,
        ),
      { approval: "pending" },
      "Mine",
    );
  });

  it("pin 104: approve writes only if the version is unchanged, even when it changes between the check and the write", async () => {
    const id = await seed(a1, { approval: "pending" });
    const before = await raw(id);
    const later = new Date(T0.getTime() + 5_000);
    await expect(
      repo.approve(a1, { id, expectedUpdatedAt: before!.updated_at, timeZone: SYDNEY }, approver, {
        afterRead: async (tx) => {
          await tx`
              update app.notices set updated_at = ${later}
              where org_id = ${a1.orgId}::uuid and community_id = ${a1.communityId}::uuid
                and id = ${id}::uuid
            `;
        },
      }),
    ).rejects.toMatchObject({ code: "stale" });
    expect(await raw(id)).toEqual(before);
    expect((await raw(id))?.approval_status).toBe("pending");
  });

  it("pin 104: reject writes only if the version is unchanged, even when it changes between the check and the write", async () => {
    const id = await seed(a1, { approval: "pending" });
    const before = await raw(id);
    const later = new Date(T0.getTime() + 5_000);
    await expect(
      repo.reject(
        a1,
        { id, expectedUpdatedAt: before!.updated_at, reason: "No", timeZone: SYDNEY },
        approver,
        {
          afterRead: async (tx) => {
            await tx`
              update app.notices set updated_at = ${later}
              where org_id = ${a1.orgId}::uuid and community_id = ${a1.communityId}::uuid
                and id = ${id}::uuid
            `;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "stale" });
    expect(await raw(id)).toEqual(before);
    expect((await raw(id))?.approval_status).toBe("pending");
  });
});

// ---------------------------------------------------------------------------------------------

describe("delete", () => {
  it("pin 39: 101 ids are refused before any database work; 100 are accepted", async () => {
    const untouched = createNoticesRepository({
      sql: new Proxy({} as Sql, {
        get() {
          throw new Error("the database was touched");
        },
      }),
      now: () => clock,
    });
    const ids = Array.from({ length: NOTICE_BULK_DELETE_MAX + 1 }, () => randomUUID());
    await expect(
      untouched.deleteMany(a1, ids, undefined, { actorUserId: MANAGER_ID }),
    ).rejects.toMatchObject({ code: "too_many" });
    expect(
      await repo.deleteMany(a1, ids.slice(0, NOTICE_BULK_DELETE_MAX), undefined, {
        actorUserId: MANAGER_ID,
      }),
    ).toBe(0);
    await expect(
      repo.deleteMany(a1, [], undefined, { actorUserId: MANAGER_ID }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.deleteMany(a1, ["not-a-uuid"], undefined, { actorUserId: MANAGER_ID }),
    ).rejects.toMatchObject({
      code: "invalid_input",
    });
  });

  it("returns the number actually deleted and counts a repeated id once", async () => {
    const one = await seed(a1);
    const two = await seed(a1);
    const ghost = randomUUID();
    expect(
      await repo.deleteMany(a1, [one, one.toUpperCase(), two, ghost], undefined, {
        actorUserId: MANAGER_ID,
      }),
    ).toBe(2);
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------

describe("duplicate", () => {
  it("pin 26: the copy is inactive, unpinned, dated today, without expiry, titled with the suffix, by the actor", async () => {
    const source = await seed(a1, {
      title: "A".repeat(30),
      html: "<p>Source text.</p>",
      link: "https://example.org/source",
      category: "ministry",
      priority: "high",
      publishDate: shift(TODAY, -10),
      expiryDate: shift(TODAY, -2),
      pinnedAt: T0,
      views: 9,
      approval: "approved",
    });
    tick();
    const copy = await repo.duplicate(a1, { id: source, timeZone: SYDNEY }, both);
    expect(copy).toMatchObject({
      title: `${"A".repeat(23)} (Copy)`,
      html: "<p>Source text.</p>",
      link: "https://example.org/source",
      category: "ministry",
      priority: "high",
      publishDate: TODAY,
      expiryDate: null,
      isActive: false,
      pinnedAt: null,
      authorUserId: OTHER_APPROVER_ID,
      views: 0,
      createdAt: clock,
      updatedAt: clock,
    });
    expect(copy.id).not.toBe(source);
    expect((await raw(source))?.pinned_at).toEqual(T0);
  });

  it("pin 100: approval follows the source first, then the caller; the stored row has no approver for a Pending copy", async () => {
    const approvedSource = await seed(a1, { approval: "approved" });
    const pendingSource = await seed(a1, { approval: "pending" });
    const rejectedSource = await seed(a1, { approval: "rejected", rejectReason: "Why not" });

    // Positive control: an Approved source copied by an approver gives an Approved copy.
    const control = await repo.duplicate(a1, { id: approvedSource, timeZone: SYDNEY }, both);
    expect(control).toMatchObject({
      approval: "approved",
      approvedBy: OTHER_APPROVER_ID,
      approvedAt: clock,
      isActive: false,
    });
    const managerCopy = await repo.duplicate(a1, { id: approvedSource, timeZone: SYDNEY }, manager);
    expect(managerCopy).toMatchObject({ approval: "pending", approvedBy: null, approvedAt: null });

    for (const actor of [both, approver, manager]) {
      for (const source of [pendingSource, rejectedSource]) {
        const copy = await repo.duplicate(a1, { id: source, timeZone: SYDNEY }, actor);
        expect(copy).toMatchObject({
          approval: "pending",
          approvedBy: null,
          approvedAt: null,
          rejectReason: null,
        });
        expect(await raw(copy.id)).toMatchObject({
          approval_status: "pending",
          approved_by: null,
          approved_at: null,
          reject_reason: null,
        });
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe("hooks, usage, audit names and logs", () => {
  it("pin 44: a hook that throws rolls the write back, for every write", async () => {
    // create
    await expect(
      repo.create(a1, fields({ title: "Never saved" }), approver, failingHook()),
    ).rejects.toThrow("audit down");
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(0);

    // update
    const pending = await repo.create(a1, fields({ title: "Kept" }), manager);
    tick();
    await expect(
      repo.update(a1, updateOf(pending, { title: "Changed" }), manager, failingHook()),
    ).rejects.toThrow("audit down");
    expect((await raw(pending.id))?.title).toBe("Kept");

    // approve and reject
    await expect(
      repo.approve(
        a1,
        { id: pending.id, expectedUpdatedAt: pending.updatedAt, timeZone: SYDNEY },
        approver,
        failingHook(),
      ),
    ).rejects.toThrow("audit down");
    expect((await raw(pending.id))?.approval_status).toBe("pending");
    await expect(
      repo.reject(
        a1,
        { id: pending.id, expectedUpdatedAt: pending.updatedAt, reason: "No", timeZone: SYDNEY },
        approver,
        failingHook(),
      ),
    ).rejects.toThrow("audit down");
    expect((await raw(pending.id))?.approval_status).toBe("pending");

    // pin and unpin
    await expect(repo.pin(a1, { id: pending.id, timeZone: SYDNEY }, failingHook())).rejects.toThrow(
      "audit down",
    );
    expect((await raw(pending.id))?.pinned_at).toBeNull();
    const pinned = await seed(a1, { pinnedAt: T0 });
    await expect(repo.unpin(a1, { id: pinned, timeZone: SYDNEY }, failingHook())).rejects.toThrow(
      "audit down",
    );
    expect((await raw(pinned))?.pinned_at).toEqual(T0);

    // duplicate
    await expect(
      repo.duplicate(a1, { id: pending.id, timeZone: SYDNEY }, approver, failingHook()),
    ).rejects.toThrow("audit down");
    expect((await repo.list(a1, { timeZone: SYDNEY })).total).toBe(2);

    // delete
    await expect(
      repo.deleteMany(a1, [pending.id], failingDeleteHook(), { actorUserId: MANAGER_ID }),
    ).rejects.toThrow("audit down");
    expect(await raw(pending.id)).toBeDefined();
  });

  it("pin 44: the hook receives the transaction and the saved record, and deleteMany the deleted ids", async () => {
    const seen: string[] = [];
    const created = await repo.create(a1, fields({ title: "Hooked" }), approver, {
      onCommitting: async (tx, record) => {
        seen.push(record.title);
        // The row is already visible inside the same transaction.
        const rows = await tx<{ n: string }[]>`
          select count(*)::text as n from app.notices where id = ${record.id}::uuid
        `;
        seen.push(`rows:${rows[0]?.n}`);
      },
    });
    expect(seen).toEqual(["Hooked", "rows:1"]);
    let deletedIds: readonly string[] = [];
    await repo.deleteMany(
      a1,
      [created.id],
      {
        onCommitting: (_tx, ids) => {
          deletedIds = ids;
          return Promise.resolve();
        },
      },
      { actorUserId: MANAGER_ID },
    );
    expect(deletedIds).toEqual([created.id]);
  });

  it("pin 42: usage is recorded for create, update and duplicate and not for approve, reject, pin, view or delete", async () => {
    const usage: NoticeWriteHooks = {
      onCommitting: (tx) => recordNoticeUsage(tx, clock),
    };
    const audit: NoticeWriteHooks = { onCommitting: () => Promise.resolve() };

    expect(await usageCount(a1)).toBe(0);
    const created = await inRequest(() => repo.create(a1, fields(), manager, usage));
    expect(await usageCount(a1)).toBe(1);
    tick();
    const updated = await inRequest(() =>
      repo.update(a1, updateOf(created, { title: "Edited" }), manager, usage),
    );
    expect(await usageCount(a1)).toBe(2);
    await inRequest(() => repo.duplicate(a1, { id: created.id, timeZone: SYDNEY }, manager, usage));
    expect(await usageCount(a1)).toBe(3);

    tick();
    const approved = await repo.approve(
      a1,
      { id: created.id, expectedUpdatedAt: updated.updatedAt, timeZone: SYDNEY },
      approver,
      audit,
    );
    tick();
    const rejected = await repo.reject(
      a1,
      { id: created.id, expectedUpdatedAt: approved.updatedAt, reason: "No", timeZone: SYDNEY },
      approver,
      audit,
    );
    expect(rejected.approval).toBe("rejected");
    await repo.pin(a1, { id: created.id, timeZone: SYDNEY }, audit);
    await repo.unpin(a1, { id: created.id, timeZone: SYDNEY }, audit);
    await repo.view(a1, { id: created.id, timeZone: SYDNEY });
    await repo.deleteMany(
      a1,
      [created.id],
      { onCommitting: () => Promise.resolve() },
      { actorUserId: MANAGER_ID },
    );
    expect(await usageCount(a1)).toBe(3);
    expect(await usageCount(b1)).toBe(0);
  });

  it("registers all seven audit actions and purposes, each with exactly three segments", () => {
    expect(engagementPublic.NoticesError).toBe(NoticesError);
    const names = [
      "engagement.notice.saved",
      "engagement.notice.approved",
      "engagement.notice.rejected",
      "engagement.notice.pinned",
      "engagement.notice.unpinned",
      "engagement.notice.duplicated",
      "engagement.notice.deleted",
    ];
    for (const name of names) {
      expect(name.split(".")).toHaveLength(3);
      expect(isAuditAction(name), name).toBe(true);
      expect(isAuditPurpose(name), name).toBe(true);
    }
    expect(engagementPublic.NOTICE_TITLE_MAX).toBe(30);
    expect(typeof engagementPublic.createNoticesRepository).toBe("function");
    expect(typeof engagementPublic.recordNoticeUsage).toBe("function");
  });

  it("rule 5: logs carry a notice id, an outcome and an error class, never a title, description, link or reason", async () => {
    const created = await repo.create(
      a1,
      fields({ title: SENTINEL_TITLE, html: `<p>${SENTINEL_BODY}</p>`, link: SENTINEL_LINK }),
      manager,
    );
    tick();
    await repo.update(a1, updateOf(created, { title: SENTINEL_TITLE + "2" }), manager);
    await repo
      .update(a1, updateOf(created, { title: "From stale" }), manager)
      .catch(() => undefined);
    await repo
      .create(a1, fields({ title: "x".repeat(40) + SENTINEL_TITLE }), manager)
      .catch(() => undefined);
    await repo
      .create(a1, fields({ title: SENTINEL_TITLE }), manager, {
        onCommitting: () =>
          Promise.reject(new Error(`audit down ${SENTINEL_TITLE} ${SENTINEL_BODY}`)),
      })
      .catch(() => undefined);
    const current = await repo.get(a1, { id: created.id, timeZone: SYDNEY });
    await repo.reject(
      a1,
      {
        id: created.id,
        expectedUpdatedAt: current.updatedAt,
        reason: SENTINEL_REASON,
        timeZone: SYDNEY,
      },
      approver,
    );
    await repo.list(a1, { timeZone: SYDNEY, search: SENTINEL_BODY });
    await repo.deleteMany(a1, [created.id], undefined, { actorUserId: MANAGER_ID });
    await repo
      .duplicate(a1, { id: randomUUID(), timeZone: SYDNEY }, manager)
      .catch(() => undefined);

    expect(logs.length).toBeGreaterThan(0);
    const text = JSON.stringify(logs);
    expect(text).not.toContain("SENTINEL");
    expect(text).not.toContain("sentinel");
    expect(text).not.toContain("audit down");
    expect(logs.some((l) => l.outcome === "ok" && l.noticeId === created.id)).toBe(true);
    expect(logs.some((l) => l.errorClass === "NoticesError")).toBe(true);
    expect(logs.some((l) => l.errorClass === "Error")).toBe(true);
    for (const entry of logs) {
      expect(
        Object.keys(entry).every((k) =>
          ["event", "noticeId", "outcome", "errorClass", "count"].includes(k),
        ),
      ).toBe(true);
    }
  });

  it("a logger that throws never breaks an operation", async () => {
    const noisy = createNoticesRepository({
      sql: app,
      now: () => clock,
      logger: {
        log: () => {
          throw new Error("logger down");
        },
      },
    });
    const created = await noisy.create(a1, fields(), manager);
    expect(created.title).toBe("Parish picnic");
  });
});

describe("readPublic: the engagement.notices collection", () => {
  const MINOR = "Ava Testchild, 4";
  const REASON = "REASON-" + "SENTINEL";

  /** Seeds one live notice per scope, and an excluded one of each kind that names the minor. */
  async function seedCommunity(
    scope: Scope,
    label: string,
    withExcluded: boolean,
  ): Promise<{ pinned: string; linked: string }> {
    const pinned = await seed(scope, {
      title: `${label} pinned`,
      pinnedAt: new Date(T0.getTime() - 3_600_000),
      publishDate: shift(TODAY, -2),
    });
    const linked = await seed(scope, {
      title: `${label} linked`,
      link: "https://example.org/linked",
      publishDate: TODAY,
    });
    if (withExcluded) {
      const minor = { title: `Baptism of ${MINOR}`, html: `<p>${MINOR}</p>` };
      await seed(scope, { ...minor, approval: "pending" });
      await seed(scope, { ...minor, approval: "rejected", rejectReason: REASON });
      await seed(scope, { ...minor, isActive: false });
      await seed(scope, { ...minor, publishDate: TOMORROW });
      await seed(scope, { ...minor, publishDate: shift(TODAY, -5), expiryDate: YESTERDAY });
    }
    return { pinned, linked };
  }

  it("returns only the live notices of the scope, in order, with the allow-listed keys", async () => {
    const own = await seedCommunity(a1, "A1", true);
    await seedCommunity(a2, "A2", true);
    await seedCommunity(b1, "B1", true);

    const items = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(items.map((i) => i.id)).toEqual([own.pinned, own.linked]);
    expect(items.map((i) => i.title)).toEqual(["A1 pinned", "A1 linked"]);
    expect(items[0]).toEqual({
      id: own.pinned,
      title: "A1 pinned",
      html: "<p>Seeded text.</p>",
      category: "general",
      priority: "medium",
      date: shift(TODAY, -2),
      pinned: true,
    });
    expect(items[1]).toEqual({
      id: own.linked,
      title: "A1 linked",
      html: "<p>Seeded text.</p>",
      category: "general",
      priority: "medium",
      date: TODAY,
      pinned: false,
      link: "https://example.org/linked",
    });
    const text = JSON.stringify(items);
    expect(text).not.toContain("Ava");
    expect(text).not.toContain("Testchild");
    expect(text).not.toContain(REASON);
    expect(text).not.toContain(MANAGER_ID);
    expect(text).not.toContain(APPROVER_ID);
    expect(text).not.toContain(a1.orgId);
    expect(text).not.toContain(a1.communityId);

    // The same call for the other scopes answers their own notices, never A1's.
    expect((await repo.readPublic(a2, { timeZone: SYDNEY })).map((i) => i.title)).toEqual([
      "A2 pinned",
      "A2 linked",
    ]);
    expect((await repo.readPublic(b1, { timeZone: SYDNEY })).map((i) => i.title)).toEqual([
      "B1 pinned",
      "B1 linked",
    ]);
  });

  it("each live condition holds in the database query too", async () => {
    const keep = await seed(a1, { title: "Live" });
    await seed(a1, { title: "Pending", approval: "pending" });
    await seed(a1, { title: "Rejected", approval: "rejected", rejectReason: REASON });
    await seed(a1, { title: "Inactive", isActive: false });
    await seed(a1, { title: "Scheduled", publishDate: TOMORROW });
    await seed(a1, { title: "Expired", publishDate: shift(TODAY, -3), expiryDate: YESTERDAY });
    // The boundaries are inclusive.
    const publishToday = await seed(a1, { title: "Publish today", publishDate: TODAY });
    const expiresToday = await seed(a1, {
      title: "Expires today",
      publishDate: shift(TODAY, -3),
      expiryDate: TODAY,
    });
    const items = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(new Set(items.map((i) => i.id))).toEqual(new Set([keep, publishToday, expiresToday]));
  });

  it("pin 55: is scoped to one community of one organisation, even on a connection that bypasses row level security", async () => {
    const own = await seed(a1, { title: "Own" });
    const sameOrgOtherCommunity = await seed(a2, { title: "Other community" });
    const otherOrg = await seed(b1, { title: "Other organisation" });
    // Rows that sit under another organisation's id with this community's id, and the reverse,
    // so each predicate is the only thing keeping its row out.
    const wrongOrgRightCommunity = await plant(b1.orgId, a1.communityId, "Wrong organisation");
    const rightOrgOtherCommunity = await plant(a1.orgId, b1.communityId, "Wrong community");

    for (const sql of [app, direct]) {
      const reader = build(sql);
      // Positive control: the same call reaches its own row.
      const items = await reader.readPublic(a1, { timeZone: SYDNEY });
      expect(items.map((i) => i.id)).toEqual([own]);
      expect((await reader.readPublic(a2, { timeZone: SYDNEY })).map((i) => i.id)).toEqual([
        sameOrgOtherCommunity,
      ]);
      expect((await reader.readPublic(b1, { timeZone: SYDNEY })).map((i) => i.id)).toEqual([
        otherOrg,
      ]);
    }
    const bypassing = build(direct);
    const mixed = await bypassing.readPublic(
      { orgId: a1.orgId, communityId: b1.communityId },
      { timeZone: SYDNEY },
    );
    expect(mixed.map((i) => i.id)).toEqual([rightOrgOtherCommunity]);
    const mixedOther = await bypassing.readPublic(
      { orgId: b1.orgId, communityId: a1.communityId },
      { timeZone: SYDNEY },
    );
    expect(mixedOther.map((i) => i.id)).toEqual([wrongOrgRightCommunity]);
    expect((await bypassing.readPublic(a1, { timeZone: SYDNEY })).map((i) => i.id)).not.toContain(
      wrongOrgRightCommunity,
    );
  });

  it("moving the injected clock one day changes the answer and writes nothing", async () => {
    const stays = await seed(a1, { title: "Stays", publishDate: shift(TODAY, -4) });
    const expiresToday = await seed(a1, {
      title: "Expires today",
      publishDate: shift(TODAY, -4),
      expiryDate: TODAY,
    });
    const startsTomorrow = await seed(a1, { title: "Starts tomorrow", publishDate: TOMORROW });
    const before = await snapshot();

    const today = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(new Set(today.map((i) => i.id))).toEqual(new Set([stays, expiresToday]));

    tick(24 * 60 * 60 * 1000);
    const tomorrow = await repo.readPublic(a1, { timeZone: SYDNEY });
    expect(new Set(tomorrow.map((i) => i.id))).toEqual(new Set([stays, startsTomorrow]));

    expect(await snapshot()).toBe(before);
  });

  it("pin 57: the default zone is Australia/Sydney and the given zone is honoured", async () => {
    // 06:00 on the next day in Sydney, 20:00 on TODAY in UTC, 13:00 on TODAY in Los Angeles.
    clock = new Date(T0.getTime() + 18 * 60 * 60 * 1000);
    const sydneyDay = todayInZone(clock, SYDNEY);
    expect(sydneyDay).toBe(TOMORROW);
    expect(todayInZone(clock, "UTC")).toBe(TODAY);
    expect(todayInZone(clock, LOS_ANGELES)).toBe(TODAY);
    const onSydneyDay = await seed(a1, { title: "Dated the Sydney day", publishDate: sydneyDay });
    const before = await snapshot();

    // The default is Sydney: the notice is live.
    expect((await repo.readPublic(a1)).map((i) => i.id)).toEqual([onSydneyDay]);
    expect((await repo.readPublic(a1, {})).map((i) => i.id)).toEqual([onSydneyDay]);
    expect((await repo.readPublic(a1, { timeZone: SYDNEY })).map((i) => i.id)).toEqual([
      onSydneyDay,
    ]);
    // One instant, other zones: the same notice is still scheduled there.
    expect(await repo.readPublic(a1, { timeZone: LOS_ANGELES })).toEqual([]);
    expect(await repo.readPublic(a1, { timeZone: "UTC" })).toEqual([]);
    expect(await snapshot()).toBe(before);
  });

  it("refuses a time zone that does not exist, and a scope that is not two UUIDs", async () => {
    await expect(repo.readPublic(a1, { timeZone: "Mars/Olympus" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      repo.readPublic({ orgId: "not-a-uuid", communityId: a1.communityId }),
    ).rejects.toMatchObject({ code: "invalid_input" });
    await expect(
      repo.readPublic({ orgId: a1.orgId, communityId: "x" }, { timeZone: SYDNEY }),
    ).rejects.toBeInstanceOf(NoticesError);
  });

  it("an empty community answers an empty list", async () => {
    expect(await repo.readPublic(a1, { timeZone: SYDNEY })).toEqual([]);
  });
});

// A NoticeStatus list is the same sequence the filter accepts.
describe("status list", () => {
  it("the six statuses are the ones the filter takes", () => {
    const statuses: readonly NoticeStatus[] = NOTICE_STATUSES;
    expect(statuses).toEqual(["pending", "rejected", "scheduled", "live", "expired", "inactive"]);
  });
});

describe("dashboard: recent notices read", () => {
  function ids(rows: { id: string }[]): string[] {
    return rows.map((r) => r.id);
  }

  it("dash pin 11: recent notices stay in their organisation and community, even on a connection bypassing RLS", async () => {
    // Four pairs: own (organisation, community), the same organisation's other community, another
    // organisation's community, and the two mixed pairs planted on the direct connection.
    const own = await seed(a1, { title: "Own" });
    const sameOrgOtherCommunity = await seed(a2, { title: "Other community" });
    const otherOrg = await seed(b1, { title: "Other organisation" });
    const mixedA = await plant(a1.orgId, b1.communityId, "Mixed one");
    const mixedB = await plant(b1.orgId, a1.communityId, "Mixed two");

    // Positive control: each scope reaches its own rows on either connection.
    for (const sql of [app, direct]) {
      expect(ids(await build(sql).recent(a1, SYDNEY))).toEqual([own]);
      expect(ids(await build(sql).recent(a2, SYDNEY))).toEqual([sameOrgOtherCommunity]);
      expect(ids(await build(sql).recent(b1, SYDNEY))).toEqual([otherOrg]);
    }
    const bypassing = build(direct);
    expect(
      ids(await bypassing.recent({ orgId: a1.orgId, communityId: b1.communityId }, SYDNEY)),
    ).toEqual([mixedA]);
    expect(
      ids(await bypassing.recent({ orgId: b1.orgId, communityId: a1.communityId }, SYDNEY)),
    ).toEqual([mixedB]);
  });

  it("dash pin 13: only live notices show: pending, rejected, inactive, expired and scheduled rows are left out", async () => {
    const live = await seed(a1, { title: "Live" });
    await seed(a1, { title: "Pending", approval: "pending" });
    await seed(a1, { title: "Rejected", approval: "rejected", rejectReason: "Not suitable." });
    await seed(a1, { title: "Inactive", isActive: false });
    await seed(a1, { title: "Expired", publishDate: shift(TODAY, -3), expiryDate: YESTERDAY });
    await seed(a1, { title: "Scheduled", publishDate: TOMORROW });

    expect(ids(await repo.recent(a1, SYDNEY))).toEqual([live]);
  });

  it("a notice published on 1 January is live at 2026-12-31T13:30Z, because that is 1 January in Sydney", async () => {
    clock = new Date("2026-12-31T13:30:00.000Z");
    const newYear = await seed(a1, { title: "New Year", publishDate: "2027-01-01" });
    await seed(a1, { title: "Next week", publishDate: "2027-01-08" });

    expect(ids(await repo.recent(a1, SYDNEY))).toEqual([newYear]);
  });

  it("lists the three newest live notices by creation, a pinned older one does not jump ahead, and an empty list when there are none", async () => {
    expect(await repo.recent(a1, SYDNEY)).toEqual([]);
    await seed(a1, {
      title: "Old and pinned",
      createdAt: new Date("2026-06-01T00:00:00.000Z"),
      pinnedAt: clock,
    });
    const middle = await seed(a1, {
      title: "Middle",
      createdAt: new Date("2026-06-05T00:00:00.000Z"),
    });
    const newer = await seed(a1, {
      title: "Newer",
      createdAt: new Date("2026-06-08T00:00:00.000Z"),
    });
    const newest = await seed(a1, {
      title: "Newest",
      createdAt: new Date("2026-06-09T00:00:00.000Z"),
    });

    const rows = await repo.recent(a1, SYDNEY);
    expect(ids(rows)).toEqual([newest, newer, middle]);
    expect(rows[0]).toEqual({
      id: newest,
      title: "Newest",
      excerpt: "Seeded text.",
      createdAt: new Date("2026-06-09T00:00:00.000Z"),
    });
  });

  it("dash pin 39: recent notices refuse an unknown zone", async () => {
    await expect(repo.recent(a1, "Not/AZone")).rejects.toMatchObject({ code: "invalid_input" });
  });
});
