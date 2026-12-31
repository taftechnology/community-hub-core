import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

import {
  applyCurrentTaxRate,
  BillingUnavailable,
  changePrice,
  changeTaxSettings,
  createPrice,
  currentSettings,
  latestPlanPrice,
  markSetupFeePaid,
  planPriceByStripeId,
  planPriceHistory,
  previewSync,
  readAccount,
  readAccountPriceInfo,
  readPriceMove,
  readSetupFeeOverride,
  readSpecialPrice,
  recordSync,
  subscriptionsOnOlderPrice,
  subscriptionsWithUnknownPrice,
  tagCurrentPrices,
  TaxSettingsError,
  type PlanPrice,
  type StripeBilling,
  changeMode,
  readHeldSession,
} from "@community-hub/billing";
import { getOrganisation } from "@community-hub/tenancy";
import type { KmsPort } from "@community-hub/crypto";
import { currentPlan, planBilling, planByLookupKey } from "@community-hub/entitlements";
import {
  beginPasskeyAuthentication,
  readOperatorSession,
  recordPlatformOperatorEvent,
  verifyPasskeyAssertion,
} from "@community-hub/identity";
import { opsBillingPricesSyncResponse } from "@community-hub/contracts/ops";
import { withRequest } from "@community-hub/kernel";

import type { GateRoute } from "./gate.js";
import { opsBillingRoutes, type OpsBillingDeps } from "./ops-billing-routes.js";
import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

vi.mock("@community-hub/billing", async (importOriginal) => ({
  ...(await importOriginal()),
  applyCurrentTaxRate: vi.fn(),
  changeMode: vi.fn(),
  changePrice: vi.fn(),
  changeTaxSettings: vi.fn(),
  createPrice: vi.fn(),
  currentSettings: vi.fn(),
  latestPlanPrice: vi.fn(),
  markSetupFeePaid: vi.fn(),
  planPriceByStripeId: vi.fn(),
  planPriceHistory: vi.fn(),
  previewSync: vi.fn(),
  readAccount: vi.fn(),
  readAccountPriceInfo: vi.fn(),
  readHeldSession: vi.fn(),
  readPriceMove: vi.fn(),
  readSetupFeeOverride: vi.fn(),
  readSpecialPrice: vi.fn(),
  recordSync: vi.fn(),
  subscriptionsOnOlderPrice: vi.fn(),
  subscriptionsWithUnknownPrice: vi.fn(),
  tagCurrentPrices: vi.fn(),
}));
vi.mock("@community-hub/tenancy", async (importOriginal) => ({
  ...(await importOriginal()),
  getOrganisation: vi.fn(),
}));
vi.mock("@community-hub/entitlements", async (importOriginal) => ({
  ...(await importOriginal()),
  currentPlan: vi.fn(),
  planBilling: vi.fn(),
  planByLookupKey: vi.fn(),
}));
vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  beginPasskeyAuthentication: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));

const mChangeMode = vi.mocked(changeMode);
const mHeld = vi.mocked(readHeldSession);
const mOrganisation = vi.mocked(getOrganisation);
const mSession = vi.mocked(readOperatorSession);
const mBegin = vi.mocked(beginPasskeyAuthentication);
const mVerify = vi.mocked(verifyPasskeyAssertion);
const mEvent = vi.mocked(recordPlatformOperatorEvent);
const mTag = vi.mocked(tagCurrentPrices);
const mCreate = vi.mocked(createPrice);
const mChange = vi.mocked(changePrice);
const mPreview = vi.mocked(previewSync);
const mRecord = vi.mocked(recordSync);
const mChangeTax = vi.mocked(changeTaxSettings);
const mApplyTax = vi.mocked(applyCurrentTaxRate);
const mMarkPaid = vi.mocked(markSetupFeePaid);
const mHistory = vi.mocked(planPriceHistory);
const mOlder = vi.mocked(subscriptionsOnOlderPrice);
const mUnknown = vi.mocked(subscriptionsWithUnknownPrice);
const mSettings = vi.mocked(currentSettings);
const mAccount = vi.mocked(readAccount);
const mInfo = vi.mocked(readAccountPriceInfo);
const mPriceById = vi.mocked(planPriceByStripeId);
const mPlanBilling = vi.mocked(planBilling);
const mPlanByLookup = vi.mocked(planByLookupKey);
const mCurrentPlan = vi.mocked(currentPlan);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-08T00:00:00.000Z");
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const TICKET = "SUP-1234";
const ASSERTION = {
  credentialId: "AQ",
  clientDataJSON: "AQ",
  authenticatorData: "AQ",
  signature: "AQ",
};

// A Stripe port that fails the test on any call: the routes under test never reach it, because
// the operations are mocked and the list route reads the database only.
const stripeCalls: string[] = [];
const STRIPE = new Proxy(
  {},
  {
    get: (_target, name) => () => {
      stripeCalls.push(String(name));
      throw new Error(`unexpected Stripe call ${String(name)}`);
    },
  },
) as unknown as StripeBilling;

function price(overrides: Partial<PlanPrice> = {}): PlanPrice {
  return {
    id: "66666666-6666-4666-8666-666666666666",
    priceKey: "starter",
    amountMinor: 20000,
    currency: "AUD",
    stripePriceId: "price_new",
    previousStripePriceId: "price_old",
    reason: "changed",
    operatorUserId: OPERATOR,
    createdAt: NOW,
    ...overrides,
  };
}

let logged: string[] = [];
let permissions: ReadonlyMap<string, readonly string[]> = DEFAULT_OPS_PERMISSIONS;
// The order the steps ran in, shared by the mocks.
let order: string[] = [];

function makeDeps(): { deps: OpsBillingDeps; guard: OpsGuardDeps } {
  const checkout = (_role: string, run: (sql: never) => Promise<unknown>) => run({} as never);
  const deps = {
    checkout,
    stripe: STRIPE,
    now: () => NOW,
    log: (message: string) => {
      logged.push(message);
    },
  } as unknown as OpsBillingDeps;
  const guard: OpsGuardDeps = {
    checkout: checkout as never,
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    opsHostname: HOST,
    get permissions() {
      return permissions;
    },
  };
  return { deps, guard };
}

function routesFor(): GateRoute[] {
  const { deps, guard } = makeDeps();
  return opsBillingRoutes(deps, guard);
}

function post(
  path: string,
  body: unknown,
  init: { origin?: string | null; cookie?: string | null } = {},
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  const origin = init.origin === undefined ? `https://${HOST}` : init.origin;
  if (origin !== null) {
    headers.set("origin", origin);
  }
  const cookie = init.cookie === undefined ? "__Host-ops_at=token-1" : init.cookie;
  if (cookie !== null) {
    headers.set("cookie", cookie);
  }
  return new Request(`https://${HOST}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function call(
  path: string,
  body: unknown,
  init: { origin?: string | null; cookie?: string | null } = {},
): Promise<{ status: number; text: string; cacheControl: string | null }> {
  const route = routesFor().find((r) => r.method === "POST" && r.pattern === path);
  if (route === undefined) {
    throw new Error(`route ${path} is not registered`);
  }
  const response = await withRequest({ requestId: REQUEST_ID }, () =>
    Promise.resolve(
      route.handle(post(path, body, init), { billing: route.billing, pattern: route.pattern }),
    ),
  );
  return {
    status: response.status,
    text: await response.text(),
    cacheControl: response.headers.get("cache-control"),
  };
}

function sessionFor(roles: string[]): Awaited<ReturnType<typeof readOperatorSession>> {
  return { userId: OPERATOR, roles } as unknown as Awaited<ReturnType<typeof readOperatorSession>>;
}

const P = "/v1/ops/billing";

type WriteCase = {
  path: string;
  body: Record<string, unknown>;
  action: string;
  organisation: boolean;
  // The operation the route runs after the event.
  operation: () => Mock;
};

const WRITES: WriteCase[] = [
  {
    path: `${P}/prices/tag`,
    body: { ticketReference: TICKET, assertion: ASSERTION },
    action: "price_tag",
    organisation: false,
    operation: () => mTag,
  },
  {
    path: `${P}/prices/create`,
    body: {
      priceKey: "setup_fee",
      amountMinor: 150000,
      ticketReference: TICKET,
      assertion: ASSERTION,
    },
    action: "price_create",
    organisation: false,
    operation: () => mCreate,
  },
  {
    path: `${P}/prices/change`,
    body: {
      priceKey: "starter",
      amountMinor: 22050,
      expectedCurrentPriceId: "price_old",
      ticketReference: TICKET,
      assertion: ASSERTION,
    },
    action: "price_change",
    organisation: false,
    operation: () => mChange,
  },
  {
    path: `${P}/prices/sync/record`,
    body: {
      priceKey: "growth",
      stripePriceId: "price_seen",
      ticketReference: TICKET,
      assertion: ASSERTION,
    },
    action: "price_sync",
    organisation: false,
    operation: () => mRecord,
  },
  {
    path: `${P}/settings/change`,
    body: {
      gstRateBps: 1000,
      pricesIncludeGst: false,
      ticketReference: TICKET,
      assertion: ASSERTION,
    },
    action: "tax_settings_change",
    organisation: false,
    operation: () => mChangeTax,
  },
  {
    path: `${P}/organisations/apply-tax-rate`,
    body: { organisationId: ORG, ticketReference: TICKET, assertion: ASSERTION },
    action: "tax_rate_apply",
    organisation: true,
    operation: () => mApplyTax,
  },
  {
    path: `${P}/organisations/setup-fee-paid`,
    body: { organisationId: ORG, ticketReference: TICKET, assertion: ASSERTION },
    action: "setup_fee_mark_paid",
    organisation: true,
    operation: () => mMarkPaid,
  },
  {
    path: `${P}/organisations/mode/set`,
    body: {
      organisationId: ORG,
      mode: "self_serve",
      ticketReference: TICKET,
      assertion: ASSERTION,
    },
    action: "billing_to_card",
    organisation: true,
    operation: () => mChangeMode,
  },
  {
    path: `${P}/organisations/mode/set`,
    body: { organisationId: ORG, mode: "invoiced", ticketReference: TICKET, assertion: ASSERTION },
    action: "billing_to_invoice",
    organisation: true,
    operation: () => mChangeMode,
  },
];

const READS: [string, unknown][] = [
  [`${P}/prices/list`, {}],
  [`${P}/settings/get`, {}],
  [`${P}/organisations/get`, { organisationId: ORG }],
];

beforeEach(() => {
  vi.resetAllMocks();
  // Special pricing, a price move and a setup fee override: none, unless a test sets one.
  vi.mocked(readSpecialPrice).mockResolvedValue(null);
  vi.mocked(readPriceMove).mockResolvedValue(null);
  vi.mocked(readSetupFeeOverride).mockResolvedValue({ amountMinor: null, reason: null });
  vi.mocked(latestPlanPrice).mockImplementation(async (_sql, key) =>
    price({
      priceKey: key,
      amountMinor: key === "setup_fee" ? 100000 : 20000,
      stripePriceId: "price_new",
    }),
  );
  logged = [];
  order = [];
  stripeCalls.length = 0;
  permissions = DEFAULT_OPS_PERMISSIONS;
  mSession.mockImplementation(() => {
    order.push("session");
    return Promise.resolve(sessionFor(["platform_admin"]));
  });
  mBegin.mockResolvedValue({
    challenge: new Uint8Array([1, 2, 3]),
    rpId: HOST,
  } as unknown as Awaited<ReturnType<typeof beginPasskeyAuthentication>>);
  mVerify.mockImplementation(() => {
    order.push("verify");
    return Promise.resolve({} as never);
  });
  mEvent.mockImplementation(() => {
    order.push("event");
    return Promise.resolve(EVENT_ID);
  });
  mTag.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ results: [{ priceKey: "starter", status: "tagged" }] });
  });
  mCreate.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ ok: true, price: price({ reason: "created" }) });
  });
  mChange.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ ok: true, price: price() });
  });
  mRecord.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ ok: true, price: price({ reason: "synced" }) });
  });
  mChangeTax.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({
      id: "77777777-7777-4777-8777-777777777777",
      stripeTaxRateId: "txr_1",
    });
  });
  mApplyTax.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ stripeTaxRateId: "txr_1" });
  });
  mMarkPaid.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve(true);
  });
  mChangeMode.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve("changed");
  });
  mHeld.mockResolvedValue(null);
  // A known organisation; the tests for an unknown one say otherwise.
  mOrganisation.mockResolvedValue({} as never);
  mInfo.mockResolvedValue({ stripePriceId: null, setupFeePaidAt: null });
  mHistory.mockResolvedValue([]);
  mOlder.mockResolvedValue(0);
  mUnknown.mockResolvedValue(0);
  mSettings.mockResolvedValue(null);
  mAccount.mockResolvedValue(null);
  mPriceById.mockResolvedValue(null);
  mPlanBilling.mockResolvedValue({ stripeLookupKey: "starter_monthly", trialEligible: true });
  mPlanByLookup.mockResolvedValue(null);
  mCurrentPlan.mockResolvedValue(null);
  mPreview.mockResolvedValue([]);
});

describe("the route table", () => {
  it("registers exactly the spec's routes, all POST, ops surface, billing exempt", () => {
    const routes = routesFor();
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      [
        `${P}/options`,
        `${P}/prices/list`,
        `${P}/prices/tag`,
        `${P}/prices/create`,
        `${P}/prices/change`,
        `${P}/prices/sync`,
        `${P}/prices/sync/record`,
        `${P}/settings/get`,
        `${P}/settings/change`,
        `${P}/organisations/get`,
        `${P}/organisations/apply-tax-rate`,
        `${P}/organisations/setup-fee-paid`,
        `${P}/organisations/mode/set`,
      ]
        .map((pattern) => `POST ${pattern}`)
        .sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("ops");
      expect(route.billing).toBe("exempt");
    }
  });

  it("every answer is no-store", async () => {
    for (const [path, body] of READS) {
      mAccount.mockResolvedValue(null);
      expect((await call(path, body)).cacheControl, path).toBe("no-store");
    }
    for (const write of WRITES) {
      expect((await call(write.path, write.body)).cacheControl, write.path).toBe("no-store");
      expect((await call(write.path, {})).cacheControl, `${write.path} refused`).toBe("no-store");
    }
  });
});

describe("the permission map (setting 1)", () => {
  it("gives view to platform_admin and platform_support, and edit to platform_admin only", () => {
    const holders = (permission: string): string[] =>
      [...DEFAULT_OPS_PERMISSIONS.entries()]
        .filter(([, list]) => list.includes(permission))
        .map(([role]) => role)
        .sort();
    expect(holders("ops.billing.view")).toEqual(["platform_admin", "platform_support"]);
    expect(holders("ops.billing.edit")).toEqual(["platform_admin"]);
  });

  it("every write route refuses platform_support and platform_security, and runs for platform_admin", async () => {
    for (const write of WRITES) {
      for (const role of ["platform_support", "platform_security"]) {
        mSession.mockResolvedValue(sessionFor([role]));
        mEvent.mockClear();
        mVerify.mockClear();
        write.operation().mockClear();
        const answer = await call(write.path, write.body);
        expect(answer.status, `${write.path} ${role}`).toBe(403);
        expect(answer.text).toBe("");
        expect(mVerify).not.toHaveBeenCalled();
        expect(mEvent).not.toHaveBeenCalled();
        expect(write.operation()).not.toHaveBeenCalled();
      }
      mSession.mockImplementation(() => Promise.resolve(sessionFor(["platform_admin"])));
      expect((await call(write.path, write.body)).status, write.path).toBe(200);
    }
  });

  it("the passkey options and the sync preview need ops.billing.edit too", async () => {
    for (const path of [`${P}/options`, `${P}/prices/sync`]) {
      for (const role of ["platform_support", "platform_security"]) {
        mSession.mockResolvedValue(sessionFor([role]));
        expect((await call(path, {})).status, `${path} ${role}`).toBe(403);
      }
      mSession.mockResolvedValue(sessionFor(["platform_admin"]));
      expect((await call(path, {})).status, `${path} admin`).toBe(200);
    }
    expect(mPreview).toHaveBeenCalledTimes(1);
  });

  it("every read route runs for platform_support and refuses platform_security", async () => {
    mAccount.mockResolvedValue({ mode: "invoiced" } as never);
    for (const [path, body] of READS) {
      mSession.mockResolvedValue(sessionFor(["platform_security"]));
      expect((await call(path, body)).status, `${path} security`).toBe(403);
      for (const role of ["platform_support", "platform_admin"]) {
        mSession.mockResolvedValue(sessionFor([role]));
        const answer = await call(path, body);
        expect(answer.status, `${path} ${role}`).not.toBe(403);
        expect(answer.status, `${path} ${role}`).not.toBe(401);
      }
    }
  });
});

describe("the ops write order (setting 2)", () => {
  it("runs Origin, session, body, passkey, event, then the operation", async () => {
    for (const write of WRITES) {
      order = [];
      const answer = await call(write.path, write.body);
      expect(answer.status, write.path).toBe(200);
      expect(order, write.path).toEqual(["session", "verify", "session", "event", "operation"]);
    }
  });

  it("records the event with the action, the operator, the ticket, and an organisation target only where it belongs", async () => {
    for (const write of WRITES) {
      mEvent.mockClear();
      await call(write.path, write.body);
      expect(mEvent, write.path).toHaveBeenCalledTimes(1);
      const input = mEvent.mock.calls[0]![1];
      expect(input.action).toBe(write.action);
      expect(input.operatorUserId).toBe(OPERATOR);
      expect(input.ticketReference).toBe(TICKET);
      expect(input.requestId).toBe(REQUEST_ID);
      expect(input.targetOrganisationId).toBe(write.organisation ? ORG : undefined);
      expect(input.targetCommunityId).toBeUndefined();
    }
  });

  it("answers 403 fresh_required when there is no valid assertion, and nothing else runs", async () => {
    mVerify.mockResolvedValue(null as never);
    for (const write of WRITES) {
      mEvent.mockClear();
      const answer = await call(write.path, write.body);
      expect(answer.status, write.path).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
      expect(mEvent).not.toHaveBeenCalled();
      expect(write.operation()).not.toHaveBeenCalled();
    }
    expect(stripeCalls).toEqual([]);
  });

  it("answers 400 for a missing or malformed ticket, before the passkey is checked", async () => {
    for (const write of WRITES) {
      for (const ticket of [undefined, "", "ab", "has space", "SUP_1234", "x".repeat(33)]) {
        const body: Record<string, unknown> = { ...write.body };
        if (ticket === undefined) {
          delete body.ticketReference;
        } else {
          body.ticketReference = ticket;
        }
        mVerify.mockClear();
        mEvent.mockClear();
        const answer = await call(write.path, body);
        expect(answer.status, `${write.path} ${String(ticket)}`).toBe(400);
        expect(mVerify).not.toHaveBeenCalled();
        expect(mEvent).not.toHaveBeenCalled();
        expect(write.operation()).not.toHaveBeenCalled();
      }
    }
  });

  it("answers 400 for an unknown field or a missing assertion", async () => {
    for (const write of WRITES) {
      expect((await call(write.path, { ...write.body, extra: 1 })).status, write.path).toBe(400);
      const without: Record<string, unknown> = { ...write.body };
      delete without.assertion;
      expect((await call(write.path, without)).status, write.path).toBe(400);
      expect(mEvent).not.toHaveBeenCalled();
    }
  });

  it("answers 403 when the role is removed between the assertion and the re-read", async () => {
    for (const write of WRITES) {
      mEvent.mockClear();
      mSession
        .mockReset()
        .mockResolvedValueOnce(sessionFor(["platform_admin"]))
        .mockResolvedValueOnce(sessionFor(["platform_support"]));
      const answer = await call(write.path, write.body);
      expect(answer.status, write.path).toBe(403);
      expect(mVerify).toHaveBeenCalled();
      expect(mEvent).not.toHaveBeenCalled();
      expect(write.operation()).not.toHaveBeenCalled();
    }
    expect(stripeCalls).toEqual([]);
  });

  it("answers 401 with no session cookie, and 403 for a cross-origin request, before anything is read", async () => {
    for (const write of WRITES) {
      mSession.mockClear();
      expect((await call(write.path, write.body, { cookie: null })).status).toBe(401);
      const cross = await call(write.path, write.body, { origin: "https://evil.example.test" });
      expect(cross.status, write.path).toBe(403);
      const none = await call(write.path, write.body, { origin: null });
      expect(none.status, write.path).toBe(403);
      expect(mSession).not.toHaveBeenCalled();
      expect(mEvent).not.toHaveBeenCalled();
      expect(write.operation()).not.toHaveBeenCalled();
    }
  });

  it("answers 503 and runs nothing else when the operator event fails", async () => {
    mEvent.mockRejectedValue(new Error("event store down"));
    for (const write of WRITES) {
      const answer = await call(write.path, write.body);
      expect(answer.status, write.path).toBe(503);
      expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
      expect(write.operation()).not.toHaveBeenCalled();
    }
    expect(logged.every((line) => !line.includes(TICKET))).toBe(true);
    expect(stripeCalls).toEqual([]);
  });

  it("the sync preview needs a session and the edit permission but no passkey, ticket or event", async () => {
    const answer = await call(`${P}/prices/sync`, {});
    expect(answer.status).toBe(200);
    expect(mVerify).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
    expect((await call(`${P}/prices/sync`, { ticketReference: TICKET })).status).toBe(400);
    expect(
      (await call(`${P}/prices/sync`, {}, { origin: "https://evil.example.test" })).status,
    ).toBe(403);
    expect((await call(`${P}/prices/sync`, {}, { cookie: null })).status).toBe(401);
  });
});

describe("integer amounts in range (setting 3)", () => {
  it("refuses 0, 10000001, 150.5 and a string with 400, before the passkey", async () => {
    const targets = WRITES.filter((write) => "amountMinor" in write.body);
    expect(targets.map((write) => write.action)).toEqual(["price_create", "price_change"]);
    for (const write of targets) {
      mEvent.mockClear();
      write.operation().mockClear();
      for (const amountMinor of [0, 10_000_001, 150.5, "200", -5, null]) {
        mVerify.mockClear();
        const answer = await call(write.path, { ...write.body, amountMinor });
        expect(answer.status, `${write.path} ${String(amountMinor)}`).toBe(400);
        expect(mVerify).not.toHaveBeenCalled();
        expect(mEvent).not.toHaveBeenCalled();
        expect(write.operation()).not.toHaveBeenCalled();
      }
      for (const amountMinor of [1, 10_000_000]) {
        expect((await call(write.path, { ...write.body, amountMinor })).status).toBe(200);
      }
    }
  });

  it("refuses a GST rate that is not an integer from 0 to 5000", async () => {
    const write = WRITES.find((w) => w.action === "tax_settings_change")!;
    for (const gstRateBps of [5001, -1, 10.5, "1000"]) {
      const answer = await call(write.path, { ...write.body, gstRateBps });
      expect(answer.status, String(gstRateBps)).toBe(400);
    }
    expect(mChangeTax).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("passes the integers on unchanged", async () => {
    await call(`${P}/prices/change`, WRITES[2]!.body);
    expect(mChange.mock.calls[0]![1]).toEqual({
      priceKey: "starter",
      amountMinor: 22050,
      expectedCurrentPriceId: "price_old",
    });
    await call(`${P}/prices/create`, WRITES[1]!.body);
    expect(mCreate.mock.calls[0]![1]).toEqual({ priceKey: "setup_fee", amountMinor: 150000 });
  });
});

describe("the event is written before the change", () => {
  it("a Stripe failure on a price change leaves exactly one price_change event", async () => {
    mChange.mockImplementation(() => {
      order.push("operation");
      return Promise.resolve({ ok: false, error: "stripe_failed" });
    });
    const answer = await call(`${P}/prices/change`, WRITES[2]!.body);
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.text)).toEqual({ error: "stripe_failed" });
    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(mEvent.mock.calls[0]![1].action).toBe("price_change");
    expect(order).toEqual(["session", "verify", "session", "event", "operation"]);
  });

  it("an operation that throws answers 503 after the event, and logs a stage word only", async () => {
    mChange.mockRejectedValue(new Error(`boom ${TICKET} price_old`));
    const answer = await call(`${P}/prices/change`, WRITES[2]!.body);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(logged).toEqual(["ops_billing_failed:price_change:operation"]);
  });
});

describe("the error answers", () => {
  const CHANGE = WRITES[2]!;
  const table: [string, number][] = [
    ["price_busy", 409],
    ["price_changed", 409],
    ["stripe_ahead", 409],
    ["same_amount", 409],
    ["not_tagged", 409],
    ["no_lookup_key", 409],
    ["price_exists", 409],
    ["no_active_price", 409],
    ["settings_missing", 409],
    ["unsupported_price", 422],
    ["recorded_in_stripe_only", 500],
    ["stripe_failed", 502],
    ["stripe_unknown", 504],
  ];

  it("maps each price operation code to its status and a body of just the code", async () => {
    for (const [error, status] of table) {
      mChange.mockResolvedValue({ ok: false, error } as never);
      const answer = await call(CHANGE.path, CHANGE.body);
      expect(answer.status, error).toBe(status);
      expect(JSON.parse(answer.text), error).toEqual({ error });
    }
  });

  it("maps the same codes for create and sync record", async () => {
    mCreate.mockResolvedValue({ ok: false, error: "price_exists" });
    expect((await call(WRITES[1]!.path, WRITES[1]!.body)).status).toBe(409);
    mRecord.mockResolvedValue({ ok: false, error: "price_changed" });
    expect((await call(WRITES[3]!.path, WRITES[3]!.body)).status).toBe(409);
  });

  it("answers 409 no_lookup_key for create, change and sync record", async () => {
    for (const [index, operation] of [
      [1, mCreate],
      [2, mChange],
      [3, mRecord],
    ] as const) {
      operation.mockResolvedValue({ ok: false, error: "no_lookup_key" } as never);
      const write = WRITES[index]!;
      const answer = await call(write.path, write.body);
      expect(answer.status, write.path).toBe(409);
      expect(JSON.parse(answer.text), write.path).toEqual({ error: "no_lookup_key" });
    }
  });

  it("answers the tag with 200 and a no_lookup_key status for the keyless plan", async () => {
    mTag.mockResolvedValue({
      results: [
        { priceKey: "starter", status: "tagged" },
        { priceKey: "growth", status: "no_lookup_key" },
        { priceKey: "setup_fee", status: "tagged" },
      ],
    });
    const answer = await call(WRITES[0]!.path, WRITES[0]!.body);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      results: [
        { priceKey: "starter", status: "tagged" },
        { priceKey: "growth", status: "no_lookup_key" },
        { priceKey: "setup_fee", status: "tagged" },
      ],
    });
  });

  it("a bad passkey assertion on a keyless plan answers fresh_required, before the key is looked at", async () => {
    mPlanBilling.mockResolvedValue({ stripeLookupKey: null, trialEligible: false });
    mVerify.mockResolvedValue(null as never);
    for (const index of [1, 2, 3]) {
      mEvent.mockClear();
      const write = WRITES[index]!;
      const body = { ...write.body, priceKey: "growth" };
      const answer = await call(write.path, body);
      expect(answer.status, write.path).toBe(403);
      expect(JSON.parse(answer.text), write.path).toEqual({ error: "fresh_required" });
      expect(mEvent).not.toHaveBeenCalled();
      expect(write.operation()).not.toHaveBeenCalled();
    }
  });

  it("an operation that throws something other than a refusal still answers 503 unavailable", async () => {
    mChange.mockRejectedValue(new Error("plan growth has no Stripe lookup key"));
    const answer = await call(WRITES[2]!.path, WRITES[2]!.body);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(logged).toEqual(["ops_billing_failed:price_change:operation"]);
  });

  it("answers the tag results with their per-key status", async () => {
    mTag.mockResolvedValue({
      results: [
        { priceKey: "starter", status: "tagged" },
        { priceKey: "growth", status: "price_busy" },
        { priceKey: "setup_fee", status: "no_active_price" },
      ],
    });
    const answer = await call(WRITES[0]!.path, WRITES[0]!.body);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      results: [
        { priceKey: "starter", status: "tagged" },
        { priceKey: "growth", status: "price_busy" },
        { priceKey: "setup_fee", status: "no_active_price" },
      ],
    });
  });

  it("maps a refused or unanswered Stripe call on the GST routes to 502 and 504", async () => {
    const tax = WRITES.find((w) => w.action === "tax_settings_change")!;
    mChangeTax.mockRejectedValue(new BillingUnavailable("STRIPE_INVALID_REQUEST"));
    expect((await call(tax.path, tax.body)).status).toBe(502);
    mChangeTax.mockRejectedValue(new BillingUnavailable("STRIPE_CONNECTION"));
    expect((await call(tax.path, tax.body)).status).toBe(504);
    mChangeTax.mockRejectedValue(new TaxSettingsError("BILLING_SETTINGS_MISSING"));
    const missing = await call(tax.path, tax.body);
    expect(missing.status).toBe(409);
    expect(JSON.parse(missing.text)).toEqual({ error: "settings_missing" });
    const apply = WRITES.find((w) => w.action === "tax_rate_apply")!;
    mApplyTax.mockRejectedValue(new TaxSettingsError("BILLING_NOT_LINKED"));
    const notLinked = await call(apply.path, apply.body);
    expect(notLinked.status).toBe(409);
    expect(JSON.parse(notLinked.text)).toEqual({ error: "not_linked" });
    mApplyTax.mockRejectedValue(new BillingUnavailable("STRIPE_AUTH"));
    expect((await call(apply.path, apply.body)).status).toBe(502);
  });

  it("the sync preview maps a Stripe failure to 502 or 504 and answers nothing else", async () => {
    mPreview.mockRejectedValue(new BillingUnavailable("STRIPE_AUTH"));
    const refused = await call(`${P}/prices/sync`, {});
    expect(refused.status).toBe(502);
    expect(JSON.parse(refused.text)).toEqual({ error: "stripe_failed" });
    mPreview.mockRejectedValue(new BillingUnavailable("STRIPE_CONNECTION"));
    const unknown = await call(`${P}/prices/sync`, {});
    expect(unknown.status).toBe(504);
    expect(JSON.parse(unknown.text)).toEqual({ error: "stripe_unknown" });
    mPreview.mockRejectedValue(new Error("database down"));
    expect((await call(`${P}/prices/sync`, {})).status).toBe(503);
  });

  it("an already-paid setup fee answers 409 already_paid, before or after the event", async () => {
    const paid = WRITES.find((w) => w.action === "setup_fee_mark_paid")!;
    mInfo.mockResolvedValue({ stripePriceId: null, setupFeePaidAt: NOW });
    const early = await call(paid.path, paid.body);
    expect(early.status).toBe(409);
    expect(JSON.parse(early.text)).toEqual({ error: "already_paid" });
    expect(mEvent).not.toHaveBeenCalled();
    // The fee was paid between the read and the write.
    mInfo.mockResolvedValue({ stripePriceId: null, setupFeePaidAt: null });
    mMarkPaid.mockResolvedValue(false);
    const late = await call(paid.path, paid.body);
    expect(late.status).toBe(409);
    expect(JSON.parse(late.text)).toEqual({ error: "already_paid" });
    expect(mEvent).toHaveBeenCalledTimes(1);
  });

  it("an organisation with no billing row answers 404 before any event", async () => {
    // For the mode change, an organisation that does not exist: one with no row can be changed.
    mOrganisation.mockResolvedValue(null);
    mInfo.mockResolvedValue(null);
    for (const write of WRITES.filter((w) => w.organisation)) {
      const answer = await call(write.path, write.body);
      expect(answer.status, write.path).toBe(404);
      expect(JSON.parse(answer.text)).toEqual({ error: "not_found" });
    }
    expect(mEvent).not.toHaveBeenCalled();
    expect(mApplyTax).not.toHaveBeenCalled();
    expect(mMarkPaid).not.toHaveBeenCalled();
  });
});

describe("the reads", () => {
  it("prices/list reads the database only and answers a row per key", async () => {
    mPlanBilling.mockImplementation((_sql, key) =>
      Promise.resolve({ stripeLookupKey: `${key}_monthly`, trialEligible: true }),
    );
    // Newest first, as the history read answers.
    const starterHistory = [
      price(),
      price({
        id: "66666666-6666-4666-8666-666666666667",
        amountMinor: 18000,
        stripePriceId: "price_old",
        previousStripePriceId: null,
        reason: "tagged",
        createdAt: new Date("2026-12-01T00:00:00.000Z"),
      }),
    ];
    mHistory.mockImplementation((_sql, key) =>
      Promise.resolve(key === "starter" ? starterHistory : []),
    );
    mOlder.mockImplementation((_sql, key) => Promise.resolve(key === "starter" ? 3 : 0));
    mUnknown.mockImplementation((_sql, key) => Promise.resolve(key === "starter" ? 2 : 0));
    const answer = await call(`${P}/prices/list`, {});
    expect(answer.status).toBe(200);
    expect(stripeCalls).toEqual([]);
    expect(JSON.parse(answer.text)).toEqual({
      prices: [
        {
          priceKey: "starter",
          lookupKey: "starter_monthly",
          latest: {
            stripePriceId: "price_new",
            amountMinor: 20000,
            currency: "AUD",
            reason: "changed",
            createdAt: NOW.toISOString(),
          },
          history: [
            {
              stripePriceId: "price_new",
              amountMinor: 20000,
              currency: "AUD",
              reason: "changed",
              createdAt: NOW.toISOString(),
              operatorUserId: OPERATOR,
            },
            {
              stripePriceId: "price_old",
              amountMinor: 18000,
              currency: "AUD",
              reason: "tagged",
              createdAt: "2026-12-01T00:00:00.000Z",
              operatorUserId: OPERATOR,
            },
          ],
          olderPriceCount: 3,
          unknownPriceCount: 2,
        },
        {
          priceKey: "growth",
          lookupKey: "growth_monthly",
          latest: null,
          history: [],
          olderPriceCount: 0,
          unknownPriceCount: 0,
        },
        {
          priceKey: "setup_fee",
          lookupKey: "setup_fee",
          latest: null,
          history: [],
          olderPriceCount: 0,
          unknownPriceCount: 0,
        },
      ],
    });
    // At most the last 10 rows of each key are read.
    expect(mHistory.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      ["starter", 10],
      ["growth", 10],
      ["setup_fee", 10],
    ]);
  });

  it("prices/sync answers the preview rows with the history mapped", async () => {
    mPreview.mockResolvedValue([
      {
        priceKey: "starter",
        lookupKey: "starter_monthly",
        stripe: {
          priceId: "price_s",
          amountMinor: 21000,
          currency: "aud",
          tagged: false,
          supported: true,
        },
        latest: price(),
        differs: true,
      },
    ]);
    const answer = await call(`${P}/prices/sync`, {});
    expect(JSON.parse(answer.text)).toEqual({
      rows: [
        {
          priceKey: "starter",
          lookupKey: "starter_monthly",
          stripe: {
            priceId: "price_s",
            amountMinor: 21000,
            currency: "aud",
            tagged: false,
            supported: true,
          },
          latest: {
            stripePriceId: "price_new",
            amountMinor: 20000,
            currency: "AUD",
            reason: "changed",
            createdAt: NOW.toISOString(),
          },
          differs: true,
        },
      ],
    });
  });

  it("prices/sync answers a keyless plan's row with a null lookup key and parses against the contract", async () => {
    mPreview.mockResolvedValue([
      { priceKey: "growth", lookupKey: null, stripe: null, latest: null, differs: false },
    ]);
    const answer = await call(`${P}/prices/sync`, {});
    expect(answer.status).toBe(200);
    const body = JSON.parse(answer.text);
    expect(body).toEqual({
      rows: [{ priceKey: "growth", lookupKey: null, stripe: null, latest: null, differs: false }],
    });
    expect(opsBillingPricesSyncResponse.safeParse(body).success).toBe(true);
  });

  it("settings/get answers the current row, or null", async () => {
    expect(JSON.parse((await call(`${P}/settings/get`, {})).text)).toEqual({ settings: null });
    mSettings.mockResolvedValue({
      id: "77777777-7777-4777-8777-777777777777",
      gstRateBps: 1000,
      pricesIncludeGst: false,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_1",
      note: "ops console",
      createdAt: NOW,
    });
    expect(JSON.parse((await call(`${P}/settings/get`, {})).text)).toEqual({
      settings: {
        gstRateBps: 1000,
        pricesIncludeGst: false,
        trialDays: 14,
        graceDays: 7,
        createdAt: NOW.toISOString(),
      },
    });
  });

  it("settings/change writes the note `ops console` and carries the trial and grace days over", async () => {
    const write = WRITES.find((w) => w.action === "tax_settings_change")!;
    const answer = await call(write.path, write.body);
    expect(JSON.parse(answer.text)).toEqual({ settingsId: "77777777-7777-4777-8777-777777777777" });
    expect(mChangeTax.mock.calls[0]![1]).toEqual({
      gstRateBps: 1000,
      pricesIncludeGst: false,
      note: "ops console",
    });
  });

  it("organisations/get answers 404 for an unknown organisation", async () => {
    mOrganisation.mockResolvedValue(null);
    mInfo.mockResolvedValue(null);
    const answer = await call(`${P}/organisations/get`, { organisationId: ORG });
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.text)).toEqual({ error: "not_found" });
  });

  it("organisations/get answers exactly the listed keys, with no Stripe call and no personal data", async () => {
    mAccount.mockResolvedValue({
      organisationId: ORG,
      mode: "self_serve",
      stripeCustomerId: "cus_secret",
      stripeSubscriptionId: "sub_secret",
      stripeStatus: "active",
      planLookupKey: "starter_monthly",
      quantity: 3,
      currentPeriodEnd: new Date("2027-01-15T03:00:00.000Z"),
      trialEnd: null,
      trialUsedAt: null,
      unpaidSince: null,
      graceUntil: null,
      taxRateId: "txr_1",
      syncedAt: null,
      stripeScheduleId: null,
    });
    mInfo.mockResolvedValue({ stripePriceId: "price_new", setupFeePaidAt: NOW });
    mSettings.mockResolvedValue({
      id: "77777777-7777-4777-8777-777777777777",
      gstRateBps: 1000,
      pricesIncludeGst: false,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_1",
      note: "ops console",
      createdAt: NOW,
    });
    mPlanByLookup.mockResolvedValue({ key: "starter" });
    mPriceById.mockResolvedValue(price());
    const answer = await call(`${P}/organisations/get`, { organisationId: ORG });
    expect(answer.status).toBe(200);
    const parsed = JSON.parse(answer.text) as Record<string, unknown>;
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
    expect(parsed).toEqual({
      organisationId: ORG,
      state: "ok",
      mode: "self_serve",
      hasBillingRecord: true,
      planChoices: [],
      planKey: "starter",
      quantity: 3,
      stripePriceId: "price_new",
      priceAmountMinor: 20000,
      taxRateCurrent: true,
      setupFeePaidAt: NOW.toISOString(),
      currentPeriodEnd: "2027-01-15T03:00:00.000Z",
      specialPricing: null,
      priceMove: null,
      setupFeeOverride: { amountMinor: null, reason: null },
      listPriceMinor: 20000,
      onCurrentPrice: true,
      setupFeePriceMinor: 100000,
    });
    expect(answer.text).not.toContain("cus_secret");
    expect(answer.text).not.toContain("sub_secret");
    expect(stripeCalls).toEqual([]);
  });

  it("organisations/get shows an unrecorded Price as null and an old TaxRate as not current", async () => {
    mAccount.mockResolvedValue({
      organisationId: ORG,
      mode: "self_serve",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      stripeStatus: null,
      planLookupKey: null,
      quantity: null,
      currentPeriodEnd: null,
      trialEnd: null,
      trialUsedAt: null,
      unpaidSince: null,
      graceUntil: null,
      taxRateId: "txr_old",
      syncedAt: null,
      stripeScheduleId: null,
    });
    mInfo.mockResolvedValue({ stripePriceId: "price_gone", setupFeePaidAt: null });
    mSettings.mockResolvedValue({
      id: "77777777-7777-4777-8777-777777777777",
      gstRateBps: 1000,
      pricesIncludeGst: false,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_new",
      note: "ops console",
      createdAt: NOW,
    });
    mCurrentPlan.mockResolvedValue({ key: "growth", stripeLookupKey: null, trialEligible: true });
    const parsed = JSON.parse(
      (await call(`${P}/organisations/get`, { organisationId: ORG })).text,
    ) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      state: "none",
      planKey: "growth",
      stripePriceId: "price_gone",
      priceAmountMinor: null,
      taxRateCurrent: false,
      setupFeePaidAt: null,
    });
  });
});

describe("the passkey options", () => {
  it("issues a challenge for platform_admin and refuses others", async () => {
    const answer = await call(`${P}/options`, {});
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ rpId: HOST, userVerification: "required" });
    expect((await call(`${P}/options`, { extra: 1 })).status).toBe(400);
  });
});
