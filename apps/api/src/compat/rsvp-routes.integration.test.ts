import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, withAppTransaction } from "@community-hub/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createGate } from "../gate.js";
import { ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { NOT_AVAILABLE_MESSAGE, TOO_MANY_MESSAGE } from "./router.js";
import { DEACTIVATED_MESSAGE, compatAuthRoutes } from "./auth-routes.js";
import { FULL_MESSAGE, NOT_FOUND_MESSAGE, compatRsvpRoutes } from "./rsvp-routes.js";

// Task 4 of the mobile RSVPs plan: the legacy RSVP, My RSVPs and my-status calls through the real
// routes, over a real database. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;
const UNAUTHENTICATED = { message: "Unauthenticated." };
const day = (offset: number): string =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe("compat RSVP routes, real database", { timeout: 180_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes([
      ...compatAuthRoutes(h.compatDeps, h.handlers),
      ...compatRsvpRoutes(h.compatDeps, h.handlers),
    ]);
  });
  afterAll(async () => {
    await h.stop();
  });

  async function event(
    w: W,
    over: {
      title?: string;
      capacity?: number | null;
      status?: "draft" | "published";
      requireRsvp?: boolean;
      startOffset?: number;
    } = {},
  ): Promise<string> {
    const id = newId();
    const status = over.status ?? "published";
    const publishAt = status === "published" ? new Date(Date.now() - 3_600_000) : null;
    const offset = over.startOffset ?? 3;
    await withAppTransaction(h.direct, w, async (tx) => {
      await tx`
        insert into app.events (
          org_id, community_id, id, title, description, categories, tags,
          start_date, start_time, end_date, end_time, location_type,
          address, city, state, postcode, capacity, require_rsvp,
          status, publish_at, views, author_user_id, created_at, updated_at
        ) values (
          ${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid,
          ${over.title ?? "Parish Fete"}, 'Seeded event.', ${["Community"]}::text[], ${[]}::text[],
          ${day(offset)}::date, '11:30'::time, ${day(offset)}::date, '14:30'::time,
          'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
          ${over.capacity ?? null}, ${over.requireRsvp ?? true},
          ${status}, ${publishAt?.toISOString() ?? null}::timestamptz, 0, ${newId()}::uuid, now(), now()
        )
      `;
    });
    return id;
  }

  async function member(w: W) {
    const email = h.address();
    const personId = await h.contact(w, { email });
    const { token, userId } = await h.signIn(w, email);
    return { email, personId, token, userId, auth: { authorization: `Bearer ${token}` } };
  }

  const rsvp = (w: W, id: string, body: unknown, headers: Record<string, string> = {}) =>
    h.call(w, "POST", `/api/mobile-app/events/${id}/rsvp`, { json: body, headers });
  const mine = (w: W, headers: Record<string, string> = {}, query = "") =>
    h.call(w, "GET", `/api/mobile-app/rsvps${query}`, { headers });
  const status = (w: W, id: string, headers: Record<string, string> = {}) =>
    h.call(w, "GET", `/api/mobile-app/events/${id}/my-status`, { headers });

  async function rows(eventId: string) {
    return h.direct<{ person_id: string; status: string; source: string }[]>`
      select person_id::text, status, source from app.event_rsvps
      where event_id = ${eventId}::uuid order by created_at, id
    `;
  }

  it("RSVPs, changes the status, reports my-status and lists My RSVPs, in Laravel's shapes", async () => {
    const w = await h.world("rs-flow");
    const m = await member(w);
    const ev = await event(w, { title: "Parish Fete" });
    const first = await rsvp(w, ev, { name: "Pat", status: "Attending" }, m.auth);
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ success: true, message: "RSVP updated successfully" });
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect((await rsvp(w, ev, { status: "Maybe" }, m.auth)).status).toBe(200);
    expect(await rows(ev)).toEqual([{ person_id: m.personId, status: "maybe", source: "member" }]);
    const mineAnswer = await mine(w, m.auth);
    expect(mineAnswer.status).toBe(200);
    const data = (mineAnswer.json as { success: boolean; data: Record<string, unknown>[] }).data;
    expect(mineAnswer.json).toMatchObject({ success: true });
    expect(data).toHaveLength(1);
    expect(Object.keys(data[0] ?? {}).sort()).toEqual(
      ["date", "event_id", "event_title", "id", "status"].sort(),
    );
    expect(data[0]).toMatchObject({ event_id: ev, event_title: "Parish Fete", status: "Maybe" });
    expect(String(data[0]?.date)).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/);
    expect((await status(w, ev, m.auth)).json).toEqual({
      success: true,
      has_rsvp: true,
      has_ticket: false,
      rsvp_status: "Maybe",
    });
    const other = await event(w);
    expect((await status(w, other, m.auth)).json).toEqual({
      success: true,
      has_rsvp: false,
      has_ticket: false,
      rsvp_status: null,
    });
    // The same calls on /api/v1.
    const v1 = await h.call(w, "GET", "/api/v1/mobile-app/rsvps", { headers: m.auth });
    expect(v1.status).toBe(200);
  });

  it("never changes the contact's name and ignores name, email and booking_type", async () => {
    const w = await h.world("rs-ignore");
    const m = await member(w);
    const ev = await event(w);
    const answer = await rsvp(
      w,
      ev,
      {
        name: "Mallory Other",
        email: "mallory@example.test",
        booking_type: "x",
        status: "Declined",
      },
      m.auth,
    );
    expect(answer.status).toBe(200);
    const persons = await withAppTransaction(
      h.direct,
      w,
      (tx) =>
        tx<{ given_name: string | null; family_name: string | null }[]>`
          select given_name, family_name from app.persons where org_id = ${w.orgId}::uuid
        `,
    );
    expect(persons).toEqual([{ given_name: "Pat", family_name: "Parishioner" }]);
    expect(await rows(ev)).toEqual([
      { person_id: m.personId, status: "declined", source: "member" },
    ]);
  });

  it("formats each RSVP's date as M j, Y in the community's time zone, newest first", async () => {
    const w = await h.world("rs-date");
    const m = await member(w);
    const older = await event(w, { title: "Older" });
    const newer = await event(w, { title: "Newer" });
    const insert = (eventId: string, at: string) =>
      withAppTransaction(h.direct, w, async (tx) => {
        await tx`
          insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
          values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${eventId}::uuid,
            ${m.personId}::uuid, 'attending', 'member', null, ${at}::timestamptz)
        `;
      });
    await insert(older, "2026-03-04T10:00:00Z");
    // 13:30 UTC on 19 Dec is 00:30 on 20 Dec in Sydney (UTC+11).
    await insert(newer, "2026-12-19T13:30:00Z");
    const answer = await mine(w, m.auth);
    const data = (answer.json as { data: { event_title: string; date: string }[] }).data;
    expect(data.map((r) => [r.event_title, r.date])).toEqual([
      ["Newer", "Dec 20, 2026"],
      ["Older", "Mar 4, 2026"],
    ]);
  });

  it("answers 401 {message} for no token, a dead token and a token for another community", async () => {
    const a = await h.world("rs-auth-a");
    const b = await h.world("rs-auth-b");
    const email = h.address();
    await h.contact(a, { email });
    await h.contact(b, { email });
    const inA = await h.signIn(a, email);
    await h.signIn(b, email);
    const ev = await event(b);
    const tokens: (Record<string, string> | undefined)[] = [
      undefined,
      { authorization: "Bearer not-a-token" },
      { authorization: `Bearer ${inA.token}` },
    ];
    for (const headers of tokens) {
      for (const answer of [
        await rsvp(b, ev, { status: "Attending" }, headers),
        await mine(b, headers),
        await status(b, ev, headers),
      ]) {
        expect(answer.status).toBe(401);
        expect(answer.json).toEqual(UNAUTHENTICATED);
      }
    }
    expect(await rows(ev)).toEqual([]);
  });

  it("answers 403 for a deactivated member", async () => {
    const w = await h.world("rs-block");
    const m = await member(w);
    const ev = await event(w);
    await h.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${m.userId}::uuid
    `;
    for (const answer of [
      await rsvp(w, ev, { status: "Attending" }, m.auth),
      await mine(w, m.auth),
      await status(w, ev, m.auth),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.json).toEqual({ success: false, message: DEACTIVATED_MESSAGE });
    }
  });

  it("answers 404 Event not found for an unknown or closed event, and for a draft on my-status", async () => {
    const w = await h.world("rs-404");
    const m = await member(w);
    const ended = await event(w, { startOffset: -3 });
    const noRsvp = await event(w, { requireRsvp: false });
    const draft = await event(w, { status: "draft" });
    for (const id of [ended, noRsvp, draft, newId(), "not-a-uuid"]) {
      const answer = await rsvp(w, id, { status: "Attending" }, m.auth);
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: NOT_FOUND_MESSAGE });
    }
    for (const id of [draft, newId(), "not-a-uuid"]) {
      const answer = await status(w, id, m.auth);
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: NOT_FOUND_MESSAGE });
    }
    // An ended event still answers my-status.
    expect((await status(w, ended, m.auth)).status).toBe(200);
  });

  it("answers 422 for a missing or unknown status, Going included, and writes nothing", async () => {
    const w = await h.world("rs-422");
    const m = await member(w);
    const ev = await event(w);
    const bodies: unknown[] = [
      {},
      { status: "Going" },
      { status: "Not Going" },
      { status: "attending" },
      { status: "" },
      { status: 3 },
      { status: ["Attending"] },
      { status: "constructor" },
      { status: "__proto__" },
      { status: "toString" },
    ];
    for (const body of bodies) {
      const answer = await rsvp(w, ev, body, m.auth);
      expect(answer.status, JSON.stringify(body)).toBe(422);
      expect(answer.json).toEqual({
        message: "The selected status is invalid.",
        errors: { status: ["The selected status is invalid."] },
      });
    }
    const empty = await h.call(w, "POST", `/api/mobile-app/events/${ev}/rsvp`, {
      raw: "not json",
      headers: m.auth,
    });
    expect(empty.status).toBe(422);
    expect(await rows(ev)).toEqual([]);
    // The auth answer comes before validation.
    expect((await rsvp(w, ev, { status: "Going" })).status).toBe(401);
  });

  it("answers 422 with Laravel's capacity words when the event is full", async () => {
    const w = await h.world("rs-full");
    const a = await member(w);
    const b = await member(w);
    const ev = await event(w, { capacity: 1 });
    expect((await rsvp(w, ev, { status: "Attending" }, a.auth)).status).toBe(200);
    const full = await rsvp(w, ev, { status: "Attending" }, b.auth);
    expect(full.status).toBe(422);
    expect(full.json).toEqual({ success: false, message: FULL_MESSAGE });
    expect(FULL_MESSAGE).toBe("Sorry, this event has reached full capacity.");
  });

  it("answers 429 over 20 RSVPs a minute", { timeout: 60_000 }, async () => {
    const w = await h.world("rs-rate");
    const m = await member(w);
    const ev = await event(w);
    // The limiter counts in whole clock minutes. If the 21 calls crossed into the next minute, the
    // count would start again and the last one would pass, so start them early in a minute.
    const leftInMinute = 60_000 - (Date.now() % 60_000);
    if (leftInMinute < 20_000) {
      await new Promise((resolve) => setTimeout(resolve, leftInMinute + 50));
    }
    for (let n = 0; n < 20; n += 1) {
      expect((await rsvp(w, ev, { status: "Attending" }, m.auth)).status).toBe(200);
    }
    const over = await rsvp(w, ev, { status: "Attending" }, m.auth);
    expect(over.status).toBe(429);
    expect(over.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
  });

  it("answers 404 for a community without the events module", async () => {
    const w = await h.world("rs-noeng", true, false);
    const ev = await event(w);
    const m = await member(w);
    for (const answer of [
      await rsvp(w, ev, { status: "Attending" }, m.auth),
      await mine(w, m.auth),
      await status(w, ev, m.auth),
    ]) {
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
    }
  });

  it("is served on community hosts only: the real gate answers 404 on the API hostname", async () => {
    const w = await h.world("rs-host");
    const m = await member(w);
    const ev = await event(w);
    const lines: unknown[] = [];
    const gate = createGate({
      hostnames: {
        api: "au.api.example.test",
        auth: "auth.au.example.test",
        webhooks: "webhooks.au.example.test",
        ops: "ops.au.example.test",
      },
      routes: compatRsvpRoutes(h.compatDeps, h.handlers),
      communityHostZone: ZONE,
      info: (_message, fields) => {
        lines.push(fields);
      },
    });
    const call = async (host: string, method: string, path: string, body?: unknown) =>
      gate({
        request: new Request(`https://api.test${path}`, {
          method,
          headers: {
            "x-community-hub-hostname": host,
            "content-type": "application/json",
            ...m.auth,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        remoteAddress: "10.0.0.8",
      });
    const api = "au.api.example.test";
    expect((await call(api, "GET", "/api/mobile-app/rsvps")).status).toBe(404);
    expect((await call(api, "GET", `/api/mobile-app/events/${ev}/my-status`)).status).toBe(404);
    expect(
      (await call(api, "POST", `/api/mobile-app/events/${ev}/rsvp`, { status: "Attending" }))
        .status,
    ).toBe(404);
    expect(await rows(ev)).toEqual([]);
    // On the community host the same request is served.
    expect((await call(w.host, "GET", "/api/mobile-app/rsvps")).status).toBe(200);
  });

  it("ignores ?email=, and logs the route pattern only", async () => {
    const w = await h.world("rs-log");
    const m = await member(w);
    const ev = await event(w);
    await rsvp(w, ev, { status: "Attending" }, m.auth);
    const stranger = "stranger@example.test";
    h.logs.length = 0;
    const answer = await mine(w, m.auth, `?email=${stranger}`);
    const same = await status(w, ev, m.auth);
    await rsvp(w, ev, { status: "Maybe" }, m.auth);
    expect(answer.status).toBe(200);
    expect((answer.json as { data: unknown[] }).data).toHaveLength(1);
    expect(same.status).toBe(200);
    const lines = h.logs.filter((l) => l.message === "request");
    expect(lines.length).toBe(3);
    const text = JSON.stringify(h.logs);
    expect(text).toContain("/api/mobile-app/rsvps");
    expect(text).toContain("/api/mobile-app/events/{id}/rsvp");
    expect(text).toContain("/api/mobile-app/events/{id}/my-status");
    for (const secret of [stranger, m.email, ev, w.slug, w.communityId, m.token]) {
      expect(text).not.toContain(secret);
    }
  });
});
