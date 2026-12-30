import { createHash, generateKeyPairSync, sign as signDer } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BillingUnavailable,
  setMode,
  type CreatePlatformPriceInput,
  type StripeBilling,
  type StripePrice,
} from "@community-hub/billing";
import { opsPasskeyAuthenticateOptionsResponse } from "@community-hub/contracts/ops";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { setPlanBilling, upsertPlan } from "@community-hub/entitlements";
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
const P = "/v1/ops/billing";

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

type FakePrice = StripePrice & { unitAmount: number | null };

describe("the ops billing routes against Postgres", () => {
  const baseNow = new Date("2026-12-08T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  let logged: string[] = [];
  const userIds: string[] = [];
  const challengeIds: string[] = [];
  const orgIds: string[] = [];
  const productIds: string[] = [];
  let admin: Operator;
  let support: Operator;
  let security: Operator;

  // A Stripe that holds one active Price per lookup key and never touches the network. A test sets
  // failPrice to make the next Price creation fail.
  const active = new Map<string, FakePrice>();
  const stripeState = { createCalls: 0, failPrice: false, findCalls: 0, counter: 0 };
  const stripePort = {
    findPriceByLookupKey: async (lookupKey: string) => {
      stripeState.findCalls += 1;
      return active.get(lookupKey) ?? null;
    },
    updatePriceMetadata: async (id: string, metadata: { planKeyTag: string }) => {
      for (const [lookupKey, price] of active) {
        if (price.id === id) {
          const updated = { ...price, planKeyTag: metadata.planKeyTag };
          active.set(lookupKey, updated);
          return updated;
        }
      }
      throw new Error("unknown price");
    },
    createPlatformProduct: async () => {
      const id = `prod_oc_${newId().replaceAll("-", "").slice(-10)}`;
      productIds.push(id);
      return { id };
    },
    createPlatformPrice: async (input: CreatePlatformPriceInput) => {
      stripeState.createCalls += 1;
      if (stripeState.failPrice) {
        stripeState.failPrice = false;
        throw new BillingUnavailable("STRIPE_INVALID_REQUEST");
      }
      stripeState.counter += 1;
      const created: FakePrice = {
        id: `price_oc_${stripeState.counter}_${newId().replaceAll("-", "").slice(-8)}`,
        lookupKey: input.lookupKey,
        productId: input.productId,
        currency: "aud",
        planKeyTag: input.planKeyTag,
        unitAmount: input.amountMinor,
        recurring: input.recurring,
        interval: input.recurring ? "month" : null,
        intervalCount: input.recurring ? 1 : null,
        taxBehavior: input.taxBehavior,
      };
      active.set(input.lookupKey, created);
      return created;
    },
  } as unknown as StripeBilling;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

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
    const answer = await post(`${P}/options`, operator.token, {});
    expect(answer.status).toBe(200);
    const parsed = opsPasskeyAuthenticateOptionsResponse.parse(JSON.parse(answer.text));
    const rows = await direct<{ id: string }[]>`
      select id from identity.passkey_challenges
      where challenge = ${Buffer.from(parsed.challenge, "base64url")}
    `;
    challengeIds.push(rows[0]?.id ?? "");
    return assertionFor(operator.credential, parsed.challenge);
  }

  async function write(
    operator: Operator,
    pattern: string,
    body: Record<string, unknown>,
  ): Promise<Answer> {
    const assertion = await freshAssertion(operator);
    return post(pattern, operator.token, { ...body, ticketReference: TICKET, assertion });
  }

  async function events(
    action: string,
    operatorUserId: string,
  ): Promise<
    {
      target_organisation_id: string | null;
      target_user_id: string | null;
      target_community_id: string | null;
      ticket_reference: string | null;
      request_id: string | null;
    }[]
  > {
    return direct`
      select target_organisation_id::text as target_organisation_id,
             target_user_id::text as target_user_id,
             target_community_id::text as target_community_id,
             ticket_reference, request_id::text as request_id
      from identity.operator_events
      where action = ${action} and user_id = ${operatorUserId}
      order by occurred_at, id
    `;
  }

  async function historyOf(priceKey: string): Promise<
    {
      amount_minor: number;
      stripe_price_id: string;
      previous_stripe_price_id: string | null;
      reason: string;
    }[]
  > {
    return direct`
      select amount_minor, stripe_price_id, previous_stripe_price_id, reason
      from platform.plan_prices
      where price_key = ${priceKey}
      order by created_at, id
    `;
  }

  async function newOrganisation(label: string): Promise<string> {
    const orgId = newId();
    orgIds.push(orgId);
    await platform`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}::uuid, ${`ob-${label}-${orgId.replaceAll("-", "").slice(-8)}`}, 'au', 'explicit')
    `;
    await setMode(platform, orgId, "self_serve");
    return orgId;
  }

  async function dropSeams(): Promise<void> {
    await direct.unsafe("drop trigger if exists test_ob_fail_event on identity.operator_events");
    await direct.unsafe("drop function if exists identity.test_ob_fail_event()");
  }

  async function failEventsFor(action: string): Promise<void> {
    await dropSeams();
    await direct.unsafe(`
      create function identity.test_ob_fail_event() returns trigger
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
      create trigger test_ob_fail_event
      before insert on identity.operator_events
      for each row execute function identity.test_ob_fail_event()
    `);
  }

  function untagged(lookupKey: string, amount: number, recurring: boolean): FakePrice {
    stripeState.counter += 1;
    return {
      id: `price_oc_seed_${stripeState.counter}_${newId().replaceAll("-", "").slice(-8)}`,
      lookupKey,
      productId: `prod_oc_seed_${lookupKey}`,
      currency: "aud",
      planKeyTag: null,
      unitAmount: amount,
      recurring,
      interval: recurring ? "month" : null,
      intervalCount: recurring ? 1 : null,
      taxBehavior: "exclusive",
    };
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
    // The plans the price keys name, with the lookup keys the Prices hold in Stripe.
    for (const [key, lookup] of [
      ["starter", "starter_monthly"],
      ["growth", "growth_monthly"],
    ] as const) {
      await upsertPlan(platform, { key, entitlements: [{ key: "members.view", limit: null }] });
      await setPlanBilling(platform, key, { stripeLookupKey: lookup, trialEligible: false });
    }
    routes = opsRoutes(depsWith());
    admin = await newOperator("ob-admin", "platform_admin");
    support = await newOperator("ob-support", "platform_support");
    security = await newOperator("ob-security", "platform_security");
  });

  beforeEach(() => {
    logged = [];
    stripeState.createCalls = 0;
    stripeState.failPrice = false;
    stripeState.findCalls = 0;
  });

  afterEach(async () => {
    await dropSeams();
  });

  afterAll(async () => {
    await dropSeams();
    // plan_prices and stripe_products are append-only for the platform role; the migrator can clean up.
    await direct.unsafe(
      "delete from platform.plan_prices where operator_user_id = any($1::uuid[])",
      [userIds],
    );
    if (productIds.length > 0) {
      await direct.unsafe(
        "delete from platform.stripe_products where stripe_product_id = any($1::text[])",
        [productIds],
      );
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
      await platform`delete from platform.organisations where id = ${orgId}::uuid`;
    }
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("tags the current Prices, lists them, then changes a price: history, two events, and a later stale change is refused", async () => {
    active.set("starter_monthly", untagged("starter_monthly", 20000, true));
    active.set("growth_monthly", untagged("growth_monthly", 50000, true));

    const tagged = await write(admin, `${P}/prices/tag`, {});
    expect(tagged.status).toBe(200);
    expect(tagged.cacheControl).toBe("no-store");
    expect(JSON.parse(tagged.text)).toEqual({
      results: [
        { priceKey: "starter", status: "tagged" },
        { priceKey: "growth", status: "tagged" },
        { priceKey: "setup_fee", status: "no_active_price" },
      ],
    });
    expect(await events("price_tag", admin.userId)).toHaveLength(1);

    // The list is the database only: it loads with no Stripe call.
    stripeState.findCalls = 0;
    const listed = await post(`${P}/prices/list`, support.token, {});
    expect(listed.status).toBe(200);
    expect(stripeState.findCalls).toBe(0);
    const list = JSON.parse(listed.text) as {
      prices: {
        priceKey: string;
        lookupKey: string;
        latest: { stripePriceId: string; amountMinor: number; reason: string } | null;
        history: { stripePriceId: string; amountMinor: number; reason: string }[];
      }[];
    };
    expect(
      list.prices.map((row) => [row.priceKey, row.lookupKey, row.latest?.amountMinor ?? null]),
    ).toEqual([
      ["starter", "starter_monthly", 20000],
      ["growth", "growth_monthly", 50000],
      ["setup_fee", "setup_fee", null],
    ]);
    const starter = list.prices[0]!.latest!;
    expect(starter.reason).toBe("tagged");
    // The history under each key is read in the same answer, newest first.
    expect(list.prices[0]!.history).toEqual([
      expect.objectContaining({
        stripePriceId: starter.stripePriceId,
        amountMinor: 20000,
        reason: "tagged",
        operatorUserId: admin.userId,
      }),
    ]);
    expect(list.prices[2]!.history).toEqual([]);

    const changed = await write(admin, `${P}/prices/change`, {
      priceKey: "starter",
      amountMinor: 22050,
      expectedCurrentPriceId: starter.stripePriceId,
    });
    expect(changed.status).toBe(200);
    const price = (
      JSON.parse(changed.text) as {
        price: { stripePriceId: string; amountMinor: number; reason: string };
      }
    ).price;
    expect(price).toMatchObject({ amountMinor: 22050, reason: "changed" });
    expect(price.stripePriceId).not.toBe(starter.stripePriceId);
    expect(await historyOf("starter")).toEqual([
      {
        amount_minor: 20000,
        stripe_price_id: starter.stripePriceId,
        previous_stripe_price_id: null,
        reason: "tagged",
      },
      {
        amount_minor: 22050,
        stripe_price_id: price.stripePriceId,
        previous_stripe_price_id: starter.stripePriceId,
        reason: "changed",
      },
    ]);
    const changeEvents = await events("price_change", admin.userId);
    expect(changeEvents).toEqual([
      {
        target_organisation_id: null,
        target_user_id: null,
        target_community_id: null,
        ticket_reference: TICKET,
        request_id: REQUEST_ID,
      },
    ]);

    // The Price the operator was looking at is no longer current.
    const stale = await write(admin, `${P}/prices/change`, {
      priceKey: "starter",
      amountMinor: 30000,
      expectedCurrentPriceId: starter.stripePriceId,
    });
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.text)).toEqual({ error: "price_changed" });
    const same = await write(admin, `${P}/prices/change`, {
      priceKey: "starter",
      amountMinor: 22050,
      expectedCurrentPriceId: price.stripePriceId,
    });
    expect(same.status).toBe(409);
    expect(JSON.parse(same.text)).toEqual({ error: "same_amount" });
    // Each attempt is on record: the event comes first, whatever happens next.
    expect(await events("price_change", admin.userId)).toHaveLength(3);
    expect(await historyOf("starter")).toHaveLength(2);
  });

  it("a Stripe failure on a change leaves exactly one price_change event and no new history row", async () => {
    const before = await events("price_change", admin.userId);
    const history = await historyOf("starter");
    const latest = history[history.length - 1]!;
    stripeState.failPrice = true;
    const answer = await write(admin, `${P}/prices/change`, {
      priceKey: "starter",
      amountMinor: 23000,
      expectedCurrentPriceId: latest.stripe_price_id,
    });
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.text)).toEqual({ error: "stripe_failed" });
    expect(stripeState.createCalls).toBe(1);
    expect(await events("price_change", admin.userId)).toHaveLength(before.length + 1);
    expect(await historyOf("starter")).toEqual(history);
  });

  it("answers 503 and runs nothing when the operator event cannot be written", async () => {
    const history = await historyOf("starter");
    const latest = history[history.length - 1]!;
    const eventsBefore = await events("price_change", admin.userId);
    await failEventsFor("price_change");
    const answer = await write(admin, `${P}/prices/change`, {
      priceKey: "starter",
      amountMinor: 24000,
      expectedCurrentPriceId: latest.stripe_price_id,
    });
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(stripeState.createCalls).toBe(0);
    expect(await historyOf("starter")).toEqual(history);
    expect(await events("price_change", admin.userId)).toHaveLength(eventsBefore.length);
    expect(logged.join("\n")).not.toContain(TICKET);
    expect(logged.join("\n")).not.toContain(SEAM_TEXT);
  });

  it("sync: the preview writes nothing, and Record appends a synced row and an event", async () => {
    // Stripe holds a Price the console has not recorded for growth.
    const outside = untagged("growth_monthly", 52500, true);
    active.set("growth_monthly", outside);
    const eventsBefore = (await events("price_sync", admin.userId)).length;
    const preview = await post(`${P}/prices/sync`, admin.token, {});
    expect(preview.status).toBe(200);
    const rows = (
      JSON.parse(preview.text) as {
        rows: {
          priceKey: string;
          differs: boolean;
          stripe: { priceId: string; amountMinor: number } | null;
        }[];
      }
    ).rows;
    const growth = rows.find((row) => row.priceKey === "growth")!;
    expect(growth.differs).toBe(true);
    expect(growth.stripe).toMatchObject({ priceId: outside.id, amountMinor: 52500 });
    expect(await events("price_sync", admin.userId)).toHaveLength(eventsBefore);
    expect((await post(`${P}/prices/sync`, support.token, {})).status).toBe(403);

    const recorded = await write(admin, `${P}/prices/sync/record`, {
      priceKey: "growth",
      stripePriceId: outside.id,
    });
    expect(recorded.status).toBe(200);
    expect(JSON.parse(recorded.text)).toMatchObject({
      price: { amountMinor: 52500, reason: "synced" },
    });
    expect(await events("price_sync", admin.userId)).toHaveLength(eventsBefore + 1);
    const history = await historyOf("growth");
    expect(history[history.length - 1]).toMatchObject({
      stripe_price_id: outside.id,
      reason: "synced",
    });
  });

  it("only platform_admin writes; platform_support reads; platform_security neither; nothing is recorded for a refusal", async () => {
    for (const operator of [support, security]) {
      // The role is checked before the passkey, so any assertion body will do.
      const refused = await post(`${P}/prices/tag`, operator.token, {
        ticketReference: TICKET,
        assertion: {
          credentialId: "AQ",
          clientDataJSON: "AQ",
          authenticatorData: "AQ",
          signature: "AQ",
        },
      });
      expect(refused.status).toBe(403);
      expect(refused.text).toBe("");
      expect(await events("price_tag", operator.userId)).toHaveLength(0);
    }
    for (const pattern of [`${P}/prices/list`, `${P}/settings/get`]) {
      expect((await post(pattern, support.token, {})).status, pattern).toBe(200);
      expect((await post(pattern, security.token, {})).status, pattern).toBe(403);
    }
    const settings = JSON.parse((await post(`${P}/settings/get`, admin.token, {})).text) as {
      settings: { gstRateBps: number; pricesIncludeGst: boolean } | null;
    };
    expect(settings.settings).toMatchObject({
      gstRateBps: expect.any(Number),
      pricesIncludeGst: expect.any(Boolean),
    });
  });

  it("organisations/get: 404 for an unknown organisation, the listed keys for a known one", async () => {
    const unknown = await post(`${P}/organisations/get`, support.token, {
      organisationId: newId(),
    });
    expect(unknown.status).toBe(404);
    expect(JSON.parse(unknown.text)).toEqual({ error: "not_found" });

    const orgId = await newOrganisation("get");
    const known = await post(`${P}/organisations/get`, support.token, { organisationId: orgId });
    expect(known.status).toBe(200);
    const parsed = JSON.parse(known.text) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual([
      "currentPeriodEnd",
      "hasBillingRecord",
      "listPriceMinor",
      "mode",
      "onCurrentPrice",
      "organisationId",
      "planChoices",
      "planKey",
      "priceAmountMinor",
      "priceMove",
      "quantity",
      "setupFeeOverride",
      "setupFeePaidAt",
      "setupFeePriceMinor",
      "specialPricing",
      "state",
      "stripePriceId",
      "taxRateCurrent",
    ]);
    expect(parsed).toMatchObject({
      organisationId: orgId,
      state: "none",
      mode: "self_serve",
      stripePriceId: null,
      priceAmountMinor: null,
      taxRateCurrent: false,
      setupFeePaidAt: null,
    });
  });

  it("marks the setup fee paid once, with an event that targets the organisation", async () => {
    const orgId = await newOrganisation("fee");
    const first = await write(admin, `${P}/organisations/setup-fee-paid`, {
      organisationId: orgId,
    });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.text)).toEqual({ setupFeePaid: true });
    const paid = JSON.parse(
      (await post(`${P}/organisations/get`, support.token, { organisationId: orgId })).text,
    ) as { setupFeePaidAt: string | null };
    expect(paid.setupFeePaidAt).toBe(baseNow.toISOString());
    const second = await write(admin, `${P}/organisations/setup-fee-paid`, {
      organisationId: orgId,
    });
    expect(second.status).toBe(409);
    expect(JSON.parse(second.text)).toEqual({ error: "already_paid" });
    const marked = await events("setup_fee_mark_paid", admin.userId);
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatchObject({ target_organisation_id: orgId, ticket_reference: TICKET });
    // An unknown organisation is refused before any event.
    const missing = await write(admin, `${P}/organisations/setup-fee-paid`, {
      organisationId: newId(),
    });
    expect(missing.status).toBe(404);
    expect(await events("setup_fee_mark_paid", admin.userId)).toHaveLength(1);
  });

  it("apply-tax-rate on an organisation with no subscription answers 409 after its event", async () => {
    const orgId = await newOrganisation("tax");
    const answer = await write(admin, `${P}/organisations/apply-tax-rate`, {
      organisationId: orgId,
    });
    expect(answer.status).toBe(409);
    expect(["settings_missing", "not_linked"]).toContain(
      (JSON.parse(answer.text) as { error: string }).error,
    );
    const applied = await events("tax_rate_apply", admin.userId);
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ target_organisation_id: orgId, ticket_reference: TICKET });
  });

  it("the list carries at most the last 10 rows of a key, newest first", async () => {
    const before = await historyOf("setup_fee");
    expect(before).toEqual([]);
    // Twelve rows a minute apart, so the order is certain.
    const base = Date.now() + 60_000;
    for (let i = 0; i < 12; i += 1) {
      await platform`
        insert into platform.plan_prices (
          id, price_key, amount_minor, currency, stripe_price_id,
          previous_stripe_price_id, reason, operator_user_id, created_at
        ) values (
          ${newId()}::uuid, 'setup_fee', ${30000 + i}, 'AUD', ${`price_history_${i}`},
          ${i === 0 ? null : `price_history_${i - 1}`}, 'synced',
          ${admin.userId}::uuid, ${new Date(base + i * 60_000)}
        )
      `;
    }
    const listed = JSON.parse((await post(`${P}/prices/list`, support.token, {})).text) as {
      prices: { priceKey: string; history: { amountMinor: number; stripePriceId: string }[] }[];
    };
    const fee = listed.prices.find((row) => row.priceKey === "setup_fee")!;
    expect(fee.history).toHaveLength(10);
    expect(fee.history.map((entry) => entry.amountMinor)).toEqual(
      Array.from({ length: 10 }, (_, i) => 30011 - i),
    );
    expect(fee.history[0]!.stripePriceId).toBe("price_history_11");
  });
});
