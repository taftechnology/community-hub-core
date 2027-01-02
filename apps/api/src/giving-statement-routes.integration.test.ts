// A year's statements for all donors over HTTP (spec 2027-01-02-statements-for-all-donors, plan
// task 4). Synthetic data only.
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  givingStatementResponse,
  givingStatementsListResponse,
  givingStatementsPrintResponse,
  givingStatementsSettleResponse,
  givingStatementsStartResponse,
  givingStatementsStopResponse,
} from "@community-hub/contracts/giving";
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
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createStatementsRepository, type StatementMailResult } from "@community-hub/giving";
import { plantManualGift } from "@community-hub/giving/testing";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson, readMailableAddress } from "@community-hub/people";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { createDonorSealer } from "./giving-donor-sealer.js";
import { createGiftContacts } from "./giving-gift-contacts.js";
import { givingGiftRoutes, type GivingGiftPorts } from "./giving-gift-routes.js";
import { givingStatementRoutes, type GivingStatementPorts } from "./giving-statement-routes.js";
import { startServer } from "./server.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18578;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const BASE = "/v1/giving/statements";
const LIST = `${BASE}/list`;
const START = `${BASE}/start`;
const STOP = `${BASE}/stop`;
const SETTLE = `${BASE}/settle`;
const PRINT = `${BASE}/print`;
const ROUTES = [LIST, PRINT, START, STOP, SETTLE] as const;

// 12:00 on Monday 2 August 2027 in Sydney: 2026-27 is the year that has ended.
const CLOCK = new Date("2027-08-02T02:00:00Z");
const YEAR = 2027;
const HOUR = 3_600_000;

// Synthetic sentinels, split so no scanner matches them.
const GIVEN = "Sentinelgiven";
const FAMILY = "Sentinelfamily";
const DOMAIN = "sentinel-mail" + ".example.test";
const CENTS = 77_731;
const SENTINELS = [GIVEN, FAMILY, DOMAIN, "Sentineltyped", "777.31", "giving statement"];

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

type Answer = { status: number; text: string };

async function post(
  pathName: string,
  body: unknown,
  token?: string,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const sent = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
    ...headers,
  });
  if (token !== undefined) {
    sent.set("authorization", `Bearer ${token}`);
  }
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers: sent,
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

const json = (answer: Answer): unknown => JSON.parse(answer.text);
const outcomeOf = (answer: Answer) => [answer.status, answer.text && json(answer)];

type Scope = { orgId: string; communityId: string };
type Session = { userId: string; accessToken: string };

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("yearly statement routes real-database integration", { timeout: 240_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];
  const capturedLogs: unknown[] = [];
  /** Every refusal's body, checked for personal data at the end. */
  const refusals: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  let tick = 0;
  const now = () => new Date(CLOCK.getTime() + tick++);

  const mailed: { to: string }[] = [];
  let mailAnswer: StatementMailResult = "sent";
  let mailConfigured = true;
  let brake: () => Promise<boolean> = async () => false;
  let brakeAsked = 0;
  /** A contact who is deleted between the list's read and the build. */
  let gone: string | null = null;

  beforeEach(() => {
    mailAnswer = "sent";
    mailConfigured = true;
    brake = async () => false;
    brakeAsked = 0;
    gone = null;
  });

  function portsFor(sql: unknown): GivingStatementPorts & GivingGiftPorts {
    const sealer = createDonorSealer({ kms: () => kms, keyArn: KEY_ARN });
    const contacts = createGiftContacts({ kms: () => kms, keyArn: KEY_ARN });
    const statements = createStatementsRepository({
      sql: sql as typeof app,
      now,
      sealer,
      contacts: {
        read: async (tx, personId) => (personId === gone ? null : contacts.read(tx, personId)),
      },
      mail: {
        send: async (message) => {
          mailed.push(message);
          return mailAnswer;
        },
      },
      mailable: (tx, personId) => readMailableAddress(tx, kms, KEY_ARN, { personId }),
    });
    // Only the single statement is asked for from the other routes.
    return { statements } as unknown as GivingStatementPorts & GivingGiftPorts;
  }

  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now,
    apiHostname: API_HOSTNAME,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    ports: portsFor,
    get statementMail() {
      return mailConfigured;
    },
    sendHeld: () => {
      brakeAsked += 1;
      return brake();
    },
  });

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, CLOCK);
    userIds.push(session.userId);
    return session;
  }

  function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({
      env: envFor(PORT),
      routes: [...givingStatementRoutes(deps()), ...givingGiftRoutes(deps())],
    });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    await direct`delete from app.giving_statements`;
    await direct`delete from app.giving_statement_runs`;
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
    await direct?.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function entitle(orgId: string, keys: string[]) {
    const planKey = `synth_st_${orgId.slice(-12)}_${newId().slice(-6)}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: keys.map((key) => ({ key, limit: null })),
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
  }

  async function newOrg(label: string) {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    const slug = `gst-${label}-${tag}`;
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
    await entitle(orgId, ["module.giving", "people.directory"]);
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, 'active')
    `;
    const scope: Scope = { orgId, communityId };
    await direct`
      insert into app.giving_settings (org_id, community_id, legal_name, use_default_wording)
      values (${orgId}::uuid, ${communityId}::uuid, 'Synthetic Parish', true)
    `;
    const owner = await signIn(`gst-owner-${label}-${tag}@example.test`);
    await inScope(scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: owner.userId, actorUserId: owner.userId }),
    );
    const campaignId = newId();
    await direct`
      insert into app.giving_campaigns
        (org_id, community_id, id, title, description, slug, status, author_user_id,
         created_at, updated_at)
      values (${orgId}, ${communityId}, ${campaignId}, 'Roof fund', 'Mend the roof',
        ${`roof-${campaignId}`}, 'active', ${owner.userId}, now(), now())`;
    return { orgId, tag, slug, scope, owner, campaignId };
  }

  type Org = Awaited<ReturnType<typeof newOrg>>;

  async function holder(
    org: Org,
    key: string,
    role: { builtIn: string } | { permissions: string[] },
  ): Promise<Session> {
    const session = await signIn(`gst-${key}-${org.tag}@example.test`);
    await inScope(org.scope, async (tx) => {
      await addMember(tx, session.userId);
      const custom =
        "builtIn" in role
          ? null
          : await createCustomRole(tx, {
              now: CLOCK,
              key,
              name: `Role ${key}`,
              description: "Yearly statement routes test role",
              permissions: role.permissions,
              actorUserId: org.owner.userId,
            });
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey: "builtIn" in role ? role.builtIn : null,
        customRoleId: custom?.customRoleId ?? null,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  async function supportToken(org: Org): Promise<string> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `op-gst-${newId().slice(-8)}@ops.example.test`,
    });
    userIds.push(userId);
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${new Date(CLOCK.getTime() - 2 * HOUR).toISOString()}::timestamptz,
        ${new Date(CLOCK.getTime() - HOUR).toISOString()}::timestamptz,
        ${new Date(CLOCK.getTime() - HOUR).toISOString()}::timestamptz, ${null}
      )
    `;
    await createSession(identity, kms, KEY_ARN, {
      userId,
      now: CLOCK,
      kind: "operator",
      absoluteExpiresAt: new Date(CLOCK.getTime() + 8 * HOUR),
    });
    const fam = await direct<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identity, kms, KEY_ARN, {
      operatorFamily: fam[0]!.refresh_family,
      operatorUserId: userId,
      orgId: org.orgId,
      communityId: org.scope.communityId,
      now: CLOCK,
    });
    const claimed = await claimSupportHandoff(identity, kms, KEY_ARN, {
      code: started.handoffCode,
      now: CLOCK,
    });
    if (claimed === null) {
      throw new Error("claim failed");
    }
    return claimed.accessToken;
  }

  let people = 0;
  /** A contact with one gift. Without an email address they are one to print. */
  async function donor(org: Org, options: { email?: boolean; cents?: number } = {}) {
    people += 1;
    const made = await inScope(org.scope, (tx) =>
      createPerson(tx, kms, KEY_ARN, {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: GIVEN,
        familyName: `${FAMILY}${people}`,
        email: options.email === false ? null : `d${people}@${DOMAIN}`,
        phone: null,
        actorUserId: org.owner.userId,
      }),
    );
    const gift = await plantManualGift(direct as never, org.scope, {
      campaignId: org.campaignId,
      cents: options.cents ?? CENTS,
      at: "2027-03-01T02:00:00Z",
      personId: made.personId,
    });
    return { personId: made.personId, donationId: gift.donationId };
  }

  /** A donor who is no contact, known by a sealed address. */
  async function addressDonor(org: Org) {
    people += 1;
    const sealer = createDonorSealer({ kms: () => kms, keyArn: KEY_ARN });
    const email = `typed${people}@${DOMAIN}`;
    const index = await inScope(org.scope, (tx) =>
      sealer.index(tx, { purpose: "giving.donor_email", value: email }),
    );
    const gift = await plantManualGift(direct as never, org.scope, {
      campaignId: org.campaignId,
      cents: CENTS,
      at: "2027-03-01T02:00:00Z",
      // Replaced below: the address is sealed to the gift's own id.
      donorEmail: new Uint8Array([0]),
      emailBidx: index,
    });
    const bytes = await inScope(org.scope, (tx) =>
      sealer.seal(tx, {
        label: "giving.donations.donor_email",
        rowId: gift.donationId,
        value: email,
      }),
    );
    await direct`update app.donations set donor_email = ${bytes} where id = ${gift.donationId}`;
    return gift;
  }

  const body = (org: Org, route: string, over: Record<string, unknown> = {}) => ({
    communitySlug: org.slug,
    ...(route === LIST || route === STOP ? {} : { financialYear: YEAR }),
    ...(route === START ? { includeChanged: false } : {}),
    ...(route === SETTLE ? { personId: newId(), action: "mark_sent" } : {}),
    ...over,
  });

  async function call(org: Org, route: string, token: string, over: Record<string, unknown> = {}) {
    const answer = await post(route, body(org, route, over), token);
    if (answer.status !== 200) {
      refusals.push(answer.text);
    }
    return answer;
  }

  async function list(org: Org, over: Record<string, unknown> = {}) {
    const answer = await call(org, LIST, org.owner.accessToken, over);
    expect(answer.status, answer.text).toBe(200);
    return givingStatementsListResponse.parse(json(answer));
  }

  async function audit(org: Org, action: string) {
    return direct<{ actor_kind: string; actor_id: string; target_ids: string[] }[]>`
      select actor_kind, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${org.orgId}::uuid and action = ${action}
      order by seq
    `;
  }

  const runCount = async (org: Org) =>
    (
      await direct`select 1 from app.giving_statement_runs
        where community_id = ${org.scope.communityId}`
    ).length;

  /** A statement as a run would have left it. */
  async function planted(org: Org, personId: string, status: "failed" | "unsure" | "sent") {
    await direct`delete from app.giving_statements
      where community_id = ${org.scope.communityId} and person_id = ${personId}`;
    await direct`
      insert into app.giving_statements
        (org_id, community_id, id, financial_year, person_id, status, status_at, total_cents)
      values (${org.orgId}, ${org.scope.communityId}, ${newId()}, ${YEAR}, ${personId}, ${status},
        ${CLOCK.toISOString()}, ${status === "failed" ? null : CENTS})`;
  }

  async function statuses(route: (typeof ROUTES)[number][], org: Org, token: string) {
    const found: number[] = [];
    for (const each of route) {
      found.push((await call(org, each, token)).status);
    }
    return found;
  }

  it("needs both giving.manage and people.view on every route", async () => {
    const org = await newOrg("perms");
    await donor(org);
    const refused = [
      await holder(org, "gst_people", { permissions: ["people.view"] }),
      await holder(org, "gst_manage", { permissions: ["giving.manage"] }),
      await holder(org, "gst_view", { permissions: ["people.view", "giving.view"] }),
      await holder(org, "gst_finance", { builtIn: "finance" }),
    ];
    for (const session of refused) {
      expect(await statuses([...ROUTES], org, session.accessToken)).toEqual([
        403, 403, 403, 403, 403,
      ]);
    }
    expect(await runCount(org)).toBe(0);
    expect((await audit(org, "giving.permission.denied")).length).toBe(20);

    const allowed = [
      await holder(org, "gst_both", { permissions: ["people.view", "giving.manage"] }),
      await holder(org, "gst_admin", { builtIn: "community_admin" }),
      org.owner,
    ];
    for (const session of allowed) {
      // Nothing of that contact's is uncertain, so settling is refused for what it is.
      expect(await statuses([...ROUTES], org, session.accessToken)).toEqual([
        200, 200, 200, 200, 409,
      ]);
    }
  });

  it("refuses the signed out and a real support session, which is an admin session", async () => {
    const org = await newOrg("support");
    await donor(org);
    const token = await supportToken(org);
    for (const route of ROUTES) {
      for (const with_ of [undefined, token]) {
        const answer = await post(route, body(org, route), with_);
        expect([answer.status, answer.text], route).toEqual([401, ""]);
      }
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${route}`), route).toBe(false);
    }
    expect(await runCount(org)).toBe(0);
  });

  it("shows and touches nothing of another community's", async () => {
    const mine = await newOrg("mine");
    const other = await newOrg("other");
    const own = await donor(mine);
    const theirs = await donor(other);
    const theirPrint = await donor(other, { email: false });
    await call(other, START, other.owner.accessToken);
    const token = mine.owner.accessToken;

    for (const route of ROUTES) {
      expect((await call(other, route, token)).status, route).toBe(403);
    }
    const listed = await list(mine);
    expect(listed.donors.map((d) => d.key)).toEqual([own.personId]);
    expect(listed.run).toBeNull();
    const printed = await call(mine, PRINT, token);
    expect(json(printed)).toEqual({ statements: [], nextCursor: null });
    expect(printed.text).not.toContain(theirPrint.personId);
    expect(json(await call(mine, STOP, token))).toEqual({ stopped: false });
    expect((await list(other)).run?.endedAt).toBeNull();

    await planted(other, theirs.personId, "unsure");
    const contact = await call(mine, SETTLE, token, { personId: theirs.personId });
    expect(outcomeOf(contact)).toEqual([409, { error: "statement_changed" }]);
    const gift = await call(mine, SETTLE, token, {
      personId: undefined,
      donationId: theirs.donationId,
    });
    expect(outcomeOf(gift)).toEqual([404, ""]);
    const [row] = await direct<{ status: string }[]>`
      select status from app.giving_statements where person_id = ${theirs.personId}`;
    expect(row?.status).toBe("unsure");
  });

  it("takes strict bodies only, from the API host", async () => {
    const org = await newOrg("strict");
    const token = org.owner.accessToken;
    const bad: [string, Record<string, unknown>][] = [
      ...ROUTES.map((route): [string, Record<string, unknown>] => [route, { extra: 1 }]),
      ...[LIST, PRINT, START, SETTLE].flatMap((route) =>
        ["2027", 1999, 2027.5].map((year): [string, Record<string, unknown>] => [
          route,
          { financialYear: year },
        ]),
      ),
      [PRINT, { financialYear: undefined }],
      [START, { includeChanged: undefined }],
      [SETTLE, { personId: undefined }],
      [SETTLE, { donationId: newId() }],
      [SETTLE, { action: "send" }],
      [LIST, { state: "gone" }],
      [LIST, { cursor: "x".repeat(101) }],
    ];
    await donor(org, { email: false });
    for (const [route, over] of bad) {
      const answer = await call(org, route, token, over);
      expect([answer.status, answer.text], `${route} ${JSON.stringify(over)}`).toEqual([400, ""]);
    }
    for (const route of [LIST, PRINT]) {
      for (const cursor of ["nonsense", "1_not-a-cursor", `${newId()}`]) {
        const answer = await call(org, route, token, { cursor });
        expect([answer.status, answer.text], `${route} ${cursor}`).toEqual([400, ""]);
      }
    }
    for (const route of ROUTES) {
      const host = { "x-community-hub-hostname": "au.ops.example.test" };
      expect((await post(route, body(org, route), token, host)).status, route).toBe(404);
      const type = { "content-type": "text/plain" };
      expect((await post(route, body(org, route), token, type)).status, route).toBe(415);
      const large = body(org, route, { pad: "x".repeat(5000) });
      expect((await post(route, large, token)).status, route).toBe(400);
    }
    expect(await runCount(org)).toBe(0);
  });

  it("reads and prints in a read-only or suspended community, and changes nothing there", async () => {
    const org = await newOrg("states");
    await donor(org);
    const token = org.owner.accessToken;
    const billing = (status: string) => platform`
      update platform.billing_accounts set stripe_status = ${status}
      where organisation_id = ${org.orgId}::uuid`;

    await billing("canceled");
    expect(await statuses([...ROUTES], org, token)).toEqual([200, 200, 402, 402, 402]);
    await billing("active");
    await direct`update platform.communities
      set suspended_at = now(), suspended_reason = 'other' where id = ${org.scope.communityId}`;
    expect(await statuses([...ROUTES], org, token)).toEqual([200, 200, 423, 423, 423]);
    await direct`update platform.communities
      set suspended_at = null, suspended_reason = null where id = ${org.scope.communityId}`;
    expect(await runCount(org)).toBe(0);
  });

  it("needs Giving and the contact directory", async () => {
    const org = await newOrg("plans");
    await donor(org);
    for (const keys of [["module.giving"], ["people.directory"]]) {
      await entitle(org.orgId, keys);
      expect(await statuses([...ROUTES], org, org.owner.accessToken), keys.join()).toEqual([
        403, 403, 403, 403, 403,
      ]);
    }
    // Refused before the permission, so nobody is recorded as denied.
    expect(await audit(org, "giving.permission.denied")).toEqual([]);
    expect(await runCount(org)).toBe(0);
  });

  it("refuses a year that hasn't ended", async () => {
    const org = await newOrg("unended");
    await donor(org);
    for (const route of [LIST, PRINT, START, SETTLE]) {
      const answer = await call(org, route, org.owner.accessToken, { financialYear: 2028 });
      expect(outcomeOf(answer), route).toEqual([409, { error: "year_not_ended" }]);
    }
    expect(await runCount(org)).toBe(0);
  });

  it("starts one run however often it is pressed, and stops it", async () => {
    const org = await newOrg("run");
    const token = org.owner.accessToken;
    const userId = org.owner.userId;
    expect(await list(org)).toMatchObject({ financialYear: null, years: [], run: null });
    const nobody = await call(org, START, token);
    expect(outcomeOf(nobody)).toEqual([409, { error: "nobody_to_email" }]);

    await donor(org);
    await donor(org);
    await direct`update app.giving_settings set legal_name = null
      where community_id = ${org.scope.communityId}`;
    expect((await list(org)).legalNameMissing).toBe(true);
    const unnamed = await call(org, START, token);
    expect(outcomeOf(unnamed)).toEqual([409, { error: "legal_name_required" }]);
    await direct`update app.giving_settings set legal_name = 'Synthetic Parish'
      where community_id = ${org.scope.communityId}`;

    const both = await Promise.all([call(org, START, token), call(org, START, token)]);
    const won = both.find((answer) => answer.status === 200)!;
    const lost = both.find((answer) => answer.status !== 200)!;
    expect(givingStatementsStartResponse.parse(json(won))).toEqual({ queued: 2 });
    expect(outcomeOf(lost)).toEqual([409, { error: "run_going" }]);
    const [run] = await direct<{ id: string }[]>`
      select id::text as id from app.giving_statement_runs
      where community_id = ${org.scope.communityId}`;
    expect(await audit(org, "giving.statements.started")).toEqual([
      { actor_kind: "user", actor_id: userId, target_ids: [run!.id] },
    ]);

    const going = await list(org);
    expect(going.run).toMatchObject({ endedAt: null, waiting: 2, held: false });

    const stopped = await call(org, STOP, token);
    expect(givingStatementsStopResponse.parse(json(stopped))).toEqual({ stopped: true });
    expect(json(await call(org, STOP, token))).toEqual({ stopped: false });
    expect(await audit(org, "giving.statements.stopped")).toEqual([
      { actor_kind: "user", actor_id: userId, target_ids: [run!.id] },
    ]);
    expect((await list(org)).run).toMatchObject({ endReason: "stopped", waiting: 0, held: false });
    expect(mailed).toEqual([]);
  });

  it("says when a run is held by the day's limit, and asks only while one goes", async () => {
    const org = await newOrg("held");
    await donor(org);
    brake = async () => true;
    expect((await list(org)).run).toBeNull();
    expect(brakeAsked).toBe(0);
    await call(org, START, org.owner.accessToken);
    expect((await list(org)).run?.held).toBe(true);
    brake = async () => false;
    expect((await list(org)).run?.held).toBe(false);
    brake = async () => {
      throw new Error("synthetic: the quota can't be read");
    };
    expect((await list(org)).run?.held).toBe(false);
    expect(brakeAsked).toBe(3);
    await call(org, STOP, org.owner.accessToken);
    await list(org);
    expect(brakeAsked).toBe(3);
  });

  it("refuses to start or send where statement mail isn't set up", async () => {
    const org = await newOrg("nomail");
    const a = await donor(org);
    const token = org.owner.accessToken;
    mailConfigured = false;
    const provider = [502, { error: "provider_unavailable" }];
    expect(outcomeOf(await call(org, START, token))).toEqual(provider);
    expect(await runCount(org)).toBe(0);
    for (const [status, action] of [
      ["failed", "try_again"],
      ["unsure", "send_again"],
    ] as const) {
      await planted(org, a.personId, status);
      const answer = await call(org, SETTLE, token, { personId: a.personId, action });
      expect(outcomeOf(answer), action).toEqual(provider);
    }
    // Marking sends nothing.
    await planted(org, a.personId, "unsure");
    const marked = await call(org, SETTLE, token, { personId: a.personId });
    expect(outcomeOf(marked)).toEqual([200, { outcome: "sent" }]);
    expect(mailed).toEqual([]);
  });

  it("settles by state, and records who", async () => {
    const org = await newOrg("settle");
    const token = org.owner.accessToken;
    const userId = org.owner.userId;
    const a = await donor(org);
    const typed = await addressDonor(org);
    const settle = (action: string, over: Record<string, unknown> = {}) =>
      call(org, SETTLE, token, { personId: a.personId, action, ...over });
    const changed = [409, { error: "statement_changed" }];
    const actions = ["try_again", "send_again", "mark_sent"];

    for (const action of actions) {
      expect(outcomeOf(await settle(action)), `none ${action}`).toEqual(changed);
    }
    await planted(org, a.personId, "sent");
    for (const action of actions) {
      expect(outcomeOf(await settle(action)), `sent ${action}`).toEqual(changed);
    }

    const before = mailed.length;
    await planted(org, a.personId, "failed");
    expect(outcomeOf(await settle("send_again"))).toEqual(changed);
    expect(outcomeOf(await settle("mark_sent"))).toEqual(changed);
    const tried = await settle("try_again");
    expect(givingStatementsSettleResponse.parse(json(tried))).toEqual({ outcome: "sent" });

    await planted(org, a.personId, "unsure");
    expect(outcomeOf(await settle("try_again"))).toEqual(changed);
    expect(outcomeOf(await settle("send_again"))).toEqual([200, { outcome: "sent" }]);
    await planted(org, a.personId, "unsure");
    expect(outcomeOf(await settle("mark_sent"))).toEqual([200, { outcome: "sent" }]);
    expect(mailed.length).toBe(before + 2);

    const sentRows = await audit(org, "giving.statement.sent");
    const byStaff = { actor_kind: "user", actor_id: userId, target_ids: [a.personId] };
    expect(sentRows).toEqual([byStaff, byStaff]);
    expect(await audit(org, "giving.statements.marked_sent")).toEqual([byStaff]);

    // A refusal and no answer are outcomes, and neither is recorded as sent.
    for (const [result, outcome] of [
      ["refused", "failed"],
      ["unsure", "unsure"],
    ] as const) {
      mailAnswer = result;
      await planted(org, a.personId, "unsure");
      expect(outcomeOf(await settle("send_again"))).toEqual([200, { outcome }]);
    }
    expect(await audit(org, "giving.statement.sent")).toHaveLength(2);

    await planted(org, a.personId, "unsure");
    await direct`update app.giving_statements set status = 'sending', status_at = ${now()}
      where person_id = ${a.personId}`;
    expect(outcomeOf(await settle("mark_sent"))).toEqual([409, { error: "statement_queued" }]);

    const missing = await settle("mark_sent", { personId: undefined, donationId: newId() });
    expect(outcomeOf(missing)).toEqual([404, ""]);
    const address = await settle("mark_sent", {
      personId: undefined,
      donationId: typed.donationId,
    });
    expect(outcomeOf(address)).toEqual(changed);
  });

  it("lists every donor across pages, and records each time who was shown", async () => {
    const org = await newOrg("pages");
    const keys: string[] = [];
    for (let i = 0; i < 53; i += 1) {
      keys.push((await addressDonor(org)).donationId);
    }
    const first = await list(org);
    expect(first).toMatchObject({ financialYear: YEAR, years: [YEAR] });
    expect(first.counts.states.to_email).toBe(53);
    expect(first.donors).toHaveLength(50);
    const second = await list(org, { cursor: first.nextCursor! });
    expect(second.nextCursor).toBeNull();
    const seen = [...first.donors, ...second.donors];
    expect(seen.map((d) => d.key).sort()).toEqual([...keys].sort());
    expect(seen.every((d) => d.personId === null && d.donationId === d.key)).toBe(true);
    expect((await audit(org, "giving.statements.listed")).map((row) => row.target_ids)).toEqual(
      [first, second].map((page) => page.donors.map((d) => d.key)),
    );
    expect((await list(org, { state: "sent" })).donors).toEqual([]);
    // A cursor from another community only says where to start in this one's own list.
    const other = await newOrg("pages2");
    const mine = await list(other, { cursor: first.nextCursor! });
    expect(mine.donors).toEqual([]);
  });

  it("reads a run's progress without the donors, and records nothing", async () => {
    const org = await newOrg("progress");
    await addressDonor(org);
    await call(org, START, org.owner.accessToken);
    const read = await list(org, { progressOnly: true });
    expect(read).toMatchObject({ financialYear: YEAR, donors: [], nextCursor: null });
    expect(read.run).toMatchObject({ waiting: 1 });
    expect(read.counts.states.waiting).toBe(1);
    expect(await audit(org, "giving.statements.listed")).toEqual([]);
    await call(org, STOP, org.owner.accessToken);
  });

  it("prints what the single statement of each donor says, 50 at a time", async () => {
    const org = await newOrg("print");
    const token = org.owner.accessToken;
    const ids: string[] = [];
    for (let i = 0; i < 52; i += 1) {
      ids.push((await donor(org, { email: false, cents: CENTS + i })).personId);
    }
    await donor(org);
    const page = async (cursor?: string) => {
      const answer = await call(org, PRINT, token, cursor === undefined ? {} : { cursor });
      expect(answer.status, answer.text).toBe(200);
      return givingStatementsPrintResponse.parse(json(answer));
    };
    const first = await page();
    const second = await page(first.nextCursor!);
    expect(first.statements).toHaveLength(50);
    expect(second.nextCursor).toBeNull();
    const printed = [...first.statements, ...second.statements];
    expect(printed.map((s) => s.key).sort()).toEqual([...ids].sort());
    // In the list's order.
    const listed = await list(org, { state: "to_print" });
    expect(first.statements.map((s) => s.key)).toEqual(listed.donors.map((d) => d.key));
    for (const made of printed) {
      const answer = await post(
        "/v1/giving/statement/read",
        { communitySlug: org.slug, personId: made.key, financialYear: YEAR },
        token,
      );
      const single = givingStatementResponse.parse(json(answer));
      expect({ subject: made.subject, text: made.text }).toEqual({
        subject: single.subject,
        text: single.text,
      });
    }
    expect((await audit(org, "giving.statements.printed")).map((row) => row.target_ids)).toEqual(
      [first, second].map((p) => p.statements.map((s) => s.key)),
    );
    const [rows] = await direct<{ n: number }[]>`
      select count(*)::int as n from app.giving_statements
      where community_id = ${org.scope.communityId}`;
    expect(rows?.n).toBe(0);

    gone = first.statements[3]!.key;
    const without = await page();
    expect(without.statements).toHaveLength(49);
    expect(without.statements.map((s) => s.key)).not.toContain(gone);
  });

  it("puts no name, address, subject or amount in a log, an audit row or a refusal", async () => {
    // After every test above: their logs, audit rows and refusals.
    const rows = await direct`
      select action, purpose, actor_kind, target_ids::text[] as target_ids
      from app.audit_events where action like 'giving.%'`;
    const ids = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
    const audited = JSON.stringify(rows).replace(ids, "");
    const logged = JSON.stringify(capturedLogs);
    const refused = refusals.join("\n");
    expect(rows.length).toBeGreaterThan(20);
    expect(logged).toContain(PRINT);
    expect(refused).toContain("statement_changed");
    for (const sentinel of SENTINELS) {
      for (const [where, text] of [
        ["audit", audited],
        ["log", logged],
        ["refusal", refused],
      ]) {
        expect(text?.toLowerCase(), `${where}: ${sentinel}`).not.toContain(sentinel.toLowerCase());
      }
    }
  });
});
