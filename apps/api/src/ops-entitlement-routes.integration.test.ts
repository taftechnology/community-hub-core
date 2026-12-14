import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setMode, type StripeBilling } from "@community-hub/billing";
import { opsPasskeyAuthenticateOptionsResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { createImplicitOrganisation, resolveOrCreateCommunity } from "@community-hub/tenancy";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  assignPlan,
  grantOverride,
  setAllocation,
  setOrganisationAddOns,
  upsertAddOn,
  upsertPlan,
} from "@community-hub/entitlements";
import { findOrCreateUserByEmail, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { encodeCbor, type Cbor } from "../../../modules/core/identity/domain/cbor.js";
import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { opsRoutes, type OpsDeps } from "./ops-routes.js";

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
const TICKET = "SUP-9101";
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

describe("the ops entitlement routes against Postgres", () => {
  const baseNow = new Date("2026-12-08T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let logged: string[] = [];
  let failAppCheckouts = 0;
  const userIds: string[] = [];
  const challengeIds: string[] = [];
  const orgIds: string[] = [];
  const tag = newId().replaceAll("-", "").slice(-8);
  const planA = `ma${tag}pa`;
  const planB = `ma${tag}pb`;
  const addOnX = `ma${tag}ax`;
  let admin: Operator;
  let support: Operator;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    if (failAppCheckouts > 0) {
      failAppCheckouts -= 1;
      throw new Error(`app checkout failed: ${SEAM_TEXT}`);
    }
    return run(app as never);
  };

  function depsWith(): OpsDeps {
    return {
      checkout,
      appCheckout: checkout,
      stripe: {} as unknown as StripeBilling,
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
    const answer = await post("/v1/ops/entitlements/plan/options", operator.token, {});
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  // A write with a fresh passkey assertion and the ticket.
  async function write(
    operator: Operator,
    pattern: string,
    body: Record<string, unknown>,
  ): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(pattern, operator.token, { ...body, ticketReference: TICKET, assertion });
  }

  const KEYS_A = ["module.engagement", "people.directory"];
  const KEYS_B = ["module.engagement", "module.forms"];

  // An organisation with two communities and no plan, in the given billing mode (none for no row).
  async function seedOrganisation(
    label: string,
    mode: "invoiced" | "self_serve" | null,
  ): Promise<{ organisationId: string; one: string; two: string }> {
    const suffix = newId().replaceAll("-", "").slice(-6);
    const slug = `en-${label}-${tag}-${suffix}`;
    const first = await createImplicitOrganisation(platform, {
      organisationSlug: slug,
      communitySlug: slug,
    });
    orgIds.push(first.organisationId);
    const second = await resolveOrCreateCommunity(platform, {
      organisation: { existingId: first.organisationId },
      community: { id: newId(), name: "Second", slug: `${slug}-2`, typeKey: "church" },
    });
    if (!second.ok) {
      throw new Error("seed failed");
    }
    if (mode !== null) {
      await setMode(platform, first.organisationId, mode);
    }
    return {
      organisationId: first.organisationId,
      one: first.communityId,
      two: second.communityId,
    };
  }

  async function allocationsOf(communityId: string): Promise<string[]> {
    const rows = await direct<{ entitlement_key: string }[]>`
      select entitlement_key from platform.community_allocations
      where community_id = ${communityId}::uuid order by entitlement_key
    `;
    return rows.map((row) => row.entitlement_key);
  }

  async function eventsOf(organisationId: string): Promise<
    {
      action: string;
      subject_key: string | null;
      target_community_id: string | null;
      ticket_reference: string | null;
      request_id: string | null;
    }[]
  > {
    return direct`
      select action, subject_key, target_community_id::text as target_community_id,
             ticket_reference, request_id::text as request_id
      from identity.operator_events
      where target_organisation_id = ${organisationId}::uuid and action like 'entitlements_%'
      order by occurred_at, id
    `;
  }

  async function auditOf(scope: Scope): Promise<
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
          from app.audit_events where action = 'entitlements.operator.changed' order by seq
        `,
    );
  }

  async function dropSeam(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_en_fail_event on identity.operator_events");
    await direct.unsafe("drop function if exists identity.test_en_fail_event()");
  }

  async function failEventsFor(action: string): Promise<void> {
    await dropSeam();
    await direct.unsafe(`
      create function identity.test_en_fail_event() returns trigger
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
      create trigger test_en_fail_event
      before insert on identity.operator_events
      for each row execute function identity.test_en_fail_event()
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
    admin = await newOperator("en-admin", "platform_admin");
    support = await newOperator("en-support", "platform_support");
    await upsertPlan(platform, {
      key: planA,
      entitlements: KEYS_A.map((key) => ({ key, limit: null })),
    });
    await upsertPlan(platform, {
      key: planB,
      entitlements: KEYS_B.map((key) => ({ key, limit: null })),
    });
    await upsertAddOn(platform, {
      key: addOnX,
      entitlements: [{ key: "module.giving", limit: null }],
    });
  });

  beforeEach(() => {
    logged = [];
    failAppCheckouts = 0;
  });

  afterEach(async () => {
    await dropSeam();
  });

  afterAll(async () => {
    await dropSeam();
    if (userIds.length > 0) {
      await direct.unsafe("delete from identity.operator_events where user_id = any($1::uuid[])", [
        userIds,
      ]);
      for (const table of [
        "operator_grants",
        "passkey_credentials",
        "passkey_challenges",
        "sessions",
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
      const members = `(select id from platform.communities where organisation_id = '${orgId}'::uuid)`;
      await direct.unsafe(
        `delete from platform.community_allocations where community_id in ${members}`,
      );
      await direct.unsafe(
        `delete from platform.community_toggles where community_id in ${members}`,
      );
      await direct`delete from platform.entitlement_overrides where organisation_id = ${orgId}::uuid`;
      await direct`delete from platform.organisation_add_ons where organisation_id = ${orgId}::uuid`;
      await direct`delete from platform.organisation_plans where organisation_id = ${orgId}::uuid`;
      await direct`delete from platform.billing_accounts where organisation_id = ${orgId}::uuid`;
      await direct.unsafe(
        `delete from platform.community_suspension_events where community_id in ${members}`,
      );
      await platform`delete from platform.communities where organisation_id = ${orgId}::uuid`;
      await platform`delete from platform.organisations where id = ${orgId}::uuid`;
    }
    await direct`delete from platform.plan_entitlements where plan_id in (select id from platform.plans where key in (${planA}, ${planB}))`;
    await direct`delete from platform.plans where key in (${planA}, ${planB})`;
    await direct`delete from platform.add_on_entitlements where add_on_id in (select id from platform.add_ons where key = ${addOnX})`;
    await direct`delete from platform.add_ons where key = ${addOnX}`;
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("sets an invoiced organisation's plan: the rows, one event with the plan as subject_key, one audit row per community", async () => {
    const org = await seedOrganisation("plan", "invoiced");
    const answer = await write(admin, "/v1/ops/entitlements/plan/set", {
      organisationId: org.organisationId,
      planKey: planA,
    });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    expect(JSON.parse(answer.text)).toEqual({ saved: true, communities: 2 });

    const plan = await direct<{ key: string }[]>`
      select p.key from platform.organisation_plans op join platform.plans p on p.id = op.plan_id
      where op.organisation_id = ${org.organisationId}::uuid
    `;
    expect(plan.map((row) => row.key)).toEqual([planA]);
    expect(await allocationsOf(org.one)).toEqual(KEYS_A);
    expect(await allocationsOf(org.two)).toEqual(KEYS_A);

    expect(await eventsOf(org.organisationId)).toEqual([
      {
        action: "entitlements_plan_set",
        subject_key: planA,
        target_community_id: null,
        ticket_reference: TICKET,
        request_id: REQUEST_ID,
      },
    ]);
    // The audit log is the organisation's own: one row per community the change reached.
    const audit = await auditOf({ orgId: org.organisationId, communityId: org.one });
    expect(audit.map((row) => row.target_ids.join()).sort()).toEqual([org.one, org.two].sort());
    for (const row of audit) {
      expect(row).toMatchObject({
        action: "entitlements.operator.changed",
        actor_kind: "support",
        actor_id: admin.userId,
        purpose: "entitlements.operator.changed",
      });
    }
  });

  it("lets an organisation with no billing row have its plan set", async () => {
    const org = await seedOrganisation("norow", null);
    const answer = await write(admin, "/v1/ops/entitlements/plan/set", {
      organisationId: org.organisationId,
      planKey: planB,
    });
    expect(answer.status).toBe(200);
    expect(await allocationsOf(org.one)).toEqual([...KEYS_B].sort());
  });

  it("refuses to set a self-serve organisation's plan: 409, no event, nothing changed", async () => {
    const org = await seedOrganisation("selfserve", "self_serve");
    const answer = await write(admin, "/v1/ops/entitlements/plan/set", {
      organisationId: org.organisationId,
      planKey: planA,
    });
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "plan_set_by_billing" });
    expect(await eventsOf(org.organisationId)).toEqual([]);
    expect(await allocationsOf(org.one)).toEqual([]);
    const plans = await direct`
      select 1 from platform.organisation_plans where organisation_id = ${org.organisationId}::uuid
    `;
    expect(plans).toHaveLength(0);
  });

  it("sets add-ons with one event per changed add-on, and an unchanged set writes no event", async () => {
    const org = await seedOrganisation("addons", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    const on = await write(admin, "/v1/ops/entitlements/add-ons/set", {
      organisationId: org.organisationId,
      addOnKeys: [addOnX],
    });
    expect(on.status).toBe(200);
    expect(await allocationsOf(org.one)).toEqual([...KEYS_A, "module.giving"].sort());
    const same = await write(admin, "/v1/ops/entitlements/add-ons/set", {
      organisationId: org.organisationId,
      addOnKeys: [addOnX],
    });
    expect(same.status).toBe(200);
    const off = await write(admin, "/v1/ops/entitlements/add-ons/set", {
      organisationId: org.organisationId,
      addOnKeys: [],
    });
    expect(off.status).toBe(200);
    expect(await allocationsOf(org.one)).toEqual(KEYS_A);
    expect((await eventsOf(org.organisationId)).map((e) => [e.action, e.subject_key])).toEqual([
      ["entitlements_add_on_add", addOnX],
      ["entitlements_add_on_remove", addOnX],
    ]);
    const unknown = await write(admin, "/v1/ops/entitlements/add-ons/set", {
      organisationId: org.organisationId,
      addOnKeys: ["no_such_add_on"],
    });
    expect(unknown.status).toBe(422);
    expect(JSON.parse(unknown.text)).toEqual({ error: "unknown_add_on" });
    expect(await eventsOf(org.organisationId)).toHaveLength(2);
  });

  it("grants and revokes a contract exception, each with its event", async () => {
    const org = await seedOrganisation("exception", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    const granted = await write(admin, "/v1/ops/entitlements/exceptions/grant", {
      organisationId: org.organisationId,
      entitlementKey: "module.forms",
      expiresOn: "2027-03-31",
    });
    expect(granted.status).toBe(200);
    const rows = await direct<{ expires_at: Date }[]>`
      select expires_at from platform.entitlement_overrides
      where organisation_id = ${org.organisationId}::uuid and entitlement_key = 'module.forms'
    `;
    // The last day is 31 March; Sydney is UTC+11 until the first Sunday of April.
    expect(rows[0]?.expires_at.toISOString()).toBe("2027-03-31T13:00:00.000Z");
    expect(await allocationsOf(org.one)).toEqual([...KEYS_A, "module.forms"].sort());

    const past = await write(admin, "/v1/ops/entitlements/exceptions/grant", {
      organisationId: org.organisationId,
      entitlementKey: "module.forms",
      expiresOn: "2026-12-08",
    });
    expect(past.status).toBe(422);
    expect(JSON.parse(past.text)).toEqual({ error: "expiry_out_of_range" });

    const revoked = await write(admin, "/v1/ops/entitlements/exceptions/revoke", {
      organisationId: org.organisationId,
      entitlementKey: "module.forms",
    });
    expect(revoked.status).toBe(200);
    expect(await allocationsOf(org.one)).toEqual(KEYS_A);
    expect((await eventsOf(org.organisationId)).map((e) => [e.action, e.subject_key])).toEqual([
      ["entitlements_exception_grant", "module.forms"],
      ["entitlements_exception_revoke", "module.forms"],
    ]);
  });

  it("removes and adds one key for one community, keeps the parish's toggle, and audits that community only", async () => {
    const org = await seedOrganisation("alloc", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    await direct`
      insert into platform.community_toggles (community_id, entitlement_key, enabled)
      values (${org.two}::uuid, 'people.directory', false)
    `;
    const removed = await write(admin, "/v1/ops/entitlements/allocations/set", {
      organisationId: org.organisationId,
      communityId: org.two,
      entitlementKey: "people.directory",
      allocated: false,
    });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.text)).toEqual({ saved: true, communities: 1 });
    expect(await allocationsOf(org.two)).toEqual(["module.engagement"]);
    expect(await allocationsOf(org.one)).toEqual(KEYS_A);
    const toggles = await direct`
      select 1 from platform.community_toggles
      where community_id = ${org.two}::uuid and entitlement_key = 'people.directory'
    `;
    expect(toggles).toHaveLength(1);

    const added = await write(admin, "/v1/ops/entitlements/allocations/set", {
      organisationId: org.organisationId,
      communityId: org.two,
      entitlementKey: "people.directory",
      allocated: true,
    });
    expect(added.status).toBe(200);
    expect(await allocationsOf(org.two)).toEqual(KEYS_A);

    expect(await eventsOf(org.organisationId)).toEqual([
      expect.objectContaining({
        action: "entitlements_allocation_remove",
        subject_key: "people.directory",
        target_community_id: org.two,
      }),
      expect.objectContaining({
        action: "entitlements_allocation_add",
        subject_key: "people.directory",
        target_community_id: org.two,
      }),
    ]);
    const audit = await auditOf({ orgId: org.organisationId, communityId: org.two });
    expect(audit.map((row) => row.target_ids.join())).toEqual([org.two, org.two]);
  });

  it("refuses a community of another organisation, and a key the organisation is not entitled to, with no event", async () => {
    const org = await seedOrganisation("scope", "invoiced");
    const other = await seedOrganisation("scope-other", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    const foreign = await write(admin, "/v1/ops/entitlements/allocations/set", {
      organisationId: org.organisationId,
      communityId: other.one,
      entitlementKey: "people.directory",
      allocated: true,
    });
    expect(foreign.status).toBe(404);
    expect(JSON.parse(foreign.text)).toEqual({ error: "community_not_found" });
    const notEntitled = await write(admin, "/v1/ops/entitlements/allocations/set", {
      organisationId: org.organisationId,
      communityId: org.one,
      entitlementKey: "module.giving",
      allocated: true,
    });
    expect(notEntitled.status).toBe(422);
    expect(JSON.parse(notEntitled.text)).toEqual({ error: "not_entitled" });
    const unknown = await write(admin, "/v1/ops/entitlements/allocations/set", {
      organisationId: org.organisationId,
      communityId: org.one,
      entitlementKey: "module.nope",
      allocated: true,
    });
    expect(unknown.status).toBe(422);
    expect(JSON.parse(unknown.text)).toEqual({ error: "unknown_key" });
    expect(await eventsOf(org.organisationId)).toEqual([]);
    expect(await eventsOf(other.organisationId)).toEqual([]);
    expect(await allocationsOf(other.one)).toEqual([]);
  });

  it("gives every community every key with allocate-all: an event with no subject_key, an audit row per community", async () => {
    const org = await seedOrganisation("all", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    await setAllocation(platform, {
      organisationId: org.organisationId,
      communityId: org.two,
      entitlementKey: "people.directory",
      allocated: false,
      now: baseNow,
    });
    expect(await allocationsOf(org.two)).toEqual(["module.engagement"]);
    const answer = await write(admin, "/v1/ops/entitlements/allocations/all", {
      organisationId: org.organisationId,
    });
    expect(answer.status).toBe(200);
    expect(await allocationsOf(org.two)).toEqual(KEYS_A);
    expect(await eventsOf(org.organisationId)).toEqual([
      {
        action: "entitlements_allocate_all",
        subject_key: null,
        target_community_id: null,
        ticket_reference: TICKET,
        request_id: REQUEST_ID,
      },
    ]);
    const audit = await auditOf({ orgId: org.organisationId, communityId: org.one });
    expect(audit.map((row) => row.target_ids.join()).sort()).toEqual([org.one, org.two].sort());
  });

  it("answers 503 and changes nothing when the event cannot be written", async () => {
    const org = await seedOrganisation("evfail", "invoiced");
    await failEventsFor("entitlements_plan_set");
    const answer = await write(admin, "/v1/ops/entitlements/plan/set", {
      organisationId: org.organisationId,
      planKey: planA,
    });
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(answer.text).not.toContain(SEAM_TEXT);
    expect(logged.join("\n")).not.toContain(SEAM_TEXT);
    expect(await allocationsOf(org.one)).toEqual([]);
    const plans = await direct`
      select 1 from platform.organisation_plans where organisation_id = ${org.organisationId}::uuid
    `;
    expect(plans).toHaveLength(0);
    expect(await auditOf({ orgId: org.organisationId, communityId: org.one })).toHaveLength(0);
  });

  it("answers 500 incomplete when the audit row cannot be written; the change stands and a repeat finishes it", async () => {
    const org = await seedOrganisation("incomplete", "invoiced");
    failAppCheckouts = 1;
    const first = await write(admin, "/v1/ops/entitlements/plan/set", {
      organisationId: org.organisationId,
      planKey: planA,
    });
    expect(first.status).toBe(500);
    expect(JSON.parse(first.text)).toEqual({ error: "incomplete" });
    expect(first.text).not.toContain(SEAM_TEXT);
    expect(await allocationsOf(org.one)).toEqual(KEYS_A);
    expect(await eventsOf(org.organisationId)).toHaveLength(1);
    // One of the two audit rows failed, the other was written.
    expect(await auditOf({ orgId: org.organisationId, communityId: org.one })).toHaveLength(1);
    const again = await write(admin, "/v1/ops/entitlements/plan/set", {
      organisationId: org.organisationId,
      planKey: planA,
    });
    expect(again.status).toBe(200);
    expect(await allocationsOf(org.one)).toEqual(KEYS_A);
  });

  it("refuses a write without a valid fresh assertion, with no event and no change", async () => {
    const org = await seedOrganisation("noassert", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    const wrong: AssertionBody = {
      credentialId: b64(new Uint8Array(Buffer.from(newId()))),
      clientDataJSON: b64(new Uint8Array(Buffer.from(newId()))),
      authenticatorData: b64(new Uint8Array(Buffer.from(newId()))),
      signature: b64(new Uint8Array(Buffer.from(newId()))),
    };
    const answer = await post("/v1/ops/entitlements/allocations/set", admin.token, {
      organisationId: org.organisationId,
      communityId: org.two,
      entitlementKey: "people.directory",
      allocated: false,
      ticketReference: TICKET,
      assertion: wrong,
    });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
    expect(await eventsOf(org.organisationId)).toEqual([]);
    expect(await allocationsOf(org.two)).toEqual(KEYS_A);
  });

  it("answers the organisation's modules to admin and support, and lets support write nothing", async () => {
    const org = await seedOrganisation("get", "invoiced");
    await assignPlan(platform, {
      organisationId: org.organisationId,
      planKey: planA,
      now: baseNow,
    });
    await setOrganisationAddOns(platform, {
      organisationId: org.organisationId,
      addOnKeys: [addOnX],
      now: baseNow,
    });
    await grantOverride(platform, {
      organisationId: org.organisationId,
      key: "module.forms",
      expiresAt: new Date("2027-03-31T13:00:00Z"),
      now: baseNow,
    });
    await direct`
      insert into platform.community_toggles (community_id, entitlement_key, enabled)
      values (${org.one}::uuid, 'module.giving', false)
    `;
    for (const operator of [admin, support]) {
      const answer = await post("/v1/ops/entitlements/organisations/get", operator.token, {
        organisationId: org.organisationId,
      });
      expect(answer.status).toBe(200);
      const body = JSON.parse(answer.text) as {
        planKey: string;
        billingSetsPlan: boolean;
        addOns: { key: string; on: boolean }[];
        exceptions: { key: string; expiresAt: string }[];
        entitledKeys: string[];
        communities: { id: string; allocated: string[]; switchedOff: string[] }[];
      };
      expect(body.planKey).toBe(planA);
      expect(body.billingSetsPlan).toBe(false);
      expect(body.addOns.find((a) => a.key === addOnX)).toEqual({ key: addOnX, on: true });
      expect(body.exceptions).toEqual([
        { key: "module.forms", expiresAt: "2027-03-31T13:00:00.000Z" },
      ]);
      expect(body.entitledKeys).toEqual([...KEYS_A, "module.forms", "module.giving"].sort());
      const one = body.communities.find((c) => c.id === org.one);
      expect(one?.allocated).toEqual([...KEYS_A, "module.forms", "module.giving"].sort());
      expect(one?.switchedOff).toEqual(["module.giving"]);
    }
    const refused = await write(support, "/v1/ops/entitlements/allocations/all", {
      organisationId: org.organisationId,
    }).catch(() => null);
    // Support cannot even obtain a passkey challenge for a write.
    expect(refused).toBeNull();
    const direct403 = await post("/v1/ops/entitlements/allocations/all", support.token, {
      organisationId: org.organisationId,
      ticketReference: TICKET,
      assertion: {
        credentialId: "AQ",
        clientDataJSON: "AQ",
        authenticatorData: "AQ",
        signature: "AQ",
      },
    });
    expect(direct403.status).toBe(403);
    expect(await eventsOf(org.organisationId)).toEqual([]);
  });

  it("answers 404 for an organisation that does not exist", async () => {
    const read = await post("/v1/ops/entitlements/organisations/get", admin.token, {
      organisationId: newId(),
    });
    expect(read.status).toBe(404);
    const writeAnswer = await write(admin, "/v1/ops/entitlements/allocations/all", {
      organisationId: newId(),
    });
    expect(writeAnswer.status).toBe(404);
    expect(JSON.parse(writeAnswer.text)).toEqual({ error: "organisation_not_found" });
  });
});
