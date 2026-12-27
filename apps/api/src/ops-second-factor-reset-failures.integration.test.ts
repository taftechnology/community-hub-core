import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { passkeyAuthenticateOptionsAnswer } from "@community-hub/contracts";
import { opsSecondFactorResetResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  findOrCreateUserByEmail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { opsRoutes, type OpsDeps } from "./ops-routes.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const OPS_HOSTNAME = "ops.au.example.test";
const OPS_RP_ID = OPS_HOSTNAME;
const OPS_ORIGIN = `https://${OPS_HOSTNAME}`;
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const OPTIONS_PATH = "/v1/ops/second-factor/reset/options";
const RESET_PATH = "/v1/ops/second-factor/reset";
const COOKIE = "__Host-ops_at";
const TICKET = "SUP-1234";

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

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function bytesFrom(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

function sha256(data: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(data).digest());
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

type Signer = {
  cose: Uint8Array;
  sign: (data: Uint8Array) => Uint8Array;
};

function newSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const cose = encodeCbor(
    new Map<Cbor, Cbor>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x ?? "", "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y ?? "", "base64url"))],
    ]),
  );
  return {
    cose,
    sign: (data) =>
      new Uint8Array(signDer("sha256", Buffer.from(data), { key: privateKey, dsaEncoding: "der" })),
  };
}

type AssertionBody = {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};

// A user-verified assertion over the challenge, with a signature count of 0 so a credential
// stored with sign_count 0 accepts it again and again (P7).
function assertionFor(
  credential: { id: Uint8Array; signer: Signer },
  challenge: string,
): AssertionBody {
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin: OPS_ORIGIN }),
  );
  const authData = concat([
    sha256(new TextEncoder().encode(OPS_RP_ID)),
    Uint8Array.of(0x05),
    new Uint8Array(4),
  ]);
  const signature = credential.signer.sign(concat([authData, sha256(clientData)]));
  return {
    credentialId: b64(credential.id),
    clientDataJSON: b64(clientData),
    authenticatorData: b64(authData),
    signature: b64(signature),
  };
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];
  onSend: (() => Promise<void>) | undefined;
  async send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    await this.onSend?.();
    this.calls.push(input);
  }
}

type Credential = { id: Uint8Array; signer: Signer };
type Operator = {
  userId: string;
  email: string;
  token: string;
  credential: Credential;
};
type Answer = { status: number; text: string; cacheControl: string | null; headers: string };
type Snapshot = {
  totp: number;
  backup: number;
  passkeys: string[];
  sessions: string[];
  resetEvents: number;
  operatorEvents: number;
  records: number;
};

// Runbook queries (a) and (b) (spec, support reset, "Reconciliation (runbook)"). The text below is
// what Task 13 copies, verbatim, into docs/runbooks/ops-second-factor-reset.md.
//
// (a) Attempts that stopped at S2: an operator event with no recorded-event row. Nothing about the
//     person changed, and the attempt is not replayed (the operator's retry made a new event).
// (b) Attempts that stopped at S3: an operator event with a recorded-event row and no
//     second_factor_events row that names it. The operator runs the reset again (a new event),
//     unless S3 answered operator_target. An event is not listed once its person has a later
//     reset_by_support row: a retry that completed (its own event pairs with that row) settles
//     the earlier attempt too.
const RUNBOOK_QUERY_A = `
select e.id::text as id, e.occurred_at
from identity.operator_events e
where e.action = 'second_factor_reset'
  and not exists (
    select 1
    from identity.support_reset_records r
    where r.operator_event_id = e.id
  )
order by e.occurred_at, e.id
`.trim();

const RUNBOOK_QUERY_B = `
select e.id::text as id, e.occurred_at
from identity.operator_events e
join identity.support_reset_records r on r.operator_event_id = e.id
where e.action = 'second_factor_reset'
  and not exists (
    select 1
    from identity.second_factor_events s
    where s.operator_event_id = e.id
  )
  and not exists (
    select 1
    from identity.second_factor_events later
    where later.user_id = e.target_user_id
      and later.event = 'reset_by_support'
      and later.occurred_at > e.occurred_at
  )
order by e.occurred_at, e.id
`.trim();

const STARTED = "access.second_factor.reset_started_by_support";
const REVOKED = "access.role.revoked_by_support";
// Part of every test-trigger message: it must never reach a body or a log line.
const SEAM_TEXT = "test seam forced failure";

type Scope = { orgId: string; communityId: string };
type Grant = { id: string; role_key: string };
type FixtureTarget = { userId: string; email: string };

describe("the support reset's failure and reconciliation tests", () => {
  const baseNow = new Date("2026-11-30T12:00:00Z");
  let currentTime = baseNow;
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let permissions: ReadonlyMap<string, readonly string[]> | undefined;
  const notice = new MemoryNotice();
  let logged: string[] = [];
  const userIds: string[] = [];
  const addresses: string[] = [];
  const challengeIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  function depsWith(overrides: Partial<OpsDeps> = {}): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      kms,
      keyArn: KEY_ARN,
      mail: { send: () => Promise.resolve() },
      now: () => currentTime,
      opsHostname: OPS_HOSTNAME,
      get permissions() {
        return permissions;
      },
      log: (message: string) => {
        logged.push(message);
      },
      notice,
      adminOrigin: ADMIN_ORIGIN,
      ...overrides,
    };
  }

  function routeFor(pattern: string, list: GateRoute[] = routes): GateRoute {
    const route = list.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${pattern} is not registered`);
    }
    return route;
  }

  async function post(
    pattern: string,
    options: {
      token?: string | undefined;
      body?: unknown;
      origin?: string | null | undefined;
      routes?: GateRoute[] | undefined;
      rawCookie?: string;
    } = {},
  ): Promise<Answer> {
    const route = routeFor(pattern, options.routes);
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": OPS_HOSTNAME,
    });
    if (options.origin !== null) {
      headers.set("origin", options.origin ?? OPS_ORIGIN);
    }
    if (options.rawCookie !== undefined) {
      headers.set("cookie", options.rawCookie);
    } else if (options.token !== undefined) {
      headers.set("cookie", `${COOKIE}=${options.token}`);
    }
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers,
      body: JSON.stringify(options.body ?? {}),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
      headers: [...response.headers.entries()]
        .map(([name, value]) => `${name}: ${value}`)
        .join("\n"),
    };
  }

  function expectEmpty(answer: Answer, status: number): void {
    expect(answer.status).toBe(status);
    expect(answer.text).toBe("");
    expect(answer.cacheControl).toBe("no-store");
  }

  // The success answer: the set-up code, and nothing else, never cached.
  function expectCode(answer: Answer): string {
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    return opsSecondFactorResetResponse.parse(JSON.parse(answer.text)).code;
  }

  function expectError(answer: Answer, status: number, error: string): void {
    expect(answer.status).toBe(status);
    expect(JSON.parse(answer.text)).toEqual({ error });
    expect(answer.cacheControl).toBe("no-store");
  }

  async function insertGrant(
    userId: string,
    roleKey: string,
    state: "activated" | "open" | "revoked",
  ): Promise<void> {
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${new Date(baseNow.getTime() - 2 * hour)},
        ${new Date(baseNow.getTime() + (state === "open" ? hour : -hour))},
        ${state === "open" ? null : new Date(baseNow.getTime() - hour)},
        ${state === "revoked" ? new Date(baseNow.getTime() - 60_000) : null}
      )
    `;
  }

  // An operator with a live session, the given activated roles, and one user-verified passkey of
  // the ops host with sign_count 0 (or, with `legacy`, one with no rp_id).
  async function newOperator(
    label: string,
    roles: string[],
    options: { legacy?: boolean } = {},
  ): Promise<Operator> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    addresses.push(email);
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    for (const roleKey of roles) {
      await insertGrant(userId, roleKey, "activated");
    }
    const credential: Credential = {
      id: new Uint8Array(Buffer.from(newId())),
      signer: newSigner(),
    };
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(credential.id)}, ${Buffer.from(credential.signer.cose)},
        0, ${options.legacy === true ? null : OPS_RP_ID}, true, ${baseNow}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: baseNow,
      kind: "operator",
      absoluteExpiresAt: new Date(baseNow.getTime() + 8 * 3_600_000),
    });
    return { userId, email, token: session.accessToken, credential };
  }

  // The staff member a reset targets: an address, TOTP, a tenant session and every other factor.
  async function newTarget(label: string): Promise<{ userId: string; email: string }> {
    const email = `${label}-${newId().slice(-8)}@users.example.test`;
    addresses.push(email);
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, baseNow);
    userIds.push(session.userId);
    for (const code of ["a", "b"]) {
      await direct`
        insert into identity.backup_codes (id, user_id, code_hash, created_at)
        values (${newId()}, ${session.userId}, ${Buffer.from(`${code}-${newId()}`)}, ${baseNow})
      `;
    }
    for (const rpId of [ADMIN_RP_ID, null, OPS_RP_ID]) {
      await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${session.userId}, ${Buffer.from(newId())}, ${Buffer.from(newId())}, 0,
          ${rpId}, false, ${baseNow}
        )
      `;
    }
    return { userId: session.userId, email };
  }

  async function snapshot(userId: string): Promise<Snapshot> {
    const totp = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.totp_credentials where user_id = ${userId}
    `;
    const backup = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.backup_codes where user_id = ${userId}
    `;
    const passkeys = await direct<{ rp_id: string | null }[]>`
      select rp_id from identity.passkey_credentials where user_id = ${userId}
    `;
    const sessions = await direct<{ kind: string; revoked_at: Date | null }[]>`
      select kind, revoked_at from identity.sessions where user_id = ${userId}
    `;
    const resetEvents = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.second_factor_events
      where user_id = ${userId} and event in ('reset_by_admin', 'reset_by_support')
    `;
    const operatorEvents = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.operator_events
      where target_user_id = ${userId} and action = 'second_factor_reset'
    `;
    const records = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.support_reset_records r
      join identity.operator_events e on e.id = r.operator_event_id
      where e.target_user_id = ${userId}
    `;
    return {
      totp: totp[0]?.n ?? 0,
      backup: backup[0]?.n ?? 0,
      passkeys: passkeys.map((row) => row.rp_id ?? "legacy").sort(),
      sessions: sessions
        .map((row) => `${row.kind}:${row.revoked_at === null ? "live" : "ended"}`)
        .sort(),
      resetEvents: resetEvents[0]?.n ?? 0,
      operatorEvents: operatorEvents[0]?.n ?? 0,
      records: records[0]?.n ?? 0,
    };
  }

  async function challengeState(challenge: string): Promise<{ id: string; consumed: boolean }> {
    const rows = await direct<{ id: string; consumed_at: Date | null }[]>`
      select id, consumed_at from identity.passkey_challenges
      where challenge = ${Buffer.from(bytesFrom(challenge))}
    `;
    expect(rows).toHaveLength(1);
    return { id: rows[0]?.id ?? "", consumed: rows[0]?.consumed_at !== null };
  }

  // The options route, then the answer's challenge.
  async function begin(operator: Operator, list?: GateRoute[]): Promise<string> {
    const answer = await post(OPTIONS_PATH, { token: operator.token, routes: list });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    const parsed = passkeyAuthenticateOptionsAnswer.parse(JSON.parse(answer.text));
    expect(parsed.rpId).toBe(OPS_RP_ID);
    const state = await challengeState(parsed.challenge);
    challengeIds.push(state.id);
    return parsed.challenge;
  }

  async function reset(
    operator: Operator,
    input: {
      email: string;
      ticketReference?: string;
      assertion: AssertionBody;
      origin?: string | null | undefined;
    },
  ): Promise<Answer> {
    return post(RESET_PATH, {
      token: operator.token,
      origin: input.origin,
      body: {
        email: input.email,
        ticketReference: input.ticketReference ?? TICKET,
        assertion: input.assertion,
      },
    });
  }

  // A reset with a challenge made just before and answered by the operator's own passkey.
  async function resetWithFreshCheck(
    operator: Operator,
    input: { email: string; ticketReference?: string; origin?: string | null },
  ): Promise<Answer> {
    const challenge = await begin(operator);
    return reset(operator, { ...input, assertion: assertionFor(operator.credential, challenge) });
  }

  // A schema-valid assertion that no credential or challenge answers.
  function wrongAssertion(): AssertionBody {
    return {
      credentialId: b64(new Uint8Array(Buffer.from(newId()))),
      clientDataJSON: b64(new Uint8Array(Buffer.from(newId()))),
      authenticatorData: b64(new Uint8Array(Buffer.from(newId()))),
      signature: b64(new Uint8Array(Buffer.from(newId()))),
    };
  }

  const orgX = newId();
  const orgY = newId();
  const communityX = newId();
  const communityY = newId();
  const scopeX: Scope = { orgId: orgX, communityId: communityX };
  const scopeY: Scope = { orgId: orgY, communityId: communityY };
  const scopes: Scope[] = [scopeX, scopeY];

  // A membership and a grant for `userId`, written as the owner of the tables (migrator), as the
  // migration tests do, so no organisation owner is needed in the fixture.
  async function addMembership(scope: Scope, userId: string): Promise<void> {
    await direct.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`
        insert into app.organisation_members (org_id, user_id, source, created_at)
        values (${scope.orgId}, ${userId}, 'provision', now())
      `;
    });
  }

  async function addGrant(
    scope: Scope,
    userId: string,
    roleKey: "community_admin" | "staff",
  ): Promise<void> {
    await direct.begin(async (tx) => {
      await tx.unsafe("set local role migrator");
      await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
      await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
      await tx`
        insert into app.community_role_grants (id, org_id, community_id, user_id, role_key)
        values (${newId()}, ${scope.orgId}, ${scope.communityId}, ${userId}, ${roleKey})
      `;
    });
  }

  // Person P: TOTP, an admin-rp passkey, a legacy passkey, an ops-rp passkey, backup codes and a
  // tenant session (newTarget), and in each of two organisations a membership with a
  // community_admin and a staff grant.
  async function newFixtureTarget(label: string): Promise<FixtureTarget> {
    const target = await newTarget(label);
    for (const scope of scopes) {
      await addMembership(scope, target.userId);
      await addGrant(scope, target.userId, "community_admin");
      await addGrant(scope, target.userId, "staff");
    }
    return target;
  }

  async function grantsOf(scope: Scope, userId: string): Promise<Grant[]> {
    return withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<Grant[]>`
          select id::text as id, role_key from app.community_role_grants
          where user_id = ${userId}::uuid
          order by role_key, id
        `,
    );
  }

  async function allGrantsOf(userId: string): Promise<Grant[][]> {
    return [await grantsOf(scopeX, userId), await grantsOf(scopeY, userId)];
  }

  // The support audit actions about P in one organisation, in order.
  async function supportActions(scope: Scope, userId: string): Promise<string[]> {
    const rows = await withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<{ action: string; target_ids: string[] }[]>`
          select action, target_ids::text[] as target_ids from app.audit_events
          where action in (${STARTED}, ${REVOKED})
          order by seq
        `,
    );
    return rows.filter((row) => row.target_ids.includes(userId)).map((row) => row.action);
  }

  async function eventsOf(userId: string): Promise<string[]> {
    const rows = await direct<{ id: string }[]>`
      select id::text as id from identity.operator_events
      where target_user_id = ${userId} and action = 'second_factor_reset'
      order by id
    `;
    return rows.map((row) => row.id);
  }

  async function setupCodeRows(userId: string): Promise<number> {
    const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.setup_codes where user_id = ${userId}
    `;
    return rows[0]?.n ?? 0;
  }

  async function markedAt(userId: string): Promise<Date | null> {
    const rows = await direct<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${userId}
    `;
    return rows[0]?.setup_code_required_at ?? null;
  }

  // An AFTER INSERT trigger on app.audit_events that, for P's reset_started_by_support row (inside
  // S2), gives P a user-verified passkey of another site, so it is there when S3 runs.
  async function addLeftoverPasskeyDuringS2(sentinel: string): Promise<void> {
    await direct.unsafe(`
      create function app.test_passkey_between() returns trigger
      language plpgsql security definer as $$
      begin
        if NEW.action = '${STARTED}' and NEW.target_ids::text[] @> array['${sentinel}']::text[] then
          insert into identity.passkey_credentials (
            id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
          )
          select '${newId()}'::uuid, '${sentinel}'::uuid, convert_to('${newId()}', 'UTF8'),
                 convert_to('${newId()}', 'UTF8'), 0, 'other.example.test', true, now()
          where not exists (
            select 1 from identity.passkey_credentials p
            where p.user_id = '${sentinel}'::uuid and p.rp_id = 'other.example.test'
          );
        end if;
        return NEW;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_passkey_between after insert on app.audit_events
      for each row execute function app.test_passkey_between()
    `);
  }

  async function supportResetRows(
    userId: string,
  ): Promise<{ event: string; operator_event_id: string | null }[]> {
    return direct<{ event: string; operator_event_id: string | null }[]>`
      select event, operator_event_id::text as operator_event_id
      from identity.second_factor_events
      where user_id = ${userId} and event = 'reset_by_support'
      order by operator_event_id
    `;
  }

  // Runs one of the runbook queries as written above.
  async function listed(query: string): Promise<string[]> {
    const rows = await direct.unsafe<{ id: string }[]>(query);
    return rows.map((row) => row.id);
  }

  async function dropSeams(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_fail_s2 on app.audit_events");
    await direct.unsafe("drop function if exists app.test_fail_s2()");
    await direct.unsafe("drop trigger if exists test_grant_between on app.audit_events");
    await direct.unsafe("drop function if exists app.test_grant_between()");
    await direct.unsafe("drop trigger if exists test_fail_s3 on identity.second_factor_events");
    await direct.unsafe("drop function if exists identity.test_fail_s3()");
  }

  // P7, forced S2 failure: a BEFORE INSERT trigger on app.audit_events that raises when target_ids
  // holds the sentinel P. Created by the test on the test database only, dropped in afterEach.
  async function forceS2Failure(sentinel: string): Promise<void> {
    await direct.unsafe(`
      create function app.test_fail_s2() returns trigger language plpgsql as $$
      begin
        if NEW.target_ids::text[] @> array['${sentinel}']::text[] then
          raise exception '${SEAM_TEXT}';
        end if;
        return NEW;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_fail_s2 before insert on app.audit_events
      for each row execute function app.test_fail_s2()
    `);
  }

  // P7, forced S3 failure: a BEFORE INSERT trigger on identity.second_factor_events that raises
  // when the user is the sentinel P and the event is reset_by_support.
  async function forceS3Failure(sentinel: string): Promise<void> {
    await direct.unsafe(`
      create function identity.test_fail_s3() returns trigger language plpgsql as $$
      begin
        if NEW.user_id = '${sentinel}'::uuid and NEW.event = 'reset_by_support' then
          raise exception '${SEAM_TEXT}';
        end if;
        return NEW;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_fail_s3 before insert on identity.second_factor_events
      for each row execute function identity.test_fail_s3()
    `);
  }

  async function dropS3Failure(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_fail_s3 on identity.second_factor_events");
    await direct.unsafe("drop function if exists identity.test_fail_s3()");
  }

  // P7, a grant activated between S1 and S3 (pin 42): an AFTER INSERT trigger on app.audit_events
  // that, for P's reset_started_by_support row, inserts an activated operator grant for P. It runs
  // inside S2, so S3 sees the grant. Security definer: the app role cannot write identity.
  async function activateGrantDuringS2(sentinel: string): Promise<void> {
    const grantedAt = new Date(baseNow.getTime() - 2 * 3_600_000).toISOString();
    const expiredAt = new Date(baseNow.getTime() - 3_600_000).toISOString();
    await direct.unsafe(`
      create function app.test_grant_between() returns trigger
      language plpgsql security definer as $$
      begin
        if NEW.action = '${STARTED}' and NEW.target_ids::text[] @> array['${sentinel}']::text[] then
          insert into identity.operator_grants (
            id, user_id, role_key, enrolment_code_hash, granted_at,
            enrolment_expires_at, activated_at
          )
          select '${newId()}'::uuid, '${sentinel}'::uuid, 'platform_support',
                 convert_to('${newId()}', 'UTF8'),
                 '${grantedAt}'::timestamptz, '${expiredAt}'::timestamptz, '${expiredAt}'::timestamptz
          where not exists (
            select 1 from identity.operator_grants g
            where g.user_id = '${sentinel}'::uuid and g.revoked_at is null
          );
        end if;
        return NEW;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_grant_between after insert on app.audit_events
      for each row execute function app.test_grant_between()
    `);
  }

  beforeAll(async () => {
    const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;
    await dropSeams();
    routes = opsRoutes(depsWith());
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values
          (${orgX}::uuid, ${`of-org-x-${newId().slice(-8)}`}, 'au', 'implicit'),
          (${orgY}::uuid, ${`of-org-y-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values
          (${communityX}::uuid, ${orgX}::uuid, ${`of-com-x-${newId().slice(-8)}`}, 'au'),
          (${communityY}::uuid, ${orgY}::uuid, ${`of-com-y-${newId().slice(-8)}`}, 'au')
      `;
    });
  });

  beforeEach(() => {
    currentTime = baseNow;
    permissions = undefined;
    logged = [];
    notice.calls = [];
    notice.onSend = undefined;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await dropSeams();
  });

  afterAll(async () => {
    await dropSeams();
    // The grants and memberships this file made, as the owner of the tables. The audit rows are
    // append-only (the app role cannot change them), and the organisations stay, as in OR.
    for (const scope of scopes) {
      await direct.begin(async (tx) => {
        await tx.unsafe("set local role migrator");
        await tx`select set_config('app.org_id', ${scope.orgId}, true)`;
        await tx`select set_config('app.community_id', ${scope.communityId}, true)`;
        await tx.unsafe("delete from app.community_role_grants where user_id = any($1::uuid[])", [
          userIds,
        ]);
        await tx.unsafe("delete from app.organisation_members where user_id = any($1::uuid[])", [
          userIds,
        ]);
      });
    }
    // Other suites clear identity.users, and a row that refers to a user would block that.
    await direct.unsafe(
      `delete from identity.support_reset_records where operator_event_id in (
         select id from identity.operator_events
         where user_id = any($1::uuid[]) or target_user_id = any($1::uuid[]))`,
      [userIds],
    );
    await direct.unsafe(
      "delete from identity.second_factor_events where user_id = any($1::uuid[]) or actor_user_id = any($1::uuid[])",
      [userIds],
    );
    await direct.unsafe(
      "delete from identity.operator_events where user_id = any($1::uuid[]) or target_user_id = any($1::uuid[])",
      [userIds],
    );
    for (const table of [
      "operator_grants",
      "setup_codes",
      "backup_codes",
      "totp_credentials",
      "passkey_credentials",
      "passkey_challenges",
      "sessions",
    ]) {
      await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
        userIds,
      ]);
    }
    await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
      challengeIds,
    ]);
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("pin 41: a forced failure at S2 answers 500, changes nothing of P's but the operator event, and query (a) lists it", async () => {
    const operator = await newOperator("s2-operator", ["platform_security"]);
    const target = await newFixtureTarget("s2-target");
    const before = await snapshot(target.userId);
    const grantsBefore = await allGrantsOf(target.userId);
    for (const grants of grantsBefore) {
      expect(grants.map((grant) => grant.role_key)).toEqual(["community_admin", "staff"]);
    }
    expect(before.totp).toBe(1);
    expect(before.sessions).toContain("tenant:live");

    await forceS2Failure(target.userId);
    const answer = await resetWithFreshCheck(operator, { email: target.email });
    expectEmpty(answer, 500);

    // Factors, sessions and grants are all as they were; only the operator event is new.
    expect(await snapshot(target.userId)).toEqual({
      ...before,
      operatorEvents: before.operatorEvents + 1,
    });
    expect(await allGrantsOf(target.userId)).toEqual(grantsBefore);
    for (const scope of scopes) {
      expect(await supportActions(scope, target.userId)).toEqual([]);
    }
    expect(await supportResetRows(target.userId)).toEqual([]);
    expect(notice.calls).toEqual([]);
    expect(logged).toEqual(["ops_second_factor_reset_failed:s2"]);

    // The operator event is there, and runbook query (a) lists it and query (b) does not.
    const events = await eventsOf(target.userId);
    expect(events).toHaveLength(1);
    expect(await listed(RUNBOOK_QUERY_A)).toContain(events[0]);
    expect(await listed(RUNBOOK_QUERY_B)).not.toContain(events[0]);

    // The operator's retry, once the fault is gone, is a new event and completes.
    await dropSeams();
    expectCode(await resetWithFreshCheck(operator, { email: target.email }));
    const retried = await eventsOf(target.userId);
    expect(retried).toHaveLength(2);
    const retry = retried.find((id) => id !== events[0]);
    expect(await listed(RUNBOOK_QUERY_A)).toContain(events[0]);
    expect(await listed(RUNBOOK_QUERY_A)).not.toContain(retry);
  });

  it("a forced failure at S3 answers 500 after S2 committed: grants gone, factors and sessions kept, query (b) lists the event, the retry completes", async () => {
    const operator = await newOperator("s3-operator", ["platform_security"]);
    const target = await newFixtureTarget("s3-target");
    const before = await snapshot(target.userId);
    expect(before.totp).toBe(1);
    expect(before.sessions).toContain("tenant:live");

    await forceS3Failure(target.userId);
    const answer = await resetWithFreshCheck(operator, { email: target.email });
    expectEmpty(answer, 500);
    expect(logged).toEqual(["ops_second_factor_reset_failed:s3"]);
    expect(notice.calls).toEqual([]);

    // S2 committed: the community_admin grants are gone, the staff grants stay, and each
    // organisation has the started row and the removal row.
    for (const grants of await allGrantsOf(target.userId)) {
      expect(grants.map((grant) => grant.role_key)).toEqual(["staff"]);
    }
    for (const scope of scopes) {
      expect(await supportActions(scope, target.userId)).toEqual([STARTED, REVOKED]);
    }
    // S3 rolled back: factors, passkeys and sessions are as they were, no reset_by_support row.
    expect(await snapshot(target.userId)).toEqual({
      ...before,
      operatorEvents: before.operatorEvents + 1,
      records: before.records + 1,
    });
    expect(await supportResetRows(target.userId)).toEqual([]);
    expect(await setupCodeRows(target.userId)).toBe(0);
    expect(await markedAt(target.userId)).toBeNull();

    // Runbook query (b) lists the event; query (a) does not.
    const events = await eventsOf(target.userId);
    expect(events).toHaveLength(1);
    const first = events[0] ?? "";
    expect(await listed(RUNBOOK_QUERY_B)).toContain(first);
    expect(await listed(RUNBOOK_QUERY_A)).not.toContain(first);

    // The operator's retry is a new event E2. It completes, and the notice goes out once.
    await dropS3Failure();
    // The retry happens later, so its reset_by_support row is later than E1 (the tests' clock
    // is fixed unless a test moves it).
    currentTime = new Date(baseNow.getTime() + 60_000);
    expectCode(await resetWithFreshCheck(operator, { email: target.email }));
    const retried = await eventsOf(target.userId);
    expect(retried).toHaveLength(2);
    expect(retried).toContain(first);
    const second = retried.find((id) => id !== first) ?? "";
    expect(second).not.toBe("");
    expect(await supportResetRows(target.userId)).toEqual([
      { event: "reset_by_support", operator_event_id: second },
    ]);
    const after = await snapshot(target.userId);
    expect(after.totp).toBe(0);
    expect(after.backup).toBe(0);
    expect(after.passkeys).toEqual([OPS_RP_ID]);
    expect(await setupCodeRows(target.userId)).toBe(1);
    expect(notice.calls).toEqual([{ to: target.email, kind: "reset_by_support" }]);

    // Query (b) lists events with a recorded-event row, no second_factor_events row that names the
    // event, and no later reset_by_support row for the person. E2 pairs with its own row, and E1's
    // person was reset by support after E1, so after the retry (b) lists neither. Query (a) lists
    // neither either.
    const stoppedAtS3 = await listed(RUNBOOK_QUERY_B);
    expect(stoppedAtS3).not.toContain(first);
    expect(stoppedAtS3).not.toContain(second);
    const stoppedAtS2 = await listed(RUNBOOK_QUERY_A);
    expect(stoppedAtS2).not.toContain(first);
    expect(stoppedAtS2).not.toContain(second);
  });

  it("pin 42: a grant activated between S1 and S3 gives 422 operator_target and leaves P's factors untouched", async () => {
    const operator = await newOperator("grant-operator", ["platform_security"]);
    const target = await newFixtureTarget("grant-target");
    const before = await snapshot(target.userId);
    expect(before.totp).toBe(1);

    await activateGrantDuringS2(target.userId);
    const answer = await resetWithFreshCheck(operator, { email: target.email });
    expectError(answer, 422, "operator_target");

    // The seam ran inside S2 and P now holds a live operator grant.
    const live = await direct<{ role_key: string }[]>`
      select role_key from identity.operator_grants
      where user_id = ${target.userId} and revoked_at is null and activated_at is not null
    `;
    expect(live).toEqual([{ role_key: "platform_support" }]);

    // Factors and sessions are untouched; the grants S2 removed stay removed (the safe side).
    expect(await snapshot(target.userId)).toEqual({
      ...before,
      operatorEvents: before.operatorEvents + 1,
      records: before.records + 1,
    });
    expect(await supportResetRows(target.userId)).toEqual([]);
    for (const grants of await allGrantsOf(target.userId)) {
      expect(grants.map((grant) => grant.role_key)).toEqual(["staff"]);
    }
    expect(notice.calls).toEqual([]);
    expect(logged).toEqual([]);

    // S3 stopped, so runbook query (b) lists the event; the runbook says not to replay it.
    const events = await eventsOf(target.userId);
    expect(events).toHaveLength(1);
    expect(await listed(RUNBOOK_QUERY_B)).toContain(events[0]);
  });

  it("a leftover passkey that appears between S1 and S3 rolls S3 back in full: no code, factors kept, the grants S2 removed stay removed", async () => {
    const operator = await newOperator("late-operator", ["platform_security"]);
    const target = await newFixtureTarget("late-target");
    const before = await snapshot(target.userId);

    await addLeftoverPasskeyDuringS2(target.userId);
    const answer = await resetWithFreshCheck(operator, { email: target.email });
    expectEmpty(answer, 500);
    expect(logged).toEqual(["ops_second_factor_reset_failed:s3"]);
    expect(notice.calls).toEqual([]);

    // The seam's passkey is the only change to the factors and sessions.
    expect(await snapshot(target.userId)).toEqual({
      ...before,
      passkeys: [...before.passkeys, "other.example.test"].sort(),
      operatorEvents: before.operatorEvents + 1,
      records: before.records + 1,
    });
    expect(await supportResetRows(target.userId)).toEqual([]);
    expect(await setupCodeRows(target.userId)).toBe(0);
    expect(await markedAt(target.userId)).toBeNull();
    for (const grants of await allGrantsOf(target.userId)) {
      expect(grants.map((grant) => grant.role_key)).toEqual(["staff"]);
    }
    const events = await eventsOf(target.userId);
    expect(await listed(RUNBOOK_QUERY_B)).toContain(events[0]);
    expect(await listed(RUNBOOK_QUERY_A)).not.toContain(events[0]);

    // The next attempt stops at S1 and writes nothing.
    await dropSeams();
    expectError(
      await resetWithFreshCheck(operator, { email: target.email }),
      409,
      "other_passkey_remains",
    );
    expect(await eventsOf(target.userId)).toEqual(events);
  });

  it("pin 43: an enrolment session of P, with no live grant left, is still live after a support reset", async () => {
    const operator = await newOperator("enrol-operator", ["platform_security"]);
    const target = await newFixtureTarget("enrol-target");
    // Fixture: enrolment started (an open grant and an enrolment session), then the grant revoked,
    // so S1 and S3 see no live operator grant. An operator session row stays as well.
    await insertGrant(target.userId, "platform_support", "open");
    await createSession(identity, kms, KEY_ARN, {
      userId: target.userId,
      now: baseNow,
      kind: "enrolment",
    });
    await createSession(identity, kms, KEY_ARN, {
      userId: target.userId,
      now: baseNow,
      kind: "operator",
      absoluteExpiresAt: new Date(baseNow.getTime() + 3_600_000),
    });
    await direct`
      update identity.operator_grants set revoked_at = ${baseNow}
      where user_id = ${target.userId} and revoked_at is null
    `;
    const kept = async (): Promise<{ kind: string; revoked_at: Date | null }[]> =>
      direct<{ kind: string; revoked_at: Date | null }[]>`
        select kind, revoked_at from identity.sessions
        where user_id = ${target.userId} and kind in ('enrolment', 'operator')
        order by kind
      `;
    const before = await kept();
    expect(before.map((row) => row.kind)).toEqual(["enrolment", "operator"]);
    expect(before.every((row) => row.revoked_at === null)).toBe(true);

    expectCode(await resetWithFreshCheck(operator, { email: target.email }));

    // The tenant sessions ended, and the enrolment and operator sessions did not.
    const tenant = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.sessions
      where user_id = ${target.userId} and kind in ('tenant', 'second_factor') and revoked_at is null
    `;
    expect(tenant[0]?.n).toBe(0);
    expect(await kept()).toEqual(before);
  });

  it("pin 68: no body or log line of either route, in any answer, carries an address, the ticket, SQL, a hostname or a stack", async () => {
    const consoleLines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(
          args.map((arg) => (typeof arg === "string" ? arg : inspect(arg))).join(" "),
        );
      });
    }

    const operator = await newOperator("log-operator", ["platform_security"]);
    const supportOnly = await newOperator("log-support", ["platform_support"]);
    const okTarget = await newFixtureTarget("log-ok");
    const s2Target = await newFixtureTarget("log-s2");
    const s3Target = await newFixtureTarget("log-s3");
    const quietTarget = await newFixtureTarget("log-quiet");
    const operatorTarget = await newFixtureTarget("log-optarget");
    await insertGrant(operatorTarget.userId, "platform_support", "activated");
    const unknown = `nobody-${newId().slice(-8)}@users.example.test`;
    await forceS2Failure(s2Target.userId);
    await forceS3Failure(s3Target.userId);

    const noNotice = opsRoutes(depsWith({ notice: undefined }));
    const noNoticeChallenge = await begin(operator, noNotice);

    type Case = { name: string; answer: Answer; status: number; carriesHost: boolean };
    const cases: Case[] = [];
    const add = async (
      name: string,
      status: number,
      run: () => Promise<Answer>,
      carriesHost = false,
    ): Promise<void> => {
      cases.push({ name, answer: await run(), status, carriesHost });
    };

    // The options route: 401, 403 (role), 403 (origin) and 200 (its body names the ops relying
    // party, which a challenge needs, so only the hostname check skips it).
    await add("options 401", 401, () => post(OPTIONS_PATH));
    await add("options 403 role", 403, () => post(OPTIONS_PATH, { token: supportOnly.token }));
    await add("options 403 origin", 403, () =>
      post(OPTIONS_PATH, { token: operator.token, origin: "https://other.example.test" }),
    );
    await add("options 200", 200, () => post(OPTIONS_PATH, { token: operator.token }), true);

    // The reset route: every refusal, both forced 500s, the unconfigured 500 and a success.
    await add("reset 401", 401, () => post(RESET_PATH, { body: {} }));
    await add("reset 403 role", 403, () =>
      reset(supportOnly, { email: okTarget.email, assertion: wrongAssertion() }),
    );
    await add("reset 403 origin", 403, () =>
      reset(operator, {
        email: okTarget.email,
        assertion: wrongAssertion(),
        origin: "https://other.example.test",
      }),
    );
    await add("reset 400 ticket", 400, () =>
      resetWithFreshCheck(operator, { email: okTarget.email, ticketReference: "ab" }),
    );
    await add("reset 400 address", 400, () =>
      post(RESET_PATH, {
        token: operator.token,
        body: { email: "not-an-address", ticketReference: TICKET, assertion: wrongAssertion() },
      }),
    );
    await add("reset 403 fresh_required", 403, () =>
      reset(operator, { email: okTarget.email, assertion: wrongAssertion() }),
    );
    await add("reset 404", 404, () => resetWithFreshCheck(operator, { email: unknown }));
    await add("reset 422 self_reset", 422, () =>
      resetWithFreshCheck(operator, { email: operator.email }),
    );
    await add("reset 422 operator_target", 422, () =>
      resetWithFreshCheck(operator, { email: operatorTarget.email }),
    );
    await add("reset 500 forced S2", 500, () =>
      resetWithFreshCheck(operator, { email: s2Target.email }),
    );
    await add("reset 500 forced S3", 500, () =>
      resetWithFreshCheck(operator, { email: s3Target.email }),
    );
    await add("reset 500 not configured", 500, () =>
      post(RESET_PATH, {
        token: operator.token,
        routes: noNotice,
        body: {
          email: quietTarget.email,
          ticketReference: TICKET,
          assertion: assertionFor(operator.credential, noNoticeChallenge),
        },
      }),
    );
    await add("reset 200", 200, () => resetWithFreshCheck(operator, { email: okTarget.email }));

    const hidden: [string, string][] = [
      ["an address", okTarget.email],
      ["an address", s2Target.email],
      ["an address", s3Target.email],
      ["an address", quietTarget.email],
      ["an address", operatorTarget.email],
      ["an address", unknown],
      ["an address", operator.email],
      ["an address", supportOnly.email],
      ["the ticket reference", TICKET],
      ["a user id", okTarget.userId],
      ["a user id", s2Target.userId],
      ["a user id", s3Target.userId],
      ["a user id", operatorTarget.userId],
      ["an organisation id", orgX],
      ["an organisation id", orgY],
      ["a community id", communityX],
      ["a community id", communityY],
      ["the test trigger's message", SEAM_TEXT],
    ];
    const hostnames = [OPS_HOSTNAME, new URL(ADMIN_ORIGIN).hostname, "127.0.0.1", "localhost"];
    const sqlText = [
      /\b(select|insert|update|delete)\b[^\n]*\b(from|into|set|where|values)\b/i,
      /\b(identity|app|platform)\.[a-z_]{3,}/i,
      /\b(operator_events|support_reset_records|second_factor_events|audit_events)\b/i,
      /\b(syntax error|violates|constraint|relation ")/i,
    ];
    const stack = [/\n\s+at\s/, /\bat\s+\S+\s+\(\S+:\d+:\d+\)/, /\b\w*Error:/];
    const problems = (text: string, carriesHost: boolean): string[] => {
      const found: string[] = [];
      for (const [label, value] of hidden) {
        if (text.includes(value)) {
          found.push(`carries ${label}`);
        }
      }
      if (!carriesHost) {
        for (const host of hostnames) {
          if (text.includes(host)) {
            found.push("carries a hostname");
          }
        }
      }
      for (const pattern of sqlText) {
        if (pattern.test(text)) {
          found.push(`looks like SQL (${String(pattern)})`);
        }
      }
      for (const pattern of stack) {
        if (pattern.test(text)) {
          found.push(`looks like a stack (${String(pattern)})`);
        }
      }
      return found;
    };

    for (const item of cases) {
      expect(item.answer.status, item.name).toBe(item.status);
      expect(problems(item.answer.text, item.carriesHost), item.name).toEqual([]);
      expect(problems(item.answer.headers, false), `${item.name} headers`).toEqual([]);
    }
    // A log line is a fixed label (letters, digits, underscores and one colon), never free text.
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) {
      expect(line).toMatch(/^[a-z0-9_]+(:[a-z0-9_]+)?$/);
      expect(problems(line, false), line).toEqual([]);
    }
    for (const line of consoleLines) {
      expect(problems(line, false), "console output").toEqual([]);
    }
    // The forced 500s and the unconfigured 500 each logged their own stage.
    expect(logged).toEqual(
      expect.arrayContaining([
        "ops_second_factor_reset_failed:s2",
        "ops_second_factor_reset_failed:s3",
        "ops_second_factor_reset_not_configured",
      ]),
    );
  });
});
