import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import { readOperatorSession, recordPlatformOperatorEvent } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { findOrganisationCommunity, getOrganisation } from "@community-hub/tenancy";
import type { WebsiteService } from "@community-hub/website";

import type { OpsGuardDeps } from "./ops-guard.js";
import { DEFAULT_OPS_PERMISSIONS } from "./ops-routes.js";
import { opsWebsiteRoutes } from "./ops-website-routes.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  recordPlatformOperatorEvent: vi.fn(),
}));
vi.mock("@community-hub/tenancy", async (importOriginal) => ({
  ...(await importOriginal()),
  findOrganisationCommunity: vi.fn(),
  getOrganisation: vi.fn(),
}));

const mSession = vi.mocked(readOperatorSession);
const mEvent = vi.mocked(recordPlatformOperatorEvent);
const mCommunity = vi.mocked(findOrganisationCommunity);
const mOrganisation = vi.mocked(getOrganisation);

const HOST = "ops.example.test";
const OPERATOR = "11111111-1111-4111-8111-111111111111";
const ORG = "22222222-2222-4222-8222-222222222222";
const COMMUNITY = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2027-01-01T00:00:00.000Z");
const SCOPE = { orgId: ORG, communityId: COMMUNITY };

const LIST = "/v1/ops/websites/list";
const AVAILABLE = "/v1/ops/websites/available";
const ASSIGN = "/v1/ops/websites/assign";
const UNASSIGN = "/v1/ops/websites/unassign";
const BODY = { organisationId: ORG, communityId: COMMUNITY };
const BODIES: Record<string, object> = {
  [LIST]: { organisationId: ORG },
  [AVAILABLE]: BODY,
  [ASSIGN]: { ...BODY, siteId: "site-1" },
  [UNASSIGN]: { ...BODY, siteId: "site-1" },
};

const record = {
  siteId: "site-1",
  address: "https://st-mary.example.test",
  state: "ready" as const,
  firstPublishedAt: NOW,
  lastPublishedAt: NOW,
};
const shown = {
  siteId: "site-1",
  address: record.address,
  state: "ready",
  publishedAt: NOW.toISOString(),
};

let logged: string[];
let order: string[];
const service = {
  read: vi.fn<WebsiteService["read"]>(),
  refresh: vi.fn<WebsiteService["refresh"]>(),
  available: vi.fn<WebsiteService["available"]>(),
  assign: vi.fn<WebsiteService["assign"]>(),
  unassign: vi.fn<WebsiteService["unassign"]>(),
};

async function call(
  path: string,
  body: unknown = BODIES[path],
  init: { origin?: string; setUp?: boolean } = {},
) {
  const checkout = ((_role: string, run: (sql: never) => Promise<unknown>) =>
    run({} as never)) as never;
  const guard: OpsGuardDeps = {
    checkout,
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    opsHostname: HOST,
    permissions: DEFAULT_OPS_PERMISSIONS,
  };
  const route = opsWebsiteRoutes(
    {
      checkout,
      now: () => NOW,
      log: (message) => logged.push(message),
      service: init.setUp === false ? undefined : service,
    },
    guard,
  ).find((entry) => entry.pattern === path)!;
  const response = await withRequest({ requestId: OTHER }, () =>
    Promise.resolve(
      route.handle(
        new Request(`https://${HOST}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: "__Host-ops_at=t",
            origin: init.origin ?? `https://${HOST}`,
          },
          body: JSON.stringify(body),
        }),
        { billing: route.billing, pattern: route.pattern },
      ),
    ),
  );
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : (JSON.parse(text) as unknown) };
}

const signedInAs = (...roles: string[]) =>
  mSession.mockResolvedValue({ userId: OPERATOR, roles } as never);

beforeEach(() => {
  vi.resetAllMocks();
  logged = [];
  order = [];
  signedInAs("platform_admin");
  mCommunity.mockResolvedValue({
    id: COMMUNITY,
    organisationId: ORG,
    slug: "st-mary",
    name: "St Mary",
    suspended: false,
  });
  mOrganisation.mockResolvedValue({
    id: ORG,
    communities: [{ id: COMMUNITY }, { id: OTHER }],
  } as never);
  mEvent.mockImplementation(() => {
    order.push("event");
    return Promise.resolve(OTHER);
  });
  service.read.mockResolvedValue(null);
  service.assign.mockImplementation(() => {
    order.push("change");
    return Promise.resolve({ ok: true, value: record });
  });
  service.unassign.mockImplementation(() => {
    order.push("change");
    return Promise.resolve({ ok: true, value: null });
  });
});

describe("who may see and change a community's website", () => {
  it.each([LIST, AVAILABLE, ASSIGN, UNASSIGN])(
    "%s answers only its own operators",
    async (path) => {
      expect((await call(path, undefined, { origin: "https://evil.example.test" })).status).toBe(
        403,
      );
      mSession.mockResolvedValueOnce(null);
      expect((await call(path)).status).toBe(401);
      signedInAs();
      expect((await call(path)).status).toBe(403);
      for (const role of ["platform_support", "platform_security"]) {
        signedInAs(role);
        expect((await call(path)).status, role).toBe(path === LIST ? 200 : 403);
      }
      expect(mEvent).not.toHaveBeenCalled();
      expect(service.assign).not.toHaveBeenCalled();
      expect(service.unassign).not.toHaveBeenCalled();
      expect(service.available).not.toHaveBeenCalled();
    },
  );

  it.each([LIST, AVAILABLE, ASSIGN, UNASSIGN])(
    "%s refuses a body it doesn't know",
    async (path) => {
      for (const body of [
        {},
        { ...BODIES[path], extra: 1 },
        { ...BODIES[path], organisationId: "x" },
      ]) {
        expect((await call(path, body)).status).toBe(400);
      }
      expect(mEvent).not.toHaveBeenCalled();
    },
  );

  it.each([AVAILABLE, ASSIGN, UNASSIGN])(
    "%s changes nothing for a community of another organisation",
    async (path) => {
      mCommunity.mockResolvedValue(null);
      expect(await call(path)).toEqual({ status: 404, body: { error: "not_found" } });
      expect(mCommunity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining(BODY));
      expect(mEvent).not.toHaveBeenCalled();
      expect(service.available).not.toHaveBeenCalled();
      expect(service.assign).not.toHaveBeenCalled();
      expect(service.unassign).not.toHaveBeenCalled();
    },
  );

  it("says when websites aren't set up here", async () => {
    const off = { setUp: false };
    expect(await call(LIST, undefined, off)).toEqual({
      status: 200,
      body: { setUp: false, websites: [] },
    });
    for (const path of [AVAILABLE, ASSIGN, UNASSIGN]) {
      expect(await call(path, undefined, off)).toEqual({
        status: 409,
        body: { error: "not_set_up" },
      });
    }
    expect(mEvent).not.toHaveBeenCalled();
  });
});

describe("the websites of an organisation", () => {
  it("lists the communities that have one, each read in its own community", async () => {
    service.read.mockImplementation((scope) =>
      Promise.resolve(scope.communityId === COMMUNITY ? record : null),
    );
    expect(await call(LIST)).toEqual({
      status: 200,
      body: { setUp: true, websites: [{ communityId: COMMUNITY, website: shown }] },
    });
    expect(service.read.mock.calls).toEqual([[SCOPE], [{ orgId: ORG, communityId: OTHER }]]);
  });

  it("answers 404 for an unknown organisation and 503 when it can't be read", async () => {
    mOrganisation.mockResolvedValueOnce(null);
    expect((await call(LIST)).status).toBe(404);
    service.read.mockRejectedValue(new Error("synthetic"));
    expect(await call(LIST)).toEqual({ status: 503, body: { error: "unavailable" } });
    expect(logged).toEqual(["ops_websites_list_failed"]);
  });
});

describe("the websites a community can be given", () => {
  it("names each website, and no community", async () => {
    const site = { siteId: "site-2", name: "Parish site", createdAt: NOW, published: true };
    service.available.mockResolvedValue({
      ok: true,
      value: { website: null, sites: [{ ...site, communityId: null }] },
    });
    expect(await call(AVAILABLE)).toEqual({
      status: 200,
      body: { website: null, sites: [{ ...site, createdAt: NOW.toISOString() }] },
    });
    expect(service.available).toHaveBeenCalledWith(SCOPE, OPERATOR);
  });

  it("answers 503 when Jellycube can't be asked", async () => {
    service.available.mockResolvedValue({ ok: false, error: "unavailable" });
    expect((await call(AVAILABLE)).status).toBe(503);
  });
});

describe("assigning and removing", () => {
  it("records the operator's action first, then assigns at the community's own address", async () => {
    expect(await call(ASSIGN)).toEqual({ status: 200, body: shown });
    expect(order).toEqual(["event", "change"]);
    expect(mEvent.mock.calls[0]?.[1]).toEqual({
      operatorUserId: OPERATOR,
      action: "website_assign",
      targetOrganisationId: ORG,
      targetCommunityId: COMMUNITY,
      requestId: OTHER,
      now: NOW,
    });
    expect(service.assign).toHaveBeenCalledWith(SCOPE, {
      siteId: "site-1",
      label: "st-mary",
      operatorUserId: OPERATOR,
    });
  });

  it("records the operator's action first, then removes exactly the website named", async () => {
    expect(await call(UNASSIGN)).toEqual({ status: 204, body: null });
    expect(order).toEqual(["event", "change"]);
    expect(mEvent.mock.calls[0]?.[1]).toMatchObject({ action: "website_unassign" });
    expect(service.unassign).toHaveBeenCalledWith(SCOPE, {
      siteId: "site-1",
      operatorUserId: OPERATOR,
    });
  });

  it.each([ASSIGN, UNASSIGN])("%s changes nothing when it can't be recorded", async (path) => {
    mEvent.mockRejectedValue(new Error("synthetic"));
    expect(await call(path)).toEqual({ status: 503, body: { error: "unavailable" } });
    expect(order).toEqual([]);
    expect(logged).toEqual([`ops_website_${path === ASSIGN ? "assign" : "unassign"}_failed:event`]);
  });

  it("answers why it was refused", async () => {
    service.assign.mockResolvedValueOnce({ ok: false, error: "address_taken" });
    expect(await call(ASSIGN)).toEqual({ status: 409, body: { error: "address_taken" } });
    service.assign.mockResolvedValueOnce({ ok: false, error: "unavailable" });
    expect((await call(ASSIGN)).status).toBe(503);
    service.unassign.mockResolvedValueOnce({ ok: false, error: "messages" });
    expect(await call(UNASSIGN)).toEqual({ status: 409, body: { error: "messages" } });
  });
});
