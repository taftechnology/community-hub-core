import {
  appCommunitiesResponse,
  appInfoResponse,
  legacyCommunitiesResponse,
} from "@community-hub/contracts/app-registry";
import { describe, expect, it } from "vitest";

import type { AppDirectory, DirectoryEntry, DirectoryReader } from "./app-directory.js";
import { appDirectoryRoutes, toLegacy } from "./app-directory-routes.js";

const ID = "5b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1";

function entry(over: Partial<DirectoryEntry> = {}): DirectoryEntry {
  return {
    id: ID,
    slug: "synthetic-parish",
    name: "Synthetic Parish",
    description: "A synthetic description",
    typeKey: "church",
    typeLabel: "Church",
    logoUrl: "https://media.example.test/logos/a.png",
    suburb: "Synthetic Hill",
    state: "NSW",
    postcode: "2000",
    streetAddress: null,
    latitude: -33.87,
    longitude: 151.21,
    verified: true,
    featured: false,
    sortOrder: 0,
    siteUrl: "https://synthetic-parish.communityhub.one",
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    updatedAt: new Date("2026-12-02T00:00:00.000Z"),
    ...over,
  };
}

function directory(communities: DirectoryEntry[]): AppDirectory {
  return {
    app: {
      id: ID,
      key: "parish-hub-au",
      aliases: ["parish-hub"],
      name: "Parish Hub",
      mode: "directory",
      region: "au",
      communityTypes: ["church"],
      vertical: "faith-church",
      bundleIds: {},
      pushAppId: null,
      minSupportedVersion: "1.0.0",
      version: 1,
    },
    communities,
  };
}

function setup(read: DirectoryReader["read"]) {
  const logs: { message: string; fields: unknown }[] = [];
  const reads: string[] = [];
  const routes = appDirectoryRoutes({
    reader: {
      read: (name) => {
        reads.push(name);
        return read(name);
      },
      clear: () => undefined,
    },
    log: (message, fields) => {
      logs.push({ message, fields });
    },
  });
  async function call(pattern: string, query = "") {
    const route = routes.find((r) => r.pattern === pattern);
    if (!route) throw new Error("no route");
    return route.handle(new Request(`https://api.test${pattern}${query}`), {
      billing: route.billing,
      pattern,
    });
  }
  return { routes, call, logs, reads };
}

describe("the public directory routes", () => {
  it("are GET, exempt from billing, on the tenant surface, and API-hostname only", () => {
    const { routes } = setup(() => Promise.resolve(null));
    expect(routes.map((r) => [r.method, r.pattern, r.billing, r.surface, r.apiOnly])).toEqual([
      ["GET", "/v1/apps/info", "exempt", "tenant", true],
      ["GET", "/v1/apps/communities", "exempt", "tenant", true],
      ["GET", "/api/v1/communities", "exempt", "tenant", true],
    ]);
  });

  it("answers info with the app's public facts and a cache header", async () => {
    const { call, reads } = setup(() => Promise.resolve(directory([])));
    const response = await call("/v1/apps/info", "?app=parish-hub");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    expect(appInfoResponse.parse(await response.json())).toEqual({
      key: "parish-hub-au",
      name: "Parish Hub",
      mode: "directory",
      region: "au",
      communityTypes: ["church"],
      minSupportedVersion: "1.0.0",
    });
    expect(reads).toEqual(["parish-hub"]);
  });

  it("answers communities with the contract's shape and the cache header", async () => {
    const { call } = setup(() =>
      Promise.resolve(directory([entry({ streetAddress: "1 Test St" })])),
    );
    const response = await call("/v1/apps/communities", "?app=parish-hub-au");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    const body = appCommunitiesResponse.parse(await response.json());
    expect(body.communities).toEqual([
      {
        id: ID,
        slug: "synthetic-parish",
        name: "Synthetic Parish",
        type: "church",
        region: "au",
        logoUrl: "https://media.example.test/logos/a.png",
        suburb: "Synthetic Hill",
        state: "NSW",
        postcode: "2000",
        address: "1 Test St",
        latitude: -33.87,
        longitude: 151.21,
        verified: true,
        siteUrl: "https://synthetic-parish.communityhub.one",
        apiUrl: "https://synthetic-parish.communityhub.one",
      },
    ]);
  });

  it("answers 404 for an unknown app and 400 for a missing or malformed one, none cached", async () => {
    const { call } = setup(() => Promise.resolve(null));
    for (const pattern of ["/v1/apps/info", "/v1/apps/communities"]) {
      const unknown = await call(pattern, "?app=no-such-app");
      expect(unknown.status).toBe(404);
      expect(unknown.headers.get("cache-control")).toBe("no-store");
      expect((await call(pattern)).status).toBe(400);
      expect((await call(pattern, "?app=Bad%20Name")).status).toBe(400);
      expect((await call(pattern, "?app=parish-hub-au&near=1,2")).status).toBe(400);
    }
  });

  it("answers 503 with no list and no cache header when a read fails, and logs the class only", async () => {
    class SyntheticFailure extends Error {}
    const { call, logs } = setup(() => Promise.reject(new SyntheticFailure("secret detail")));
    for (const [pattern, query] of [
      ["/v1/apps/info", "?app=parish-hub-au"],
      ["/v1/apps/communities", "?app=parish-hub-au"],
      ["/api/v1/communities", ""],
    ] as const) {
      const response = await call(pattern, query);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).toBe("");
    }
    expect(logs).toHaveLength(3);
    for (const line of logs) {
      expect(line).toEqual({
        message: "app_directory_failed",
        fields: { errorClass: "SyntheticFailure" },
      });
    }
    expect(JSON.stringify(logs)).not.toContain("secret detail");
  });

  it("never logs a query value: the routes write no log line of their own on success", async () => {
    const { call, logs } = setup(() => Promise.resolve(directory([entry()])));
    await call("/v1/apps/communities", "?app=parish-hub-au");
    expect(logs).toEqual([]);
  });
});

describe("the legacy Control Panel array", () => {
  // The names and types come from a live Control Panel response; every value is synthetic. Note
  // `latitude` and `longitude` are strings, `is_verified` is a number and `logo` is null here.
  const FIXTURE = [
    {
      id: ID,
      name: "Synthetic Parish",
      slug: "synthetic-parish",
      type: "Church",
      description: "A synthetic description",
      site_url: "https://synthetic-parish.communityhub.one",
      api_url: "https://synthetic-parish.communityhub.one",
      address: "Synthetic Hill",
      city: "NSW",
      state: "NSW",
      country: "Australia",
      latitude: "-33.87",
      longitude: "151.21",
      is_verified: 1,
      logo: null,
      logo_url: "https://media.example.test/logos/a.png",
      created_at: "2026-12-01T00:00:00.000Z",
      updated_at: "2026-12-02T00:00:00.000Z",
    },
  ];

  it("matches the pinned shape for Parish Hub, with the key's own list", async () => {
    const { call, reads } = setup(() => Promise.resolve(directory([entry()])));
    const response = await call("/api/v1/communities", "?latitude=1&longitude=2");
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    const body: unknown = await response.json();
    expect(legacyCommunitiesResponse.parse(body)).toEqual(FIXTURE);
    expect(body).toEqual(FIXTURE);
    expect(reads).toEqual(["parish-hub-au"]);
  });

  it("is the same set as the new route", async () => {
    const list = [entry(), entry({ id: "6b0a4f76-8d2e-4b52-9f43-0d8d5ec1f0a1", slug: "other" })];
    const { call } = setup(() => Promise.resolve(directory(list)));
    const legacy = (await (await call("/api/v1/communities")).json()) as { id: string }[];
    const current = (await (await call("/v1/apps/communities", "?app=parish-hub-au")).json()) as {
      communities: { id: string }[];
    };
    expect(legacy.map((c) => c.id)).toEqual(current.communities.map((c) => c.id));
  });

  it("never gives a null address or city: street and suburb, or suburb and state", () => {
    const withStreet = toLegacy(entry({ streetAddress: "1 Test St" }));
    expect([withStreet.address, withStreet.city]).toEqual(["1 Test St", "Synthetic Hill"]);
    const without = toLegacy(entry({ streetAddress: null }));
    expect([without.address, without.city]).toEqual(["Synthetic Hill", "NSW"]);
  });

  it("gives is_verified 0 or 1, string coordinates, the type's label and an empty description", () => {
    const row = toLegacy(entry({ verified: false, description: "", logoUrl: null }));
    expect(row.is_verified).toBe(0);
    expect(typeof row.latitude).toBe("string");
    expect(typeof row.longitude).toBe("string");
    expect(row.type).toBe("Church");
    expect(row.description).toBe("");
    expect(row.logo_url).toBeNull();
    expect(row.logo).toBeNull();
  });
});
