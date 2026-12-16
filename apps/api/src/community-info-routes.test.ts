import { COMMUNITY_DENOMINATIONS } from "@community-hub/contracts/community-info";
import { DENOMINATIONS } from "@community-hub/community-info";
import { withRequest } from "@community-hub/kernel";
import { describe, expect, it } from "vitest";

import { communityInfoRoutes, type CommunityInfoRouteDeps } from "./community-info-routes.js";

function deps(over: Partial<CommunityInfoRouteDeps> = {}): CommunityInfoRouteDeps {
  return {
    checkout: (_role, run) => run({} as never),
    kms: {} as CommunityInfoRouteDeps["kms"],
    keyArn: "synthetic",
    now: () => new Date("2026-12-16T00:00:00Z"),
    apiHostname: "au.api.example.test",
    publicBaseUrl: "https://files.example.test",
    log: () => undefined,
    guardLog: () => undefined,
    housekeepingLog: () => undefined,
    ...over,
  };
}

describe("community info routes", () => {
  it("registers get as a read and save as a write, with no ID or slug in a path", () => {
    const routes = communityInfoRoutes(deps());
    expect(routes.map((r) => `${r.method} ${r.pattern} ${r.billing}`).sort()).toEqual([
      "POST /v1/community-info/get read",
      "POST /v1/community-info/save write",
    ]);
    for (const route of routes) {
      expect(route.surface).toBe("tenant");
      expect(route.pattern).not.toMatch(/[:{}]/);
    }
  });

  it("answers 503 when files are not configured, before any session work", async () => {
    const route = communityInfoRoutes(deps()).find((r) => r.pattern.endsWith("/get"))!;
    const response = await withRequest(
      { requestId: "77777777-7777-4777-8777-777777777777" },
      async () =>
        route.handle(
          new Request("http://127.0.0.1/v1/community-info/get", {
            method: "POST",
            headers: {
              "x-community-hub-hostname": "au.api.example.test",
              "content-type": "application/json",
            },
            body: JSON.stringify({ communitySlug: "a" }),
          }),
          { pattern: route.pattern, billing: route.billing },
        ),
    );
    expect(response.status).toBe(503);
  });

  it("keeps the contract's denominations equal to the module's", () => {
    expect([...COMMUNITY_DENOMINATIONS]).toEqual([...DENOMINATIONS]);
  });
});
