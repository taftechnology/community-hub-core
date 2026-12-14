import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import {
  beginPasskeyAuthentication,
  readOperatorSession,
  recordPlatformOperatorEvent,
  verifyPasskeyAssertion,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import {
  findGivingAccountByCommunity,
  getGivingReceiptDefault,
  recordStripeEmailsOff,
  setGivingReceiptDefault,
} from "@community-hub/tenancy";

import type { GateRoute } from "./gate.js";
import { opsGivingRoutes, type OpsGivingDeps } from "./ops-giving-routes.js";
import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  beginPasskeyAuthentication: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));
vi.mock("@community-hub/tenancy", async (importOriginal) => ({
  ...(await importOriginal()),
  findGivingAccountByCommunity: vi.fn(),
  getGivingReceiptDefault: vi.fn(),
  recordStripeEmailsOff: vi.fn(),
  setGivingReceiptDefault: vi.fn(),
}));

const mSession = vi.mocked(readOperatorSession);
const mBegin = vi.mocked(beginPasskeyAuthentication);
const mVerify = vi.mocked(verifyPasskeyAssertion);
const mEvent = vi.mocked(recordPlatformOperatorEvent);
const mFind = vi.mocked(findGivingAccountByCommunity);
const mGet = vi.mocked(getGivingReceiptDefault);
const mEmailsOff = vi.mocked(recordStripeEmailsOff);
const mSet = vi.mocked(setGivingReceiptDefault);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const COMMUNITY = "33333333-3333-4333-8333-333333333333";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-12-14T00:00:00.000Z");
const TICKET = "SUP-1234";
const WORDING_SENTINEL = "WORDING-" + "SENTINEL";
const ASSERTION = {
  credentialId: "AQ",
  clientDataJSON: "AQ",
  authenticatorData: "AQ",
  signature: "AQ",
};

const P = "/v1/ops/giving";
let order: string[] = [];
let logged: string[] = [];

function routesFor(): GateRoute[] {
  const checkout = (_role: string, run: (sql: never) => Promise<unknown>) => run({} as never);
  const deps = {
    checkout,
    now: () => NOW,
    log: (message: string) => {
      logged.push(message);
    },
  } as unknown as OpsGivingDeps;
  const guard: OpsGuardDeps = {
    checkout: checkout as never,
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    opsHostname: HOST,
    permissions: DEFAULT_OPS_PERMISSIONS,
  };
  return opsGivingRoutes(deps, guard);
}

async function call(path: string, body: unknown): Promise<{ status: number; text: string }> {
  const route = routesFor().find((r) => r.pattern === path);
  if (route === undefined) {
    throw new Error(`route ${path} is not registered`);
  }
  const request = new Request(`https://${HOST}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: `https://${HOST}`,
      cookie: "__Host-ops_at=token-1",
    },
    body: JSON.stringify(body),
  });
  const response = await withRequest({ requestId: REQUEST_ID }, () =>
    Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
  );
  return { status: response.status, text: await response.text() };
}

function as(roles: string[]): void {
  mSession.mockResolvedValue({ userId: OPERATOR, roles } as unknown as Awaited<
    ReturnType<typeof readOperatorSession>
  >);
}

const SET_BODY = { wording: WORDING_SENTINEL, ticketReference: TICKET, assertion: ASSERTION };
const OFF_BODY = { communityId: COMMUNITY, ticketReference: TICKET, assertion: ASSERTION };

beforeEach(() => {
  vi.resetAllMocks();
  order = [];
  logged = [];
  as(["platform_admin"]);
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
  mFind.mockResolvedValue({
    providerAccountId: "acct_synthetic",
    communityId: COMMUNITY,
    organisationId: ORG,
    stripeEmailsOffConfirmedAt: null,
  });
  mSet.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ ok: true });
  });
  mEmailsOff.mockImplementation(() => {
    order.push("operation");
    return Promise.resolve({ ok: true, alreadyRecorded: false });
  });
  mGet.mockResolvedValue(null);
});

describe("ops giving routes", () => {
  it("registers five POST ops routes, billing exempt", () => {
    const routes = routesFor();
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      [
        `${P}/receipt-default/get`,
        `${P}/receipt-default/options`,
        `${P}/receipt-default/set`,
        `${P}/stripe-emails-off/options`,
        `${P}/stripe-emails-off/confirm`,
      ]
        .map((p) => `POST ${p}`)
        .sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("ops");
      expect(route.billing).toBe("exempt");
    }
  });

  it("the receipt default is viewed by admin and support, edited by admin only", async () => {
    for (const role of ["platform_admin", "platform_support"]) {
      as([role]);
      expect((await call(`${P}/receipt-default/get`, {})).status, role).toBe(200);
    }
    as(["platform_security"]);
    expect((await call(`${P}/receipt-default/get`, {})).status).toBe(403);
    for (const role of ["platform_support", "platform_security"]) {
      as([role]);
      mEvent.mockClear();
      expect((await call(`${P}/receipt-default/set`, SET_BODY)).status, role).toBe(403);
      expect(mEvent).not.toHaveBeenCalled();
      expect(mSet).not.toHaveBeenCalled();
    }
    as(["platform_admin"]);
    expect((await call(`${P}/receipt-default/set`, SET_BODY)).status).toBe(200);
  });

  it("recording the Stripe-emails step is platform_admin alone", async () => {
    for (const role of ["platform_support", "platform_security"]) {
      as([role]);
      expect((await call(`${P}/stripe-emails-off/confirm`, OFF_BODY)).status, role).toBe(403);
      expect((await call(`${P}/stripe-emails-off/options`, {})).status, role).toBe(403);
      expect(mEvent).not.toHaveBeenCalled();
      expect(mEmailsOff).not.toHaveBeenCalled();
    }
    as(["platform_admin"]);
    expect((await call(`${P}/stripe-emails-off/confirm`, OFF_BODY)).status).toBe(200);
  });

  it("runs passkey, then the event, then the change, and the event names ids only", async () => {
    await call(`${P}/receipt-default/set`, SET_BODY);
    expect(order).toEqual(["verify", "event", "operation"]);
    expect(mEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        operatorUserId: OPERATOR,
        action: "giving_receipt_default_update",
        ticketReference: TICKET,
      }),
    );
    const first = mEvent.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(first).not.toHaveProperty("targetOrganisationId");
    expect(first).not.toHaveProperty("targetCommunityId");
    expect(JSON.stringify(mEvent.mock.calls)).not.toContain(WORDING_SENTINEL);

    order = [];
    mEvent.mockClear();
    await call(`${P}/stripe-emails-off/confirm`, OFF_BODY);
    expect(order).toEqual(["verify", "event", "operation"]);
    expect(mEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "giving_stripe_emails_off",
        targetOrganisationId: ORG,
        targetCommunityId: COMMUNITY,
        ticketReference: TICKET,
      }),
    );
  });

  it("refuses without a passkey, and writes no event or change when the passkey fails", async () => {
    mVerify.mockRejectedValue(new Error("no"));
    for (const [path, body] of [
      [`${P}/receipt-default/set`, SET_BODY],
      [`${P}/stripe-emails-off/confirm`, OFF_BODY],
    ] as const) {
      const answer = await call(path, body);
      expect(answer.status, path).toBeGreaterThanOrEqual(400);
    }
    expect(mEvent).not.toHaveBeenCalled();
    expect(mSet).not.toHaveBeenCalled();
    expect(mEmailsOff).not.toHaveBeenCalled();
    expect(
      (await call(`${P}/receipt-default/set`, { wording: "x", ticketReference: TICKET })).status,
    ).toBe(400);
  });

  it("refuses a wording the table would refuse, and an unknown account, before any event", async () => {
    const blank = await call(`${P}/receipt-default/set`, { ...SET_BODY, wording: "   " });
    expect(blank.status).toBe(400);
    expect(JSON.parse(blank.text)).toEqual({ error: "wording_invalid" });
    mFind.mockResolvedValue(null);
    const none = await call(`${P}/stripe-emails-off/confirm`, OFF_BODY);
    expect(none.status).toBe(404);
    expect(JSON.parse(none.text)).toEqual({ error: "no_account" });
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("answers 503 and runs nothing when the event cannot be written", async () => {
    mEvent.mockRejectedValue(new Error("down"));
    expect((await call(`${P}/receipt-default/set`, SET_BODY)).status).toBe(503);
    expect((await call(`${P}/stripe-emails-off/confirm`, OFF_BODY)).status).toBe(503);
    expect(mSet).not.toHaveBeenCalled();
    expect(mEmailsOff).not.toHaveBeenCalled();
    expect(logged.join(" ")).not.toContain(WORDING_SENTINEL);
  });

  it("a second record of the Stripe-emails step says so", async () => {
    mEmailsOff.mockResolvedValue({ ok: true, alreadyRecorded: true });
    const answer = await call(`${P}/stripe-emails-off/confirm`, OFF_BODY);
    expect(JSON.parse(answer.text)).toEqual({ recorded: true, alreadyRecorded: true });
  });
});
