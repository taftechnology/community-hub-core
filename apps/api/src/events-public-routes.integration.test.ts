import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  EVENT_FULL_MESSAGE,
  publicEventRsvpFull,
  publicEventRsvpInvalid,
  publicEventRsvpResponse,
  publicEventRsvpUnavailable,
} from "@community-hub/contracts/events-public";
import type { KmsPort } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { createEventsRepository } from "@community-hub/engagement";
import { SEAL_LABELS } from "@community-hub/forms";
import { RSVP_LIMIT } from "@community-hub/engagement";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  EVENT_RSVP_FIELD_KEYS,
  FormsError,
  createFormsRateLimiter,
  createOriginsRepository,
  createSubmissionsRepository,
  ensureSystemFormIn,
  validateSubmission,
} from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import {
  PUBLIC_RSVP_DAILY_CEILING,
  createPublicRsvpWriter,
  eventsPublicRoutes,
  type EventsPublicDeps,
  type EventsPublicHooks,
} from "./events-public-routes.js";
import { resolveContactIn } from "./forms-contact-port.js";
import { createFormSealer } from "./forms-sealer.js";
import { KmsUnavailable } from "./kms/aws-kms-adapter.js";
import { PUBLIC_EVENT_RSVP } from "./gate.js";
import { startServer } from "./server.js";
import {
  API_HOSTNAME,
  CLOCK,
  ORIGIN,
  arn,
  envFor,
  type AppSql,
  type PlatformSql,
  type Scope,
} from "./test-support/forms-public-harness.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18652;

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

const AUTHOR = "00000000-0000-4000-8000-0000000000a1";
const kms = createLocalKmsPort();

type Answer = { status: number; text: string; headers: Headers };

/** What a caller can see of an answer: the status, the exact bytes and every comparable header. */
function seen(answer: Answer) {
  return {
    status: answer.status,
    body: answer.text,
    headers: [...answer.headers.entries()]
      .filter(([name]) => !["date", "x-request-id", "content-length"].includes(name))
      .sort(),
  };
}

type World = { scope: Scope; event: string };

/** The sentinel set of the sweep: it must appear nowhere but the sealed enquiry. */
const SENTINEL = {
  name: "Quillonwick Sentinel",
  given: "Quillonwick",
  family: "Sentinel",
  email: "quillonwick.sentinel@example.org",
  phone: "0491 570 199",
  token: "sentinel-turnstile-token",
};

describe("public event RSVP: the write", { timeout: 180_000 }, () => {
  let app: AppSql;
  let platform: PlatformSql;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let server: Server | undefined;

  const state = {
    hooks: {} as EventsPublicHooks,
    limits: {} as { rsvpLimit?: number; dailyCeiling?: number },
    validate: undefined as typeof validateSubmission | undefined,
    offsetMs: 0,
    /** Set by a test that watches the order inside the write transaction. */
    onKeySession: undefined as (() => Promise<void>) | undefined,
    /** The per-form cap the enquiry repository is built with (undefined: production). */
    maxPerForm: undefined as number | undefined,
    /** Key service calls made since the last reset, and the call number from which all fail. */
    kmsCalls: 0,
    kmsFailFrom: undefined as number | undefined,
    /** Counts `contactIndexes` calls: the first step of any contact lookup. */
    contactLookups: 0,
  };
  const flakyKms: KmsPort = {
    generateDataKey: (keyId, context) => {
      tickKms();
      return kms.generateDataKey(keyId, context);
    },
    decrypt: (keyId, blob, context) => {
      tickKms();
      return kms.decrypt(keyId, blob, context);
    },
  };
  function tickKms(): void {
    state.kmsCalls += 1;
    if (state.kmsFailFrom !== undefined && state.kmsCalls >= state.kmsFailFrom) {
      throw new KmsUnavailable();
    }
  }
  const logs: { message: string; fields: unknown }[] = [];
  const clock = () => new Date(CLOCK.getTime() + state.offsetMs);
  let counter = 0;

  const deps = (): EventsPublicDeps => {
    const realSealer = createFormSealer({ kms: () => flakyKms, keyArn: arn() });
    return {
      checkout: async (role, run) => run((role === "platform" ? platform : app) as never),
      now: clock,
      apiHostname: API_HOSTNAME,
      log: (message, fields) => {
        logs.push({ message, fields });
      },
      guardLog: (message, fields) => {
        logs.push({ message, fields });
      },
      config: { turnstileSecret: "synthetic-secret-value", limiterKey: new Uint8Array(32).fill(9) },
      verifyTurnstile: () => Promise.resolve("passed"),
      sealer: {
        async openOrCreate(tx) {
          const session = await realSealer.openOrCreate(tx);
          await state.onKeySession?.();
          return {
            ...session,
            contactIndexes: (input) => {
              state.contactLookups += 1;
              return session.contactIndexes(input);
            },
          };
        },
        openExisting: (tx) => realSealer.openExisting(tx),
      },
      people: createEventRsvpPeoplePort({ kms, keyArn: arn() }),
      kms: () => flakyKms,
      keyArn: arn(),
      get limits() {
        return state.limits;
      },
      validateAnswers: (...args) => (state.validate ?? validateSubmission)(...args),
      hooks: {
        afterTarget: (scope) => state.hooks.afterTarget?.(scope) ?? Promise.resolve(),
        beforeSystemFormInsert: (tx) =>
          state.hooks.beforeSystemFormInsert?.(tx) ?? Promise.resolve(),
        afterContactLookup: (tx) => state.hooks.afterContactLookup?.(tx) ?? Promise.resolve(),
        beforeContactCreate: (id) => state.hooks.beforeContactCreate?.(id) ?? Promise.resolve(),
        afterDuplicateCheck: (tx) => state.hooks.afterDuplicateCheck?.(tx) ?? Promise.resolve(),
      },
      ports: (sql) => ({
        limiter: createFormsRateLimiter({
          sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
          now: clock,
        }),
        submissions: createSubmissionsRepository({
          sql: sql as Parameters<typeof createSubmissionsRepository>[0]["sql"],
          clock: { now: clock },
          ...(state.maxPerForm === undefined ? {} : { maxPerForm: state.maxPerForm }),
        }),
      }),
    };
  };

  const base = `http://127.0.0.1:${PORT}`;

  /** Each call comes from its own address, so the per-address limiter never gets in the way. */
  async function post(
    body: unknown,
    headers: Record<string, string> = {},
    raw?: string,
  ): Promise<Answer> {
    counter += 1;
    const response = await fetch(`${base}${PUBLIC_EVENT_RSVP}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        "x-community-hub-client-ip": `10.7.${Math.floor(counter / 250)}.${counter % 250}`,
        origin: ORIGIN,
        ...headers,
      },
      body: raw ?? JSON.stringify(body),
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  const visitorEmail = () => `visitor.${newId().slice(-10)}@example.org`;

  function bodyFor(world: World, over: Record<string, unknown> = {}) {
    return {
      community: world.scope.communityId,
      event: world.event,
      name: "Sentinel Alpha",
      email: visitorEmail(),
      status: "attending",
      under_18: false,
      turnstile_token: SENTINEL.token,
      ...over,
    };
  }

  const inScope = <T>(scope: Scope, run: Parameters<typeof withAppTransaction<T>>[2]) =>
    withRequest({ requestId: newId() }, () => withAppTransaction(app as never, scope, run));

  async function seedEvent(
    scope: Scope,
    o: { capacity?: number | null; title?: string } = {},
  ): Promise<string> {
    const id = newId();
    await withAppTransaction(app, scope, async (tx) => {
      await tx`
        insert into app.events (
          org_id, community_id, id, title, description, categories, tags,
          start_date, start_time, end_date, end_time, location_type,
          address, city, state, postcode, capacity, require_rsvp,
          status, publish_at, views, author_user_id, created_at, updated_at
        ) values (
          ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${id}::uuid,
          ${o.title ?? "Parish Picnic"}, ${"Seeded event."}, ${["Community"]}::text[], ${[]}::text[],
          ${"2026-12-20"}::date, ${"11:30"}::time, ${"2026-12-20"}::date, ${"14:30"}::time,
          ${"physical"}, ${"12 Church St"}, ${"Sydney"}, ${"NSW"}, ${"2000"},
          ${o.capacity ?? null}, ${true}, ${"published"},
          ${new Date(CLOCK.getTime() - 86_400_000)}, 0, ${AUTHOR}::uuid, ${CLOCK}, ${CLOCK}
        )
      `;
    });
    return id;
  }

  async function newCommunity(
    orgId: string,
    label: string,
    options: { directory?: boolean } = {},
  ): Promise<Scope> {
    const communityId = newId();
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}::uuid, ${orgId}::uuid, ${`rw-${label}-${communityId.slice(-12)}`}, 'au')
    `;
    for (const key of [
      "module.engagement",
      "module.forms",
      ...(options.directory === false ? [] : ["people.directory"]),
    ]) {
      await platform`
        insert into platform.community_allocations (community_id, entitlement_key)
        values (${communityId}::uuid, ${key})
      `;
    }
    const scope = { orgId, communityId };
    await createOriginsRepository({ sql: app as never }).save(scope, [ORIGIN], CLOCK);
    return scope;
  }

  async function newOrg(label: string, options: { directory?: boolean } = {}): Promise<string> {
    const orgId = newId();
    const tag = orgId.slice(-12);
    await platform`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}::uuid, ${`rw-${label}-${tag}`}, 'au', 'implicit')
    `;
    const planKey = `synth_rw_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "module.engagement", limit: null },
        { key: "module.forms", limit: null },
        ...(options.directory === false ? [] : [{ key: "people.directory", limit: null }]),
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, 'active')
    `;
    return orgId;
  }

  async function newWorld(
    label: string,
    options: { directory?: boolean; capacity?: number | null } = {},
  ): Promise<World> {
    const orgId = await newOrg(label, options);
    const scope = await newCommunity(orgId, label, options);
    return { scope, event: await seedEvent(scope, { capacity: options.capacity ?? null }) };
  }

  async function addAdult(
    scope: Scope,
    input: { email?: string; phone?: string; given?: string; family?: string },
  ): Promise<string> {
    return inScope(scope, async (tx) => {
      const made = await createPerson(tx, kms, arn(), {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: input.given ?? "Existing",
        familyName: input.family ?? "Contact",
        email: input.email ?? null,
        phone: input.phone ?? null,
        actorUserId: null,
      });
      return made.personId;
    });
  }

  async function hide(scope: Scope, personId: string): Promise<void> {
    await inScope(scope, async (tx) => {
      await tx`
        update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid
        where id = ${personId}::uuid
      `;
    });
  }

  async function rows<T extends object>(text: string, params: unknown[]): Promise<T[]> {
    return (await direct.unsafe(text, params as never)) as unknown as T[];
  }

  async function count(table: string, scope: Scope, extra = ""): Promise<number> {
    const found = await rows<{ n: string }>(
      `select count(*)::text as n from app.${table} where org_id = $1::uuid and community_id = $2::uuid ${extra}`,
      [scope.orgId, scope.communityId],
    );
    return Number(found[0]?.n ?? "0");
  }

  async function auditCount(scope: Scope): Promise<number> {
    const found = await rows<{ n: string }>(
      "select count(*)::text as n from app.audit_events where org_id = $1::uuid",
      [scope.orgId],
    );
    return Number(found[0]?.n ?? "0");
  }

  /** Every table a public RSVP can write, counted, for "nothing was written" checks. */
  async function snap(scope: Scope) {
    return {
      rsvps: await count("event_rsvps", scope),
      submissions: await count("form_submissions", scope),
      forms: await count("forms", scope),
      versions: await count("form_versions", scope),
      persons: await count("persons", scope),
      activity: await count("person_activity", scope),
      audit: await auditCount(scope),
    };
  }

  async function submissionsOf(scope: Scope) {
    return rows<{
      id: string;
      is_minor: boolean;
      person_id: string | null;
      has_answers: boolean;
      has_child_answers: boolean;
      has_email_bidx: boolean;
      has_phone_bidx: boolean;
      has_key: boolean;
    }>(
      `select s.id::text as id, s.is_minor, s.person_id::text as person_id,
              s.answers is not null as has_answers, s.child_answers is not null as has_child_answers,
              s.submitter_email_bidx is not null as has_email_bidx,
              s.submitter_phone_bidx is not null as has_phone_bidx,
              exists (select 1 from app.form_submission_keys k where k.submission_id = s.id) as has_key
       from app.form_submissions s
       where s.org_id = $1::uuid and s.community_id = $2::uuid order by s.submitted_at, s.id`,
      [scope.orgId, scope.communityId],
    );
  }

  async function auditRows(scope: Scope) {
    return rows<{
      action: string;
      purpose: string;
      actor_kind: string;
      actor_id: string | null;
      target_ids: string[];
    }>(
      `select action, purpose, actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
       from app.audit_events where org_id = $1::uuid and action like 'engagement.event.rsvp%' order by seq`,
      [scope.orgId],
    );
  }

  /** Holds an event's delete open until `run` is waiting for it, then lets it commit. */
  async function behindDelete<T>(
    scope: { orgId: string; communityId: string },
    eventId: string,
    run: () => Promise<T>,
  ): Promise<T> {
    let holding = () => {};
    let open = () => {};
    const held = new Promise<void>((resolve) => (holding = resolve));
    const gate = new Promise<void>((resolve) => (open = resolve));
    const repo = createEventsRepository({
      sql: app as never,
      people: createEventRsvpPeoplePort({ kms, keyArn: arn() }),
      now: () => new Date(),
    });
    const deleting = withRequest({ requestId: newId() }, () =>
      repo.delete(
        { orgId: scope.orgId, communityId: scope.communityId },
        { id: eventId, actorUserId: newId() },
        {
          onCommitting: async () => {
            holding();
            await gate;
          },
        },
      ),
    );
    await held;
    const racing = run();
    for (let turn = 0; ; turn += 1) {
      const [waiting] = await direct<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `;
      if (waiting!.n > 0) break;
      expect(turn, "the write never waited for the delete").toBeLessThan(500);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    open();
    await deleting;
    return racing;
  }

  async function rsvpRows(scope: Scope) {
    return rows<{
      id: string;
      event_id: string;
      person_id: string;
      status: string;
      source: string;
      added_by_user_id: string | null;
    }>(
      `select id::text as id, event_id::text as event_id, person_id::text as person_id, status,
              source, added_by_user_id::text as added_by_user_id
       from app.event_rsvps where org_id = $1::uuid and community_id = $2::uuid order by created_at, id`,
      [scope.orgId, scope.communityId],
    );
  }

  async function rsvpActivity(scope: Scope) {
    return rows<{
      person_id: string;
      actor_user_id: string | null;
      detail: Record<string, unknown>;
    }>(
      `select person_id::text as person_id, actor_user_id::text as actor_user_id, detail
       from app.person_activity
       where org_id = $1::uuid and community_id = $2::uuid and kind = 'event_rsvp'`,
      [scope.orgId, scope.communityId],
    );
  }

  /** The enquiry's sealed answers, opened with the community key. */
  async function openAnswers(scope: Scope, submissionId: string): Promise<Record<string, unknown>> {
    return inScope(scope, async (tx) => {
      const stored = await tx<{ answers: Uint8Array }[]>`
        select answers from app.form_submissions where id = ${submissionId}::uuid
      `;
      const session = await createFormSealer({ kms: () => kms, keyArn: arn() }).openOrCreate(tx);
      const text = await session.open({
        label: SEAL_LABELS.answers,
        rowId: submissionId,
        bytes: new Uint8Array(stored[0]?.answers ?? []),
      });
      return JSON.parse(text) as Record<string, unknown>;
    });
  }

  const personsOf = (scope: Scope) =>
    rows<{
      id: string;
      source: string;
      is_minor: boolean;
      has_email: boolean;
      has_phone: boolean;
    }>(
      `select id::text as id, source, is_minor, email_bidx is not null as has_email,
              phone_bidx is not null as has_phone from app.persons
       where org_id = $1::uuid and community_id = $2::uuid order by created_at, id`,
      [scope.orgId, scope.communityId],
    );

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

  const reset = () => {
    state.hooks = {};
    state.limits = {};
    state.validate = undefined;
    state.offsetMs = 0;
    state.onKeySession = undefined;
    state.maxPerForm = undefined;
    state.kmsCalls = 0;
    state.kmsFailFrom = undefined;
    state.contactLookups = 0;
    logs.length = 0;
  };

  // ---- The constants --------------------------------------------------------------------------

  it("keeps the production limits: 5,000 RSVPs an event and 1,000 public enquiries in 24 hours", () => {
    expect(RSVP_LIMIT).toBe(5_000);
    expect(PUBLIC_RSVP_DAILY_CEILING).toBe(1_000);
  });

  // ---- The same answer ------------------------------------------------------------------------

  it("pin 13: a new RSVP, a repeat, a visitor with no link and a child get the same 200, byte for byte", async () => {
    reset();
    const world = await newWorld("same200");
    const typed = visitorEmail();
    const created = await post(bodyFor(world, { email: typed }));
    const repeat = await post(bodyFor(world, { email: typed }));
    const noLink = await post(bodyFor(world, { name: "Mononym" }));
    const child = await post(bodyFor(world, { under_18: true }));
    for (const answer of [created, repeat, noLink, child]) {
      expect(answer.status).toBe(200);
      expect(answer.text).toBe(JSON.stringify({ ok: true }));
      expect(publicEventRsvpResponse.parse(JSON.parse(answer.text))).toEqual({ ok: true });
    }
    expect(seen(repeat)).toEqual(seen(created));
    expect(seen(noLink)).toEqual(seen(created));
    expect(seen(child)).toEqual(seen(created));
    expect(created.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    // What each one did, so the equal answers are not equal by accident.
    expect(await count("event_rsvps", world.scope)).toBe(1);
    expect(await count("form_submissions", world.scope)).toBe(3);
  });

  it("pin 36 and pin 22 and pin 23: a new RSVP makes an adult contact from source event_rsvp, a public RSVP with no adding user, one activity line with ids only, and one audit row by the system", async () => {
    reset();
    const world = await newWorld("new");
    const typed = visitorEmail();
    const answer = await post(bodyFor(world, { email: typed, status: "maybe" }));
    expect(answer.status).toBe(200);
    const persons = await personsOf(world.scope);
    expect(persons).toHaveLength(1);
    expect(persons[0]).toMatchObject({ source: "event_rsvp", is_minor: false });
    const rsvps = await rsvpRows(world.scope);
    expect(rsvps).toHaveLength(1);
    expect(rsvps[0]).toMatchObject({
      event_id: world.event,
      person_id: persons[0]?.id,
      status: "maybe",
      source: "public",
      added_by_user_id: null,
    });
    // The enquiry is linked to the contact and sealed as an adult's.
    const submissions = await submissionsOf(world.scope);
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      person_id: persons[0]?.id,
      is_minor: false,
      has_answers: true,
      has_child_answers: false,
      has_email_bidx: true,
      has_key: false,
    });
    // One line in the contact's Activity Logs: ids only, no actor.
    const activity = await rsvpActivity(world.scope);
    expect(activity).toEqual([
      {
        person_id: persons[0]?.id,
        actor_user_id: null,
        detail: { eventId: world.event, action: "added", source: "public" },
      },
    ]);
    // The RSVP's enquiry is linked to the contact, and still gets no form line of its own.
    expect(await count("person_activity", world.scope, "and kind = 'form_submission'")).toBe(0);
    // One audit row: the system, ids only (the event and the RSVP), and the purpose is the action.
    const audit = await auditRows(world.scope);
    expect(audit).toEqual([
      {
        action: "engagement.event.rsvp_added",
        purpose: "engagement.event.rsvp_added",
        actor_kind: "system",
        actor_id: null,
        target_ids: [world.event, rsvps[0]?.id],
      },
    ]);
    // The system form: one per community, hidden, with one published version.
    const forms = await rows<{ slug: string; status: string; system_key: string; n: string }>(
      `select f.slug, f.status, f.system_key,
              (select count(*)::text from app.form_versions v where v.form_id = f.id and v.state = 'published') as n
       from app.forms f where f.org_id = $1::uuid and f.community_id = $2::uuid`,
      [world.scope.orgId, world.scope.communityId],
    );
    expect(forms).toEqual([
      { slug: "system-event-rsvp", status: "inactive", system_key: "event_rsvp", n: "1" },
    ]);
  });

  it("links an existing visible adult by email and never changes it", async () => {
    reset();
    const world = await newWorld("link");
    const typed = visitorEmail();
    const existing = await addAdult(world.scope, { email: typed, phone: "0491 570 120" });
    const before = await rows<{ text: string }>(
      "select to_jsonb(p)::text as text from app.persons p where p.id = $1::uuid",
      [existing],
    );
    const answer = await post(
      bodyFor(world, { email: typed.toUpperCase().replace("@EXAMPLE.ORG", "@example.org") }),
    );
    expect(answer.status).toBe(200);
    expect(await count("persons", world.scope)).toBe(1);
    expect((await rsvpRows(world.scope)).map((r) => r.person_id)).toEqual([existing]);
    expect((await submissionsOf(world.scope))[0]?.person_id).toBe(existing);
    const after = await rows<{ text: string }>(
      "select to_jsonb(p)::text as text from app.persons p where p.id = $1::uuid",
      [existing],
    );
    expect(after).toEqual(before);
  });

  // ---- Full events ----------------------------------------------------------------------------

  it("pin 10: a full event gives the same 409 to a new visitor, a repeat, a visitor with no link and a child, and writes nothing; declined takes no seat", async () => {
    reset();
    const world = await newWorld("full", { capacity: 1 });
    const holder = visitorEmail();
    expect((await post(bodyFor(world, { email: holder }))).status).toBe(200);
    const before = await snap(world.scope);
    const answers = [
      await post(bodyFor(world)),
      await post(bodyFor(world, { email: holder })),
      await post(bodyFor(world, { name: "Mononym" })),
      await post(bodyFor(world, { under_18: true })),
      await post(bodyFor(world, { status: "maybe" })),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(409);
      expect(publicEventRsvpFull.parse(JSON.parse(answer.text))).toEqual({
        error: "event_full",
        message: EVENT_FULL_MESSAGE,
      });
      expect(seen(answer)).toEqual(seen(answers[0] as Answer));
    }
    expect(answers[0]?.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(await snap(world.scope)).toEqual(before);
    // Declined takes no seat: the same full event still takes it.
    expect((await post(bodyFor(world, { status: "declined" }))).status).toBe(200);
    expect(await count("event_rsvps", world.scope)).toBe(2);
  });

  it("pin 10: the RSVP limit gives the same 409, for a child as for an adult, and writes nothing", async () => {
    reset();
    const world = await newWorld("limit");
    state.limits = { rsvpLimit: 1 };
    expect((await post(bodyFor(world))).status).toBe(200);
    const before = await snap(world.scope);
    for (const over of [{}, { under_18: true }, { name: "Mononym" }, { status: "declined" }]) {
      const answer = await post(bodyFor(world, over));
      expect(answer.status).toBe(409);
      expect(answer.text).toBe(
        JSON.stringify({ error: "event_full", message: EVENT_FULL_MESSAGE }),
      );
    }
    expect(await snap(world.scope)).toEqual(before);
  });

  // ---- A repeat -------------------------------------------------------------------------------

  it("pin 14: a repeat writes nothing at all", async () => {
    reset();
    const world = await newWorld("repeat");
    const typed = visitorEmail();
    expect((await post(bodyFor(world, { email: typed }))).status).toBe(200);
    const before = await snap(world.scope);
    const repeat = await post(bodyFor(world, { email: typed, status: "declined" }));
    expect(repeat.status).toBe(200);
    expect(await snap(world.scope)).toEqual(before);
    expect((await rsvpRows(world.scope))[0]?.status).toBe("attending");
  });

  it("pin 14: a repeat that is the community's first public RSVP leaves no system form and no version", async () => {
    reset();
    const world = await newWorld("firstrepeat");
    const typed = visitorEmail();
    const staffAdded = await addAdult(world.scope, { email: typed });
    await rows(
      `insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
       values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, 'attending', 'staff', $6::uuid, now())`,
      [world.scope.orgId, world.scope.communityId, newId(), world.event, staffAdded, AUTHOR],
    );
    const before = await snap(world.scope);
    expect(before.forms).toBe(0);
    const answer = await post(bodyFor(world, { email: typed }));
    expect(answer.status).toBe(200);
    expect(await snap(world.scope)).toEqual(before);
    expect(await count("form_submissions", world.scope)).toBe(0);
  });

  it("pin 14: a conflicting RSVP that appears after the duplicate check is a repeat and leaves no enquiry", async () => {
    reset();
    const world = await newWorld("raced");
    const typed = visitorEmail();
    const existing = await addAdult(world.scope, { email: typed });
    state.hooks = {
      afterDuplicateCheck: async (tx) => {
        await tx`
          insert into app.event_rsvps (org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at)
          values (${world.scope.orgId}::uuid, ${world.scope.communityId}::uuid, ${newId()}::uuid,
                  ${world.event}::uuid, ${existing}::uuid, 'attending', 'staff', ${AUTHOR}::uuid, now())
        `;
      },
    };
    const before = await snap(world.scope);
    const answer = await post(bodyFor(world, { email: typed }));
    state.hooks = {};
    expect(answer.status).toBe(200);
    // The hook's row was made inside the transaction, so the repeat's rollback takes it too: the
    // answer is the same 200 and nothing at all stays, no enquiry and no system form either.
    expect(await snap(world.scope)).toEqual(before);
    expect(await count("form_submissions", world.scope)).toBe(0);
  });

  // ---- Children -------------------------------------------------------------------------------

  it("pin 16: under 18 is a sealed child's enquiry and nothing else: no contact, RSVP, activity line, audit row or person", async () => {
    reset();
    const world = await newWorld("child");
    const before = await snap(world.scope);
    const answer = await post(
      bodyFor(world, { under_18: true, name: SENTINEL.name, email: SENTINEL.email }),
    );
    expect(answer.status).toBe(200);
    const submissions = await submissionsOf(world.scope);
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      is_minor: true,
      person_id: null,
      has_answers: false,
      has_child_answers: true,
      has_email_bidx: false,
      has_key: true,
    });
    const after = await snap(world.scope);
    expect(after.persons).toBe(before.persons);
    expect(after.rsvps).toBe(0);
    expect(after.activity).toBe(before.activity);
    expect(after.audit).toBe(0);
    expect(await rsvpActivity(world.scope)).toEqual([]);
    expect(await auditRows(world.scope)).toEqual([]);
  });

  it("gives an RSVP made while the event is being deleted the answer for an event that is gone", async () => {
    reset();
    const world = await newWorld("delrace");
    const raced = await behindDelete(world.scope, world.event, () => post(bodyFor(world)));
    const after = await post(bodyFor(world));
    expect(after.status).toBeLessThan(500);
    expect(after.status).not.toBe(200);
    expect(seen(raced)).toEqual(seen(after));
    expect(await rsvpRows(world.scope)).toEqual([]);
    expect(await count("persons", world.scope)).toBe(0);
  });

  it("pin 16: a child never matches or changes an existing contact that has the same address", async () => {
    reset();
    const world = await newWorld("childmatch");
    const typed = visitorEmail();
    const existing = await addAdult(world.scope, { email: typed });
    const answer = await post(bodyFor(world, { under_18: true, email: typed }));
    expect(answer.status).toBe(200);
    expect(await rsvpRows(world.scope)).toEqual([]);
    expect((await submissionsOf(world.scope))[0]?.person_id).toBeNull();
    expect((await personsOf(world.scope)).map((p) => p.id)).toEqual([existing]);
  });

  // ---- No link --------------------------------------------------------------------------------

  const noLinkRow = async (world: World, expectedPersons: number) => {
    const submissions = await submissionsOf(world.scope);
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      is_minor: false,
      person_id: null,
      has_answers: true,
      has_child_answers: false,
    });
    expect(await rsvpRows(world.scope)).toEqual([]);
    expect(await rsvpActivity(world.scope)).toEqual([]);
    expect(await count("persons", world.scope)).toBe(expectedPersons);
    // One audit row by the system: the event and the enquiry, no person.
    expect(await auditRows(world.scope)).toEqual([
      {
        action: "engagement.event.rsvp_unlinked",
        purpose: "engagement.event.rsvp_unlinked",
        actor_kind: "system",
        actor_id: null,
        target_ids: [world.event, submissions[0]?.id],
      },
    ]);
  };

  it("pin 18: a hidden contact is not linked and not duplicated: an enquiry, an unlinked audit row, the same 200", async () => {
    reset();
    const world = await newWorld("hiddencontact");
    const typed = visitorEmail();
    const hidden = await addAdult(world.scope, { email: typed });
    await hide(world.scope, hidden);
    const answer = await post(bodyFor(world, { email: typed }));
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(JSON.stringify({ ok: true }));
    await noLinkRow(world, 1);
  });

  it("pin 19: a phone that belongs to a different adult means no link", async () => {
    reset();
    const world = await newWorld("phoneclash");
    const emailA = visitorEmail();
    await addAdult(world.scope, { email: emailA, given: "Adult", family: "Alpha" });
    await addAdult(world.scope, { phone: "0491 570 131", given: "Adult", family: "Beta" });
    const answer = await post(bodyFor(world, { email: emailA, phone: "0491 570 131" }));
    expect(answer.status).toBe(200);
    await noLinkRow(world, 2);
    // With the phone alone, nobody is linked either way: a phone-only match is not linked when an
    // email was given.
    const world2 = await newWorld("phoneonly");
    await addAdult(world2.scope, { phone: "0491 570 132" });
    expect((await post(bodyFor(world2, { phone: "0491 570 132" }))).status).toBe(200);
    await noLinkRow(world2, 1);
  });

  it("pin 20: a one-word name with no match creates no contact, and one with an email match still links", async () => {
    reset();
    const world = await newWorld("oneword");
    const answer = await post(bodyFor(world, { name: "Mononym" }));
    expect(answer.status).toBe(200);
    await noLinkRow(world, 0);
    const matched = await newWorld("onewordmatch");
    const typed = visitorEmail();
    const existing = await addAdult(matched.scope, { email: typed });
    expect((await post(bodyFor(matched, { name: "Mononym", email: typed }))).status).toBe(200);
    expect((await rsvpRows(matched.scope)).map((r) => r.person_id)).toEqual([existing]);
    expect(await count("persons", matched.scope)).toBe(1);
  });

  it("pin 21: a community without people.directory links and creates nobody", async () => {
    reset();
    const world = await newWorld("nodirectory", { directory: false });
    const typed = visitorEmail();
    await addAdult(world.scope, { email: typed });
    const known = await post(bodyFor(world, { email: typed }));
    expect(known.status).toBe(200);
    expect(await rsvpRows(world.scope)).toEqual([]);
    expect((await submissionsOf(world.scope))[0]?.person_id).toBeNull();
    const fresh = await post(bodyFor(world));
    expect(fresh.status).toBe(200);
    expect(seen(fresh)).toEqual(seen(known));
    expect(await count("persons", world.scope)).toBe(1);
    expect(await rsvpRows(world.scope)).toEqual([]);
  });

  it("pin 51: a contact hidden after the lookup and before the share lock gives an enquiry with no link, not a 500", async () => {
    reset();
    const world = await newWorld("hiddenmid");
    const typed = visitorEmail();
    const existing = await addAdult(world.scope, { email: typed });
    state.hooks = {
      afterContactLookup: async (tx) => {
        await tx`
          update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid
          where id = ${existing}::uuid
        `;
      },
    };
    const answer = await post(bodyFor(world, { email: typed }));
    state.hooks = {};
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(JSON.stringify({ ok: true }));
    await noLinkRow(world, 1);
  });

  // ---- First use of the system form ------------------------------------------------------------

  it("pin 28: when a rival makes the system form first, both succeed and there is one form and one version", async () => {
    reset();
    const world = await newWorld("rival");
    state.hooks = {
      beforeSystemFormInsert: async () => {
        // A second first visitor commits the system form on its own connection, at this exact point.
        await withRequest({ requestId: newId() }, () =>
          withAppTransaction(app as never, world.scope, (tx) =>
            ensureSystemFormIn(tx, world.scope, "event_rsvp", { now: CLOCK }),
          ),
        );
      },
    };
    const first = await post(bodyFor(world));
    state.hooks = {};
    const second = await post(bodyFor(world));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await count("forms", world.scope)).toBe(1);
    expect(await count("form_versions", world.scope)).toBe(1);
    expect(await count("form_submissions", world.scope)).toBe(2);
    expect(await count("event_rsvps", world.scope)).toBe(2);
  });

  it("pin 28: two first RSVPs at once, to two events, make one system form", async () => {
    reset();
    const world = await newWorld("twoevents");
    const other = await seedEvent(world.scope);
    const [a, b] = await Promise.all([
      post(bodyFor(world)),
      post(bodyFor({ scope: world.scope, event: other })),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await count("forms", world.scope)).toBe(1);
    expect(await count("form_versions", world.scope)).toBe(1);
    expect(await count("form_submissions", world.scope)).toBe(2);
  });

  // ---- The daily ceiling ----------------------------------------------------------------------

  it("pin 30: at the daily ceiling every caller gets the same 503 before any contact work, whatever their contact", async () => {
    reset();
    const world = await newWorld("ceiling");
    state.limits = { dailyCeiling: 2 };
    // Two enquiries count whatever they were: a child's and a visitor with no link.
    expect((await post(bodyFor(world, { under_18: true }))).status).toBe(200);
    expect((await post(bodyFor(world, { name: "Mononym" }))).status).toBe(200);
    const typed = visitorEmail();
    const known = await addAdult(world.scope, { email: typed });
    let created = 0;
    state.hooks = {
      beforeContactCreate: () => {
        created += 1;
        return Promise.resolve();
      },
    };
    const before = await snap(world.scope);
    const answers = [
      await post(bodyFor(world)),
      await post(bodyFor(world, { email: typed })),
      await post(bodyFor(world, { name: "Mononym" })),
      await post(bodyFor(world, { under_18: true })),
    ];
    state.hooks = {};
    for (const answer of answers) {
      expect(answer.status).toBe(503);
      expect(publicEventRsvpUnavailable.parse(JSON.parse(answer.text))).toEqual({
        error: "unavailable",
      });
      expect(seen(answer)).toEqual(seen(answers[0] as Answer));
    }
    // No contact was looked for, made or linked, and nothing was written.
    expect(created).toBe(0);
    expect(await snap(world.scope)).toEqual(before);
    expect((await personsOf(world.scope)).map((p) => p.id)).toEqual([known]);
    // The log line names the community only.
    const lines = logs.filter((l) => l.message === "engagement.rsvp.ceiling_reached");
    expect(lines).toHaveLength(answers.length);
    expect(lines[0]?.fields).toEqual({ communityId: world.scope.communityId });
    // The window moves on: after 24 hours the same caller is taken.
    state.offsetMs = 25 * 3_600_000;
    expect((await post(bodyFor(world))).status).toBe(200);
  });

  it("pin 30: exactly at the ceiling is refused, one below is taken", async () => {
    reset();
    const world = await newWorld("ceilingedge");
    state.limits = { dailyCeiling: 3 };
    expect((await post(bodyFor(world))).status).toBe(200);
    expect((await post(bodyFor(world))).status).toBe(200);
    // Two so far, the ceiling is three: the third is taken.
    expect((await post(bodyFor(world))).status).toBe(200);
    expect((await post(bodyFor(world))).status).toBe(503);
  });

  // ---- The event under the lock --------------------------------------------------------------

  it("pin 7: an event that stops being open between the target step and the write is a 404, and nothing is written", async () => {
    reset();
    const world = await newWorld("recheck");
    const before = await snap(world.scope);
    state.hooks = {
      afterTarget: async () => {
        await rows("update app.events set require_rsvp = false where id = $1::uuid", [world.event]);
      },
    };
    const answer = await post(bodyFor(world));
    state.hooks = {};
    expect(answer.status).toBe(404);
    expect(answer.text).toBe("");
    expect(await snap(world.scope)).toEqual(before);
  });

  it("pin 7: a capacity lowered between the target step and the write is judged under the lock", async () => {
    reset();
    const world = await newWorld("lowered");
    expect((await post(bodyFor(world))).status).toBe(200);
    state.hooks = {
      afterTarget: async () => {
        await rows("update app.events set capacity = 1 where id = $1::uuid", [world.event]);
      },
    };
    const before = await snap(world.scope);
    const answer = await post(bodyFor(world));
    state.hooks = {};
    expect(answer.status).toBe(409);
    expect(await snap(world.scope)).toEqual(before);
  });

  it("opens the key session before the event row is locked", async () => {
    reset();
    const world = await newWorld("order");
    const free: boolean[] = [];
    state.onKeySession = async () => {
      // A second connection asks for the event row without waiting: it fails if the lock is held.
      const got = await direct
        .begin(async (probe) => {
          await probe.unsafe("select 1 from app.events where id = $1::uuid for update nowait", [
            world.event,
          ]);
          return true;
        })
        .catch(() => false);
      free.push(got);
    };
    expect((await post(bodyFor(world))).status).toBe(200);
    state.onKeySession = undefined;
    expect(free).toEqual([true]);
  });

  // ---- Tenancy --------------------------------------------------------------------------------

  it("pin 4: an event of another organisation, or of a sibling community, is a 404 and nothing is written in either community; each is taken in its own", async () => {
    reset();
    const mine = await newWorld("tena");
    const second = await newCommunity(mine.scope.orgId, "tena2");
    const siblingEvent = await seedEvent(second);
    const foreign = await newWorld("tenb");
    const beforeMine = await snap(mine.scope);
    const beforeSecond = await snap(second);
    const beforeForeign = await snap(foreign.scope);
    const wrongOrg = await post(bodyFor(mine, { event: foreign.event }));
    const wrongCommunity = await post(bodyFor(mine, { event: siblingEvent }));
    expect(wrongOrg.status).toBe(404);
    expect(wrongCommunity.status).toBe(404);
    expect(await snap(mine.scope)).toEqual(beforeMine);
    expect(await snap(second)).toEqual(beforeSecond);
    expect(await snap(foreign.scope)).toEqual(beforeForeign);
    // The same three, each in its own community: one RSVP, one system form, one contact each, all
    // with the same slug, and the same visitor address makes a contact in each community.
    const typed = visitorEmail();
    for (const world of [mine, { scope: second, event: siblingEvent }, foreign]) {
      expect((await post(bodyFor(world, { email: typed }))).status).toBe(200);
    }
    for (const scope of [mine.scope, second, foreign.scope]) {
      expect(await count("event_rsvps", scope)).toBe(1);
      expect(await count("forms", scope, "and slug = 'system-event-rsvp'")).toBe(1);
      expect(await count("form_submissions", scope)).toBe(1);
      expect(await count("persons", scope)).toBe(1);
      expect((await rsvpRows(scope))[0]?.event_id).toBe(
        scope === mine.scope ? mine.event : scope === second ? siblingEvent : foreign.event,
      );
    }
  });

  // ---- Failures -------------------------------------------------------------------------------

  it("pin 40: a refused answer check is a 400 naming request fields only, and nothing is written", async () => {
    reset();
    const world = await newWorld("invalid");
    const before = await snap(world.scope);
    state.validate = () => {
      throw new FormsError("invalid_answers", [
        EVENT_RSVP_FIELD_KEYS.email,
        EVENT_RSVP_FIELD_KEYS.eventTitle,
        "under_18",
        "not-a-field",
      ]);
    };
    const answer = await post(bodyFor(world));
    state.validate = undefined;
    expect(answer.status).toBe(400);
    expect(publicEventRsvpInvalid.parse(JSON.parse(answer.text))).toEqual({
      error: "invalid",
      fields: ["email", "under_18"],
    });
    expect(answer.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(await snap(world.scope)).toEqual(before);
  });

  it("pin 46: a failing dependency is a 500 with one fixed body, a service failure a 503 with another, and neither shows the cause", async () => {
    reset();
    const world = await newWorld("failing");
    const before = await snap(world.scope);
    state.validate = () => {
      throw new Error(`database says no to ${SENTINEL.email} at db.internal.example`);
    };
    const boom = await post(bodyFor(world, { email: SENTINEL.email }));
    expect(boom.status).toBe(500);
    expect(boom.text).toBe(JSON.stringify({ error: "server_error" }));
    expect(boom.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    state.validate = () => {
      throw new FormsError("unavailable");
    };
    const down = await post(bodyFor(world, { email: SENTINEL.email }));
    expect(down.status).toBe(503);
    expect(down.text).toBe(JSON.stringify({ error: "unavailable" }));
    state.validate = undefined;
    expect(await snap(world.scope)).toEqual(before);
    expect(JSON.stringify(logs)).not.toContain(SENTINEL.email);
    expect(JSON.stringify(logs)).not.toContain("db.internal.example");
    // Only the class of the error is logged.
    expect(logs.find((l) => l.message === "engagement.rsvp.failed")?.fields).toEqual({
      errorClass: "Error",
    });
  });

  // ---- Odd names ------------------------------------------------------------------------------

  it("odd names: zero-width, bidi, unpaired surrogates and over-long parts are never a 500 and never make a contact with a blank name", async () => {
    reset();
    const world = await newWorld("oddnames");
    const cases: Record<string, string> = {
      "one zero-width space": "​",
      "two zero-width parts": "​ ​",
      "bidi controls only": "‮‮ ‬",
      "unpaired surrogates": "\ud800 \udc00",
      "a blank family part": "Alpha ​",
      "a blank given part": "⁠ Alpha",
      "a part over eighty characters": `${"A".repeat(100)} Beta`,
    };
    for (const [label, name] of Object.entries(cases)) {
      const answer = await post(bodyFor(world, { name }));
      expect(answer.status, label).toBe(200);
      expect(answer.text, label).toBe(JSON.stringify({ ok: true }));
    }
    // None of them made a contact, and each left its enquiry and one unlinked audit row.
    expect(await count("persons", world.scope)).toBe(0);
    expect(await count("event_rsvps", world.scope)).toBe(0);
    expect(await count("form_submissions", world.scope)).toBe(Object.keys(cases).length);
    expect((await auditRows(world.scope)).map((a) => a.action)).toEqual(
      Object.keys(cases).map(() => "engagement.event.rsvp_unlinked"),
    );
    // Visible text next to a bidi control still makes a contact, with no 500.
    const mixed = await post(bodyFor(world, { name: "Zed ‮Alpha" }));
    expect(mixed.status).toBe(200);
  });

  it("an event title with a control character does not stop visitors: the enquiry stores it cleaned", async () => {
    reset();
    const world = await newWorld("title");
    const event = await seedEvent(world.scope, { title: `Picnic\u0007 Day${"x".repeat(200)}` });
    const answer = await post(bodyFor({ scope: world.scope, event }));
    expect(answer.status).toBe(200);
    expect(await count("event_rsvps", world.scope)).toBe(1);
  });

  // ---- Review fixes (amendment A4) -------------------------------------------------------------

  it("pin 57: an email the people rules refuse never links, even when the phone matches a contact", async () => {
    reset();
    const world = await newWorld("badmail");
    const known = await addAdult(world.scope, { phone: "0491 570 141" });
    const answer = await post(
      bodyFor(world, { email: "o'brien@example.org", phone: "0491 570 141" }),
    );
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(JSON.stringify({ ok: true }));
    await noLinkRow(world, 1);
    expect((await personsOf(world.scope)).map((p) => p.id)).toEqual([known]);
  });

  it("FU-6 resolveContactIn keeps its old input shape: a phone-only match links a visible adult and a hidden one gives none (pin 6)", async () => {
    reset();
    const world = await newWorld("fu6");
    const visible = await addAdult(world.scope, { phone: "0491 570 161" });
    const gone = await addAdult(world.scope, { phone: "0491 570 162" });
    await hide(world.scope, gone);
    const sealer = createFormSealer({ kms: () => kms, keyArn: arn() });
    const phoneIndex = (phone: string) =>
      inScope(world.scope, async (tx) =>
        (await sealer.openOrCreate(tx)).contactIndexes({ email: null, phone }),
      ).then((indexes) => indexes.phoneBidx);
    const deps = { kms: () => kms, keyArn: arn(), now: () => CLOCK };
    const resolve = async (phone: string) => {
      const phoneBidx = await phoneIndex(phone);
      return inScope(world.scope, (tx) =>
        resolveContactIn(deps, tx, {
          names: { given: "Sentinel", family: "Quill" },
          email: null,
          phone,
          address: null,
          emailBidx: null,
          phoneBidx,
          source: "event_rsvp",
          submissionId: newId(),
        }),
      );
    };
    expect(await resolve("0491 570 161")).toEqual({ kind: "person", personId: visible });
    expect(await resolve("0491 570 162")).toEqual({ kind: "none" });
    expect(await count("persons", world.scope)).toBe(2);
  });

  it("pin 58: a key service failure at the first call is the fixed 503 for an adult and a child, and leaves nothing", async () => {
    reset();
    const world = await newWorld("kmsdown");
    await addAdult(world.scope, { email: visitorEmail() });
    const before = await snap(world.scope);
    state.kmsFailFrom = 1;
    const adult = await post(bodyFor(world));
    const child = await post(bodyFor(world, { under_18: true }));
    state.kmsFailFrom = undefined;
    for (const answer of [adult, child]) {
      expect(answer.status).toBe(503);
      expect(answer.text).toBe(JSON.stringify({ error: "unavailable" }));
    }
    expect(await snap(world.scope)).toEqual(before);
    expect(JSON.stringify(logs)).not.toContain("kms_failed");
  });

  it("pin 58: a key service failure at the second call (a new contact) is the same 503, and a known contact needs no second call", async () => {
    reset();
    const world = await newWorld("kmssecond");
    const typed = visitorEmail();
    await addAdult(world.scope, { email: typed });
    const before = await snap(world.scope);
    state.kmsFailFrom = 2;
    state.kmsCalls = 0;
    const fresh = await post(bodyFor(world));
    // The count is per request: the second call of each request is the one that fails.
    state.kmsCalls = 0;
    const known = await post(bodyFor(world, { email: typed }));
    state.kmsFailFrom = undefined;
    expect(fresh.status).toBe(503);
    expect(fresh.text).toBe(JSON.stringify({ error: "unavailable" }));
    expect(known.status).toBe(200);
    // Only the known contact's RSVP and enquiry were written; the new visitor left nothing.
    const after = await snap(world.scope);
    expect(after.persons).toBe(before.persons);
    expect(after.rsvps).toBe(before.rsvps + 1);
    expect(after.submissions).toBe(before.submissions + 1);
    expect(JSON.stringify(logs)).not.toContain("kms_failed");
  });

  it("pin 59: the write holds the event row lock, and the last seat goes to one caller", async () => {
    reset();
    const world = await newWorld("lockheld");
    let probe: string | undefined;
    state.hooks = {
      beforeSystemFormInsert: async () => {
        probe = await direct
          .begin(async (other) => {
            await other.unsafe("select 1 from app.events where id = $1::uuid for update nowait", [
              world.event,
            ]);
            return "free";
          })
          .catch((error: { code?: string }) => error.code ?? "other");
      },
    };
    expect((await post(bodyFor(world))).status).toBe(200);
    state.hooks = {};
    expect(probe).toBe("55P03");
    // Eight callers for two seats, on real connections.
    const race = await newWorld("lastseat", { capacity: 2 });
    const answers = await Promise.all(Array.from({ length: 8 }, () => post(bodyFor(race))));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 200, 409, 409, 409, 409, 409, 409]);
    expect(await count("event_rsvps", race.scope)).toBe(2);
  });

  it("pin 60: the enquiry is exempt from the per-form cap", async () => {
    reset();
    const world = await newWorld("capexempt");
    state.maxPerForm = 1;
    const first = await post(bodyFor(world));
    const second = await post(bodyFor(world));
    const child = await post(bodyFor(world, { under_18: true }));
    state.maxPerForm = undefined;
    expect([first.status, second.status, child.status]).toEqual([200, 200, 200]);
    expect(await count("form_submissions", world.scope)).toBe(3);
  });

  it("pin 61: the ceiling counts the last 24 hours, and no contact is looked up before it", async () => {
    reset();
    const world = await newWorld("window");
    state.limits = { dailyCeiling: 2 };
    expect((await post(bodyFor(world))).status).toBe(200);
    expect((await post(bodyFor(world))).status).toBe(200);
    state.contactLookups = 0;
    for (const hours of [2, 12, 23]) {
      state.offsetMs = hours * 3_600_000;
      for (const over of [{}, { under_18: true }, { name: "Mononym" }]) {
        expect((await post(bodyFor(world, over))).status, `${hours} hours`).toBe(503);
      }
    }
    // Refused callers never reached the contact indexes, which any lookup starts with.
    expect(state.contactLookups).toBe(0);
    state.offsetMs = 25 * 3_600_000;
    expect((await post(bodyFor(world))).status).toBe(200);
  });

  it("pin 62: the enquiry holds the chosen status and both indexes, and a created contact holds the phone", async () => {
    reset();
    const world = await newWorld("stored");
    const typed = visitorEmail();
    const answer = await post(
      bodyFor(world, {
        email: typed,
        phone: "0491 570 151",
        status: "maybe",
        name: "Zelda Fitzgerald",
      }),
    );
    expect(answer.status).toBe(200);
    const [submission] = await submissionsOf(world.scope);
    expect(submission).toMatchObject({ has_email_bidx: true, has_phone_bidx: true });
    const opened = await openAnswers(world.scope, submission?.id ?? "");
    expect(opened).toEqual({
      [EVENT_RSVP_FIELD_KEYS.name]: "Zelda Fitzgerald",
      [EVENT_RSVP_FIELD_KEYS.email]: typed,
      [EVENT_RSVP_FIELD_KEYS.phone]: "0491 570 151",
      [EVENT_RSVP_FIELD_KEYS.status]: "maybe",
      [EVENT_RSVP_FIELD_KEYS.eventId]: world.event,
      [EVENT_RSVP_FIELD_KEYS.eventTitle]: "Parish Picnic",
      [EVENT_RSVP_FIELD_KEYS.eventDate]: "2026-12-20",
    });
    const persons = await personsOf(world.scope);
    expect(persons).toHaveLength(1);
    expect(persons[0]).toMatchObject({ has_email: true, has_phone: true });
  });

  it("pin 63: no typed value is logged on the full, ceiling, hidden-contact and unusable-name branches", async () => {
    reset();
    const typed = { ...SENTINEL_BODY() };
    const full = await newWorld("sweepfull", { capacity: 1 });
    expect((await post(bodyFor(full))).status).toBe(200);
    expect((await post(bodyFor(full, typed))).status).toBe(409);
    const ceiling = await newWorld("sweepceil");
    state.limits = { dailyCeiling: 1 };
    expect((await post(bodyFor(ceiling))).status).toBe(200);
    expect((await post(bodyFor(ceiling, typed))).status).toBe(503);
    state.limits = {};
    const hidden = await newWorld("sweephidden");
    await hide(hidden.scope, await addAdult(hidden.scope, { email: SENTINEL.email }));
    expect((await post(bodyFor(hidden, typed))).status).toBe(200);
    const odd = await newWorld("sweepodd");
    const longName = `${SENTINEL.given.repeat(10)} ${SENTINEL.family}`;
    expect((await post(bodyFor(odd, { ...typed, name: longName }))).status).toBe(200);
    const text = JSON.stringify(logs);
    for (const value of [
      SENTINEL.given,
      SENTINEL.family,
      SENTINEL.email,
      SENTINEL.phone,
      SENTINEL.token,
    ]) {
      expect(text, value).not.toContain(value);
    }
  });

  it("pin 64: a contact made and hidden between the lookup and the create gives an enquiry with no link", async () => {
    reset();
    const world = await newWorld("racedeleted");
    // The community's keys exist, so a second connection can make a contact at once.
    await addAdult(world.scope, { email: visitorEmail() });
    const typed = visitorEmail();
    state.hooks = {
      beforeContactCreate: async () => {
        const rival = await addAdult(world.scope, { email: typed });
        await hide(world.scope, rival);
      },
    };
    const answer = await post(bodyFor(world, { email: typed }));
    state.hooks = {};
    expect(answer.status).toBe(200);
    expect(answer.text).toBe(JSON.stringify({ ok: true }));
    expect(await rsvpRows(world.scope)).toEqual([]);
    const [submission] = await submissionsOf(world.scope);
    expect(submission?.person_id).toBeNull();
    expect((await auditRows(world.scope)).map((a) => a.action)).toEqual([
      "engagement.event.rsvp_unlinked",
    ]);
  });

  it("pin 65: a name of blank-looking characters creates no contact", async () => {
    reset();
    const world = await newWorld("blanklook");
    const blanks = ["\u3164", "\u2800", "\u034f", "\ufe0f", "\u{e0041}", "\u00ad", "\u180e"];
    for (const blank of blanks) {
      for (const name of [`${blank} ${blank}`, `Alpha ${blank}`, `${blank} Alpha`]) {
        const answer = await post(bodyFor(world, { name }));
        expect(answer.status, JSON.stringify(name)).toBe(200);
      }
    }
    expect(await count("persons", world.scope)).toBe(0);
    expect(await count("event_rsvps", world.scope)).toBe(0);
    expect(await count("form_submissions", world.scope)).toBe(blanks.length * 3);
  });

  // ---- The sweep ------------------------------------------------------------------------------

  // ---- The shared writer (the website and the app's guest RSVP call it) -------------------------

  /** What the writer takes: names, not the website's body. The writer answers an outcome. */
  function writerInput(world: World, over: Record<string, unknown> = {}) {
    return {
      scope: world.scope,
      eventId: world.event,
      name: "Sentinel Alpha",
      email: visitorEmail(),
      status: "attending" as const,
      under18: false,
      source: "app_guest" as const,
      at: clock(),
      directory: true,
      ...over,
    };
  }
  /** The server gives every request a context; a direct call to the writer needs one too. */
  const writer = () => {
    const write = createPublicRsvpWriter(deps());
    return (input: ReturnType<typeof writerInput>) =>
      withRequest({ requestId: newId() }, () => write(input));
  };

  it("writer: an app guest RSVP writes the app_guest row, an app_guest activity line, the enquiry and the ids-only audit row, and returns done", async () => {
    reset();
    const world = await newWorld("writerapp");
    const outcome = await writer()(writerInput(world, { status: "maybe" }));
    expect(outcome).toEqual({ kind: "done" });
    const persons = await personsOf(world.scope);
    expect(persons).toHaveLength(1);
    expect(persons[0]).toMatchObject({ source: "event_rsvp", is_minor: false });
    const rsvps = await rsvpRows(world.scope);
    expect(rsvps).toHaveLength(1);
    expect(rsvps[0]).toMatchObject({
      event_id: world.event,
      person_id: persons[0]?.id,
      status: "maybe",
      source: "app_guest",
      added_by_user_id: null,
    });
    const submissions = await submissionsOf(world.scope);
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      person_id: persons[0]?.id,
      is_minor: false,
      has_answers: true,
      has_child_answers: false,
    });
    expect(await rsvpActivity(world.scope)).toEqual([
      {
        person_id: persons[0]?.id,
        actor_user_id: null,
        detail: { eventId: world.event, action: "added", source: "app_guest" },
      },
    ]);
    expect(await auditRows(world.scope)).toEqual([
      {
        action: "engagement.event.rsvp_added",
        purpose: "engagement.event.rsvp_added",
        actor_kind: "system",
        actor_id: null,
        target_ids: [world.event, rsvps[0]?.id],
      },
    ]);
    // The same hidden system form the website writes.
    const forms = await rows<{ slug: string }>(
      `select slug from app.forms where org_id = $1::uuid and community_id = $2::uuid`,
      [world.scope.orgId, world.scope.communityId],
    );
    expect(forms).toEqual([{ slug: "system-event-rsvp" }]);
  });

  it("writer: the website source still writes public, and a repeat from either source changes nothing", async () => {
    reset();
    const world = await newWorld("writerrepeat");
    const typed = visitorEmail();
    expect(await writer()(writerInput(world, { email: typed, source: "public" }))).toEqual({
      kind: "done",
    });
    const before = await snap(world.scope);
    expect(await writer()(writerInput(world, { email: typed, source: "app_guest" }))).toEqual({
      kind: "done",
    });
    expect(await snap(world.scope)).toEqual(before);
    expect((await rsvpRows(world.scope)).map((r) => r.source)).toEqual(["public"]);
  });

  it("writer: a full event returns full and writes nothing, before the contact is looked at", async () => {
    reset();
    const world = await newWorld("writerfull", { capacity: 1 });
    expect(await writer()(writerInput(world))).toEqual({ kind: "done" });
    const before = await snap(world.scope);
    let looked = 0;
    state.hooks = {
      beforeContactCreate: () => {
        looked += 1;
        return Promise.resolve();
      },
    };
    expect(await writer()(writerInput(world))).toEqual({ kind: "full" });
    expect(await writer()(writerInput(world, { under18: true }))).toEqual({ kind: "full" });
    state.hooks = {};
    expect(looked).toBe(0);
    expect(await snap(world.scope)).toEqual(before);
  });

  it("writer: website enquiries and an app guest enquiry share the daily ceiling, and a repeat at the ceiling is refused too", async () => {
    reset();
    const world = await newWorld("writerceiling");
    state.limits = { dailyCeiling: 3 };
    const typed = visitorEmail();
    expect(await writer()(writerInput(world, { source: "public" }))).toEqual({ kind: "done" });
    expect(await writer()(writerInput(world, { source: "public", under18: true }))).toEqual({
      kind: "done",
    });
    expect(await writer()(writerInput(world, { email: typed, source: "app_guest" }))).toEqual({
      kind: "done",
    });
    const before = await snap(world.scope);
    expect(await writer()(writerInput(world, { source: "app_guest" }))).toEqual({
      kind: "ceiling",
    });
    expect(await writer()(writerInput(world, { email: typed, source: "public" }))).toEqual({
      kind: "ceiling",
    });
    expect(await snap(world.scope)).toEqual(before);
  });

  it("writer: under 18 returns done and writes only the child's sealed enquiry", async () => {
    reset();
    const world = await newWorld("writerchild");
    const before = await snap(world.scope);
    expect(await writer()(writerInput(world, { under18: true, email: SENTINEL.email }))).toEqual({
      kind: "done",
    });
    const submissions = await submissionsOf(world.scope);
    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({ is_minor: true, person_id: null, has_key: true });
    const after = await snap(world.scope);
    expect(after.persons).toBe(before.persons);
    expect(after.rsvps).toBe(0);
    expect(after.activity).toBe(before.activity);
    expect(after.audit).toBe(0);
  });

  it("writer: an event that is not open, or of another community, returns not_found and writes nothing", async () => {
    reset();
    const world = await newWorld("writernf");
    const other = await newWorld("writernfother");
    const before = await snap(world.scope);
    expect(await writer()(writerInput(world, { eventId: newId() }))).toEqual({
      kind: "not_found",
    });
    expect(await writer()(writerInput(world, { eventId: other.event }))).toEqual({
      kind: "not_found",
    });
    expect(await snap(world.scope)).toEqual(before);
  });

  it("pin 35: no typed value reaches a log line, an audit row, an activity detail or a response other than the constant one", async () => {
    reset();
    const world = await newWorld("sweep");
    const answers = [
      await post(bodyFor(world, SENTINEL_BODY())),
      // The same visitor again (a repeat), a child, a visitor with no link, and a failure.
      await post(bodyFor(world, SENTINEL_BODY())),
      await post(
        bodyFor(world, { ...SENTINEL_BODY(), under_18: true, email: "child.sweep@example.org" }),
      ),
      await post(
        bodyFor(world, { ...SENTINEL_BODY(), name: "Mononym", email: "nolink.sweep@example.org" }),
      ),
    ];
    state.validate = () => {
      throw new Error(`${SENTINEL.name} ${SENTINEL.email} ${SENTINEL.phone}`);
    };
    answers.push(await post(bodyFor(world, SENTINEL_BODY())));
    state.validate = undefined;
    const audit = JSON.stringify(await auditRows(world.scope));
    const activity = JSON.stringify(await rsvpActivity(world.scope));
    const everything = JSON.stringify({
      logs,
      audit,
      activity,
      bodies: answers.map((a) => a.text),
    });
    for (const value of [
      SENTINEL.name,
      SENTINEL.given,
      SENTINEL.family,
      SENTINEL.email,
      SENTINEL.phone,
      "0491570199",
      SENTINEL.token,
      "child.sweep",
      "nolink.sweep",
      "Mononym",
      ORIGIN,
      world.scope.communityId,
    ]) {
      expect(everything, value).not.toContain(value);
    }
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 500]);
    expect(logs.length).toBeGreaterThan(0);
  });
});

function SENTINEL_BODY(): Record<string, unknown> {
  return {
    name: SENTINEL.name,
    email: SENTINEL.email,
    phone: SENTINEL.phone,
    turnstile_token: SENTINEL.token,
  };
}
