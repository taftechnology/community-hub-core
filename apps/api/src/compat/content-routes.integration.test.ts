import { randomUUID } from "node:crypto";

import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { createEventsRepository } from "@community-hub/engagement";
import { uploadKey } from "@community-hub/files";
import { jpeg } from "@community-hub/files/test-support";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, withAppTransaction } from "@community-hub/db";
import { createFormsRateLimiter } from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { CLOCK, KEY_ARN, REQUEST_ID, createCompatHarness } from "../test-support/compat-harness.js";
import {
  clockTime,
  compatContentRoutes,
  longDate,
  monthDate,
  shortDate,
} from "./content-routes.js";

// Task 6 of the mobile compatibility router plan: events, bulletins, notices, Mass Times, articles
// and notifications through the real routes, over a real database. Everything is synthetic.
// CLOCK is 2026-12-14 (Monday) in Sydney.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;
const PATHS = [
  "/mobile-app/events",
  "/mobile-app/bulletins",
  "/mobile-app/notices",
  "/mobile-app/mass-timings",
  "/mobile-app/articles",
  "/mobile-app/notifications",
];
const iso = (d: Date) => d.toISOString();

describe("compat content routes, real database", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await h.start();
    const home: MobileHomePublicDeps = {
      checkout: h.checkout as MobileHomePublicDeps["checkout"],
      now,
      apiHostname: "au.api.example.test",
      log: (message, fields) => {
        h.logs.push({ message, fields });
      },
      config: { limiterKey: new Uint8Array(32).fill(9) },
      publicBaseUrl: "https://files.example.test",
      limiter: (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now,
        }),
      promoteEventPictures: (scope, options) => eventsRepo().promotePictures(scope, options),
    };
    h.setRoutes(compatContentRoutes(h.compatDeps, home));
  });
  afterAll(async () => {
    await h.stop();
  });

  const get = (w: { host: string }, path: string) => h.call(w, "GET", path);

  const now = () => new Date(CLOCK.getTime());
  const eventsRepo = () =>
    createEventsRepository({
      sql: h.app as Parameters<typeof createEventsRepository>[0]["sql"],
      // No call here reads a person.
      people: {} as Parameters<typeof createEventsRepository>[0]["people"],
      now,
      pictures: { files: h.filesFor(h.app), publicBaseUrl: "https://files.example.test" },
    });

  /** A published event with a confirmed banner and no public copy yet: what "due" looks like. */
  async function withBanner(w: W, title: string, start: string): Promise<string> {
    const id = await event(w, { title, start });
    const scope = { orgId: w.orgId, communityId: w.communityId };
    const files = h.filesFor(h.app);
    const editor = { userId: randomUUID(), permissions: ["events.manage"] };
    const bytes = jpeg();
    const created = await files.createUpload(scope, editor, {
      purpose: "event_picture",
      contentType: "image/jpeg",
      size: bytes.length,
    });
    h.store.put(uploadKey(scope, created.uploadId), bytes);
    const fileId = await withRequest({ requestId: REQUEST_ID }, () =>
      files.completeUpload(scope, editor, created.uploadId),
    );
    await files.prepareAttach(scope, fileId, "event_picture");
    await h.direct`update app.files set status = 'ready' where id = ${fileId}::uuid`;
    await h.direct`
      insert into app.event_pictures (org_id, community_id, id, event_id, role, position, file_id,
                                      no_children_confirmed_at, no_children_confirmed_by_user_id, created_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${id}::uuid, 'banner', 0,
              ${fileId}::uuid, ${iso(CLOCK)}::timestamptz, ${editor.userId}::uuid, ${iso(CLOCK)}::timestamptz)
    `;
    return id;
  }

  const images = (answer: { json: unknown }) =>
    (answer.json as { data: { image: string | null }[] }).data.map((e) => e.image);

  it("gives an event its banner's address as image, copying a due one on the first read", async () => {
    const w = await h.world("evp");
    await withBanner(w, "Banner", "2026-12-20");
    await event(w, { title: "Bare", start: "2026-12-21" });
    const before = h.store.publicObjects.size;
    const answer = await get(w, "/api/mobile-app/events");
    expect(answer.status).toBe(200);
    expect(h.store.publicObjects.size).toBe(before + 1);
    const [banner, bare] = images(answer);
    expect(banner).toMatch(/^https:\/\/files\.example\.test\/p\/.+\.jpg$/);
    expect(bare).toBeNull();
    expect(images(await get(w, "/api/mobile-app/events"))).toEqual([banner, null]);
    expect(h.store.publicObjects.size).toBe(before + 1);
  });

  it("copies three due events in one read, soonest first", async () => {
    const w = await h.world("ev4");
    for (const day of ["23", "21", "24", "22"]) {
      await withBanner(w, day, `2026-12-${day}`);
    }
    const before = h.store.publicObjects.size;
    const first = images(await get(w, "/api/mobile-app/events"));
    expect(first.map((image) => image !== null)).toEqual([true, true, true, false]);
    expect(h.store.publicObjects.size).toBe(before + 3);
    const second = images(await get(w, "/api/mobile-app/events"));
    expect(second.every((image) => image !== null)).toBe(true);
  });

  it("copies nothing for a read-only or a suspended community", async () => {
    const readOnly = await h.world("evr");
    const suspended = await h.world("evs");
    await withBanner(readOnly, "Waits", "2026-12-20");
    await withBanner(suspended, "Waits", "2026-12-20");
    await h.direct`
      update platform.billing_accounts set stripe_status = 'canceled'
      where organisation_id = ${readOnly.orgId}::uuid
    `;
    await h.direct`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.communityId}::uuid
    `;
    const before = h.store.publicObjects.size;
    expect(images(await get(readOnly, "/api/mobile-app/events"))).toEqual([null]);
    await get(suspended, "/api/mobile-app/events");
    expect(h.store.publicObjects.size).toBe(before);
  });

  async function event(
    w: W,
    over: {
      title: string;
      start: string;
      end?: string;
      time?: string | null;
      status?: "published" | "draft";
    },
  ): Promise<string> {
    const id = newId();
    const status = over.status ?? "published";
    await h.direct`
      insert into app.events (org_id, community_id, id, title, description, categories, start_date, start_time, end_date,
                              location_type, address, require_rsvp, status, publish_at, author_user_id, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${over.title}, 'About it', ${["general"]}::text[],
              ${over.start}::date, ${over.time ?? null}::time, ${over.end ?? over.start}::date,
              'physical', '1 Church St', true, ${status},
              ${status === "published" ? "2026-12-01T00:00:00Z" : null}::timestamptz,
              ${newId()}::uuid, ${iso(CLOCK)}::timestamptz, ${iso(CLOCK)}::timestamptz)
    `;
    return id;
  }

  async function bulletin(
    w: W,
    over: { title: string; date: string; status?: string; key?: string },
  ): Promise<string> {
    const id = newId();
    const status = over.status ?? "published";
    await h.direct`
      insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at, published_at,
                                 public_object_key, author_user_id, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${over.title}, ${over.key === undefined ? "text" : "pdf"},
              ${over.key === undefined ? "<p>Readings</p>" : null}, ${status}, ${over.date}::date, null,
              ${status === "published" ? `${over.date}T00:00:00Z` : null}::timestamptz,
              ${over.key ?? null}, ${newId()}::uuid, ${iso(CLOCK)}::timestamptz, ${iso(CLOCK)}::timestamptz)
    `;
    return id;
  }

  async function notice(
    w: W,
    over: { title: string; date: string; pinned?: boolean; approved?: boolean },
  ): Promise<string> {
    const id = newId();
    const approved = over.approved ?? true;
    await h.direct`
      insert into app.notices (org_id, community_id, id, title, body_html, link, category, priority, publish_date, expiry_date,
                               is_active, approval_status, approved_by, approved_at, pinned_at, author_user_id, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${over.title}, '<p>Body</p>', 'https://parish.example.test/n',
              'announcement', 'medium', ${over.date}::date, null, true, ${approved ? "approved" : "pending"},
              ${approved ? newId() : null}::uuid, ${approved ? iso(CLOCK) : null}::timestamptz,
              ${over.pinned === true ? iso(CLOCK) : null}::timestamptz,
              ${newId()}::uuid, ${iso(CLOCK)}::timestamptz, ${iso(CLOCK)}::timestamptz)
    `;
    return id;
  }

  it("formats dates and times as Laravel does", () => {
    expect(longDate("2026-12-20")).toBe("Sunday, December 20, 2026");
    expect(monthDate("2026-12-05")).toBe("December 5, 2026");
    expect(shortDate("2026-12-05")).toBe("Dec 5, 2026");
    expect(clockTime("09:00")).toBe("09:00 AM");
    expect(clockTime("00:30")).toBe("12:30 AM");
    expect(clockTime("12:00")).toBe("12:00 PM");
    expect(clockTime("17:45")).toBe("05:45 PM");
  });

  it("lists upcoming and ongoing published events in Laravel's shape, at both paths", async () => {
    const w = await h.world("ev");
    const other = await h.world("evo");
    const later = await event(w, { title: "Later", start: "2026-12-30" });
    const sooner = await event(w, { title: "Sooner", start: "2026-12-20", time: "09:00" });
    const ongoing = await event(w, { title: "Ongoing", start: "2026-12-10", end: "2026-12-15" });
    await event(w, { title: "Past", start: "2026-12-01" });
    await event(w, { title: "Draft", start: "2026-12-25", status: "draft" });
    await event(other, { title: "Elsewhere", start: "2026-12-22" });
    const a = await get(w, "/api/mobile-app/events");
    const b = await get(w, "/api/v1/mobile-app/events");
    expect(a.status).toBe(200);
    expect(b.text).toBe(a.text);
    expect(a.headers.get("cache-control")).toBe("public, max-age=60");
    const data = (a.json as { success: boolean; data: Record<string, unknown>[] }).data;
    expect(data.map((e) => e["id"])).toEqual([ongoing, sooner, later]);
    expect(data[0]).toMatchObject({ badge: "Ongoing", time: "All Day" });
    expect(data[1]).toEqual({
      id: sooner,
      title: "Sooner",
      description: "About it",
      date: "Sunday, December 20, 2026",
      time: "09:00 AM",
      location: "1 Church St",
      badge: "Upcoming",
      image: null,
      require_rsvp: true,
      is_free: true,
      external_ticketing_url: null,
      price: null,
      startDate: "2026-12-20",
      endDate: "2026-12-20",
    });
    expect(a.text).not.toContain("Elsewhere");
  });

  it("lists the latest 20 published bulletins, newest first, the first marked Current", async () => {
    const w = await h.world("bu");
    for (let day = 1; day <= 22; day += 1) {
      await bulletin(w, {
        title: `B${day}`,
        date: `2026-11-${String(day).padStart(2, "0")}`,
      });
    }
    const pdf = await bulletin(w, { title: "Pdf", date: "2026-12-10", key: "pub/abc.pdf" });
    await bulletin(w, { title: "Draft", date: "2026-12-11", status: "draft" });
    const a = await get(w, "/api/mobile-app/bulletins");
    expect(a.status).toBe(200);
    const data = (a.json as { data: Record<string, unknown>[] }).data;
    expect(data).toHaveLength(20);
    expect(data[0]).toEqual({
      id: pdf,
      title: "Pdf",
      date: "December 10, 2026",
      description: "This week's readings, announcements, and parish news",
      pages: 4,
      badge: "Current",
      pdf_url: "https://files.example.test/pub/abc.pdf",
    });
    expect(data[1]).toMatchObject({ title: "B22", badge: null, pdf_url: null });
    expect(a.text).not.toContain("Draft");
  });

  it("lists current notices, pinned first, in Laravel's shape", async () => {
    const w = await h.world("no");
    const fresh = await notice(w, { title: "Fresh", date: "2026-12-12" });
    const pinned = await notice(w, { title: "Pinned", date: "2026-12-02", pinned: true });
    await notice(w, { title: "Pending", date: "2026-12-12", approved: false });
    const a = await get(w, "/api/mobile-app/notices");
    const data = (a.json as { data: Record<string, unknown>[] }).data;
    expect(data.map((n) => n["id"])).toEqual([pinned, fresh]);
    expect(data[0]).toEqual({
      id: pinned,
      title: "Pinned",
      description: "<p>Body</p>",
      date: "Dec 2, 2026",
      category: "Announcement",
      priority: "medium",
      is_pinned: true,
      link: "https://parish.example.test/n",
    });
    expect(a.text).not.toContain("Pending");
  });

  it("answers Mass Times as one HTML string, and an empty string when none is saved", async () => {
    const w = await h.world("mt");
    const none = await get(w, "/api/mobile-app/mass-timings");
    expect(none.json).toEqual({ success: true, data: "" });
    await h.direct`
      insert into app.service_times (org_id, community_id, content_html, version, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, '<p>Sunday 9am</p>', 1, ${iso(CLOCK)}::timestamptz, ${iso(CLOCK)}::timestamptz)
    `;
    const a = await get(w, "/api/mobile-app/mass-timings");
    expect(a.json).toEqual({ success: true, data: "<p>Sunday 9am</p>" });
  });

  it("answers articles and notifications as empty lists", async () => {
    const w = await h.world("em");
    for (const path of ["/api/mobile-app/articles", "/api/v1/mobile-app/notifications"]) {
      const a = await get(w, path);
      expect(a.status).toBe(200);
      expect(a.json).toEqual({ success: true, data: [] });
    }
  });

  it("answers the same 404 for an unentitled community as for an unknown one, on every read", async () => {
    const w = await h.world("noent", false);
    await event(w, { title: "Hidden", start: "2026-12-20" });
    for (const path of PATHS) {
      const a = await get(w, `/api${path}`);
      const b = await get(
        { host: `nosuch-${h.sfx}.${w.host.split(".").slice(1).join(".")}` },
        `/api${path}`,
      );
      expect(a.status, path).toBe(404);
      expect(a.text, path).toBe(b.text);
    }
  });

  it("never lets a child, their contact, guardian link or RSVP into any read", async () => {
    const w = await h.world("minor");
    const eventId = await event(w, { title: "Family Mass", start: "2026-12-20" });
    await bulletin(w, { title: "Weekly", date: "2026-12-10" });
    await notice(w, { title: "Notice", date: "2026-12-12" });
    const child = await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(h.app, w, async (tx) => {
        const household = await createHousehold(tx, h.kms, KEY_ARN, {
          now: CLOCK,
          label: "Quillfeather",
          actorUserId: null,
        });
        await createPerson(tx, h.kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: true,
          householdId: household.householdId,
          dateOfBirth: "1984-02-02",
          givenName: "Guardiana",
          familyName: "Quillfeather",
          email: "guardiana.quillfeather@parish.example.test",
          phone: null,
          actorUserId: null,
        });
        return createPerson(tx, h.kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId: household.householdId,
          dateOfBirth: "2016-05-05",
          givenName: "Minnowby",
          familyName: "Quillfeather",
          email: null,
          phone: null,
          actorUserId: null,
        });
      }),
    );
    await h.direct`
      insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, added_by_user_id, created_at, source)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${eventId}::uuid, ${child.personId}::uuid,
              'attending', ${newId()}::uuid, ${iso(CLOCK)}::timestamptz, 'staff')
    `;
    for (const path of PATHS) {
      const a = await get(w, `/api${path}`);
      expect(a.status, path).toBe(200);
      for (const secret of [
        "Minnowby",
        "Quillfeather",
        "Guardiana",
        "parish.example.test/guard",
        child.personId,
        "attending",
      ]) {
        expect(a.text, `${path} must not contain ${secret}`).not.toContain(secret);
      }
    }
  });
});
