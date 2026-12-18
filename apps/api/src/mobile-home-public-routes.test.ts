import { withRequest } from "@community-hub/kernel";
import { describe, expect, it } from "vitest";

import type { GateRoute } from "./gate.js";
import { PUBLIC_APP_HOME, PUBLIC_APP_HOME_SCREEN } from "./gate.js";
import { CLIENT_IP_HEADER } from "./public-submit-kit.js";
import { mobileHomePublicRoutes, type MobileHomePublicDeps } from "./mobile-home-public-routes.js";

const API = "au.api.example.test";
const COMMUNITY = "11111111-1111-4111-8111-111111111111";

function routes(over: Partial<MobileHomePublicDeps> = {}): Map<string, GateRoute> {
  const deps: MobileHomePublicDeps = {
    checkout: () => Promise.reject(new Error("the database must not be reached")),
    now: () => new Date("2026-12-17T00:00:00Z"),
    apiHostname: API,
    log: () => undefined,
    config: { limiterKey: new Uint8Array(32).fill(7) },
    publicBaseUrl: "https://files.example.test",
    limiter: () => {
      throw new Error("no limiter");
    },
    ...over,
  };
  return new Map(mobileHomePublicRoutes(deps).map((r) => [r.pattern, r]));
}

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://x.test${path}`, {
    headers: { "x-community-hub-hostname": API, [CLIENT_IP_HEADER]: "198.51.100.7", ...headers },
  });
}

async function run(
  map: Map<string, GateRoute>,
  pattern: string,
  request: Request,
): Promise<Response> {
  const route = map.get(pattern);
  if (route === undefined) {
    throw new Error("route missing");
  }
  return withRequest({ requestId: "66666666-6666-4666-8666-666666666666" }, async () =>
    route.handle(request, { billing: route.billing, pattern: route.pattern }),
  );
}

describe("mobile home public routes", () => {
  it("registers exactly the two paths", () => {
    const map = routes();
    expect([...map.keys()]).toEqual([PUBLIC_APP_HOME, PUBLIC_APP_HOME_SCREEN]);
    for (const route of map.values()) {
      expect([route.method, route.surface, route.billing]).toEqual(["GET", "tenant", "exempt"]);
    }
  });

  it("answers a bare 404 for another hostname, before it reads anything", async () => {
    const res = await run(
      routes(),
      PUBLIC_APP_HOME,
      get(`${PUBLIC_APP_HOME}?community=${COMMUNITY}`, {
        "x-community-hub-hostname": "other.test",
      }),
    );
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("");
  });

  it("answers 400 for a missing or malformed community, an extra parameter, or no screen", async () => {
    const map = routes();
    for (const query of ["", "?community=nope", `?community=${COMMUNITY}&x=1`]) {
      expect((await run(map, PUBLIC_APP_HOME, get(`${PUBLIC_APP_HOME}${query}`))).status).toBe(400);
    }
    expect(
      (
        await run(
          map,
          PUBLIC_APP_HOME_SCREEN,
          get(`${PUBLIC_APP_HOME_SCREEN}?community=${COMMUNITY}`),
        )
      ).status,
    ).toBe(400);
  });

  it("answers 503 when the limiter key is missing or the client address is absent", async () => {
    const noKey = routes({ config: { limiterKey: undefined } });
    const a = await run(noKey, PUBLIC_APP_HOME, get(`${PUBLIC_APP_HOME}?community=${COMMUNITY}`));
    expect(a.status).toBe(503);
    expect(await a.json()).toEqual({ error: "unavailable" });
    const noAddress = new Request(`https://x.test${PUBLIC_APP_HOME}?community=${COMMUNITY}`, {
      headers: { "x-community-hub-hostname": API },
    });
    expect((await run(routes(), PUBLIC_APP_HOME, noAddress)).status).toBe(503);
  });

  it("answers 503 before any read when the public base address is empty or not https", async () => {
    for (const publicBaseUrl of ["", "http://files.example.test", "files.example.test"]) {
      let reads = 0;
      const map = routes({
        publicBaseUrl,
        checkout: () => {
          reads += 1;
          return Promise.reject(new Error("the database must not be reached"));
        },
      });
      for (const pattern of [PUBLIC_APP_HOME, PUBLIC_APP_HOME_SCREEN]) {
        const query = pattern === PUBLIC_APP_HOME ? "" : "&screen=events";
        const res = await run(map, pattern, get(`${pattern}?community=${COMMUNITY}${query}`));
        expect(res.status, `${publicBaseUrl} ${pattern}`).toBe(503);
        expect(await res.json()).toEqual({ error: "unavailable" });
      }
      expect(reads, publicBaseUrl).toBe(0);
    }
  });

  it("answers 503 when the database fails, never an empty home", async () => {
    const res = await run(
      routes(),
      PUBLIC_APP_HOME,
      get(`${PUBLIC_APP_HOME}?community=${COMMUNITY}`),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
