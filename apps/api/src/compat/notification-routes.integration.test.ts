import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { memberHandlers } from "../member-routes.js";
import type { MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import { createPushSettings, readPushKeys, type PushKeys } from "../push/push-settings.js";
import { CLOCK, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { testKeys } from "../testing.js";
import type { TurnstileResult } from "../turnstile.js";
import { compatAuthRoutes } from "./auth-routes.js";
import { compatContentRoutes } from "./content-routes.js";
import { compatHomeRoutes } from "./home-routes.js";
import { compatNotificationRoutes } from "./notification-routes.js";

// The app's notification switch, its inbox and the settings flag (spec
// 2026-12-24-push-and-inbox), through the real routes over a real database. All synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;

const PATH = "/api/mobile-app/phone-notifications";
const APP_KEY = "parish-hub-au";
const PROJECT = "synthetic-project";
const parsedKeys = readPushKeys(testKeys().json);
const KEYS: PushKeys = (parsedKeys as { keys: PushKeys }).keys;

const state = {
  turnstile: "passed" as TurnstileResult,
  turnstileCalls: [] as string[],
  lockHeldAtCheck: false,
  lockFor: "",
  offsetMs: 0,
  identityFails: false,
  appsFail: false,
  planFails: false,
  keys: KEYS as PushKeys | null,
};

const reset = () => {
  state.turnstile = "passed";
  state.turnstileCalls = [];
  state.lockHeldAtCheck = false;
  state.lockFor = "";
  state.offsetMs = 0;
  state.identityFails = false;
  state.appsFail = false;
  state.planFails = false;
  state.keys = KEYS;
  h.logs.length = 0;
};

beforeAll(async () => {
  await h.start();
  const clock = () => new Date(CLOCK.getTime() + state.offsetMs);
  const checkout: MobileHomePublicDeps["checkout"] = (role, run) => h.checkout(role, run);
  const home: MobileHomePublicDeps = {
    checkout,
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
  const handlers = memberHandlers({
    ...h.memberDeps,
    now: () => new Date(Date.now() + state.offsetMs),
    checkout: (role, run) => {
      if (role === "identity" && state.identityFails) {
        return Promise.reject(new Error("synthetic identity outage"));
      }
      return h.checkout(role, run);
    },
  });
  const outage = () => Promise.reject(new Error("synthetic platform outage"));
  h.setRoutes([
    ...compatAuthRoutes(h.compatDeps, h.handlers),
    ...compatHomeRoutes(h.compatDeps, home, {
      apps: (communityId) =>
        state.appsFail
          ? outage()
          : createPushSettings({ keys: state.keys, checkout: h.checkout }).apps(communityId),
      checkout: (role, run) => (state.planFails ? outage() : h.checkout(role, run)),
      now: clock,
    }),
    ...compatContentRoutes(h.compatDeps, home),
    ...compatNotificationRoutes(h.compatDeps, {
      home,
      signedInPerson: handlers.signedInPerson,
      verifyTurnstile: async (token) => {
        state.turnstileCalls.push(token);
        if (state.lockFor !== "") {
          const [row] = await h.direct.begin(
            (tx) => tx<{ free: boolean }[]>`
              select pg_try_advisory_xact_lock(hashtextextended(${state.lockFor}, 0)) as free
            `,
          );
          state.lockHeldAtCheck = row?.free !== true;
        }
        return state.turnstile;
      },
    }),
  ]);
});
beforeEach(reset);
afterAll(async () => {
  await h.direct`update platform.mobile_apps set push_app_id = null where key = ${APP_KEY}`;
  await h.stop();
});

async function withPlan(w: W, keys: string[]): Promise<void> {
  const planKey = `synth_push_${newId().replaceAll("-", "").slice(-12)}`;
  await upsertPlan(h.platform, {
    key: planKey,
    entitlements: keys.map((key) => ({ key: key as "mobile.listing", limit: null })),
  });
  await assignPlan(h.platform, { organisationId: w.orgId, planKey, now: CLOCK });
}

const token = () => `synthetic-token-${newId()}`;

const post = (
  w: { host: string },
  body: unknown,
  headers: Record<string, string> = {},
  path = PATH,
) => h.call(w, "POST", path, { json: body, headers });

const rows = (w: W) => h.direct<
  { token: string; platform: string; app_key: string; person_id: string | null }[]
>`
  select token, platform, app_key, person_id::text as person_id from app.push_devices
  where community_id = ${w.communityId}::uuid order by token
`;

const yes = (value: string, extra: Record<string, unknown> = {}) => ({
  token: value,
  platform: "ios",
  enabled: true,
  ...extra,
});
const no = (value: string, extra: Record<string, unknown> = {}) => ({
  token: value,
  platform: "ios",
  enabled: false,
  ...extra,
});

async function member(w: W) {
  const email = h.address();
  const personId = await h.contact(w, { email });
  const session = await h.signIn(w, email);
  return { email, personId, auth: { authorization: `Bearer ${session.token}` } };
}

async function seed(w: W, value: string, personId: string | null = null): Promise<void> {
  await h.direct`
    insert into app.push_devices
      (org_id, community_id, id, app_key, platform, token, person_id, opted_in_at, last_seen_at)
    values (${w.orgId}::uuid, ${w.communityId}::uuid, ${newId()}::uuid, ${APP_KEY}, 'ios', ${value},
      ${personId}::uuid, ${CLOCK.toISOString()}::timestamptz, ${CLOCK.toISOString()}::timestamptz)
  `;
}

const CHECK_REQUIRED = {
  success: false,
  code: "check_required",
  message: "Please complete the check and try again.",
};

describe("phone notifications", { timeout: 180_000 }, () => {
  it("refuses a signed-out first yes without a check, or with a failed one, and saves nothing", async () => {
    const w = await h.world("pn-check");
    const value = token();
    const without = await post(w, yes(value));
    expect([without.status, without.json]).toEqual([403, CHECK_REQUIRED]);
    expect(state.turnstileCalls).toEqual([]);
    state.turnstile = "failed";
    const failed = await post(w, yes(value, { turnstile_token: "synthetic-check" }));
    expect([failed.status, failed.json]).toEqual([403, CHECK_REQUIRED]);
    state.turnstile = "unavailable";
    const down = await post(w, yes(value, { turnstile_token: "synthetic-check" }));
    expect(down.status).toBe(503);
    expect(await rows(w)).toEqual([]);
  });

  it("saves a signed-out yes that passes the check, at both paths, under the registry key", async () => {
    const w = await h.world("pn-save");
    const value = token();
    state.lockFor = `push:${w.communityId}`;
    const answer = await post(w, yes(value, { turnstile_token: "synthetic-check" }));
    expect([answer.status, answer.json]).toEqual([200, { success: true, enabled: true }]);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(state.turnstileCalls).toEqual(["synthetic-check"]);
    expect(state.lockHeldAtCheck).toBe(false);
    expect(await rows(w)).toEqual([
      { token: value, platform: "ios", app_key: APP_KEY, person_id: null },
    ]);
    // A saved phone needs no check again, nor does a token that replaces it.
    const again = await post(w, yes(value), {}, "/api/v1/mobile-app/phone-notifications");
    expect(again.status).toBe(200);
    const next = token();
    const moved = await post(w, yes(next, { previous_token: value }));
    expect(moved.status).toBe(200);
    expect(state.turnstileCalls).toEqual(["synthetic-check"]);
    expect((await rows(w)).map((row) => row.token)).toEqual([next]);
  });

  it("still needs a check for an unknown previous_token", async () => {
    const w = await h.world("pn-unknown");
    const answer = await post(w, yes(token(), { previous_token: token() }));
    expect([answer.status, answer.json]).toEqual([403, CHECK_REQUIRED]);
    expect(await rows(w)).toEqual([]);
  });

  it("links a signed-in yes with no check, and clears the link on a signed-out yes", async () => {
    const w = await h.world("pn-signed");
    const who = await member(w);
    const value = token();
    const answer = await post(w, yes(value), who.auth);
    expect(answer.status).toBe(200);
    expect(state.turnstileCalls).toEqual([]);
    expect((await rows(w))[0]?.person_id).toBe(who.personId);
    await post(w, yes(value));
    expect((await rows(w))[0]?.person_id).toBeNull();
  });

  it("counts an expired sign-in, a bad token and another community's sign-in as signed out", async () => {
    const w = await h.world("pn-mine");
    const other = await h.world("pn-theirs");
    const email = h.address();
    await h.contact(w, { email });
    await h.contact(other, { email });
    // Signed in to both, so the account is linked to a contact in each.
    await h.signIn(other, email);
    const here = await h.signIn(w, email);
    const theirs = { authorization: `Bearer ${here.token}` };
    const first = await post(other, yes(token()), theirs);
    expect([first.status, first.json]).toEqual([403, CHECK_REQUIRED]);
    const value = token();
    await seed(other, value);
    await post(other, yes(value), theirs);
    expect((await rows(other))[0]?.person_id).toBeNull();
    const bad = await post(w, yes(token()), { authorization: "Bearer nothing-like-a-token" });
    expect(bad.status).toBe(403);
    state.offsetMs = 400 * 24 * 3_600_000;
    const expired = await post(w, yes(token()), theirs);
    expect([expired.status, expired.json]).toEqual([403, CHECK_REQUIRED]);
    expect(await rows(w)).toEqual([]);
  });

  it("answers 503 for a database failure, and leaves the link as it was", async () => {
    const w = await h.world("pn-outage");
    const who = await member(w);
    const value = token();
    await post(w, yes(value), who.auth);
    state.identityFails = true;
    const answer = await post(w, yes(value), who.auth);
    expect(answer.status).toBe(503);
    expect((await rows(w))[0]?.person_id).toBe(who.personId);
    expect(JSON.stringify(h.logs)).not.toContain(value);
  });

  it("answers 409 for a person's eleventh phone", async () => {
    const w = await h.world("pn-eleven");
    const who = await member(w);
    for (let n = 0; n < 10; n += 1) {
      await seed(w, token(), who.personId);
    }
    const answer = await post(w, yes(token()), who.auth);
    expect(answer.status).toBe(409);
    expect((answer.json as { code: string }).code).toBe("person_limit");
    expect(await rows(w)).toHaveLength(10);
  });

  it("answers 404 to a yes from an unlisted or suspended community, and still takes a no", async () => {
    const unlisted = await h.world("pn-unlisted", false);
    const suspended = await h.world("pn-suspended");
    const suspension = await suspendCommunity(h.platform as never, {
      communityId: suspended.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(suspension.ok).toBe(true);
    for (const w of [unlisted, suspended]) {
      const value = token();
      const replaced = token();
      await seed(w, value);
      await seed(w, replaced);
      const refused = await post(w, yes(value, { turnstile_token: "synthetic-check" }));
      expect(refused.status).toBe(404);
      const answer = await post(w, no(value, { previous_token: replaced }));
      expect([answer.status, answer.json]).toEqual([200, { success: true, enabled: false }]);
      expect(await rows(w)).toEqual([]);
    }
    expect(state.turnstileCalls).toEqual([]);
  });

  it("takes a first no with no check and saves nothing", async () => {
    const w = await h.world("pn-firstno");
    const answer = await post(w, no(token()));
    expect(answer.status).toBe(200);
    expect(state.turnstileCalls).toEqual([]);
    expect(await rows(w)).toEqual([]);
  });

  it("answers 422 for a body of the wrong shape, before anything is counted or saved", async () => {
    const w = await h.world("pn-shape");
    const bad = [
      {},
      { token: "has a space", platform: "ios", enabled: true },
      { token: "x".repeat(1025), platform: "ios", enabled: false },
      { token: token(), platform: "web", enabled: true },
      { token: token(), platform: "ios", enabled: "yes" },
      yes(token(), { previous_token: 5 }),
      yes(token(), { turnstile_token: "x".repeat(2049) }),
    ];
    for (const body of bad) {
      const answer = await post(w, body);
      expect(answer.status).toBe(422);
    }
    expect(await rows(w)).toEqual([]);
  });

  it("allows 60 calls a minute from one address in one community", async () => {
    const w = await h.world("pn-rate");
    const other = await h.world("pn-rate-other");
    const value = token();
    const statuses: number[] = [];
    for (let n = 0; n < 61; n += 1) {
      statuses.push((await post(w, no(value))).status);
    }
    expect(statuses.slice(0, 60)).toEqual(Array.from({ length: 60 }, () => 200));
    expect(statuses[60]).toBe(429);
    expect((await post(other, no(value))).status).toBe(200);
  });

  it("never puts a phone's token in a log line or an error body", async () => {
    const w = await h.world("pn-logs");
    const value = token();
    const answers = [
      await post(w, yes(value)),
      await post(w, yes(value, { turnstile_token: "synthetic-check" })),
      await post(w, no(value)),
    ];
    expect(JSON.stringify(h.logs)).not.toContain(value);
    expect(answers.map((a) => a.text).join("")).not.toContain(value);
  });
});

describe("the settings flag", { timeout: 180_000 }, () => {
  const settings = (w: W) => h.call(w, "GET", "/api/mobile-app/settings");
  const flags = (answer: { json: Record<string, unknown> | null }) => {
    const data = (answer.json as { data: Record<string, unknown> }).data;
    return [data.phone_notifications, data.push_notifications];
  };
  const PLAN = ["mobile.listing", "module.engagement", "communications.push"];

  async function listed(w: W, appKey = APP_KEY): Promise<void> {
    await h.direct`
      insert into platform.app_listings
        (id, app_id, community_id, status, featured, sort_order, suburb, state, postcode,
         street_address, latitude, longitude, verified, version, created_at, updated_at)
      select ${newId()}::uuid, a.id, ${w.communityId}::uuid, 'live', false, 0, 'Synthetic Hill',
        'NSW', '2000', null, -33.87, 151.21, false, 1, now(), now()
      from platform.mobile_apps a where a.key = ${appKey}
    `;
  }

  async function ready(label: string, plan: string[] = PLAN): Promise<W> {
    const w = await h.world(label);
    await withPlan(w, plan);
    await listed(w);
    return w;
  }

  beforeEach(async () => {
    await h.direct`
      update platform.mobile_apps set push_app_id = ${PROJECT} where key = ${APP_KEY}
    `;
  });

  it("is true with the keys, a matching app id and the plan", async () => {
    const answer = await settings(await ready("sf-on"));
    expect(answer.status).toBe(200);
    expect(flags(answer)).toEqual([true, false]);
  });

  it("is false without the keys, a listing, a matching app id or the plan", async () => {
    const w = await ready("sf-off");
    state.keys = null;
    expect(flags(await settings(w))).toEqual([false, false]);
    state.keys = KEYS;
    await h.direct`
      update platform.mobile_apps set push_app_id = 'another-project' where key = ${APP_KEY}
    `;
    expect(flags(await settings(w))).toEqual([false, false]);
    await h.direct`
      update platform.mobile_apps set push_app_id = ${PROJECT} where key = ${APP_KEY}
    `;
    const unlisted = await h.world("sf-nolisting");
    await withPlan(unlisted, PLAN);
    expect(flags(await settings(unlisted))).toEqual([false, false]);
    for (const missing of ["communications.push", "module.engagement"]) {
      const lacking = await ready(
        `sf-no-${missing.slice(0, 3)}`,
        PLAN.filter((key) => key !== missing),
      );
      expect(flags(await settings(lacking)), missing).toEqual([false, false]);
    }
  });

  it("is never true when the plan or the registry can't be read", async () => {
    const w = await ready("sf-outage");
    state.appsFail = true;
    expect((await settings(w)).status).toBe(503);
    state.appsFail = false;
    state.planFails = true;
    expect((await settings(w)).status).toBe(503);
  });
});

describe("the inbox", { timeout: 180_000 }, () => {
  const DAY = 86_400_000;
  const ago = (days: number) => new Date(CLOCK.getTime() - days * DAY).toISOString();
  const inbox = async (w: W, path = "/api/mobile-app/notifications") => {
    const answer = await h.call(w, "GET", path);
    expect(answer.status).toBe(200);
    return (answer.json as { success: boolean; data: Record<string, unknown>[] }).data;
  };

  async function inboxWorld(label: string, push = true): Promise<W> {
    const w = await h.world(label);
    await withPlan(w, [
      "mobile.listing",
      "module.engagement",
      ...(push ? ["communications.push"] : []),
    ]);
    return w;
  }

  async function notice(w: W, title: string, approved = true, expiry: string | null = null) {
    const id = newId();
    await h.direct`
      insert into app.notices (org_id, community_id, id, title, body_html, link, category, priority, publish_date,
        expiry_date, is_active, approval_status, approved_by, approved_at, pinned_at, author_user_id, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${title}, '<p>Body</p>', null, 'announcement',
        'medium', '2026-09-01', ${expiry}::date, true, ${approved ? "approved" : "pending"},
        ${approved ? newId() : null}::uuid, ${approved ? CLOCK.toISOString() : null}::timestamptz, null,
        ${newId()}::uuid, ${CLOCK.toISOString()}::timestamptz, ${CLOCK.toISOString()}::timestamptz)
    `;
    return id;
  }

  async function bulletin(w: W, title: string, status = "published") {
    const id = newId();
    await h.direct`
      insert into app.bulletins (org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at,
        published_at, public_object_key, author_user_id, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${title}, 'text', '<p>x</p>', ${status},
        '2026-12-01', null, ${status === "published" ? "2026-12-01T00:00:00Z" : null}::timestamptz, null,
        ${newId()}::uuid, ${CLOCK.toISOString()}::timestamptz, ${CLOCK.toISOString()}::timestamptz)
    `;
    return id;
  }

  async function event(w: W, title: string, date: string) {
    const id = newId();
    await h.direct`
      insert into app.events (org_id, community_id, id, title, description, categories, start_date, start_time,
        end_date, location_type, address, require_rsvp, status, publish_at, author_user_id, created_at, updated_at)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${title}, 'About it', ${["general"]}::text[],
        ${date}::date, null, ${date}::date, 'physical', '1 Church St', false, 'published',
        '2026-12-01T00:00:00Z'::timestamptz, ${newId()}::uuid, ${CLOCK.toISOString()}::timestamptz,
        ${CLOCK.toISOString()}::timestamptz)
    `;
    return id;
  }

  async function sent(
    w: W,
    type: "bulletin" | "notice" | "event",
    itemId: string,
    over: { at?: string | null; audience?: "everyone" | "contacts"; channel?: string } = {},
  ) {
    const id = newId();
    const at = over.at === undefined ? ago(1) : over.at;
    const audience = over.audience ?? "everyone";
    await h.direct`
      insert into app.broadcasts (org_id, community_id, id, client_key, created_by, status, scheduled_at,
        next_attempt_at, started_at, finished_at, kind, item_type, item_id, audience, audience_ids, channel)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${id}::uuid, ${newId()}::uuid, ${newId()}::uuid,
        ${at === null ? "stopped" : "sent"}, ${ago(70)}::timestamptz, ${ago(70)}::timestamptz,
        ${at}::timestamptz, ${CLOCK.toISOString()}::timestamptz, 'announcement', ${type}, ${itemId}::uuid,
        ${audience}, ${audience === "contacts" ? [newId()] : []}::uuid[], ${over.channel ?? "push"})
    `;
    return id;
  }

  it("lists what went to everyone, newest first, in Laravel's shape", async () => {
    const w = await inboxWorld("in-shape");
    const b = await bulletin(w, "Sunday bulletin");
    const n = await notice(w, "Working bee");
    const e = await event(w, "Carols", "2026-12-24");
    const bs = await sent(w, "bulletin", b, { at: ago(3) });
    const ns = await sent(w, "notice", n, { at: ago(2) });
    const es = await sent(w, "event", e, { at: ago(1) });
    const answer = await h.call(w, "GET", "/api/mobile-app/notifications");
    expect(answer.headers.get("cache-control")).toBe("public, max-age=60");
    const data = await inbox(w, "/api/v1/mobile-app/notifications");
    const entry = (
      id: string,
      title: string,
      message: string,
      type: string,
      itemType: string,
      itemId: string,
      days: number,
    ) => ({
      id,
      title,
      message,
      type,
      item_type: itemType,
      item_id: itemId,
      sent_at: ago(days).replace(".000Z", "+00:00"),
    });
    expect(data).toEqual([
      entry(es, "New event", "Carols", "event", "event", e, 1),
      entry(ns, "New notice", "Working bee", "alert", "notice", n, 2),
      entry(bs, "New bulletin", "Sunday bulletin", "update", "bulletin", b, 3),
    ]);
  });

  it("never lists what went to chosen people", async () => {
    const w = await inboxWorld("in-chosen");
    await sent(w, "notice", await notice(w, "For some"), { audience: "contacts" });
    expect(await inbox(w)).toEqual([]);
  });

  it("lists only items anyone can read now", async () => {
    const w = await inboxWorld("in-public");
    await sent(w, "notice", await notice(w, "Pending", false));
    await sent(w, "notice", await notice(w, "Expired", true, "2026-12-01"));
    await sent(w, "bulletin", await bulletin(w, "Draft", "draft"));
    await sent(w, "event", await event(w, "Over", "2026-12-01"));
    await sent(w, "notice", newId());
    expect(await inbox(w)).toEqual([]);
  });

  it("leaves out another community, email, unstarted and anything over 60 days", async () => {
    const w = await inboxWorld("in-left");
    const other = await inboxWorld("in-left-other");
    await sent(other, "notice", await notice(other, "Elsewhere"));
    const n = await notice(w, "Here");
    await sent(w, "notice", n, { channel: "email" });
    await sent(w, "notice", n, { at: null });
    await sent(w, "notice", n, { at: ago(61) });
    expect(await inbox(w)).toEqual([]);
    await sent(w, "notice", n, { at: ago(59) });
    expect(await inbox(w)).toHaveLength(1);
  });

  it("lists 30 at most, and hidden items don't leave the list short", async () => {
    const w = await inboxWorld("in-thirty");
    for (let n = 0; n < 40; n += 1) {
      await sent(w, "notice", await notice(w, `Hidden ${n}`, false), { at: ago(1) });
    }
    for (let n = 0; n < 31; n += 1) {
      await sent(w, "notice", await notice(w, `Shown ${n}`), { at: ago(2) });
    }
    expect(await inbox(w)).toHaveLength(30);
  });

  it("is empty without communications.push", async () => {
    const w = await inboxWorld("in-noplan", false);
    await sent(w, "notice", await notice(w, "Unseen"));
    expect(await inbox(w)).toEqual([]);
  });

  it("answers the same 404 as the app's other reads", async () => {
    const answer = await h.call(
      { host: `nosuch-${h.sfx}.${ZONE}` },
      "GET",
      "/api/mobile-app/notifications",
    );
    expect(answer.status).toBe(404);
  });
});
