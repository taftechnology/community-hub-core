import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  readCollectionState,
  reconcileCollection,
  setInitialMode,
  type StripeBilling,
} from "@community-hub/billing";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import type { KmsPort } from "@community-hub/crypto";
import {
  beginPasskeyAuthentication,
  readOperatorSession,
  recordPlatformOperatorEvent,
  verifyPasskeyAssertion,
} from "@community-hub/identity";
import { allocateNewCommunity } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import {
  createCommunityType,
  findCommunityBySlug,
  findCommunityLifecycle,
  findCommunityOrganisationId,
  findOrganisationBySlug,
  getOrganisation,
  listCommunityTypes,
  resolveOrCreateCommunity,
  suspendCommunity,
  unsuspendCommunity,
  updateCommunity,
  updateOrganisation,
} from "@community-hub/tenancy";

import { bootstrapFirstOwner } from "./first-owner.js";
import type { GateRoute } from "./gate.js";
import { opsCommunityRoutes, type OpsCommunityDeps } from "./ops-community-routes.js";
import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

vi.mock("@community-hub/billing", async (importOriginal) => ({
  ...(await importOriginal()),
  reconcileCollection: vi.fn(),
  readCollectionState: vi.fn(),
  setInitialMode: vi.fn(),
}));
vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  beginPasskeyAuthentication: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));
vi.mock("@community-hub/tenancy", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveOrCreateCommunity: vi.fn(),
  findOrganisationBySlug: vi.fn(),
  findCommunityBySlug: vi.fn(),
  findCommunityOrganisationId: vi.fn(),
  updateOrganisation: vi.fn(),
  updateCommunity: vi.fn(),
  getOrganisation: vi.fn(),
  listCommunityTypes: vi.fn(),
  createCommunityType: vi.fn(),
  findCommunityLifecycle: vi.fn(),
  suspendCommunity: vi.fn(),
  unsuspendCommunity: vi.fn(),
}));
vi.mock("@community-hub/db", async (importOriginal) => ({
  ...(await importOriginal()),
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(),
}));
vi.mock("@community-hub/entitlements", async (importOriginal) => ({
  ...(await importOriginal()),
  allocateNewCommunity: vi.fn(),
}));
vi.mock("./first-owner.js", () => ({ bootstrapFirstOwner: vi.fn() }));

const mSession = vi.mocked(readOperatorSession);
const mBegin = vi.mocked(beginPasskeyAuthentication);
const mVerify = vi.mocked(verifyPasskeyAssertion);
const mEvent = vi.mocked(recordPlatformOperatorEvent);
const mResolve = vi.mocked(resolveOrCreateCommunity);
const mFindOrg = vi.mocked(findOrganisationBySlug);
const mFindCommunity = vi.mocked(findCommunityBySlug);
const mCommunityOrg = vi.mocked(findCommunityOrganisationId);
const mUpdateOrg = vi.mocked(updateOrganisation);
const mUpdateCommunity = vi.mocked(updateCommunity);
const mGetOrg = vi.mocked(getOrganisation);
const mListTypes = vi.mocked(listCommunityTypes);
const mCreateType = vi.mocked(createCommunityType);
const mLifecycle = vi.mocked(findCommunityLifecycle);
const mSuspend = vi.mocked(suspendCommunity);
const mUnsuspend = vi.mocked(unsuspendCommunity);
const mReconcile = vi.mocked(reconcileCollection);
const mCollection = vi.mocked(readCollectionState);
const mMode = vi.mocked(setInitialMode);
const mBootstrap = vi.mocked(bootstrapFirstOwner);
const mAllocate = vi.mocked(allocateNewCommunity);
const mWithApp = vi.mocked(withAppTransaction);
const mAudit = vi.mocked(appendAuditEvent);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const COMMUNITY = "33333333-3333-4333-8333-333333333333";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-12-08T00:00:00.000Z");
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const STRIPE = { retrieveSubscription: vi.fn() } as unknown as StripeBilling;
const OWNER_EMAIL = "first.owner.secret@example.test";
const TICKET = "SUP-1234";
const ASSERTION = {
  credentialId: "AQ",
  clientDataJSON: "AQ",
  authenticatorData: "AQ",
  signature: "AQ",
};

const NEW_BODY = {
  organisation: { new: { name: "Example Diocese", slug: "example-diocese", several: false } },
  community: { name: "St Mary", slug: "st-mary", typeKey: "church" },
  ownerEmail: OWNER_EMAIL,
  billingMode: "self_serve",
  ticketReference: TICKET,
  assertion: ASSERTION,
};
const EXISTING_BODY = {
  organisation: { existingId: ORG },
  community: { name: "St Mary", slug: "st-mary", typeKey: "church" },
  ticketReference: TICKET,
  assertion: ASSERTION,
};

let logged: string[] = [];
let permissions: ReadonlyMap<string, readonly string[]> = DEFAULT_OPS_PERMISSIONS;
const checkoutRoles: string[] = [];

function makeDeps(): { deps: OpsCommunityDeps; guard: OpsGuardDeps } {
  const checkout = (role: string, run: (sql: never) => Promise<unknown>) => {
    checkoutRoles.push(role);
    return run({} as never);
  };
  const deps = {
    checkout,
    appCheckout: checkout,
    stripe: STRIPE,
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    log: (message: string) => {
      logged.push(message);
    },
  } as unknown as OpsCommunityDeps;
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
  return opsCommunityRoutes(deps, guard);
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

function created(
  overrides: Partial<{ organisationId: string; communityId: string; resumed: boolean }> = {},
): Awaited<ReturnType<typeof resolveOrCreateCommunity>> {
  return {
    ok: true,
    organisationId: ORG,
    communityId: COMMUNITY,
    resumed: false,
    organisationKind: "implicit",
    ...overrides,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  logged = [];
  permissions = DEFAULT_OPS_PERMISSIONS;
  checkoutRoles.length = 0;
  mSession.mockResolvedValue(sessionFor(["platform_admin"]));
  mBegin.mockResolvedValue({
    challenge: new Uint8Array([1, 2, 3]),
    rpId: HOST,
  } as unknown as Awaited<ReturnType<typeof beginPasskeyAuthentication>>);
  mVerify.mockResolvedValue({} as never);
  mEvent.mockResolvedValue(EVENT_ID);
  mReconcile.mockResolvedValue("unchanged");
  mCollection.mockResolvedValue(null);
  mFindOrg.mockResolvedValue(null);
  mFindCommunity.mockResolvedValue(null);
  mCommunityOrg.mockResolvedValue(ORG);
  mResolve.mockResolvedValue(created());
  mUpdateOrg.mockResolvedValue({ ok: true });
  mUpdateCommunity.mockResolvedValue({ ok: true });
  mCreateType.mockResolvedValue({ ok: true });
  mListTypes.mockResolvedValue([]);
  mBootstrap.mockResolvedValue("created");
  mAllocate.mockResolvedValue([COMMUNITY]);
  mMode.mockResolvedValue("self_serve");
  mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: false });
  mSuspend.mockResolvedValue({ ok: true, organisationId: ORG });
  mUnsuspend.mockResolvedValue({ ok: true, organisationId: ORG });
  mWithApp.mockImplementation((_sql, _scope, fn) => fn({} as never));
  mAudit.mockResolvedValue({ id: "a", seq: "1" });
});

const VIEW_ROUTES: [string, unknown][] = [
  ["/v1/ops/organisations/get", { organisationId: ORG }],
  ["/v1/ops/community-types/list", {}],
];
const SUSPEND_BODY = {
  communityId: COMMUNITY,
  reason: "non_payment",
  ticketReference: TICKET,
  assertion: ASSERTION,
};
const UNSUSPEND_BODY = {
  communityId: COMMUNITY,
  ticketReference: TICKET,
  assertion: ASSERTION,
};
const RECONCILE_BODY = {
  organisationId: ORG,
  ticketReference: TICKET,
  assertion: ASSERTION,
};
const WRITE_ROUTES: [string, unknown][] = [
  ["/v1/ops/communities/lifecycle/options", {}],
  ["/v1/ops/communities/suspend", SUSPEND_BODY],
  ["/v1/ops/communities/unsuspend", UNSUSPEND_BODY],
  ["/v1/ops/organisations/billing/reconcile", RECONCILE_BODY],
  ["/v1/ops/communities/create/options", {}],
  ["/v1/ops/communities/create", NEW_BODY],
  ["/v1/ops/organisations/update", { organisationId: ORG, name: "New name" }],
  ["/v1/ops/communities/update", { communityId: COMMUNITY, name: "New name" }],
  [
    "/v1/ops/community-types/create",
    { key: "chapel", label: "Chapel", defaultVerticalPack: "faith-church" },
  ],
];

describe("every new route is a POST on a fixed path", () => {
  it("registers only POST routes for the ops surface, with no id in a path", () => {
    const routes = routesFor();
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      [...VIEW_ROUTES, ...WRITE_ROUTES].map(([path]) => `POST ${path}`).sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("ops");
      expect(route.billing).toBe("exempt");
      expect(route.pattern).not.toMatch(/[:{}*]/);
    }
  });
});

describe("the permission map (spec setting 1)", () => {
  it("gives the four writes only to platform_admin, and the view to the three roles", () => {
    const admin = DEFAULT_OPS_PERMISSIONS.get("platform_admin") ?? [];
    const support = DEFAULT_OPS_PERMISSIONS.get("platform_support") ?? [];
    const security = DEFAULT_OPS_PERMISSIONS.get("platform_security") ?? [];
    for (const permission of [
      "ops.communities.create",
      "ops.communities.edit",
      "ops.community_types.manage",
      "ops.communities.lifecycle",
    ]) {
      expect(admin).toContain(permission);
      expect(support).not.toContain(permission);
      expect(security).not.toContain(permission);
    }
    for (const list of [admin, support, security]) {
      expect(list).toContain("ops.communities.view");
      expect(list).toContain("ops.directory.view");
    }
    // The separation of duties is unchanged: admin never issues set-up codes or resets factors.
    expect(admin).not.toContain("ops.second_factor.setup_code");
    expect(admin).not.toContain("ops.second_factor.reset");
  });
});

describe("the guard order on every route (ADR 0023 point 8)", () => {
  const all = [...VIEW_ROUTES, ...WRITE_ROUTES];

  for (const [path, body] of all) {
    it(`${path}: a bad Origin is refused before the session is read`, async () => {
      const answer = await call(path, body, { origin: "https://evil.example.test" });
      expect(answer.status).toBe(403);
      expect(mSession).not.toHaveBeenCalled();
    });

    it(`${path}: a missing cookie is 401 and an unknown session is 401`, async () => {
      expect((await call(path, body, { cookie: null })).status).toBe(401);
      expect(mSession).not.toHaveBeenCalled();
      mSession.mockResolvedValueOnce(null);
      expect((await call(path, body)).status).toBe(401);
    });

    it(`${path}: the role answers before the body is read, and nothing is written`, async () => {
      mSession.mockResolvedValue(sessionFor(["no_such_role"]));
      // An invalid body, so only an earlier check can explain a 403.
      const answer = await call(path, { nonsense: true });
      expect(answer.status).toBe(403);
      expect(mEvent).not.toHaveBeenCalled();
      expect(mResolve).not.toHaveBeenCalled();
    });
  }

  it("a platform_security-only operator is refused on create, edit and type add", async () => {
    mSession.mockResolvedValue(sessionFor(["platform_security"]));
    for (const [path, body] of WRITE_ROUTES) {
      expect((await call(path, body)).status, path).toBe(403);
    }
    expect(mEvent).not.toHaveBeenCalled();
    expect(mResolve).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
    expect(mUpdateOrg).not.toHaveBeenCalled();
    expect(mUpdateCommunity).not.toHaveBeenCalled();
    expect(mCreateType).not.toHaveBeenCalled();
  });

  it("a platform_support operator is refused on every write and reads without a body check first", async () => {
    mSession.mockResolvedValue(sessionFor(["platform_support"]));
    for (const [path, body] of WRITE_ROUTES) {
      expect((await call(path, body)).status, path).toBe(403);
    }
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("platform_support and platform_security can read", async () => {
    for (const role of ["platform_support", "platform_security"]) {
      mSession.mockResolvedValue(sessionFor([role]));
      mGetOrg.mockResolvedValueOnce(null);
      expect((await call("/v1/ops/organisations/get", { organisationId: ORG })).status).toBe(404);
      expect((await call("/v1/ops/community-types/list", {})).status).toBe(200);
    }
  });

  it("the permission map is read on every check", async () => {
    permissions = new Map([["platform_admin", []]]);
    expect(
      (await call("/v1/ops/organisations/update", { organisationId: ORG, name: "N" })).status,
    ).toBe(403);
  });
});

describe("create: the passkey and the role read again (spec setting 2)", () => {
  it("answers fresh_required and writes nothing without a valid assertion", async () => {
    mVerify.mockResolvedValue(null);
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
    expect(mEvent).not.toHaveBeenCalled();
    expect(mFindOrg).not.toHaveBeenCalled();
    expect(mResolve).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("refuses when the role was removed before the assertion, and writes nothing", async () => {
    mSession
      .mockResolvedValueOnce(sessionFor(["platform_admin"]))
      .mockResolvedValueOnce(sessionFor(["platform_support"]));
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(403);
    expect(mVerify).toHaveBeenCalledTimes(1);
    expect(mEvent).not.toHaveBeenCalled();
    expect(mResolve).not.toHaveBeenCalled();
  });

  it("refuses when the session ended before the assertion", async () => {
    mSession.mockResolvedValueOnce(sessionFor(["platform_admin"])).mockResolvedValueOnce(null);
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(401);
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("checks the body before the passkey: an address with an existing organisation is a 400", async () => {
    const answer = await call("/v1/ops/communities/create", {
      ...EXISTING_BODY,
      ownerEmail: OWNER_EMAIL,
    });
    expect(answer.status).toBe(400);
    expect(mVerify).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("checks the address format before the passkey and says nothing about it", async () => {
    const answer = await call("/v1/ops/communities/create", {
      ...NEW_BODY,
      ownerEmail: "not-an-address",
    });
    expect(answer.status).toBe(400);
    expect(answer.text).toBe("");
    expect(mVerify).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("answers the options route with a challenge for the operator's own passkey", async () => {
    const answer = await call("/v1/ops/communities/create/options", {});
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      challenge: "AQID",
      rpId: HOST,
      userVerification: "required",
    });
    expect(mBegin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ challengeUserId: OPERATOR, userVerification: "required" }),
    );
    expect(answer.cacheControl).toBe("no-store");
  });
});

describe("create: the operator event comes first (spec setting 5)", () => {
  it("writes community_create with the ids, the ticket and no personal data before any platform call", async () => {
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(200);
    expect(mEvent).toHaveBeenCalledTimes(1);
    const input = mEvent.mock.calls[0]?.[1];
    expect(input).toMatchObject({
      operatorUserId: OPERATOR,
      action: "community_create",
      ticketReference: TICKET,
      requestId: REQUEST_ID,
      now: NOW,
    });
    const resolveInput = mResolve.mock.calls[0]?.[1] as {
      organisation: { new: { id: string } };
      community: { id: string };
    };
    // The event names the ids the route is about to use.
    expect(input?.targetOrganisationId).toBe(resolveInput.organisation.new.id);
    expect(input?.targetCommunityId).toBe(resolveInput.community.id);
    expect(JSON.stringify(input)).not.toContain(OWNER_EMAIL);
    expect(JSON.stringify(input)).not.toContain("st-mary");
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mResolve.mock.invocationCallOrder[0] as number,
    );
  });

  it("stops before any platform or tenant call when the event cannot be written", async () => {
    mEvent.mockRejectedValue(new Error(`insert failed for ${OWNER_EMAIL}`));
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(mResolve).not.toHaveBeenCalled();
    expect(mBootstrap).not.toHaveBeenCalled();
    expect(mAudit).not.toHaveBeenCalled();
    expect(logged.join("\n")).not.toContain(OWNER_EMAIL);
  });

  it("takes the existing ids on a retry, so the event and the resume name the same rows", async () => {
    mFindOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      region: "au",
      kind: "implicit",
    });
    mFindCommunity.mockResolvedValue({
      id: COMMUNITY,
      organisationId: ORG,
      slug: "st-mary",
      region: "au",
    });
    await call("/v1/ops/communities/create", NEW_BODY);
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
    });
    const resolveInput = mResolve.mock.calls[0]?.[1] as {
      organisation: { new: { id: string } };
      community: { id: string };
    };
    expect(resolveInput.organisation.new.id).toBe(ORG);
    expect(resolveInput.community.id).toBe(COMMUNITY);
  });

  it("does not reuse a community id that belongs to another organisation", async () => {
    mFindOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      region: "au",
      kind: "implicit",
    });
    mFindCommunity.mockResolvedValue({
      id: COMMUNITY,
      organisationId: "99999999-9999-4999-8999-999999999999",
      slug: "st-mary",
      region: "au",
    });
    mResolve.mockResolvedValue({ ok: false, error: "slug_taken" });
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "slug_taken" });
    expect(mBootstrap).not.toHaveBeenCalled();
    const resolveInput = mResolve.mock.calls[0]?.[1] as { community: { id: string } };
    expect(resolveInput.community.id).not.toBe(COMMUNITY);
  });
});

describe("create: a new organisation", () => {
  it("answers ids and owner marked, hands plain handles to the first-owner step, and never echoes the address", async () => {
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    expect(JSON.parse(answer.text)).toEqual({
      organisationId: ORG,
      communityId: COMMUNITY,
      owner: "marked",
      billingMode: "self_serve",
    });
    expect(answer.text).not.toContain(OWNER_EMAIL);
    expect(Object.keys(JSON.parse(answer.text) as object).sort()).toEqual([
      "billingMode",
      "communityId",
      "organisationId",
      "owner",
    ]);
    expect(mBootstrap).toHaveBeenCalledTimes(1);
    const [deps, input] = mBootstrap.mock.calls[0] ?? [];
    expect(input).toEqual({ orgId: ORG, communityId: COMMUNITY, email: OWNER_EMAIL });
    // The route never asks for the proof-path hook.
    expect(input).not.toHaveProperty("beforeGrant");
    expect(Object.keys(deps ?? {}).sort()).toEqual(["app", "identity", "keyArn", "kms", "now"]);
    // The identity row is made after the operator event, never before.
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mBootstrap.mock.invocationCallOrder[0] as number,
    );
    expect(mAudit).not.toHaveBeenCalled();
    expect(logged.join("\n")).not.toContain(OWNER_EMAIL);
  });

  it("normalises nothing it does not own: it hands the checked address to the step", async () => {
    await call("/v1/ops/communities/create", {
      ...NEW_BODY,
      ownerEmail: "  Mixed.Case@Example.TEST ",
    });
    const input = mBootstrap.mock.calls[0]?.[1];
    expect(input?.email).toBe("mixed.case@example.test");
  });

  it("answers the same owner_unavailable for an address with a factor and for another owner (spec setting 6)", async () => {
    mBootstrap.mockResolvedValueOnce("in_use");
    const inUse = await call("/v1/ops/communities/create", NEW_BODY);
    mBootstrap.mockResolvedValueOnce("other_owner");
    const other = await call("/v1/ops/communities/create", NEW_BODY);
    expect(inUse.status).toBe(409);
    expect(other.status).toBe(409);
    expect(inUse.text).toBe(other.text);
    expect(JSON.parse(inUse.text)).toEqual({ error: "owner_unavailable" });
    expect(inUse.text).not.toContain("in_use");
    expect(inUse.text).not.toContain("other_owner");
    expect(inUse.cacheControl).toBe("no-store");
  });

  it("a retry whose owner is already this address answers 200 marked", async () => {
    mResolve.mockResolvedValue(created({ resumed: true }));
    mBootstrap.mockResolvedValueOnce("same_owner");
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ owner: "marked" });
  });

  it("answers incomplete, without detail, when the first-owner step throws", async () => {
    mBootstrap.mockRejectedValue(new Error(`boom for ${OWNER_EMAIL} at host.internal`));
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.text)).toEqual({ error: "incomplete" });
    const log = logged.join("\n");
    expect(log).toContain("ops_community_create_failed:owner");
    expect(log).not.toContain(OWNER_EMAIL);
    expect(log).not.toContain("host.internal");
  });

  it("maps each platform error to its answer, and never reaches the first-owner step", async () => {
    const cases: [string, number][] = [
      ["slug_taken", 409],
      ["slug_invalid", 400],
      ["name_invalid", 400],
      ["type_unknown", 400],
      ["not_found", 404],
    ];
    for (const [error, status] of cases) {
      mResolve.mockResolvedValueOnce({ ok: false, error } as never);
      const answer = await call("/v1/ops/communities/create", NEW_BODY);
      expect(answer.status, error).toBe(status);
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
    expect(mBootstrap).not.toHaveBeenCalled();
  });

  it("answers unavailable when the platform write throws, and logs no detail", async () => {
    mResolve.mockRejectedValue(new Error(`db down ${OWNER_EMAIL}`));
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(logged.join("\n")).not.toContain(OWNER_EMAIL);
    expect(mBootstrap).not.toHaveBeenCalled();
  });
});

describe("create: an existing organisation (spec setting 7)", () => {
  it("writes tenancy.community.added at the organisation's scope, as a support actor, and creates no owner", async () => {
    const answer = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      organisationId: ORG,
      communityId: COMMUNITY,
      owner: "none",
    });
    expect(mBootstrap).not.toHaveBeenCalled();
    expect(mWithApp).toHaveBeenCalledTimes(1);
    expect(mWithApp.mock.calls[0]?.[1]).toEqual({ orgId: ORG, communityId: COMMUNITY });
    expect(mAudit).toHaveBeenCalledTimes(1);
    expect(mAudit.mock.calls[0]?.[1]).toEqual({
      actorKind: "support",
      actorId: OPERATOR,
      action: "tenancy.community.added",
      purpose: "tenancy.community.added",
      targetIds: [COMMUNITY],
    });
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mResolve.mock.invocationCallOrder[0] as number,
    );
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "community_create",
      targetOrganisationId: ORG,
    });
  });

  it("answers incomplete when the audit write fails, so a retry resumes and writes it again", async () => {
    mAudit.mockRejectedValue(new Error("audit failed"));
    const answer = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(answer.status).toBe(500);
    expect(JSON.parse(answer.text)).toEqual({ error: "incomplete" });
    expect(logged.join("\n")).toContain("ops_community_create_failed:audit");
  });
});

describe("a new community gets its organisation's modules", () => {
  it("allocates straight after the community row, for a new and an existing organisation", async () => {
    for (const body of [NEW_BODY, EXISTING_BODY]) {
      mAllocate.mockClear();
      mResolve.mockClear();
      mBootstrap.mockClear();
      const answer = await call("/v1/ops/communities/create", body);
      expect(answer.status).toBe(200);
      expect(mAllocate).toHaveBeenCalledTimes(1);
      expect(mAllocate.mock.calls[0]?.[1]).toEqual({
        organisationId: ORG,
        communityId: COMMUNITY,
        now: NOW,
      });
      expect(mAllocate.mock.invocationCallOrder[0]).toBeGreaterThan(
        mResolve.mock.invocationCallOrder[0] as number,
      );
      if (body === NEW_BODY) {
        expect(mAllocate.mock.invocationCallOrder[0]).toBeLessThan(
          mBootstrap.mock.invocationCallOrder[0] as number,
        );
      }
    }
  });

  it("allocates again when the create is a retry of one that already made the community", async () => {
    mResolve.mockResolvedValue(created({ resumed: true }));
    const answer = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(answer.status).toBe(200);
    expect(mAllocate).toHaveBeenCalledTimes(1);
  });

  it("answers 503 and goes no further when the allocation step fails, so a retry completes it", async () => {
    mAllocate.mockRejectedValue(new Error(`allocation failed for ${OWNER_EMAIL}`));
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(mBootstrap).not.toHaveBeenCalled();
    expect(mAudit).not.toHaveBeenCalled();
    expect(logged.join("\n")).toContain("ops_community_create_failed:allocate");
    expect(logged.join("\n")).not.toContain(OWNER_EMAIL);
  });
});

describe("create: how a new client pays", () => {
  it.each(["self_serve", "invoiced"])(
    "records %s after the platform rows and before the owner",
    async (billingMode) => {
      const answer = await call("/v1/ops/communities/create", { ...NEW_BODY, billingMode });
      expect(answer.status).toBe(200);
      expect(mMode).toHaveBeenCalledTimes(1);
      expect(mMode).toHaveBeenCalledWith(expect.anything(), ORG, billingMode);
      expect(mMode.mock.invocationCallOrder[0]).toBeGreaterThan(
        mResolve.mock.invocationCallOrder[0] as number,
      );
      expect(mMode.mock.invocationCallOrder[0]).toBeLessThan(
        mBootstrap.mock.invocationCallOrder[0] as number,
      );
    },
  );

  it("records nothing for an existing organisation, and refuses the field for one", async () => {
    expect((await call("/v1/ops/communities/create", EXISTING_BODY)).status).toBe(200);
    const refused = await call("/v1/ops/communities/create", {
      ...EXISTING_BODY,
      billingMode: "invoiced",
    });
    expect(refused.status).toBe(400);
    expect(mMode).not.toHaveBeenCalled();
  });

  it("answers with the mode that is stored, which may not be the one sent", async () => {
    mMode.mockResolvedValue("invoiced");
    const answer = await call("/v1/ops/communities/create", {
      ...NEW_BODY,
      billingMode: "self_serve",
    });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ billingMode: "invoiced" });
  });

  it("answers 503 and goes no further when that step fails, so the same form completes it", async () => {
    mMode.mockRejectedValue(new Error(`billing failed for ${OWNER_EMAIL}`));
    const answer = await call("/v1/ops/communities/create", NEW_BODY);
    expect(answer.status).toBe(503);
    expect(JSON.parse(answer.text)).toEqual({ error: "unavailable" });
    expect(mBootstrap).not.toHaveBeenCalled();
    expect(logged).toContain("ops_community_create_failed:billing");
    expect(logged.join("\n")).not.toContain(OWNER_EMAIL);
  });
});

describe("edits and type add: the event comes first and the answers are bare", () => {
  it("renames an organisation: event, then the change, then 204", async () => {
    const answer = await call("/v1/ops/organisations/update", {
      organisationId: ORG,
      name: "Renamed",
    });
    expect(answer.status).toBe(204);
    expect(answer.text).toBe("");
    expect(answer.cacheControl).toBe("no-store");
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "organisation_update",
      targetOrganisationId: ORG,
    });
    expect(mEvent.mock.calls[0]?.[1]).not.toHaveProperty("targetCommunityId");
    expect(mEvent.mock.calls[0]?.[1]).not.toHaveProperty("ticketReference");
    expect(JSON.stringify(mEvent.mock.calls[0]?.[1])).not.toContain("Renamed");
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mUpdateOrg.mock.invocationCallOrder[0] as number,
    );
  });

  it("changes nothing when the organisation event cannot be written", async () => {
    mEvent.mockRejectedValue(new Error("down"));
    const answer = await call("/v1/ops/organisations/update", {
      organisationId: ORG,
      name: "Renamed",
    });
    expect(answer.status).toBe(503);
    expect(mUpdateOrg).not.toHaveBeenCalled();
  });

  it("maps update errors", async () => {
    mUpdateOrg.mockResolvedValueOnce({ ok: false, error: "name_invalid" });
    expect(
      (await call("/v1/ops/organisations/update", { organisationId: ORG, name: "x" })).status,
    ).toBe(400);
    mUpdateOrg.mockResolvedValueOnce({ ok: false, error: "not_found" });
    expect(
      (await call("/v1/ops/organisations/update", { organisationId: ORG, name: "x" })).status,
    ).toBe(404);
  });

  it("edits a community: looks up its organisation, writes the event with both ids, then changes it", async () => {
    const answer = await call("/v1/ops/communities/update", {
      communityId: COMMUNITY,
      name: "Renamed",
      typeKey: "church",
      verticalPack: "faith-church",
    });
    expect(answer.status).toBe(204);
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "community_update",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
    });
    expect(mEvent.mock.calls[0]?.[1]).not.toHaveProperty("ticketReference");
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mUpdateCommunity.mock.invocationCallOrder[0] as number,
    );
    expect(mUpdateCommunity.mock.calls[0]?.[1]).toEqual({
      communityId: COMMUNITY,
      name: "Renamed",
      typeKey: "church",
      verticalPack: "faith-church",
    });
  });

  it("answers 404 and writes no event for a community that does not exist", async () => {
    mCommunityOrg.mockResolvedValue(null);
    const answer = await call("/v1/ops/communities/update", { communityId: COMMUNITY, name: "N" });
    expect(answer.status).toBe(404);
    expect(mEvent).not.toHaveBeenCalled();
    expect(mUpdateCommunity).not.toHaveBeenCalled();
  });

  it("maps community update errors", async () => {
    for (const [error, status] of [
      ["name_invalid", 400],
      ["type_unknown", 400],
      ["pack_unknown", 400],
      ["not_found", 404],
    ] as const) {
      mUpdateCommunity.mockResolvedValueOnce({ ok: false, error });
      const answer = await call("/v1/ops/communities/update", {
        communityId: COMMUNITY,
        name: "N",
      });
      expect(answer.status, error).toBe(status);
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
  });

  it("adds a type: event with no target and no ticket, then the type, then 201", async () => {
    const answer = await call("/v1/ops/community-types/create", {
      key: "chapel",
      label: "Chapel",
      defaultVerticalPack: "faith-church",
    });
    expect(answer.status).toBe(201);
    expect(answer.text).toBe("");
    const input = mEvent.mock.calls[0]?.[1];
    expect(input).toMatchObject({ action: "community_type_create", operatorUserId: OPERATOR });
    expect(input).not.toHaveProperty("targetOrganisationId");
    expect(input).not.toHaveProperty("targetCommunityId");
    expect(input).not.toHaveProperty("ticketReference");
    expect(JSON.stringify(input)).not.toContain("chapel");
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mCreateType.mock.invocationCallOrder[0] as number,
    );
  });

  it("maps type errors, and a failing event stops the add", async () => {
    for (const [error, status] of [
      ["key_invalid", 400],
      ["label_invalid", 400],
      ["pack_unknown", 400],
      ["key_taken", 409],
    ] as const) {
      mCreateType.mockResolvedValueOnce({ ok: false, error });
      const answer = await call("/v1/ops/community-types/create", {
        key: "chapel",
        label: "Chapel",
        defaultVerticalPack: "faith-church",
      });
      expect(answer.status, error).toBe(status);
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
    mCreateType.mockClear();
    mEvent.mockRejectedValue(new Error("down"));
    const blocked = await call("/v1/ops/community-types/create", {
      key: "chapel",
      label: "Chapel",
      defaultVerticalPack: "faith-church",
    });
    expect(blocked.status).toBe(503);
    expect(mCreateType).not.toHaveBeenCalled();
  });
});

describe("the read routes", () => {
  it("answers the organisation detail with each community's suspension and the collection state", async () => {
    mGetOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      name: "Example Diocese",
      kind: "implicit",
      region: "au",
      createdAt: new Date("2026-12-03T01:00:00.000Z"),
      communities: [
        {
          id: COMMUNITY,
          slug: "st-mary",
          name: "St Mary",
          typeKey: "church",
          typeLabel: "Parish / church",
          verticalPack: "faith-church",
          suspendedAt: null,
          suspendedReason: null,
        },
        {
          id: "66666666-6666-4666-8666-666666666666",
          slug: "st-john",
          name: "St John",
          typeKey: "church",
          typeLabel: "Parish / church",
          verticalPack: "faith-church",
          suspendedAt: new Date("2026-12-01T09:30:00.000Z"),
          suspendedReason: "non_payment",
        },
      ],
    });
    mCollection.mockResolvedValue({ expected: "paused", actual: "active" });
    const answer = await call("/v1/ops/organisations/get", { organisationId: ORG });
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    expect(JSON.parse(answer.text)).toEqual({
      createdAt: "2026-12-03T01:00:00.000Z",
      id: ORG,
      slug: "example-diocese",
      name: "Example Diocese",
      kind: "implicit",
      region: "au",
      communities: [
        {
          id: COMMUNITY,
          slug: "st-mary",
          name: "St Mary",
          typeKey: "church",
          typeLabel: "Parish / church",
          verticalPack: "faith-church",
          suspendedAt: null,
          suspendedReason: null,
        },
        {
          id: "66666666-6666-4666-8666-666666666666",
          slug: "st-john",
          name: "St John",
          typeKey: "church",
          typeLabel: "Parish / church",
          verticalPack: "faith-church",
          suspendedAt: "2026-12-01T09:30:00.000Z",
          suspendedReason: "non_payment",
        },
      ],
      billingCollection: { expected: "paused", actual: "active" },
    });
    expect(mCollection).toHaveBeenCalledWith({ sql: expect.anything(), port: STRIPE }, ORG);
  });

  it("answers a null collection state when the organisation has no live subscription", async () => {
    mGetOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      name: null,
      kind: "implicit",
      region: "au",
      createdAt: null,
      communities: [],
    });
    mCollection.mockResolvedValue(null);
    const answer = await call("/v1/ops/organisations/get", { organisationId: ORG });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toMatchObject({ communities: [], billingCollection: null });
  });

  it("a failing collection read answers 503 with no detail", async () => {
    mGetOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      name: null,
      kind: "implicit",
      region: "au",
      createdAt: null,
      communities: [],
    });
    mCollection.mockRejectedValue(new Error("db down at host.internal"));
    const answer = await call("/v1/ops/organisations/get", { organisationId: ORG });
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("host.internal");
  });

  it("answers 404 for a missing organisation", async () => {
    mGetOrg.mockResolvedValue(null);
    const answer = await call("/v1/ops/organisations/get", { organisationId: ORG });
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.text)).toEqual({ error: "not_found" });
  });

  it("lists the types as a bare array", async () => {
    mListTypes.mockResolvedValue([
      {
        key: "church",
        label: "Parish / church",
        defaultVerticalPack: "faith-church",
        communityCount: 3,
      },
    ]);
    const answer = await call("/v1/ops/community-types/list", {});
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual([
      {
        key: "church",
        label: "Parish / church",
        defaultVerticalPack: "faith-church",
        communityCount: 3,
      },
    ]);
  });

  it("answers 503 and no detail when a read throws", async () => {
    mListTypes.mockRejectedValue(new Error("db down at host.internal"));
    const answer = await call("/v1/ops/community-types/list", {});
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("host.internal");
  });
});

describe("suspend and unsuspend (spec D3, settings 9 and 10)", () => {
  it("answers the options route with a challenge for the operator's own passkey", async () => {
    const answer = await call("/v1/ops/communities/lifecycle/options", {});
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      challenge: "AQID",
      rpId: HOST,
      userVerification: "required",
    });
    expect(mBegin).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ challengeUserId: OPERATOR, userVerification: "required" }),
    );
    expect(answer.cacheControl).toBe("no-store");
  });

  it("only platform_admin may suspend or unsuspend; support and security get 403 and nothing is written", async () => {
    for (const role of ["platform_support", "platform_security"]) {
      mSession.mockResolvedValue(sessionFor([role]));
      for (const [path, body] of [
        ["/v1/ops/communities/lifecycle/options", {}],
        ["/v1/ops/communities/suspend", SUSPEND_BODY],
        ["/v1/ops/communities/unsuspend", UNSUSPEND_BODY],
      ] as const) {
        expect((await call(path, body)).status, `${role} ${path}`).toBe(403);
      }
    }
    expect(mVerify).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
    expect(mSuspend).not.toHaveBeenCalled();
    expect(mUnsuspend).not.toHaveBeenCalled();
  });

  for (const [path, body] of [
    ["/v1/ops/communities/suspend", SUSPEND_BODY],
    ["/v1/ops/communities/unsuspend", UNSUSPEND_BODY],
  ] as const) {
    describe(path, () => {
      it("answers fresh_required and writes nothing without a valid assertion", async () => {
        mVerify.mockResolvedValue(null);
        const answer = await call(path, body);
        expect(answer.status).toBe(403);
        expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
        expect(mLifecycle).not.toHaveBeenCalled();
        expect(mEvent).not.toHaveBeenCalled();
        expect(mSuspend).not.toHaveBeenCalled();
        expect(mUnsuspend).not.toHaveBeenCalled();
        expect(mAudit).not.toHaveBeenCalled();
      });

      it("refuses when the role was removed before the assertion, and writes nothing", async () => {
        mSession
          .mockResolvedValueOnce(sessionFor(["platform_admin"]))
          .mockResolvedValueOnce(sessionFor(["platform_support"]));
        expect((await call(path, body)).status).toBe(403);
        expect(mEvent).not.toHaveBeenCalled();
        expect(mSuspend).not.toHaveBeenCalled();
        expect(mUnsuspend).not.toHaveBeenCalled();
      });

      it("needs a ticket: a missing or malformed one is 400, before the passkey", async () => {
        const without: Record<string, unknown> = { ...body };
        delete without.ticketReference;
        expect((await call(path, without)).status).toBe(400);
        expect((await call(path, { ...body, ticketReference: "no" })).status).toBe(400);
        expect(mVerify).not.toHaveBeenCalled();
        expect(mEvent).not.toHaveBeenCalled();
      });

      it("answers 404 for a community that does not exist, before any event", async () => {
        mLifecycle.mockResolvedValue(null);
        const answer = await call(path, body);
        expect(answer.status).toBe(404);
        expect(JSON.parse(answer.text)).toEqual({ error: "not_found" });
        expect(mEvent).not.toHaveBeenCalled();
      });

      it("answers 503 and writes nothing when the operator event cannot be written", async () => {
        mLifecycle.mockResolvedValue({
          organisationId: ORG,
          suspended: path.endsWith("/unsuspend"),
        });
        mEvent.mockRejectedValue(new Error("insert failed"));
        const answer = await call(path, body);
        expect(answer.status).toBe(503);
        expect(mSuspend).not.toHaveBeenCalled();
        expect(mUnsuspend).not.toHaveBeenCalled();
        expect(mAudit).not.toHaveBeenCalled();
      });
    });
  }

  it("suspend: reads first, writes the event with both ids and the ticket, then the change, then the tenant audit row", async () => {
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged" });

    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(mEvent.mock.calls[0]?.[1]).toEqual({
      operatorUserId: OPERATOR,
      action: "community_suspend",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
      ticketReference: TICKET,
      requestId: REQUEST_ID,
      now: NOW,
    });
    expect(mSuspend).toHaveBeenCalledWith(expect.anything(), {
      communityId: COMMUNITY,
      reason: "non_payment",
      operatorUserId: OPERATOR,
      now: NOW,
    });
    expect(mWithApp).toHaveBeenCalledWith(
      expect.anything(),
      { orgId: ORG, communityId: COMMUNITY },
      expect.any(Function),
    );
    expect(mAudit).toHaveBeenCalledTimes(1);
    expect(mAudit.mock.calls[0]?.[1]).toMatchObject({
      actorKind: "support",
      actorId: OPERATOR,
      action: "tenancy.community.suspended",
      purpose: "tenancy.community.suspended",
      targetIds: [COMMUNITY],
    });
    const order = [mLifecycle, mEvent, mSuspend, mAudit].map(
      (mock) => mock.mock.invocationCallOrder[0] as number,
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("suspend: reconciles billing after the audit row, with the operator event id, and answers what it did", async () => {
    mReconcile.mockResolvedValue("paused");
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "paused" });
    expect(mReconcile).toHaveBeenCalledTimes(1);
    expect(mReconcile).toHaveBeenCalledWith({ sql: expect.anything(), port: STRIPE }, ORG, {
      eventId: EVENT_ID,
    });
    const order = [mEvent, mSuspend, mAudit, mReconcile].map(
      (mock) => mock.mock.invocationCallOrder[0] as number,
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("suspend: a failed reconcile still answers 200 with billing failed, and the suspension stands", async () => {
    mReconcile.mockResolvedValue("failed");
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "failed" });
    expect(mSuspend).toHaveBeenCalledTimes(1);
    expect(logged).toContain("ops_community_billing_failed:suspend");
  });

  it("suspend: a reconcile that throws is reported as failed, without detail", async () => {
    mReconcile.mockRejectedValue(new Error("stripe down at host.internal"));
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "failed" });
    expect(logged.join("\n")).not.toContain("host.internal");
  });

  it("suspend: a failed audit write and a failed reconcile are both reported", async () => {
    mAudit.mockRejectedValue(new Error("audit down"));
    mReconcile.mockResolvedValue("failed");
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(JSON.parse(answer.text)).toEqual({ billing: "failed", audit: "failed" });
    expect(mReconcile).toHaveBeenCalledTimes(1);
  });

  it("suspend: no reconcile when the suspension was refused", async () => {
    mSuspend.mockResolvedValue({ ok: false, error: "already_suspended" });
    await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(mReconcile).not.toHaveBeenCalled();
  });

  it("suspend: a reconcile that resumed (a stale pause corrected) is not reported as a pause", async () => {
    mReconcile.mockResolvedValue("resumed");
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged" });
  });

  it("suspend: already suspended answers 409 before any operator event or change", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "already_suspended" });
    expect(mEvent).not.toHaveBeenCalled();
    expect(mSuspend).not.toHaveBeenCalled();
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("suspend: a lost race after the event answers 409 and writes no audit row (the event stays)", async () => {
    mSuspend.mockResolvedValue({ ok: false, error: "already_suspended" });
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "already_suspended" });
    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("suspend: a failing tenant audit write leaves the suspension in place and answers audit: failed", async () => {
    mAudit.mockRejectedValue(new Error("audit down at host.internal"));
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged", audit: "failed" });
    expect(mSuspend).toHaveBeenCalledTimes(1);
    expect(logged.join("\n")).not.toContain("host.internal");
  });

  it("suspend: a failing platform write answers 503 with no detail", async () => {
    mSuspend.mockRejectedValue(new Error("db down at host.internal"));
    const answer = await call("/v1/ops/communities/suspend", SUSPEND_BODY);
    expect(answer.status).toBe(503);
    expect(answer.text).not.toContain("host.internal");
    expect(mAudit).not.toHaveBeenCalled();
  });

  it("suspend: an unknown reason is a 400 before the passkey", async () => {
    const answer = await call("/v1/ops/communities/suspend", {
      ...SUSPEND_BODY,
      reason: "because",
    });
    expect(answer.status).toBe(400);
    expect(mVerify).not.toHaveBeenCalled();
  });

  it("unsuspend: reads first, writes the event, clears the suspension, writes the tenant audit row", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    const answer = await call("/v1/ops/communities/unsuspend", UNSUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged" });
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({
      action: "community_unsuspend",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
      ticketReference: TICKET,
    });
    expect(mUnsuspend).toHaveBeenCalledWith(expect.anything(), {
      communityId: COMMUNITY,
      operatorUserId: OPERATOR,
      now: NOW,
    });
    expect(mAudit.mock.calls[0]?.[1]).toMatchObject({
      actorKind: "support",
      actorId: OPERATOR,
      action: "tenancy.community.unsuspended",
      purpose: "tenancy.community.unsuspended",
      targetIds: [COMMUNITY],
    });
  });

  it("unsuspend: reconciles billing after the audit row, with the operator event id, and answers what it did", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    mReconcile.mockResolvedValue("resumed");
    const answer = await call("/v1/ops/communities/unsuspend", UNSUSPEND_BODY);
    expect(JSON.parse(answer.text)).toEqual({ billing: "resumed" });
    expect(mReconcile).toHaveBeenCalledWith({ sql: expect.anything(), port: STRIPE }, ORG, {
      eventId: EVENT_ID,
    });
    const order = [mEvent, mUnsuspend, mAudit, mReconcile].map(
      (mock) => mock.mock.invocationCallOrder[0] as number,
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("unsuspend: a failed reconcile answers 200 with billing failed", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    mReconcile.mockRejectedValue(new Error("stripe down"));
    const answer = await call("/v1/ops/communities/unsuspend", UNSUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "failed" });
    expect(logged).toContain("ops_community_billing_failed:unsuspend");
  });

  it("unsuspend: a pause reported by the reconcile is not reported as a resume", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    mReconcile.mockResolvedValue("paused");
    const answer = await call("/v1/ops/communities/unsuspend", UNSUSPEND_BODY);
    expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged" });
  });

  it("unsuspend: not suspended answers 409 before any operator event", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: false });
    const answer = await call("/v1/ops/communities/unsuspend", UNSUSPEND_BODY);
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.text)).toEqual({ error: "not_suspended" });
    expect(mEvent).not.toHaveBeenCalled();
    expect(mUnsuspend).not.toHaveBeenCalled();
  });

  it("unsuspend: a failing tenant audit write answers audit: failed and the change stands", async () => {
    mLifecycle.mockResolvedValue({ organisationId: ORG, suspended: true });
    mAudit.mockRejectedValue(new Error("audit down"));
    const answer = await call("/v1/ops/communities/unsuspend", UNSUSPEND_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "unchanged", audit: "failed" });
    expect(mUnsuspend).toHaveBeenCalledTimes(1);
  });

  it("the ops contract lists the same four reasons the tenancy module does", async () => {
    const { SUSPENSION_REASONS } = await import("@community-hub/tenancy");
    const { SUSPENSION_REASON_KEYS } = await import("@community-hub/contracts/ops");
    expect([...SUSPENSION_REASON_KEYS]).toEqual([...SUSPENSION_REASONS]);
  });
});

describe("reconcile billing (spec 'Billing reconcile', setting 11)", () => {
  const PATH = "/v1/ops/organisations/billing/reconcile";

  it("only platform_admin may reconcile; support and security get 403 and nothing is written", async () => {
    for (const role of ["platform_support", "platform_security"]) {
      mSession.mockResolvedValue(sessionFor([role]));
      expect((await call(PATH, RECONCILE_BODY)).status, role).toBe(403);
    }
    expect(mVerify).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
    expect(mReconcile).not.toHaveBeenCalled();
  });

  it("answers fresh_required and writes nothing without a valid assertion", async () => {
    mVerify.mockResolvedValue(null);
    const answer = await call(PATH, RECONCILE_BODY);
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.text)).toEqual({ error: "fresh_required" });
    expect(mEvent).not.toHaveBeenCalled();
    expect(mReconcile).not.toHaveBeenCalled();
  });

  it("refuses when the role was removed before the assertion", async () => {
    mSession
      .mockResolvedValueOnce(sessionFor(["platform_admin"]))
      .mockResolvedValueOnce(sessionFor(["platform_support"]));
    expect((await call(PATH, RECONCILE_BODY)).status).toBe(403);
    expect(mEvent).not.toHaveBeenCalled();
    expect(mReconcile).not.toHaveBeenCalled();
  });

  it("needs a ticket and an organisation: a missing or malformed one is 400, before the passkey", async () => {
    for (const bad of [
      { ...RECONCILE_BODY, ticketReference: "no" },
      { ...RECONCILE_BODY, organisationId: "x" },
      { ...RECONCILE_BODY, extra: 1 },
    ]) {
      expect((await call(PATH, bad)).status).toBe(400);
    }
    const without: Record<string, unknown> = { ...RECONCILE_BODY };
    delete without.ticketReference;
    expect((await call(PATH, without)).status).toBe(400);
    expect(mVerify).not.toHaveBeenCalled();
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("answers 404 for an organisation that does not exist, before any event", async () => {
    mGetOrg.mockResolvedValue(null);
    const answer = await call(PATH, RECONCILE_BODY);
    expect(answer.status).toBe(404);
    expect(JSON.parse(answer.text)).toEqual({ error: "not_found" });
    expect(mEvent).not.toHaveBeenCalled();
    expect(mReconcile).not.toHaveBeenCalled();
  });

  it("writes its own billing_reconcile event with the organisation and ticket, then reconciles with that event id", async () => {
    mGetOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      name: null,
      kind: "implicit",
      region: "au",
      createdAt: null,
      communities: [],
    });
    mReconcile.mockResolvedValue("paused");
    const answer = await call(PATH, RECONCILE_BODY);
    expect(answer.status).toBe(200);
    expect(answer.cacheControl).toBe("no-store");
    expect(JSON.parse(answer.text)).toEqual({ billing: "paused" });
    expect(mEvent).toHaveBeenCalledTimes(1);
    expect(mEvent.mock.calls[0]?.[1]).toEqual({
      operatorUserId: OPERATOR,
      action: "billing_reconcile",
      targetOrganisationId: ORG,
      ticketReference: TICKET,
      requestId: REQUEST_ID,
      now: NOW,
    });
    expect(mReconcile).toHaveBeenCalledWith({ sql: expect.anything(), port: STRIPE }, ORG, {
      eventId: EVENT_ID,
    });
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mReconcile.mock.invocationCallOrder[0] as number,
    );
  });

  it("answers 503 and does not reconcile when the operator event cannot be written", async () => {
    mGetOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      name: null,
      kind: "implicit",
      region: "au",
      createdAt: null,
      communities: [],
    });
    mEvent.mockRejectedValue(new Error("insert failed"));
    const answer = await call(PATH, RECONCILE_BODY);
    expect(answer.status).toBe(503);
    expect(mReconcile).not.toHaveBeenCalled();
  });

  it("answers failed, not an error, when Stripe cannot be reached", async () => {
    mGetOrg.mockResolvedValue({
      id: ORG,
      slug: "example-diocese",
      name: null,
      kind: "implicit",
      region: "au",
      createdAt: null,
      communities: [],
    });
    mReconcile.mockResolvedValue("failed");
    const answer = await call(PATH, RECONCILE_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ billing: "failed" });
  });
});

describe("create: billing follows a new community in a suspended organisation", () => {
  it("an existing organisation: reconciles after the audit row, so a fully suspended organisation resumes", async () => {
    mReconcile.mockResolvedValue("resumed");
    const answer = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      organisationId: ORG,
      communityId: COMMUNITY,
      owner: "none",
    });
    expect(mReconcile).toHaveBeenCalledTimes(1);
    expect(mReconcile).toHaveBeenCalledWith({ sql: expect.anything(), port: STRIPE }, ORG, {
      eventId: EVENT_ID,
    });
    expect(mAudit.mock.invocationCallOrder[0]).toBeLessThan(
      mReconcile.mock.invocationCallOrder[0] as number,
    );
  });

  it("a failed reconcile never fails the create, and is logged by kind only", async () => {
    mReconcile.mockRejectedValue(new Error("stripe down at host.internal"));
    const answer = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({
      organisationId: ORG,
      communityId: COMMUNITY,
      owner: "none",
      billing: "failed",
    });
    expect(logged).toContain("ops_community_billing_failed:create");
    expect(logged.join("\n")).not.toContain("host.internal");
  });

  it("says billing failed when the reconcile answers failed, and nothing when it updated", async () => {
    mReconcile.mockResolvedValue("failed");
    const failed = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(failed.status).toBe(200);
    expect(JSON.parse(failed.text)).toMatchObject({ billing: "failed" });

    mReconcile.mockResolvedValue("updated");
    const updated = await call("/v1/ops/communities/create", EXISTING_BODY);
    expect(JSON.parse(updated.text)).not.toHaveProperty("billing");
  });

  it("a new organisation has nothing to reconcile", async () => {
    await call("/v1/ops/communities/create", NEW_BODY);
    expect(mReconcile).not.toHaveBeenCalled();
  });
});
