import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import {
  BillingUnavailable,
  deriveState,
  linkSubscription,
  readAccount,
  setMode,
  type PauseBehavior,
  type StripeBilling,
} from "@community-hub/billing";
import {
  opsOrganisationDetailResponse,
  opsPasskeyAuthenticateOptionsResponse,
} from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { findOrCreateUserByEmail, findUserByEmail, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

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
const OPS_ORIGIN = `https://${OPS_HOSTNAME}`;
const ADMIN_ORIGIN = "https://admin.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888877";
const COOKIE = "__Host-ops_at";
const TICKET = "SUP-9001";
const SEAM_TEXT = "test seam forced failure";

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

type Signer = { cose: Uint8Array; sign: (data: Uint8Array) => Uint8Array };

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

function assertionFor(
  credential: { id: Uint8Array; signer: Signer },
  challenge: string,
): AssertionBody {
  const clientData = new TextEncoder().encode(
    JSON.stringify({ type: "webauthn.get", challenge, origin: OPS_ORIGIN }),
  );
  const authData = concat([
    sha256(new TextEncoder().encode(OPS_HOSTNAME)),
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

class MemoryOtpMail implements OtpMail {
  send(): Promise<void> {
    return Promise.resolve();
  }
}

type Credential = { id: Uint8Array; signer: Signer };
type Operator = { userId: string; token: string; credential: Credential };
type Answer = { status: number; text: string; cacheControl: string | null };
type Scope = { orgId: string; communityId: string };

describe("the ops community routes (create, edit and the type list) against Postgres", () => {
  const baseNow = new Date("2026-12-08T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let logged: string[] = [];
  let failAppCheckouts = 0;
  let failModeWrite = false;
  const userIds: string[] = [];
  const challengeIds: string[] = [];
  const orgIds: string[] = [];
  const typeKeys: string[] = [];
  let admin: Operator;
  let support: Operator;
  const tag = newId().replaceAll("-", "").slice(-8);

  // A Stripe that keeps pause state and quantity per subscription and never touches the network. A
  // test sets failPause, failRetrieve or failQuantity to make the next call fail.
  const stripeState = {
    pause: new Map<string, PauseBehavior | null>(),
    calls: [] as { subscriptionId: string; behavior: PauseBehavior | null; key: string }[],
    failPause: false,
    failRetrieve: false,
    quantity: new Map<string, number>(),
    quantityCalls: [] as Parameters<StripeBilling["updateQuantity"]>[0][],
    failQuantity: false,
  };
  const stripePort = {
    retrieveSubscription: async (id: string) => {
      if (stripeState.failRetrieve) {
        throw new BillingUnavailable("STRIPE_CONNECTION");
      }
      return {
        id,
        customerId: "cus_fake",
        status: "active",
        lookupKey: "starter_monthly",
        quantity: stripeState.quantity.get(id) ?? 1,
        currentPeriodEnd: null,
        trialEnd: null,
        taxRateId: null,
        organisationIdMetadata: null,
        priceId: "price_test_1",
        planKeyTag: null,
        pauseCollection: stripeState.pause.get(id) ?? null,
      };
    },
    setPauseCollection: async (id: string, behavior: PauseBehavior | null, key: string) => {
      if (stripeState.failPause) {
        throw new BillingUnavailable("STRIPE_API");
      }
      stripeState.calls.push({ subscriptionId: id, behavior, key });
      stripeState.pause.set(id, behavior);
    },
    updateQuantity: async (input: Parameters<StripeBilling["updateQuantity"]>[0]) => {
      if (stripeState.failQuantity) {
        stripeState.failQuantity = false;
        throw new BillingUnavailable("STRIPE_API");
      }
      stripeState.quantityCalls.push(input);
      stripeState.quantity.set(input.subscriptionId, input.quantity);
    },
  } as unknown as StripeBilling;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(failModeWrite ? (billingWriteFails() as never) : (platform as never));
    }
    if (failAppCheckouts > 0) {
      failAppCheckouts -= 1;
      throw new Error(`app checkout failed: ${SEAM_TEXT}`);
    }
    return run(app as never);
  };

  // The platform handle, except that a statement on the billing accounts table fails.
  function billingWriteFails(): typeof platform {
    return new Proxy(platform, {
      apply(target, self, args: unknown[]) {
        const text = (args[0] as readonly string[] | undefined)?.join("") ?? "";
        if (text.includes("platform.billing_accounts")) {
          throw new Error(SEAM_TEXT);
        }
        return Reflect.apply(target as never, self, args) as unknown;
      },
    });
  }

  function depsWith(): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      stripe: stripePort,
      kms,
      keyArn: KEY_ARN,
      mail: new MemoryOtpMail(),
      now: () => baseNow,
      opsHostname: OPS_HOSTNAME,
      log: (message: string) => {
        logged.push(message);
      },
      adminOrigin: ADMIN_ORIGIN,
    };
  }

  function routeFor(pattern: string): GateRoute {
    const route = routes.find((r) => r.method === "POST" && r.pattern === pattern);
    if (route === undefined) {
      throw new Error(`route ${pattern} is not registered`);
    }
    return route;
  }

  async function post(pattern: string, token: string, body: unknown): Promise<Answer> {
    const route = routeFor(pattern);
    const request = new Request(`http://127.0.0.1${pattern}`, {
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        "x-community-hub-hostname": OPS_HOSTNAME,
        origin: OPS_ORIGIN,
        cookie: `${COOKIE}=${token}`,
      }),
      body: JSON.stringify(body),
    });
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    return {
      status: response.status,
      text: await response.text(),
      cacheControl: response.headers.get("cache-control"),
    };
  }

  async function newOperator(label: string, roleKey: string): Promise<Operator> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${new Date(baseNow.getTime() - 2 * hour)}, ${new Date(baseNow.getTime() - hour)},
        ${new Date(baseNow.getTime() - hour)}, ${null}
      )
    `;
    const credential: Credential = {
      id: new Uint8Array(Buffer.from(newId())),
      signer: newSigner(),
    };
    await direct`
      insert into identity.passkey_credentials (
        id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
      ) values (
        ${newId()}, ${userId}, ${Buffer.from(credential.id)}, ${Buffer.from(credential.signer.cose)},
        0, ${OPS_HOSTNAME}, true, ${baseNow}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now: baseNow,
      kind: "operator",
      absoluteExpiresAt: new Date(baseNow.getTime() + 8 * 3_600_000),
    });
    return { userId, token: session.accessToken, credential };
  }

  async function freshAssertion(operator: Operator): Promise<AssertionBody> {
    const answer = await post("/v1/ops/communities/create/options", operator.token, {});
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  type CreateInput = {
    organisation:
      { new: { name: string; slug: string; several: boolean } } | { existingId: string };
    community: { name: string; slug: string; typeKey: string };
    ownerEmail?: string;
    billingMode?: "self_serve" | "invoiced";
    ticketReference?: string;
  };

  async function create(operator: Operator, input: CreateInput): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post("/v1/ops/communities/create", operator.token, {
      ...input,
      ticketReference: input.ticketReference ?? TICKET,
      assertion,
    });
  }

  async function lifecycleAssertion(operator: Operator): Promise<AssertionBody> {
    const answer = await post("/v1/ops/communities/lifecycle/options", operator.token, {});
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  async function suspend(
    operator: Operator,
    communityId: string,
    overrides: { reason?: string; ticketReference?: string | null } = {},
  ): Promise<Answer> {
    const assertion = await lifecycleAssertion(operator);
    return post("/v1/ops/communities/suspend", operator.token, {
      communityId,
      reason: overrides.reason ?? "non_payment",
      ...(overrides.ticketReference === null
        ? {}
        : { ticketReference: overrides.ticketReference ?? TICKET }),
      assertion,
    });
  }

  async function unsuspend(operator: Operator, communityId: string): Promise<Answer> {
    const assertion = await lifecycleAssertion(operator);
    return post("/v1/ops/communities/unsuspend", operator.token, {
      communityId,
      ticketReference: TICKET,
      assertion,
    });
  }

  async function suspensionOf(communityId: string): Promise<{
    suspended_at: Date | null;
    suspended_reason: string | null;
  }> {
    const rows = await direct<{ suspended_at: Date | null; suspended_reason: string | null }[]>`
      select suspended_at, suspended_reason from platform.communities where id = ${communityId}::uuid
    `;
    return rows[0] ?? { suspended_at: null, suspended_reason: null };
  }

  async function suspensionHistory(
    communityId: string,
  ): Promise<{ action: string; reason: string | null; operator_user_id: string }[]> {
    return direct`
      select action, reason, operator_user_id::text as operator_user_id
      from platform.community_suspension_events
      where community_id = ${communityId}::uuid order by occurred_at, id
    `;
  }

  function names(label: string): { org: string; com: string } {
    const suffix = newId().replaceAll("-", "").slice(-6);
    return { org: `oc-${label}-${tag}-${suffix}-org`, com: `oc-${label}-${tag}-${suffix}-com` };
  }

  function newOrgInput(
    label: string,
    ownerEmail: string,
  ): { input: CreateInput; slugs: { org: string; com: string } } {
    const slugs = names(label);
    return {
      slugs,
      input: {
        organisation: { new: { name: `Org ${label}`, slug: slugs.org, several: false } },
        community: { name: `Community ${label}`, slug: slugs.com, typeKey: "church" },
        ownerEmail,
        // Invoiced behaves as a client with no record does. The tests about the mode set their own.
        billingMode: "invoiced",
      },
    };
  }

  function ownerAddress(label: string): string {
    return `owner-${label}-${tag}@owners.example.test`;
  }

  async function platformRows(slugs: { org: string; com: string }): Promise<{
    organisations: { id: string; name: string | null; kind: string }[];
    communities: {
      id: string;
      organisation_id: string;
      name: string | null;
      type_key: string;
      vertical_pack: string;
    }[];
  }> {
    const organisations = await direct<{ id: string; name: string | null; kind: string }[]>`
      select id::text as id, name, kind from platform.organisations where slug = ${slugs.org}
    `;
    const communities = await direct<
      {
        id: string;
        organisation_id: string;
        name: string | null;
        type_key: string;
        vertical_pack: string;
      }[]
    >`
      select id::text as id, organisation_id::text as organisation_id, name, type_key, vertical_pack
      from platform.communities where slug = ${slugs.com}
    `;
    for (const row of organisations) {
      orgIds.push(row.id);
    }
    return { organisations, communities };
  }

  async function grantRoles(scope: Scope): Promise<{ org: string[]; community: string[] }> {
    return withAppTransaction(app, scope, async (tx) => {
      const org = await tx<{ role_key: string }[]>`
        select role_key from app.organisation_role_grants order by role_key
      `;
      const community = await tx<{ role_key: string }[]>`
        select role_key from app.community_role_grants order by role_key
      `;
      return { org: org.map((r) => r.role_key), community: community.map((r) => r.role_key) };
    });
  }

  async function auditActions(scope: Scope): Promise<
    {
      action: string;
      actor_kind: string;
      actor_id: string | null;
      target_ids: string[];
      purpose: string;
    }[]
  > {
    return withAppTransaction(
      app,
      scope,
      (tx) =>
        tx<
          {
            action: string;
            actor_kind: string;
            actor_id: string | null;
            target_ids: string[];
            purpose: string;
          }[]
        >`
          select action, actor_kind, actor_id::text as actor_id,
                 target_ids::text[] as target_ids, purpose
          from app.audit_events order by seq
        `,
    );
  }

  async function operatorEvents(
    action: string,
    operatorUserId: string,
  ): Promise<
    {
      id: string;
      user_id: string;
      action: string;
      target_user_id: string | null;
      target_organisation_id: string | null;
      target_community_id: string | null;
      ticket_reference: string | null;
      request_id: string | null;
    }[]
  > {
    return direct`
      select id::text as id, user_id::text as user_id, action,
             target_user_id::text as target_user_id,
             target_organisation_id::text as target_organisation_id,
             target_community_id::text as target_community_id,
             ticket_reference, request_id::text as request_id
      from identity.operator_events
      where action = ${action} and user_id = ${operatorUserId}
      order by occurred_at, id
    `;
  }

  async function markOf(email: string): Promise<Date | null> {
    const found = await findUserByEmail(identity, kms, KEY_ARN, { email });
    if (found === null) {
      return null;
    }
    const rows = await identity<{ setup_code_required_at: Date | null }[]>`
      select setup_code_required_at from identity.users where id = ${found.userId}
    `;
    return rows[0]?.setup_code_required_at ?? null;
  }

  async function dropSeams(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_oc_fail_event on identity.operator_events");
    await direct.unsafe("drop function if exists identity.test_oc_fail_event()");
    await direct.unsafe(
      "drop trigger if exists test_oc_fail_grant on app.organisation_role_grants",
    );
    await direct.unsafe("drop function if exists app.test_oc_fail_grant()");
  }

  // Every insert of an organisation role grant fails until the test drops the seam.
  async function failNextGrant(): Promise<void> {
    await dropSeams();
    await direct.unsafe(`
      create function app.test_oc_fail_grant() returns trigger
      language plpgsql security definer as $$
      begin
        raise exception '${SEAM_TEXT}';
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_oc_fail_grant
      before insert on app.organisation_role_grants
      for each row execute function app.test_oc_fail_grant()
    `);
  }

  async function failEventsFor(action: string): Promise<void> {
    await dropSeams();
    await direct.unsafe(`
      create function identity.test_oc_fail_event() returns trigger
      language plpgsql security definer as $$
      begin
        if new.action = '${action}' then
          raise exception '${SEAM_TEXT}';
        end if;
        return new;
      end;
      $$
    `);
    await direct.unsafe(`
      create trigger test_oc_fail_event
      before insert on identity.operator_events
      for each row execute function identity.test_oc_fail_event()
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
    routes = opsRoutes(depsWith());
    admin = await newOperator("oc-admin", "platform_admin");
    support = await newOperator("oc-support", "platform_support");
  });

  beforeEach(() => {
    logged = [];
    failAppCheckouts = 0;
    failModeWrite = false;
    stripeState.pause.clear();
    stripeState.calls.length = 0;
    stripeState.failPause = false;
    stripeState.failRetrieve = false;
    stripeState.quantity.clear();
    stripeState.quantityCalls.length = 0;
    stripeState.failQuantity = false;
  });

  afterEach(async () => {
    await dropSeams();
  });

  afterAll(async () => {
    await dropSeams();
    for (const orgId of orgIds) {
      const communities = await direct<{ id: string }[]>`
        select id::text as id from platform.communities where organisation_id = ${orgId}::uuid
      `;
      for (const community of communities) {
        await direct.begin(async (tx) => {
          await tx.unsafe("set local role migrator");
          await tx`select set_config('app.org_id', ${orgId}, true)`;
          await tx`select set_config('app.community_id', ${community.id}, true)`;
          await tx`delete from app.community_role_grants where org_id = ${orgId}::uuid`;
          await tx`delete from app.organisation_role_grants where org_id = ${orgId}::uuid`;
          await tx`delete from app.organisation_members where org_id = ${orgId}::uuid`;
        });
      }
    }
    if (userIds.length > 0) {
      await direct.unsafe("delete from identity.operator_events where user_id = any($1::uuid[])", [
        userIds,
      ]);
      for (const table of [
        "operator_grants",
        "passkey_credentials",
        "passkey_challenges",
        "sessions",
        "totp_credentials",
        "setup_codes",
      ]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
          userIds,
        ]);
      }
    }
    if (challengeIds.length > 0) {
      await direct.unsafe("delete from identity.passkey_challenges where id = any($1::uuid[])", [
        challengeIds.filter((id) => id !== ""),
      ]);
    }
    for (const orgId of orgIds) {
      await direct`delete from platform.billing_accounts where organisation_id = ${orgId}::uuid`;
      // The platform role cannot delete suspension history (append-only); the migrator can.
      await direct`
        delete from platform.community_suspension_events
        where community_id in (select id from platform.communities where organisation_id = ${orgId}::uuid)
      `;
      await platform`delete from platform.communities where organisation_id = ${orgId}::uuid`;
      await platform`delete from platform.organisations where id = ${orgId}::uuid`;
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("creates a new organisation end to end: platform rows, a marked owner, both grants, the bootstrap audit row and one event", async () => {
    const email = ownerAddress("e2e");
    const { input, slugs } = newOrgInput("e2e", email);
    const answer = await create(admin, input);

    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    const body = JSON.parse(answer.text) as {
      organisationId: string;
      communityId: string;
      owner: string;
    };
    expect(Object.keys(body).sort()).toEqual([
      "billingMode",
      "communityId",
      "organisationId",
      "owner",
    ]);
    expect(body.owner).toBe("marked");

    const rows = await platformRows(slugs);
    expect(rows.organisations).toEqual([
      { id: body.organisationId, name: "Org e2e", kind: "implicit" },
    ]);
    expect(rows.communities).toEqual([
      {
        id: body.communityId,
        organisation_id: body.organisationId,
        name: "Community e2e",
        type_key: "church",
        vertical_pack: "faith-church",
      },
    ]);

    // The owner's account was created marked, in the transaction that created it.
    expect(await markOf(email)).toBeInstanceOf(Date);
    const scope = { orgId: body.organisationId, communityId: body.communityId };
    expect(await grantRoles(scope)).toEqual({ org: ["org_owner"], community: ["community_admin"] });
    const audit = await auditActions(scope);
    expect(audit.map((a) => a.action)).toEqual(["access.owner.bootstrapped"]);

    const events = (await operatorEvents("community_create", admin.userId)).filter(
      (e) => e.target_community_id === body.communityId,
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "community_create",
      target_organisation_id: body.organisationId,
      target_community_id: body.communityId,
      ticket_reference: TICKET,
      target_user_id: null,
      request_id: REQUEST_ID,
    });
  });

  it("never puts the owner's address in a response, a log line, an operator event or the audit rows (spec setting 8)", async () => {
    const email = ownerAddress("scan");
    const { input, slugs } = newOrgInput("scan", email);
    const first = await create(admin, input);
    // Every kind of answer: created, owner_unavailable (a different address), a bad slug.
    const other = await create(admin, {
      ...input,
      ownerEmail: ownerAddress("scan-other"),
    });
    const bad = await create(admin, {
      organisation: { new: { name: "x", slug: "x", several: false } },
      community: { name: "y", slug: "y", typeKey: "church" },
      ownerEmail: email,
      billingMode: "invoiced",
    });
    expect(first.status).toBe(200);
    expect(other.status).toBe(409);
    expect(bad.status).toBe(400);

    const needles = [
      email,
      ownerAddress("scan-other"),
      email.split("@")[0] ?? "",
      "owners.example",
    ];
    for (const text of [first.text, other.text, bad.text, logged.join("\n"), inspect(logged)]) {
      for (const needle of needles) {
        expect(text).not.toContain(needle);
      }
    }
    const events = await direct<Record<string, unknown>[]>`
      select * from identity.operator_events where user_id = ${admin.userId}
    `;
    const body = JSON.parse(first.text) as { organisationId: string; communityId: string };
    const audit = await auditActions({ orgId: body.organisationId, communityId: body.communityId });
    for (const text of [JSON.stringify(events), JSON.stringify(audit)]) {
      for (const needle of needles) {
        expect(text).not.toContain(needle);
      }
    }
    await platformRows(slugs);
  });

  it("answers the same owner_unavailable body for an address with a factor and for another owner, and writes no grant (spec settings 6 and 3)", async () => {
    // An address that already has a second factor.
    const secured = ownerAddress("factor");
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, secured, baseNow);
    userIds.push(session.userId);
    const securedInput = newOrgInput("factor", secured);
    const inUse = await create(admin, securedInput.input);
    const securedRows = await platformRows(securedInput.slugs);

    // A resumed create whose organisation already has a different owner.
    const first = ownerAddress("first");
    const firstInput = newOrgInput("other", first);
    expect((await create(admin, firstInput.input)).status).toBe(200);
    const other = await create(admin, { ...firstInput.input, ownerEmail: ownerAddress("second") });
    const otherRows = await platformRows(firstInput.slugs);

    expect(inUse.status).toBe(409);
    expect(other.status).toBe(409);
    expect(inUse.text).toBe(other.text);
    expect(JSON.parse(inUse.text)).toEqual({ error: "owner_unavailable" });
    expect(inUse.cacheControl).toBe("no-store");

    // The organisation and community exist for the factor case, but nobody owns them.
    expect(securedRows.organisations).toHaveLength(1);
    const securedScope = {
      orgId: securedRows.organisations[0]?.id ?? "",
      communityId: securedRows.communities[0]?.id ?? "",
    };
    expect(await grantRoles(securedScope)).toEqual({ org: [], community: [] });
    const members = await withAppTransaction(
      app,
      securedScope,
      (tx) => tx<{ n: number }[]>`select count(*)::int as n from app.organisation_members`,
    );
    expect(members[0]?.n).toBe(0);
    // The secured account was not marked, and the second address never got an account.
    expect(await markOf(secured)).toBeNull();
    expect(await markOf(ownerAddress("second"))).toBeNull();
    // The existing owner is unchanged.
    const otherScope = {
      orgId: otherRows.organisations[0]?.id ?? "",
      communityId: otherRows.communities[0]?.id ?? "",
    };
    expect(await grantRoles(otherScope)).toEqual({
      org: ["org_owner"],
      community: ["community_admin"],
    });
  });

  it("resumes: a second create with the same address after an owner step that failed answers 200 and makes no second organisation", async () => {
    const email = ownerAddress("resume");
    const { input, slugs } = newOrgInput("resume", email);

    // The first attempt makes the platform rows, then the owner step cannot get its connection.
    failAppCheckouts = 1;
    const failed = await create(admin, input);
    expect(failed.status).toBe(500);
    expect(JSON.parse(failed.text)).toEqual({ error: "incomplete" });
    expect(failed.text).not.toContain(SEAM_TEXT);
    expect(logged.join("\n")).not.toContain(email);
    expect(logged.join("\n")).not.toContain(SEAM_TEXT);
    const afterFailure = await platformRows(slugs);
    expect(afterFailure.organisations).toHaveLength(1);
    expect(afterFailure.communities).toHaveLength(1);

    const again = await create(admin, input);
    expect(again.status).toBe(200);
    const body = JSON.parse(again.text) as { organisationId: string; communityId: string };
    // The same rows, not new ones.
    expect(body.organisationId).toBe(afterFailure.organisations[0]?.id);
    expect(body.communityId).toBe(afterFailure.communities[0]?.id);
    const afterResume = await platformRows(slugs);
    expect(afterResume.organisations).toHaveLength(1);
    expect(afterResume.communities).toHaveLength(1);
    expect(await grantRoles({ orgId: body.organisationId, communityId: body.communityId })).toEqual(
      {
        org: ["org_owner"],
        community: ["community_admin"],
      },
    );

    // And a third send, now that the owner is this address, is still 200.
    expect((await create(admin, input)).status).toBe(200);
    // Each attempt wrote its own operator event, naming the same ids.
    const events = (await operatorEvents("community_create", admin.userId)).filter(
      (e) => e.target_community_id === body.communityId,
    );
    expect(events).toHaveLength(3);
    for (const event of events) {
      expect(event.target_organisation_id).toBe(body.organisationId);
    }
  });

  it("resumes after the owner grant itself fails: the answer is incomplete, nothing is granted, and the same body completes it", async () => {
    const email = ownerAddress("grantfail");
    const { input, slugs } = newOrgInput("grantfail", email);
    await failNextGrant();
    const failed = await create(admin, input);
    expect(failed.status).toBe(500);
    expect(JSON.parse(failed.text)).toEqual({ error: "incomplete" });
    expect(failed.text).not.toContain(SEAM_TEXT);
    expect(logged.join("\n")).not.toContain(SEAM_TEXT);
    expect(logged.join("\n")).not.toContain(email);

    const afterFailure = await platformRows(slugs);
    expect(afterFailure.organisations).toHaveLength(1);
    const scope = {
      orgId: afterFailure.organisations[0]?.id ?? "",
      communityId: afterFailure.communities[0]?.id ?? "",
    };
    // The grant rolled back with its transaction. The mark committed first (ADR 0024 point 10).
    expect(await grantRoles(scope)).toEqual({ org: [], community: [] });
    expect(await markOf(email)).toBeInstanceOf(Date);

    // The seam's own delete rolled back with the failed transaction, so the test removes it.
    await dropSeams();
    expect((await create(admin, input)).status).toBe(200);
    expect(await grantRoles(scope)).toEqual({ org: ["org_owner"], community: ["community_admin"] });
    const rows = await platformRows(slugs);
    expect(rows.organisations).toHaveLength(1);
    expect(rows.communities).toHaveLength(1);
  });

  it("refuses the same slug with a different type, name or organisation, and grants nothing elsewhere (spec setting 4)", async () => {
    // A second type, added through the route.
    const typeKey = `chapel-${tag}`;
    typeKeys.push(typeKey);
    const added = await post("/v1/ops/community-types/create", admin.token, {
      key: typeKey,
      label: "Chapel",
      defaultVerticalPack: "faith-church",
    });
    expect(added.status).toBe(201);

    const first = newOrgInput("taken", ownerAddress("taken"));
    const created = await create(admin, first.input);
    expect(created.status).toBe(200);
    const rows = await platformRows(first.slugs);

    const differentType = await create(admin, {
      ...first.input,
      community: { ...first.input.community, typeKey },
    });
    const differentName = await create(admin, {
      ...first.input,
      community: { ...first.input.community, name: "Another name" },
    });
    // The same community slug under a brand new organisation of the attacker's choosing.
    const elsewhere = newOrgInput("elsewhere", ownerAddress("intruder"));
    const otherOrganisation = await create(admin, {
      ...elsewhere.input,
      community: { ...elsewhere.input.community, slug: first.slugs.com },
    });
    for (const answer of [differentType, differentName, otherOrganisation]) {
      expect(answer.status).toBe(409);
      expect(JSON.parse(answer.text)).toEqual({ error: "slug_taken" });
    }
    // The intruder's organisation was not created and the address got no account or grant.
    const intruderRows = await platformRows(elsewhere.slugs);
    expect(intruderRows.organisations).toHaveLength(0);
    expect(await markOf(ownerAddress("intruder"))).toBeNull();
    expect(rows.communities[0]?.type_key).toBe("church");
  });

  it("adds a community to an implicit organisation: it becomes explicit and its owners see tenancy.community.added", async () => {
    const first = newOrgInput("add", ownerAddress("add"));
    const created = await create(admin, first.input);
    expect(created.status).toBe(200);
    const firstBody = JSON.parse(created.text) as { organisationId: string; communityId: string };
    expect((await platformRows(first.slugs)).organisations[0]?.kind).toBe("implicit");

    const secondSlug = `${first.slugs.com}-2`;
    const added = await create(admin, {
      organisation: { existingId: firstBody.organisationId },
      community: { name: "Second parish", slug: secondSlug, typeKey: "church" },
    });
    expect(added.status).toBe(200);
    const addedBody = JSON.parse(added.text) as {
      organisationId: string;
      communityId: string;
      owner: string;
    };
    expect(addedBody.organisationId).toBe(firstBody.organisationId);
    expect(addedBody.owner).toBe("none");
    expect(addedBody.communityId).not.toBe(firstBody.communityId);

    expect((await platformRows(first.slugs)).organisations[0]?.kind).toBe("explicit");

    const scope = { orgId: addedBody.organisationId, communityId: addedBody.communityId };
    const audit = (await auditActions(scope)).filter((a) => a.action === "tenancy.community.added");
    expect(audit).toEqual([
      {
        action: "tenancy.community.added",
        actor_kind: "support",
        actor_id: admin.userId,
        target_ids: [addedBody.communityId],
        purpose: "tenancy.community.added",
      },
    ]);
    // The new community has no grants of its own: an owner adds staff in the admin as today.
    expect(await grantRoles(scope)).toEqual({
      org: ["org_owner"],
      community: [],
    });

    const events = (await operatorEvents("community_create", admin.userId)).filter(
      (e) => e.target_community_id === addedBody.communityId,
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.target_organisation_id).toBe(firstBody.organisationId);

    // A missing organisation is not_found, and an address is refused for an existing one.
    const missing = await create(admin, {
      organisation: { existingId: newId() },
      community: { name: "Nowhere", slug: `${first.slugs.com}-3`, typeKey: "church" },
    });
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.text)).toEqual({ error: "not_found" });
    const withAddress = await create(admin, {
      organisation: { existingId: firstBody.organisationId },
      community: { name: "Third", slug: `${first.slugs.com}-4`, typeKey: "church" },
      ownerEmail: ownerAddress("nope"),
    });
    expect(withAddress.status).toBe(400);
  });

  it("gives a new community every key its organisation's plan holds, and a retry finishes a missed step", async () => {
    const first = newOrgInput("alloc", ownerAddress("alloc"));
    const created = await create(admin, first.input);
    expect(created.status).toBe(200);
    const firstBody = JSON.parse(created.text) as { organisationId: string; communityId: string };
    const planKey = `pl${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        { key: "people.directory", limit: null },
        { key: "module.engagement", limit: null },
      ],
    });
    await assignPlan(platform, { organisationId: firstBody.organisationId, planKey, now: baseNow });
    const keysOf = async (communityId: string): Promise<string[]> =>
      (
        await direct<{ entitlement_key: string }[]>`
          select entitlement_key from platform.community_allocations
          where community_id = ${communityId}::uuid order by entitlement_key
        `
      ).map((row) => row.entitlement_key);
    expect(await keysOf(firstBody.communityId)).toEqual(["module.engagement", "people.directory"]);

    const second = {
      organisation: { existingId: firstBody.organisationId },
      community: { name: "Second parish", slug: `${first.slugs.com}-2`, typeKey: "church" },
    };
    const added = await create(admin, second);
    expect(added.status).toBe(200);
    const addedBody = JSON.parse(added.text) as { communityId: string };
    expect(await keysOf(addedBody.communityId)).toEqual(["module.engagement", "people.directory"]);

    // A step that did not finish: the retry finds the community and completes it.
    await direct`
      delete from platform.community_allocations where community_id = ${addedBody.communityId}::uuid
    `;
    const retried = await create(admin, second);
    expect(retried.status).toBe(200);
    expect(JSON.parse(retried.text)).toMatchObject({ communityId: addedBody.communityId });
    expect(await keysOf(addedBody.communityId)).toEqual(["module.engagement", "people.directory"]);
  });

  it("writes the operator event before the change: when the event cannot be written, nothing is created (spec setting 5)", async () => {
    const { input, slugs } = newOrgInput("evfail", ownerAddress("evfail"));
    await failEventsFor("community_create");
    const answer = await create(admin, input);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(answer.text).not.toContain(SEAM_TEXT);
    const rows = await platformRows(slugs);
    expect(rows.organisations).toHaveLength(0);
    expect(rows.communities).toHaveLength(0);
    expect(await markOf(ownerAddress("evfail"))).toBeNull();
    expect(logged.join("\n")).not.toContain(SEAM_TEXT);

    await failEventsFor("organisation_update");
    const target = newOrgInput("evfail2", ownerAddress("evfail2"));
    const made = await create(admin, target.input);
    expect(made.status).toBe(200);
    const body = JSON.parse(made.text) as { organisationId: string };
    const rename = await post("/v1/ops/organisations/update", admin.token, {
      organisationId: body.organisationId,
      name: "Changed",
    });
    expect(rename.status).toBe(503);
    const stored = await direct<{ name: string }[]>`
      select name from platform.organisations where id = ${body.organisationId}::uuid
    `;
    expect(stored[0]?.name).toBe("Org evfail2");
    await platformRows(target.slugs);
  });

  it("records an attempt even when the platform step then refuses the input", async () => {
    const before = (await operatorEvents("community_create", admin.userId)).length;
    const bad = await create(admin, {
      organisation: { new: { name: "Bad", slug: "no", several: false } },
      community: { name: "Bad", slug: "no", typeKey: "church" },
      ownerEmail: ownerAddress("bad"),
      billingMode: "invoiced",
    });
    expect(bad.status).toBe(400);
    expect(JSON.parse(bad.text)).toEqual({ error: "slug_invalid" });
    expect((await operatorEvents("community_create", admin.userId)).length).toBe(before + 1);
    expect(await markOf(ownerAddress("bad"))).toBeNull();
  });

  it("refuses a create without a fresh assertion before any write", async () => {
    const { input, slugs } = newOrgInput("noassert", ownerAddress("noassert"));
    const before = (await operatorEvents("community_create", admin.userId)).length;
    const wrong: AssertionBody = {
      credentialId: b64(new Uint8Array(Buffer.from(newId()))),
      clientDataJSON: b64(new Uint8Array(Buffer.from(newId()))),
      authenticatorData: b64(new Uint8Array(Buffer.from(newId()))),
      signature: b64(new Uint8Array(Buffer.from(newId()))),
    };
    const answer = await post("/v1/ops/communities/create", admin.token, {
      ...input,
      ticketReference: TICKET,
      assertion: wrong,
    });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
    expect((await operatorEvents("community_create", admin.userId)).length).toBe(before);
    expect((await platformRows(slugs)).organisations).toHaveLength(0);
  });

  it("platform_support can list and get, but not create, edit or add a type", async () => {
    const made = newOrgInput("support", ownerAddress("support"));
    const created = await create(admin, made.input);
    const body = JSON.parse(created.text) as { organisationId: string; communityId: string };

    const detail = await post("/v1/ops/organisations/get", support.token, {
      organisationId: body.organisationId,
    });
    expect(detail.status).toBe(200);
    expect(JSON.parse(detail.text)).toEqual({
      // A new organisation takes its creation time from the column default.
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      id: body.organisationId,
      slug: made.slugs.org,
      name: "Org support",
      kind: "implicit",
      region: "au",
      communities: [
        {
          id: body.communityId,
          slug: made.slugs.com,
          name: "Community support",
          typeKey: "church",
          typeLabel: "Parish / church",
          verticalPack: "faith-church",
          suspendedAt: null,
          suspendedReason: null,
        },
      ],
      billingCollection: null,
    });
    const types = await post("/v1/ops/community-types/list", support.token, {});
    expect(types.status).toBe(200);
    expect(JSON.parse(types.text)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: "church", label: "Parish / church" }),
      ]),
    );

    const before = (
      await direct<{ n: number }[]>`
      select count(*)::int as n from identity.operator_events where user_id = ${support.userId}
    `
    )[0]?.n;
    const attempts: [string, unknown][] = [
      ["/v1/ops/communities/create/options", {}],
      [
        "/v1/ops/communities/create",
        {
          ...made.input,
          ticketReference: TICKET,
          assertion: await freshAssertion(admin),
        },
      ],
      ["/v1/ops/organisations/update", { organisationId: body.organisationId, name: "Hijack" }],
      ["/v1/ops/communities/update", { communityId: body.communityId, name: "Hijack" }],
      [
        "/v1/ops/community-types/create",
        { key: `hijack-${tag}`, label: "Hijack", defaultVerticalPack: "faith-church" },
      ],
    ];
    for (const [pattern, attempt] of attempts) {
      const answer = await post(pattern, support.token, attempt);
      expect(answer.status, pattern).toBe(403);
    }
    const after = (
      await direct<{ n: number }[]>`
      select count(*)::int as n from identity.operator_events where user_id = ${support.userId}
    `
    )[0]?.n;
    expect(after).toBe(before);
    const stored = await direct<{ name: string }[]>`
      select name from platform.organisations where id = ${body.organisationId}::uuid
    `;
    expect(stored[0]?.name).toBe("Org support");
    await platformRows(made.slugs);
  });

  describe("how a new client pays", () => {
    async function paysBy(organisationId: string): Promise<{ mode: string; state: string } | null> {
      const account = await readAccount(platform, organisationId);
      return account === null ? null : { mode: account.mode, state: deriveState(account, baseNow) };
    }

    async function organisationId(slug: string): Promise<string> {
      const rows = await direct<{ id: string }[]>`
        select id::text as id from platform.organisations where slug = ${slug}
      `;
      return rows[0]!.id;
    }

    it.each([
      ["self_serve", "none"],
      ["invoiced", "invoiced"],
    ] as const)("a new client created as %s is in state %s", async (billingMode, state) => {
      const label = billingMode === "self_serve" ? "card" : "invoice";
      const made = newOrgInput(label, ownerAddress(label));
      const answer = await create(admin, { ...made.input, billingMode });
      expect(answer.status).toBe(200);
      await platformRows(made.slugs);
      expect(await paysBy(await organisationId(made.slugs.org))).toEqual({
        mode: billingMode,
        state,
      });
    });

    it("the same form sent again finishes a create whose billing step failed", async () => {
      const made = newOrgInput("modefail", ownerAddress("modefail"));
      const input: CreateInput = { ...made.input, billingMode: "self_serve" };
      failModeWrite = true;
      const failed = await create(admin, input);
      expect(failed.status).toBe(503);
      expect(logged.join("\n")).toContain("ops_community_create_failed:billing");
      await platformRows(made.slugs);
      const id = await organisationId(made.slugs.org);
      expect(await paysBy(id)).toBeNull();
      expect(await markOf(ownerAddress("modefail"))).toBeNull();

      failModeWrite = false;
      const again = await create(admin, input);
      expect(again.status).toBe(200);
      expect(await paysBy(id)).toEqual({ mode: "self_serve", state: "none" });
    });

    it("a retry never changes a mode that was changed between the two attempts", async () => {
      const made = newOrgInput("modekept", ownerAddress("modekept"));
      const input: CreateInput = { ...made.input, billingMode: "self_serve" };
      failAppCheckouts = 1;
      expect((await create(admin, input)).status).toBe(500);
      await platformRows(made.slugs);
      const id = await organisationId(made.slugs.org);
      expect(await paysBy(id)).toEqual({ mode: "self_serve", state: "none" });
      await setMode(platform, id, "invoiced");

      const again = await create(admin, input);
      expect(again.status).toBe(200);
      // The answer says what is stored, not what the second form asked for.
      expect(JSON.parse(again.text)).toMatchObject({ billingMode: "invoiced" });
      expect(await paysBy(id)).toEqual({ mode: "invoiced", state: "invoiced" });
    });

    it("refuses the field for an existing client, and adding a parish changes nothing", async () => {
      const made = newOrgInput("modeadd", ownerAddress("modeadd"));
      const first = await create(admin, { ...made.input, billingMode: "self_serve" });
      expect(first.status).toBe(200);
      const id = (JSON.parse(first.text) as { organisationId: string }).organisationId;
      await platformRows(made.slugs);
      const next = names("modeadd2");
      const add: CreateInput = {
        organisation: { existingId: id },
        community: { name: "Second", slug: next.com, typeKey: "church" },
      };

      const refused = await create(admin, { ...add, billingMode: "invoiced" });
      expect(refused.status).toBe(400);
      expect((await platformRows(next)).communities).toHaveLength(0);

      const added = await create(admin, add);
      expect(added.status).toBe(200);
      expect(JSON.parse(added.text)).not.toHaveProperty("billingMode");
      expect(await paysBy(id)).toEqual({ mode: "self_serve", state: "none" });
    });
  });

  it("edits names, type and pack through the routes with one event each, and a type change leaves the pack", async () => {
    const made = newOrgInput("edit", ownerAddress("edit"));
    const created = await create(admin, made.input);
    const body = JSON.parse(created.text) as { organisationId: string; communityId: string };

    const typeKey = `parish-${tag}`;
    typeKeys.push(typeKey);
    expect(
      (
        await post("/v1/ops/community-types/create", admin.token, {
          key: typeKey,
          label: "Parish two",
          defaultVerticalPack: "faith-church",
        })
      ).status,
    ).toBe(201);
    const duplicate = await post("/v1/ops/community-types/create", admin.token, {
      key: typeKey,
      label: "Parish two",
      defaultVerticalPack: "faith-church",
    });
    expect(duplicate.status).toBe(409);

    const rename = await post("/v1/ops/organisations/update", admin.token, {
      organisationId: body.organisationId,
      name: "Renamed organisation",
    });
    expect(rename.status).toBe(204);
    expect(rename.text).toBe("");
    const retype = await post("/v1/ops/communities/update", admin.token, {
      communityId: body.communityId,
      name: "Renamed community",
      typeKey,
    });
    expect(retype.status).toBe(204);

    const rows = await platformRows(made.slugs);
    expect(rows.organisations[0]?.name).toBe("Renamed organisation");
    expect(rows.communities[0]).toMatchObject({
      name: "Renamed community",
      type_key: typeKey,
      vertical_pack: "faith-church",
    });

    const orgEvents = (await operatorEvents("organisation_update", admin.userId)).filter(
      (e) => e.target_organisation_id === body.organisationId,
    );
    expect(orgEvents).toHaveLength(1);
    expect(orgEvents[0]).toMatchObject({
      target_community_id: null,
      ticket_reference: null,
    });
    const communityEvents = (await operatorEvents("community_update", admin.userId)).filter(
      (e) => e.target_community_id === body.communityId,
    );
    expect(communityEvents).toHaveLength(1);
    expect(communityEvents[0]).toMatchObject({
      target_organisation_id: body.organisationId,
      ticket_reference: null,
    });
    // No event holds a name, a slug, a key or a label.
    const all = await direct<Record<string, unknown>[]>`
      select * from identity.operator_events where user_id = ${admin.userId}
    `;
    for (const needle of ["Renamed", made.slugs.org, made.slugs.com, typeKey, "Parish two"]) {
      expect(JSON.stringify(all)).not.toContain(needle);
    }

    // The list counts communities per type.
    const listed = await post("/v1/ops/community-types/list", admin.token, {});
    const list = JSON.parse(listed.text) as { key: string; communityCount: number }[];
    expect(list.find((t) => t.key === typeKey)?.communityCount).toBe(1);

    // Bad edits.
    const missing = await post("/v1/ops/communities/update", admin.token, {
      communityId: newId(),
      name: "x",
    });
    expect(missing.status).toBe(404);
    const unknownType = await post("/v1/ops/communities/update", admin.token, {
      communityId: body.communityId,
      typeKey: "no-such-type",
    });
    expect(unknownType.status).toBe(400);
    expect(JSON.parse(unknownType.text)).toEqual({ error: "type_unknown" });
    const unknownPack = await post("/v1/ops/communities/update", admin.token, {
      communityId: body.communityId,
      verticalPack: "no-such-pack",
    });
    expect(unknownPack.status).toBe(400);
  });

  it("the directory shows names and types for new and for older, unnamed communities", async () => {
    // The directory lists the first 500 organisations by slug, and the shared test database holds
    // more than that. Slugs that start with 0 sort before every other test's, so this test finds
    // its own organisations however many other files create.
    const made = newOrgInput("dir", ownerAddress("dir"));
    made.input.organisation = {
      new: {
        ...("new" in made.input.organisation ? made.input.organisation.new : {}),
        slug: `00-${made.slugs.org}`,
      },
    } as typeof made.input.organisation;
    made.slugs.org = `00-${made.slugs.org}`;
    const created = await create(admin, made.input);
    const body = JSON.parse(created.text) as { organisationId: string; communityId: string };
    const legacyOrg = newId();
    const legacyCommunity = newId();
    orgIds.push(legacyOrg);
    await platform`
      insert into platform.organisations (id, slug, region, kind)
      values (${legacyOrg}::uuid, ${`00-oc-legacy-${tag}`}, 'au', 'implicit')
    `;
    await platform`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${legacyCommunity}::uuid, ${legacyOrg}::uuid, ${`oc-legacy-${tag}-c`}, 'au')
    `;

    const route = routes.find((r) => r.method === "GET" && r.pattern === "/v1/ops/directory");
    if (route === undefined) {
      throw new Error("no directory route");
    }
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        route.handle(
          new Request("http://127.0.0.1/v1/ops/directory", {
            headers: { cookie: `${COOKIE}=${support.token}` },
          }),
          { billing: route.billing, pattern: route.pattern },
        ),
      ),
    );
    expect(response.status).toBe(200);
    const directory = (await response.json()) as {
      organisations: {
        id: string;
        name: string | null;
        communities: { id: string; name: string | null; typeKey: string; typeLabel: string }[];
      }[];
    };
    const named = directory.organisations.find((o) => o.id === body.organisationId);
    expect(named?.name).toBe("Org dir");
    expect(named?.communities[0]).toMatchObject({
      id: body.communityId,
      name: "Community dir",
      typeKey: "church",
      typeLabel: "Parish / church",
    });
    const legacy = directory.organisations.find((o) => o.id === legacyOrg);
    expect(legacy?.name).toBeNull();
    expect(legacy?.communities[0]).toMatchObject({ name: null, typeKey: "church" });
    await platformRows(made.slugs);
  });
  describe("suspend and unsuspend (spec D3)", () => {
    async function madeCommunity(label: string): Promise<{
      organisationId: string;
      communityId: string;
      slugs: { org: string; com: string };
    }> {
      const made = newOrgInput(label, ownerAddress(label));
      const created = await create(admin, made.input);
      expect(created.status).toBe(200);
      const body = JSON.parse(created.text) as { organisationId: string; communityId: string };
      await platformRows(made.slugs);
      return { ...body, slugs: made.slugs };
    }

    it("suspends and unsuspends end to end: columns, history, the organisation's audit rows and one event each", async () => {
      const made = await madeCommunity("susp");
      const scope = { orgId: made.organisationId, communityId: made.communityId };

      const suspended = await suspend(admin, made.communityId);
      expect(suspended.status).toBe(200);
      expect(suspended.cacheControl).toBe("no-store");
      expect(JSON.parse(suspended.text)).toEqual({ billing: "unchanged" });
      const state = await suspensionOf(made.communityId);
      expect(state.suspended_at?.toISOString()).toBe(baseNow.toISOString());
      expect(state.suspended_reason).toBe("non_payment");
      expect(await suspensionHistory(made.communityId)).toEqual([
        { action: "suspend", reason: "non_payment", operator_user_id: admin.userId },
      ]);
      expect(
        (await auditActions(scope)).filter((a) => a.action === "tenancy.community.suspended"),
      ).toEqual([
        {
          action: "tenancy.community.suspended",
          actor_kind: "support",
          actor_id: admin.userId,
          target_ids: [made.communityId],
          purpose: "tenancy.community.suspended",
        },
      ]);
      const events = (await operatorEvents("community_suspend", admin.userId)).filter(
        (e) => e.target_community_id === made.communityId,
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        target_organisation_id: made.organisationId,
        target_community_id: made.communityId,
        ticket_reference: TICKET,
        request_id: REQUEST_ID,
      });

      // A second suspend is refused before it writes anything, an operator event included.
      const again = await suspend(admin, made.communityId, { reason: "abuse" });
      expect(again.status).toBe(409);
      expect(JSON.parse(again.text)).toEqual({ error: "already_suspended" });
      expect(
        (await operatorEvents("community_suspend", admin.userId)).filter(
          (e) => e.target_community_id === made.communityId,
        ),
      ).toHaveLength(1);
      expect((await suspensionOf(made.communityId)).suspended_reason).toBe("non_payment");
      expect(await suspensionHistory(made.communityId)).toHaveLength(1);

      const resumed = await unsuspend(admin, made.communityId);
      expect(resumed.status).toBe(200);
      expect(JSON.parse(resumed.text)).toEqual({ billing: "unchanged" });
      expect(await suspensionOf(made.communityId)).toEqual({
        suspended_at: null,
        suspended_reason: null,
      });
      expect((await suspensionHistory(made.communityId)).map((row) => row.action)).toEqual([
        "suspend",
        "unsuspend",
      ]);
      expect(
        (await auditActions(scope)).filter((a) => a.action === "tenancy.community.unsuspended"),
      ).toHaveLength(1);
      expect(
        (await operatorEvents("community_unsuspend", admin.userId)).filter(
          (e) => e.target_community_id === made.communityId,
        ),
      ).toHaveLength(1);

      const notSuspended = await unsuspend(admin, made.communityId);
      expect(notSuspended.status).toBe(409);
      expect(JSON.parse(notSuspended.text)).toEqual({ error: "not_suspended" });
      expect(
        (await operatorEvents("community_unsuspend", admin.userId)).filter(
          (e) => e.target_community_id === made.communityId,
        ),
      ).toHaveLength(1);
    });

    it("a failing tenant audit write leaves the suspension in place and answers audit: failed", async () => {
      const made = await madeCommunity("suspaudit");
      failAppCheckouts = 1;
      const answer = await suspend(admin, made.communityId, { reason: "client_request" });
      expect(answer.status).toBe(200);
      expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged", audit: "failed" });
      expect((await suspensionOf(made.communityId)).suspended_reason).toBe("client_request");
      expect(await suspensionHistory(made.communityId)).toHaveLength(1);
      expect(
        (await auditActions({ orgId: made.organisationId, communityId: made.communityId })).filter(
          (a) => a.action === "tenancy.community.suspended",
        ),
      ).toHaveLength(0);
      expect(logged.join("\n")).not.toContain(SEAM_TEXT);
    });

    it("refuses support, a stale assertion and a missing ticket, and writes nothing (spec setting 9)", async () => {
      const made = await madeCommunity("suspauth");

      // Support cannot even ask for a challenge, and a suspend with one of the admin's is 403.
      expect((await post("/v1/ops/communities/lifecycle/options", support.token, {})).status).toBe(
        403,
      );
      const bySupport = await post("/v1/ops/communities/suspend", support.token, {
        communityId: made.communityId,
        reason: "other",
        ticketReference: TICKET,
        assertion: await lifecycleAssertion(admin),
      });
      expect(bySupport.status).toBe(403);

      const stale = await post("/v1/ops/communities/suspend", admin.token, {
        communityId: made.communityId,
        reason: "other",
        ticketReference: TICKET,
        assertion: assertionFor(admin.credential, b64(new TextEncoder().encode("not-issued"))),
      });
      expect(stale.status).toBe(403);
      expect(JSON.parse(stale.text)).toEqual({ error: "fresh_required" });

      const noTicket = await suspend(admin, made.communityId, { ticketReference: null });
      expect(noTicket.status).toBe(400);

      expect((await suspensionOf(made.communityId)).suspended_at).toBeNull();
      expect(await suspensionHistory(made.communityId)).toHaveLength(0);
      expect(
        (await operatorEvents("community_suspend", admin.userId)).filter(
          (e) => e.target_community_id === made.communityId,
        ),
      ).toHaveLength(0);

      const missing = await suspend(admin, newId());
      expect(missing.status).toBe(404);
    });

    it("writes the operator event before the change: when it cannot be written, nothing is suspended (spec setting 5)", async () => {
      const made = await madeCommunity("suspevfail");
      await failEventsFor("community_suspend");
      const answer = await suspend(admin, made.communityId);
      expect(answer.status).toBe(503);
      expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
      expect((await suspensionOf(made.communityId)).suspended_at).toBeNull();
      expect(await suspensionHistory(made.communityId)).toHaveLength(0);
      expect(answer.text).not.toContain(SEAM_TEXT);
    });
  });
  describe("billing reconcile for suspended organisations (spec setting 11)", () => {
    async function liveBilling(label: string): Promise<{
      organisationId: string;
      communityId: string;
      subscriptionId: string;
    }> {
      const made = newOrgInput(label, ownerAddress(label));
      const created = await create(admin, made.input);
      expect(created.status).toBe(200);
      const body = JSON.parse(created.text) as { organisationId: string; communityId: string };
      await platformRows(made.slugs);
      const subscriptionId = `sub_${newId().replaceAll("-", "")}`;
      await setMode(platform, body.organisationId, "self_serve");
      await linkSubscription(
        platform,
        body.organisationId,
        `cus_${newId().replaceAll("-", "")}`,
        subscriptionId,
        "active",
      );
      return { ...body, subscriptionId };
    }

    async function detailOf(organisationId: string) {
      const answer = await post("/v1/ops/organisations/get", admin.token, { organisationId });
      expect(answer.status).toBe(200);
      return opsOrganisationDetailResponse.parse(JSON.parse(answer.text));
    }

    async function reconcileRoute(operator: Operator, organisationId: string): Promise<Answer> {
      const assertion = await lifecycleAssertion(operator);
      return post("/v1/ops/organisations/billing/reconcile", operator.token, {
        organisationId,
        ticketReference: TICKET,
        assertion,
      });
    }

    it("suspending the only community pauses collection, the detail says so, and unsuspending resumes it", async () => {
      const made = await liveBilling("pause");

      const before = await detailOf(made.organisationId);
      expect(before.billingCollection).toEqual({
        expected: "active",
        actual: "active",
        scheduleDrift: "none",
      });
      expect(before.communities[0]).toMatchObject({ suspendedAt: null, suspendedReason: null });

      const suspended = await suspend(admin, made.communityId, { reason: "abuse" });
      expect(suspended.status).toBe(200);
      expect(JSON.parse(suspended.text)).toEqual({ billing: "paused" });
      expect(stripeState.calls).toHaveLength(1);
      expect(stripeState.calls[0]).toMatchObject({
        subscriptionId: made.subscriptionId,
        behavior: "keep_as_draft",
      });
      const events = (await operatorEvents("community_suspend", admin.userId)).filter(
        (e) => e.target_community_id === made.communityId,
      );
      expect(stripeState.calls[0]?.key).toBe(`pause:${made.organisationId}:${events[0]?.id}`);

      const during = await detailOf(made.organisationId);
      expect(during.billingCollection).toEqual({
        expected: "paused",
        actual: "paused",
        scheduleDrift: "none",
      });
      expect(during.communities[0]).toMatchObject({
        suspendedAt: baseNow.toISOString(),
        suspendedReason: "abuse",
      });
      // The mirrored billing state is untouched (setting 12).
      const account = await direct<{ stripe_status: string }[]>`
        select stripe_status from platform.billing_accounts
        where organisation_id = ${made.organisationId}::uuid
      `;
      expect(account[0]?.stripe_status).toBe("active");

      const resumed = await unsuspend(admin, made.communityId);
      expect(JSON.parse(resumed.text)).toEqual({ billing: "resumed" });
      expect(stripeState.calls).toHaveLength(2);
      expect(stripeState.calls[1]).toMatchObject({ behavior: null });
      expect((await detailOf(made.organisationId)).billingCollection).toEqual({
        expected: "active",
        actual: "active",
        scheduleDrift: "none",
      });
    });

    it("a Stripe failure answers failed after the suspension commits, the detail shows the mismatch, and the reconcile route fixes it with its own event", async () => {
      const made = await liveBilling("fail");
      stripeState.failPause = true;

      const suspended = await suspend(admin, made.communityId);
      expect(suspended.status).toBe(200);
      expect(JSON.parse(suspended.text)).toEqual({ billing: "failed" });
      expect((await suspensionOf(made.communityId)).suspended_at).not.toBeNull();
      expect(logged).toContain("ops_community_billing_failed:suspend");

      expect((await detailOf(made.organisationId)).billingCollection).toEqual({
        expected: "paused",
        actual: "active",
        scheduleDrift: "none",
      });

      // Stripe cannot be read: the page still loads and says it does not know.
      stripeState.failRetrieve = true;
      expect((await detailOf(made.organisationId)).billingCollection).toEqual({
        expected: "paused",
        actual: "unknown",
      });
      stripeState.failRetrieve = false;

      // Support cannot reconcile.
      expect(
        (
          await post("/v1/ops/organisations/billing/reconcile", support.token, {
            organisationId: made.organisationId,
            ticketReference: TICKET,
            assertion: await lifecycleAssertion(admin),
          })
        ).status,
      ).toBe(403);
      expect(await operatorEvents("billing_reconcile", admin.userId)).toHaveLength(0);

      // Still failing: the answer is failed, the event is written, nothing else changes.
      const stillFailing = await reconcileRoute(admin, made.organisationId);
      expect(stillFailing.status).toBe(200);
      expect(JSON.parse(stillFailing.text)).toEqual({ billing: "failed" });

      stripeState.failPause = false;
      const fixed = await reconcileRoute(admin, made.organisationId);
      expect(fixed.status).toBe(200);
      expect(fixed.cacheControl).toBe("no-store");
      expect(JSON.parse(fixed.text)).toEqual({ billing: "paused" });
      expect((await detailOf(made.organisationId)).billingCollection).toEqual({
        expected: "paused",
        actual: "paused",
        scheduleDrift: "none",
      });

      const reconcileEvents = (await operatorEvents("billing_reconcile", admin.userId)).filter(
        (e) => e.target_organisation_id === made.organisationId,
      );
      expect(reconcileEvents).toHaveLength(2);
      expect(reconcileEvents[1]).toMatchObject({
        target_organisation_id: made.organisationId,
        target_community_id: null,
        ticket_reference: TICKET,
      });
      expect(stripeState.calls).toHaveLength(1);
      expect(stripeState.calls[0]?.key).toBe(
        `pause:${made.organisationId}:${reconcileEvents[1]?.id}`,
      );

      // An organisation that does not exist is 404 before any event is written.
      const missing = await reconcileRoute(admin, newId());
      expect(missing.status).toBe(404);
      expect(await operatorEvents("billing_reconcile", admin.userId)).toHaveLength(2);

      // An event that cannot be written stops it before Stripe is asked.
      await failEventsFor("billing_reconcile");
      const calls = stripeState.calls.length;
      const blocked = await reconcileRoute(admin, made.organisationId);
      expect(blocked.status).toBe(503);
      expect(stripeState.calls).toHaveLength(calls);
      expect(blocked.text).not.toContain(SEAM_TEXT);
    });

    it("one of two communities suspended keeps collection running; a new community in a fully suspended organisation resumes it", async () => {
      const made = await liveBilling("two");
      const second = await create(admin, {
        organisation: { existingId: made.organisationId },
        community: {
          name: "Second",
          slug: `oc-two-${tag}-${newId().replaceAll("-", "").slice(-6)}-com2`,
          typeKey: "church",
        },
      });
      expect(second.status).toBe(200);
      const secondId = (JSON.parse(second.text) as { communityId: string }).communityId;

      const first = await suspend(admin, made.communityId);
      expect(JSON.parse(first.text)).toEqual({ billing: "unchanged" });
      expect(stripeState.calls).toHaveLength(0);

      const both = await suspend(admin, secondId);
      expect(JSON.parse(both.text)).toEqual({ billing: "paused" });
      expect(stripeState.calls).toHaveLength(1);

      // A third community is created active: the organisation is no longer fully suspended.
      const third = await create(admin, {
        organisation: { existingId: made.organisationId },
        community: {
          name: "Third",
          slug: `oc-two-${tag}-${newId().replaceAll("-", "").slice(-6)}-com3`,
          typeKey: "church",
        },
      });
      expect(third.status).toBe(200);
      expect(stripeState.calls).toHaveLength(2);
      expect(stripeState.calls[1]).toMatchObject({
        subscriptionId: made.subscriptionId,
        behavior: null,
      });
      expect((await detailOf(made.organisationId)).billingCollection).toEqual({
        expected: "active",
        actual: "active",
        scheduleDrift: "none",
      });
    });

    async function addCommunity(organisationId: string, label: string): Promise<Answer> {
      return create(admin, {
        organisation: { existingId: organisationId },
        community: {
          name: label,
          slug: `oc-qty-${tag}-${newId().replaceAll("-", "").slice(-8)}`,
          typeKey: "church",
        },
      });
    }

    it("a second community is billed at once, with prorations", async () => {
      const made = await liveBilling("billed");

      const added = await addCommunity(made.organisationId, "Second");

      expect(added.status).toBe(200);
      expect(JSON.parse(added.text)).not.toHaveProperty("billing");
      expect(stripeState.quantityCalls).toHaveLength(1);
      expect(stripeState.quantityCalls[0]).toMatchObject({
        subscriptionId: made.subscriptionId,
        quantity: 2,
        prorationBehavior: "create_prorations",
      });
      expect((await detailOf(made.organisationId)).billingCollection).toEqual({
        expected: "active",
        actual: "active",
        scheduleDrift: "none",
      });
    });

    it("a Stripe failure leaves the community created and says so, the page shows it, and Reconcile billing fixes it", async () => {
      const made = await liveBilling("unbilled");
      stripeState.failQuantity = true;

      const added = await addCommunity(made.organisationId, "Second");

      expect(added.status).toBe(200);
      expect(JSON.parse(added.text)).toMatchObject({ billing: "failed" });
      const detail = await detailOf(made.organisationId);
      expect(detail.communities).toHaveLength(2);
      expect(detail.billingCollection).toMatchObject({
        quantityMismatch: { communities: 2, billed: 1 },
      });

      const fixed = await reconcileRoute(admin, made.organisationId);
      expect(fixed.status).toBe(200);
      expect(JSON.parse(fixed.text)).toEqual({ billing: "updated" });
      expect((await detailOf(made.organisationId)).billingCollection).not.toHaveProperty(
        "quantityMismatch",
      );
    });

    it("an organisation with no live self-serve subscription never reaches Stripe", async () => {
      const made = newOrgInput("invoiced", ownerAddress("invoiced"));
      const created = await create(admin, made.input);
      const body = JSON.parse(created.text) as { organisationId: string; communityId: string };
      await platformRows(made.slugs);

      const suspended = await suspend(admin, body.communityId);
      expect(JSON.parse(suspended.text)).toEqual({ billing: "unchanged" });
      expect((await detailOf(body.organisationId)).billingCollection).toBeNull();
      expect(stripeState.calls).toHaveLength(0);
    });
  });
});
