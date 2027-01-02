import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { bulletinDetail, bulletinsListResponse } from "@community-hub/contracts/bulletins";
import {
  announcementsAudienceCountResponse,
  announcementsPushCountResponse,
  type AnnouncementState,
} from "@community-hub/contracts/announcements";
import {
  deletedItemsListResponse,
  type DeletedItemRow,
} from "@community-hub/contracts/deleted-items";
import {
  broadcastDetail,
  broadcastsAudienceCountResponse,
  broadcastsListResponse,
  broadcastsMonthCountResponse,
} from "@community-hub/contracts/broadcasts";
import { eventDetail } from "@community-hub/contracts/events";
import { noticeDetail, noticesListResponse } from "@community-hub/contracts/notices";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  createBulletinsRepository,
  createEventsRepository,
  createNoticesRepository,
  eventExists,
  eventRsvpPersonIds,
} from "@community-hub/engagement";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { createGroup, archiveGroup } from "@community-hub/groups";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson } from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { announcementRoutes } from "./announcement-routes.js";
import { broadcastRoutes } from "./broadcast-routes.js";
import { createApiBroadcastSender } from "./broadcast-sender.js";
import { bulletinRoutes } from "./bulletin-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { eventRoutes } from "./event-routes.js";
import { createEventRsvpPeoplePort } from "./event-rsvp-people.js";
import { createAnnouncementItems, createItemAnnouncer, savedZoneIn } from "./item-announcer.js";
import { noticeRoutes } from "./notice-routes.js";
import { startServer } from "./server.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

// The staff routes of announcement email (spec docs/specs/2026-12-23-announcement-email.md): who
// may set what, what a read says, the counts, event messages and one email end to end. Synthetic
// data only.

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18761;
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const HOUR = 3_600_000;
const MINUTE = 60_000;
// 13:00 on 12 Dec 2026 in Sydney.
const T0 = new Date("2026-12-12T02:00:00Z");
const BULLETINS = "/v1/engagement/bulletins";
const NOTICES = "/v1/engagement/notices";
const EVENTS = "/v1/engagement/events";
const COUNT = "/v1/announcements/audience-count";
const BROADCASTS = "/v1/broadcasts";
const ZONE = "Australia/Sydney";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
}

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

type Scope = { orgId: string; communityId: string };
type Session = { userId: string; accessToken: string };

type Answer = { status: number; text: string; cacheControl: string | null };

let clock = new Date(T0);
// Whether the service can send a notification, as the push keys and the app registry would say.
let pushReady = true;

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("announcement routes real-database integration", { timeout: 120_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, T0);
    userIds.push(session.userId);
    return session;
  }

  async function post(route: string, body: unknown, token: string): Promise<Answer> {
    const response = await fetch(`http://127.0.0.1:${PORT}${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": API_HOSTNAME,
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
    };
  }

  function ok<T>(answer: Answer, schema: { parse(value: unknown): T }): T {
    expect(answer.status, answer.text).toBe(200);
    return schema.parse(JSON.parse(answer.text));
  }

  function refused(answer: Answer, status: number, error?: string): void {
    expect(answer.status, answer.text).toBe(status);
    expect(answer.text).toBe(error === undefined ? "" : JSON.stringify({ error }));
  }

  // ---- the services, built as the service builds them -------------------------------------------

  const canSend = async () => pushReady;
  const announcer = () => createItemAnnouncer({ pushReady: canSend });

  function bulletinPorts(sql: unknown) {
    const typed = sql as Parameters<typeof createBulletinsRepository>[0]["sql"];
    const files = createFilesService({
      sql: typed,
      store: new FakeObjectStore(),
      cdn: new FakePublicFileCdn(),
      now: () => clock,
    });
    return {
      files,
      bulletins: createBulletinsRepository({
        sql: typed,
        files,
        publicBaseUrl: "https://files.example.test",
        announcer: announcer(),
        now: () => clock,
      }),
    };
  }

  function routes() {
    const shared = {
      checkout,
      kms,
      keyArn: KEY_ARN,
      now: () => clock,
      apiHostname: API_HOSTNAME,
      log: () => undefined,
      guardLog: () => undefined,
    };
    const item = { ...shared, sendingEnabled: () => true, pushSendingEnabled: canSend };
    return [
      ...bulletinRoutes({ ...item, housekeepingLog: () => undefined, ports: bulletinPorts }),
      ...noticeRoutes({
        ...item,
        ports: (sql) => ({
          notices: createNoticesRepository({
            sql: sql as never,
            announcer: announcer(),
            communityZone: savedZoneIn,
            now: () => clock,
          }),
        }),
      }),
      ...eventRoutes({
        ...item,
        ports: (sql) => ({
          events: createEventsRepository({
            sql: sql as never,
            people: createEventRsvpPeoplePort({ kms, keyArn: KEY_ARN }),
            announcer: announcer(),
            communityZone: savedZoneIn,
            now: () => clock,
          }),
        }),
      }),
      ...broadcastRoutes({ ...shared, enabled: () => true }),
      ...announcementRoutes({ ...shared, enabled: () => true, pushSendingEnabled: canSend }),
    ];
  }

  // ---- the world -------------------------------------------------------------------------------

  async function newOrg(
    label: string,
    options: { email?: boolean; push?: boolean; stripeStatus?: string } = {},
  ) {
    const orgId = newId();
    const tag = orgId.slice(-12);
    const slug = `an-${label}-${tag}`;
    const communityId = newId();
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
      `;
    });
    const planKey = `synth_an_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "module.engagement", limit: null },
        { key: "people.directory", limit: null },
        ...(options.email === false ? [] : [{ key: "communications.email" as const, limit: null }]),
        ...(options.push === false ? [] : [{ key: "communications.push" as const, limit: null }]),
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: T0 });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, ${options.stripeStatus ?? "active"})
    `;
    const scope: Scope = { orgId, communityId };
    const owner = await signIn(`an-owner-${label}-${tag}@example.test`);
    await inScope(scope, (tx) =>
      bootstrapOwner(tx, { now: T0, userId: owner.userId, actorUserId: owner.userId }),
    );
    return { orgId, tag, slug, scope, owner };
  }

  type Org = Awaited<ReturnType<typeof newOrg>>;

  async function holder(org: Org, key: string, permissions: string[]): Promise<Session> {
    const session = await signIn(`an-${key}-${org.tag}@example.test`);
    await inScope(org.scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: T0,
        key,
        name: `Role ${key}`,
        description: "Announcement routes test role",
        permissions,
        actorUserId: org.owner.userId,
      });
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: T0,
        userId: session.userId,
        roleKey: null,
        customRoleId: role.customRoleId,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  const PUBLISHING = ["bulletins.manage", "notices.manage", "notices.approve", "events.manage"];

  async function supportToken(org: Org): Promise<string> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `an-support-${org.tag}@example.test`,
      now: T0,
    });
    userIds.push(userId);
    const past = new Date(T0.getTime() - HOUR).toISOString();
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${past}::timestamptz, ${past}::timestamptz, ${past}::timestamptz, ${null}
      )
    `;
    await createSession(identity, kms, KEY_ARN, {
      userId,
      now: T0,
      kind: "operator",
      absoluteExpiresAt: new Date(T0.getTime() + 8 * HOUR),
    });
    const family = await direct<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: family[0]!.refresh_family,
      operatorUserId: userId,
      orgId: org.orgId,
      communityId: org.scope.communityId,
      now: T0,
    });
    const claimed = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: T0,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    return claimed.accessToken;
  }

  async function person(org: Org, given: string): Promise<string> {
    const made = await inScope(org.scope, (tx) =>
      createPerson(tx, kms, KEY_ARN, {
        now: T0,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: given,
        familyName: "Testperson",
        email: `${given.toLowerCase()}@mail.example.test`,
        phone: null,
        actorUserId: org.owner.userId,
      }),
    );
    return made.personId;
  }

  /** The contact as a staff edit that makes them a child leaves them. */
  async function makeMinor(org: Org, personId: string): Promise<void> {
    const householdId = newId();
    const blob = Buffer.from("0123456789abcdef0123456789abcdef");
    await direct`
      insert into app.households (id, org_id, community_id)
      values (${householdId}, ${org.orgId}, ${org.scope.communityId})
    `;
    await direct`
      update app.persons
      set is_minor = true, age_basis = 'unknown', household_id = ${householdId}::uuid,
          given_name = null, family_name = null, email = null, email_bidx = null,
          given_name_restricted = ${blob}, family_name_restricted = ${blob}
      where id = ${personId}::uuid
    `;
  }

  async function group(org: Org, name: string, memberIds: string[] = []): Promise<string> {
    const made = await inScope(org.scope, (tx) =>
      createGroup(
        tx,
        {
          name,
          kind: "group",
          actorUserId: org.owner.userId,
          now: T0,
          childView: "presence",
          memberIds,
        },
        { kms, keyArn: KEY_ARN },
      ),
    );
    return made.id;
  }

  type World = Awaited<ReturnType<typeof buildWorld>>;
  let world: World;

  async function buildWorld() {
    const a = await newOrg("a");
    const b = await newOrg("b");
    const ada = await person(a, "Ada");
    const ben = await person(a, "Ben");
    const stranger = await person(b, "Cyd");
    return {
      a,
      b,
      ada,
      ben,
      stranger,
      choir: await group(a, "Choir", [ada]),
      theirGroup: await group(b, "Elsewhere"),
      editor: await holder(a, "an_editor", PUBLISHING),
      picker: await holder(a, "an_picker", [...PUBLISHING, "people.view", "broadcasts.send"]),
      nobody: await holder(a, "an_nobody", ["people.view"]),
      support: await supportToken(a),
    };
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({ env: envFor(PORT), routes: routes() });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
    world = await buildWorld();
  }, 240_000);

  beforeEach(() => {
    clock = new Date(T0);
    pushReady = true;
  });

  async function quiet(): Promise<void> {
    await direct`
      update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
    `;
  }

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    // Nothing made here may be claimed by another file's sender or timer.
    await quiet();
    await direct`
      update app.bulletins set status = 'draft', publish_at = null where status = 'scheduled'
    `;
    for (const uid of userIds) {
      await direct`delete from identity.support_handoffs where session_id in (select id from identity.sessions where user_id = ${uid}::uuid)`;
      await direct`delete from identity.operator_events where user_id = ${uid}::uuid`;
      await direct`delete from identity.operator_grants where user_id = ${uid}::uuid`;
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await direct.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  // ---- bodies and reads ------------------------------------------------------------------------

  const EVERYONE = { email: true, audience: "everyone" };
  const contacts = (...ids: string[]) => ({ email: true, audience: "contacts", ids });

  function bulletinBody(slug: string, over: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      title: "Synthetic bulletin",
      kind: "text",
      html: "<p>Synthetic words</p>",
      status: "draft",
      timeZone: ZONE,
      ...over,
    };
  }

  function noticeBody(slug: string, over: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      title: "Synthetic notice",
      html: "<p>Synthetic words</p>",
      category: "general",
      priority: "medium",
      publishDate: "2026-12-12",
      isActive: true,
      timeZone: ZONE,
      ...over,
    };
  }

  function eventBody(slug: string, over: Record<string, unknown> = {}) {
    return {
      communitySlug: slug,
      title: "Synthetic event",
      description: "Synthetic words",
      categories: ["Synthetic"],
      startDate: "2026-12-20",
      startTime: "10:00",
      endDate: "2026-12-20",
      endTime: "11:00",
      address: "1 Synthetic Street",
      city: "Sydney",
      state: "NSW",
      postcode: "2000",
      action: "publish",
      publishAt: null,
      timeZone: ZONE,
      ...over,
    };
  }

  const at = (slug: string, id: string) => ({ communitySlug: slug, id, timeZone: ZONE });

  async function saveBulletin(token: string, slug: string, over: Record<string, unknown> = {}) {
    return ok(await post(`${BULLETINS}/save`, bulletinBody(slug, over), token), bulletinDetail);
  }

  async function getBulletin(token: string, slug: string, id: string) {
    return ok(await post(`${BULLETINS}/get`, { communitySlug: slug, id }, token), bulletinDetail);
  }

  async function createNotice(token: string, slug: string, over: Record<string, unknown> = {}) {
    return ok(await post(`${NOTICES}/create`, noticeBody(slug, over), token), noticeDetail);
  }

  async function createEvent(token: string, slug: string, over: Record<string, unknown> = {}) {
    return ok(await post(`${EVENTS}/create`, eventBody(slug, over), token), eventDetail);
  }

  async function stored(itemId: string) {
    const [row] = await direct<
      {
        enabled: boolean;
        audience: string;
        ids: string[];
        updated_at: Date;
      }[]
    >`
      select enabled, audience, audience_ids::text[] as ids, updated_at
      from app.announcements where item_id = ${itemId}::uuid and channel = 'email'
    `;
    return row;
  }

  async function emails(itemId: string) {
    return direct<{ status: string; scheduled_at: Date }[]>`
      select status, scheduled_at from app.broadcasts
      where item_id = ${itemId}::uuid and channel = 'email' order by id
    `;
  }

  async function audits(orgId: string, action: string, kind = "user"): Promise<number> {
    const [row] = await direct<{ n: number }[]>`
      select count(*)::int as n from app.audit_events
      where org_id = ${orgId}::uuid and action = ${action} and actor_kind = ${kind}
    `;
    return row?.n ?? 0;
  }

  // ---- who may set what ------------------------------------------------------------------------

  it("lets a content editor email Everyone and refuses them contacts and groups", async () => {
    const { a, ada, choir, editor } = world;
    const made = await saveBulletin(editor.accessToken, a.slug, {
      status: "publish",
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    expect(made.announcement).toMatchObject({
      email: true,
      canChange: false,
      sendingEnabled: true,
      audience: { audience: "everyone" },
      progress: { state: "waiting", timeZone: ZONE },
    });
    expect(await emails(made.id)).toHaveLength(1);

    const before = await audits(a.orgId, "engagement.permission.denied");
    for (const announcement of [
      contacts(ada),
      { email: true, audience: "all_groups" },
      { email: false, audience: "groups", ids: [choir] },
    ]) {
      refused(
        await post(
          `${BULLETINS}/save`,
          bulletinBody(a.slug, { title: "Refused", announcement }),
          editor.accessToken,
        ),
        403,
      );
      refused(
        await post(
          `${NOTICES}/create`,
          noticeBody(a.slug, { title: "Refused", announcement }),
          editor.accessToken,
        ),
        403,
      );
      refused(
        await post(
          `${EVENTS}/create`,
          eventBody(a.slug, { title: "Refused", announcement }),
          editor.accessToken,
        ),
        403,
      );
    }
    expect((await audits(a.orgId, "engagement.permission.denied")) - before).toBe(9);
    const [kept] = await direct<{ n: number }[]>`
      select (select count(*) from app.bulletins where title = 'Refused')::int
        + (select count(*) from app.notices where title = 'Refused')::int
        + (select count(*) from app.events where title = 'Refused')::int as n
    `;
    expect(kept?.n).toBe(0);
  });

  it("keeps the chosen audience when someone without people.view saves", async () => {
    const { a, ada, choir, editor, picker } = world;
    const made = await saveBulletin(picker.accessToken, a.slug, { announcement: contacts(ada) });
    expect(made.announcement?.audience).toEqual({
      audience: "contacts",
      contacts: [{ id: ada, label: "Ada Testperson" }],
    });

    const edited = await saveBulletin(editor.accessToken, a.slug, {
      id: made.id,
      title: "Edited",
      announcement: { email: false, audience: "everyone" },
    });
    expect(edited.announcement).toMatchObject({
      email: false,
      canChange: true,
      audience: { audience: "hidden" },
      progress: { state: "off" },
    });
    expect(await stored(made.id)).toMatchObject({ audience: "contacts", ids: [ada] });
    // The read hides who, and the ids are nowhere in it.
    const read = await post(
      `${BULLETINS}/get`,
      { communitySlug: a.slug, id: made.id },
      editor.accessToken,
    );
    expect(read.text).not.toContain(ada);
    expect(read.text).not.toContain("Testperson");

    const grouped = await saveBulletin(picker.accessToken, a.slug, {
      announcement: { email: true, audience: "groups", ids: [choir] },
    });
    expect(grouped.announcement?.audience).toEqual({
      audience: "groups",
      groups: [{ id: choir, label: "Choir" }],
    });
    expect((await getBulletin(editor.accessToken, a.slug, grouped.id)).announcement).toMatchObject({
      audience: { audience: "hidden" },
      progress: { state: "on" },
    });
  });

  it("asks before any write that would queue or move an email, and saves nothing", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const published = { title: "Unasked", status: "publish", announcement: EVERYONE };
    refused(
      await post(`${BULLETINS}/save`, bulletinBody(a.slug, published), token),
      409,
      "email_confirm_required",
    );
    refused(
      await post(
        `${EVENTS}/create`,
        eventBody(a.slug, { title: "Unasked", announcement: EVERYONE }),
        token,
      ),
      409,
      "email_confirm_required",
    );

    const draft = await saveBulletin(token, a.slug, { announcement: EVERYONE });
    const status = { communitySlug: a.slug, id: draft.id, status: "published", timeZone: ZONE };
    refused(await post(`${BULLETINS}/set-status`, status, token), 409, "email_confirm_required");
    expect((await getBulletin(token, a.slug, draft.id)).status).toBe("draft");
    const sent = ok(
      await post(`${BULLETINS}/set-status`, { ...status, emailConfirmed: true }, token),
      bulletinDetail,
    );
    expect(sent.status).toBe("published");

    // Approving is what makes a member's notice live.
    const manager = await holder(a, `an_manager_${newId().slice(-6)}`, ["notices.manage"]);
    const pending = await createNotice(manager.accessToken, a.slug, { announcement: EVERYONE });
    const approval = {
      communitySlug: a.slug,
      id: pending.id,
      expectedUpdatedAt: pending.updatedAt,
      timeZone: ZONE,
    };
    refused(await post(`${NOTICES}/approve`, approval, token), 409, "email_confirm_required");
    expect(await emails(pending.id)).toEqual([]);
    ok(
      await post(`${NOTICES}/approve`, { ...approval, emailConfirmed: true }, token),
      noticeDetail,
    );
    expect(await emails(pending.id)).toHaveLength(1);

    const [kept] = await direct<{ n: number }[]>`
      select (select count(*) from app.bulletins where title = 'Unasked')::int
        + (select count(*) from app.events where title = 'Unasked')::int as n
    `;
    expect(kept?.n).toBe(0);
  });

  it("leaves a support session unable to set the email or see who was chosen", async () => {
    const { a, ada, picker, support } = world;
    const made = await saveBulletin(picker.accessToken, a.slug, { announcement: contacts(ada) });
    for (const announcement of [{ email: false }, EVERYONE, contacts(ada)]) {
      refused(
        await post(
          `${BULLETINS}/save`,
          bulletinBody(a.slug, { id: made.id, announcement, emailConfirmed: true }),
          support,
        ),
        409,
        "announcement_needs_staff",
      );
    }
    expect(await stored(made.id)).toMatchObject({ enabled: true, ids: [ada] });

    const read = await post(`${BULLETINS}/get`, { communitySlug: a.slug, id: made.id }, support);
    expect(ok(read, bulletinDetail).announcement).toMatchObject({
      email: true,
      canChange: false,
      audience: { audience: "hidden" },
    });
    expect(read.text).not.toContain(ada);

    // Another save works and keeps the setting.
    const edited = await saveBulletin(support, a.slug, { id: made.id, title: "Tidied" });
    expect(edited.title).toBe("Tidied");
    expect(await stored(made.id)).toMatchObject({ enabled: true, ids: [ada] });
  });

  it("lets no support write queue or move an email", async () => {
    const { a, picker, editor, support } = world;
    const draft = await saveBulletin(editor.accessToken, a.slug, { announcement: EVERYONE });
    refused(
      await post(
        `${BULLETINS}/set-status`,
        {
          communitySlug: a.slug,
          id: draft.id,
          status: "published",
          timeZone: ZONE,
          emailConfirmed: true,
        },
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    refused(
      await post(
        `${BULLETINS}/save`,
        bulletinBody(a.slug, { id: draft.id, status: "publish", emailConfirmed: true }),
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    expect(await emails(draft.id)).toEqual([]);

    const manager = await holder(a, `an_manager_${newId().slice(-6)}`, ["notices.manage"]);
    const pending = await createNotice(manager.accessToken, a.slug, { announcement: EVERYONE });
    refused(
      await post(
        `${NOTICES}/approve`,
        {
          communitySlug: a.slug,
          id: pending.id,
          expectedUpdatedAt: pending.updatedAt,
          timeZone: ZONE,
          emailConfirmed: true,
        },
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    expect(await emails(pending.id)).toEqual([]);

    const later = new Date(T0.getTime() + 24 * HOUR).toISOString();
    const event = await createEvent(picker.accessToken, a.slug, {
      publishAt: later,
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    refused(
      await post(
        `${EVENTS}/update`,
        {
          ...eventBody(a.slug, { publishAt: new Date(T0.getTime() + 48 * HOUR).toISOString() }),
          id: event.id,
          expectedUpdatedAt: event.updatedAt,
          emailConfirmed: true,
        },
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    expect((await emails(event.id)).map((email) => email.scheduled_at.toISOString())).toEqual([
      later,
    ]);

    // Stopping one is allowed, and is recorded as the operator's.
    const before = await audits(a.orgId, "communications.announcement.stopped", "support");
    ok(
      await post(
        `${EVENTS}/unpublish`,
        {
          communitySlug: a.slug,
          id: event.id,
          expectedUpdatedAt: event.updatedAt,
          timeZone: ZONE,
        },
        support,
      ),
      eventDetail,
    );
    expect(await audits(a.orgId, "communications.announcement.stopped", "support")).toBe(
      before + 1,
    );
    ok(
      await post(`${BULLETINS}/duplicate`, { communitySlug: a.slug, id: draft.id }, support),
      bulletinDetail,
    );
    expect(
      (await post(`${BULLETINS}/delete`, { communitySlug: a.slug, ids: [draft.id] }, support))
        .status,
    ).toBe(200);
  });

  // ---- ids, plan and billing -------------------------------------------------------------------

  it("refuses contacts and groups that can't be used, and keeps ones already chosen", async () => {
    const { a, b, ada, stranger, theirGroup, picker } = world;
    const child = await person(a, "Kit");
    await makeMinor(a, child);
    const gone = await person(a, "Gil");
    await direct`update app.persons set deleted_at = now(), deleted_by = ${a.owner.userId}::uuid where id = ${gone}::uuid`;
    const old = await group(a, "Old club");
    await inScope(a.scope, (tx) => archiveGroup(tx, old, { actorUserId: a.owner.userId, now: T0 }));
    const bad = [
      contacts(stranger),
      contacts(ada, child),
      contacts(gone),
      contacts(newId()),
      { email: true, audience: "groups", ids: [theirGroup] },
      { email: true, audience: "groups", ids: [old] },
    ];
    for (const announcement of bad) {
      refused(
        await post(`${BULLETINS}/save`, bulletinBody(a.slug, { announcement }), picker.accessToken),
        409,
        "audience_unknown",
      );
    }
    expect(b.orgId).not.toBe(a.orgId);

    const leaving = await person(a, "Lee");
    const joining = await person(a, "Jun");
    const made = await saveBulletin(picker.accessToken, a.slug, {
      announcement: contacts(leaving, joining),
    });
    await direct`update app.persons set deleted_at = now(), deleted_by = ${a.owner.userId}::uuid where id = ${leaving}::uuid`;
    await makeMinor(a, joining);
    const answer = await post(
      `${BULLETINS}/save`,
      bulletinBody(a.slug, { id: made.id, announcement: contacts(leaving, joining) }),
      picker.accessToken,
    );
    const audience = ok(answer, bulletinDetail).announcement?.audience;
    expect(audience).toMatchObject({ audience: "contacts" });
    expect(audience).toEqual({
      audience: "contacts",
      contacts: expect.arrayContaining([
        { id: leaving, label: null },
        { id: joining, label: null },
      ]),
    });
    // Neither name leaves the service.
    expect(answer.text).not.toContain("Jun");
    expect(answer.text).not.toContain("Lee");
  });

  it("needs the plan's email to switch on or choose, and nothing else", async () => {
    const n = await newOrg("n", { email: false });
    const token = n.owner.accessToken;
    const plain = await saveBulletin(token, n.slug);
    expect(plain.announcement).toMatchObject({ email: false, progress: { state: "off" } });
    await saveBulletin(token, n.slug, { id: plain.id, announcement: { email: false } });
    for (const announcement of [{ email: true }, { email: false, audience: "all_groups" }]) {
      const answer = await post(
        `${BULLETINS}/save`,
        bulletinBody(n.slug, { id: plain.id, announcement }),
        token,
      );
      refused(answer, 403);
    }
    for (const body of [
      { communitySlug: n.slug, audience: "everyone" },
      { communitySlug: n.slug, itemType: "bulletin", itemId: plain.id },
    ]) {
      expect((await post(COUNT, body, token)).status).toBe(403);
    }
  });

  it("changes nothing for a client that sends no announcement", async () => {
    const { a, ada, picker } = world;
    const bulletin = await saveBulletin(picker.accessToken, a.slug, {
      announcement: contacts(ada),
    });
    const before = await stored(bulletin.id);
    clock = new Date(T0.getTime() + MINUTE);
    await saveBulletin(picker.accessToken, a.slug, { id: bulletin.id, title: "Old client" });
    expect(await stored(bulletin.id)).toMatchObject({
      enabled: before!.enabled,
      audience: "contacts",
      ids: [ada],
    });
    const event = await createEvent(picker.accessToken, a.slug);
    expect(event.announcement).toMatchObject({ email: false, progress: { state: "never" } });
    expect(await emails(event.id)).toEqual([]);
  });

  it("answers reads and counts but refuses writes when suspended or read-only", async () => {
    const suspended = await newOrg("s");
    const readOnly = await newOrg("r");
    for (const org of [suspended, readOnly]) {
      const made = await saveBulletin(org.owner.accessToken, org.slug, {
        announcement: EVERYONE,
      });
      if (org === suspended) {
        await platform`
          update platform.communities set suspended_at = now(), suspended_reason = 'other'
          where id = ${org.scope.communityId}::uuid
        `;
      } else {
        await platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${org.orgId}::uuid
        `;
      }
      const token = org.owner.accessToken;
      expect((await getBulletin(token, org.slug, made.id)).announcement?.email).toBe(true);
      for (const [route, body] of [
        [COUNT, { communitySlug: org.slug, audience: "everyone" }],
        [`${BROADCASTS}/month-count`, { communitySlug: org.slug }],
      ] as const) {
        expect((await post(route, body, token)).status, route).toBe(200);
      }
      const write = await post(
        `${BULLETINS}/save`,
        bulletinBody(org.slug, { id: made.id, announcement: { email: false } }),
        token,
      );
      expect(write.status, write.text).toBeGreaterThanOrEqual(402);
      expect(await stored(made.id)).toMatchObject({ enabled: true });
    }
  });

  // ---- what a read says ------------------------------------------------------------------------

  it("says never once an item's time has made it live, without writing anything", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const event = await createEvent(token, a.slug, {
      publishAt: new Date(T0.getTime() + 5 * MINUTE).toISOString(),
      announcement: { email: false },
    });
    expect(event.announcement).toMatchObject({ canChange: true, progress: { state: "off" } });
    const before = await stored(event.id);
    clock = new Date(T0.getTime() + 10 * MINUTE);
    const read = ok(await post(`${EVENTS}/get`, at(a.slug, event.id), token), eventDetail);
    expect(read.announcement).toMatchObject({ canChange: false, progress: { state: "never" } });
    expect(await stored(event.id)).toEqual(before);
  });

  it("names the waiting time of a scheduled bulletin and a dated notice", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const publishAt = new Date(T0.getTime() + 24 * HOUR).toISOString();
    const bulletin = await saveBulletin(token, a.slug, {
      status: "publish",
      publishAt,
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    expect(bulletin.announcement).toMatchObject({
      canChange: true,
      progress: { state: "waiting", at: publishAt, timeZone: ZONE },
    });
    const notice = await createNotice(token, a.slug, {
      publishDate: "2026-12-14",
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    expect(notice.announcement?.progress).toEqual({
      state: "waiting",
      at: "2026-12-13T21:00:00.000Z",
      timeZone: ZONE,
    } satisfies AnnouncementState["progress"]);
  });

  it("gives each list row its switch", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const on = await saveBulletin(token, a.slug, { announcement: EVERYONE });
    const settled = await saveBulletin(token, a.slug, { status: "publish" });
    const bulletins = ok(
      await post(`${BULLETINS}/list`, { communitySlug: a.slug }, token),
      bulletinsListResponse,
    ).bulletins;
    const switchOf = (rows: { id: string; emailSwitch?: unknown }[], id: string) =>
      rows.find((row) => row.id === id)?.emailSwitch;
    expect(switchOf(bulletins, on.id)).toEqual({ on: true, settled: false });
    expect(switchOf(bulletins, settled.id)).toEqual({ on: false, settled: true });

    const dated = await createNotice(token, a.slug, {
      publishDate: "2026-12-14",
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    const live = await createNotice(token, a.slug);
    const notices = ok(
      await post(`${NOTICES}/list`, { communitySlug: a.slug, timeZone: ZONE }, token),
      noticesListResponse,
    ).notices;
    expect(switchOf(notices, dated.id)).toEqual({ on: true, settled: false });
    expect(switchOf(notices, live.id)).toEqual({ on: false, settled: true });
  });

  // ---- counts ----------------------------------------------------------------------------------

  it("counts a chosen audience and an item's own, leaving children out", async () => {
    const own = await newOrg("c");
    const editor = await holder(own, "an_editor", PUBLISHING);
    const picker = await holder(own, "an_picker", [...PUBLISHING, "people.view"]);
    const one = await person(own, "Oli");
    const two = await person(own, "Pia");
    const child = await person(own, "Kit");
    await makeMinor(own, child);
    const count = async (token: string, body: Record<string, unknown>) =>
      ok(
        await post(COUNT, { communitySlug: own.slug, ...body }, token),
        announcementsAudienceCountResponse,
      );
    expect(await count(editor.accessToken, { audience: "everyone" })).toEqual({
      recipients: 2,
      unsubscribed: 0,
      sendingEnabled: true,
    });
    expect((await count(picker.accessToken, contactsBody([one, child]))).recipients).toBe(1);
    refused(
      await post(COUNT, { communitySlug: own.slug, ...contactsBody([two]) }, editor.accessToken),
      403,
    );

    // The stored audience is counted for someone who may not see it.
    const made = await saveBulletin(picker.accessToken, own.slug, {
      announcement: contacts(one),
    });
    const item = { itemType: "bulletin", itemId: made.id };
    expect((await count(editor.accessToken, item)).recipients).toBe(1);
    const plain = await saveBulletin(editor.accessToken, own.slug);
    expect(
      (await count(editor.accessToken, { itemType: "bulletin", itemId: plain.id })).recipients,
    ).toBe(2);
    for (const body of [
      { itemType: "bulletin", itemId: newId() },
      { itemType: "notice", itemId: made.id },
    ]) {
      refused(await post(COUNT, { communitySlug: own.slug, ...body }, editor.accessToken), 404);
    }
    refused(
      await post(
        COUNT,
        { communitySlug: own.slug, audience: "everyone", ...item },
        editor.accessToken,
      ),
      400,
    );
    // Another community's item, a caller who publishes nothing, and an operator.
    refused(
      await post(COUNT, { communitySlug: world.a.slug, ...item }, world.editor.accessToken),
      404,
    );
    refused(
      await post(
        COUNT,
        { communitySlug: world.a.slug, audience: "everyone" },
        world.nobody.accessToken,
      ),
      403,
    );
    refused(
      await post(COUNT, { communitySlug: world.a.slug, audience: "everyone" }, world.support),
      401,
    );
  });

  const contactsBody = (ids: string[]) => ({ audience: "contacts", ids });

  // ---- event messages and the month's count ----------------------------------------------------

  it("writes to an event's RSVPs, says who each message was for, and counts the month", async () => {
    await quiet();
    const own = await newOrg("m");
    const token = own.owner.accessToken;
    const rsvp = await person(own, "Ray");
    await person(own, "Sam");
    const event = await createEvent(token, own.slug);
    const added = await post(
      `${EVENTS}/rsvps/add`,
      { communitySlug: own.slug, eventId: event.id, personId: rsvp, status: "attending" },
      token,
    );
    expect(added.status, added.text).toBe(200);
    const listed = await post(
      `${EVENTS}/rsvps/list`,
      { communitySlug: own.slug, eventId: event.id, timeZone: ZONE },
      token,
    );
    expect(eventDetail.parse(JSON.parse(listed.text).event).announcement?.progress).toEqual({
      state: "never",
    });

    const counted = ok(
      await post(
        `${BROADCASTS}/audience-count`,
        { communitySlug: own.slug, eventId: event.id },
        token,
      ),
      broadcastsAudienceCountResponse,
    );
    expect(counted).toEqual({ recipients: 1, unsubscribed: 0 });

    const message = {
      communitySlug: own.slug,
      clientKey: newId(),
      subject: "Synthetic subject",
      body: "Synthetic body",
      schedule: null,
    };
    for (const eventId of [
      newId(),
      (await createEvent(world.a.owner.accessToken, world.a.slug)).id,
    ]) {
      for (const [route, body] of [
        ["create", { ...message, eventId }],
        ["audience-count", { communitySlug: own.slug, eventId }],
      ] as const) {
        refused(await post(`${BROADCASTS}/${route}`, body, token), 409, "audience_unknown");
      }
    }
    const created = await post(`${BROADCASTS}/create`, { ...message, eventId: event.id }, token);
    expect(created.status, created.text).toBe(200);
    const { id } = JSON.parse(created.text) as { id: string };

    const history = async () =>
      ok(
        await post(`${BROADCASTS}/list`, { communitySlug: own.slug }, token),
        broadcastsListResponse,
      ).broadcasts;
    expect((await history())[0]?.audience).toEqual({
      audience: "event_rsvps",
      eventTitle: "Synthetic event",
    });
    const monthCount = async () =>
      ok(
        await post(`${BROADCASTS}/month-count`, { communitySlug: own.slug }, token),
        broadcastsMonthCountResponse,
      ).count;
    expect(await monthCount()).toBe(0);
    // 1 am on 1 December in Sydney is still November in UTC; midnight before it is November.
    await direct`update app.broadcasts set started_at = '2026-11-30T14:00:00Z' where id = ${id}::uuid`;
    expect(await monthCount()).toBe(1);
    await direct`update app.broadcasts set started_at = '2026-11-30T12:59:00Z' where id = ${id}::uuid`;
    expect(await monthCount()).toBe(0);

    ok(await post(`${EVENTS}/delete`, { communitySlug: own.slug, id: event.id }, token), {
      parse: (value: unknown) => value,
    });
    expect(
      ok(await post(`${BROADCASTS}/read`, { communitySlug: own.slug, id }, token), broadcastDetail)
        .audience,
    ).toEqual({ audience: "event_rsvps", eventTitle: null });
  });

  // ---- end to end ------------------------------------------------------------------------------

  it("emails a published bulletin once, and stops when it is unpublished part way", async () => {
    await quiet();
    const own = await newOrg("e");
    await person(own, "Uma");
    await person(own, "Vic");
    const token = own.owner.accessToken;
    const made = await saveBulletin(token, own.slug, {
      title: "Harvest Sunday",
      html: "<p>Bring a tin.</p>",
      status: "publish",
      announcement: EVERYONE,
      emailConfirmed: true,
    });

    const sent: { subject: string; text: string }[] = [];
    const sender = createApiBroadcastSender({
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail: {
        async send(message) {
          sent.push(message);
          // Unpublished between the first person and the second.
          ok(
            await post(
              `${BULLETINS}/set-status`,
              { communitySlug: own.slug, id: made.id, status: "draft", timeZone: ZONE },
              token,
            ),
            bulletinDetail,
          );
          return "sent";
        },
      },
      brake: { holds: async () => false, sent: () => undefined },
      items: createAnnouncementItems({ publicBaseUrl: "https://files.example.test" }),
      events: { rsvpPersonIds: eventRsvpPersonIds, eventExists },
      now: () => clock,
      unsubscribeBaseUrl: "https://api.example.test",
      mailPerSecond: 50,
    });
    while (await sender.pass()) {
      // Until nothing is due.
    }
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toContain("Harvest Sunday");
    expect(sent[0]?.text).toContain("Harvest Sunday");
    expect(sent[0]?.text).toContain("Bring a tin.");
    expect(await emails(made.id)).toMatchObject([{ status: "stopped" }]);
    expect((await getBulletin(token, own.slug, made.id)).announcement?.progress).toEqual({
      state: "stopped",
      reason: "withdrawn",
      sent: 1,
      people: 2,
    });
  });

  // ---- notifications ---------------------------------------------------------------------------

  const PUSH = { email: false, push: { on: true, audience: "everyone" } };
  const pushTo = (...ids: string[]) => ({
    email: false,
    push: { on: true, audience: "contacts", ids },
  });
  const BOTH = { email: true, audience: "everyone", push: { on: true, audience: "everyone" } };

  async function storedPush(itemId: string) {
    const [row] = await direct<{ enabled: boolean; audience: string; ids: string[] }[]>`
      select enabled, audience, audience_ids::text[] as ids
      from app.announcements where item_id = ${itemId}::uuid and channel = 'push'
    `;
    return row;
  }

  async function pushes(itemId: string) {
    return direct<{ status: string; scheduled_at: Date }[]>`
      select status, scheduled_at from app.broadcasts
      where item_id = ${itemId}::uuid and channel = 'push' order by id
    `;
  }

  async function unasked(): Promise<number> {
    const [kept] = await direct<{ n: number }[]>`
      select (select count(*) from app.bulletins where title = 'Unasked push')::int
        + (select count(*) from app.notices where title = 'Unasked push')::int
        + (select count(*) from app.events where title = 'Unasked push')::int as n
    `;
    return kept?.n ?? -1;
  }

  async function newPlan(org: Org, keys: ("communications.email" | "communications.push")[]) {
    const planKey = `synth_an_plan_${newId().slice(-12)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "module.engagement", limit: null },
        { key: "people.directory", limit: null },
        ...keys.map((key) => ({ key, limit: null })),
      ],
    });
    await assignPlan(platform, { organisationId: org.orgId, planKey, now: T0 });
  }

  async function phone(org: Org, personId: string | null = null): Promise<void> {
    await direct`
      insert into app.push_devices
        (org_id, community_id, id, app_key, platform, token, person_id, opted_in_at, last_seen_at)
      values (${org.scope.orgId}::uuid, ${org.scope.communityId}::uuid, ${newId()}::uuid,
        'synthetic_app', 'ios', ${newId()}, ${personId}::uuid, ${T0}, ${T0})
    `;
  }

  it("lets a content editor notify Everyone and refuses them contacts and groups", async () => {
    const { a, ada, choir, editor } = world;
    const made = await saveBulletin(editor.accessToken, a.slug, {
      status: "publish",
      announcement: PUSH,
      pushConfirmed: true,
    });
    expect(made.announcement).toMatchObject({
      email: false,
      push: {
        on: true,
        canChange: false,
        sendingEnabled: true,
        audience: { audience: "everyone" },
        progress: { state: "waiting", timeZone: ZONE },
      },
    });
    expect(await pushes(made.id)).toHaveLength(1);
    expect(await emails(made.id)).toEqual([]);

    const before = await audits(a.orgId, "engagement.permission.denied");
    for (const push of [
      { on: true, audience: "contacts", ids: [ada] },
      { on: true, audience: "all_groups" },
      { on: false, audience: "groups", ids: [choir] },
    ]) {
      const announcement = { email: false, push };
      for (const [route, body] of [
        [`${BULLETINS}/save`, bulletinBody(a.slug, { title: "Refused push", announcement })],
        [`${NOTICES}/create`, noticeBody(a.slug, { title: "Refused push", announcement })],
        [`${EVENTS}/create`, eventBody(a.slug, { title: "Refused push", announcement })],
      ] as const) {
        refused(await post(route, body, editor.accessToken), 403);
      }
    }
    expect((await audits(a.orgId, "engagement.permission.denied")) - before).toBe(9);
    const [kept] = await direct<{ n: number }[]>`
      select (select count(*) from app.bulletins where title = 'Refused push')::int
        + (select count(*) from app.notices where title = 'Refused push')::int
        + (select count(*) from app.events where title = 'Refused push')::int as n
    `;
    expect(kept?.n).toBe(0);
  });

  it("keeps the chosen phones' audience when someone without people.view saves", async () => {
    const { a, ada, editor, picker } = world;
    const made = await saveBulletin(picker.accessToken, a.slug, { announcement: pushTo(ada) });
    expect(made.announcement?.push.audience).toEqual({
      audience: "contacts",
      contacts: [{ id: ada, label: "Ada Testperson" }],
    });
    const edited = await saveBulletin(editor.accessToken, a.slug, {
      id: made.id,
      announcement: { email: false, push: { on: false, audience: "everyone" } },
    });
    expect(edited.announcement?.push).toMatchObject({
      on: false,
      canChange: true,
      audience: { audience: "hidden" },
      progress: { state: "off" },
    });
    expect(await storedPush(made.id)).toMatchObject({ audience: "contacts", ids: [ada] });
    const read = await post(
      `${BULLETINS}/get`,
      { communitySlug: a.slug, id: made.id },
      editor.accessToken,
    );
    expect(read.text).not.toContain(ada);
  });

  it("never counts the phones of chosen people, whoever reads the item", async () => {
    const { a, ada, choir, editor, picker } = world;
    const without = await person(a, "Wren");
    await phone(a, ada);
    const published = async (push: Record<string, unknown>) =>
      (
        await saveBulletin(picker.accessToken, a.slug, {
          status: "publish",
          announcement: { email: false, push: { on: true, ...push } },
          pushConfirmed: true,
        })
      ).id;
    const reached = await published({ audience: "contacts", ids: [ada] });
    const missed = await published({ audience: "contacts", ids: [without] });
    const groups = await published({ audience: "groups", ids: [choir] });
    const allGroups = await published({ audience: "all_groups" });
    const everyone = await published({ audience: "everyone" });
    // As the sender leaves a message: one phone for the first item, none for the others.
    const left = async (status: "sending" | "sent" | "stopped") => {
      for (const id of [reached, missed, groups, allGroups, everyone]) {
        const n = id === missed ? 0 : 1;
        await direct`
          update app.broadcasts set status = ${status},
            stop_reason = ${status === "stopped" ? "suspended" : null},
            started_at = ${T0}, finished_at = ${status === "sending" ? null : T0},
            people_count = ${n}, sent_count = ${n}
          where item_id = ${id}::uuid and channel = 'push'
        `;
      }
    };
    const section = async (token: string, id: string) =>
      (await getBulletin(token, a.slug, id)).announcement!.push;

    for (const [status, chosen, counted] of [
      ["sending", { state: "sending_uncounted" }, { state: "sending", sent: 1, people: 1 }],
      [
        "sent",
        { state: "finished_uncounted" },
        { state: "finished", sent: 1, failed: 0, unsure: 0, notSent: 0 },
      ],
      [
        "stopped",
        { state: "stopped_uncounted", reason: "suspended" },
        { state: "stopped", reason: "suspended", sent: 1, people: 1 },
      ],
    ] as const) {
      await left(status);
      for (const token of [picker.accessToken, editor.accessToken]) {
        for (const id of [reached, missed, groups, allGroups]) {
          expect((await section(token, id)).progress).toEqual(chosen);
        }
        expect((await section(token, everyone)).progress).toEqual(counted);
      }
      // Without people.view nothing at all tells the two contacts' items apart.
      expect(await section(editor.accessToken, reached)).toEqual(
        await section(editor.accessToken, missed),
      );
    }
  });

  it("asks for each confirmation on its own, and saves nothing without it", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const published = { title: "Unasked push", status: "publish" };
    const save = (over: Record<string, unknown>) =>
      post(`${BULLETINS}/save`, bulletinBody(a.slug, { ...published, ...over }), token);

    refused(await save({ announcement: PUSH }), 409, "push_confirm_required");
    refused(await save({ announcement: PUSH, emailConfirmed: true }), 409, "push_confirm_required");
    // Both are missing: email's is named first, then push's once email's is given.
    refused(await save({ announcement: BOTH }), 409, "email_confirm_required");
    refused(await save({ announcement: BOTH, pushConfirmed: true }), 409, "email_confirm_required");
    refused(await save({ announcement: BOTH, emailConfirmed: true }), 409, "push_confirm_required");
    refused(
      await post(
        `${EVENTS}/create`,
        eventBody(a.slug, { title: "Unasked push", announcement: PUSH }),
        token,
      ),
      409,
      "push_confirm_required",
    );
    expect(await unasked()).toBe(0);

    const sent = ok(
      await save({
        title: "Asked",
        announcement: BOTH,
        emailConfirmed: true,
        pushConfirmed: true,
      }),
      bulletinDetail,
    );
    expect(await emails(sent.id)).toHaveLength(1);
    expect(await pushes(sent.id)).toHaveLength(1);

    const draft = await saveBulletin(token, a.slug, { announcement: PUSH });
    const status = { communitySlug: a.slug, id: draft.id, status: "published", timeZone: ZONE };
    refused(await post(`${BULLETINS}/set-status`, status, token), 409, "push_confirm_required");
    expect((await getBulletin(token, a.slug, draft.id)).status).toBe("draft");
    ok(
      await post(`${BULLETINS}/set-status`, { ...status, pushConfirmed: true }, token),
      bulletinDetail,
    );
    expect(await pushes(draft.id)).toHaveLength(1);

    const manager = await holder(a, `an_manager_${newId().slice(-6)}`, ["notices.manage"]);
    const pending = await createNotice(manager.accessToken, a.slug, { announcement: PUSH });
    const approval = {
      communitySlug: a.slug,
      id: pending.id,
      expectedUpdatedAt: pending.updatedAt,
      timeZone: ZONE,
    };
    refused(await post(`${NOTICES}/approve`, approval, token), 409, "push_confirm_required");
    expect(await pushes(pending.id)).toEqual([]);
    ok(await post(`${NOTICES}/approve`, { ...approval, pushConfirmed: true }, token), noticeDetail);
    expect(await pushes(pending.id)).toHaveLength(1);
  });

  it("leaves a support session unable to set push or cause a notification", async () => {
    const { a, ada, editor, picker, support } = world;
    const chosen = await saveBulletin(picker.accessToken, a.slug, { announcement: pushTo(ada) });
    for (const push of [{ on: false }, { on: true }]) {
      refused(
        await post(
          `${BULLETINS}/save`,
          bulletinBody(a.slug, {
            id: chosen.id,
            announcement: { email: false, push },
            pushConfirmed: true,
          }),
          support,
        ),
        409,
        "announcement_needs_staff",
      );
    }
    const read = await post(`${BULLETINS}/get`, { communitySlug: a.slug, id: chosen.id }, support);
    expect(ok(read, bulletinDetail).announcement?.push).toMatchObject({
      on: true,
      canChange: false,
      audience: { audience: "hidden" },
    });
    expect(read.text).not.toContain(ada);

    // Publishing.
    const draft = await saveBulletin(editor.accessToken, a.slug, { announcement: PUSH });
    refused(
      await post(
        `${BULLETINS}/set-status`,
        {
          communitySlug: a.slug,
          id: draft.id,
          status: "published",
          timeZone: ZONE,
          pushConfirmed: true,
        },
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    expect(await pushes(draft.id)).toEqual([]);

    // Approving.
    const manager = await holder(a, `an_manager_${newId().slice(-6)}`, ["notices.manage"]);
    const pending = await createNotice(manager.accessToken, a.slug, { announcement: PUSH });
    refused(
      await post(
        `${NOTICES}/approve`,
        {
          communitySlug: a.slug,
          id: pending.id,
          expectedUpdatedAt: pending.updatedAt,
          timeZone: ZONE,
          pushConfirmed: true,
        },
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    expect(await pushes(pending.id)).toEqual([]);

    // Moving a date.
    const later = new Date(T0.getTime() + 24 * HOUR).toISOString();
    const event = await createEvent(editor.accessToken, a.slug, {
      publishAt: later,
      announcement: PUSH,
      pushConfirmed: true,
    });
    refused(
      await post(
        `${EVENTS}/update`,
        {
          ...eventBody(a.slug, { publishAt: new Date(T0.getTime() + 48 * HOUR).toISOString() }),
          id: event.id,
          expectedUpdatedAt: event.updatedAt,
          pushConfirmed: true,
        },
        support,
      ),
      409,
      "announcement_needs_staff",
    );
    expect((await pushes(event.id)).map((row) => row.scheduled_at.toISOString())).toEqual([later]);
  });

  it("refuses chosen phones' ids that can't be used, and keeps ones already chosen", async () => {
    const { a, ada, stranger, theirGroup, picker } = world;
    const child = await person(a, "Pip");
    await makeMinor(a, child);
    for (const push of [
      { on: true, audience: "contacts", ids: [stranger] },
      { on: true, audience: "contacts", ids: [ada, child] },
      { on: true, audience: "contacts", ids: [newId()] },
      { on: true, audience: "groups", ids: [theirGroup] },
    ]) {
      refused(
        await post(
          `${BULLETINS}/save`,
          bulletinBody(a.slug, { announcement: { email: false, push } }),
          picker.accessToken,
        ),
        409,
        "audience_unknown",
      );
    }
    refused(
      await post(
        `${BULLETINS}/save`,
        bulletinBody(a.slug, {
          announcement: { email: false, push: { on: true, audience: "event_rsvps", ids: [ada] } },
        }),
        picker.accessToken,
      ),
      400,
    );
    const leaving = await person(a, "Lou");
    const made = await saveBulletin(picker.accessToken, a.slug, { announcement: pushTo(leaving) });
    await direct`update app.persons set deleted_at = now(), deleted_by = ${a.owner.userId}::uuid where id = ${leaving}::uuid`;
    const kept = await saveBulletin(picker.accessToken, a.slug, {
      id: made.id,
      announcement: pushTo(leaving),
    });
    expect(kept.announcement?.push.audience).toEqual({
      audience: "contacts",
      contacts: [{ id: leaving, label: null }],
    });
  });

  it("checks the plan for each channel on its own", async () => {
    const noPush = await newOrg("p", { push: false });
    const noEmail = await newOrg("m", { email: false });

    await saveBulletin(noPush.owner.accessToken, noPush.slug, {
      status: "publish",
      announcement: { email: true, push: { on: false } },
      emailConfirmed: true,
    });
    for (const push of [{ on: true }, { on: false, audience: "all_groups" }]) {
      refused(
        await post(
          `${BULLETINS}/save`,
          bulletinBody(noPush.slug, { announcement: { email: false, push } }),
          noPush.owner.accessToken,
        ),
        403,
      );
    }

    await saveBulletin(noEmail.owner.accessToken, noEmail.slug, {
      status: "publish",
      announcement: PUSH,
      pushConfirmed: true,
    });
    refused(
      await post(
        `${BULLETINS}/save`,
        bulletinBody(noEmail.slug, { announcement: { email: true, push: { on: true } } }),
        noEmail.owner.accessToken,
      ),
      403,
    );
    for (const [org, channel] of [
      [noPush, "push"],
      [noEmail, "email"],
    ] as const) {
      const body = { communitySlug: org.slug, channel, audience: "everyone" };
      expect((await post(COUNT, body, org.owner.accessToken)).status).toBe(403);
    }
  });

  it("doesn't refuse a save that leaves a setting as it was after the plan is lost", async () => {
    const org = await newOrg("k");
    const token = org.owner.accessToken;
    const made = await saveBulletin(token, org.slug, { announcement: BOTH });
    await newPlan(org, []);
    const edited = await saveBulletin(token, org.slug, {
      id: made.id,
      title: "Tidied",
      announcement: BOTH,
    });
    expect(edited.title).toBe("Tidied");
    for (const announcement of [
      { ...BOTH, push: { on: true, audience: "all_groups" } },
      { ...BOTH, audience: "all_groups" },
    ]) {
      refused(
        await post(
          `${BULLETINS}/save`,
          bulletinBody(org.slug, { id: made.id, announcement }),
          token,
        ),
        403,
      );
    }
    // Switching off needs none, and switching back on does.
    const off = { email: false, push: { on: false } };
    await saveBulletin(token, org.slug, { id: made.id, announcement: off });
    refused(
      await post(
        `${BULLETINS}/save`,
        bulletinBody(org.slug, { id: made.id, announcement: PUSH }),
        token,
      ),
      403,
    );
  });

  it("changes nothing about push for a page that sends nothing about it", async () => {
    const { a, ada, picker } = world;
    const token = picker.accessToken;
    const older = { email: true, audience: "everyone" };
    const made = await saveBulletin(token, a.slug, { announcement: pushTo(ada) });
    const before = await storedPush(made.id);
    await saveBulletin(token, a.slug, { id: made.id, title: "Older page", announcement: older });
    await saveBulletin(token, a.slug, { id: made.id, title: "Older still" });
    expect(await storedPush(made.id)).toEqual(before);

    // Push never switched on: its publish goes as it did, and no notification is made.
    const plain = await saveBulletin(token, a.slug, {
      status: "publish",
      announcement: older,
      emailConfirmed: true,
    });
    expect(plain.announcement?.push).toMatchObject({ on: false, progress: { state: "never" } });
    expect(await pushes(plain.id)).toEqual([]);

    // Switched on by a newer page: publishing from an older one would send what nobody confirmed.
    refused(
      await post(
        `${BULLETINS}/set-status`,
        {
          communitySlug: a.slug,
          id: made.id,
          status: "published",
          timeZone: ZONE,
          emailConfirmed: true,
        },
        token,
      ),
      409,
      "push_confirm_required",
    );
    expect(await pushes(made.id)).toEqual([]);
  });

  it("counts phones for Everyone only, and never a chosen audience", async () => {
    const org = await newOrg("h");
    const token = org.owner.accessToken;
    const who = await person(org, "Hal");
    await phone(org);
    await phone(org, who);
    const everyone = { communitySlug: org.slug, channel: "push", audience: "everyone" };
    expect(ok(await post(COUNT, everyone, token), announcementsPushCountResponse)).toEqual({
      phones: 2,
      sendingEnabled: true,
    });
    pushReady = false;
    expect(ok(await post(COUNT, everyone, token), announcementsPushCountResponse)).toEqual({
      phones: 2,
      sendingEnabled: false,
    });
    pushReady = true;

    const chosen = await saveBulletin(token, org.slug, { announcement: pushTo(who) });
    const plain = await saveBulletin(token, org.slug);
    const item = (itemId: string) => ({
      communitySlug: org.slug,
      channel: "push",
      itemType: "bulletin",
      itemId,
    });
    expect(ok(await post(COUNT, item(plain.id), token), announcementsPushCountResponse)).toEqual({
      phones: 2,
      sendingEnabled: true,
    });
    for (const body of [
      item(chosen.id),
      { communitySlug: org.slug, channel: "push", audience: "contacts", ids: [who] },
      { communitySlug: org.slug, channel: "push", audience: "all_groups" },
    ]) {
      refused(await post(COUNT, body, token), 409, "audience_not_counted");
    }
    // The email count of the same item is still its own.
    expect(
      (
        await post(
          COUNT,
          { communitySlug: org.slug, itemType: "bulletin", itemId: chosen.id },
          token,
        )
      ).status,
    ).toBe(200);
  });

  it("answers push reads and counts but refuses writes when suspended or read-only", async () => {
    const suspended = await newOrg("u");
    const readOnly = await newOrg("v");
    for (const org of [suspended, readOnly]) {
      const made = await saveBulletin(org.owner.accessToken, org.slug, { announcement: PUSH });
      if (org === suspended) {
        await platform`
          update platform.communities set suspended_at = now(), suspended_reason = 'other'
          where id = ${org.scope.communityId}::uuid
        `;
      } else {
        await platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${org.orgId}::uuid
        `;
      }
      const token = org.owner.accessToken;
      expect((await getBulletin(token, org.slug, made.id)).announcement?.push.on).toBe(true);
      const count = { communitySlug: org.slug, channel: "push", audience: "everyone" };
      expect((await post(COUNT, count, token)).status).toBe(200);
      const write = await post(
        `${BULLETINS}/save`,
        bulletinBody(org.slug, { id: made.id, status: "publish", pushConfirmed: true }),
        token,
      );
      expect(write.status, write.text).toBeGreaterThanOrEqual(402);
      expect(await pushes(made.id)).toEqual([]);
    }
  });

  it("reads where the notification has got to, and settles it unsent when it can't be sent", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const dueAt = new Date(T0.getTime() + 24 * HOUR).toISOString();
    const scheduled = await saveBulletin(token, a.slug, {
      status: "publish",
      publishAt: dueAt,
      announcement: PUSH,
      pushConfirmed: true,
    });
    expect(scheduled.announcement?.push.progress).toEqual({
      state: "waiting",
      at: dueAt,
      timeZone: ZONE,
    });
    const draft = await saveBulletin(token, a.slug, { announcement: PUSH });
    expect(draft.announcement?.push.progress).toEqual({ state: "on" });

    // The push switch is not the email one: nothing to send it with settles only push.
    pushReady = false;
    const unsent = await saveBulletin(token, a.slug, {
      status: "publish",
      announcement: BOTH,
      emailConfirmed: true,
    });
    expect(unsent.announcement).toMatchObject({
      sendingEnabled: true,
      progress: { state: "waiting" },
      push: { sendingEnabled: false, canChange: false, progress: { state: "never" } },
    });
    expect(await pushes(unsent.id)).toEqual([]);
  });

  it("gives each list row its push switch", async () => {
    const { a, editor } = world;
    const token = editor.accessToken;
    const bulletin = await saveBulletin(token, a.slug, { announcement: PUSH });
    const notice = await createNotice(token, a.slug, {
      publishDate: "2027-01-10",
      announcement: { email: false },
    });
    const bulletins = ok(
      await post(`${BULLETINS}/list`, { communitySlug: a.slug }, token),
      bulletinsListResponse,
    );
    expect(bulletins.bulletins.find((row) => row.id === bulletin.id)).toMatchObject({
      emailSwitch: { on: false, settled: false },
      pushSwitch: { on: true, settled: false },
    });
    const notices = ok(
      await post(`${NOTICES}/list`, { communitySlug: a.slug, timeZone: ZONE }, token),
      noticesListResponse,
    );
    expect(notices.notices.find((row) => row.id === notice.id)?.pushSwitch).toEqual({
      on: false,
      settled: false,
    });
  });

  // ---- deleted lists (ADR 0056) ----------------------------------------------------------------

  const KINDS = [
    {
      base: BULLETINS,
      kind: "bulletin",
      make: async (token: string, slug: string, title: string) =>
        (await saveBulletin(token, slug, { title })).id,
    },
    {
      base: NOTICES,
      kind: "notice",
      make: async (token: string, slug: string, title: string) =>
        (await createNotice(token, slug, { title })).id,
    },
    {
      base: EVENTS,
      kind: "event",
      make: async (token: string, slug: string, title: string) =>
        (await createEvent(token, slug, { title })).id,
    },
  ] as const;

  /** Events are deleted one at a time; the others take a list. */
  const remove = (base: string, slug: string, ids: string[], token: string) =>
    post(
      `${base}/delete`,
      { communitySlug: slug, ...(base === EVENTS ? { id: ids[0] } : { ids }) },
      token,
    );

  async function deletedList(
    base: string,
    slug: string,
    token: string,
    over: Record<string, unknown> = {},
  ) {
    const answer = await post(`${base}/deleted/list`, { communitySlug: slug, ...over }, token);
    // The list holds staff names.
    expect(answer.cacheControl, base).toBe("private, no-store");
    return ok(answer, deletedItemsListResponse);
  }

  /** The three routes of a Deleted list, for one item. */
  const threeRoutes = (base: string, slug: string, id: string) =>
    [
      [`${base}/deleted/list`, { communitySlug: slug }],
      [`${base}/restore`, { communitySlug: slug, id }],
      [`${base}/delete-now`, { communitySlug: slug, id }],
    ] as const;

  async function auditTargets(orgId: string, action: string): Promise<string[][]> {
    const rows = await direct<{ target_ids: string[] }[]>`
      select target_ids::text[] as target_ids from app.audit_events
      where org_id = ${orgId}::uuid and action = ${action} order by seq
    `;
    return rows.map((row) => row.target_ids);
  }

  /** Links a new contact to a user, which is where the Users & Roles list finds a name. */
  async function link(org: Org, userId: string, given: string): Promise<void> {
    await direct`
      insert into app.user_links (id, org_id, community_id, user_id, person_id)
      values (${newId()}::uuid, ${org.orgId}::uuid, ${org.scope.communityId}::uuid,
              ${userId}::uuid, ${await person(org, given)}::uuid)
    `;
  }

  it("lists, restores and deletes now over the routes, with ids only in the audit", async () => {
    const org = await newOrg("dl");
    const token = org.owner.accessToken;
    await link(org, org.owner.userId, "Dora");
    for (const { base, kind, make } of KINDS) {
      const id = await make(token, org.slug, "Synthetic title");
      expect((await remove(base, org.slug, [id], token)).text).toBe('{"deleted":1}');

      const page = await deletedList(base, org.slug, token);
      const row: DeletedItemRow | undefined = page.items[0];
      expect(page).toMatchObject({
        items: [{ id, title: "Synthetic title", deletedBy: "Dora Testperson" }],
        nextCursor: null,
      });
      expect(Date.parse(row!.purgeAfter) - Date.parse(row!.deletedAt)).toBe(720 * HOUR);

      const restored = await post(`${base}/restore`, { communitySlug: org.slug, id }, token);
      expect([restored.status, restored.text]).toEqual([204, ""]);
      expect((await deletedList(base, org.slug, token)).items).toEqual([]);
      refused(
        await post(`${base}/restore`, { communitySlug: org.slug, id }, token),
        409,
        "not_restorable",
      );
      refused(
        await post(`${base}/delete-now`, { communitySlug: org.slug, id }, token),
        409,
        "not_restorable",
      );

      await remove(base, org.slug, [id], token);
      const purged = await post(`${base}/delete-now`, { communitySlug: org.slug, id }, token);
      expect([purged.status, purged.text]).toEqual([204, ""]);
      expect((await deletedList(base, org.slug, token)).items).toEqual([]);

      refused(
        await post(`${base}/deleted/list`, { communitySlug: org.slug, cursor: "bm8" }, token),
        400,
      );
      refused(await post(`${base}/restore`, { communitySlug: org.slug, id: "x" }, token), 400);

      const action = `engagement.${kind}`;
      expect(await auditTargets(org.orgId, `${action}.deleted`)).toEqual([[id], [id]]);
      expect(await auditTargets(org.orgId, `${action}.restored`)).toEqual([[id]]);
      expect(await auditTargets(org.orgId, `${action}.deleted_now`)).toEqual([[id]]);
    }
  });

  it("asks for the delete permission on all three routes, and keeps another community's apart", async () => {
    const { a, b, editor, nobody } = world;
    for (const { base, make } of KINDS) {
      const id = await make(editor.accessToken, a.slug, "Synthetic title");
      await remove(base, a.slug, [id], editor.accessToken);

      for (const [route, body] of threeRoutes(base, a.slug, id)) {
        refused(await post(route, body, nobody.accessToken), 403);
        refused(await post(route, body, b.owner.accessToken), 403);
        expect((await post(route, body, "not-a-token")).status, route).toBe(401);
      }
      // The id of one community under another's address.
      refused(
        await post(`${base}/restore`, { communitySlug: b.slug, id }, b.owner.accessToken),
        409,
        "not_restorable",
      );
      expect((await deletedList(base, b.slug, b.owner.accessToken)).items).toEqual([]);
      expect(
        (await deletedList(base, a.slug, editor.accessToken)).items.map((i) => i.id),
      ).toContain(id);
    }
  });

  it("lets a support session delete, and refuses it the list, Restore and Delete now", async () => {
    const { a, editor, support } = world;
    for (const { base, make } of KINDS) {
      const id = await make(editor.accessToken, a.slug, "Synthetic title");
      expect((await remove(base, a.slug, [id], support)).status).toBe(200);
      for (const [route, body] of threeRoutes(base, a.slug, id)) {
        refused(await post(route, body, support), 401);
      }
      expect(
        (await deletedList(base, a.slug, editor.accessToken)).items.map((i) => i.id),
      ).toContain(id);
    }
  });

  it("lets a read-only or suspended community see the list and change nothing in it", async () => {
    const readOnly = await newOrg("dlr");
    const suspended = await newOrg("dls");
    for (const org of [readOnly, suspended]) {
      const token = org.owner.accessToken;
      const made: { base: string; id: string }[] = [];
      for (const { base, make } of KINDS) {
        const id = await make(token, org.slug, "Synthetic title");
        await remove(base, org.slug, [id], token);
        made.push({ base, id });
      }
      if (org === suspended) {
        await platform`
          update platform.communities set suspended_at = now(), suspended_reason = 'other'
          where id = ${org.scope.communityId}::uuid
        `;
      } else {
        await platform`
          update platform.billing_accounts set stripe_status = 'canceled'
          where organisation_id = ${org.orgId}::uuid
        `;
      }
      for (const { base, id } of made) {
        for (const name of ["restore", "delete-now"]) {
          const answer = await post(`${base}/${name}`, { communitySlug: org.slug, id }, token);
          expect([402, 423], `${base}/${name} ${answer.status}`).toContain(answer.status);
        }
        expect((await deletedList(base, org.slug, token)).items.map((i) => i.id)).toEqual([id]);
      }
    }
  });

  it("refuses all three routes where the plan has no Engagement, before the permission", async () => {
    const org = await newOrg("dln");
    const planKey = `synth_an_none_${org.tag}`;
    await upsertPlan(platform, { key: planKey, entitlements: [] });
    await assignPlan(platform, { organisationId: org.orgId, planKey, now: T0 });
    for (const { base } of KINDS) {
      for (const [route, body] of threeRoutes(base, org.slug, newId())) {
        // The owner holds the permission, so this is the plan's refusal. The other person holds
        // nothing there, and is not written down as denied.
        refused(await post(route, body, org.owner.accessToken), 403);
        refused(await post(route, body, world.nobody.accessToken), 403);
      }
    }
    expect(await audits(org.orgId, "engagement.permission.denied")).toBe(0);
  });

  it("does not announce a restored item again", async () => {
    await quiet();
    const own = await newOrg("dla");
    await person(own, "Uma");
    const token = own.owner.accessToken;
    const due = await saveBulletin(token, own.slug, {
      status: "publish",
      publishAt: new Date(T0.getTime() + HOUR).toISOString(),
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    const live = await saveBulletin(token, own.slug, {
      status: "publish",
      announcement: EVERYONE,
      emailConfirmed: true,
    });
    const sent: unknown[] = [];
    const sender = createApiBroadcastSender({
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail: {
        async send(message) {
          sent.push(message);
          return "sent";
        },
      },
      brake: { holds: async () => false, sent: () => undefined },
      items: createAnnouncementItems({ publicBaseUrl: "https://files.example.test" }),
      events: { rsvpPersonIds: eventRsvpPersonIds, eventExists },
      now: () => clock,
      unsubscribeBaseUrl: "https://api.example.test",
      mailPerSecond: 50,
    });
    const drain = async () => {
      while (await sender.pass()) {
        // Until nothing is due.
      }
    };
    await drain();
    expect(sent).toHaveLength(1);

    await remove(BULLETINS, own.slug, [due.id, live.id], token);
    const withdrawn = await emails(due.id);
    for (const id of [due.id, live.id]) {
      expect(
        (await post(`${BULLETINS}/restore`, { communitySlug: own.slug, id }, token)).status,
      ).toBe(204);
    }
    // Restoring queues and restarts nothing.
    expect(await emails(due.id)).toEqual(withdrawn);
    expect(withdrawn.filter((row) => row.status !== "stopped")).toEqual([]);

    ok(
      await post(
        `${BULLETINS}/set-status`,
        { communitySlug: own.slug, id: live.id, status: "published", timeZone: ZONE },
        token,
      ),
      bulletinDetail,
    );
    clock = new Date(T0.getTime() + 2 * HOUR);
    await drain();
    expect(sent).toHaveLength(1);
    expect(await emails(live.id)).toHaveLength(1);
  });

  it("withdraws a deleted event's announcement and its RSVPs' message, and restores neither", async () => {
    await quiet();
    const own = await newOrg("dle");
    const token = own.owner.accessToken;
    const rsvp = await person(own, "Ray");
    const later = new Date(T0.getTime() + HOUR).toISOString();
    const announced = { announcement: EVERYONE, emailConfirmed: true };
    const live = await createEvent(token, own.slug, announced);
    const added = await post(
      `${EVENTS}/rsvps/add`,
      { communitySlug: own.slug, eventId: live.id, personId: rsvp, status: "attending" },
      token,
    );
    expect(added.status, added.text).toBe(200);
    const sent: unknown[] = [];
    const sender = createApiBroadcastSender({
      checkout,
      kms,
      keyArn: KEY_ARN,
      mail: {
        async send(mail) {
          sent.push(mail);
          return "sent";
        },
      },
      brake: { holds: async () => false, sent: () => undefined },
      items: createAnnouncementItems({ publicBaseUrl: "https://files.example.test" }),
      events: { rsvpPersonIds: eventRsvpPersonIds, eventExists },
      now: () => clock,
      unsubscribeBaseUrl: "https://api.example.test",
      mailPerSecond: 50,
    });
    const drain = async () => {
      while (await sender.pass()) {
        // Until nothing is due.
      }
    };
    await drain();
    expect(sent).toHaveLength(1);

    // Made after the first send: the database's own clock would call them due already.
    const due = await createEvent(token, own.slug, { publishAt: later, ...announced });
    const created = await post(
      `${BROADCASTS}/create`,
      {
        communitySlug: own.slug,
        clientKey: newId(),
        subject: "Synthetic subject",
        body: "Synthetic body",
        schedule: { date: "2026-12-14", time: "10:00" },
        eventId: live.id,
      },
      token,
    );
    expect(created.status, created.text).toBe(200);
    const message = (JSON.parse(created.text) as { id: string }).id;
    for (const id of [due.id, live.id]) {
      expect((await remove(EVENTS, own.slug, [id], token)).status).toBe(200);
    }
    const withdrawn = await emails(due.id);
    const stopped = () => direct<{ status: string; stop_reason: string | null }[]>`
      select status, stop_reason from app.broadcasts where id = ${message}::uuid
    `;
    // Stopped at once, not when the sender next reaches it.
    expect(await stopped()).toEqual([{ status: "stopped", stop_reason: "event_deleted" }]);
    expect(await audits(own.orgId, "communications.broadcast.stopped", "system")).toBe(1);
    for (const id of [due.id, live.id]) {
      const restored = await post(`${EVENTS}/restore`, { communitySlug: own.slug, id }, token);
      expect(restored.status, restored.text).toBe(204);
    }
    // Restoring queues and restarts nothing.
    expect(await emails(due.id)).toEqual(withdrawn);
    expect(withdrawn.filter((row) => row.status !== "stopped")).toEqual([]);
    const draft = ok(
      await post(`${EVENTS}/get`, { communitySlug: own.slug, id: live.id, timeZone: ZONE }, token),
      eventDetail,
    );
    ok(
      await post(
        `${EVENTS}/update`,
        { ...eventBody(own.slug), id: live.id, expectedUpdatedAt: draft.updatedAt },
        token,
      ),
      eventDetail,
    );
    clock = new Date("2026-12-15T02:00:00Z");
    await drain();
    expect(sent).toHaveLength(1);
    expect(await emails(live.id)).toHaveLength(1);
    expect(await stopped()).toEqual([{ status: "stopped", stop_reason: "event_deleted" }]);
  });
});
