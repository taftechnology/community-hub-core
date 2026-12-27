import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthDeps } from "./auth-routes.js";
import { secondFactorRoutes } from "./second-factor-routes.js";

const identity = vi.hoisted(() => ({ enterSetupCode: vi.fn() }));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return { ...actual, enterSetupCode: identity.enterSetupCode };
});

const AUTH_HOSTNAME = "auth.au.example.test";
const SETUP_CODE = "/v1/auth/second-factor/setup-code";

const deps = {
  checkout: (_role: string, run: (sql: unknown) => Promise<unknown>) => run({}),
  kms: {},
  keyArn: "made-up-key",
  now: () => new Date("2026-01-01T00:00:00.000Z"),
  authHostname: AUTH_HOSTNAME,
  log: () => undefined,
} as unknown as AuthDeps;

function postSetupCode(
  options: { hostname?: string; body?: unknown; bearer?: boolean } = {},
): Promise<Response> {
  const route = secondFactorRoutes(deps).find((item) => item.pattern === SETUP_CODE);
  if (route === undefined) {
    throw new Error("set-up code route missing");
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-community-hub-hostname": options.hostname ?? AUTH_HOSTNAME,
  };
  if (options.bearer !== false) {
    headers["authorization"] = "Bearer made-up-token";
  }
  const request = new Request(`https://${AUTH_HOSTNAME}${SETUP_CODE}`, {
    method: "POST",
    headers,
    body: JSON.stringify(options.body ?? { code: "A".repeat(16) }),
  });
  return Promise.resolve(route.handle(request, {} as Parameters<typeof route.handle>[1]));
}

describe("set-up code entry", () => {
  beforeEach(() => {
    identity.enterSetupCode.mockReset();
    identity.enterSetupCode.mockResolvedValue({ outcome: "accepted" });
  });

  it("carries no-store on every answer of /v1/auth/second-factor/setup-code", async () => {
    const items: {
      name: string;
      status: number;
      outcome?: string;
      request?: Parameters<typeof postSetupCode>[0];
    }[] = [
      { name: "success", status: 204 },
      { name: "foreign host", status: 404, request: { hostname: "other.example.test" } },
      { name: "bad body", status: 400, request: { body: {} } },
      { name: "no bearer token", status: 401, request: { bearer: false } },
      { name: "refused", status: 401, outcome: "refused" },
      { name: "limited", status: 429, outcome: "limited" },
      { name: "invalid", status: 400, outcome: "invalid" },
    ];

    const answers: { name: string; status: number; cache: string | null; body: string }[] = [];
    for (const item of items) {
      if (item.outcome !== undefined) {
        identity.enterSetupCode.mockResolvedValueOnce({ outcome: item.outcome });
      }
      const res = await postSetupCode(item.request);
      answers.push({
        name: item.name,
        status: res.status,
        cache: res.headers.get("cache-control"),
        body: await res.text(),
      });
    }

    expect(answers).toEqual(
      items.map(({ name, status }) => ({ name, status, cache: "no-store", body: "" })),
    );
  });

  it("still throws the error that entering the code throws", async () => {
    const failure = new Error("failure");
    identity.enterSetupCode.mockRejectedValueOnce(failure);

    await expect(postSetupCode()).rejects.toBe(failure);
  });
});
