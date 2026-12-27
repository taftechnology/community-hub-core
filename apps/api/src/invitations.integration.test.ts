import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  bootstrapOwner,
  grantRole,
  parseInvitationToken,
  type InvitationMail,
} from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import { listUsersResponse, type ListUsersResponse } from "@community-hub/contracts/access";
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
  claimSupportHandoff,
  findOrCreateUserByEmail,
  proveInvitationCode,
  rejectingSecondFactorNotice,
  startSupportSession,
  type InvitationCodeProof,
  type OtpMail,
} from "@community-hub/identity";
import * as identity from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { createPerson } from "@community-hub/people";
import { catalogue } from "@community-hub/policy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createSession as createIdentitySession } from "../../../modules/core/identity/infrastructure/session.js";
import { accessRoutes } from "./access-routes.js";
import { authRoutes } from "./auth-routes.js";
import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { invitationRoutes } from "./invitation-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";
import { startServer } from "./server.js";
import { signInWithTotp } from "./test-support/second-factor.js";

const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
const API_HOSTNAME = "au.api.example.test";
const AUTH_HOSTNAME = "auth.au.example.test";
const ADMIN_ORIGIN = "https://admin.example.test";
const PORT = 18488;
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";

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

type Scope = { orgId: string; communityId: string };

type Community = { communityId: string; slug: string };

type Org = { organisationId: string; communities: Community[] };

type Session = { userId: string; bearer: string; email: string };

type Answer = { status: number; text: string };

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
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
      AUTH_HOSTNAME,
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
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

class MemoryMail implements OtpMail {
  last: { to: string; code: string } | undefined;

  send(input: { to: string; code: string }): Promise<void> {
    this.last = input;
    return Promise.resolve();
  }
}

class RecordingMail implements InvitationMail {
  readonly sent: { to: string; link: string }[] = [];
  // Everything the route handed to the mailer, so a test can look for what must not be in it.
  readonly inputs: string[] = [];
  fail = false;

  send(input: { to: string; communitySlug: string; link: string; expiresAt: Date }): Promise<void> {
    if (this.fail) {
      return Promise.reject(new Error("mail unavailable"));
    }
    this.sent.push({ to: input.to, link: input.link });
    this.inputs.push(JSON.stringify(input));
    return Promise.resolve();
  }
}

function tokenFrom(link: string): string {
  const marker = "#invite=";
  const at = link.lastIndexOf(marker);
  if (at < 0 || at + marker.length >= link.length) {
    throw new Error("invitation link is missing a token");
  }
  return link.slice(at + marker.length);
}

function replaceTokenId(token: string, offset: number, id: string): string {
  const encoded = token.slice(3);
  const buf = Buffer.from(encoded, "base64url");
  if (buf.length !== 80) {
    throw new Error("invitation token payload length");
  }
  const hex = id.replaceAll("-", "");
  for (let i = 0; i < 16; i += 1) {
    buf[offset + i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const next = `v1.${buf.toString("base64url")}`;
  const parsed = parseInvitationToken(next);
  if (parsed === "invalid") {
    throw new Error("tampered invitation token did not parse");
  }
  const got =
    offset === 0 ? parsed.orgId : offset === 16 ? parsed.communityId : parsed.invitationId;
  if (got !== id) {
    throw new Error("tampered invitation token kept the original id");
  }
  return next;
}

// The token with one byte of its secret changed: the three ids stay the real ones.
function flipSecretByte(token: string): string {
  const buf = Buffer.from(token.slice(3), "base64url");
  if (buf.length !== 80) {
    throw new Error("invitation token payload length");
  }
  buf[48] = buf[48]! ^ 0xff;
  return `v1.${buf.toString("base64url")}`;
}

function post(
  hostname: string,
  pathName: string,
  body: unknown,
  authorization?: string,
): Promise<Response> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": hostname,
  });
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function readAnswer(res: Response): Promise<Answer> {
  return { status: res.status, text: await res.text() };
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
}, 120_000);

describe("invitations and members-only access", () => {
  const runtime = loadRuntime();
  const identitySql = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const kms = createLocalKmsPort();
  const otpMail = new MemoryMail();
  const invitationMail = new RecordingMail();
  const logLines: string[] = [];
  const secrets: string[] = [];
  const extraScopes: Scope[] = [];
  let server: Server;
  let tenantSeq = 0;
  const originalConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };

  const fault = { mode: "off" as "off" | "rollback" | "after_commit", identitySeen: false };

  afterEach(() => {
    fault.mode = "off";
    fault.identitySeen = false;
  });

  const appProxy: typeof app = new Proxy(app, {
    get(target, prop, receiver) {
      if (prop === "begin") {
        return (...args: [unknown, unknown?]) => {
          const fn = (typeof args[0] === "function" ? args[0] : args[1]) as (
            tx: unknown,
          ) => Promise<unknown>;
          const wrapped = async (tx: unknown) => {
            fault.identitySeen = false;
            const res = await fn(tx);
            if (fault.mode === "rollback" && fault.identitySeen) {
              fault.mode = "off";
              throw new Error("injected rollback");
            }
            return res;
          };
          if (typeof args[0] === "function") {
            return target.begin(wrapped);
          }
          return Reflect.apply(target.begin, target, [args[0], wrapped]);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      fault.identitySeen = true;
      return run(identitySql as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    fault.identitySeen = false;
    const result = await run(appProxy as never);
    if (fault.mode === "after_commit" && fault.identitySeen) {
      fault.mode = "off";
      throw new Error("injected lost acknowledgement");
    }
    return result;
  };

  function capture(args: unknown[]): void {
    logLines.push(
      args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "),
    );
  }

  function routeLog(message: string, fields: Record<string, unknown>): void {
    logLines.push(JSON.stringify({ message, ...fields }));
  }

  function remember(value: string): string {
    secrets.push(value);
    return value;
  }

  function uniqueSlug(prefix: string): string {
    tenantSeq += 1;
    const rand = newId().replace(/-/g, "").slice(16, 28);
    return `${prefix}${tenantSeq}${rand}`;
  }

  function uniqueEmail(prefix: string): string {
    return remember(`${uniqueSlug(prefix)}@example.test`);
  }

  async function cleanIdentity(): Promise<void> {
    await identitySql`delete from identity.backup_codes`;
    await identitySql`delete from identity.totp_credentials`;
    await identitySql`delete from identity.sessions`;
    await identitySql`delete from identity.passkey_credentials`;
    await identitySql`delete from identity.passkey_challenges`;
    await identitySql`delete from identity.otp_challenges`;
    await identitySql`delete from identity.invitation_emails`;
    await identitySql`delete from identity.users`;
    await identitySql`delete from identity.identity_keys`;
  }

  async function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  async function createOrg(communityCount = 1): Promise<Org> {
    const organisationId = newId();
    const communities: Community[] = [];
    const orgSlug = uniqueSlug("org");
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${organisationId}, ${orgSlug}, 'au', 'implicit')
      `;
      for (let i = 0; i < communityCount; i += 1) {
        const communityId = newId();
        const slug = i === 0 ? orgSlug : uniqueSlug("com");
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}, ${organisationId}, ${slug}, 'au')
        `;
        communities.push({ communityId, slug });
      }
    });
    const planKey = `plan_${organisationId.slice(-8)}`;
    const now = new Date();
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId, planKey, now });
    return { organisationId, communities };
  }

  function scopeOf(org: Org, index = 0): Scope {
    const community = org.communities[index];
    if (community === undefined) {
      throw new Error("community is missing");
    }
    return { orgId: org.organisationId, communityId: community.communityId };
  }

  async function createSession(email: string): Promise<Session> {
    const session = await signInWithTotp(fetch, email, {
      origin: `http://127.0.0.1:${PORT}`,
      hostname: AUTH_HOSTNAME,
      readEmailCode: () => otpMail.last?.code ?? "",
    });
    return { userId: session.userId, bearer: `Bearer ${session.accessToken}`, email };
  }

  async function setupOwner(org: Org, email = uniqueEmail("owner")): Promise<Session> {
    const user = await createSession(email);
    const now = new Date();
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(org), (tx) =>
        bootstrapOwner(tx, { now, userId: user.userId, actorUserId: user.userId }),
      ),
    );
    return user;
  }

  async function createAdult(org: Org, actorUserId: string): Promise<string> {
    let personId = "";
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(org), async (tx) => {
        const person = await createPerson(tx, kms, KEY_ARN, {
          now: new Date(),
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: "Nia",
          familyName: "Pell",
          email: null,
          phone: null,
          actorUserId,
        });
        personId = person.personId;
      }),
    );
    return personId;
  }

  async function api(pathName: string, body: unknown, bearer?: string): Promise<Answer> {
    return readAnswer(await post(API_HOSTNAME, pathName, body, bearer));
  }

  async function invite(
    org: Org,
    bearer: string,
    email: string,
    extra: { roleKey?: string; customRoleId?: string; personId?: string } = {},
  ): Promise<{ invitationId: string; token: string; code: string }> {
    const created = await api(
      "/v1/access/invitations/create",
      {
        communitySlug: org.communities[0]!.slug,
        email,
        ...extra,
      },
      bearer,
    );
    expect(created.status, created.text).toBe(201);
    const body = JSON.parse(created.text) as { invitationId: string; code: string };
    const last = invitationMail.sent.at(-1);
    if (last === undefined || last.to !== email) {
      throw new Error("invitation mail was not recorded");
    }
    return {
      invitationId: body.invitationId,
      token: remember(tokenFrom(last.link)),
      code: rememberCode(body.code),
    };
  }

  const CODE_SHAPE = /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/;

  // As shown and as stored: neither may reach a log line or an audit row.
  function rememberCode(code: string): string {
    expect(code).toMatch(CODE_SHAPE);
    remember(code.replaceAll("-", ""));
    return remember(code);
  }

  async function prove(
    invitationId: string,
    userId: string,
    code: string,
  ): Promise<InvitationCodeProof> {
    return proveInvitationCode(identitySql, kms, KEY_ARN, { invitationId, userId, code });
  }

  async function staffWith(
    org: Org,
    owner: Session,
    permissions: readonly string[],
  ): Promise<Session> {
    const slug = org.communities[0]!.slug;
    const role = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: uniqueSlug("role"),
        name: uniqueSlug("Role"),
        description: "Test role",
        permissions,
      },
      owner.bearer,
    );
    expect(role.status, role.text).toBe(200);
    const customRoleId = (JSON.parse(role.text) as { customRoleId: string }).customRoleId;
    const member = await createSession(uniqueEmail("staff"));
    await inScope(scopeOf(org), (tx) => addMember(tx, member.userId));
    const granted = await api(
      "/v1/access/grants",
      { communitySlug: slug, userId: member.userId, customRoleId },
      owner.bearer,
    );
    expect(granted.status, granted.text).toBe(200);
    return member;
  }

  function resend(org: Org, bearer: string, invitationId: string): Promise<Answer> {
    return api(
      "/v1/access/invitations/resend",
      { communitySlug: org.communities[0]!.slug, invitationId },
      bearer,
    );
  }

  async function canResend(org: Org, bearer: string): Promise<Record<string, boolean>> {
    const listed = await api(
      "/v1/access/invitations/list",
      { communitySlug: org.communities[0]!.slug },
      bearer,
    );
    expect(listed.status, listed.text).toBe(200);
    const body = JSON.parse(listed.text) as {
      invitations: { id: string; canResend: boolean }[];
    };
    return Object.fromEntries(body.invitations.map((row) => [row.id, row.canResend]));
  }

  async function denials(scope: Scope, userId: string): Promise<string[]> {
    const rows = await inScope(
      scope,
      (tx) => tx<{ purpose: string }[]>`
        select purpose from app.audit_events
        where action = 'access.permission.denied' and actor_id = ${userId}::uuid
        order by seq
      `,
    );
    return rows.map((row) => row.purpose);
  }

  async function tokenHash(scope: Scope, invitationId: string): Promise<string> {
    const rows = await inScope(
      scope,
      (tx) => tx<{ token_hash: Uint8Array }[]>`
        select token_hash from app.invitations where id = ${invitationId}::uuid
      `,
    );
    return Buffer.from(rows[0]!.token_hash).toString("hex");
  }

  function accept(token: string, code: string, bearer: string): Promise<Answer> {
    return api("/v1/invitations/accept", { token, code }, bearer);
  }

  const CODE_REFUSED = { status: 403, text: '{"error":"invitation_code_invalid"}' };

  // A well formed code that is not this one.
  function wrongCode(code: string): string {
    return (code.startsWith("A") ? "B" : "A") + code.slice(1);
  }

  async function codeTries(invitationId: string): Promise<number> {
    const rows = await identitySql<{ code_failed_attempts: number }[]>`
      select code_failed_attempts from identity.invitation_emails
      where invitation_id = ${invitationId}::uuid
    `;
    expect(rows).toHaveLength(1);
    return rows[0]!.code_failed_attempts;
  }

  async function joined(scope: Scope, userId: string) {
    return {
      members: await counted(scope, "app.organisation_members", userId),
      grants: await counted(scope, "app.community_role_grants", userId),
    };
  }

  const NOT_JOINED = { members: 0, grants: 0 };

  async function invited(org: Org, bearer: string, prefix: string) {
    const email = uniqueEmail(prefix);
    const created = await invite(org, bearer, email, { roleKey: "member" });
    const invitee = await createSession(email);
    return { ...created, email, invitee };
  }

  // Runs with an admin session the operator started for this community, then removes the operator.
  async function withAdminSession(
    scope: Scope,
    userId: string,
    run: (bearer: string) => Promise<void>,
  ): Promise<void> {
    const now = new Date();
    const hourAgo = new Date(now.getTime() - 3_600_000).toISOString();
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct`
        insert into identity.operator_grants (
          id, user_id, role_key, enrolment_code_hash, granted_at,
          enrolment_expires_at, activated_at, revoked_at
        ) values (
          ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
          ${hourAgo}::timestamptz, ${hourAgo}::timestamptz, ${hourAgo}::timestamptz, ${null}
        )
      `;
      await createIdentitySession(identitySql, kms, KEY_ARN, {
        userId,
        now,
        kind: "operator",
        absoluteExpiresAt: new Date(now.getTime() + 8 * 3_600_000),
      });
      const family = await direct<{ refresh_family: string }[]>`
        select refresh_family::text as refresh_family from identity.sessions
        where user_id = ${userId} and kind = 'operator'
      `;
      const started = await startSupportSession(identitySql, kms, KEY_ARN, {
        operatorFamily: family[0]!.refresh_family,
        operatorUserId: userId,
        orgId: scope.orgId,
        communityId: scope.communityId,
        now,
      });
      const claimed = await claimSupportHandoff(identitySql, kms, KEY_ARN, {
        code: started.handoffCode,
        now,
      });
      expect(claimed).not.toBeNull();
      await run(`Bearer ${claimed!.accessToken}`);
    } finally {
      await direct`delete from identity.support_handoffs`;
      await direct`delete from identity.operator_events where user_id = ${userId}`;
      await direct`delete from identity.operator_grants where user_id = ${userId}`;
      await direct.end({ timeout: 1 });
    }
  }

  async function storedCodeHash(invitationId: string): Promise<Uint8Array | null> {
    const rows = await identitySql<{ code_hash: Uint8Array | null }[]>`
      select code_hash from identity.invitation_emails
      where invitation_id = ${invitationId}::uuid
    `;
    expect(rows).toHaveLength(1);
    return rows[0]!.code_hash;
  }

  async function auditCount(scope: Scope): Promise<number> {
    const rows = await inScope(
      scope,
      (tx) => tx<{ n: number }[]>`select count(*)::int as n from app.audit_events`,
    );
    return rows[0]?.n ?? 0;
  }

  async function counted(
    scope: Scope,
    table: "app.organisation_members" | "app.community_role_grants" | "app.user_links",
    userId: string,
  ): Promise<number> {
    const rows = await inScope(scope, (tx) => {
      if (table === "app.organisation_members") {
        return tx<{ n: number }[]>`
          select count(*)::int as n
          from app.organisation_members
          where user_id = ${userId}::uuid
        `;
      }
      if (table === "app.community_role_grants") {
        return tx<{ n: number }[]>`
          select count(*)::int as n
          from app.community_role_grants
          where user_id = ${userId}::uuid
        `;
      }
      return tx<{ n: number }[]>`
        select count(*)::int as n from app.user_links where user_id = ${userId}::uuid
      `;
    });
    return rows[0]?.n ?? 0;
  }

  beforeAll(async () => {
    await cleanIdentity();
    console.log = (...args: unknown[]) => {
      capture(args);
      originalConsole.log(...args);
    };
    console.info = (...args: unknown[]) => {
      capture(args);
      originalConsole.info(...args);
    };
    console.warn = (...args: unknown[]) => {
      capture(args);
      originalConsole.warn(...args);
    };
    console.error = (...args: unknown[]) => {
      capture(args);
      originalConsole.error(...args);
    };
    // Invitation routes read the session and the invitation expiry on a wall clock.
    // Identity compares expires_at with the database clock.
    const wall = () => new Date();
    server = startServer({
      env: envFor(PORT),
      routes: [
        ...authRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          mail: otpMail,
          notice: rejectingSecondFactorNotice,
          now: wall,
          authHostname: AUTH_HOSTNAME,
          log: routeLog,
        }),
        ...secondFactorRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          mail: otpMail,
          notice: rejectingSecondFactorNotice,
          now: wall,
          authHostname: AUTH_HOSTNAME,
          log: routeLog,
        }),
        ...accessRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          now: wall,
          apiHostname: API_HOSTNAME,
          log: routeLog,
          guardLog: routeLog,
        }),
        ...invitationRoutes({
          checkout,
          kms,
          keyArn: KEY_ARN,
          now: wall,
          apiHostname: API_HOSTNAME,
          adminOrigin: ADMIN_ORIGIN,
          mail: invitationMail,
          log: routeLog,
          guardLog: routeLog,
        }),
      ],
    });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  }, 120_000);

  afterAll(async () => {
    console.log = originalConsole.log;
    console.info = originalConsole.info;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
    await cleanIdentity();
    await identitySql.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }, 120_000);

  it("happy path: invite with a role and a contact, then accept", async () => {
    const org = await createOrg(2);
    const owner = await setupOwner(org);
    const personId = await createAdult(org, owner.userId);
    const inviteeEmail = uniqueEmail("invitee");
    const created = await invite(org, owner.bearer, inviteeEmail, {
      roleKey: "member",
      personId,
    });
    const invitee = await createSession(inviteeEmail);

    const accepted = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      invitee.bearer,
    );
    expect(accepted.status, accepted.text).toBe(200);
    expect(JSON.parse(accepted.text)).toEqual({ communitySlug: org.communities[0]!.slug });

    const scope = scopeOf(org);
    const members = await inScope(
      scope,
      (tx) =>
        tx<{ source: string; invitation_id: string }[]>`
        select source, invitation_id::text as invitation_id
        from app.organisation_members
        where user_id = ${invitee.userId}::uuid
      `,
    );
    expect(members).toEqual([{ source: "invitation", invitation_id: created.invitationId }]);

    const grants = await inScope(
      scope,
      (tx) =>
        tx<{ role_key: string | null }[]>`
        select role_key
        from app.community_role_grants
        where user_id = ${invitee.userId}::uuid
      `,
    );
    expect(grants).toEqual([{ role_key: "member" }]);

    const links = await inScope(
      scope,
      (tx) =>
        tx<{ person_id: string }[]>`
        select person_id::text as person_id
        from app.user_links
        where user_id = ${invitee.userId}::uuid
      `,
    );
    expect(links).toEqual([{ person_id: personId }]);

    const listed = await api(
      "/v1/access/users/list",
      { communitySlug: org.communities[0]!.slug },
      owner.bearer,
    );
    expect(listed.status).toBe(200);
    const users = JSON.parse(listed.text) as ListUsersResponse;
    expect(listUsersResponse.safeParse(users).success).toBe(true);
    expect(users.users).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: invitee.userId,
          personId,
          email: inviteeEmail,
        }),
      ]),
    );

    const pending = await api(
      "/v1/access/invitations/list",
      { communitySlug: org.communities[0]!.slug },
      owner.bearer,
    );
    expect(pending.status).toBe(200);
    expect(JSON.parse(pending.text)).toEqual({ invitations: [] });

    const address = await identitySql<
      {
        email: Uint8Array | null;
        email_bidx: Uint8Array | null;
        dedupe_key: Uint8Array | null;
        closed_at: Date | null;
      }[]
    >`
      select email, email_bidx, dedupe_key, closed_at
      from identity.invitation_emails
      where invitation_id = ${created.invitationId}::uuid
    `;
    expect(address).toHaveLength(1);
    expect(address[0]!.email).toBeNull();
    expect(address[0]!.email_bidx).toBeNull();
    expect(address[0]!.dedupe_key).toBeNull();
    expect(address[0]!.closed_at).not.toBeNull();
  }, 60_000);

  it("pin 12: three non-member ids get byte-identical 422 bodies and no grant rows", async () => {
    const orgA = await createOrg(2);
    const ownerA = await setupOwner(orgA);
    const orgB = await createOrg(1);
    const ownerB = await setupOwner(orgB);
    const stranger = await createSession(uniqueEmail("stranger"));
    const randomId = newId();
    const ids = [ownerB.userId, randomId, stranger.userId];

    const answers: Answer[] = [];
    for (const userId of ids) {
      answers.push(
        await api(
          "/v1/access/grants",
          { communitySlug: orgA.communities[0]!.slug, userId, roleKey: "member" },
          ownerA.bearer,
        ),
      );
    }

    expect(answers.map((answer) => answer.status)).toEqual([422, 422, 422]);
    expect(answers[0]!.text).toBe(answers[1]!.text);
    expect(answers[1]!.text).toBe(answers[2]!.text);
    expect(answers[0]!.text).toBe('{"error":"user_not_member"}');

    const scope = scopeOf(orgA);
    const grants = await inScope(
      scope,
      (tx) =>
        tx<{ n: number }[]>`
        select (
          (select count(*) from app.community_role_grants where user_id = any(${ids}::uuid[]))
          + (select count(*) from app.organisation_role_grants where user_id = any(${ids}::uuid[]))
        )::int as n
      `,
    );
    expect(grants[0]!.n).toBe(0);
  }, 60_000);

  it("org isolation: organisation A never lists or decrypts organisation B", async () => {
    const orgA = await createOrg(2);
    const ownerA = await setupOwner(orgA);
    const orgB = await createOrg(1);
    const ownerB = await setupOwner(orgB);
    const userB = await createSession(uniqueEmail("memberb"));
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(orgB), (tx) => addMember(tx, userB.userId)),
    );
    const granted = await api(
      "/v1/access/grants",
      { communitySlug: orgB.communities[0]!.slug, userId: userB.userId, roleKey: "member" },
      ownerB.bearer,
    );
    expect(granted.status, granted.text).toBe(200);

    await identity.updateOwnName(identitySql, kms, KEY_ARN, {
      userId: userB.userId,
      name: "Organisation B Member",
    });
    const spy = vi.spyOn(identity, "readUserProfiles");
    spy.mockClear();
    try {
      const listed = await api(
        "/v1/access/users/list",
        { communitySlug: orgA.communities[0]!.slug },
        ownerA.bearer,
      );
      expect(listed.status).toBe(200);
      const body = JSON.parse(listed.text) as ListUsersResponse;
      const ids = body.users.map((user) => user.userId);
      expect(ids).toContain(ownerA.userId);
      expect(ids).not.toContain(ownerB.userId);
      expect(ids).not.toContain(userB.userId);
      expect(listed.text).not.toContain("Organisation B Member");
      expect(spy).toHaveBeenCalledTimes(1);
      const seen = [...(spy.mock.calls[0]![3] as readonly string[])];
      expect(seen).toEqual([ownerA.userId]);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it("pin 44: a valid token in a billing read-only organisation answers 402 and writes nothing", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const inviteeEmail = uniqueEmail("readonly");
    const created = await invite(org, owner.bearer, inviteeEmail, { roleKey: "member" });
    const invitee = await createSession(inviteeEmail);
    const marker = newId().replaceAll("-", "");
    await platform`
      insert into platform.billing_accounts (
        organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status
      ) values (
        ${org.organisationId}::uuid,
        'self_serve',
        ${`cus_${marker}`},
        ${`sub_${marker}`},
        'canceled'
      )
    `;

    const accepted = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      invitee.bearer,
    );
    expect(accepted.status).toBe(402);
    expect(accepted.text).toBe("");
    const unsent = await accept(created.token, wrongCode(created.code), invitee.bearer);
    expect(unsent.status).toBe(402);
    await expect(codeTries(created.invitationId)).resolves.toBe(0);

    const scope = scopeOf(org);
    const rows = await inScope(
      scope,
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "pending" }]);
    expect(await counted(scope, "app.organisation_members", invitee.userId)).toBe(0);
    expect(await counted(scope, "app.community_role_grants", invitee.userId)).toBe(0);
    expect(await counted(scope, "app.user_links", invitee.userId)).toBe(0);
  }, 60_000);

  it("a token issued before a suspension answers 423 and writes nothing (spec D3, setting 10)", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const inviteeEmail = uniqueEmail("suspended");
    const created = await invite(org, owner.bearer, inviteeEmail, { roleKey: "member" });
    const invitee = await createSession(inviteeEmail);
    await platform`
      update platform.communities
      set suspended_at = now(), suspended_reason = 'other'
      where id = ${org.communities[0]!.communityId}::uuid
    `;

    const refused = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      invitee.bearer,
    );
    expect(refused.status).toBe(423);
    expect(JSON.parse(refused.text)).toEqual({ error: "community_suspended" });
    const unsent = await accept(created.token, wrongCode(created.code), invitee.bearer);
    expect(unsent.status).toBe(423);
    await expect(codeTries(created.invitationId)).resolves.toBe(0);

    const scope = scopeOf(org);
    const rows = await inScope(
      scope,
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "pending" }]);
    expect(await counted(scope, "app.organisation_members", invitee.userId)).toBe(0);
    expect(await counted(scope, "app.community_role_grants", invitee.userId)).toBe(0);
    expect(await counted(scope, "app.user_links", invitee.userId)).toBe(0);

    // Unsuspended again, the same token is accepted.
    await platform`
      update platform.communities
      set suspended_at = null, suspended_reason = null
      where id = ${org.communities[0]!.communityId}::uuid
    `;
    const accepted = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      invitee.bearer,
    );
    expect(accepted.status, accepted.text).toBe(200);
  }, 60_000);

  it("forged and tampered tokens answer 404 invitation_invalid with no audit row", async () => {
    const orgA = await createOrg(1);
    const ownerA = await setupOwner(orgA);
    const orgB = await createOrg(1);
    await setupOwner(orgB);
    const email = uniqueEmail("forged");
    const created = await invite(orgA, ownerA.bearer, email, { roleKey: "member" });
    const invitee = await createSession(email);
    const scopeA = scopeOf(orgA);
    const scopeB = scopeOf(orgB);
    const beforeA = await auditCount(scopeA);
    const beforeB = await auditCount(scopeB);

    const replay = replaceTokenId(
      replaceTokenId(created.token, 0, orgB.organisationId),
      16,
      orgB.communities[0]!.communityId,
    );
    const tamperedOrg = replaceTokenId(created.token, 0, newId());
    const tamperedCommunity = replaceTokenId(created.token, 16, newId());
    const tamperedInvitation = replaceTokenId(created.token, 32, newId());
    for (const token of [replay, tamperedOrg, tamperedCommunity, tamperedInvitation]) {
      remember(token);
    }
    const parsedOrg = parseInvitationToken(tamperedOrg);
    const parsedCommunity = parseInvitationToken(tamperedCommunity);
    if (parsedOrg === "invalid" || parsedCommunity === "invalid") {
      throw new Error("tampered invitation token did not parse");
    }
    extraScopes.push(
      { orgId: parsedOrg.orgId, communityId: parsedOrg.communityId },
      { orgId: parsedCommunity.orgId, communityId: parsedCommunity.communityId },
    );

    for (const token of [replay, tamperedOrg, tamperedCommunity, tamperedInvitation]) {
      const accepted = await api(
        "/v1/invitations/accept",
        { token, code: created.code },
        ownerA.bearer,
      );
      expect(accepted.status).toBe(404);
      expect(accepted.text).toBe('{"error":"invitation_invalid"}');
      await accept(token, wrongCode(created.code), ownerA.bearer);
    }
    // The real ids with a wrong secret, from the invited person, whose address would pass.
    const wrongSecret = remember(flipSecretByte(created.token));
    await expect(accept(wrongSecret, wrongCode(created.code), invitee.bearer)).resolves.toEqual({
      status: 404,
      text: '{"error":"invitation_invalid"}',
    });
    await expect(codeTries(created.invitationId)).resolves.toBe(0);

    expect(await auditCount(scopeA)).toBe(beforeA);
    expect(await auditCount(scopeB)).toBe(beforeB);
  }, 60_000);

  it("an expired and a revoked invitation answer invitation_invalid and use up no try", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const expired = await invited(org, owner.bearer, "gone-expired");
    const revoked = await invited(org, owner.bearer, "gone-revoked");
    // Only the tenant row expires, so identity would still count a try if it were asked.
    await inScope(
      scope,
      (tx) => tx`
        update app.invitations set expires_at = now() - interval '1 minute'
        where id = ${expired.invitationId}::uuid
      `,
    );
    const revoke = await api(
      "/v1/access/invitations/revoke",
      { communitySlug: org.communities[0]!.slug, invitationId: revoked.invitationId },
      owner.bearer,
    );
    expect(revoke.status).toBe(204);

    for (const gone of [expired, revoked]) {
      await expect(accept(gone.token, wrongCode(gone.code), gone.invitee.bearer)).resolves.toEqual({
        status: 404,
        text: '{"error":"invitation_invalid"}',
      });
      await expect(codeTries(gone.invitationId)).resolves.toBe(0);
    }
  }, 60_000);

  it("wrong address: another signed-in user gets 403 and the invitation stays pending", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const created = await invite(org, owner.bearer, uniqueEmail("intended"), { roleKey: "member" });
    const other = await createSession(uniqueEmail("other"));

    const accepted = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      other.bearer,
    );
    expect(accepted.status).toBe(403);
    expect(accepted.text).toBe('{"error":"wrong_address"}');
    const guessed = await accept(created.token, wrongCode(created.code), other.bearer);
    expect(guessed).toEqual({ status: 403, text: '{"error":"wrong_address"}' });
    await expect(codeTries(created.invitationId)).resolves.toBe(0);

    const scope = scopeOf(org);
    const rows = await inScope(
      scope,
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "pending" }]);
    expect(await counted(scope, "app.organisation_members", other.userId)).toBe(0);
    expect(await counted(scope, "app.community_role_grants", other.userId)).toBe(0);
    expect(await counted(scope, "app.user_links", other.userId)).toBe(0);
  }, 60_000);

  it("void persists: a step 5 failure answers 409 invitation_void and commits the void", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const usersRole = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: "invite_users",
        name: "Invite Users",
        description: "Manage and view users",
        permissions: ["access.users.manage", "access.users.view"],
      },
      owner.bearer,
    );
    expect(usersRole.status, usersRole.text).toBe(200);
    const rolesRole = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: "invite_roles",
        name: "Invite Roles",
        description: "Manage roles",
        permissions: ["access.roles.manage"],
      },
      owner.bearer,
    );
    expect(rolesRole.status, rolesRole.text).toBe(200);
    const usersRoleId = (JSON.parse(usersRole.text) as { customRoleId: string }).customRoleId;
    const rolesRoleId = (JSON.parse(rolesRole.text) as { customRoleId: string }).customRoleId;

    const inviter = await createSession(uniqueEmail("inviter"));
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(org), (tx) => addMember(tx, inviter.userId)),
    );
    const usersGrant = await api(
      "/v1/access/grants",
      { communitySlug: slug, userId: inviter.userId, customRoleId: usersRoleId },
      owner.bearer,
    );
    expect(usersGrant.status, usersGrant.text).toBe(200);
    const rolesGrant = await api(
      "/v1/access/grants",
      { communitySlug: slug, userId: inviter.userId, customRoleId: rolesRoleId },
      owner.bearer,
    );
    expect(rolesGrant.status, rolesGrant.text).toBe(200);
    const usersGrantId = (JSON.parse(usersGrant.text) as { grantId: string }).grantId;

    const inviteeEmail = uniqueEmail("voided");
    const created = await invite(org, inviter.bearer, inviteeEmail, { roleKey: "member" });
    const revoked = await api(
      "/v1/access/grants/revoke",
      { communitySlug: slug, grantId: usersGrantId, scope: "community" },
      owner.bearer,
    );
    expect(revoked.status, revoked.text).toBe(200);

    const invitee = await createSession(inviteeEmail);
    const accepted = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      invitee.bearer,
    );
    expect(accepted.status).toBe(409);
    expect(accepted.text).toBe('{"error":"invitation_void"}');

    const scope = scopeOf(org);
    const rows = await inScope(
      scope,
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "void" }]);
    const voided = await inScope(
      scope,
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.voided'
      `,
    );
    expect(voided[0]!.n).toBe(1);
    const address = await identitySql<{ closed_at: Date | null; email: Uint8Array | null }[]>`
      select closed_at, email
      from identity.invitation_emails
      where invitation_id = ${created.invitationId}::uuid
    `;
    expect(address).toHaveLength(1);
    expect(address[0]!.email).toBeNull();
    expect(address[0]!.closed_at).not.toBeNull();
  }, 60_000);

  // An account that signed in and joined from the parish app: a membership and no role.
  async function appOnlyMember(org: Org): Promise<Session> {
    const user = await createSession(uniqueEmail("apponly"));
    await inScope(
      scopeOf(org),
      (tx) => tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (current_setting('app.org_id')::uuid, ${user.userId}::uuid, 'mobile_app', now())
      `,
    );
    return user;
  }

  it("the grant route refuses an app-only member a built-in or custom role with the answer for a stranger", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const role = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: "viewer",
        name: "Viewer",
        description: "Views users",
        permissions: ["access.users.view"],
      },
      owner.bearer,
    );
    expect(role.status, role.text).toBe(200);
    const { customRoleId } = JSON.parse(role.text) as { customRoleId: string };
    const member = await appOnlyMember(org);

    for (const what of [{ roleKey: "staff" }, { customRoleId }]) {
      const refused = await api(
        "/v1/access/grants",
        { communitySlug: slug, userId: member.userId, ...what },
        owner.bearer,
      );
      const unknown = await api(
        "/v1/access/grants",
        { communitySlug: slug, userId: newId(), ...what },
        owner.bearer,
      );
      expect(refused.status).toBe(422);
      expect(refused.text).toBe('{"error":"user_not_member"}');
      expect(unknown.status).toBe(422);
      expect(refused.text).toBe(unknown.text);
    }
    const grants = await inScope(
      scopeOf(org),
      (tx) => tx<{ n: number }[]>`
        select count(*)::int as n from app.community_role_grants
        where user_id = ${member.userId}::uuid
      `,
    );
    expect(grants[0]!.n).toBe(0);
  }, 60_000);

  it("a blocked app-only member who accepts is refused by staff routes until reactivated", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const member = await appOnlyMember(org);
    const blocked = await api(
      "/v1/access/members/deactivate",
      { communitySlug: slug, userId: member.userId },
      owner.bearer,
    );
    expect(blocked.status, blocked.text).toBe(200);

    const created = await invite(org, owner.bearer, member.email, { roleKey: "community_admin" });
    const accepted = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      member.bearer,
    );
    expect(accepted.status, accepted.text).toBe(200);

    const staffRoute = () => api("/v1/access/users/list", { communitySlug: slug }, member.bearer);
    expect((await staffRoute()).status).toBe(403);

    const reactivated = await api(
      "/v1/access/members/reactivate",
      { communitySlug: slug, userId: member.userId },
      owner.bearer,
    );
    expect(reactivated.status, reactivated.text).toBe(200);
    expect((await staffRoute()).status).toBe(200);
  }, 60_000);

  it("route denials are audited in the database", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const personId = await createAdult(org, owner.userId);
    const role = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: "limited_staff",
        name: "Limited Staff",
        description: "Manage and view users",
        permissions: ["access.users.manage", "access.users.view"],
      },
      owner.bearer,
    );
    expect(role.status, role.text).toBe(200);
    const customRoleId = (JSON.parse(role.text) as { customRoleId: string }).customRoleId;
    const member = await createSession(uniqueEmail("limited"));
    await withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, scopeOf(org), (tx) => addMember(tx, member.userId)),
    );
    const granted = await api(
      "/v1/access/grants",
      { communitySlug: slug, userId: member.userId, customRoleId },
      owner.bearer,
    );
    expect(granted.status, granted.text).toBe(200);

    const created = await api(
      "/v1/access/invitations/create",
      { communitySlug: slug, email: uniqueEmail("contact"), personId },
      member.bearer,
    );
    expect(created.status).toBe(403);
    expect(created.text).toBe("");
    const scope = scopeOf(org);
    const createDenied = await inScope(
      scope,
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.permission.denied'
          and purpose = 'people.person.view'
      `,
    );
    expect(createDenied[0]!.n).toBe(1);

    const listed = await api("/v1/access/invitations/list", { communitySlug: slug }, member.bearer);
    expect(listed.status).toBe(403);
    expect(listed.text).toBe("");
    const listDenied = await inScope(
      scope,
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.permission.denied'
          and purpose = 'access.roles.view'
      `,
    );
    expect(listDenied[0]!.n).toBe(1);
  }, 60_000);

  // Plan amendment A9: only an owner, an admin or a Community Admin gives community_admin. A custom
  // role with the whole catalogue passes every permission check and is refused by that rule, with
  // the routes' ordinary refusal.
  it("a custom role with the whole catalogue cannot grant Community Admin or invite to it: the routes answer 403 and write only the denial", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const scope = scopeOf(org);
    const role = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: "everything",
        name: "Everything",
        description: "All catalogue permissions",
        permissions: [...catalogue()],
      },
      owner.bearer,
    );
    expect(role.status, role.text).toBe(200);
    const customRoleId = (JSON.parse(role.text) as { customRoleId: string }).customRoleId;
    const holder = await createSession(uniqueEmail("everything"));
    const other = newId();
    await inScope(scope, async (tx) => {
      await addMember(tx, holder.userId);
      await addMember(tx, other);
    });
    const granted = await api(
      "/v1/access/grants",
      { communitySlug: slug, userId: holder.userId, customRoleId },
      owner.bearer,
    );
    expect(granted.status, granted.text).toBe(200);

    const written = () =>
      inScope(scope, async (tx) => ({
        grants: await tx<{ id: string }[]>`
          select id::text as id from app.organisation_role_grants
          union all
          select id::text as id from app.community_role_grants
          order by id
        `,
        invitations: await tx<{ id: string }[]>`select id::text as id from app.invitations`,
        audit: await tx<{ id: string }[]>`select id::text as id from app.audit_events`,
      }));
    const addressIds = async () =>
      (
        await identitySql<{ id: string }[]>`
          select invitation_id::text as id from identity.invitation_emails
        `
      ).map((row) => row.id);
    const before = await written();
    const addressesBefore = await addressIds();
    const mailsBefore = invitationMail.sent.length;

    for (const userId of [holder.userId, other]) {
      const grant = await api(
        "/v1/access/grants",
        { communitySlug: slug, userId, roleKey: "community_admin" },
        holder.bearer,
      );
      expect(grant).toEqual({ status: 403, text: "" });
    }
    const invitation = await api(
      "/v1/access/invitations/create",
      { communitySlug: slug, email: uniqueEmail("wanted"), roleKey: "community_admin" },
      holder.bearer,
    );
    expect(invitation).toEqual({ status: 403, text: "" });

    const after = await written();
    expect(after.grants).toEqual(before.grants);
    expect(after.invitations).toEqual([]);
    expect((await addressIds()).filter((id) => !addressesBefore.includes(id))).toEqual([]);
    expect(invitationMail.sent).toHaveLength(mailsBefore);
    const known = new Set(before.audit.map((row) => row.id));
    const added = await inScope(scope, async (tx) => {
      const rows = await tx<
        { id: string; action: string; purpose: string; target_ids: string[] }[]
      >`
        select id::text as id, action, purpose, target_ids::text[] as target_ids
        from app.audit_events
        order by seq
      `;
      return rows.filter((row) => !known.has(row.id));
    });
    expect(
      added.map(({ action, purpose, target_ids }) => ({ action, purpose, target_ids })),
    ).toEqual(
      [1, 2, 3].map(() => ({
        action: "access.permission.denied",
        purpose: "access.roles.manage",
        target_ids: [holder.userId],
      })),
    );

    // The control: the owner gives the same role through the same route.
    const byOwner = await api(
      "/v1/access/grants",
      { communitySlug: slug, userId: other, roleKey: "community_admin" },
      owner.bearer,
    );
    expect(byOwner.status, byOwner.text).toBe(200);
  }, 60_000);

  it("already invited rolls back to one invitation and one created audit row", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const email = uniqueEmail("twice");
    const created = await invite(org, owner.bearer, email, { roleKey: "member" });
    const again = await api(
      "/v1/access/invitations/create",
      { communitySlug: org.communities[0]!.slug, email, roleKey: "member" },
      owner.bearer,
    );
    expect(again.status).toBe(409);
    expect(again.text).toBe('{"error":"already_invited"}');

    const scope = scopeOf(org);
    const invitations = await inScope(
      scope,
      (tx) => tx<{ id: string }[]>`select id::text as id from app.invitations`,
    );
    expect(invitations).toEqual([{ id: created.invitationId }]);
    const audits = await inScope(
      scope,
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.created'
      `,
    );
    expect(audits[0]!.n).toBe(1);
  }, 60_000);

  it("resend rotates the token and revoke closes the address", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const inviteeEmail = uniqueEmail("resend");
    const created = await invite(org, owner.bearer, inviteeEmail, { roleKey: "member" });
    const invitee = await createSession(inviteeEmail);
    const scope = scopeOf(org);
    const before = await inScope(
      scope,
      (tx) =>
        tx<{ token_hash: Uint8Array }[]>`
        select token_hash from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    const sentBefore = invitationMail.sent.length;

    await expect(canResend(org, owner.bearer)).resolves.toEqual({ [created.invitationId]: true });
    await expect(prove(created.invitationId, invitee.userId, created.code)).resolves.toBe("ok");

    const resent = await api(
      "/v1/access/invitations/resend",
      { communitySlug: slug, invitationId: created.invitationId },
      owner.bearer,
    );
    expect(resent.status, resent.text).toBe(200);
    const answer = JSON.parse(resent.text) as { code: string };
    expect(Object.keys(answer)).toEqual(["code"]);
    const code = rememberCode(answer.code);
    expect(code).not.toBe(created.code);
    await expect(prove(created.invitationId, invitee.userId, created.code)).resolves.toBe(
      "code_invalid",
    );
    await expect(prove(created.invitationId, invitee.userId, code)).resolves.toBe("ok");
    expect(invitationMail.sent.length).toBe(sentBefore + 1);
    const resentToken = remember(tokenFrom(invitationMail.sent.at(-1)!.link));
    expect(resentToken).not.toBe(created.token);
    const after = await inScope(
      scope,
      (tx) =>
        tx<{ token_hash: Uint8Array }[]>`
        select token_hash from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(Buffer.from(after[0]!.token_hash).equals(Buffer.from(before[0]!.token_hash))).toBe(
      false,
    );

    const stale = await api(
      "/v1/invitations/accept",
      { token: created.token, code: created.code },
      invitee.bearer,
    );
    expect(stale.status).toBe(404);
    expect(stale.text).toBe('{"error":"invitation_invalid"}');

    const revoked = await api(
      "/v1/access/invitations/revoke",
      { communitySlug: slug, invitationId: created.invitationId },
      owner.bearer,
    );
    expect(revoked.status).toBe(204);
    expect(revoked.text).toBe("");
    const rows = await inScope(
      scope,
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "revoked" }]);
    const address = await identitySql<{ closed_at: Date | null; email: Uint8Array | null }[]>`
      select closed_at, email
      from identity.invitation_emails
      where invitation_id = ${created.invitationId}::uuid
    `;
    expect(address[0]!.email).toBeNull();
    expect(address[0]!.closed_at).not.toBeNull();
    const pending = await api("/v1/access/invitations/list", { communitySlug: slug }, owner.bearer);
    expect(pending.status).toBe(200);
    expect(JSON.parse(pending.text)).toEqual({ invitations: [] });
  }, 60_000);

  it("mail failure: create answers 503 with no invitation row and resend voids", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const scope = scopeOf(org);
    const beforeIds = new Set(
      (
        await identitySql<{ id: string }[]>`
          select invitation_id::text as id from identity.invitation_emails
        `
      ).map((row) => row.id),
    );
    const beforeApp = await inScope(
      scope,
      (tx) => tx<{ id: string }[]>`select id::text as id from app.invitations`,
    );

    invitationMail.fail = true;
    try {
      const created = await api(
        "/v1/access/invitations/create",
        { communitySlug: slug, email: uniqueEmail("bounced"), roleKey: "member" },
        owner.bearer,
      );
      expect(created.status).toBe(503);
      expect(created.text).toBe("");
    } finally {
      invitationMail.fail = false;
    }

    const afterApp = await inScope(
      scope,
      (tx) => tx<{ id: string }[]>`select id::text as id from app.invitations`,
    );
    expect(afterApp).toEqual(beforeApp);
    const addresses = await identitySql<
      { id: string; email: Uint8Array | null; closed_at: Date | null }[]
    >`
      select invitation_id::text as id, email, closed_at
      from identity.invitation_emails
    `;
    for (const row of addresses) {
      if (beforeIds.has(row.id)) {
        continue;
      }
      expect(row.email).toBeNull();
      expect(row.closed_at).not.toBeNull();
      await expect(storedCodeHash(row.id)).resolves.toBeNull();
    }

    const liveEmail = uniqueEmail("live");
    const live = await invite(org, owner.bearer, liveEmail, { roleKey: "member" });
    invitationMail.fail = true;
    try {
      const resent = await api(
        "/v1/access/invitations/resend",
        { communitySlug: slug, invitationId: live.invitationId },
        owner.bearer,
      );
      expect(resent.status).toBe(503);
      expect(resent.text).toBe("");
    } finally {
      invitationMail.fail = false;
    }
    await expect(storedCodeHash(live.invitationId)).resolves.toBeNull();
    const voided = await inScope(
      scope,
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${live.invitationId}::uuid
      `,
    );
    expect(voided).toEqual([{ status: "void" }]);
  }, 60_000);

  it("a failed resend transaction erases the address and voids the invitation", async () => {
    const org = await createOrg(1);
    extraScopes.push(scopeOf(org));
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const inviteeEmail = uniqueEmail("resend-rb");
    const created = await invite(org, owner.bearer, inviteeEmail, { roleKey: "member" });

    fault.mode = "rollback";
    const res = await api(
      "/v1/access/invitations/resend",
      { communitySlug: slug, invitationId: created.invitationId },
      owner.bearer,
    );
    expect(res.status).toBe(500);
    expect(res.text).toBe("");
    expect(fault.mode).toBe("off");

    const address = await identitySql<
      {
        closed_at: Date | null;
        email: Uint8Array | null;
        email_bidx: Uint8Array | null;
        dedupe_key: Uint8Array | null;
      }[]
    >`
      select closed_at, email, email_bidx, dedupe_key
      from identity.invitation_emails
      where invitation_id = ${created.invitationId}::uuid
    `;
    expect(address).toHaveLength(1);
    expect(address[0]!.email).toBeNull();
    expect(address[0]!.email_bidx).toBeNull();
    expect(address[0]!.dedupe_key).toBeNull();
    expect(address[0]!.closed_at).not.toBeNull();

    const rows = await inScope(
      scopeOf(org),
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "void" }]);

    const voided = await inScope(
      scopeOf(org),
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.voided'
          and target_ids @> array[${created.invitationId}::uuid]
      `,
    );
    expect(voided[0]!.n).toBe(1);

    const resent = await inScope(
      scopeOf(org),
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.resent'
          and target_ids @> array[${created.invitationId}::uuid]
      `,
    );
    expect(resent[0]!.n).toBe(0);
  }, 60_000);

  it("a lost resend acknowledgement still erases the address and voids the invitation", async () => {
    const org = await createOrg(1);
    extraScopes.push(scopeOf(org));
    const owner = await setupOwner(org);
    const slug = org.communities[0]!.slug;
    const inviteeEmail = uniqueEmail("resend-ack");
    const created = await invite(org, owner.bearer, inviteeEmail, { roleKey: "member" });

    fault.mode = "after_commit";
    const res = await api(
      "/v1/access/invitations/resend",
      { communitySlug: slug, invitationId: created.invitationId },
      owner.bearer,
    );
    expect(res.status).toBe(500);
    expect(res.text).toBe("");
    expect(fault.mode).toBe("off");

    const address = await identitySql<
      {
        closed_at: Date | null;
        email: Uint8Array | null;
        email_bidx: Uint8Array | null;
        dedupe_key: Uint8Array | null;
      }[]
    >`
      select closed_at, email, email_bidx, dedupe_key
      from identity.invitation_emails
      where invitation_id = ${created.invitationId}::uuid
    `;
    expect(address).toHaveLength(1);
    expect(address[0]!.email).toBeNull();
    expect(address[0]!.email_bidx).toBeNull();
    expect(address[0]!.dedupe_key).toBeNull();
    expect(address[0]!.closed_at).not.toBeNull();

    const rows = await inScope(
      scopeOf(org),
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${created.invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "void" }]);

    const voided = await inScope(
      scopeOf(org),
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.voided'
          and target_ids @> array[${created.invitationId}::uuid]
      `,
    );
    expect(voided[0]!.n).toBe(1);

    const resent = await inScope(
      scopeOf(org),
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.resent'
          and target_ids @> array[${created.invitationId}::uuid]
      `,
    );
    expect(resent[0]!.n).toBe(1);
  }, 60_000);

  it("a resend of another organisation's invitation leaves its address alone", async () => {
    const orgA = await createOrg(1);
    extraScopes.push(scopeOf(orgA));
    const ownerA = await setupOwner(orgA);
    const emailA = uniqueEmail("orga-leave");
    const createdA = await invite(orgA, ownerA.bearer, emailA, { roleKey: "member" });

    const orgB = await createOrg(1);
    extraScopes.push(scopeOf(orgB));
    const ownerB = await setupOwner(orgB);
    const slugB = orgB.communities[0]!.slug;

    const res = await api(
      "/v1/access/invitations/resend",
      { communitySlug: slugB, invitationId: createdA.invitationId },
      ownerB.bearer,
    );
    expect(res.status).toBe(404);
    expect(JSON.parse(res.text)).toEqual({ error: "invitation_not_found" });
    const unknown = await resend(orgB, ownerB.bearer, newId());
    expect(res).toEqual(unknown);
    const invitee = await createSession(emailA);
    await expect(prove(createdA.invitationId, invitee.userId, createdA.code)).resolves.toBe("ok");

    const addressA = await identitySql<
      {
        closed_at: Date | null;
        email: Uint8Array | null;
        email_bidx: Uint8Array | null;
        dedupe_key: Uint8Array | null;
      }[]
    >`
      select closed_at, email, email_bidx, dedupe_key
      from identity.invitation_emails
      where invitation_id = ${createdA.invitationId}::uuid
    `;
    expect(addressA).toHaveLength(1);
    expect(addressA[0]!.email).not.toBeNull();
    expect(addressA[0]!.email_bidx).not.toBeNull();
    expect(addressA[0]!.dedupe_key).not.toBeNull();
    expect(addressA[0]!.closed_at).toBeNull();

    const rowsA = await inScope(
      scopeOf(orgA),
      (tx) =>
        tx<{ status: string }[]>`
        select status from app.invitations where id = ${createdA.invitationId}::uuid
      `,
    );
    expect(rowsA).toEqual([{ status: "pending" }]);

    const voidedA = await inScope(
      scopeOf(orgA),
      (tx) =>
        tx<{ n: number }[]>`
        select count(*)::int as n
        from app.audit_events
        where action = 'access.invitation.voided'
          and target_ids @> array[${createdA.invitationId}::uuid]
      `,
    );
    expect(voidedA[0]!.n).toBe(0);
  }, 60_000);

  it("a list in org B erases org A's expired address", async () => {
    const orgA = await createOrg(1);
    extraScopes.push(scopeOf(orgA));
    const ownerA = await setupOwner(orgA);
    const emailA = uniqueEmail("orga-exp");
    const createdA = await invite(orgA, ownerA.bearer, emailA, { roleKey: "member" });

    const orgB = await createOrg(1);
    extraScopes.push(scopeOf(orgB));
    const ownerB = await setupOwner(orgB);
    const slugB = orgB.communities[0]!.slug;

    // Age the identity rows last; every invitation action sweeps region-wide.
    const expiredAt = new Date(Date.now() - 60 * 60 * 1000);
    await identitySql`
      update identity.invitation_emails
      set expires_at = ${expiredAt}
      where invitation_id = ${createdA.invitationId}::uuid
    `;

    // Exactly one invitation request: every invitation action sweeps region-wide.
    const listed = await api(
      "/v1/access/invitations/list",
      { communitySlug: slugB },
      ownerB.bearer,
    );
    expect(listed.status).toBe(200);
    // Org A's invitation is still pending in its own tenant table, and org B's list holds no row of it.
    expect(JSON.parse(listed.text)).toEqual({ invitations: [] });

    const addressA = await identitySql<
      {
        closed_at: Date | null;
        email: Uint8Array | null;
        email_bidx: Uint8Array | null;
        dedupe_key: Uint8Array | null;
      }[]
    >`
      select closed_at, email, email_bidx, dedupe_key
      from identity.invitation_emails
      where invitation_id = ${createdA.invitationId}::uuid
    `;
    expect(addressA).toHaveLength(1);
    expect(addressA[0]!.email).toBeNull();
    expect(addressA[0]!.email_bidx).toBeNull();
    expect(addressA[0]!.dedupe_key).toBeNull();
    expect(addressA[0]!.closed_at).toBeNull();
  }, 60_000);

  it("a create in org B deletes org A's 31-day-old row", async () => {
    const orgA = await createOrg(1);
    extraScopes.push(scopeOf(orgA));
    const ownerA = await setupOwner(orgA);
    const slugA = orgA.communities[0]!.slug;
    const emailA1 = uniqueEmail("orga-c31");
    const emailA2 = uniqueEmail("orga-c29");
    const createdA1 = await invite(orgA, ownerA.bearer, emailA1, { roleKey: "member" });
    const createdA2 = await invite(orgA, ownerA.bearer, emailA2, { roleKey: "member" });

    const revoked1 = await api(
      "/v1/access/invitations/revoke",
      { communitySlug: slugA, invitationId: createdA1.invitationId },
      ownerA.bearer,
    );
    expect(revoked1.status).toBe(204);

    const revoked2 = await api(
      "/v1/access/invitations/revoke",
      { communitySlug: slugA, invitationId: createdA2.invitationId },
      ownerA.bearer,
    );
    expect(revoked2.status).toBe(204);

    const orgB = await createOrg(1);
    extraScopes.push(scopeOf(orgB));
    const ownerB = await setupOwner(orgB);
    const slugB = orgB.communities[0]!.slug;
    const emailB = uniqueEmail("orgb-create");

    // Age the identity rows last; every invitation action sweeps region-wide.
    const nowMs = Date.now();
    const closed31DaysAgo = new Date(nowMs - 31 * 24 * 60 * 60 * 1000);
    const closed29DaysAgo = new Date(nowMs - 29 * 24 * 60 * 60 * 1000);
    await identitySql`
      update identity.invitation_emails
      set closed_at = ${closed31DaysAgo}
      where invitation_id = ${createdA1.invitationId}::uuid
    `;
    await identitySql`
      update identity.invitation_emails
      set closed_at = ${closed29DaysAgo}
      where invitation_id = ${createdA2.invitationId}::uuid
    `;

    // Exactly one invitation request: every invitation action sweeps region-wide.
    const createdB = await api(
      "/v1/access/invitations/create",
      {
        communitySlug: slugB,
        email: emailB,
        roleKey: "member",
      },
      ownerB.bearer,
    );
    expect(createdB.status).toBe(201);

    const remainingA1 = await identitySql<{ invitation_id: string }[]>`
      select invitation_id::text
      from identity.invitation_emails
      where invitation_id = ${createdA1.invitationId}::uuid
    `;
    expect(remainingA1).toHaveLength(0);

    const remainingA2 = await identitySql<{ invitation_id: string }[]>`
      select invitation_id::text
      from identity.invitation_emails
      where invitation_id = ${createdA2.invitationId}::uuid
    `;
    expect(remainingA2).toHaveLength(1);
  }, 60_000);

  it("R1: the create answer is the same whatever account the invited address has", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);

    const unused = uniqueEmail("new");
    const noFactor = uniqueEmail("plain");
    await findOrCreateUserByEmail(identitySql, kms, KEY_ARN, { email: noFactor });
    const enrolled = uniqueEmail("enrolled");
    await createSession(enrolled);
    const appOnly = uniqueEmail("app");
    const appUser = await findOrCreateUserByEmail(identitySql, kms, KEY_ARN, { email: appOnly });
    await inScope(
      scopeOf(org),
      (tx) => tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (current_setting('app.org_id')::uuid, ${appUser.userId}::uuid, 'mobile_app', now())
      `,
    );

    const shapes: unknown[] = [];
    for (const email of [unused, noFactor, enrolled, appOnly]) {
      const answer = await api(
        "/v1/access/invitations/create",
        { communitySlug: org.communities[0]!.slug, email, roleKey: "member" },
        owner.bearer,
      );
      const body = JSON.parse(answer.text) as Record<string, string>;
      shapes.push({
        status: answer.status,
        keys: Object.keys(body).sort(),
        code: CODE_SHAPE.test(body.code ?? ""),
      });
      if (body.code !== undefined && body.code !== "") {
        rememberCode(body.code);
      }
    }
    expect(shapes).toEqual(
      [1, 2, 3, 4].map(() => ({ status: 201, keys: ["code", "invitationId"], code: true })),
    );
  }, 60_000);

  it("the invitation email never carries the code", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const from = invitationMail.inputs.length;
    const created = await invite(org, owner.bearer, uniqueEmail("mailed"), { roleKey: "member" });
    const resent = await resend(org, owner.bearer, created.invitationId);
    expect(resent.status, resent.text).toBe(200);
    const next = rememberCode((JSON.parse(resent.text) as { code: string }).code);

    const inputs = invitationMail.inputs.slice(from);
    expect(inputs).toHaveLength(2);
    for (const input of inputs) {
      for (const code of [created.code, next]) {
        expect(input.includes(code), "a mail input holds the code").toBe(false);
        expect(input.includes(code.replaceAll("-", "")), "a mail input holds the code").toBe(false);
      }
    }
  }, 60_000);

  it("resend and canResend refuse a person with access.users.manage but not access.roles.manage", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const actor = await staffWith(org, owner, [
      "access.users.manage",
      "access.users.view",
      "access.roles.view",
      "people.view",
    ]);
    const personId = await createAdult(org, owner.userId);
    const adminEmail = uniqueEmail("admin");
    const admin = await invite(org, owner.bearer, adminEmail, { roleKey: "community_admin" });
    // A role the actor covers, so only the missing access.roles.manage can refuse it.
    const covered = await staffWith(org, owner, ["access.users.view"]);
    const small = await inScope(
      scope,
      (tx) => tx<{ id: string }[]>`
        select custom_role_id::text as id from app.community_role_grants
        where user_id = ${covered.userId}::uuid
      `,
    );
    const custom = await invite(org, owner.bearer, uniqueEmail("small"), {
      customRoleId: small[0]!.id,
    });
    const contact = await invite(org, owner.bearer, uniqueEmail("contact"), { personId });

    await expect(canResend(org, actor.bearer)).resolves.toEqual({
      [admin.invitationId]: false,
      [custom.invitationId]: false,
      [contact.invitationId]: true,
    });
    // The list only reads the rule: it records no refusal.
    await expect(denials(scope, actor.userId)).resolves.toEqual([]);

    const hashes = [
      await tokenHash(scope, admin.invitationId),
      await tokenHash(scope, custom.invitationId),
    ];
    const mails = invitationMail.sent.length;
    for (const invitationId of [admin.invitationId, custom.invitationId]) {
      await expect(resend(org, actor.bearer, invitationId)).resolves.toEqual({
        status: 403,
        text: "",
      });
    }
    expect(invitationMail.sent).toHaveLength(mails);
    await expect(denials(scope, actor.userId)).resolves.toEqual([
      "access.roles.manage",
      "access.roles.manage",
    ]);
    expect([
      await tokenHash(scope, admin.invitationId),
      await tokenHash(scope, custom.invitationId),
    ]).toEqual(hashes);
    const invitee = await createSession(adminEmail);
    await expect(prove(admin.invitationId, invitee.userId, admin.code)).resolves.toBe("ok");

    // The control: what this person could create, they can resend.
    const allowed = await resend(org, actor.bearer, contact.invitationId);
    expect(allowed.status, allowed.text).toBe(200);
    rememberCode((JSON.parse(allowed.text) as { code: string }).code);
  }, 90_000);

  it("resend applies the role rule to a person with both permissions", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const actor = await staffWith(org, owner, [
      "access.users.manage",
      "access.users.view",
      "access.roles.manage",
      "access.roles.view",
    ]);
    const email = uniqueEmail("admin");
    const admin = await invite(org, owner.bearer, email, { roleKey: "community_admin" });
    const hash = await tokenHash(scope, admin.invitationId);
    const mails = invitationMail.sent.length;

    await expect(canResend(org, actor.bearer)).resolves.toEqual({ [admin.invitationId]: false });
    await expect(resend(org, actor.bearer, admin.invitationId)).resolves.toEqual({
      status: 403,
      text: "",
    });
    expect(invitationMail.sent).toHaveLength(mails);
    await expect(denials(scope, actor.userId)).resolves.toEqual(["access.roles.manage"]);
    await expect(tokenHash(scope, admin.invitationId)).resolves.toBe(hash);
    const invitee = await createSession(email);
    await expect(prove(admin.invitationId, invitee.userId, admin.code)).resolves.toBe("ok");
  }, 60_000);

  it("resend of an invitation that links a contact needs people.view", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const actor = await staffWith(org, owner, [
      "access.users.manage",
      "access.users.view",
      "access.roles.view",
    ]);
    const personId = await createAdult(org, owner.userId);
    const email = uniqueEmail("contact");
    const contact = await invite(org, owner.bearer, email, { personId });
    const hash = await tokenHash(scope, contact.invitationId);
    const mails = invitationMail.sent.length;

    await expect(canResend(org, actor.bearer)).resolves.toEqual({ [contact.invitationId]: false });
    await expect(resend(org, actor.bearer, contact.invitationId)).resolves.toEqual({
      status: 403,
      text: "",
    });
    expect(invitationMail.sent).toHaveLength(mails);
    await expect(denials(scope, actor.userId)).resolves.toEqual(["people.person.view"]);
    await expect(tokenHash(scope, contact.invitationId)).resolves.toBe(hash);
    const invitee = await createSession(email);
    await expect(prove(contact.invitationId, invitee.userId, contact.code)).resolves.toBe("ok");
  }, 60_000);

  it("resend of an expired invitation whose custom role was deleted answers as unknown", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const slug = org.communities[0]!.slug;
    const role = await api(
      "/v1/access/custom-roles",
      {
        communitySlug: slug,
        key: "short_lived",
        name: "Short lived",
        description: "Deleted after the invitation expires",
        permissions: ["access.users.view"],
      },
      owner.bearer,
    );
    expect(role.status, role.text).toBe(200);
    const customRoleId = (JSON.parse(role.text) as { customRoleId: string }).customRoleId;
    const created = await invite(org, owner.bearer, uniqueEmail("gone"), { customRoleId });
    await inScope(
      scope,
      (tx) => tx`
        update app.invitations set expires_at = now() - interval '1 minute'
        where id = ${created.invitationId}::uuid
      `,
    );
    const deleted = await api(
      "/v1/access/custom-roles/delete",
      { communitySlug: slug, customRoleId },
      owner.bearer,
    );
    expect(deleted.status, deleted.text).toBe(200);

    await expect(resend(org, owner.bearer, created.invitationId)).resolves.toEqual({
      status: 404,
      text: '{"error":"invitation_not_found"}',
    });
  }, 60_000);

  it("refuses an operator's admin session on create and resend", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const slug = org.communities[0]!.slug;
    const pending = await invite(org, owner.bearer, uniqueEmail("waiting"), { roleKey: "member" });

    const operator = await findOrCreateUserByEmail(identitySql, kms, KEY_ARN, {
      email: uniqueEmail("operator"),
    });
    const now = new Date();
    await withAdminSession(scope, operator.userId, async (bearer) => {
      // The operator's account is also an owner here, so no permission check refuses it.
      await inScope(scope, async (tx) => {
        await addMember(tx, operator.userId);
        await grantRole(tx, {
          now,
          userId: operator.userId,
          roleKey: "org_owner",
          customRoleId: null,
          actorUserId: owner.userId,
        });
      });
      const hash = await tokenHash(scope, pending.invitationId);
      const mails = invitationMail.sent.length;

      const created = await api(
        "/v1/access/invitations/create",
        { communitySlug: slug, email: uniqueEmail("by-operator"), roleKey: "member" },
        bearer,
      );
      expect(created).toEqual({ status: 401, text: "" });
      await expect(resend(org, bearer, pending.invitationId)).resolves.toEqual({
        status: 401,
        text: "",
      });
      expect(invitationMail.sent).toHaveLength(mails);
      await expect(tokenHash(scope, pending.invitationId)).resolves.toBe(hash);
    });
  }, 60_000);

  it("accepting needs both the person's own second factor and the invitation code", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    // The account has a confirmed factor before it is invited.
    const email = uniqueEmail("enrolled");
    const invitee = await createSession(email);
    const created = await invite(org, owner.bearer, email, { roleKey: "member" });

    const half = await createIdentitySession(identitySql, kms, KEY_ARN, {
      userId: invitee.userId,
      now: new Date(),
      kind: "second_factor",
    });
    await expect(
      accept(created.token, created.code, `Bearer ${half.accessToken}`),
    ).resolves.toEqual({ status: 401, text: "" });
    await expect(
      accept(created.token, wrongCode(created.code), `Bearer ${half.accessToken}`),
    ).resolves.toEqual({ status: 401, text: "" });
    await expect(codeTries(created.invitationId)).resolves.toBe(0);
    await expect(
      api("/v1/invitations/accept", { token: created.token }, invitee.bearer),
    ).resolves.toEqual({ status: 400, text: "" });
    await expect(accept(created.token, wrongCode(created.code), invitee.bearer)).resolves.toEqual(
      CODE_REFUSED,
    );
    await expect(joined(scope, invitee.userId)).resolves.toEqual(NOT_JOINED);

    const accepted = await accept(created.token, created.code.toLowerCase(), invitee.bearer);
    expect(accepted.status, accepted.text).toBe(200);
    await expect(joined(scope, invitee.userId)).resolves.toEqual({ members: 1, grants: 1 });
  }, 60_000);

  it("a wrong code is still counted after the tenant transaction rolled back", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const { invitationId, token, code, invitee } = await invited(org, owner.bearer, "counted");

    await expect(accept(token, wrongCode(code), invitee.bearer)).resolves.toEqual(CODE_REFUSED);

    await expect(codeTries(invitationId)).resolves.toBe(1);
    await expect(joined(scope, invitee.userId)).resolves.toEqual(NOT_JOINED);
    const rows = await inScope(
      scope,
      (tx) => tx<{ status: string }[]>`
        select status from app.invitations where id = ${invitationId}::uuid
      `,
    );
    expect(rows).toEqual([{ status: "pending" }]);
  }, 60_000);

  it("five wrong codes stop the right one until the invitation is resent", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const { invitationId, token, code, invitee } = await invited(org, owner.bearer, "five");

    for (let i = 0; i < 5; i += 1) {
      await expect(accept(token, wrongCode(code), invitee.bearer)).resolves.toEqual(CODE_REFUSED);
    }
    await expect(accept(token, code, invitee.bearer)).resolves.toEqual(CODE_REFUSED);

    const resent = await resend(org, owner.bearer, invitationId);
    expect(resent.status, resent.text).toBe(200);
    const next = rememberCode((JSON.parse(resent.text) as { code: string }).code);
    const link = remember(tokenFrom(invitationMail.sent.at(-1)!.link));
    const accepted = await accept(link, next, invitee.bearer);
    expect(accepted.status, accepted.text).toBe(200);
  }, 60_000);

  it("an invitation with no code is refused with the answer of a wrong code", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const { invitationId, token, code, invitee } = await invited(org, owner.bearer, "codeless");
    // As an invitation made before codes existed.
    await identitySql`
      update identity.invitation_emails set code_hash = null
      where invitation_id = ${invitationId}::uuid
    `;

    await expect(accept(token, code, invitee.bearer)).resolves.toEqual(CODE_REFUSED);
    await expect(joined(scopeOf(org), invitee.userId)).resolves.toEqual(NOT_JOINED);
  }, 60_000);

  it("a code of another invitation, here or in another organisation, is refused", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const other = await createOrg(1);
    const otherOwner = await setupOwner(other);
    const target = await invited(org, owner.bearer, "target");
    const sibling = await invite(org, owner.bearer, uniqueEmail("sibling"), { roleKey: "member" });
    // The same person, invited by the other organisation too.
    const elsewhere = await invite(other, otherOwner.bearer, target.email, { roleKey: "member" });

    for (const code of [sibling.code, elsewhere.code]) {
      await expect(accept(target.token, code, target.invitee.bearer)).resolves.toEqual(
        CODE_REFUSED,
      );
    }
    await expect(joined(scopeOf(org), target.invitee.userId)).resolves.toEqual(NOT_JOINED);
    await expect(codeTries(elsewhere.invitationId)).resolves.toBe(0);
    await expect(codeTries(sibling.invitationId)).resolves.toBe(0);
  }, 60_000);

  it("a failure of the last step joins nobody and leaves an invitation that must be made again", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const { invitationId, token, code, email, invitee } = await invited(org, owner.bearer, "last");
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      await direct.unsafe(`
        create or replace function public.inv_fail_accept_audit()
        returns trigger
        language plpgsql
        security definer
        set search_path = pg_catalog, public
        as $$
        begin
          if new.action = 'access.invitation.accepted'
             and new.target_ids @> array['${invitationId}']::uuid[] then
            raise exception 'forced failure';
          end if;
          return new;
        end;
        $$
      `);
      await direct.unsafe(`
        create trigger zz_inv_fail_accept_audit
        before insert on app.audit_events
        for each row
        execute function public.inv_fail_accept_audit()
      `);
      await expect(accept(token, code, invitee.bearer)).resolves.toEqual({
        status: 500,
        text: "",
      });
    } finally {
      await direct.unsafe("drop trigger if exists zz_inv_fail_accept_audit on app.audit_events");
      await direct.unsafe("drop function if exists public.inv_fail_accept_audit()");
      await direct.end({ timeout: 1 });
    }
    await expect(joined(scope, invitee.userId)).resolves.toEqual(NOT_JOINED);
    // The address and the code were already erased, so the same code no longer opens it.
    await expect(accept(token, code, invitee.bearer)).resolves.toEqual(CODE_REFUSED);

    const revoked = await api(
      "/v1/access/invitations/revoke",
      { communitySlug: org.communities[0]!.slug, invitationId },
      owner.bearer,
    );
    expect(revoked.status).toBe(204);
    const again = await invite(org, owner.bearer, email, { roleKey: "member" });
    const accepted = await accept(again.token, again.code, invitee.bearer);
    expect(accepted.status, accepted.text).toBe(200);
  }, 60_000);

  it("refuses an operator's admin session on accept", async () => {
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    const scope = scopeOf(org);
    const email = uniqueEmail("operator-invitee");
    const operator = await findOrCreateUserByEmail(identitySql, kms, KEY_ARN, { email });
    // The operator's own account is the invitee, so only the kind of session can refuse it.
    const created = await invite(org, owner.bearer, email, { roleKey: "member" });

    await withAdminSession(scope, operator.userId, async (bearer) => {
      await expect(accept(created.token, created.code, bearer)).resolves.toEqual({
        status: 401,
        text: "",
      });
    });
    await expect(joined(scope, operator.userId)).resolves.toEqual(NOT_JOINED);
  }, 60_000);

  it("no leaks: no log line and no audit row contains a fixture address or an issued token", async () => {
    // Its own address, token and code, so the test means something when it runs alone.
    const org = await createOrg(1);
    const owner = await setupOwner(org);
    extraScopes.push(scopeOf(org));
    const own = await invited(org, owner.bearer, "noleak");
    await expect(accept(own.token, wrongCode(own.code), own.invitee.bearer)).resolves.toEqual(
      CODE_REFUSED,
    );
    const accepted = await accept(own.token, own.code, own.invitee.bearer);
    expect(accepted.status, accepted.text).toBe(200);
    expect(secrets).toEqual(expect.arrayContaining([own.email, own.token, own.code]));
    const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    try {
      const rows = await direct<{ payload: unknown }[]>`
        select to_jsonb(a) as payload from app.audit_events a
      `;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        const serialized = JSON.stringify(row.payload);
        for (const secret of secrets) {
          if (serialized.includes(secret)) {
            throw new Error("a fixture address or token matched an audit row");
          }
        }
      }
    } finally {
      await direct.end({ timeout: 1 });
    }
    for (const scope of extraScopes) {
      const rows = await inScope(
        scope,
        (tx) => tx<{ payload: unknown }[]>`select to_jsonb(a) as payload from app.audit_events a`,
      );
      for (const row of rows) {
        const serialized = JSON.stringify(row.payload);
        for (const secret of secrets) {
          if (serialized.includes(secret)) {
            throw new Error("a fixture address or token matched an audit row");
          }
        }
      }
    }
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) {
      for (const secret of secrets) {
        if (line.includes(secret)) {
          throw new Error("a fixture address or token matched a log line");
        }
      }
    }
  }, 60_000);
});
