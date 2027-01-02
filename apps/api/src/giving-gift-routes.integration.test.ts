// Gifts added by hand, donors as contacts and the yearly statement, over HTTP (spec
// 2026-12-31-gifts-by-hand). Synthetic data only.
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  givingContactResponse,
  givingDonationDetail,
  givingDonationsAddResponse,
  givingDonationsLinkResponse,
  givingDonationsListResponse,
  givingDonationsReceiptPrintResponse,
  givingStatementResponse,
  givingStatementSendResponse,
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
import {
  createCampaignRepository,
  createDonationsRepository,
  createFinanceRepository,
  createGiftLinksRepository,
  createManualGiftsRepository,
  createReceiptsRepository,
  createStatementsRepository,
  type ReceiptMail,
  type StatementMailResult,
} from "@community-hub/giving";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  startSupportSession,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { givingJarProvider } from "@community-hub/payments";
import { createPerson, readMailableAddress } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { givingDonationRoutes, type GivingDonationPorts } from "./giving-donation-routes.js";
import { createDonorSealer } from "./giving-donor-sealer.js";
import { createGiftContacts } from "./giving-gift-contacts.js";
import { givingGiftRoutes, type GivingGiftPorts } from "./giving-gift-routes.js";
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
const PORT = 18577;
const REQUEST_ID = "99999999-9999-4999-8999-999999999999";
const BASE = "/v1/giving/donations";
const CONTACT = "/v1/giving/contact";
const READ = "/v1/giving/statement/read";
const SEND = "/v1/giving/statement/send";
const ROUTES = [
  `${BASE}/add`,
  `${BASE}/link`,
  `${BASE}/receipt-print`,
  CONTACT,
  READ,
  SEND,
] as const;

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

type Answer = { status: number; text: string; headers: Headers };

async function post(pathName: string, body: unknown, token?: string): Promise<Answer> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
  });
  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

const CLOCK = new Date("2026-12-14T02:00:00Z");
const HOUR = 3_600_000;

// Synthetic sentinels, split so no scanner matches them.
const GIVEN = "Sentinelgiven";
const FAMILY = "Sentinelfamily";
const CONTACT_NAME = `${GIVEN} ${FAMILY}`;
const CONTACT_EMAIL = "sentinel.contact" + "@example.test";
const TYPED_NAME = "Sentinel " + "Typedname";
const TYPED_EMAIL = "sentinel.typed" + "@example.test";
const NOTE = "Sentinelnote 4471";
const SENTINELS = [GIVEN, FAMILY, CONTACT_EMAIL, TYPED_NAME, TYPED_EMAIL, NOTE];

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

describe("giving gift routes real-database integration", { timeout: 240_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];
  const capturedLogs: unknown[] = [];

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

  const sent: { to: string; text: string }[] = [];
  let statementAnswer: StatementMailResult = "sent";
  const mail: ReceiptMail = {
    async send(message) {
      sent.push(message);
    },
  };
  /** No route here may reach a payment provider. */
  const providerCalls: string[] = [];
  const provider = givingJarProvider({
    credentials: async () => ({
      baseUrl: "https://givingjar.example.test",
      apiKey: "gj_test_synthetickey",
    }),
    fetch: async (input) => {
      providerCalls.push(String(input));
      throw new Error("synthetic: no provider call is expected");
    },
  });

  function portsFor(sql: unknown): GivingDonationPorts & GivingGiftPorts {
    const sealer = createDonorSealer({ kms: () => kms, keyArn: KEY_ARN });
    const contacts = createGiftContacts({ kms: () => kms, keyArn: KEY_ARN });
    const receipts = createReceiptsRepository({
      sql: sql as typeof app,
      now,
      sealer,
      mail,
      defaultWording: async () => null,
    });
    const deps = { sql: sql as typeof app, sealer, contacts };
    return {
      donations: createDonationsRepository({
        sql: sql as typeof app,
        now,
        sealer,
        provider,
        receipts,
      }),
      finance: createFinanceRepository({ sql: sql as typeof app, sealer }),
      receipts,
      gifts: createManualGiftsRepository({ ...deps, now }),
      links: createGiftLinksRepository(deps),
      statements: createStatementsRepository({
        ...deps,
        now,
        mail: {
          send: async (message) => {
            await mail.send(message);
            return statementAnswer;
          },
        },
        mailable: (tx, personId) => readMailableAddress(tx, kms, KEY_ARN, { personId }),
      }),
    };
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
      routes: [...givingDonationRoutes(deps()), ...givingGiftRoutes(deps())],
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

  async function newOrg(label: string, options: { entitled: boolean }) {
    const orgId = newId();
    const communityId = newId();
    const tag = orgId.slice(-12);
    const slug = `gvg-${label}-${tag}`;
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
    const planKey = `synth_gift_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: options.entitled ? [{ key: "module.giving", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, 'active')
    `;
    const scope: Scope = { orgId, communityId };
    const accountId = `acct_synth${tag}`;
    await direct`
      insert into app.giving_settings (
        org_id, community_id, provider_account_id, account_status, legal_name, use_default_wording
      ) values (${orgId}::uuid, ${communityId}::uuid, ${accountId}, 'ready', 'Synthetic Parish', true)
    `;
    const owner = await signIn(`gvg-owner-${label}-${tag}@example.test`);
    await inScope(scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: owner.userId, actorUserId: owner.userId }),
    );
    const campaign = await withRequest({ requestId: REQUEST_ID }, () =>
      createCampaignRepository({ sql: app, now }).create(
        scope,
        {
          title: "Roof appeal",
          description: "Synthetic appeal",
          status: "active",
          goalCents: null,
          startDate: null,
          endDate: null,
          presetAmountsCents: [2500, 5000],
          allowRecurring: true,
          showGoal: false,
          showRaised: false,
          splits: [],
        },
        { userId: owner.userId },
      ),
    );
    return { orgId, tag, slug, scope, accountId, owner, campaignId: campaign.id };
  }

  type Org = Awaited<ReturnType<typeof newOrg>>;

  async function holder(org: Org, key: string, permissions: string[]): Promise<Session> {
    const session = await signIn(`gvg-${key}-${org.tag}@example.test`);
    await inScope(org.scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Giving donation routes test role",
        permissions,
        actorUserId: org.owner.userId,
      });
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey: null,
        customRoleId: role.customRoleId,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  async function supportToken(org: Org): Promise<string> {
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, {
      email: `op-gvg-${newId().slice(-8)}@ops.example.test`,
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

  async function adult(org: Org, email: string | null = CONTACT_EMAIL): Promise<string> {
    const made = await inScope(org.scope, (tx) =>
      createPerson(tx, kms, KEY_ARN, {
        now: CLOCK,
        declaredAdult: true,
        householdId: null,
        dateOfBirth: null,
        givenName: GIVEN,
        familyName: FAMILY,
        email,
        phone: null,
        actorUserId: org.owner.userId,
      }),
    );
    return made.personId;
  }

  let amount = 1000;
  function addBody(org: Org, over: Record<string, unknown> = {}) {
    amount += 100;
    return {
      communitySlug: org.slug,
      id: newId(),
      campaignId: org.campaignId,
      amountCents: amount,
      method: "cash",
      receivedOn: "2026-12-01",
      donor: { kind: "other", name: TYPED_NAME, email: TYPED_EMAIL },
      anonymous: false,
      note: NOTE,
      emailReceipt: false,
      confirmDuplicate: false,
      ...over,
    };
  }

  async function add(org: Org, over: Record<string, unknown> = {}, token?: string) {
    const answer = await post(`${BASE}/add`, addBody(org, over), token ?? org.owner.accessToken);
    expect(answer.status, answer.text).toBe(200);
    return givingDonationsAddResponse.parse(json(answer));
  }

  async function view(org: Org, id: string, token: string) {
    const answer = await post(`${BASE}/get`, { communitySlug: org.slug, id }, token);
    expect(answer.status, answer.text).toBe(200);
    return givingDonationDetail.parse(json(answer));
  }

  async function auditRows(orgId: string, action: string) {
    return direct<{ actor_id: string; target_ids: string[] }[]>`
      select actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${orgId}::uuid and action = ${action}
      order by seq
    `;
  }

  /** One valid body for each of the six routes, against a world's contact and gifts. */
  function bodies(org: Org, ids: { personId: string; linked: string; typed: string }) {
    const communitySlug = org.slug;
    return {
      [`${BASE}/add`]: addBody(org),
      [`${BASE}/link`]: { communitySlug, id: ids.typed, personId: ids.personId },
      [`${BASE}/receipt-print`]: { communitySlug, id: ids.typed },
      [CONTACT]: { communitySlug, personId: ids.personId },
      [READ]: { communitySlug, personId: ids.personId },
      [SEND]: { communitySlug, personId: ids.personId, financialYear: 2027 },
    } as Record<(typeof ROUTES)[number], Record<string, unknown>>;
  }

  async function ready(label: string) {
    const org = await newOrg(label, { entitled: true });
    const personId = await adult(org);
    const linked = (await add(org, { donor: { kind: "contact", personId } })).donationId;
    const typed = (await add(org)).donationId;
    return { org, ids: { personId, linked, typed } };
  }

  it("adds a gift for a contact, links, prints, reads and sends, with ids only in the audit", async () => {
    const org = await newOrg("happy", { entitled: true });
    const personId = await adult(org);
    const token = org.owner.accessToken;
    const userId = org.owner.userId;
    const before = sent.length;

    const body = addBody(org, { donor: { kind: "contact", personId }, emailReceipt: true });
    const first = await post(`${BASE}/add`, body, token);
    expect(first.status, first.text).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const made = givingDonationsAddResponse.parse(json(first));
    expect(made).toMatchObject({
      donationId: body.id,
      receipt: { number: "R-1", status: "sent" },
      legalNameMissing: false,
      repeated: false,
    });
    expect(sent.slice(before).map((message) => message.to)).toEqual([CONTACT_EMAIL]);

    const again = await post(`${BASE}/add`, body, token);
    expect(givingDonationsAddResponse.parse(json(again))).toMatchObject({
      donationId: body.id,
      receipt: { number: "R-1", status: "sent" },
      repeated: true,
    });
    expect(sent.length).toBe(before + 1);

    const other = await post(`${BASE}/add`, { ...body, amountCents: 99_900 }, token);
    expect([other.status, json(other)]).toEqual([409, { error: "id_conflict" }]);
    const twin = await post(`${BASE}/add`, { ...body, id: newId() }, token);
    expect([twin.status, json(twin)]).toEqual([409, { error: "likely_duplicate" }]);
    const early = await post(`${BASE}/add`, addBody(org, { receivedOn: "2027-06-01" }), token);
    expect([early.status, json(early)]).toEqual([409, { error: "date_out_of_range" }]);

    const typed = (
      await add(org, { donor: { kind: "other", name: TYPED_NAME, email: CONTACT_EMAIL } })
    ).donationId;
    const unlinked = await view(org, typed, token);
    expect(unlinked.note).toBe(NOTE);
    expect(unlinked.contact).toBeNull();
    expect(unlinked.sameEmail).toEqual({ count: 0, names: [] });

    const linked = await post(
      `${BASE}/link`,
      { communitySlug: org.slug, id: typed, personId, includeSameEmail: true },
      token,
    );
    expect(linked.status, linked.text).toBe(200);
    expect(givingDonationsLinkResponse.parse(json(linked))).toEqual({ linked: 1, more: false });
    expect((await view(org, typed, token)).contact).toEqual({ personId, name: CONTACT_NAME });

    const print = await post(
      `${BASE}/receipt-print`,
      { communitySlug: org.slug, id: typed },
      token,
    );
    expect(print.status, print.text).toBe(200);
    expect(print.headers.get("cache-control")).toBe("private, no-store");
    expect(givingDonationsReceiptPrintResponse.parse(json(print)).text).toContain(TYPED_NAME);

    const history = await post(CONTACT, { communitySlug: org.slug, personId }, token);
    expect(history.status, history.text).toBe(200);
    expect(history.headers.get("cache-control")).toBe("private, no-store");
    const giving = givingContactResponse.parse(json(history));
    expect(giving.gifts.map((gift) => gift.id).sort()).toEqual([made.donationId, typed].sort());
    expect(giving.gifts[0]?.status).toBe("paid");

    const read = await post(READ, { communitySlug: org.slug, personId }, token);
    expect(read.status, read.text).toBe(200);
    expect(read.headers.get("cache-control")).toBe("private, no-store");
    const statement = givingStatementResponse.parse(json(read));
    expect(statement.email).toBe(CONTACT_EMAIL);
    expect(statement.lines).toHaveLength(2);

    const count = sent.length;
    const send = await post(
      SEND,
      { communitySlug: org.slug, personId, financialYear: 2027 },
      token,
    );
    expect(send.status, send.text).toBe(200);
    expect(givingStatementSendResponse.parse(json(send))).toEqual({ outcome: "sent" });
    expect(sent.slice(count).map((message) => message.to)).toEqual([CONTACT_EMAIL]);

    const empty = await post(
      SEND,
      { communitySlug: org.slug, personId, financialYear: 2020 },
      token,
    );
    expect([empty.status, json(empty)]).toEqual([409, { error: "no_gifts" }]);

    const removed = await post(
      `${BASE}/link`,
      { communitySlug: org.slug, id: typed, personId: null },
      token,
    );
    expect(removed.status, removed.text).toBe(200);
    expect((await view(org, typed, token)).contact).toBeNull();

    const added = await auditRows(org.orgId, "giving.donation.added");
    expect(added).toHaveLength(2);
    expect(added[0]?.actor_id).toBe(userId);
    expect(added[0]?.target_ids).toContain(made.donationId);
    expect(added[0]?.target_ids).toContain(personId);
    for (const [action, ids] of [
      ["giving.donation.linked", [typed, personId]],
      ["giving.donation.unlinked", [typed, personId]],
      ["giving.receipt.printed", [typed]],
      ["giving.contact.read", [personId]],
      ["giving.statement.read", [personId]],
      ["giving.statement.sent", [personId]],
    ] as const) {
      const rows = await auditRows(org.orgId, action);
      expect(rows.length, action).toBe(1);
      expect(rows[0]?.actor_id, action).toBe(userId);
      expect(rows[0]?.target_ids, action).toEqual(expect.arrayContaining([...ids]));
    }
    const everything = JSON.stringify(
      await direct`select * from app.audit_events where org_id = ${org.orgId}::uuid`,
    );
    const logged = JSON.stringify(capturedLogs);
    for (const sentinel of SENTINELS) {
      expect(everything).not.toContain(sentinel);
      expect(logged).not.toContain(sentinel);
    }
    expect(logged).not.toContain(personId);
    expect(logged).toContain(`${BASE}/add`);
    expect(providerCalls).toEqual([]);
  });

  it("takes giving.view to print, giving.manage to add, link and state, and people.view for a contact", async () => {
    const { org, ids } = await ready("perms");
    const viewer = await holder(org, "gvg_viewer", ["people.view", "giving.view"]);
    const onlyPeople = await holder(org, "gvg_people", ["people.view"]);
    const onlyManage = await holder(org, "gvg_manage", ["giving.manage"]);
    const manager = await holder(org, "gvg_manager", [
      "people.view",
      "giving.view",
      "giving.manage",
    ]);
    const statuses = async (token: string) => {
      const all = bodies(org, ids);
      const found: Record<string, number> = {};
      for (const route of ROUTES) {
        found[route] = (await post(route, all[route], token)).status;
      }
      return found;
    };
    const table = (values: number[]) =>
      Object.fromEntries(ROUTES.map((route, i) => [route, values[i]]));

    expect(await statuses(onlyPeople.accessToken)).toEqual(table([403, 403, 403, 403, 403, 403]));
    // giving.manage does not include giving.view: printing and a contact's giving are reads.
    expect(await statuses(onlyManage.accessToken)).toEqual(table([200, 403, 403, 403, 403, 403]));
    expect(await statuses(viewer.accessToken)).toEqual(table([403, 403, 200, 200, 403, 403]));
    expect(await statuses(manager.accessToken)).toEqual(table([200, 200, 200, 200, 200, 200]));
    for (const route of ROUTES) {
      expect((await post(route, bodies(org, ids)[route])).status, route).toBe(401);
    }
  });

  it("never gives a caller without people.view, as the Finance role, a contact's name or id", async () => {
    const { org, ids } = await ready("finance");
    const finance = await holder(org, "gvg_finance", ["giving.view", "giving.manage"]);
    const token = finance.accessToken;
    const communitySlug = org.slug;
    const before = sent.length;

    const detail = await post(`${BASE}/get`, { communitySlug, id: ids.linked }, token);
    expect(detail.status, detail.text).toBe(200);
    const parsed = json<Record<string, unknown>>(detail);
    expect(parsed).not.toHaveProperty("contact");
    expect(parsed).not.toHaveProperty("sameEmail");
    // The gift's own copy of the donor's name stays, as for any donor. The contact's id never does.
    expect(detail.text).not.toContain(ids.personId);
    const list = await post(`${BASE}/list`, { communitySlug }, token);
    givingDonationsListResponse.parse(json(list));
    expect(list.text).not.toContain(ids.personId);

    // Typing a name works; choosing a contact does not.
    await add(org, {}, token);
    for (const [route, body] of [
      [`${BASE}/add`, addBody(org, { donor: { kind: "contact", personId: ids.personId } })],
      [`${BASE}/link`, { communitySlug, id: ids.typed, personId: ids.personId }],
      [`${BASE}/link`, { communitySlug, id: ids.linked, personId: null }],
      [CONTACT, { communitySlug, personId: ids.personId }],
      [READ, { communitySlug, personId: ids.personId }],
      [READ, { communitySlug, donationId: ids.linked }],
      [SEND, { communitySlug, personId: ids.personId, financialYear: 2027 }],
      [SEND, { communitySlug, donationId: ids.linked, financialYear: 2027 }],
    ] as const) {
      const answer = await post(route, body, token);
      expect(answer.status, route).toBe(403);
      expect(answer.text, route).toBe("");
    }
    expect(sent.length).toBe(before);
    expect(await auditRows(org.orgId, "giving.donation.linked")).toEqual([]);

    // By address, for a gift linked to nobody, a treasurer can make and send it.
    const read = await post(READ, { communitySlug, donationId: ids.typed }, token);
    expect(read.status, read.text).toBe(200);
    expect(givingStatementResponse.parse(json(read)).email).toBe(TYPED_EMAIL);
    expect(read.text).not.toContain(ids.personId);
    expect(read.text).not.toContain(GIVEN);
    const send = await post(
      SEND,
      { communitySlug, donationId: ids.typed, financialYear: 2027 },
      token,
    );
    expect(send.status, send.text).toBe(200);
    expect(sent.slice(before).map((message) => message.to)).toEqual([TYPED_EMAIL]);
    expect((await auditRows(org.orgId, "giving.statement.sent"))[0]?.target_ids).toEqual([
      ids.typed,
    ]);
  });

  it("refuses a real support session on all six routes", async () => {
    const { org, ids } = await ready("support");
    const token = await supportToken(org);
    const all = bodies(org, ids);
    const before = sent.length;
    for (const route of ROUTES) {
      const answer = await post(route, all[route], token);
      expect(answer.status, route).toBe(401);
      expect(answer.text, route).toBe("");
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${route}`), route).toBe(false);
    }
    expect(sent.length).toBe(before);
  });

  it("lets a backup-code session do these, as it may resend a receipt", async () => {
    const { org, ids } = await ready("backup");
    await direct`
      update identity.sessions set factor = 'otp_backup_code'
      where user_id = ${org.owner.userId}::uuid and kind = 'tenant' and revoked_at is null
    `;
    const all = bodies(org, ids);
    for (const route of ROUTES) {
      const answer = await post(route, all[route], org.owner.accessToken);
      expect(answer.status, `${route} ${answer.text}`).toBe(200);
    }
  });

  it("only reads and prints in a community that is read-only or suspended", async () => {
    const readOnly = await ready("readonly");
    await platform`
      update platform.billing_accounts set stripe_status = 'canceled'
      where organisation_id = ${readOnly.org.orgId}::uuid
    `;
    const suspended = await ready("suspended");
    await platform`
      update platform.communities set suspended_at = now(), suspended_reason = 'other'
      where id = ${suspended.org.scope.communityId}::uuid
    `;
    for (const [{ org, ids }, refused] of [
      [readOnly, 402],
      [suspended, 423],
    ] as const) {
      const all = bodies(org, ids);
      const before = sent.length;
      for (const route of [`${BASE}/add`, `${BASE}/link`, SEND] as const) {
        const answer = await post(route, all[route], org.owner.accessToken);
        expect(answer.status, route).toBe(refused);
        expect(answer.text, route).toBe(
          refused === 402 ? "" : JSON.stringify({ error: "community_suspended" }),
        );
      }
      expect(sent.length).toBe(before);
      for (const route of [`${BASE}/receipt-print`, CONTACT, READ] as const) {
        const answer = await post(route, all[route], org.owner.accessToken);
        expect(answer.status, `${route} ${answer.text}`).toBe(200);
      }
    }
  });

  it("answers no clear word from the mail service, and refuses a donor who waits", async () => {
    const { org, ids } = await ready("unclear");
    const token = org.owner.accessToken;
    const body = { communitySlug: org.slug, personId: ids.personId, financialYear: 2027 };
    statementAnswer = "unsure";
    try {
      const unsure = await post(SEND, body, token);
      expect(givingStatementSendResponse.parse(json(unsure))).toEqual({ outcome: "unsure" });
    } finally {
      statementAnswer = "sent";
    }
    expect(await auditRows(org.orgId, "giving.statement.sent")).toEqual([]);
    await direct`update app.giving_statements set status = 'sending', status_at = ${CLOCK.toISOString()}
      where community_id = ${org.scope.communityId}::uuid`;
    const queued = await post(SEND, body, token);
    expect([queued.status, json(queued)]).toEqual([409, { error: "statement_queued" }]);
  });

  it("lists as to email exactly the contacts whose address may be read", async () => {
    const org = await newOrg("mailable", { entitled: true });
    const give = async (email: string | null) => {
      const personId = await adult(org, email);
      await add(org, { donor: { kind: "contact", personId } });
      return personId;
    };
    const active = await give("active@example.test");
    const inactive = await give("inactive@example.test");
    const none = await give(null);
    const deleted = await give("deleted@example.test");
    await direct`update app.persons set status = 'inactive' where id = ${inactive}::uuid`;
    await direct`update app.persons set deleted_at = now(), deleted_by = ${org.owner.userId}::uuid
      where id = ${deleted}::uuid`;
    const statements = createStatementsRepository({
      sql: app,
      now,
      sealer: createDonorSealer({ kms: () => kms, keyArn: KEY_ARN }),
      contacts: createGiftContacts({ kms: () => kms, keyArn: KEY_ARN }),
      mail: { send: async () => "sent" },
      mailable: (tx, personId) => readMailableAddress(tx, kms, KEY_ARN, { personId }),
    });
    const { donors } = await statements.listYearDonors(org.scope, 2027);
    const listed = new Map(donors.map((donor) => [donor.key, donor.state]));
    for (const personId of [active, inactive, none, deleted]) {
      const address = await inScope(org.scope, (tx) =>
        readMailableAddress(tx, kms, KEY_ARN, { personId }),
      );
      expect(listed.get(personId) === "to_email", personId).toBe(address !== null);
    }
    expect([listed.get(inactive), listed.get(none), listed.get(deleted)]).toEqual([
      "to_print",
      "to_print",
      undefined,
    ]);
  });

  it("refuses a body with anything more, above all an address to send to", async () => {
    const { org, ids } = await ready("strict");
    const all = bodies(org, ids);
    const before = sent.length;
    const token = org.owner.accessToken;
    for (const route of ROUTES) {
      const answer = await post(route, { ...all[route], email: TYPED_EMAIL }, token);
      expect([answer.status, answer.text], route).toEqual([400, ""]);
    }
    for (const [route, body] of [
      [
        `${BASE}/add`,
        addBody(org, { donor: { kind: "contact", personId: ids.personId, name: TYPED_NAME } }),
      ],
      [READ, { communitySlug: org.slug }],
      [READ, { communitySlug: org.slug, personId: ids.personId, donationId: ids.typed }],
      [SEND, { communitySlug: org.slug, personId: ids.personId }],
    ] as const) {
      const answer = await post(route, body, token);
      expect(answer.status, route).toBe(400);
    }
    expect(sent.length).toBe(before);
  });

  it("keeps one community's contacts and gifts from another's staff", async () => {
    const mine = await ready("mine");
    const theirs = await ready("theirs");
    const token = theirs.org.owner.accessToken;
    const communitySlug = theirs.org.slug;
    for (const [route, body, status] of [
      [CONTACT, { communitySlug, personId: mine.ids.personId }, 409],
      [READ, { communitySlug, donationId: mine.ids.typed }, 404],
      [`${BASE}/receipt-print`, { communitySlug, id: mine.ids.typed }, 404],
      [`${BASE}/link`, { communitySlug, id: mine.ids.typed, personId: null }, 404],
      [`${BASE}/link`, { communitySlug, id: theirs.ids.typed, personId: mine.ids.personId }, 409],
    ] as const) {
      const answer = await post(route, body, token);
      expect(answer.status, `${route} ${answer.text}`).toBe(status);
    }
    const foreign = await post(
      CONTACT,
      { communitySlug: mine.org.slug, personId: mine.ids.personId },
      token,
    );
    expect(foreign.status).toBe(403);
  });
});
