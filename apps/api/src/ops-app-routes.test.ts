import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import { listEntitledCommunities } from "@community-hub/entitlements";
import { readOperatorSession, recordPlatformOperatorEvent } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import {
  createApp,
  findCommunityOrganisationId,
  getApp,
  listApps,
  listEligibleCommunities,
  listListings,
  setListing,
  updateApp,
} from "@community-hub/tenancy";

import type { GateRoute } from "./gate.js";
import { opsAppRoutes, type OpsAppDeps } from "./ops-app-routes.js";
import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));
vi.mock("@community-hub/tenancy", async (importOriginal) => ({
  ...(await importOriginal()),
  createApp: vi.fn(),
  updateApp: vi.fn(),
  getApp: vi.fn(),
  listApps: vi.fn(),
  listListings: vi.fn(),
  listEligibleCommunities: vi.fn(),
  setListing: vi.fn(),
  findCommunityOrganisationId: vi.fn(),
}));
vi.mock("@community-hub/entitlements", async (importOriginal) => ({
  ...(await importOriginal()),
  listEntitledCommunities: vi.fn(),
}));

const mSession = vi.mocked(readOperatorSession);
const mEvent = vi.mocked(recordPlatformOperatorEvent);
const mCreate = vi.mocked(createApp);
const mUpdate = vi.mocked(updateApp);
const mGet = vi.mocked(getApp);
const mList = vi.mocked(listApps);
const mListings = vi.mocked(listListings);
const mEligible = vi.mocked(listEligibleCommunities);
const mSet = vi.mocked(setListing);
const mCommunityOrg = vi.mocked(findCommunityOrganisationId);
const mEntitled = vi.mocked(listEntitledCommunities);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const COMMUNITY = "33333333-3333-4333-8333-333333333333";
const REQUEST_ID = "44444444-4444-4444-8444-444444444444";
const APP = "66666666-6666-4666-8666-666666666666";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-12-16T00:00:00.000Z");
const TICKET = "OPS-1234";

const APP_FIELDS = {
  name: "Synthetic App",
  aliases: ["synthetic"],
  region: "au",
  communityTypes: ["church"],
  vertical: "faith-church",
  bundleIds: { ios: "org.example.synthetic" },
  pushAppId: null,
  minSupportedVersion: "1.0.0",
};
const CREATE_BODY = { ticketReference: TICKET, key: "synthetic-au", ...APP_FIELDS };
const UPDATE_BODY = { ticketReference: TICKET, appId: APP, version: 1, ...APP_FIELDS };
const LISTING_BODY = {
  ticketReference: TICKET,
  appId: APP,
  communityId: COMMUNITY,
  version: null,
  status: "draft",
  featured: false,
  sortOrder: 0,
  suburb: "Synthetic Hill",
  state: "NSW",
  postcode: null,
  streetAddress: null,
  latitude: -33.8688,
  longitude: 151.2093,
  verified: false,
};

let logged: string[] = [];
let permissions: ReadonlyMap<string, readonly string[]> = DEFAULT_OPS_PERMISSIONS;

function routesFor(): GateRoute[] {
  const checkout = (_role: string, run: (sql: never) => Promise<unknown>) => run({} as never);
  const deps = {
    checkout,
    now: () => NOW,
    log: (message: string) => {
      logged.push(message);
    },
  } as unknown as OpsAppDeps;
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
  return opsAppRoutes(deps, guard);
}

async function call(path: string, body: unknown, init: { origin?: string | null } = {}) {
  const route = routesFor().find((r) => r.method === "POST" && r.pattern === path);
  if (route === undefined) throw new Error(`route ${path} is not registered`);
  const headers = new Headers({ "content-type": "application/json", cookie: "__Host-ops_at=t" });
  const origin = init.origin === undefined ? `https://${HOST}` : init.origin;
  if (origin !== null) headers.set("origin", origin);
  const response = await withRequest({ requestId: REQUEST_ID }, () =>
    Promise.resolve(
      route.handle(
        new Request(`https://${HOST}${path}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        { billing: route.billing, pattern: route.pattern },
      ),
    ),
  );
  return { status: response.status, text: await response.text() };
}

function sessionFor(roles: string[]): Awaited<ReturnType<typeof readOperatorSession>> {
  return { userId: OPERATOR, roles } as unknown as Awaited<ReturnType<typeof readOperatorSession>>;
}

const APP_DETAIL = {
  id: APP,
  key: "synthetic-au",
  aliases: [],
  name: "Synthetic App",
  mode: "directory" as const,
  region: "au" as const,
  communityTypes: ["church"],
  vertical: "faith-church",
  bundleIds: {},
  pushAppId: null,
  minSupportedVersion: "1.0.0",
  version: 1,
};

const READS: [string, unknown][] = [
  ["/v1/ops/apps/list", {}],
  ["/v1/ops/apps/get", { appId: APP }],
  ["/v1/ops/apps/listings/list", { appId: APP }],
  ["/v1/ops/apps/listings/eligible", { appId: APP, search: "syn" }],
];
const WRITES: [string, unknown][] = [
  ["/v1/ops/apps/create", CREATE_BODY],
  ["/v1/ops/apps/update", UPDATE_BODY],
  ["/v1/ops/apps/listings/set", LISTING_BODY],
];

beforeEach(() => {
  vi.resetAllMocks();
  logged = [];
  permissions = DEFAULT_OPS_PERMISSIONS;
  mSession.mockResolvedValue(sessionFor(["platform_admin"]));
  mEvent.mockResolvedValue(EVENT_ID);
  mList.mockResolvedValue([]);
  mGet.mockResolvedValue(APP_DETAIL);
  mListings.mockResolvedValue([]);
  mEligible.mockResolvedValue([]);
  mCreate.mockResolvedValue({ ok: true, id: APP, version: 1 });
  mUpdate.mockResolvedValue({ ok: true, id: APP, version: 2 });
  mSet.mockResolvedValue({ ok: true, id: COMMUNITY, version: 1 });
  mCommunityOrg.mockResolvedValue(ORG);
  mEntitled.mockResolvedValue(new Set([COMMUNITY]));
});

describe("the apps routes: who may call", () => {
  it("are all POST, on the ops surface, exempt from billing", () => {
    for (const route of routesFor()) {
      expect([route.method, route.surface, route.billing]).toEqual(["POST", "ops", "exempt"]);
    }
    expect(routesFor().map((r) => r.pattern)).toEqual([
      "/v1/ops/apps/list",
      "/v1/ops/apps/get",
      "/v1/ops/apps/create",
      "/v1/ops/apps/update",
      "/v1/ops/apps/listings/list",
      "/v1/ops/apps/listings/eligible",
      "/v1/ops/apps/listings/set",
    ]);
  });

  it("platform_admin may read and write; platform_support may read only; platform_security neither", () => {
    expect(DEFAULT_OPS_PERMISSIONS.get("platform_admin")).toEqual(
      expect.arrayContaining(["ops.apps.view", "ops.apps.manage"]),
    );
    expect(DEFAULT_OPS_PERMISSIONS.get("platform_support")).toContain("ops.apps.view");
    expect(DEFAULT_OPS_PERMISSIONS.get("platform_support")).not.toContain("ops.apps.manage");
    for (const key of ["ops.apps.view", "ops.apps.manage"]) {
      expect(DEFAULT_OPS_PERMISSIONS.get("platform_security")).not.toContain(key);
    }
  });

  it.each(READS)("read %s answers a support operator", async (path, body) => {
    mSession.mockResolvedValue(sessionFor(["platform_support"]));
    expect((await call(path, body)).status).toBe(200);
  });

  it.each(WRITES)(
    "write %s refuses a support operator with 403 and changes nothing",
    async (path, body) => {
      mSession.mockResolvedValue(sessionFor(["platform_support"]));
      expect((await call(path, body)).status).toBe(403);
      expect(mEvent).not.toHaveBeenCalled();
      expect(mCreate).not.toHaveBeenCalled();
      expect(mUpdate).not.toHaveBeenCalled();
      expect(mSet).not.toHaveBeenCalled();
    },
  );

  it.each([...READS, ...WRITES])("%s refuses a security operator with 403", async (path, body) => {
    mSession.mockResolvedValue(sessionFor(["platform_security"]));
    expect((await call(path, body)).status).toBe(403);
  });

  it.each([...READS, ...WRITES])(
    "%s refuses a foreign Origin and a bad body",
    async (path, body) => {
      expect((await call(path, body, { origin: "https://evil.example" })).status).not.toBe(200);
      expect((await call(path, { unexpected: true })).status).toBe(400);
    },
  );

  it("a write needs a ticket reference", async () => {
    for (const [path, body] of WRITES) {
      const without = { ...(body as Record<string, unknown>) };
      delete without.ticketReference;
      expect((await call(path, without)).status, path).toBe(400);
    }
    expect(mEvent).not.toHaveBeenCalled();
  });

  it("a write needs no passkey assertion: none is part of its body", async () => {
    for (const [path, body] of WRITES) {
      expect((await call(path, { ...(body as object), assertion: {} })).status, path).toBe(400);
      expect((await call(path, body)).status, path).not.toBe(400);
    }
  });
});

describe("reads", () => {
  it("lists apps, gets one, 404 for an unknown one", async () => {
    expect((await call("/v1/ops/apps/list", {})).status).toBe(200);
    expect(JSON.parse((await call("/v1/ops/apps/get", { appId: APP })).text).key).toBe(
      "synthetic-au",
    );
    mGet.mockResolvedValue(null);
    expect((await call("/v1/ops/apps/get", { appId: APP })).status).toBe(404);
  });

  it("lists listings with an optional status and the eligible communities for a search", async () => {
    await call("/v1/ops/apps/listings/list", { appId: APP, status: "hidden" });
    expect(mListings.mock.calls[0]?.[1]).toEqual({ appId: APP, status: "hidden" });
    await call("/v1/ops/apps/listings/eligible", { appId: APP, search: "syn" });
    expect(mEligible.mock.calls[0]?.[1]).toEqual({ appId: APP, search: "syn" });
  });
});

describe("writes", () => {
  it("creates an app: the event holds IDs and a ticket only, before the change; 201", async () => {
    const answer = await call("/v1/ops/apps/create", CREATE_BODY);
    expect(answer.status).toBe(201);
    expect(JSON.parse(answer.text)).toEqual({ id: APP, version: 1 });
    const event = mEvent.mock.calls[0]?.[1];
    expect(event).toMatchObject({
      action: "app_create",
      ticketReference: TICKET,
      operatorUserId: OPERATOR,
      requestId: REQUEST_ID,
    });
    expect(event?.targetAppId).toBe(mCreate.mock.calls[0]?.[1].id);
    expect(JSON.stringify(event)).not.toMatch(/Synthetic|synthetic|faith-church/);
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mCreate.mock.invocationCallOrder[0] as number,
    );
  });

  it("updates an app with its version; the key is not part of the body", async () => {
    const answer = await call("/v1/ops/apps/update", UPDATE_BODY);
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.text)).toEqual({ id: APP, version: 2 });
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({ action: "app_update", targetAppId: APP });
    expect(mUpdate.mock.calls[0]?.[1]).toMatchObject({ id: APP, version: 1 });
    expect(mUpdate.mock.calls[0]?.[1]).not.toHaveProperty("key");
    expect((await call("/v1/ops/apps/update", { ...UPDATE_BODY, key: "other-key" })).status).toBe(
      400,
    );
  });

  it("writes no change when the event cannot be written, and says 503", async () => {
    mEvent.mockRejectedValue(new Error("boom"));
    for (const [path, body] of WRITES) {
      expect((await call(path, body)).status, path).toBe(503);
    }
    expect(mCreate).not.toHaveBeenCalled();
    expect(mUpdate).not.toHaveBeenCalled();
    expect(mSet).not.toHaveBeenCalled();
    expect(logged.every((line) => !/boom|Synthetic/.test(line))).toBe(true);
  });

  it("maps each error to its status and code", async () => {
    for (const [error, status] of [
      ["unknown_community_type", 400],
      ["version_conflict", 409],
      ["not_found", 404],
    ] as const) {
      mUpdate.mockResolvedValueOnce({ ok: false, error });
      const answer = await call("/v1/ops/apps/update", UPDATE_BODY);
      expect(answer.status, error).toBe(status);
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
    mCreate.mockResolvedValueOnce({ ok: false, error: "alias_taken", field: "aliases" });
    const taken = await call("/v1/ops/apps/create", CREATE_BODY);
    expect(taken.status).toBe(409);
    expect(JSON.parse(taken.text)).toEqual({ error: "alias_taken", field: "aliases" });
  });

  it("sets a listing: the event names the app and the community, IDs and a ticket only", async () => {
    const answer = await call("/v1/ops/apps/listings/set", LISTING_BODY);
    expect(answer.status).toBe(200);
    const event = mEvent.mock.calls[0]?.[1];
    expect(event).toMatchObject({
      action: "app_listing_set",
      targetAppId: APP,
      targetCommunityId: COMMUNITY,
      ticketReference: TICKET,
    });
    expect(JSON.stringify(event)).not.toMatch(/Synthetic|NSW|33\.8|151/);
    expect(mEvent.mock.invocationCallOrder[0]).toBeLessThan(
      mSet.mock.invocationCallOrder[0] as number,
    );
    expect(mEntitled).not.toHaveBeenCalled();
    expect(mSet.mock.calls[0]?.[1]).toMatchObject({ entitled: false, operatorUserId: OPERATOR });
  });

  it("reads the entitlement fresh only when going live, and passes the answer on", async () => {
    await call("/v1/ops/apps/listings/set", { ...LISTING_BODY, status: "live" });
    expect(mEntitled).toHaveBeenCalledTimes(1);
    expect(mEntitled.mock.calls[0]?.[1]).toMatchObject({
      communities: [{ organisationId: ORG, communityId: COMMUNITY }],
      key: "mobile.listing",
    });
    expect(mSet.mock.calls[0]?.[1]).toMatchObject({ status: "live", entitled: true });

    mEntitled.mockResolvedValue(new Set());
    await call("/v1/ops/apps/listings/set", { ...LISTING_BODY, status: "live" });
    expect(mSet.mock.calls[1]?.[1]).toMatchObject({ entitled: false });
  });

  it("maps each going-live refusal to its status and code", async () => {
    for (const [error, status] of [
      ["entitlement_missing", 409],
      ["community_suspended", 409],
      ["location_required", 400],
      ["community_not_eligible", 409],
      ["version_conflict", 409],
    ] as const) {
      mSet.mockResolvedValueOnce({ ok: false, error });
      const answer = await call("/v1/ops/apps/listings/set", { ...LISTING_BODY, status: "live" });
      expect(answer.status, error).toBe(status);
      expect(JSON.parse(answer.text)).toEqual({ error });
    }
  });

  it("answers 503 and logs by route only when a read fails", async () => {
    mSet.mockRejectedValue(new Error("secret detail"));
    const answer = await call("/v1/ops/apps/listings/set", LISTING_BODY);
    expect(answer.status).toBe(503);
    expect(logged).toEqual(["ops_app_failed:/v1/ops/apps/listings/set"]);
  });
});
