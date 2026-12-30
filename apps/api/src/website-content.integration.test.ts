import { randomUUID } from "node:crypto";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createEventsRepository } from "@community-hub/engagement";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { uploadKey } from "@community-hub/files";
import { jpeg } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import {
  createWebsiteHandler,
  slugFromId,
  type WebsiteCollectionKey,
} from "@community-hub/website-jellycube";
import { TEST_KEYS, signedRequest } from "@community-hub/website-jellycube/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createGate } from "./gate.js";
import { CLOCK, KEY_ARN, REQUEST_ID, createCompatHarness } from "./test-support/compat-harness.js";
import {
  WEBSITE_PAGE_BYTES,
  WEBSITE_PAGE_ITEMS,
  createWebsiteContent,
  type WebsiteContent,
  type WebsiteContentDeps,
} from "./website-content.js";
import { createWebsiteLog, websiteRoutes } from "./website-routes.js";

// One community's public content for its website (spec 2026-12-30-public-content-api), over a real
// database. Everything is synthetic. CLOCK is 13:00 on 14 December 2026 in Sydney.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

const BASE = "https://files.example.test";
const PLAN = ["website.jellycube", "module.engagement"];
const KEYS: readonly WebsiteCollectionKey[] = [
  "engagement.events",
  "engagement.notices",
  "engagement.bulletins",
  "engagement.service_times",
];
const now = () => new Date(CLOCK.getTime());
const stamp = CLOCK.toISOString();

type Scope = { orgId: string; communityId: string };
type Checkout = WebsiteContentDeps["checkout"];

const eventsRepo = () =>
  createEventsRepository({
    sql: h.app as Parameters<typeof createEventsRepository>[0]["sql"],
    // No call here reads a person.
    people: {} as Parameters<typeof createEventsRepository>[0]["people"],
    now,
    pictures: { files: h.filesFor(h.app), publicBaseUrl: BASE },
  });

const deps: WebsiteContentDeps = {
  checkout: h.checkout as Checkout,
  now,
  log: (message, fields) => {
    h.logs.push({ message, fields });
  },
  publicBaseUrl: BASE,
  promoteEventPictures: (scope, options) => eventsRepo().promotePictures(scope, options),
};
const website = createWebsiteContent(deps);

const inRequest = <T>(run: () => Promise<T>) => withRequest({ requestId: REQUEST_ID }, run);
const list = (key: WebsiteCollectionKey, w: Scope, cursor: string | null = null, from = website) =>
  inRequest(() => from.list(key, { communityId: w.communityId, cursor }));
const get = (key: WebsiteCollectionKey, w: Scope, slug: string, from = website) =>
  inRequest(() => from.get(key, { communityId: w.communityId, slug }));
const slugs = (page: { items: readonly { slug: string }[] }) => page.items.map((i) => i.slug);

async function all(key: WebsiteCollectionKey, w: Scope, between?: () => Promise<unknown>) {
  const pages = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<WebsiteContent["list"]>> = await list(key, w, cursor);
    pages.push(page);
    cursor = page.next;
    await between?.();
  } while (cursor !== null && pages.length < 25);
  return { pages, slugs: pages.flatMap(slugs) };
}

let plans = 0;
async function setPlan(w: Scope, keys: readonly string[]): Promise<void> {
  plans += 1;
  const planKey = `synth_wc_${plans}_${h.sfx}`;
  await upsertPlan(h.platform, {
    key: planKey,
    entitlements: keys.map((key) => ({ key, limit: null })),
  });
  await assignPlan(h.platform, { organisationId: w.orgId, planKey, now: CLOCK });
}

async function parish(label: string): Promise<Scope> {
  const w = await h.world(`w${label}`);
  await setPlan(w, PLAN);
  return { orgId: w.orgId, communityId: w.communityId };
}

async function event(
  w: Scope,
  over: {
    title: string;
    start: string;
    end?: string;
    time?: string;
    status?: "published" | "draft";
    publishAt?: string;
  },
): Promise<string> {
  const id = newId();
  const status = over.status ?? "published";
  await h.direct`
    insert into app.events (org_id, community_id, id, title, description, categories, start_date, start_time, end_date,
                            location_type, address, require_rsvp, status, publish_at, views, author_user_id, created_at, updated_at)
    values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${over.title}, 'About it', ${["general"]}::text[],
            ${over.start}::date, ${over.time ?? null}::time, ${over.end ?? over.start}::date,
            'physical', '1 Church St', true, ${status},
            ${status === "published" ? (over.publishAt ?? "2026-12-01T00:00:00Z") : null}::timestamptz,
            987654, ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz)
  `;
  return id;
}

async function bulletin(
  w: Scope,
  over: { title: string; date: string; status?: string; html?: string; key?: string | null },
): Promise<string> {
  const id = newId();
  const status = over.status ?? "published";
  const pdf = over.key !== undefined;
  await h.direct`
    insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at, published_at,
                               public_object_key, views, author_user_id, created_at, updated_at)
    values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${over.title}, ${pdf ? "pdf" : "text"},
            ${pdf ? null : (over.html ?? "<p>Readings</p>")}, ${status}, ${over.date}::date, null,
            ${status === "published" ? `${over.date}T00:00:00Z` : null}::timestamptz,
            ${over.key ?? null}, 987654, ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz)
  `;
  return id;
}

async function notice(
  w: Scope,
  over: {
    title: string;
    date: string;
    expiry?: string;
    pinned?: boolean;
    active?: boolean;
    approved?: boolean;
  },
): Promise<string> {
  const id = newId();
  const approved = over.approved ?? true;
  await h.direct`
    insert into app.notices (org_id, community_id, id, title, body_html, link, category, priority, publish_date, expiry_date,
                             is_active, approval_status, approved_by, approved_at, pinned_at, views, author_user_id, created_at, updated_at)
    values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${over.title}, '<p>Body</p>', null, 'announcement', 'medium',
            ${over.date}::date, ${over.expiry ?? null}::date, ${over.active ?? true}, ${approved ? "approved" : "pending"},
            ${approved ? AUTHOR : null}::uuid, ${approved ? stamp : null}::timestamptz,
            ${over.pinned === true ? stamp : null}::timestamptz, 987654,
            ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz)
  `;
  return id;
}

async function massTimes(w: Scope, html: string): Promise<void> {
  await h.direct`
    insert into app.service_times (org_id, community_id, content_html, version, created_at, updated_at)
    values (${w.orgId}::uuid, ${w.communityId}::uuid, ${html}, 1, ${stamp}::timestamptz, ${stamp}::timestamptz)
  `;
}

/** A confirmed banner with no public copy yet, unless `confirmed` is false. */
async function banner(w: Scope, eventId: string, confirmed = true): Promise<void> {
  const files = h.filesFor(h.app);
  const editor = { userId: AUTHOR, permissions: ["events.manage"] };
  const bytes = jpeg();
  const made = await files.createUpload(w, editor, {
    purpose: "event_picture",
    contentType: "image/jpeg",
    size: bytes.length,
  });
  h.store.put(uploadKey(w, made.uploadId), bytes);
  const fileId = await inRequest(() => files.completeUpload(w, editor, made.uploadId));
  await files.prepareAttach(w, fileId, "event_picture");
  await h.direct`update app.files set status = 'ready' where id = ${fileId}::uuid`;
  await h.direct`
    insert into app.event_pictures (org_id, community_id, id, event_id, role, position, file_id,
                                    no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
    values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${eventId}::uuid, 'banner', 0, ${fileId}::uuid,
            ${confirmed ? stamp : null}::timestamptz, ${confirmed ? AUTHOR : null}::uuid, ${stamp}::timestamptz)
  `;
}

/** One of everything, all public. */
async function fill(w: Scope, name: string): Promise<Record<WebsiteCollectionKey, string>> {
  const ids = {
    event: await event(w, { title: `${name} event`, start: "2026-12-20", time: "09:00" }),
    notice: await notice(w, { title: `${name} notice`, date: "2026-12-10" }),
    bulletin: await bulletin(w, { title: `${name} bulletin`, date: "2026-12-06" }),
  };
  await massTimes(w, `<p>${name} Mass 9am</p>`);
  return {
    "engagement.events": slugFromId(ids.event),
    "engagement.notices": slugFromId(ids.notice),
    "engagement.bulletins": slugFromId(ids.bulletin),
    "engagement.service_times": "service-times",
  };
}

const AUTHOR = randomUUID();

describe("website content, real database", { timeout: 180_000 }, () => {
  beforeAll(() => h.start());
  afterAll(() => h.stop());
  beforeEach(() => {
    h.logs.length = 0;
  });

  it("sends each parish its own content and nothing of another's, in a list and one by one", async () => {
    const a = await parish("a");
    const b = await parish("b");
    // A second community of the first one's organisation: the same plan, another parish.
    const c = { orgId: a.orgId, communityId: newId() };
    await h.platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${c.communityId}::uuid, ${c.orgId}::uuid, ${`wc-c-${h.sfx}`}, 'au')
    `;
    await h.platform`
      insert into platform.community_allocations (community_id, entitlement_key)
      select ${c.communityId}::uuid, unnest(${PLAN}::text[])
    `;
    const parishes = [
      { w: a, name: "Alpha", own: await fill(a, "Alpha") },
      { w: b, name: "Beta", own: await fill(b, "Beta") },
      { w: c, name: "Gamma", own: await fill(c, "Gamma") },
    ];
    for (const { w, name, own } of parishes) {
      for (const key of KEYS) {
        const page = await list(key, w);
        expect(slugs(page), `${name} ${key}`).toEqual([own[key]]);
        expect(page.next).toBeNull();
        expect(JSON.stringify(page.items)).toContain(name);
        expect(await get(key, w, own[key])).toEqual(page.items[0]);
        for (const other of parishes.filter(
          (p) => p.w !== w && key !== "engagement.service_times",
        )) {
          expect(await get(key, w, other.own[key]), `${name} asks for ${other.name}`).toBeNull();
        }
      }
    }
    expect(h.logs).toEqual([]);
  });

  it("sends only what is public now, by the same rule in a list and one by one", async () => {
    const w = await parish("r");
    const shown = {
      "engagement.events": [
        await event(w, { title: "Ongoing", start: "2026-12-10", end: "2026-12-14" }),
        await event(w, { title: "Morning", start: "2026-12-20", time: "09:00" }),
        await event(w, { title: "Evening", start: "2026-12-20", time: "18:00" }),
        await event(w, { title: "All day", start: "2026-12-20" }),
      ],
      "engagement.notices": [
        await notice(w, { title: "Pinned", date: "2026-12-02", pinned: true }),
        await notice(w, { title: "Last day", date: "2026-12-12", expiry: "2026-12-14" }),
        await notice(w, { title: "Older", date: "2026-12-11" }),
      ],
      "engagement.bulletins": [
        await bulletin(w, { title: "Pdf", date: "2026-12-13", key: "p/abc.pdf" }),
        await bulletin(w, { title: "Text", date: "2026-12-06" }),
      ],
    };
    const hidden = {
      "engagement.events": [
        await event(w, { title: "HIDDEN", start: "2026-12-20", status: "draft" }),
        await event(w, { title: "HIDDEN", start: "2026-12-01", end: "2026-12-13" }),
        await event(w, { title: "HIDDEN", start: "2026-12-20", publishAt: "2026-12-15T00:00:00Z" }),
      ],
      "engagement.notices": [
        await notice(w, { title: "HIDDEN", date: "2026-12-12", approved: false }),
        await notice(w, { title: "HIDDEN", date: "2026-12-12", active: false }),
        await notice(w, { title: "HIDDEN", date: "2026-12-15" }),
        await notice(w, { title: "HIDDEN", date: "2026-12-01", expiry: "2026-12-13" }),
      ],
      "engagement.bulletins": [
        await bulletin(w, { title: "HIDDEN", date: "2026-12-12", status: "draft" }),
        await bulletin(w, { title: "HIDDEN", date: "2026-12-20", status: "scheduled" }),
        await bulletin(w, { title: "HIDDEN", date: "2026-12-12", status: "archived" }),
        await bulletin(w, { title: "HIDDEN", date: "2026-12-12", key: null }),
      ],
    };
    for (const key of [
      "engagement.events",
      "engagement.notices",
      "engagement.bulletins",
    ] as const) {
      const page = await list(key, w);
      expect(slugs(page), key).toEqual(shown[key].map(slugFromId));
      expect(JSON.stringify(page)).not.toContain("HIDDEN");
      for (const [index, id] of shown[key].entries()) {
        expect(await get(key, w, slugFromId(id))).toEqual(page.items[index]);
      }
      for (const id of hidden[key]) {
        expect(await get(key, w, slugFromId(id)), key).toBeNull();
      }
      for (const slug of ["", "nothing", "../x", "service-times", slugFromId(newId())]) {
        expect(await get(key, w, slug), `${key} ${slug}`).toBeNull();
      }
    }
    // No Mass times saved: nothing to show, and that is not a fault.
    expect(await list("engagement.service_times", w)).toEqual({ items: [], next: null });
    expect(await get("engagement.service_times", w, "service-times")).toBeNull();
  });

  it("judges today in the parish's own time zone", async () => {
    // Still 13 December in Los Angeles.
    const w = await parish("z");
    const yesterday = await event(w, { title: "Yesterday in Sydney", start: "2026-12-13" });
    expect(slugs(await list("engagement.events", w))).toEqual([]);
    await h.direct`
      insert into app.community_profiles (org_id, community_id, site_title, time_zone, version, updated_at, updated_by_user_id)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, 'Synthetic Parish', 'America/Los_Angeles', 1, now(), ${AUTHOR}::uuid)
    `;
    expect(slugs(await list("engagement.events", w))).toEqual([slugFromId(yesterday)]);
  });

  it("never sends a child, a person, an author, a count or a private file key", async () => {
    const w = await parish("s");
    const own = await fill(w, "Safe");
    const eventId = await event(w, { title: "Children's Mass", start: "2026-12-21" });
    await banner(w, eventId, false);
    const personId = await inRequest(() =>
      withAppTransaction(h.app as Parameters<typeof withAppTransaction>[0], w, async (tx) => {
        const { householdId } = await createHousehold(tx, h.kms, KEY_ARN, {
          now: CLOCK,
          label: "SECRETHOUSE",
          actorUserId: null,
        });
        const made = await createPerson(tx, h.kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId,
          dateOfBirth: "2018-03-04",
          givenName: "SECRETCHILD",
          familyName: "SECRETNAME",
          email: null,
          phone: null,
          actorUserId: null,
          source: "manual",
        });
        return made.personId;
      }),
    );
    await h.direct`
      insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at, source)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${eventId}::uuid, ${personId}::uuid,
              'attending', ${AUTHOR}::uuid, ${stamp}::timestamptz, 'staff')
    `;
    const sent = [];
    for (const key of KEYS) {
      sent.push(await list(key, w), await get(key, w, own[key]));
    }
    const text = JSON.stringify(sent);
    expect(text).toContain("Children's Mass");
    for (const secret of [
      "SECRET",
      personId,
      AUTHOR,
      w.orgId,
      w.communityId,
      "987654",
      "attending",
      "2018-03-04",
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    // Staff has not confirmed the picture shows no children.
    expect(await get("engagement.events", w, slugFromId(eventId))).not.toHaveProperty(
      "fields.image",
    );
  });

  it("reads every item once, page by page, and skips nothing when content changes in between", async () => {
    const w = await parish("p");
    const add = (count: number, day: number) =>
      h.direct`
        insert into app.events (org_id, community_id, id, title, description, categories, start_date, start_time, end_date, status, publish_at,
                                author_user_id, created_at, updated_at)
        select ${w.orgId}::uuid, ${w.communityId}::uuid, gen_random_uuid(), 'E' || n, 'About it', '{general}', date '2026-12-20' + ${day}::int + n / 40,
               case when n % 3 = 0 then null else time '08:00' + (n % 5) * interval '1 hour' end,
               date '2026-12-20' + ${day}::int + n / 40, 'published', ${stamp}::timestamptz, ${AUTHOR}::uuid,
               ${stamp}::timestamptz, ${stamp}::timestamptz
        from generate_series(0, ${count - 1}::int) n
      `;
    await add(250, 0);
    const still = await all("engagement.events", w);
    expect(still.pages.map((page) => page.items.length)).toEqual([100, 100, 50]);
    expect(new Set(still.slugs).size).toBe(250);
    const order = still.pages
      .flatMap((page) => page.items)
      .map((i) => `${String(i.fields["startDate"])} ${String(i.fields["startTime"] ?? "24:00")}`);
    expect(order).toEqual([...order].sort());

    // Three events that were already read go, and an earlier one comes, after each page: by number,
    // the next page would start too late.
    let read = 0;
    const moving = await all("engagement.events", w, async () => {
      await h.direct`
        delete from app.events where community_id = ${w.communityId}::uuid
          and id = any(${still.slugs.slice(read, read + 3).map((slug) => slug.slice(-36))}::uuid[])
      `;
      await event(w, { title: "Early", start: "2026-12-15" });
      read += 3;
    });
    expect(moving.slugs).toEqual(still.slugs);
  });

  it("pages notices and bulletins with the same day, and stops at the 500 newest bulletins", async () => {
    const w = await parish("n");
    await h.direct`
      insert into app.notices (org_id, community_id, id, title, body_html, category, priority, publish_date, is_active,
                               approval_status, approved_by, approved_at, pinned_at, author_user_id, created_at, updated_at)
      select ${w.orgId}::uuid, ${w.communityId}::uuid, gen_random_uuid(), 'N' || n, '<p>Body</p>', 'general', 'low',
             '2026-12-01', true, 'approved', ${AUTHOR}::uuid, ${stamp}::timestamptz,
             case when n % 10 = 0 then ${stamp}::timestamptz end, ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz
      from generate_series(1, 200) n
    `;
    const notices = await all("engagement.notices", w);
    expect(notices.pages.map((page) => page.items.length)).toEqual([100, 100]);
    expect(new Set(notices.slugs).size).toBe(200);

    await h.direct`
      insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, published_at,
                                 author_user_id, created_at, updated_at)
      select ${w.orgId}::uuid, ${w.communityId}::uuid, gen_random_uuid(), 'B' || n, 'text', '<p>Readings</p>', 'published',
             date '2026-12-13' - n / 2, ${stamp}::timestamptz, ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz
      from generate_series(0, 519) n
    `;
    const oldest = await bulletin(w, { title: "Too old", date: "2015-01-04" });
    const bulletins = await all("engagement.bulletins", w);
    expect(bulletins.pages.map((page) => page.items.length)).toEqual([100, 100, 100, 100, 100]);
    expect(new Set(bulletins.slugs).size).toBe(500);
    expect(bulletins.slugs).not.toContain(slugFromId(oldest));
    expect(await get("engagement.bulletins", w, slugFromId(oldest))).toBeNull();
  });

  it("keeps a page under its size, and loses no item to it", async () => {
    const w = await parish("m");
    const html = `<p>${"word ".repeat(18_000)}</p>`;
    for (let day = 1; day <= 70; day += 1) {
      await bulletin(w, {
        title: `B${day}`,
        date: `2026-${day > 35 ? "11" : "10"}-${String((day % 28) + 1).padStart(2, "0")}`,
        html,
      });
    }
    const { pages, slugs: seen } = await all("engagement.bulletins", w);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.items.length).toBeLessThan(WEBSITE_PAGE_ITEMS);
      const size = page.items.reduce((sum, i) => sum + Buffer.byteLength(JSON.stringify(i)), 0);
      expect(size).toBeLessThanOrEqual(WEBSITE_PAGE_BYTES);
    }
    expect(new Set(seen).size).toBe(70);
    expect(seen).toHaveLength(70);
  });

  it("answers an error, never an empty list, whichever step fails", async () => {
    const w = await parish("f");
    const own = await fill(w, "Fault");
    await banner(
      w,
      (
        await h.direct<{ id: string }[]>`
      select id from app.events where community_id = ${w.communityId}::uuid`
      )[0]?.id ?? "",
    );
    await list("engagement.events", w);
    // Fails the nth query, or the nth connection, of a read. Each read is two minutes after the one
    // before it, so the plan is read again and not taken from the entitlements cache.
    let later = 0;
    const failing = (at: { query?: number; checkout?: number }) => {
      const seen = { query: 0, checkout: 0 };
      const step = (kind: "query" | "checkout") => {
        seen[kind] += 1;
        if (seen[kind] === at[kind]) {
          throw new Error("synthetic fault");
        }
      };
      const watch = (sql: object): object =>
        new Proxy(sql, {
          apply(target, self, args: unknown[]) {
            step("query");
            return Reflect.apply(target as () => unknown, self, args);
          },
          get(target, name) {
            const value: unknown = Reflect.get(target, name);
            if (name === "begin") {
              return (run: (tx: object) => unknown) =>
                (value as (run: (tx: object) => unknown) => unknown).call(target, (tx) =>
                  run(watch(tx)),
                );
            }
            return typeof value === "function" ? (value.bind(target) as unknown) : value;
          },
        });
      later += 1;
      const moment = new Date(CLOCK.getTime() + later * 120_000);
      const checkout: Checkout = (role, run) =>
        h.checkout(role, async (sql) => {
          step("checkout");
          return run(watch(sql as object));
        });
      return { seen, website: createWebsiteContent({ ...deps, checkout, now: () => moment }) };
    };
    for (const key of KEYS) {
      const reads = {
        list: (from: WebsiteContent) => list(key, w, null, from),
        get: (from: WebsiteContent) => get(key, w, own[key], from),
      };
      for (const [name, read] of Object.entries(reads)) {
        const healthy = failing({});
        expect(await read(healthy.website)).not.toBeNull();
        expect(healthy.seen.checkout, key).toBeGreaterThanOrEqual(3);
        // The community, six for the plan, two for the scope, then the content.
        expect(healthy.seen.query, key).toBeGreaterThanOrEqual(10);
        for (const kind of ["query", "checkout"] as const) {
          for (let n = 1; n <= healthy.seen[kind]; n += 1) {
            await expect(
              read(failing({ [kind]: n }).website),
              `${key} ${name}, ${kind} ${n}`,
            ).rejects.toThrow("synthetic fault");
          }
        }
      }
    }
  });

  it("answers an error for an unknown or suspended community, a wrong cursor and no file address", async () => {
    const w = await parish("u");
    const own = await fill(w, "Kept");
    for (const key of KEYS) {
      for (const communityId of [newId(), "not-an-id", ""]) {
        const unknown = { orgId: w.orgId, communityId };
        await expect(list(key, unknown)).rejects.toThrow("unknown_community");
        await expect(get(key, unknown, own[key])).rejects.toThrow("unknown_community");
      }
    }
    for (const cursor of ["", "2", "2026-12-20", "x_y", `2026-12-20_${newId()}' or 1=1`]) {
      await expect(list("engagement.events", w, cursor)).rejects.toThrow("bad_cursor");
    }
    const noBase = createWebsiteContent({ ...deps, publicBaseUrl: "" });
    await expect(list("engagement.bulletins", w, null, noBase)).rejects.toThrow("no_file_address");
    await h.direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${w.communityId}::uuid
    `;
    for (const key of KEYS) {
      await expect(list(key, w)).rejects.toThrow("community_suspended");
      await expect(get(key, w, own[key])).rejects.toThrow("community_suspended");
    }
  });

  it("sends nothing when the plan lacks the website or the content, and all of it when read-only", async () => {
    const w = await parish("e");
    const own = await fill(w, "Plan");
    await h.direct`
      update platform.billing_accounts set stripe_status = 'canceled' where organisation_id = ${w.orgId}::uuid
    `;
    for (const key of KEYS) {
      expect(slugs(await list(key, w)), key).toEqual([own[key]]);
    }
    for (const plan of [["website.jellycube"], ["module.engagement"]]) {
      await setPlan(w, plan);
      for (const key of KEYS) {
        expect(await list(key, w), `${plan} ${key}`).toEqual({ items: [], next: null });
        expect(await get(key, w, own[key])).toBeNull();
      }
    }
  });

  it("makes a new event's picture public on the first read, and sends the event without it if that fails", async () => {
    const w = await parish("i");
    const id = await event(w, { title: "Banner", start: "2026-12-20" });
    await banner(w, id);
    const before = h.store.publicObjects.size;
    const broken = createWebsiteContent({
      ...deps,
      promoteEventPictures: () => Promise.reject(new TypeError("synthetic")),
    });
    const without = await list("engagement.events", w, null, broken);
    expect(slugs(without)).toEqual([slugFromId(id)]);
    expect(without.items[0]).not.toHaveProperty("fields.image");
    expect(h.logs).toEqual([
      { message: "events.pictures.promote_failed", fields: { errorClass: "TypeError" } },
    ]);
    // A parish that may not change is left alone.
    const billing = (status: string) => h.direct`
      update platform.billing_accounts set stripe_status = ${status} where organisation_id = ${w.orgId}::uuid
    `;
    await billing("canceled");
    expect((await list("engagement.events", w)).items[0]).not.toHaveProperty("fields.image");
    expect(h.store.publicObjects.size).toBe(before);
    await billing("active");
    const page = await list("engagement.events", w);
    expect(page.items[0]?.fields["image"]).toMatch(/^https:\/\/files\.example\.test\/p\/.+\.jpg$/);
    expect(h.store.publicObjects.size).toBe(before + 1);
    expect(await get("engagement.events", w, slugFromId(id))).toEqual(page.items[0]);
  });

  it("leaves out an item that can't be shown and shortens a long one, naming each by its id only", async () => {
    const w = await parish("l");
    const good = await bulletin(w, { title: "Good", date: "2026-12-06" });
    const blank = await bulletin(w, { title: " ", date: "2026-12-05" });
    const long = await bulletin(w, {
      title: "Long",
      date: "2026-12-04",
      html: "<p>LONGTEXT line</p>".repeat(8_000),
    });
    const page = await list("engagement.bulletins", w);
    expect(slugs(page)).toEqual([good, long].map(slugFromId));
    expect(await get("engagement.bulletins", w, slugFromId(blank))).toBeNull();
    const collection = "engagement.bulletins";
    expect(h.logs).toEqual([
      { message: "website.item.left_out", fields: { collection, itemId: blank } },
      { message: "website.item.shortened", fields: { collection, itemId: long } },
      { message: "website.item.left_out", fields: { collection, itemId: blank } },
    ]);
  });

  describe("over the signed routes", () => {
    const HOST = "au.api.example.test";
    const lines: Record<string, unknown>[] = [];
    const log = createWebsiteLog({
      info: (message, fields) => {
        lines.push({ message, ...fields });
      },
    });
    const gate = createGate({
      hostnames: {
        api: HOST,
        auth: "auth.au.example.test",
        webhooks: "webhooks.au.example.test",
        ops: "ops.au.example.test",
      },
      routes: websiteRoutes({
        handler: createWebsiteHandler({
          keys: TEST_KEYS,
          publicUrl: `https://${HOST}`,
          reads: createWebsiteContent({ ...deps, log }),
          onFault: (fault) => {
            log("website.fault", { ...fault });
          },
        }),
      }),
      info: (message, fields) => {
        lines.push({ message, ...fields });
      },
    });
    // The last page has no `next`.
    type Sent = { items: { slug: string }[]; next?: string };

    async function call(communityId: string, path: string) {
      const request = await signedRequest({ path, communityId, publicUrl: `https://${HOST}` });
      const headers = new Headers(request.headers);
      headers.set("x-community-hub-hostname", HOST);
      const response = await gate({
        request: new Request(request.url, { headers }),
        remoteAddress: "10.0.0.8",
      });
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      return { status: response.status, text, json: JSON.parse(text) as Sent };
    }
    const items = (key: string) => `/collections/${key}/items`;

    beforeEach(() => {
      lines.length = 0;
    });

    it("gives each parish its own content only, on every route, and logs no community or item", async () => {
      const a = await parish("ra");
      const b = await parish("rb");
      const parishes = [
        { w: a, name: "Ratio", own: await fill(a, "Ratio"), other: "Bravo" },
        { w: b, name: "Bravo", own: await fill(b, "Bravo"), other: "Ratio" },
      ];
      const [first, second] = parishes;
      const about = await Promise.all(parishes.map(({ w }) => call(w.communityId, "/collections")));
      expect(about.map((answer) => answer.status)).toEqual([200, 200]);
      expect(about[0]?.text).toBe(about[1]?.text);
      for (const { w, name, own, other } of parishes) {
        const foreign = (w === a ? second : first)?.own;
        for (const key of KEYS) {
          const page = await call(w.communityId, items(key));
          expect(page.status, key).toBe(200);
          expect(page.json.items.map((item) => item.slug)).toEqual([own[key]]);
          expect(page.json.next).toBeUndefined();
          const one = await call(w.communityId, `${items(key)}/${own[key]}`);
          expect(one.status, key).toBe(200);
          for (const { text } of [page, one]) {
            expect(text).toContain(name);
            for (const never of [other, AUTHOR, "987654", w.orgId, w.communityId]) {
              expect(text, never).not.toContain(never);
            }
          }
          if (key !== "engagement.service_times") {
            const asked = await call(w.communityId, `${items(key)}/${foreign?.[key]}`);
            expect(asked.status, `${name} asks for ${other}`).toBe(404);
          }
        }
      }
      const logged = JSON.stringify(lines);
      for (const never of [a.communityId, b.communityId, "Ratio", "Bravo"]) {
        expect(logged, never).not.toContain(never);
      }
      for (const { own } of parishes) {
        expect(logged).not.toContain(own["engagement.events"]);
      }
      expect(lines.every((line) => line.message === "request")).toBe(true);
    });

    it("follows the page address it sends, to the end", async () => {
      const w = await parish("rp");
      const ids = [];
      for (let n = 0; n < WEBSITE_PAGE_ITEMS + 1; n += 1) {
        ids.push(await notice(w, { title: `Notice ${n}`, date: "2026-12-10" }));
      }
      const one = await call(w.communityId, items("engagement.notices"));
      expect(one.json.items).toHaveLength(WEBSITE_PAGE_ITEMS);
      const next = one.json.next ?? "";
      expect(next.startsWith(`https://${HOST}/jellycube/`)).toBe(true);
      const two = await call(w.communityId, next.slice(`https://${HOST}/jellycube`.length));
      expect(two.json.next).toBeUndefined();
      expect([...one.json.items, ...two.json.items].map((item) => item.slug).sort()).toEqual(
        ids.map(slugFromId).sort(),
      );
    });

    it("answers an error for a community it can't serve, and none for a plan without the website", async () => {
      const w = await parish("re");
      const own = await fill(w, "Routes");
      const reads = KEYS.flatMap((key) => [items(key), `${items(key)}/${own[key]}`]);
      for (const path of reads) {
        expect((await call(newId(), path)).status, path).toBe(500);
      }
      expect((await call(w.communityId, `${items("engagement.events")}?cursor=2`)).status).toBe(
        500,
      );
      expect(
        new Set(lines.filter((l) => l.message === "website.fault").map((l) => l.errorCode)),
      ).toEqual(new Set(["UNKNOWN_COMMUNITY", "BAD_CURSOR"]));
      await setPlan(w, ["module.engagement"]);
      for (const key of KEYS) {
        const page = await call(w.communityId, items(key));
        expect([page.status, page.json.items, page.json.next], key).toEqual([200, [], undefined]);
        expect((await call(w.communityId, `${items(key)}/${own[key]}`)).status, key).toBe(404);
      }
      await h.direct`
        update platform.communities set suspended_at = now(), suspended_reason = 'other'
        where id = ${w.communityId}::uuid
      `;
      for (const path of reads) {
        expect((await call(w.communityId, path)).status, path).toBe(500);
      }
    });

    it("names an item that is left out by its id, and never by its title", async () => {
      const w = await parish("rl");
      const blank = await bulletin(w, { title: " ", date: "2026-12-05" });
      const page = await call(w.communityId, items("engagement.bulletins"));
      expect(page.json.items).toEqual([]);
      expect(lines[0]).toEqual({
        message: "website.item.left_out.engagement.bulletins",
        requestId: lines[1]?.requestId,
        itemId: blank,
      });
    });
  });

  it("does not slow down with thousands of old events and notices", async () => {
    const w = await parish("o");
    await h.direct`
      insert into app.events (org_id, community_id, id, title, description, categories, start_date, end_date, status, publish_at, author_user_id, created_at, updated_at)
      select ${w.orgId}::uuid, ${w.communityId}::uuid, gen_random_uuid(), 'Old', 'About it', '{general}', date '2026-12-01' - n % 3000, date '2026-12-01' - n % 3000,
             'published', '2015-01-01', ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz
      from generate_series(1, 20000) n
    `;
    await h.direct`
      insert into app.notices (org_id, community_id, id, title, body_html, category, priority, publish_date, expiry_date, is_active,
                               approval_status, approved_by, approved_at, author_user_id, created_at, updated_at)
      select ${w.orgId}::uuid, ${w.communityId}::uuid, gen_random_uuid(), 'Old', '<p>Body</p>', 'general', 'low', '2020-01-01', '2020-02-01',
             true, 'approved', ${AUTHOR}::uuid, ${stamp}::timestamptz, ${AUTHOR}::uuid, ${stamp}::timestamptz, ${stamp}::timestamptz
      from generate_series(1, 20000) n
    `;
    const own = await fill(w, "New");
    for (const key of ["engagement.events", "engagement.notices"] as const) {
      const started = performance.now();
      expect(slugs(await list(key, w))).toEqual([own[key]]);
      const took = performance.now() - started;
      // Jellycube waits eight seconds.
      expect(took).toBeLessThan(2_000);
    }
  });
});
