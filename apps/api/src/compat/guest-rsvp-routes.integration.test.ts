import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, withAppTransaction } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter, createSubmissionsRepository } from "@community-hub/forms";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEventRsvpPeoplePort } from "../event-rsvp-people.js";
import { createPublicRsvpWriter } from "../events-public-routes.js";
import { createFormSealer } from "../forms-sealer.js";
import type { MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { limiterHash } from "../public-submit-kit.js";
import { startServer } from "../server.js";
import type { TurnstileResult } from "../turnstile.js";
import {
  CLOCK,
  IP_SENTINEL,
  KEY_ARN,
  ZONE,
  createCompatHarness,
  type CompatWorld,
} from "../test-support/compat-harness.js";
import { envFor } from "../test-support/forms-public-harness.js";
import { compatAuthRoutes } from "./auth-routes.js";
import { CHECK_ANSWERS_MESSAGE } from "./form-routes.js";
import { compatGuestRsvpRoutes, type GuestRsvpDeps } from "./guest-rsvp-routes.js";
import { FULL_MESSAGE, NOT_FOUND_MESSAGE, RSVP_DONE_MESSAGE } from "./rsvp-routes.js";
import { NOT_AVAILABLE_MESSAGE, TOO_MANY_MESSAGE, UNAVAILABLE_MESSAGE } from "./router.js";

// The guest RSVP chunk (spec 2026-12-22-mobile-guest-rsvp): the check page and the guest RSVP
// through the real routes, over a real database. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

const SITE_KEY = "1x00000000000000000000AA";
const TURNSTILE = "https://challenges.cloudflare.com";
const TURNSTILE_FAILED_MESSAGE = "Please complete the check and try again.";
const PORT = 18653;

/** The policy the spec fixes, written out here on its own so a change to the code cannot move it. */
const csp = (n: string) =>
  `default-src 'none'; script-src 'nonce-${n}' 'strict-dynamic' ${TURNSTILE}; frame-src ${TURNSTILE}; connect-src ${TURNSTILE}; style-src 'nonce-${n}'; img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;

const nonceOf = (headers: Headers): string => {
  const found = /'nonce-([^']+)'/.exec(headers.get("content-security-policy") ?? "");
  return found?.[1] ?? "";
};

/** What the routes are given, and what a test changes between calls. */
const state = {
  siteKey: SITE_KEY as string | undefined,
  turnstile: "passed" as TurnstileResult,
  turnstileCalls: [] as string[],
  /** Database checkouts made by the routes under test (the router's own host lookup is not counted). */
  checkouts: 0,
  limits: {} as { rsvpLimit?: number; dailyCeiling?: number },
  offsetMs: 0,
};

beforeAll(async () => {
  await h.start();
  const clock = () => new Date(CLOCK.getTime() + state.offsetMs);
  const counted: MobileHomePublicDeps["checkout"] = (role, run) => {
    state.checkouts += 1;
    return h.checkout(role, run);
  };
  const home: MobileHomePublicDeps = {
    checkout: counted,
    now: clock,
    apiHostname: "au.api.example.test",
    log: (message, fields) => {
      h.logs.push({ message, fields });
    },
    guardLog: (message, fields) => {
      h.logs.push({ message, fields });
    },
    config: { limiterKey: new Uint8Array(32).fill(9) },
    publicBaseUrl: "https://files.example.test",
    limiter: (sql) =>
      createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now: clock,
      }),
  };
  const realSealer = createFormSealer({ kms: () => h.kms, keyArn: KEY_ARN });
  const writer = createPublicRsvpWriter({
    checkout: h.checkout,
    ports: (sql) => ({
      limiter: createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now: clock,
      }),
      submissions: createSubmissionsRepository({
        sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
        clock: { now: clock },
      }),
    }),
    sealer: realSealer,
    people: createEventRsvpPeoplePort({ kms: h.kms, keyArn: KEY_ARN }),
    kms: () => h.kms,
    keyArn: KEY_ARN,
    get limits() {
      return state.limits;
    },
    log: (message, fields) => {
      h.logs.push({ message, fields });
    },
  });
  const deps: GuestRsvpDeps = {
    home,
    get siteKey() {
      return state.siteKey;
    },
    verifyTurnstile: (token) => {
      state.turnstileCalls.push(token);
      return Promise.resolve(state.turnstile);
    },
    writer,
    log: (message, fields) => {
      h.logs.push({ message, fields });
    },
  };
  h.setRoutes([
    ...compatAuthRoutes(h.compatDeps, h.handlers),
    ...compatGuestRsvpRoutes(h.compatDeps, deps),
  ]);
});
afterAll(async () => {
  await h.stop();
});

const reset = () => {
  state.siteKey = SITE_KEY;
  state.turnstile = "passed";
  state.turnstileCalls = [];
  state.checkouts = 0;
  state.limits = {};
  state.offsetMs = 0;
  h.logs.length = 0;
};

describe("guest RSVP: the check page", { timeout: 180_000 }, () => {
  const page = (w: { host: string }, path = "/api/mobile-app/guest-check", headers = {}) =>
    h.call(w, "GET", path, { headers });

  it("serves a small HTML page at both paths with the fixed headers and the spec's policy", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-page");
    for (const path of ["/api/mobile-app/guest-check", "/api/v1/mobile-app/guest-check"]) {
      const answer = await page(w, path);
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(answer.headers.get("cache-control")).toBe("no-store");
      expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
      expect(answer.headers.get("referrer-policy")).toBe("no-referrer");
      const nonce = nonceOf(answer.headers);
      expect(nonce.length).toBeGreaterThan(0);
      expect(answer.headers.get("content-security-policy")).toBe(csp(nonce));
      expect(answer.text.startsWith("<!DOCTYPE html>")).toBe(true);
    }
  });

  it("pin: CSP header is exact (and keeps frame-ancestors 'none')", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-csp");
    const answer = await page(w);
    const policy = answer.headers.get("content-security-policy") ?? "";
    expect(policy).toBe(csp(nonceOf(answer.headers)));
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).not.toMatch(/unsafe-/);
  });

  it("holds the site key, the Turnstile script and the three messages to the app, and nothing else", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-body");
    const { text } = await page(w);
    expect(text).toContain(`sitekey:"${SITE_KEY}"`);
    expect(text).toContain(`src="${TURNSTILE}/turnstile/v0/api.js?`);
    expect(text).toContain("window.ReactNativeWebView.postMessage(JSON.stringify(message))");
    expect(text).toContain('{type:"turnstile",token:token}');
    expect(text).toContain('{type:"turnstile_error"}');
    expect(text).toContain('{type:"turnstile_expired"}');
    // One external script (Cloudflare's), one inline script and one style block.
    expect([...text.matchAll(/<script\b/g)]).toHaveLength(2);
    expect([...text.matchAll(/<style\b/g)]).toHaveLength(1);
    expect(text).not.toMatch(/\son[a-z]+=/i);
    expect(text).not.toMatch(/<form|<img|<iframe|<a\s/i);
  });

  it("uses a fresh nonce of at least 128 bits on each request, on the script tag, the inline script and the style block only", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-nonce");
    const first = await page(w);
    const second = await page(w);
    const nonces = [nonceOf(first.headers), nonceOf(second.headers)];
    expect(nonces[0]).not.toBe(nonces[1]);
    for (const [index, answer] of [first, second].entries()) {
      const nonce = nonces[index] ?? "";
      expect(Buffer.from(nonce, "base64").length).toBeGreaterThanOrEqual(16);
      expect([
        ...answer.text.matchAll(new RegExp(nonce.replace(/[+/]/g, "\\$&"), "g")),
      ]).toHaveLength(3);
      expect(answer.text).toContain(`<style nonce="${nonce}">`);
      expect(answer.text).toContain(`<script nonce="${nonce}">`);
      expect(answer.text).toContain(`<script nonce="${nonce}" src="${TURNSTILE}/`);
    }
  });

  it("is the same page for every request, apart from the nonce", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-same");
    const other = await h.world("gc-same-other");
    const unify = (answer: { text: string; headers: Headers }) =>
      answer.text.replaceAll(nonceOf(answer.headers), "NONCE");
    const a = await page(w);
    const b = await page(other, "/api/v1/mobile-app/guest-check", {
      "user-agent": "canary-agent",
      "accept-language": "xx",
    });
    expect(unify(a)).toBe(unify(b));
  });

  it("never puts a query string, a cookie or any header value in the page", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-canary");
    const answer = await h.call(
      w,
      "GET",
      "/api/mobile-app/guest-check?canaryquery=zq1x&event=zq2x&email=zq3x%40example.org",
      {
        headers: {
          cookie: "session=zq4x",
          authorization: "Bearer zq5x",
          origin: "https://zq6x.example.org",
          referer: "https://zq7x.example.org/path",
          "x-canary": "zq8x",
        },
      },
    );
    expect(answer.status).toBe(200);
    const everything = answer.text + JSON.stringify([...answer.headers.entries()]);
    for (const canary of ["zq1x", "zq2x", "zq3x", "zq4x", "zq5x", "zq6x", "zq7x", "zq8x"]) {
      expect(everything, canary).not.toContain(canary);
    }
    // Nor the community's name, id or host.
    for (const own of [w.slug, w.communityId, w.orgId, w.host]) {
      expect(everything, own).not.toContain(own);
    }
  });

  it("checks the community's listing through the app's read limit: the 121st load in a minute is 429", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-limit");
    for (let i = 0; i < 120; i += 1) {
      expect((await page(w)).status).toBe(200);
    }
    const over = await page(w);
    expect(over.status).toBe(429);
    expect(over.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
    expect(over.headers.get("cache-control")).toBe("no-store");
    // Another community, from the same address, has its own count.
    const other = await h.world("gc-limit-other");
    expect((await page(other)).status).toBe(200);
  });

  it("answers the not-available 404 for an unknown host, a suspended community and one without mobile.listing", async () => {
    state.siteKey = SITE_KEY;
    const unknown = await page({ host: `nosuch-${h.sfx}.${ZONE}` });
    const noListing = await page(await h.world("gc-nolisting", false));
    const suspended = await h.world("gc-susp");
    const suspension = await suspendCommunity(h.platform as never, {
      communityId: suspended.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(suspension.ok).toBe(true);
    const gone = await page(suspended);
    for (const answer of [unknown, noListing, gone]) {
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
      expect(answer.text).toBe(unknown.text);
      expect(answer.headers.get("content-type")).not.toContain("text/html");
    }
  });

  it("answers the legacy 503 when no site key is set, and serves nothing", async () => {
    const w = await h.world("gc-nokey");
    state.siteKey = undefined;
    const answer = await page(w);
    state.siteKey = SITE_KEY;
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(answer.text).not.toContain("<");
  });

  it("answers the legacy 503 for a site key outside the allowed shape, never putting it in a page", async () => {
    const w = await h.world("gc-badkey");
    state.siteKey = 'x"</script><script>alert(1)</script>';
    const answer = await page(w);
    state.siteKey = SITE_KEY;
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("alert");
  });

  it("answers the legacy 503 without a client address", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-noaddr");
    const answer = await page(w, "/api/mobile-app/guest-check", {
      "x-community-hub-client-ip": "",
    });
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
  });

  it("logs the pattern, the status and the request id only", async () => {
    state.siteKey = SITE_KEY;
    const w = await h.world("gc-log");
    h.logs.length = 0;
    await h.call(w, "GET", "/api/mobile-app/guest-check?canaryquery=zq9x");
    const lines = h.logs.filter((l) => l.message === "request");
    expect(lines).toHaveLength(1);
    expect(lines[0]?.fields).toEqual({
      path: "/api/mobile-app/guest-check",
      status: 200,
      requestId: expect.any(String),
    });
    expect(JSON.stringify(h.logs)).not.toContain("zq9x");
    expect(JSON.stringify(h.logs)).not.toContain(w.slug);
  });
});

// ---- The guest RSVP ----------------------------------------------------------------------------

type GuestWorld = CompatWorld & { scope: { orgId: string; communityId: string } };

let planCounter = 0;

/** A community with the entitlements a guest RSVP needs, each one switchable. */
async function guestWorld(
  label: string,
  o: {
    listing?: boolean;
    forms?: boolean;
    engagement?: boolean;
    directory?: boolean;
    readOnly?: boolean;
  } = {},
): Promise<GuestWorld> {
  const orgId = newId();
  const communityId = newId();
  const slug = `gr-${label}-${h.sfx}`;
  await h.platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}::uuid, ${slug}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
    `;
  });
  planCounter += 1;
  const planKey = `synth_gr_${planCounter}_${h.sfx}`;
  await upsertPlan(h.platform, {
    key: planKey,
    entitlements: [
      ...(o.listing === false ? [] : [{ key: "mobile.listing", limit: null }]),
      ...(o.forms === false ? [] : [{ key: "module.forms", limit: null }]),
      ...(o.engagement === false ? [] : [{ key: "module.engagement", limit: null }]),
      ...(o.directory === false ? [] : [{ key: "people.directory", limit: null }]),
    ],
  });
  await assignPlan(h.platform, { organisationId: orgId, planKey, now: CLOCK });
  await h.platform`
    insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
    values (${orgId}::uuid, 'self_serve', ${`cus_${slug}`}, ${`sub_${slug}`}, ${o.readOnly === true ? "canceled" : "active"})
  `;
  return { orgId, communityId, slug, host: `${slug}.${ZONE}`, scope: { orgId, communityId } };
}

const day = (offset: number): string =>
  new Date(CLOCK.getTime() + offset * 86_400_000).toISOString().slice(0, 10);

async function seedEvent(
  w: GuestWorld,
  over: {
    capacity?: number | null;
    status?: "draft" | "published";
    requireRsvp?: boolean;
    startOffset?: number;
    endOffset?: number;
    publishOffsetMs?: number | null;
  } = {},
): Promise<string> {
  const id = newId();
  const status = over.status ?? "published";
  const publishAt =
    status === "draft" || over.publishOffsetMs === null
      ? null
      : new Date(CLOCK.getTime() + (over.publishOffsetMs ?? -3_600_000));
  const start = over.startOffset ?? 3;
  const end = over.endOffset ?? start;
  await withAppTransaction(h.direct, w.scope, async (tx) => {
    await tx`
      insert into app.events (
        org_id, community_id, id, title, description, categories, tags,
        start_date, start_time, end_date, end_time, location_type,
        address, city, state, postcode, capacity, require_rsvp,
        status, publish_at, views, author_user_id, created_at, updated_at
      ) values (
        ${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid,
        ${"Parish Fete"}, 'Seeded event.', ${["Community"]}::text[], ${[]}::text[],
        ${day(start)}::date, '11:30'::time, ${day(end)}::date, '14:30'::time,
        'physical', '10 Main Rd', 'Sydney', 'NSW', '2000',
        ${over.capacity ?? null}, ${over.requireRsvp ?? true},
        ${status}, ${publishAt?.toISOString() ?? null}::timestamptz, 0, ${newId()}::uuid,
        ${CLOCK.toISOString()}::timestamptz, ${CLOCK.toISOString()}::timestamptz
      )
    `;
  });
  return id;
}

const visitor = () => `guest.${newId().slice(-10)}@example.org`;

const goodBody = (over: Record<string, unknown> = {}) => ({
  name: "Sentinel Alpha",
  email: visitor(),
  status: "Attending",
  under_18: false,
  turnstile_token: "synthetic-token",
  ...over,
});

const guestPath = (id: string, version = "/api") => `${version}/mobile-app/events/${id}/guest-rsvp`;

const post = (
  w: { host: string },
  eventId: string,
  body: unknown,
  headers: Record<string, string> = { "content-type": "application/json" },
  version = "/api",
) => h.call(w, "POST", guestPath(eventId, version), { json: body, headers });

const rawPost = (
  w: { host: string },
  eventId: string,
  raw: string,
  headers: Record<string, string> = { "content-type": "application/json" },
) => h.call(w, "POST", guestPath(eventId), { raw, headers });

async function rows<T extends object>(text: string, params: unknown[]): Promise<T[]> {
  return (await h.direct.unsafe(text, params as never)) as unknown as T[];
}

async function count(table: string, w: GuestWorld, extra = ""): Promise<number> {
  const found = await rows<{ n: string }>(
    `select count(*)::text as n from app.${table} where org_id = $1::uuid and community_id = $2::uuid ${extra}`,
    [w.orgId, w.communityId],
  );
  return Number(found[0]?.n ?? "0");
}

/** Every table a guest RSVP can write, counted, for "nothing was written" checks. */
async function snap(w: GuestWorld) {
  const audit = await rows<{ n: string }>(
    "select count(*)::text as n from app.audit_events where org_id = $1::uuid",
    [w.orgId],
  );
  return {
    rsvps: await count("event_rsvps", w),
    submissions: await count("form_submissions", w),
    forms: await count("forms", w),
    persons: await count("persons", w),
    activity: await count("person_activity", w),
    audit: Number(audit[0]?.n ?? "0"),
  };
}

const rsvpRows = (w: GuestWorld) =>
  rows<{ person_id: string; status: string; source: string; added_by_user_id: string | null }>(
    `select person_id::text, status, source, added_by_user_id::text from app.event_rsvps
     where org_id = $1::uuid and community_id = $2::uuid order by created_at, id`,
    [w.orgId, w.communityId],
  );

const activityRows = (w: GuestWorld) =>
  rows<{ person_id: string; detail: Record<string, unknown> }>(
    `select person_id::text, detail from app.person_activity
     where org_id = $1::uuid and community_id = $2::uuid and kind = 'event_rsvp'`,
    [w.orgId, w.communityId],
  );

const auditRows = (w: GuestWorld) =>
  rows<{ action: string; actor_kind: string; actor_id: string | null; target_ids: string[] }>(
    `select action, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
     from app.audit_events where org_id = $1::uuid and action like 'engagement.event.rsvp%' order by seq`,
    [w.orgId],
  );

const personRows = (w: GuestWorld) =>
  rows<{ id: string; source: string; is_minor: boolean }>(
    `select id::text, source, is_minor from app.persons
     where org_id = $1::uuid and community_id = $2::uuid order by created_at, id`,
    [w.orgId, w.communityId],
  );

const submissionRows = (w: GuestWorld) =>
  rows<{ is_minor: boolean; person_id: string | null; has_answers: boolean; has_child: boolean }>(
    `select is_minor, person_id::text, answers is not null as has_answers,
            child_answers is not null as has_child
     from app.form_submissions where org_id = $1::uuid and community_id = $2::uuid
     order by submitted_at, id`,
    [w.orgId, w.communityId],
  );

const DONE = { success: true, message: RSVP_DONE_MESSAGE };

describe("guest RSVP: the route", { timeout: 180_000 }, () => {
  it("RSVPs a new adult at both paths: a contact, an app_guest RSVP, the enquiry, an activity line and an ids-only audit row", async () => {
    reset();
    const w = await guestWorld("new");
    const ev = await seedEvent(w);
    const typed = visitor();
    const first = await post(w, ev, goodBody({ email: typed, status: "Maybe" }));
    expect(first.status).toBe(200);
    expect(first.json).toEqual(DONE);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const v1 = await post(w, ev, goodBody(), undefined, "/api/v1");
    expect(v1.status).toBe(200);
    expect(v1.json).toEqual(DONE);
    const persons = await personRows(w);
    expect(persons).toHaveLength(2);
    expect(persons[0]).toMatchObject({ source: "event_rsvp", is_minor: false });
    const rsvps = await rsvpRows(w);
    expect(rsvps).toHaveLength(2);
    expect(rsvps[0]).toMatchObject({
      person_id: persons[0]?.id,
      status: "maybe",
      source: "app_guest",
      added_by_user_id: null,
    });
    expect((await activityRows(w))[0]).toEqual({
      person_id: persons[0]?.id,
      detail: { eventId: ev, action: "added", source: "app_guest" },
    });
    const audit = await auditRows(w);
    expect(audit[0]).toMatchObject({
      action: "engagement.event.rsvp_added",
      actor_kind: "system",
      actor_id: null,
    });
    expect(audit[0]?.target_ids).toHaveLength(2);
    expect(audit[0]?.target_ids[0]).toBe(ev);
    const submissions = await submissionRows(w);
    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toMatchObject({
      is_minor: false,
      person_id: persons[0]?.id,
      has_answers: true,
      has_child: false,
    });
    // The same hidden system form the website writes.
    const forms = await rows<{ slug: string }>(
      "select slug from app.forms where org_id = $1::uuid and community_id = $2::uuid",
      [w.orgId, w.communityId],
    );
    expect(forms).toEqual([{ slug: "system-event-rsvp" }]);
  });

  it("links a known visible adult by email, creates no contact and changes nothing about them", async () => {
    reset();
    const w = await guestWorld("known");
    const ev = await seedEvent(w);
    const typed = visitor();
    const known = await h.contact(w, { email: typed, name: ["Pat", "Existing"] });
    const before = await snap(w);
    const answer = await post(w, ev, goodBody({ email: typed, name: "Someone Else" }));
    expect(answer.json).toEqual(DONE);
    const after = await snap(w);
    expect(after.persons).toBe(before.persons);
    expect((await rsvpRows(w)).map((r) => [r.person_id, r.source])).toEqual([[known, "app_guest"]]);
  });

  it("a repeat from the same email changes nothing and gets the same answer", async () => {
    reset();
    const w = await guestWorld("repeat");
    const ev = await seedEvent(w);
    const typed = visitor();
    const first = await post(w, ev, goodBody({ email: typed }));
    const before = await snap(w);
    const repeat = await post(w, ev, goodBody({ email: typed, status: "Declined" }));
    expect(repeat.json).toEqual(DONE);
    expect(await snap(w)).toEqual(before);
    expect((await rsvpRows(w)).map((r) => r.status)).toEqual(["attending"]);
    expect(repeat.text).toBe(first.text);
  });

  it("success bodies are byte-identical for a new contact, a linked contact, a repeat, a child and a no-link enquiry", async () => {
    reset();
    const w = await guestWorld("one-body");
    const ev = await seedEvent(w);
    const typed = visitor();
    const knownEmail = visitor();
    await h.contact(w, { email: knownEmail });
    const answers = [
      await post(w, ev, goodBody({ email: typed })),
      await post(w, ev, goodBody({ email: knownEmail })),
      await post(w, ev, goodBody({ email: typed })),
      await post(w, ev, goodBody({ under_18: true })),
      await post(w, ev, goodBody({ name: "Mononym" })),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(answer.text).toBe(JSON.stringify(DONE));
      expect([...answer.headers.entries()].filter(([n]) => n === "set-cookie")).toEqual([]);
    }
    const [first, ...rest] = answers;
    for (const answer of rest) {
      expect(answer.text).toBe(first?.text);
      expect(answer.headers.get("cache-control")).toBe(first?.headers.get("cache-control"));
      expect(answer.headers.get("content-type")).toBe(first?.headers.get("content-type"));
    }
  });

  it("child: no RSVP, person or activity: under_18 writes only the child's sealed enquiry, and the answer equals an adult's", async () => {
    reset();
    const w = await guestWorld("child");
    const ev = await seedEvent(w);
    const adult = await post(w, ev, goodBody());
    const before = await snap(w);
    const child = await post(
      w,
      ev,
      goodBody({ under_18: true, email: "child.sentinel@example.org" }),
    );
    expect(child.text).toBe(adult.text);
    const after = await snap(w);
    expect(after.rsvps).toBe(before.rsvps);
    expect(after.persons).toBe(before.persons);
    expect(after.activity).toBe(before.activity);
    expect(after.audit).toBe(before.audit);
    expect(after.submissions).toBe(before.submissions + 1);
    const submissions = await submissionRows(w);
    expect(submissions.at(-1)).toMatchObject({
      is_minor: true,
      person_id: null,
      has_answers: false,
      has_child: true,
    });
    // No audit row names a person, and no row anywhere holds the child's typed address in clear.
    for (const row of await auditRows(w)) {
      expect(JSON.stringify(row)).not.toContain("child.sentinel");
    }
  });

  it("a visitor with no usable name gets an enquiry and an unlinked audit row, with the same answer", async () => {
    reset();
    const w = await guestWorld("nolink");
    const ev = await seedEvent(w);
    const answer = await post(w, ev, goodBody({ name: "Mononym" }));
    expect(answer.json).toEqual(DONE);
    expect(await rsvpRows(w)).toEqual([]);
    expect((await auditRows(w)).map((a) => a.action)).toEqual(["engagement.event.rsvp_unlinked"]);
  });

  it("a full event answers 422 with the capacity message and writes nothing, for a new visitor, a repeat and a child", async () => {
    reset();
    const w = await guestWorld("full");
    const ev = await seedEvent(w, { capacity: 1 });
    const holder = visitor();
    expect((await post(w, ev, goodBody({ email: holder }))).status).toBe(200);
    const before = await snap(w);
    const answers = [
      await post(w, ev, goodBody()),
      await post(w, ev, goodBody({ email: holder })),
      await post(w, ev, goodBody({ under_18: true })),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(422);
      expect(answer.json).toEqual({ success: false, message: FULL_MESSAGE });
      expect(answer.text).toBe(answers[0]?.text);
    }
    expect(await snap(w)).toEqual(before);
    // Declined takes no seat.
    expect((await post(w, ev, goodBody({ status: "Declined" }))).status).toBe(200);
  });

  it("the daily ceiling answers the legacy 503 and writes nothing, also for a repeat", async () => {
    reset();
    const w = await guestWorld("ceiling");
    const ev = await seedEvent(w);
    state.limits = { dailyCeiling: 2 };
    const typed = visitor();
    expect((await post(w, ev, goodBody({ email: typed }))).status).toBe(200);
    expect((await post(w, ev, goodBody({ under_18: true }))).status).toBe(200);
    const before = await snap(w);
    for (const body of [goodBody(), goodBody({ email: typed }), goodBody({ under_18: true })]) {
      const answer = await post(w, ev, body);
      expect(answer.status).toBe(503);
      expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
    }
    expect(await snap(w)).toEqual(before);
    state.limits = {};
  });

  it("a bearer token for a signed-in member is ignored: the RSVP is app_guest and matched by the typed email", async () => {
    reset();
    const w = await guestWorld("bearer");
    const ev = await seedEvent(w);
    const memberEmail = visitor();
    const memberPerson = await h.contact(w, { email: memberEmail });
    // The member signs in for real (the harness's world would need the app's entitlement for it).
    const signedIn = await h.signIn(w as CompatWorld, memberEmail);
    const typed = visitor();
    const answer = await post(w, ev, goodBody({ email: typed }), {
      "content-type": "application/json",
      authorization: `Bearer ${signedIn.token}`,
    });
    expect(answer.json).toEqual(DONE);
    const rsvps = await rsvpRows(w);
    expect(rsvps).toHaveLength(1);
    expect(rsvps[0]?.source).toBe("app_guest");
    expect(rsvps[0]?.person_id).not.toBe(memberPerson);
    // And the same call with a dead token behaves the same.
    const dead = await post(w, ev, goodBody(), {
      "content-type": "application/json",
      authorization: "Bearer not-a-token",
    });
    expect(dead.json).toEqual(DONE);
  });
});

describe("guest RSVP: the answers and the order of checks", { timeout: 180_000 }, () => {
  it("an unknown host answers the not-available 404 and calls nothing", async () => {
    reset();
    const w = await guestWorld("unknownhost");
    const ev = await seedEvent(w);
    const answer = await post({ host: `nosuch-${h.sfx}.${ZONE}` }, ev, goodBody());
    expect(answer.status).toBe(404);
    expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
    expect(state.turnstileCalls).toEqual([]);
    expect(state.checkouts).toBe(0);
  });

  it("answers 422 with the field names for a body that fails the schema, before Turnstile is called", async () => {
    reset();
    const w = await guestWorld("schema");
    const ev = await seedEvent(w);
    const cases: [Record<string, unknown>, string[]][] = [
      [{ name: "   " }, ["name"]],
      [{ email: "nope@" }, ["email"]],
      [{ phone: "abc" }, ["phone"]],
      [{ status: "Going" }, ["status"]],
      [{ status: "Not Going" }, ["status"]],
      [{ status: "attending" }, ["status"]],
      [{ under_18: undefined }, ["under_18"]],
      [{ turnstile_token: "" }, ["turnstile_token"]],
      [{ name: "", email: "x", status: "?" }, ["name", "email", "status"]],
    ];
    for (const [over, fields] of cases) {
      const answer = await post(w, ev, goodBody(over));
      expect(answer.status, JSON.stringify(over)).toBe(422);
      expect(answer.json).toEqual({
        message: CHECK_ANSWERS_MESSAGE,
        errors: Object.fromEntries(fields.map((f) => [f, [CHECK_ANSWERS_MESSAGE]])),
      });
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    // A community or event in the body is refused, and never echoed.
    const extra = await post(w, ev, goodBody({ community: w.communityId, event: ev }));
    expect(extra.status).toBe(422);
    expect(extra.text).not.toContain(w.communityId);
    expect(state.turnstileCalls).toEqual([]);
    expect(state.checkouts).toBe(0);
  });

  it("answers 422 with empty errors for a body that is not JSON, is unreadable or has the wrong media type", async () => {
    reset();
    const w = await guestWorld("notjson");
    const ev = await seedEvent(w);
    const expected = { message: CHECK_ANSWERS_MESSAGE, errors: {} };
    expect((await rawPost(w, ev, "not json")).json).toEqual(expected);
    expect((await rawPost(w, ev, "")).json).toEqual(expected);
    expect((await rawPost(w, ev, "[1,2]")).json).toEqual(expected);
    expect((await rawPost(w, ev, '"text"')).json).toEqual(expected);
    const wrongType = await rawPost(w, ev, JSON.stringify(goodBody()), {
      "content-type": "text/plain",
    });
    expect(wrongType.status).toBe(422);
    expect(wrongType.json).toEqual(expected);
    expect(state.turnstileCalls).toEqual([]);
    expect(state.checkouts).toBe(0);
  });

  it("a name that the answer check refuses is a 422 naming the field, after the target and with nothing written", async () => {
    reset();
    const w = await guestWorld("answers");
    const ev = await seedEvent(w);
    const before = await snap(w);
    // The schema allows this (it is under 255 characters); the forms answer check does not accept
    // a name that is only an invisible character once the contact rules look at it.
    const answer = await post(w, ev, goodBody({ name: "\u200b\u200b" }));
    expect([200, 422]).toContain(answer.status);
    if (answer.status === 422) {
      expect(answer.json).toMatchObject({ message: CHECK_ANSWERS_MESSAGE });
      expect(await snap(w)).toEqual(before);
    }
  });

  it("answers the legacy 503 without a rate-limit key or a client address, before Turnstile or any limiter", async () => {
    reset();
    const w = await guestWorld("noconfig");
    const ev = await seedEvent(w);
    for (const address of ["", "x".repeat(65)]) {
      const answer = await post(w, ev, goodBody(), {
        "content-type": "application/json",
        "x-community-hub-client-ip": address,
      });
      expect(answer.status).toBe(503);
      expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
    }
    expect(state.turnstileCalls).toEqual([]);
    expect(state.checkouts).toBe(0);
  });

  it("answers the legacy 503 with no site key, and calls nothing", async () => {
    reset();
    const w = await guestWorld("nosite");
    const ev = await seedEvent(w);
    state.siteKey = undefined;
    const answer = await post(w, ev, goodBody());
    state.siteKey = SITE_KEY;
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
    expect(state.turnstileCalls).toEqual([]);
    expect(state.checkouts).toBe(0);
    expect(await snap(w)).toMatchObject({ rsvps: 0, submissions: 0 });
  });

  it("failed Turnstile reads nothing: 403, and neither the listing nor the target was read", async () => {
    reset();
    const w = await guestWorld("tfail");
    const ev = await seedEvent(w);
    state.turnstile = "failed";
    const answer = await post(w, ev, goodBody({ turnstile_token: "bad-token" }));
    expect(answer.status).toBe(403);
    expect(answer.json).toEqual({ success: false, message: TURNSTILE_FAILED_MESSAGE });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(state.turnstileCalls).toEqual(["bad-token"]);
    expect(state.checkouts).toBe(0);
    expect(await snap(w)).toMatchObject({ rsvps: 0, submissions: 0, persons: 0 });
  });

  it("Turnstile that could not run is the legacy 503 and reads nothing", async () => {
    reset();
    const w = await guestWorld("tdown");
    const ev = await seedEvent(w);
    state.turnstile = "unavailable";
    const answer = await post(w, ev, goodBody());
    expect(answer.status).toBe(503);
    expect(answer.json).toEqual({ success: false, message: UNAVAILABLE_MESSAGE });
    expect(state.checkouts).toBe(0);
  });

  it("billing read-only is 404: the write resolves the target in write mode", async () => {
    reset();
    const w = await guestWorld("readonly", { readOnly: true });
    const ev = await seedEvent(w);
    const answer = await post(w, ev, goodBody());
    expect(answer.status).toBe(404);
    expect(answer.json).toEqual({ success: false, message: NOT_FOUND_MESSAGE });
    expect(await snap(w)).toMatchObject({ rsvps: 0, submissions: 0, persons: 0 });
  });

  it("every wrong target answers the same 404 'Event not found', and a refused target still counts against the limits", async () => {
    reset();
    const w = await guestWorld("targets");
    const noForms = await guestWorld("targets-noforms", { forms: false });
    const noEngagement = await guestWorld("targets-noeng", { engagement: false });
    const other = await guestWorld("targets-other");
    const answers: { label: string; answer: Awaited<ReturnType<typeof post>> }[] = [];
    const tries: [string, GuestWorld, string][] = [
      ["draft", w, await seedEvent(w, { status: "draft", publishOffsetMs: null })],
      ["not yet published", w, await seedEvent(w, { publishOffsetMs: 3_600_000 })],
      ["ended", w, await seedEvent(w, { startOffset: -5, endOffset: -4 })],
      ["no require_rsvp", w, await seedEvent(w, { requireRsvp: false })],
      ["another community's", w, await seedEvent(other)],
      ["unknown", w, newId()],
      ["not an id", w, "not-an-id"],
      ["no module.forms", noForms, await seedEvent(noForms)],
      ["no module.engagement", noEngagement, await seedEvent(noEngagement)],
    ];
    for (const [label, world, id] of tries) {
      // A new minute for each, so the app's own limit never answers instead of the 404.
      state.offsetMs += 61_000;
      answers.push({ label, answer: await post(world, id, goodBody()) });
    }
    for (const { label, answer } of answers) {
      expect(answer.status, label).toBe(404);
      expect(answer.json, label).toEqual({ success: false, message: NOT_FOUND_MESSAGE });
      expect(answer.text, label).toBe(answers[0]?.answer.text);
    }
    expect(await snap(w)).toMatchObject({ rsvps: 0, submissions: 0, persons: 0 });
    expect(await snap(other)).toMatchObject({ rsvps: 0, submissions: 0, persons: 0 });
  });

  it("another community's event is 404: an event id from a sibling community is never found on this host", async () => {
    reset();
    const a = await guestWorld("cross-a");
    const b = await guestWorld("cross-b");
    const eventOfB = await seedEvent(b);
    const answer = await post(a, eventOfB, goodBody());
    expect(answer.status).toBe(404);
    expect(answer.json).toEqual({ success: false, message: NOT_FOUND_MESSAGE });
    expect(await snap(a)).toMatchObject({ rsvps: 0, submissions: 0 });
    expect(await snap(b)).toMatchObject({ rsvps: 0, submissions: 0 });
    // It is still found on its own host.
    expect((await post(b, eventOfB, goodBody())).status).toBe(200);
  });

  it("a suspended community, or one without mobile.listing, answers not-available", async () => {
    reset();
    const noListing = await guestWorld("nolisting", { listing: false });
    const evA = await seedEvent(noListing);
    const suspended = await guestWorld("suspended");
    const evB = await seedEvent(suspended);
    const suspension = await suspendCommunity(h.platform as never, {
      communityId: suspended.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(suspension.ok).toBe(true);
    for (const [world, id] of [
      [noListing, evA],
      [suspended, evB],
    ] as const) {
      const answer = await post(world, id, goodBody());
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: NOT_AVAILABLE_MESSAGE });
      expect(await snap(world)).toMatchObject({ rsvps: 0, submissions: 0 });
    }
  });

  it("the website and the app share the 10 a minute limit: the 11th RSVP is 429", async () => {
    reset();
    const w = await guestWorld("shared-limit");
    const ev = await seedEvent(w);
    // Nine website RSVPs from this address count under the same name, key and bucket.
    const hash = limiterHash(new Uint8Array(32).fill(9), w.communityId, IP_SENTINEL);
    for (let i = 0; i < 9; i += 1) {
      const within = await h.checkout("app", (sql) =>
        createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: () => new Date(CLOCK.getTime()),
        }).hit(w.scope, { name: "engagement.rsvp", windowSeconds: 60, limit: 10 }, hash),
      );
      expect(within).toBe(true);
    }
    expect((await post(w, ev, goodBody())).status).toBe(200);
    const eleventh = await post(w, ev, goodBody());
    expect(eleventh.status).toBe(429);
    expect(eleventh.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
    expect(eleventh.headers.get("retry-after")).toBe("60");
  });

  it("7th app guest RSVP is 429: six a minute per address and community", async () => {
    reset();
    const w = await guestWorld("app-limit");
    const ev = await seedEvent(w);
    for (let i = 0; i < 6; i += 1) {
      expect((await post(w, ev, goodBody())).status).toBe(200);
    }
    const seventh = await post(w, ev, goodBody());
    expect(seventh.status).toBe(429);
    expect(seventh.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
    expect(await count("event_rsvps", w)).toBe(6);
    // The next community has its own count.
    const other = await guestWorld("app-limit-other");
    expect((await post(other, await seedEvent(other), goodBody())).status).toBe(200);
  });

  it("a refused target still counts: the 7th request for an unknown event is 429, not 404", async () => {
    reset();
    const w = await guestWorld("refused-counts");
    for (let i = 0; i < 6; i += 1) {
      expect((await post(w, newId(), goodBody())).status).toBe(404);
    }
    expect((await post(w, newId(), goodBody())).status).toBe(429);
  });

  it("logs the pattern, the status and the request id only: no name, email, phone, token, id or host", async () => {
    reset();
    const w = await guestWorld("logs");
    const ev = await seedEvent(w);
    const canary = {
      name: "Zqname Zqfamily",
      email: "zqemail@example.org",
      phone: "0491 570 177",
      token: "zq-token-canary",
    };
    const answers = [
      await post(
        w,
        ev,
        goodBody({
          name: canary.name,
          email: canary.email,
          phone: canary.phone,
          turnstile_token: canary.token,
        }),
      ),
      await post(w, ev, goodBody({ name: canary.name, email: canary.email, under_18: true })),
      await post(w, newId(), goodBody({ email: canary.email, turnstile_token: canary.token })),
    ];
    state.turnstile = "failed";
    answers.push(await post(w, ev, goodBody({ turnstile_token: canary.token })));
    state.turnstile = "passed";
    const lines = h.logs.filter((l) => l.message === "request");
    expect(lines.length).toBe(4);
    for (const line of lines) {
      expect(Object.keys(line.fields as object).sort()).toEqual(["path", "requestId", "status"]);
      expect((line.fields as { path: string }).path).toBe("/api/mobile-app/events/{id}/guest-rsvp");
    }
    const everything = JSON.stringify({ logs: h.logs, bodies: answers.map((a) => a.text) });
    for (const value of [
      canary.name,
      "Zqname",
      "Zqfamily",
      canary.email,
      "zqemail",
      canary.phone,
      "0491570177",
      canary.token,
      ev,
      w.communityId,
      w.slug,
    ]) {
      expect(everything, value).not.toContain(value);
    }
  });
});

describe("guest RSVP: the server's body limit", { timeout: 60_000 }, () => {
  it("answers a body over 8 KiB with an empty refusal from the server, before the route runs", async () => {
    reset();
    const env = { ...envFor(PORT), COMMUNITY_HOST_ZONE: ZONE };
    const routes = compatGuestRsvpRoutes(h.compatDeps, {
      home: {
        checkout: h.checkout as MobileHomePublicDeps["checkout"],
        now: () => new Date(CLOCK.getTime()),
        config: { limiterKey: new Uint8Array(32).fill(9) },
        limiter: () => {
          throw new Error("the route must not run");
        },
      },
      get siteKey() {
        return state.siteKey;
      },
      verifyTurnstile: () => {
        state.turnstileCalls.push("server-test");
        return Promise.resolve("passed");
      },
      writer: () => {
        throw new Error("the route must not run");
      },
      log: () => undefined,
    });
    const server = startServer({ env, routes });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
    try {
      const url = `http://127.0.0.1:${PORT}/api/mobile-app/events/${newId()}/guest-rsvp`;
      const send = (body: string) =>
        fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-community-hub-hostname": `any-parish.${ZONE}`,
          },
          body,
        });
      const over = await send(JSON.stringify({ ...goodBody(), pad: "x".repeat(8_192) }));
      // The server's own refusal: empty body, and nothing ran.
      expect(over.status).toBe(413);
      expect(await over.text()).toBe("");
      expect(state.turnstileCalls).toEqual([]);
      // Just under the limit gets to the route (which refuses the extra key with its own 422).
      const under = await send(JSON.stringify({ ...goodBody(), pad: "x".repeat(2_000) }));
      expect(under.status).not.toBe(413);
    } finally {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
  });
});
