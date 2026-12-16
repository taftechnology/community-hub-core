import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EVENT_FULL_MESSAGE,
  publicEventRsvpInvalid,
  publicEventRsvpRateLimited,
  publicEventRsvpResponse,
} from "@community-hub/contracts/events-public";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createFormsRateLimiter,
  createOriginsRepository,
  createSubmissionsRepository,
} from "@community-hub/forms";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  RSVP_RATE_RULE,
  eventsPublicRoutes,
  type EventsPublicDeps,
} from "./events-public-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { createFormSealer } from "./forms-sealer.js";
import { PUBLIC_EVENT_RSVP } from "./gate.js";
import { TARGET_STEPS, limiterHash, unavailable } from "./public-submit-kit.js";
import { startServer } from "./server.js";
import {
  API_HOSTNAME,
  CLOCK,
  arn,
  IP_SENTINEL,
  ORIGIN,
  OTHER_ORIGIN,
  envFor,
  type AppSql,
  type PlatformSql,
  type Scope,
  type TracerRecord,
} from "./test-support/forms-public-harness.js";
import type { TurnstileResult } from "./turnstile.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18650;

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

/** The limiter key the tests configure: built at run time, never a literal secret. */
const LIMITER_KEY = new Uint8Array(32).fill(9);
const kms = createLocalKmsPort();

type Answer = { status: number; text: string; headers: Headers };

/** What a caller can see of an answer: the status, the exact bytes and every header it can compare. */
function seen(answer: Answer) {
  return {
    status: answer.status,
    body: answer.text,
    headers: [...answer.headers.entries()]
      .filter(([name]) => !["date", "x-request-id", "content-length"].includes(name))
      .sort(),
  };
}

type WorldOptions = {
  /** `module.engagement` (default yes). */
  engagement?: boolean;
  /** `module.forms` (default yes). */
  forms?: boolean;
  billing?: "ok" | "read_only";
  origins?: readonly string[];
};

type World = { scope: Scope; event: string };

type SeedEvent = {
  status?: "draft" | "published";
  publishAt?: Date | null;
  startDate?: string;
  endDate?: string;
  requireRsvp?: boolean;
};

const AUTHOR = "00000000-0000-4000-8000-0000000000a1";

describe("public event RSVP: checks before any write", { timeout: 120_000 }, () => {
  let app: AppSql;
  let platform: PlatformSql;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server | undefined;

  const state = {
    turnstile: "passed" as TurnstileResult,
    limiterKey: LIMITER_KEY as Uint8Array | undefined,
    turnstileSecret: "synthetic-secret-value" as string | undefined,
    tracer: undefined as TracerRecord[] | undefined,
    turnstileCalls: 0,
    clock: () => CLOCK,
    limiterClock: () => CLOCK,
  };
  const logs: { message: string; fields: unknown }[] = [];
  const now = () => state.clock();
  const limiterNow = () => state.limiterClock();

  const deps = (): EventsPublicDeps => ({
    checkout: async (role, run) => run((role === "platform" ? platform : app) as never),
    now,
    apiHostname: API_HOSTNAME,
    log: (message, fields) => {
      logs.push({ message, fields });
    },
    guardLog: (message, fields) => {
      logs.push({ message, fields });
    },
    get config() {
      return { turnstileSecret: state.turnstileSecret, limiterKey: state.limiterKey };
    },
    verifyTurnstile: () => {
      state.turnstileCalls += 1;
      return Promise.resolve(state.turnstile);
    },
    sealer: createFormSealer({ kms: () => kms, keyArn: arn() }),
    people: createEventRsvpPeoplePort({ kms, keyArn: arn() }),
    kms: () => kms,
    keyArn: arn(),
    ports: (sql) => ({
      limiter: createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now: limiterNow,
      }),
      submissions: createSubmissionsRepository({
        sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
        clock: { now },
      }),
    }),
    tracer: {
      step(name, statements) {
        state.tracer?.push({ step: name, statements });
      },
    },
  });

  const base = `http://127.0.0.1:${PORT}`;

  async function post(
    body: unknown,
    headers: Record<string, string> = {},
    raw?: string,
  ): Promise<Answer> {
    const response = await fetch(`${base}${PUBLIC_EVENT_RSVP}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        "x-community-hub-client-ip": IP_SENTINEL,
        ...headers,
      },
      body: raw ?? JSON.stringify(body),
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  const SENTINEL = {
    name: "Sentinel Alpha",
    email: "sentinel.alpha@example.org",
    phone: "0491 570 101",
    token: "sentinel-turnstile-token",
  };

  function bodyFor(world: { scope: Scope; event: string }, over: Record<string, unknown> = {}) {
    return {
      community: world.scope.communityId,
      event: world.event,
      name: SENTINEL.name,
      email: SENTINEL.email,
      phone: SENTINEL.phone,
      status: "attending",
      under_18: false,
      turnstile_token: SENTINEL.token,
      ...over,
    };
  }

  async function seedEvent(scope: Scope, o: SeedEvent = {}): Promise<string> {
    const id = newId();
    const status = o.status ?? "published";
    const publishAt =
      status === "published" ? (o.publishAt ?? new Date(CLOCK.getTime() - 86_400_000)) : null;
    await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.events (
          org_id, community_id, id, title, description, categories, tags,
          start_date, start_time, end_date, end_time, location_type,
          address, city, state, postcode, capacity, require_rsvp,
          status, publish_at, views, author_user_id, created_at, updated_at
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid,
          ${"Parish Picnic"}, ${"Seeded event."}, ${["Community"]}::text[], ${[]}::text[],
          ${o.startDate ?? "2026-12-20"}::date, ${"11:30"}::time,
          ${o.endDate ?? "2026-12-20"}::date, ${"14:30"}::time, ${"physical"},
          ${"12 Church St"}, ${"Sydney"}, ${"NSW"}, ${"2000"}, ${null}, ${o.requireRsvp ?? true},
          ${status}, ${publishAt}, 0, ${AUTHOR}::uuid, ${CLOCK}, ${CLOCK}
        )
      `;
    });
    return id;
  }

  async function newCommunity(
    orgId: string,
    label: string,
    origins: readonly string[],
    keys: readonly string[] = ["module.engagement", "module.forms"],
  ): Promise<Scope> {
    const communityId = newId();
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}::uuid, ${orgId}::uuid, ${`rsvp-${label}-${communityId.slice(-12)}`}, 'au')
    `;
    // The plan entitles the organisation; each community is allocated the modules it may use.
    for (const key of keys) {
      await platform`
        insert into platform.community_allocations (community_id, entitlement_key)
        values (${communityId}::uuid, ${key})
      `;
    }
    const scope = { orgId, communityId };
    if (origins.length > 0) {
      await createOriginsRepository({ sql: app as never }).save(scope, origins, CLOCK);
    }
    return scope;
  }

  async function newWorld(label: string, options: WorldOptions = {}): Promise<World> {
    const { engagement = true, forms = true, billing = "ok", origins = [ORIGIN] } = options;
    const orgId = newId();
    const tag = orgId.slice(-12);
    await platform`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}::uuid, ${`rsvp-${label}-${tag}`}, 'au', 'implicit')
    `;
    const planKey = `synth_rsvp_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        ...(engagement ? [{ key: "module.engagement", limit: null }] : []),
        ...(forms ? [{ key: "module.forms", limit: null }] : []),
        { key: "people.directory", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, ${billing === "ok" ? "active" : "canceled"})
    `;
    const scope = await newCommunity(orgId, label, origins, [
      ...(engagement ? ["module.engagement"] : []),
      ...(forms ? ["module.forms"] : []),
      "people.directory",
    ]);
    return { scope, event: await seedEvent(scope) };
  }

  async function rowCount(table: string, scope: Scope): Promise<number> {
    const rows = await direct.unsafe<{ n: string }[]>(
      `select count(*)::text as n from app.${table} where org_id = $1::uuid and community_id = $2::uuid`,
      [scope.orgId, scope.communityId],
    );
    return Number(rows[0]?.n ?? "0");
  }

  async function writes(scope: Scope): Promise<Record<string, number>> {
    return {
      rsvps: await rowCount("event_rsvps", scope),
      submissions: await rowCount("form_submissions", scope),
      forms: await rowCount("forms", scope),
      people: await rowCount("persons", scope),
    };
  }

  async function trace(run: () => Promise<Answer>) {
    const records: TracerRecord[] = [];
    state.tracer = records;
    try {
      return { answer: await run(), records };
    } finally {
      state.tracer = undefined;
    }
  }

  // ---- The causes -----------------------------------------------------------------------

  type Cause = { name: string; body: Record<string, unknown>; origin?: string };
  const causes: Cause[] = [];
  let good: World;

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    app = createPlaintextAppSql(roleUrl("app")) as unknown as AppSql;
    platform = createPlaintextPlatformSql(roleUrl("platform")) as unknown as PlatformSql;
    const started = startServer({ env: envFor(PORT), routes: eventsPublicRoutes(deps()) });
    server = started;
    await new Promise<void>((resolve, reject) => {
      if (started.listening) {
        resolve();
        return;
      }
      started.once("listening", () => resolve());
      started.once("error", reject);
    });

    good = await newWorld("good");
    const cause = (
      name: string,
      world: World,
      over: Record<string, unknown> = {},
      origin?: string,
    ) =>
      causes.push({
        name,
        body: bodyFor(world, over),
        ...(origin === undefined ? {} : { origin }),
      });

    // Each cause has a community of its own, so the per-address limiter of one never meets another.
    causes.push({
      name: "unknown community",
      body: bodyFor(good, { community: newId() }),
    });
    const suspended = await newWorld("susp");
    const done = await suspendCommunity(platform as never, {
      communityId: suspended.scope.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(done.ok).toBe(true);
    cause("suspended", suspended);
    cause("billing read-only", await newWorld("ro", { billing: "read_only" }));
    cause("no module.engagement", await newWorld("noeng", { engagement: false }));
    cause("no module.forms", await newWorld("noforms", { forms: false }));
    const origin = await newWorld("origin");
    cause("origin not allowed", origin, {}, OTHER_ORIGIN);
    // A draft, a future publish time, a completed event, and one that takes no RSVPs.
    const open = await newWorld("events");
    const own = open.scope;
    cause("draft event", open, { event: await seedEvent(own, { status: "draft" }) });
    cause("future publish_at", open, {
      event: await seedEvent(own, { publishAt: new Date(CLOCK.getTime() + 86_400_000) }),
    });
    cause("completed event", open, {
      event: await seedEvent(own, { startDate: "2026-12-08", endDate: "2026-12-10" }),
    });
    cause("require_rsvp off", open, { event: await seedEvent(own, { requireRsvp: false }) });
    cause("unknown event", open, { event: newId() });
    // An event of another community in the same organisation, and one of another organisation.
    const sibling = await newWorld("sib");
    const second = await newCommunity(sibling.scope.orgId, "sib2", [ORIGIN]);
    const otherCommunityEvent = await seedEvent(second);
    cause("event of another community", sibling, { event: otherCommunityEvent });
    const foreign = await newWorld("foreign");
    cause("event of another organisation", await newWorld("foreign2"), { event: foreign.event });
  });

  afterAll(async () => {
    const closing = server;
    if (closing !== undefined) {
      await new Promise<void>((resolve) => {
        closing.closeAllConnections?.();
        closing.close(() => resolve());
      });
    }
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  const send = (c: Cause) => () => post(c.body, c.origin === undefined ? {} : { origin: c.origin });

  it("lists thirteen causes", () => {
    expect(causes).toHaveLength(13);
  });

  it("pin 9: gives the identical bare 404, bytes and header set, for every not-available cause", async () => {
    const answers: { name: string; answer: ReturnType<typeof seen> }[] = [];
    for (const cause of causes) {
      answers.push({ name: cause.name, answer: seen(await send(cause)()) });
    }
    // A malformed Origin never reaches the database; it gets the same bare 404.
    answers.push({
      name: "malformed Origin",
      answer: seen(await post(bodyFor(good), { origin: "https://parish.example.org/path" })),
    });
    const first = answers[0];
    expect(first?.answer.status).toBe(404);
    expect(first?.answer.body).toBe("");
    for (const { name, answer } of answers) {
      expect(answer, name).toEqual(first?.answer);
    }
  });

  it("writes nothing for any cause, and a good event is reached only by the write", async () => {
    const before = await writes(good.scope);
    for (const cause of causes) {
      await send(cause)();
    }
    expect(await writes(good.scope)).toEqual(before);
    // The positive control: an open event of a community with both modules passes every check, so
    // the write runs, and its answer is the one constant 200.
    const fresh = await newWorld("fresh");
    const reached = await post(bodyFor(fresh), { origin: ORIGIN });
    expect(reached.status).toBe(200);
    expect(publicEventRsvpResponse.parse(JSON.parse(reached.text))).toEqual({ ok: true });
    expect((await writes(fresh.scope)).rsvps).toBe(1);
  });

  it("pin 5: an event of another community, or of another organisation, is a 404 with its own community as the control", async () => {
    const mine = await newWorld("pin5");
    const second = await newCommunity(mine.scope.orgId, "pin5b", [ORIGIN]);
    const siblingEvent = await seedEvent(second);
    const foreign = await newWorld("pin5x");
    // Another community of the same organisation: the event exists and is open, in the other community.
    expect((await post(bodyFor(mine, { event: siblingEvent }), { origin: ORIGIN })).status).toBe(
      404,
    );
    // Another organisation's event, sent with this community.
    expect((await post(bodyFor(mine, { event: foreign.event }), { origin: ORIGIN })).status).toBe(
      404,
    );
    // The same two events, each asked for in its own community, pass every check.
    expect(
      (await post(bodyFor({ scope: second, event: siblingEvent }), { origin: ORIGIN })).status,
    ).toBe(200);
    expect((await post(bodyFor(foreign), { origin: ORIGIN })).status).toBe(200);
    expect((await post(bodyFor(mine), { origin: ORIGIN })).status).toBe(200);
  });

  it("pin 6: only a published event whose time has come, that has not ended and wants RSVPs, is open", async () => {
    const world = await newWorld("pin6");
    const scope = world.scope;
    const tryEvent = async (event: string) =>
      (await post(bodyFor(world, { event }), { origin: ORIGIN })).status;
    // Not open: a draft, a publish time after now, a past end date, no RSVP wanted.
    expect(await tryEvent(await seedEvent(scope, { status: "draft" }))).toBe(404);
    expect(
      await tryEvent(await seedEvent(scope, { publishAt: new Date(CLOCK.getTime() + 1_000) })),
    ).toBe(404);
    expect(
      await tryEvent(await seedEvent(scope, { startDate: "2026-12-08", endDate: "2026-12-10" })),
    ).toBe(404);
    expect(await tryEvent(await seedEvent(scope, { requireRsvp: false }))).toBe(404);
    // Open, at each boundary: published at this very instant, and ending on today's date in the
    // community's time zone (13:00 on 14 December in Sydney).
    expect(await tryEvent(await seedEvent(scope, { publishAt: CLOCK }))).toBe(200);
    expect(
      await tryEvent(await seedEvent(scope, { startDate: "2026-12-14", endDate: "2026-12-14" })),
    ).toBe(200);
    expect(await tryEvent(world.event)).toBe(200);
  });

  it("runs the same ordered steps with the same statement counts for every cause, and for a good target", async () => {
    // One untraced pass first, so every cause meets the same warm entitlement cache.
    for (const cause of causes) {
      await send(cause)();
    }
    await post(bodyFor(good), { origin: ORIGIN });
    const outcomes: { name: string; records: TracerRecord[] }[] = [];
    for (const cause of causes) {
      const { records } = await trace(send(cause));
      outcomes.push({ name: cause.name, records });
    }
    const reference = outcomes[0]?.records ?? [];
    expect(reference.map((r) => r.step)).toEqual([...TARGET_STEPS]);
    for (const { name, records } of outcomes) {
      expect(records, name).toEqual(reference);
    }
    // A request that finds its event runs the very same steps (the write follows).
    const found = await trace(() => post(bodyFor(good), { origin: ORIGIN }));
    expect(found.answer.status).toBe(200);
    expect(found.records).toEqual(reference);
  });

  it("answers a request whose checks all passed with the constant 200, and a missing secret with the 503", async () => {
    const reached = await post(bodyFor(good), { origin: ORIGIN });
    expect(reached.status).toBe(200);
    expect(reached.text).toBe(JSON.stringify({ ok: true }));
    state.limiterKey = undefined;
    try {
      const missing = await post(bodyFor(good));
      expect(missing.status).toBe(503);
      expect(missing.text).toBe(await unavailable().text());
    } finally {
      state.limiterKey = LIMITER_KEY;
    }
  });

  // ---- Turnstile and the configuration -------------------------------------------------------

  it("pin 42: a refused Turnstile writes nothing and reaches no database step", async () => {
    const world = await newWorld("turnstile");
    state.turnstile = "failed";
    try {
      const refused = await trace(() => post(bodyFor(world), { origin: ORIGIN }));
      expect(refused.answer.status).toBe(403);
      expect(JSON.parse(refused.answer.text)).toEqual({ error: "turnstile_failed" });
      expect(refused.records).toEqual([]);
      expect(await rowCount("public_rate_limits", world.scope)).toBe(0);
      state.turnstile = "unavailable";
      const down = await trace(() => post(bodyFor(world), { origin: ORIGIN }));
      expect(down.answer.status).toBe(503);
      expect(down.answer.text).toBe(await unavailable().text());
      expect(down.records).toEqual([]);
      expect(await rowCount("public_rate_limits", world.scope)).toBe(0);
    } finally {
      state.turnstile = "passed";
    }
    // The positive control: with Turnstile passed the same request does reach the database.
    const passed = await trace(() => post(bodyFor(world), { origin: ORIGIN }));
    expect(passed.records.map((r) => r.step)).toEqual([...TARGET_STEPS]);
    expect(await rowCount("public_rate_limits", world.scope)).toBe(1);
  });

  it("pin 32: a missing key or client address is a 503 before Turnstile and before anything is counted", async () => {
    const world = await newWorld("config");
    const expected = await unavailable().text();
    const calls = state.turnstileCalls;

    state.limiterKey = undefined;
    try {
      const noKey = await trace(() => post(bodyFor(world), { origin: ORIGIN }));
      expect(noKey.answer.status).toBe(503);
      expect(noKey.answer.text).toBe(expected);
      expect(noKey.records).toEqual([]);
    } finally {
      state.limiterKey = LIMITER_KEY;
    }
    state.limiterKey = new Uint8Array(31).fill(9);
    try {
      const short = await trace(() => post(bodyFor(world), { origin: ORIGIN }));
      expect(short.answer.status).toBe(503);
      expect(short.records).toEqual([]);
    } finally {
      state.limiterKey = LIMITER_KEY;
    }
    const noAddress = await trace(() =>
      post(bodyFor(world), { origin: ORIGIN, "x-community-hub-client-ip": "" }),
    );
    expect(noAddress.answer.status).toBe(503);
    expect(noAddress.answer.text).toBe(expected);
    expect(noAddress.records).toEqual([]);
    state.turnstileSecret = undefined;
    try {
      const noSecret = await trace(() => post(bodyFor(world), { origin: ORIGIN }));
      expect(noSecret.answer.status).toBe(503);
      expect(noSecret.records).toEqual([]);
    } finally {
      state.turnstileSecret = "synthetic-secret-value";
    }
    expect(state.turnstileCalls).toBe(calls);
    expect(await rowCount("public_rate_limits", world.scope)).toBe(0);
  });

  // ---- The body ------------------------------------------------------------------------------

  it("pin 17: a missing or non-boolean under_18 is a 400 that names it and nothing else", async () => {
    const world = await newWorld("under18");
    const without = Object.fromEntries(
      Object.entries(bodyFor(world)).filter(([name]) => name !== "under_18"),
    );
    const missing = await trace(() => post(without, { origin: ORIGIN }));
    expect(missing.answer.status).toBe(400);
    expect(publicEventRsvpInvalid.parse(JSON.parse(missing.answer.text))).toEqual({
      error: "invalid",
      fields: ["under_18"],
    });
    expect(missing.records).toEqual([]);
    const text = await post(bodyFor(world, { under_18: "false" }), { origin: ORIGIN });
    expect(text.status).toBe(400);
    expect(JSON.parse(text.text)).toEqual({ error: "invalid", fields: ["under_18"] });
    expect(await rowCount("public_rate_limits", world.scope)).toBe(0);
  });

  it("answers 415, 400 and 404 for a wrong media type, unreadable JSON, a bad body and another hostname, with field names only", async () => {
    const world = await newWorld("body");
    const wrongType = await fetch(`${base}${PUBLIC_EVENT_RSVP}`, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-community-hub-hostname": API_HOSTNAME,
        "x-community-hub-client-ip": IP_SENTINEL,
      },
      body: JSON.stringify(bodyFor(world)),
    });
    expect(wrongType.status).toBe(415);
    const unreadable = await post(undefined, {}, "{ not json");
    expect(unreadable.status).toBe(400);
    expect(JSON.parse(unreadable.text)).toEqual({ error: "invalid", fields: [] });
    const bad = await post(
      bodyFor(world, { email: "not-an-email", name: "", status: "yes", [SENTINEL.token]: 1 }),
    );
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.text)).toEqual({ error: "invalid", fields: ["name", "email", "status"] });
    expect(bad.text).not.toContain("not-an-email");
    expect(bad.text).not.toContain(SENTINEL.token);
    const offHost = await post(bodyFor(world), {
      "x-community-hub-hostname": "other.example.test",
    });
    expect(offHost.status).toBe(404);
    expect(offHost.text).toBe("");
    expect(await rowCount("public_rate_limits", world.scope)).toBe(0);
  });

  // ---- The limiter ---------------------------------------------------------------------------

  it("pin 31: counts under scope engagement.rsvp, 10 a minute per address and community, and the 11th is a 429", async () => {
    const world = await newWorld("limit");
    // A request for an event that is not open still counts: the community was found.
    const notOpen = bodyFor(world, { event: newId() });
    for (let n = 1; n <= 10; n += 1) {
      const answer = await post(notOpen, { origin: ORIGIN });
      expect(answer.status, `request ${n}`).toBe(404);
    }
    const eleventh = await post(bodyFor(world), { origin: ORIGIN });
    expect(eleventh.status).toBe(429);
    expect(eleventh.headers.get("retry-after")).toBe("60");
    expect(publicEventRsvpRateLimited.parse(JSON.parse(eleventh.text))).toEqual({
      error: "rate_limited",
    });
    const rows = await direct<{ scope: string; count: number }[]>`
      select scope, count from app.public_rate_limits
      where org_id = ${world.scope.orgId}::uuid and community_id = ${world.scope.communityId}::uuid
    `;
    expect(rows.map((r) => r.scope)).toEqual(["engagement.rsvp"]);
    // The twelfth shows the counter keeps counting past the limit.
    expect((await post(bodyFor(world), { origin: ORIGIN })).status).toBe(429);
    // Another community of the same address has its own bucket.
    const other = await newWorld("limit2");
    expect((await post(bodyFor(other), { origin: ORIGIN })).status).toBe(200);
  });

  it("pin 52: the limit holds across letter cases of the community id, in one bucket", async () => {
    const world = await newWorld("case");
    const lower = world.scope.communityId.toLowerCase();
    const upper = lower.toUpperCase();
    const mixed = lower.replace(/[a-f]/g, (c, i: number) => (i % 2 === 0 ? c.toUpperCase() : c));
    const notOpen = (community: string) => bodyFor(world, { community, event: newId() });
    for (let n = 1; n <= 10; n += 1) {
      const answer = await post(notOpen(n % 2 === 0 ? upper : lower), { origin: ORIGIN });
      expect(answer.status, `request ${n}`).toBe(404);
    }
    expect((await post(notOpen(upper), { origin: ORIGIN })).status).toBe(429);
    expect((await post(notOpen(mixed), { origin: ORIGIN })).status).toBe(429);
    expect((await post(notOpen(lower), { origin: ORIGIN })).status).toBe(429);
    expect(await rowCount("public_rate_limits", world.scope)).toBe(1);
  });

  it("pin 53: the target step judges one instant, so the entitlement cache cannot expire between the two module checks", async () => {
    const world = await newWorld("clock");
    let reads = 0;
    // Every read of the clock is a minute later than the one before: a second read inside one
    // request would find the entitlement cache stale, and the transaction cannot refill it.
    state.clock = () => new Date(CLOCK.getTime() + 60_000 * reads++);
    try {
      const answer = await post(bodyFor(world), { origin: ORIGIN });
      expect(answer.status).toBe(200);
      expect(reads).toBeGreaterThan(0);
      expect(logs.filter((l) => l.message === "entitlement_guard_failed")).toEqual([]);
    } finally {
      state.clock = () => CLOCK;
    }
  });

  it("pin 55: the event rule uses the Sydney day, not the UTC day", async () => {
    const world = await newWorld("zone");
    // 14:00 UTC on 14 December is 01:00 on 15 December in Sydney: an event that ends on the 14th
    // has ended there, though it has not in UTC.
    const ends14 = await seedEvent(world.scope, { startDate: "2026-12-14", endDate: "2026-12-14" });
    const at = new Date("2026-12-14T14:00:00Z");
    state.clock = () => at;
    try {
      expect((await post(bodyFor(world, { event: ends14 }), { origin: ORIGIN })).status).toBe(404);
    } finally {
      state.clock = () => CLOCK;
    }
    expect((await post(bodyFor(world, { event: ends14 }), { origin: ORIGIN })).status).toBe(200);
  });

  it("pin 55: the limiter window is sixty seconds", async () => {
    expect(RSVP_RATE_RULE).toEqual({ name: "engagement.rsvp", windowSeconds: 60, limit: 10 });
    const world = await newWorld("window");
    state.limiterClock = () => new Date(CLOCK.getTime() + 30_500);
    try {
      await post(bodyFor(world), { origin: ORIGIN });
    } finally {
      state.limiterClock = () => CLOCK;
    }
    const rows = await direct<{ window_start: Date }[]>`
      select window_start from app.public_rate_limits
      where org_id = ${world.scope.orgId}::uuid and community_id = ${world.scope.communityId}::uuid
    `;
    expect(rows.map((r) => new Date(r.window_start).toISOString())).toEqual([CLOCK.toISOString()]);
  });

  it("pin 55: the 429 is the same for a known and an unknown event, headers and body", async () => {
    const known = await newWorld("r429a");
    const unknown = await newWorld("r429b");
    const eleventh = async (world: World, event: string) => {
      for (let n = 1; n <= 10; n += 1) {
        await post(bodyFor(world, { event }), { origin: ORIGIN });
      }
      return post(bodyFor(world, { event }), { origin: ORIGIN });
    };
    const a = await eleventh(known, known.event);
    const b = await eleventh(unknown, newId());
    expect(a.status).toBe(429);
    expect(seen(a)).toEqual(seen(b));
  });

  it("answers an unknown community without counting anything", async () => {
    const before = await direct<
      { n: string }[]
    >`select count(*)::text as n from app.public_rate_limits`;
    const answer = await post(bodyFor(good, { community: newId() }), { origin: ORIGIN });
    expect(answer.status).toBe(404);
    const after = await direct<
      { n: string }[]
    >`select count(*)::text as n from app.public_rate_limits`;
    expect(after[0]?.n).toBe(before[0]?.n);
  });

  it("pin 45: the stored key is the keyed hash of the community and address, never the address or an unkeyed hash", async () => {
    const world = await newWorld("keyhash");
    const answer = await post(bodyFor(world), { origin: ORIGIN });
    expect(answer.status).toBe(200);
    const rows = await direct<{ key_hash: Buffer }[]>`
      select key_hash from app.public_rate_limits
      where org_id = ${world.scope.orgId}::uuid and community_id = ${world.scope.communityId}::uuid
    `;
    expect(rows).toHaveLength(1);
    const stored = Buffer.from(rows[0]?.key_hash ?? []);
    expect(
      stored.equals(Buffer.from(limiterHash(LIMITER_KEY, world.scope.communityId, IP_SENTINEL))),
    ).toBe(true);
    const unkeyed = createHash("sha256")
      .update(`${world.scope.communityId}\0${IP_SENTINEL}`)
      .digest();
    expect(stored.equals(unkeyed)).toBe(false);
    expect(stored.equals(createHash("sha256").update(IP_SENTINEL).digest())).toBe(false);
    expect(stored.includes(Buffer.from(IP_SENTINEL))).toBe(false);
    expect(stored).toHaveLength(32);
  });

  // ---- Entitlements, billing, suspension: each one on its own -------------------------------

  it("pin 8: a community with module.engagement but without module.forms gets the uniform 404, the same as an unknown event", async () => {
    const noForms = await newWorld("only-eng", { forms: false });
    const withForms = await newWorld("both");
    const refused = await post(bodyFor(noForms), { origin: ORIGIN });
    const unknownEvent = await post(bodyFor(withForms, { event: newId() }), { origin: ORIGIN });
    expect(refused.status).toBe(404);
    expect(seen(refused)).toEqual(seen(unknownEvent));
    expect((await post(bodyFor(withForms), { origin: ORIGIN })).status).toBe(200);
  });

  it("pin 43: a community with module.forms but without module.engagement gets the uniform 404", async () => {
    const noEngagement = await newWorld("only-forms", { engagement: false });
    const refused = await post(bodyFor(noEngagement), { origin: ORIGIN });
    expect(refused.status).toBe(404);
    expect(refused.text).toBe("");
  });

  it("pin 44: a suspended community and a billing read-only community each get the uniform 404", async () => {
    const readOnly = await newWorld("only-ro", { billing: "read_only" });
    const suspended = await newWorld("only-susp");
    const done = await suspendCommunity(platform as never, {
      communityId: suspended.scope.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(done.ok).toBe(true);
    const a = await post(bodyFor(readOnly), { origin: ORIGIN });
    const b = await post(bodyFor(suspended), { origin: ORIGIN });
    expect(a.status).toBe(404);
    expect(b.status).toBe(404);
    expect(seen(a)).toEqual(seen(b));
    const control = await newWorld("only-ok");
    expect((await post(bodyFor(control), { origin: ORIGIN })).status).toBe(200);
  });

  it("pin 33: an Origin outside the community's website addresses is a 404, with the allowed one as the control", async () => {
    const world = await newWorld("origins", { origins: [ORIGIN] });
    const before = await writes(world.scope);
    const refused = await post(bodyFor(world), { origin: OTHER_ORIGIN });
    expect(refused.status).toBe(404);
    expect(refused.text).toBe("");
    expect(refused.headers.get("access-control-allow-origin")).toBeNull();
    const none = await newWorld("no-addresses", { origins: [] });
    expect((await post(bodyFor(none), { origin: ORIGIN })).status).toBe(404);
    expect(await writes(world.scope)).toEqual(before);
    // The control: the listed address passes, and its answer carries the CORS headers.
    const allowed = await post(bodyFor(world), { origin: ORIGIN });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    // No Origin at all (a server, an app) is not refused by the origin step.
    expect((await post(bodyFor(world))).status).toBe(200);
  });

  // ---- Logs ----------------------------------------------------------------------------------

  it("logs no name, address, phone, token, client address or Origin on any path", async () => {
    const world = await newWorld("logs");
    await post(bodyFor(world), { origin: ORIGIN });
    await post(bodyFor(world, { event: newId() }), { origin: ORIGIN });
    await post(bodyFor(world), { origin: OTHER_ORIGIN });
    await post(bodyFor(world, { email: "bad" }), { origin: ORIGIN });
    const text = JSON.stringify(logs);
    for (const value of [
      SENTINEL.name,
      SENTINEL.email,
      SENTINEL.phone,
      SENTINEL.token,
      IP_SENTINEL,
      ORIGIN,
      OTHER_ORIGIN,
      world.scope.communityId,
      world.event,
    ]) {
      expect(text, value).not.toContain(value);
    }
    expect(logs.length).toBeGreaterThan(0);
    expect(EVENT_FULL_MESSAGE.length).toBeGreaterThan(0);
  });
});
