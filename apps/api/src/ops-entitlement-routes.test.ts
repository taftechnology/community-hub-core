import { beforeEach, describe, expect, it, vi } from "vitest";

import { readAccount } from "@community-hub/billing";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import type { KmsPort } from "@community-hub/crypto";
import {
  allocateAll,
  assignPlan,
  EntitlementError,
  grantOverride,
  readOrganisationModules,
  revokeOverride,
  setAllocation,
  setOrganisationAddOns,
  type OrganisationModules,
} from "@community-hub/entitlements";
import {
  beginPasskeyAuthentication,
  readOperatorSession,
  recordPlatformOperatorEvent,
  verifyPasskeyAssertion,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";

import type { GateRoute } from "./gate.js";
import { opsEntitlementRoutes, type OpsEntitlementDeps } from "./ops-entitlement-routes.js";
import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

vi.mock("@community-hub/billing", async (importOriginal) => ({
  ...(await importOriginal()),
  readAccount: vi.fn(),
}));
vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  beginPasskeyAuthentication: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));
vi.mock("@community-hub/entitlements", async (importOriginal) => ({
  ...(await importOriginal()),
  readOrganisationModules: vi.fn(),
  assignPlan: vi.fn(),
  setOrganisationAddOns: vi.fn(),
  grantOverride: vi.fn(),
  revokeOverride: vi.fn(),
  setAllocation: vi.fn(),
  allocateAll: vi.fn(),
}));
vi.mock("@community-hub/db", async (importOriginal) => ({
  ...(await importOriginal()),
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(),
}));

const mSession = vi.mocked(readOperatorSession);
const mBegin = vi.mocked(beginPasskeyAuthentication);
const mVerify = vi.mocked(verifyPasskeyAssertion);
const mEvent = vi.mocked(recordPlatformOperatorEvent);
const mRead = vi.mocked(readOrganisationModules);
const mAccount = vi.mocked(readAccount);
const mAssignPlan = vi.mocked(assignPlan);
const mAddOns = vi.mocked(setOrganisationAddOns);
const mGrant = vi.mocked(grantOverride);
const mRevoke = vi.mocked(revokeOverride);
const mSetAllocation = vi.mocked(setAllocation);
const mAllocateAll = vi.mocked(allocateAll);
const mWithApp = vi.mocked(withAppTransaction);
const mAudit = vi.mocked(appendAuditEvent);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const COMMUNITY = "33333333-3333-4333-8333-333333333333";
const COMMUNITY_TWO = "66666666-6666-4666-8666-666666666666";
const OTHER_COMMUNITY = "77777777-7777-4777-8777-777777777777";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
// 11:00 on 14 December 2026 in Sydney (UTC+11).
const NOW = new Date("2026-12-14T00:00:00.000Z");
const TICKET = "SUP-1234";
const ASSERTION = {
  credentialId: "AQ",
  clientDataJSON: "AQ",
  authenticatorData: "AQ",
  signature: "AQ",
};

const P = "/v1/ops/entitlements";
let order: string[] = [];
let logged: string[] = [];

function modules(overrides: Partial<OrganisationModules> = {}): OrganisationModules {
  return {
    organisationId: ORG,
    planKey: "starter",
    plans: [{ key: "starter" }, { key: "growth" }],
    addOns: [
      { key: "sms_pack", on: true },
      { key: "extra_forms", on: false },
    ],
    exceptions: [],
    entitledKeys: ["module.engagement", "people.directory"],
    communities: [
      {
        id: COMMUNITY,
        slug: "one",
        name: "One",
        allocated: ["module.engagement"],
        switchedOff: [],
      },
      { id: COMMUNITY_TWO, slug: "two", name: null, allocated: [], switchedOff: [] },
    ],
    ...overrides,
  };
}

function routesFor(): GateRoute[] {
  const checkout = (_role: string, run: (sql: never) => Promise<unknown>) => run({} as never);
  const deps = {
    checkout,
    appCheckout: checkout,
    now: () => NOW,
    log: (message: string) => {
      logged.push(message);
    },
  } as unknown as OpsEntitlementDeps;
  const guard: OpsGuardDeps = {
    checkout: checkout as never,
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    opsHostname: HOST,
    permissions: DEFAULT_OPS_PERMISSIONS,
  };
  return opsEntitlementRoutes(deps, guard);
}

async function call(
  path: string,
  body: unknown,
  init: { origin?: string } = {},
): Promise<{ status: number; text: string }> {
  const route = routesFor().find((r) => r.pattern === path);
  if (route === undefined) {
    throw new Error(`route ${path} is not registered`);
  }
  const request = new Request(`https://${HOST}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: init.origin ?? `https://${HOST}`,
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

const BASE = { organisationId: ORG, ticketReference: TICKET, assertion: ASSERTION };
const PLAN_BODY = { ...BASE, planKey: "growth" };
const ADD_ONS_BODY = { ...BASE, addOnKeys: ["extra_forms"] };
const GRANT_BODY = { ...BASE, entitlementKey: "module.giving", expiresOn: "2027-06-30" };
const REVOKE_BODY = { ...BASE, entitlementKey: "module.giving" };
const ALLOCATION_BODY = {
  ...BASE,
  communityId: COMMUNITY_TWO,
  entitlementKey: "people.directory",
  allocated: true,
};
const ALL_BODY = { ...BASE };

const WRITES: [string, Record<string, unknown>][] = [
  [`${P}/plan/set`, PLAN_BODY],
  [`${P}/add-ons/set`, ADD_ONS_BODY],
  [`${P}/exceptions/grant`, GRANT_BODY],
  [`${P}/exceptions/revoke`, REVOKE_BODY],
  [`${P}/allocations/set`, ALLOCATION_BODY],
  [`${P}/allocations/all`, ALL_BODY],
];
const OPTIONS = ["plan", "add-ons", "exceptions", "allocations"].map((g) => `${P}/${g}/options`);

function noWrites(): void {
  expect(mEvent).not.toHaveBeenCalled();
  for (const writer of [mAssignPlan, mAddOns, mGrant, mRevoke, mSetAllocation, mAllocateAll]) {
    expect(writer).not.toHaveBeenCalled();
  }
  expect(mAudit).not.toHaveBeenCalled();
}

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
  mRead.mockImplementation(() => {
    order.push("read");
    return Promise.resolve(modules());
  });
  mAccount.mockResolvedValue(null);
  mEvent.mockImplementation(() => {
    order.push("event");
    return Promise.resolve(EVENT_ID);
  });
  const both = [COMMUNITY, COMMUNITY_TWO];
  mAssignPlan.mockImplementation(() => {
    order.push("write");
    return Promise.resolve(both);
  });
  mAddOns.mockImplementation(() => {
    order.push("write");
    return Promise.resolve(both);
  });
  mGrant.mockImplementation(() => {
    order.push("write");
    return Promise.resolve(both);
  });
  mRevoke.mockImplementation(() => {
    order.push("write");
    return Promise.resolve(both);
  });
  mSetAllocation.mockImplementation(() => {
    order.push("write");
    return Promise.resolve([COMMUNITY_TWO]);
  });
  mAllocateAll.mockImplementation(() => {
    order.push("write");
    return Promise.resolve(both);
  });
  mWithApp.mockImplementation((_sql, _scope, fn) => fn({} as never));
  mAudit.mockImplementation(() => {
    order.push("audit");
    return Promise.resolve({ id: "a", seq: "1" });
  });
});

describe("ops entitlement routes", () => {
  it("registers eleven POST ops routes, billing exempt, with no id in a path", () => {
    const routes = routesFor();
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      [`${P}/organisations/get`, ...OPTIONS, ...WRITES.map(([path]) => path)]
        .map((p) => `POST ${p}`)
        .sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("ops");
      expect(route.billing).toBe("exempt");
    }
  });

  it("the view belongs to platform_admin and platform_support, never platform_security", async () => {
    for (const role of ["platform_admin", "platform_support"]) {
      as([role]);
      expect((await call(`${P}/organisations/get`, { organisationId: ORG })).status, role).toBe(
        200,
      );
    }
    as(["platform_security"]);
    expect((await call(`${P}/organisations/get`, { organisationId: ORG })).status).toBe(403);
  });

  it("every write and options route is platform_admin alone, and refuses the others before any write", async () => {
    for (const role of ["platform_support", "platform_security"]) {
      as([role]);
      for (const [path, body] of WRITES) {
        expect((await call(path, body)).status, `${role} ${path}`).toBe(403);
      }
      for (const path of OPTIONS) {
        expect((await call(path, {})).status, `${role} ${path}`).toBe(403);
      }
    }
    noWrites();
    as(["platform_admin"]);
    for (const path of OPTIONS) {
      expect((await call(path, {})).status, path).toBe(200);
    }
    for (const [path, body] of WRITES) {
      expect((await call(path, body)).status, path).toBe(200);
    }
  });

  it("refuses a foreign Origin on every route before reading the session", async () => {
    for (const [path, body] of [
      [`${P}/organisations/get`, { organisationId: ORG }],
      ...WRITES,
    ] as const) {
      const answer = await call(path, body, { origin: "https://evil.example.test" });
      expect(answer.status, path).toBe(403);
    }
    expect(mSession).not.toHaveBeenCalled();
    noWrites();
  });

  it("answers the organisation's plan, whether billing sets it, add-ons, exceptions, keys and communities", async () => {
    mAccount.mockResolvedValue({ mode: "self_serve" } as never);
    mRead.mockResolvedValue(
      modules({
        exceptions: [{ key: "module.giving", expiresAt: new Date("2027-06-30T13:00:00.000Z") }],
        communities: [
          {
            id: COMMUNITY,
            slug: "one",
            name: "One",
            allocated: ["module.engagement"],
            switchedOff: ["people.directory"],
          },
        ],
      }),
    );
    const answer = await call(`${P}/organisations/get`, { organisationId: ORG });
    expect(JSON.parse(answer.text)).toEqual({
      organisationId: ORG,
      planKey: "starter",
      billingSetsPlan: true,
      plans: [{ key: "starter" }, { key: "growth" }],
      addOns: [
        { key: "sms_pack", on: true },
        { key: "extra_forms", on: false },
      ],
      exceptions: [{ key: "module.giving", expiresAt: "2027-06-30T13:00:00.000Z" }],
      entitledKeys: ["module.engagement", "people.directory"],
      communities: [
        {
          id: COMMUNITY,
          slug: "one",
          name: "One",
          allocated: ["module.engagement"],
          switchedOff: ["people.directory"],
        },
      ],
    });
    mAccount.mockResolvedValue({ mode: "invoiced" } as never);
    expect(
      JSON.parse((await call(`${P}/organisations/get`, { organisationId: ORG })).text),
    ).toMatchObject({ billingSetsPlan: false });
  });

  it("answers 404 for an organisation that does not exist, on a read and on every write", async () => {
    mRead.mockResolvedValue(null);
    const read = await call(`${P}/organisations/get`, { organisationId: ORG });
    expect(read.status).toBe(404);
    expect(JSON.parse(read.text)).toEqual({ error: "organisation_not_found" });
    for (const [path, body] of WRITES) {
      const answer = await call(path, body);
      expect(answer.status, path).toBe(404);
      expect(JSON.parse(answer.text)).toEqual({ error: "organisation_not_found" });
    }
    noWrites();
  });

  it("runs passkey, every read, the event, the change, then one audit row per community", async () => {
    await call(`${P}/plan/set`, PLAN_BODY);
    expect(order).toEqual(["verify", "read", "event", "write", "audit", "audit"]);
    expect(mAudit.mock.calls.map((c) => c[1])).toEqual([
      {
        actorKind: "support",
        actorId: OPERATOR,
        action: "entitlements.operator.changed",
        purpose: "entitlements.operator.changed",
        targetIds: [COMMUNITY],
      },
      {
        actorKind: "support",
        actorId: OPERATOR,
        action: "entitlements.operator.changed",
        purpose: "entitlements.operator.changed",
        targetIds: [COMMUNITY_TWO],
      },
    ]);
    expect(mWithApp.mock.calls.map((c) => c[1])).toEqual([
      { orgId: ORG, communityId: COMMUNITY },
      { orgId: ORG, communityId: COMMUNITY_TWO },
    ]);
  });

  it("writes the plan event with the plan key as subject_key, then assigns the plan", async () => {
    const answer = await call(`${P}/plan/set`, PLAN_BODY);
    expect(JSON.parse(answer.text)).toEqual({ saved: true, communities: 2 });
    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      operatorUserId: OPERATOR,
      action: "entitlements_plan_set",
      targetOrganisationId: ORG,
      subjectKey: "growth",
      ticketReference: TICKET,
      requestId: REQUEST_ID,
      now: NOW,
    });
    expect(mEvent.mock.calls[0]?.[1]).not.toHaveProperty("targetCommunityId");
    expect(mAssignPlan.mock.calls[0]?.[1]).toEqual({
      organisationId: ORG,
      planKey: "growth",
      now: NOW,
    });
  });

  it("answers 409 plan_set_by_billing for a self-serve organisation, before any event or write", async () => {
    mAccount.mockResolvedValue({ mode: "self_serve" } as never);
    const answer = await call(`${P}/plan/set`, PLAN_BODY);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "plan_set_by_billing" });
    noWrites();
  });

  it("lets an invoiced organisation, and one with no billing row, have its plan set", async () => {
    for (const account of [{ mode: "invoiced" }, null]) {
      mAccount.mockResolvedValue(account as never);
      expect((await call(`${P}/plan/set`, PLAN_BODY)).status).toBe(200);
    }
    expect(mAssignPlan).toHaveBeenCalledTimes(2);
  });

  it("refuses a plan, add-on, key or expiry the catalogue does not hold with 422, before any event", async () => {
    const cases: [string, Record<string, unknown>, string][] = [
      [`${P}/plan/set`, { ...PLAN_BODY, planKey: "ghost" }, "unknown_plan"],
      [`${P}/add-ons/set`, { ...ADD_ONS_BODY, addOnKeys: ["ghost_pack"] }, "unknown_add_on"],
      [`${P}/exceptions/grant`, { ...GRANT_BODY, entitlementKey: "module.ghost" }, "unknown_key"],
      [`${P}/exceptions/revoke`, { ...REVOKE_BODY, entitlementKey: "module.ghost" }, "unknown_key"],
      [
        `${P}/allocations/set`,
        { ...ALLOCATION_BODY, entitlementKey: "module.ghost" },
        "unknown_key",
      ],
      [
        `${P}/allocations/set`,
        { ...ALLOCATION_BODY, entitlementKey: "module.giving" },
        "not_entitled",
      ],
    ];
    for (const [path, body, code] of cases) {
      const answer = await call(path, body);
      expect(answer.status, `${path} ${code}`).toBe(422);
      expect(JSON.parse(answer.text)).toEqual({ error: code });
    }
    noWrites();
  });

  it("holds an exception from tomorrow to three years ahead, in Sydney, and nothing else", async () => {
    const refused = ["2026-12-14", "2026-12-13", "2029-12-15", "2026-02-30", "2027-13-01"];
    for (const expiresOn of refused) {
      const answer = await call(`${P}/exceptions/grant`, { ...GRANT_BODY, expiresOn });
      expect(answer.status, expiresOn).toBe(422);
      expect(JSON.parse(answer.text), expiresOn).toEqual({ error: "expiry_out_of_range" });
    }
    noWrites();
    // 14 December is today in Sydney even though the clock reads 00:00Z; tomorrow is allowed.
    expect(
      (await call(`${P}/exceptions/grant`, { ...GRANT_BODY, expiresOn: "2026-12-15" })).status,
    ).toBe(200);
    expect(
      (await call(`${P}/exceptions/grant`, { ...GRANT_BODY, expiresOn: "2029-12-14" })).status,
    ).toBe(200);
  });

  it("ends an exception at the start of the day after its last day in Sydney", async () => {
    await call(`${P}/exceptions/grant`, { ...GRANT_BODY, expiresOn: "2026-12-15" });
    // Sydney is UTC+11 in December: 00:00 on 16 December there is 13:00Z on 15 December.
    expect(mGrant.mock.calls[0]?.[1]).toEqual({
      organisationId: ORG,
      key: "module.giving",
      expiresAt: new Date("2026-12-15T13:00:00.000Z"),
      now: NOW,
    });
    // In June Sydney is UTC+10.
    await call(`${P}/exceptions/grant`, { ...GRANT_BODY, expiresOn: "2027-06-30" });
    expect(mGrant.mock.calls[1]?.[1]).toMatchObject({
      expiresAt: new Date("2027-06-30T14:00:00.000Z"),
    });
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "entitlements_exception_grant",
      subjectKey: "module.giving",
    });
  });

  it("revokes an exception with its own event", async () => {
    await call(`${P}/exceptions/revoke`, REVOKE_BODY);
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "entitlements_exception_revoke",
      subjectKey: "module.giving",
      targetOrganisationId: ORG,
    });
    expect(mRevoke.mock.calls[0]?.[1]).toEqual({
      organisationId: ORG,
      entitlementKey: "module.giving",
      now: NOW,
    });
  });

  it("writes one event per changed add-on, and writes nothing when none changed", async () => {
    // Held: sms_pack. Wanted: extra_forms. So extra_forms is added and sms_pack is removed.
    const answer = await call(`${P}/add-ons/set`, ADD_ONS_BODY);
    expect(answer.status).toBe(200);
    expect(mEvent.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ action: "entitlements_add_on_add", subjectKey: "extra_forms" }),
      expect.objectContaining({ action: "entitlements_add_on_remove", subjectKey: "sms_pack" }),
    ]);
    expect(mAddOns.mock.calls[0]?.[1]).toEqual({
      organisationId: ORG,
      addOnKeys: ["extra_forms"],
      now: NOW,
    });
    mEvent.mockClear();
    mAddOns.mockClear();
    mAudit.mockClear();
    const same = await call(`${P}/add-ons/set`, { ...ADD_ONS_BODY, addOnKeys: ["sms_pack"] });
    expect(same.status).toBe(200);
    expect(mEvent).not.toHaveBeenCalled();
    expect(mAddOns).not.toHaveBeenCalled();
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("allocates one key to one community, with a community target on the event", async () => {
    const answer = await call(`${P}/allocations/set`, ALLOCATION_BODY);
    expect(JSON.parse(answer.text)).toEqual({ saved: true, communities: 1 });
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "entitlements_allocation_add",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY_TWO,
      subjectKey: "people.directory",
    });
    // Removing asks for a change only when the community holds the module.
    mRead.mockResolvedValue(
      modules({
        communities: [
          {
            id: COMMUNITY_TWO,
            slug: "two",
            name: null,
            allocated: ["people.directory"],
            switchedOff: [],
          },
        ],
      }),
    );
    await call(`${P}/allocations/set`, { ...ALLOCATION_BODY, allocated: false });
    expect(mEvent.mock.calls[1]?.[1]).toMatchObject({
      action: "entitlements_allocation_remove",
      targetCommunityId: COMMUNITY_TWO,
    });
    expect(mSetAllocation.mock.calls[1]?.[1]).toEqual({
      organisationId: ORG,
      communityId: COMMUNITY_TWO,
      entitlementKey: "people.directory",
      allocated: false,
      now: NOW,
    });
    expect(mAudit).toHaveBeenCalledTimes(2);
  });

  it("answers 404 for a community of another organisation, and writes no event for it", async () => {
    const answer = await call(`${P}/allocations/set`, {
      ...ALLOCATION_BODY,
      communityId: OTHER_COMMUNITY,
    });
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.text)).toEqual({ error: "community_not_found" });
    noWrites();
  });

  it("gives every community every key with allocate-all, and its event has no subject_key", async () => {
    const answer = await call(`${P}/allocations/all`, ALL_BODY);
    expect(JSON.parse(answer.text)).toEqual({ saved: true, communities: 2 });
    const event = mEvent.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(event).toMatchObject({ action: "entitlements_allocate_all", targetOrganisationId: ORG });
    expect(event).not.toHaveProperty("subjectKey");
    expect(event).not.toHaveProperty("targetCommunityId");
    expect(mAllocateAll.mock.calls[0]?.[1]).toEqual({ organisationId: ORG, now: NOW });
  });

  it("answers 503 and makes no platform change when the event cannot be written", async () => {
    mEvent.mockRejectedValue(new Error("down"));
    for (const [path, body] of WRITES) {
      const answer = await call(path, body);
      expect(answer.status, path).toBe(503);
      expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    }
    for (const writer of [mAssignPlan, mAddOns, mGrant, mRevoke, mSetAllocation, mAllocateAll]) {
      expect(writer).not.toHaveBeenCalled();
    }
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("makes no platform change when the second add-on event cannot be written", async () => {
    mEvent.mockResolvedValueOnce(EVENT_ID).mockRejectedValueOnce(new Error("down"));
    const answer = await call(`${P}/add-ons/set`, ADD_ONS_BODY);
    expect(answer.status).toBe(503);
    expect(mAddOns).not.toHaveBeenCalled();
  });

  it("answers 500 incomplete when an audit row fails, still tries the rest, and the change stands", async () => {
    mAudit.mockRejectedValueOnce(new Error("audit down")).mockResolvedValue({ id: "a", seq: "1" });
    const answer = await call(`${P}/plan/set`, PLAN_BODY);
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.text)).toEqual({ error: "incomplete" });
    expect(mAssignPlan).toHaveBeenCalledTimes(1);
    expect(mAudit).toHaveBeenCalledTimes(2);
    expect(logged.join(" ")).not.toContain("audit down");
  });

  it("maps a writer's own refusal to its answer", async () => {
    mSetAllocation.mockRejectedValue(new EntitlementError("not_entitled"));
    const answer = await call(`${P}/allocations/set`, ALLOCATION_BODY);
    expect(answer.status).toBe(422);
    expect(JSON.parse(answer.text)).toEqual({ error: "not_entitled" });
    expect(mAudit).not.toHaveBeenCalled();
  });

  it.each([
    ["allocating a module that is already allocated", COMMUNITY, "module.engagement", true],
    ["removing a module that is not allocated", COMMUNITY_TWO, "people.directory", false],
  ])("writes no event, change or audit row when %s", async (_name, communityId, key, allocated) => {
    const answer = await call(`${P}/allocations/set`, {
      ...ALLOCATION_BODY,
      communityId,
      entitlementKey: key,
      allocated,
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ saved: true, communities: 0 });
    noWrites();
  });

  it("answers community_not_found when the writer refuses a community the route's own check let through", async () => {
    // The route's ownership check is bypassed: the read lists the community, then the writer
    // (which checks again under the lock) says it is gone.
    mRead.mockResolvedValue(
      modules({
        communities: [
          { id: OTHER_COMMUNITY, slug: "gone", name: null, allocated: [], switchedOff: [] },
        ],
      }),
    );
    mSetAllocation.mockRejectedValue(new EntitlementError("not_found"));
    const answer = await call(`${P}/allocations/set`, {
      ...ALLOCATION_BODY,
      communityId: OTHER_COMMUNITY,
    });
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.text)).toEqual({ error: "community_not_found" });
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("keeps the event as a record of an attempt when the writer refuses under the lock", async () => {
    // A plan change can land between the read and the write, so the key is no longer entitled.
    mSetAllocation.mockRejectedValue(new EntitlementError("not_entitled"));
    const answer = await call(`${P}/allocations/set`, ALLOCATION_BODY);
    expect(answer.status).toBe(422);
    expect(JSON.parse(answer.text)).toEqual({ error: "not_entitled" });
    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(mSetAllocation).toHaveBeenCalledTimes(1);
    expect(mAudit).not.toHaveBeenCalled();
    expect(order.indexOf("event")).toBeGreaterThan(-1);
  });

  it("answers 503 with no detail when a platform write throws", async () => {
    mAssignPlan.mockRejectedValue(new Error("secret detail"));
    const answer = await call(`${P}/plan/set`, PLAN_BODY);
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("secret detail");
    expect(logged.join(" ")).not.toContain("secret detail");
  });

  it("writes no event or change when the passkey fails, and refuses a body without one", async () => {
    mVerify.mockResolvedValue(null as never);
    for (const [path, body] of WRITES) {
      const answer = await call(path, body);
      expect(answer.status, path).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
    }
    noWrites();
    for (const [path, body] of WRITES) {
      const withoutAssertion = Object.fromEntries(
        Object.entries(body).filter(([key]) => key !== "assertion"),
      );
      expect((await call(path, withoutAssertion)).status, path).toBe(400);
    }
    noWrites();
  });

  it("refuses a body with an unknown field or no ticket", async () => {
    expect((await call(`${P}/plan/set`, { ...PLAN_BODY, note: "x" })).status).toBe(400);
    const noTicket = Object.fromEntries(
      Object.entries(PLAN_BODY).filter(([key]) => key !== "ticketReference"),
    );
    expect((await call(`${P}/plan/set`, noTicket)).status).toBe(400);
    noWrites();
  });
});
