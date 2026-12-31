import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "@community-hub/observability";
import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import {
  createGate,
  RoutesRejected,
  assertRoutes,
  matchRoute,
  PUBLIC_CHECKOUT_READ,
  PUBLIC_GIVING_APP_CANCELLED,
  PUBLIC_GIVING_APP_DONE,
  type GateRoute,
  type Surface,
  type BillingMarking,
  type RouteContext,
  APP_DIRECTORY_COMMUNITIES,
  APP_DIRECTORY_INFO,
  APP_DIRECTORY_LEGACY,
  WEBSITE_PATHS,
  MEMBER_ACCOUNT_DELETE,
  MEMBER_AUTH_START,
  MEMBER_AUTH_VERIFY,
  MEMBER_REGISTER,
  PUBLIC_EVENT_RSVP,
  PUBLIC_FORMS_SCHEMA,
  PUBLIC_FORMS_SUBMIT,
  PUBLIC_FORMS_UPLOAD,
  PUBLIC_MEMBERSHIPS_JOIN,
  PUBLIC_SHOP_CHECKOUT,
} from "./gate.js";
import { readServiceEnv } from "./env.js";
import { productionRoutes } from "./index.js";

const HOSTS = {
  api: "au.api.example.test",
  auth: "auth.au.example.test",
  webhooks: "webhooks.au.example.test",
  ops: "ops.au.example.test",
};

type Line = Record<string, unknown>;

function routes(spies: {
  health: Mock<(request: Request) => void>;
  ops: Mock<(request: Request) => void>;
  tenant: Mock<(request: Request) => void>;
}): GateRoute[] {
  return [
    {
      method: "GET",
      pattern: "/health",
      surface: "all",
      billing: "exempt",
      handle: (request) => {
        spies.health(request);
        return Response.json({ ok: true });
      },
    },
    {
      method: "GET",
      pattern: "/ops-only",
      surface: "ops",
      billing: "exempt",
      handle: (request) => {
        spies.ops(request);
        return new Response(null, { status: 204 });
      },
    },
    {
      method: "GET",
      pattern: "/tenant-only",
      surface: "tenant",
      billing: "read",
      handle: (request) => {
        spies.tenant(request);
        return new Response(null, { status: 204 });
      },
    },
  ];
}

describe("createGate", () => {
  function setup() {
    const lines: Line[] = [];
    const spies: {
      health: Mock<(request: Request) => void>;
      ops: Mock<(request: Request) => void>;
      tenant: Mock<(request: Request) => void>;
    } = {
      health: vi.fn(),
      ops: vi.fn(),
      tenant: vi.fn(),
    };
    const gate = createGate({
      hostnames: HOSTS,
      routes: routes(spies),
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });
    return { gate, lines, spies };
  }

  async function call(
    gate: ReturnType<typeof setup>["gate"],
    remote: string,
    header: string | undefined,
    method: string,
    path: string,
    extra?: Record<string, string>,
  ): Promise<Response> {
    const headers = new Headers(extra);
    if (header !== undefined) {
      headers.set("x-community-hub-hostname", header);
    }
    return gate({
      request: new Request(`https://api.test${path}`, { method, headers }),
      remoteAddress: remote,
    });
  }

  it.each([
    ["10.0.0.8", undefined, "GET", "/health", 404, "missing_hostname_header", "/health", false],
    ["127.0.0.1", undefined, "GET", "/health", 200, undefined, "/health", true],
    ["::1", undefined, "GET", "/health", 200, undefined, "/health", true],
    ["::ffff:127.0.0.1", undefined, "GET", "/health", 200, undefined, "/health", true],
    ["10.0.0.8", "OPS.AU.EXAMPLE.TEST", "GET", "/health", 200, undefined, "/health", true],
    ["10.0.0.8", "evil.example", "GET", "/health", 404, "unknown_hostname", "/health", false],
    [
      "10.0.0.8",
      "au.api.example.test",
      "GET",
      "/ops-only",
      404,
      "ops_route_on_other_hostname",
      "/ops-only",
      false,
    ],
    [
      "10.0.0.8",
      "ops.au.example.test",
      "GET",
      "/tenant-only",
      404,
      "other_route_on_ops_hostname",
      "/tenant-only",
      false,
    ],
    ["10.0.0.8", "ops.au.example.test", "GET", "/missing", 404, undefined, "unmatched", true],
    ["10.0.0.8", "auth.au.example.test", "GET", "/missing", 404, undefined, "unmatched", true],
  ] as const)(
    "%s %s %s %s",
    async (remote, header, method, path, status, reason, loggedPath, kernel) => {
      const { gate, lines, spies } = setup();
      const response = await call(gate, remote, header, method, path);
      expect(response.status).toBe(status);
      expect(lines).toHaveLength(1);
      expect(lines[0]?.path).toBe(loggedPath);
      expect(lines[0]?.reason).toBe(reason);
      if (kernel) {
        expect(lines[0]?.requestId).toEqual(expect.any(String));
      } else {
        expect(lines[0]?.requestId).toBeUndefined();
        expect(lines[0]?.duration).toBeUndefined();
        expect(spies.health).not.toHaveBeenCalled();
        expect(spies.ops).not.toHaveBeenCalled();
        expect(spies.tenant).not.toHaveBeenCalled();
      }
      if (reason === "ops_route_on_other_hostname" || reason === "other_route_on_ops_hostname") {
        expect(lines[0]?.hostname).toBe(header);
      }
      if (reason === "unknown_hostname") {
        expect(lines[0]?.hostname).toBeUndefined();
      }
    },
  );

  it("pin 128: a 404 the gate answers carries no-store, for an unknown route under /v1/people/minors/, an unknown hostname and a missing hostname header (checkpoint 2, L2)", async () => {
    // Every View answer carries no-store, errors included (spec, View errors). The gate answers
    // before a View route can, so its empty 404s carry the header too.
    const { gate } = setup();
    const refused: Array<[string, string | undefined, string, string]> = [
      // An unknown route under the View prefix, on a host the gate knows (the kernel's handler).
      ["POST", HOSTS.api, "/v1/people/minors/no-such-view", "unknown route"],
      // The View paths, on a hostname the gate does not know and with none at all.
      ["POST", "evil.example", "/v1/people/minors/view", "unknown hostname"],
      ["POST", undefined, "/v1/people/minors/life-events/view", "missing hostname header"],
      // A tenant route reached on the ops hostname, which the gate refuses before the route.
      ["GET", HOSTS.ops, "/tenant-only", "tenant route on the ops hostname"],
    ];
    for (const [method, header, path, why] of refused) {
      const response = await call(gate, "10.0.0.8", header, method, path);
      expect(response.status, why).toBe(404);
      expect(response.headers.get("cache-control"), why).toBe("no-store");
      expect(await response.text(), why).toBe("");
    }
    // The ops wrap keeps the header it was given.
    const ops = await call(gate, "10.0.0.8", HOSTS.ops, "POST", "/v1/people/minors/view");
    expect(ops.status).toBe(404);
    expect(ops.headers.get("cache-control")).toBe("no-store");
    expect(ops.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("a View route that throws answers 500 with no-store through the gate and the kernel (checkpoint 2, L2)", async () => {
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "POST",
          pattern: "/v1/people/minors/view",
          surface: "tenant",
          billing: "read",
          handle: () => {
            throw new Error("marker-view-7d2a");
          },
        },
      ],
      info: () => undefined,
    });
    const response = await call(gate, "10.0.0.8", HOSTS.api, "POST", "/v1/people/minors/view");
    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
  });

  it("logs a gateway request id on a known-host refusal and omits an unknown hostname", async () => {
    const { gate, lines } = setup();
    const refused = await call(gate, "10.0.0.8", "au.api.example.test", "GET", "/ops-only", {
      "x-community-hub-request-id": "gateway-id_1",
    });
    expect(refused.status).toBe(404);
    expect(lines[0]?.gatewayRequestId).toBe("gateway-id_1");
    expect(lines[0]?.hostname).toBe("au.api.example.test");
    expect(lines[0]?.requestId).toBeUndefined();
    expect(lines[0]?.duration).toBeUndefined();

    const unknown = await call(gate, "10.0.0.8", "evil.example", "GET", "/health", {
      "x-community-hub-request-id": "gateway-id_1",
    });
    expect(unknown.status).toBe(404);
    expect(lines[1]?.reason).toBe("unknown_hostname");
    expect(lines[1]?.hostname).toBeUndefined();
    expect(lines[1]?.gatewayRequestId).toBe("gateway-id_1");
  });

  it("omits the client IP from served, refused, and unmatched lines", async () => {
    const { gate, lines } = setup();
    const extra = { "x-community-hub-client-ip": "203.0.113.9" };
    await call(gate, "127.0.0.1", undefined, "GET", "/health", extra);
    await call(gate, "10.0.0.8", undefined, "GET", "/health", extra);
    await call(gate, "10.0.0.8", "au.api.example.test", "GET", "/missing", extra);
    expect(JSON.stringify(lines)).not.toContain("203.0.113.9");
  });

  it("answers OPTIONS on the api and auth hostnames and leaves POST alone", async () => {
    const lines: Line[] = [];
    const role = vi.fn(() => new Response("granted", { status: 200 }));
    const signIn = vi.fn(() => new Response(null, { status: 204 }));
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "POST",
          pattern: "/v1/access/grants",
          surface: "tenant",
          billing: "write",
          handle: () => {
            role();
            return new Response("granted", { status: 200 });
          },
        },
        {
          method: "POST",
          pattern: "/v1/auth/email-otp/start",
          surface: "tenant",
          billing: "exempt",
          handle: () => {
            signIn();
            return new Response(null, { status: 204 });
          },
        },
      ],
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });

    const roleOptions = await call(
      gate,
      "10.0.0.8",
      "au.api.example.test",
      "OPTIONS",
      "/v1/access/grants",
    );
    expect(roleOptions.status).toBe(204);
    expect(await roleOptions.text()).toBe("");
    expect(roleOptions.headers.get("access-control-allow-origin")).toBeNull();
    expect(roleOptions.headers.get("access-control-allow-methods")).toBeNull();
    expect(roleOptions.headers.get("access-control-allow-headers")).toBeNull();
    expect(roleOptions.headers.get("access-control-allow-credentials")).toBeNull();
    expect(role).not.toHaveBeenCalled();

    const signInOptions = await call(
      gate,
      "10.0.0.8",
      "auth.au.example.test",
      "OPTIONS",
      "/v1/auth/email-otp/start",
    );
    expect(signInOptions.status).toBe(204);
    expect(await signInOptions.text()).toBe("");
    expect(signIn).not.toHaveBeenCalled();

    const unknown = await call(gate, "10.0.0.8", "evil.example", "OPTIONS", "/v1/access/grants");
    expect(unknown.status).toBe(404);
    expect(lines.some((line) => line.reason === "unknown_hostname")).toBe(true);

    const rolePost = await call(
      gate,
      "10.0.0.8",
      "au.api.example.test",
      "POST",
      "/v1/access/grants",
    );
    expect(rolePost.status).toBe(200);
    expect(await rolePost.text()).toBe("granted");
    expect(role).toHaveBeenCalledOnce();

    const signInPost = await call(
      gate,
      "10.0.0.8",
      "auth.au.example.test",
      "POST",
      "/v1/auth/email-otp/start",
    );
    expect(signInPost.status).toBe(204);
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("logs unmatched for OPTIONS and omits an id in the path", async () => {
    const { gate, lines } = setup();
    const id = "00000000-0000-7000-8000-000000000001";
    const response = await call(
      gate,
      "10.0.0.8",
      "au.api.example.test",
      "OPTIONS",
      `/v1/people/${id}/notes`,
    );
    expect(response.status).toBe(204);
    const line = lines.find((entry) => entry.method === "OPTIONS");
    expect(line?.path).toBe("unmatched");
    expect(JSON.stringify(lines)).not.toContain(id);
  });

  it("does not answer OPTIONS on the ops or webhooks hostnames", async () => {
    const { gate } = setup();
    const ops = await call(gate, "10.0.0.8", "ops.au.example.test", "OPTIONS", "/v1/access/grants");
    const webhooks = await call(
      gate,
      "10.0.0.8",
      "webhooks.au.example.test",
      "OPTIONS",
      "/v1/access/grants",
    );
    expect(ops.status).not.toBe(204);
    expect(webhooks.status).not.toBe(204);
  });

  it("does not read a 1 MiB refused body", async () => {
    const { gate, lines } = setup();
    let reads = 0;
    const marker = "body-marker-not-in-logs";
    const body = new ReadableStream({
      pull(controller) {
        reads += 1;
        controller.enqueue(new TextEncoder().encode(marker.repeat(20_000)));
        controller.close();
      },
    });
    const request = new Request("https://api.test/health", {
      method: "POST",
      body,
      duplex: "half",
      headers: { "x-community-hub-client-ip": "203.0.113.9" },
    });
    const response = await gate({ request, remoteAddress: "10.0.0.8" });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(reads).toBe(0);
    expect(JSON.stringify(lines)).not.toContain(marker);
  });

  it("refuses to build when a route has no billing or an unknown billing marking", () => {
    const handle = () => new Response(null, { status: 204 });
    expect(() =>
      createGate({
        hostnames: HOSTS,
        routes: [
          {
            method: "GET",
            pattern: "/health",
            surface: "all",
            handle,
          } as unknown as GateRoute,
        ],
        info: () => undefined,
      }),
    ).toThrow(RoutesRejected);
    expect(() =>
      createGate({
        hostnames: HOSTS,
        routes: [
          {
            method: "GET",
            pattern: "/ops-only",
            surface: "ops",
            handle,
          } as unknown as GateRoute,
        ],
        info: () => undefined,
      }),
    ).toThrow(RoutesRejected);
    expect(() =>
      createGate({
        hostnames: HOSTS,
        routes: [
          {
            method: "POST",
            pattern: "/v1/x",
            surface: "tenant",
            handle,
          } as unknown as GateRoute,
        ],
        info: () => undefined,
      }),
    ).toThrow(RoutesRejected);
    expect(() =>
      createGate({
        hostnames: HOSTS,
        routes: [
          {
            method: "GET",
            pattern: "/health",
            surface: "all",
            billing: "maybe" as unknown as BillingMarking,
            handle,
          },
        ],
        info: () => undefined,
      }),
    ).toThrow(RoutesRejected);
  });

  it("passes route context with billing and pattern to handle", async () => {
    let healthContext: RouteContext | undefined;
    let writeContext: RouteContext | undefined;
    let readContext: RouteContext | undefined;
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "GET",
          pattern: "/health",
          surface: "all",
          billing: "exempt",
          handle: (_request, context) => {
            healthContext = context;
            return Response.json({ ok: true });
          },
        },
        {
          method: "POST",
          pattern: "/v1/access/grants",
          surface: "tenant",
          billing: "write",
          handle: (_request, context) => {
            writeContext = context;
            return Response.json({ ok: true });
          },
        },
        {
          method: "POST",
          pattern: "/v1/access/grants/list",
          surface: "tenant",
          billing: "read",
          handle: (_request, context) => {
            readContext = context;
            return Response.json({ ok: true });
          },
        },
      ],
      info: () => undefined,
    });

    const healthResponse = await gate({
      request: new Request("https://au.api.example.test/health", {
        headers: { "x-community-hub-hostname": HOSTS.api },
      }),
      remoteAddress: "10.0.0.8",
    });
    expect(healthResponse.status).toBe(200);
    expect(healthContext).toEqual({
      billing: "exempt",
      pattern: "/health",
    });

    const writeResponse = await gate({
      request: new Request("https://au.api.example.test/v1/access/grants", {
        method: "POST",
        headers: { "x-community-hub-hostname": HOSTS.api },
      }),
      remoteAddress: "10.0.0.8",
    });
    expect(writeResponse.status).toBe(200);
    expect(writeContext).toEqual({
      billing: "write",
      pattern: "/v1/access/grants",
    });

    const readResponse = await gate({
      request: new Request("https://au.api.example.test/v1/access/grants/list", {
        method: "POST",
        headers: { "x-community-hub-hostname": HOSTS.api },
      }),
      remoteAddress: "10.0.0.8",
    });
    expect(readResponse.status).toBe(200);
    expect(readContext).toEqual({
      billing: "read",
      pattern: "/v1/access/grants/list",
    });
  });

  it("static routes answer only on the ops host", async () => {
    const lines: Line[] = [];
    const handle = vi.fn(() => new Response("asset-content", { status: 200 }));
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "GET",
          pattern: "/assets/app-1a2b.js",
          surface: "ops",
          billing: "exempt",
          static: true,
          handle,
        },
      ],
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });

    const apiResponse = await call(gate, "10.0.0.8", HOSTS.api, "GET", "/assets/app-1a2b.js");
    expect(apiResponse.status).toBe(404);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.path).toBe("/assets/app-1a2b.js");
    expect(lines[0]?.reason).toBe("ops_route_on_other_hostname");
    expect(lines[0]?.hostname).toBe(HOSTS.api);
    expect(handle).not.toHaveBeenCalled();

    const opsResponse = await call(gate, "10.0.0.8", HOSTS.ops, "GET", "/assets/app-1a2b.js");
    expect(opsResponse.status).toBe(200);
    expect(await opsResponse.text()).toBe("asset-content");
    expect(handle).toHaveBeenCalledOnce();
  });

  it("adds the ops-host headers to every ops-host response", async () => {
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "GET",
          pattern: "/health",
          surface: "all",
          billing: "exempt",
          handle: () => Response.json({ ok: true }),
        },
        {
          method: "GET",
          pattern: "/v1/ops/test",
          surface: "ops",
          billing: "exempt",
          handle: () => new Response("ops-ok", { status: 200 }),
        },
        {
          method: "GET",
          pattern: "/v1/tenant/test",
          surface: "tenant",
          billing: "read",
          handle: () => new Response("tenant-ok", { status: 200 }),
        },
      ],
      info: () => undefined,
    });

    const ops404 = await call(gate, "10.0.0.8", HOSTS.ops, "GET", "/unknown");
    expect(ops404.status).toBe(404);
    expect(ops404.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ops404.headers.get("referrer-policy")).toBe("same-origin");
    expect(ops404.headers.get("strict-transport-security")).toBe("max-age=31536000");

    const ops200 = await call(gate, "10.0.0.8", HOSTS.ops, "GET", "/v1/ops/test");
    expect(ops200.status).toBe(200);
    expect(ops200.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ops200.headers.get("referrer-policy")).toBe("same-origin");
    expect(ops200.headers.get("strict-transport-security")).toBe("max-age=31536000");

    const opsHealth = await call(gate, "10.0.0.8", HOSTS.ops, "GET", "/health");
    expect(opsHealth.status).toBe(200);
    expect(opsHealth.headers.get("x-content-type-options")).toBe("nosniff");
    expect(opsHealth.headers.get("referrer-policy")).toBe("same-origin");
    expect(opsHealth.headers.get("strict-transport-security")).toBe("max-age=31536000");

    const api404 = await call(gate, "10.0.0.8", HOSTS.api, "GET", "/unknown");
    expect(api404.status).toBe(404);
    expect(api404.headers.get("x-content-type-options")).toBeNull();
    expect(api404.headers.get("referrer-policy")).toBeNull();
    expect(api404.headers.get("strict-transport-security")).toBeNull();

    const api200 = await call(gate, "10.0.0.8", HOSTS.api, "GET", "/v1/tenant/test");
    expect(api200.status).toBe(200);
    expect(api200.headers.get("x-content-type-options")).toBeNull();
    expect(api200.headers.get("referrer-policy")).toBeNull();
    expect(api200.headers.get("strict-transport-security")).toBeNull();

    const apiHealth = await call(gate, "10.0.0.8", HOSTS.api, "GET", "/health");
    expect(apiHealth.status).toBe(200);
    expect(apiHealth.headers.get("x-content-type-options")).toBeNull();
    expect(apiHealth.headers.get("referrer-policy")).toBeNull();
    expect(apiHealth.headers.get("strict-transport-security")).toBeNull();
  });

  it("keeps multiple set-cookie values after the gate's wrap on the ops host", async () => {
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "GET",
          pattern: "/v1/ops/cookies",
          surface: "ops",
          billing: "exempt",
          handle: () => {
            const response = new Response(null, { status: 200 });
            response.headers.append(
              "set-cookie",
              "__Host-ops_at=token1; Secure; HttpOnly; SameSite=Strict; Path=/",
            );
            response.headers.append(
              "set-cookie",
              "__Host-ops_rt=token2; Secure; HttpOnly; SameSite=Strict; Path=/",
            );
            return response;
          },
        },
      ],
      info: () => undefined,
    });

    const response = await call(gate, "10.0.0.8", HOSTS.ops, "GET", "/v1/ops/cookies");
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([
      "__Host-ops_at=token1; Secure; HttpOnly; SameSite=Strict; Path=/",
      "__Host-ops_rt=token2; Secure; HttpOnly; SameSite=Strict; Path=/",
    ]);
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("createGate when a route throws", () => {
  it("writes one request line with the error class and code and none of the error text", async () => {
    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const marker = "marker-secret-7c1e ada@example.test select * from people";
    const gate = createGate({
      hostnames: HOSTS,
      routes: [
        {
          method: "GET",
          pattern: "/boom",
          surface: "tenant",
          billing: "exempt",
          handle: () => {
            throw Object.assign(new Error(marker), {
              name: "PostgresError",
              code: "42P01",
              detail: marker,
              query: marker,
            });
          },
        },
      ],
      info: (message, fields) => {
        logger.info(message, fields);
      },
    });

    const response = await gate({
      request: new Request("http://127.0.0.1/boom", {
        headers: { "x-community-hub-hostname": HOSTS.api },
      }),
      remoteAddress: "10.0.0.1",
    });

    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
    expect(line).toMatchObject({
      message: "request",
      method: "GET",
      path: "/boom",
      status: 500,
      errorClass: "PostgresError",
      errorCode: "42P01",
    });
    expect(written[0]).not.toContain("marker-secret-7c1e");
    expect(written[0]).not.toContain("ada@example.test");
    expect(written[0]).not.toContain("select *");
    expect(logger.getDroppedFieldCount()).toBe(0);
  });
});

describe("assertRoutes", () => {
  it("rejects all on any route other than GET /health and a duplicate method and pattern", () => {
    const handle = () => new Response(null, { status: 204 });
    expect(() =>
      assertRoutes([
        { method: "GET", pattern: "/other", surface: "all", billing: "exempt", handle },
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        { method: "GET", pattern: "/health", surface: "all", billing: "exempt", handle },
        { method: "GET", pattern: "/health", surface: "all", billing: "exempt", handle },
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "GET",
          pattern: "/health",
          surface: undefined as unknown as Surface,
          billing: "exempt",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
  });

  it("allows the broadcast body size on POST /v1/broadcasts/create alone", () => {
    const handle = () => new Response(null, { status: 204 });
    const route = (pattern: string, surface: Surface = "tenant"): GateRoute => ({
      method: "POST",
      pattern,
      surface,
      billing: "write",
      largeBody: "broadcast",
      handle,
    });
    expect(() => assertRoutes([route("/v1/broadcasts/create")])).not.toThrow();
    for (const wrong of [
      route("/v1/broadcasts/delete"),
      route("/v1/broadcasts/list"),
      route("/v1/broadcasts/create", "ops"),
      route("/v1/engagement/notices/create"),
    ]) {
      expect(() => assertRoutes([wrong]), `${wrong.surface} ${wrong.pattern}`).toThrow(
        RoutesRejected,
      );
    }
  });

  it("rejects largeBody on any route other than POST /v1/stripe/webhook", () => {
    const handle = () => new Response(null, { status: 204 });
    expect(() =>
      assertRoutes([
        {
          method: "GET",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/other",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "invalid" as unknown as "webhooks",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle,
        },
      ]),
    ).not.toThrow();
  });

  it('accepts largeBody: "website-template" only on POST start, piece and update, on the ops surface', () => {
    const handle = () => new Response(null, { status: 204 });
    const register = (method: "GET" | "POST", name: string, surface: "ops" | "tenant") =>
      assertRoutes([
        {
          method,
          pattern: `/v1/ops/website-templates/${name}`,
          surface,
          billing: "exempt",
          largeBody: "website-template",
          handle,
        },
      ]);
    expect(() => register("POST", "start", "ops")).not.toThrow();
    expect(() => register("POST", "piece", "ops")).not.toThrow();
    expect(() => register("POST", "update", "ops")).not.toThrow();
    expect(() => register("POST", "finish", "ops")).toThrow(RoutesRejected);
    expect(() => register("GET", "piece", "ops")).toThrow(RoutesRejected);
    expect(() => register("POST", "piece", "tenant")).toThrow(RoutesRejected);
  });

  describe("public form preflight", () => {
    function formsGate() {
      const handle = vi.fn(() => new Response("handled"));
      const gate = createGate({
        hostnames: HOSTS,
        routes: [
          {
            method: "POST",
            pattern: PUBLIC_FORMS_SUBMIT,
            surface: "tenant",
            billing: "exempt",
            largeBody: "forms",
            handle,
          },
          {
            method: "GET",
            pattern: PUBLIC_FORMS_SCHEMA,
            surface: "tenant",
            billing: "exempt",
            handle,
          },
          {
            method: "POST",
            pattern: PUBLIC_EVENT_RSVP,
            surface: "tenant",
            billing: "exempt",
            handle,
          },
          {
            method: "POST",
            pattern: "/v1/access/grants",
            surface: "tenant",
            billing: "write",
            handle,
          },
        ],
        info: () => undefined,
      });
      return { gate, handle };
    }

    function preflight(
      gate: ReturnType<typeof formsGate>["gate"],
      host: string,
      path: string,
      origin?: string,
    ) {
      const headers = new Headers({ "x-community-hub-hostname": host });
      if (origin !== undefined) {
        headers.set("origin", origin);
      }
      return gate({
        request: new Request(`https://api.test${path}`, { method: "OPTIONS", headers }),
        remoteAddress: "10.0.0.8",
      });
    }

    it("pin 38: answers the two public paths on the api hostname with the echoed origin and no credentials", async () => {
      const { gate, handle } = formsGate();
      for (const path of [
        PUBLIC_FORMS_SCHEMA,
        PUBLIC_FORMS_SUBMIT,
        PUBLIC_MEMBERSHIPS_JOIN,
        PUBLIC_SHOP_CHECKOUT,
      ]) {
        const response = await preflight(gate, HOSTS.api, path, "https://parish.example.org");
        expect(response.status).toBe(204);
        expect(await response.text()).toBe("");
        expect(response.headers.get("access-control-allow-origin")).toBe(
          "https://parish.example.org",
        );
        expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
        expect(response.headers.get("access-control-allow-headers")).toBe("content-type");
        expect(response.headers.get("access-control-max-age")).toBe("600");
        expect(response.headers.get("vary")).toBe("origin");
        expect(response.headers.get("access-control-allow-credentials")).toBeNull();
      }
      expect(handle).not.toHaveBeenCalled();
    });

    it("pin 34: answers the public event RSVP path, and only that exact path, with the same CORS headers", async () => {
      const { gate, handle } = formsGate();
      const response = await preflight(
        gate,
        HOSTS.api,
        PUBLIC_EVENT_RSVP,
        "https://parish.example.org",
      );
      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://parish.example.org",
      );
      expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(response.headers.get("access-control-allow-headers")).toBe("content-type");
      expect(response.headers.get("access-control-max-age")).toBe("600");
      expect(response.headers.get("vary")).toBe("origin");
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
      // Neighbours of the path, and the auth hostname, keep the bare 204.
      const near: Array<[string, string]> = [
        [HOSTS.api, "/v1/public/events/rsvps/"],
        [HOSTS.api, "/v1/public/events"],
        [HOSTS.api, "/v1/public/events/rsvp"],
        [HOSTS.auth, PUBLIC_EVENT_RSVP],
      ];
      for (const [host, path] of near) {
        const other = await preflight(gate, host, path, "https://parish.example.org");
        expect(other.status, path).toBe(204);
        expect([...other.headers.keys()].filter((key) => key.startsWith("access-control"))).toEqual(
          [],
        );
      }
      expect(handle).not.toHaveBeenCalled();
    });

    it("FU-27 answers the upload path with the same CORS headers, and no other new path", async () => {
      const { gate, handle } = formsGate();
      const response = await preflight(
        gate,
        HOSTS.api,
        PUBLIC_FORMS_UPLOAD,
        "https://parish.example.org",
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe(
        "https://parish.example.org",
      );
      expect(response.headers.get("access-control-allow-methods")).toBe("GET, POST, OPTIONS");
      expect(response.headers.get("vary")).toBe("origin");
      expect(response.headers.get("access-control-allow-credentials")).toBeNull();
      const other = await preflight(
        gate,
        HOSTS.api,
        "/v1/public/forms/uploads/other",
        "https://parish.example.org",
      );
      expect(other.headers.get("access-control-allow-origin")).toBeNull();
      expect(handle).not.toHaveBeenCalled();
    });

    it("pin 38: a preflight with no Origin carries no allow-origin", async () => {
      const { gate } = formsGate();
      const response = await preflight(gate, HOSTS.api, PUBLIC_FORMS_SUBMIT);
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    });

    it("pin 38: every other path, and the auth hostname, keeps the bare 204", async () => {
      const { gate } = formsGate();
      const others: Array<[string, string]> = [
        [HOSTS.api, "/v1/access/grants"],
        [HOSTS.api, "/v1/public/forms/other"],
        [HOSTS.api, "/v1/public/memberships/plans"],
        [HOSTS.api, "/v1/public/giving/checkouts"],
        [HOSTS.auth, PUBLIC_FORMS_SUBMIT],
      ];
      for (const [host, path] of others) {
        const response = await preflight(gate, host, path, "https://parish.example.org");
        expect(response.status, path).toBe(204);
        expect(
          [...response.headers.keys()].filter((key) => key.startsWith("access-control")),
        ).toEqual([]);
        expect(response.headers.get("vary")).toBeNull();
      }
    });
  });

  it('accepts largeBody: "forms" on the public joining POST, whose notes outgrow the default', () => {
    const handle = () => new Response(null, { status: 204 });
    const join = {
      method: "POST",
      pattern: PUBLIC_MEMBERSHIPS_JOIN,
      surface: "tenant",
      billing: "exempt",
      largeBody: "forms",
      handle,
    } as const;
    expect(() => assertRoutes([join])).not.toThrow();
    expect(() => assertRoutes([{ ...join, method: "GET" }])).toThrow(RoutesRejected);
  });

  it('accepts largeBody: "forms" only on POST of the public submit path and the two staff save paths', () => {
    const handle = () => new Response(null, { status: 204 });
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: PUBLIC_FORMS_SUBMIT,
          surface: "tenant",
          billing: "exempt",
          largeBody: "forms",
          handle,
        },
      ]),
    ).not.toThrow();
    for (const pattern of ["/v1/forms/create", "/v1/forms/save-draft"]) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern,
            surface: "tenant",
            billing: "write",
            largeBody: "forms",
            handle,
          },
        ]),
      ).not.toThrow();
      // Never on the ops surface.
      expect(() =>
        assertRoutes([
          { method: "POST", pattern, surface: "ops", billing: "write", largeBody: "forms", handle },
        ]),
      ).toThrow(RoutesRejected);
    }
    for (const [method, pattern] of [
      ["GET", PUBLIC_FORMS_SUBMIT],
      ["POST", PUBLIC_FORMS_SCHEMA],
      ["POST", "/v1/forms/publish"],
      ["POST", "/v1/forms/list"],
      ["POST", "/v1/giving/campaigns/create"],
    ] as const) {
      expect(() =>
        assertRoutes([
          { method, pattern, surface: "tenant", billing: "exempt", largeBody: "forms", handle },
        ]),
      ).toThrow(RoutesRejected);
    }
  });

  it('accepts largeBody: "giving" only on POST create and update of /v1/giving/campaigns, on the tenant surface', () => {
    const handle = () => new Response(null, { status: 204 });
    for (const pattern of ["/v1/giving/campaigns/create", "/v1/giving/campaigns/update"]) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern,
            surface: "tenant",
            billing: "write",
            largeBody: "giving",
            handle,
          },
        ]),
      ).not.toThrow();
    }
    for (const [method, pattern, surface] of [
      ["GET", "/v1/giving/campaigns/create", "tenant"],
      ["POST", "/v1/giving/campaigns/list", "tenant"],
      ["POST", "/v1/giving/campaigns/delete", "tenant"],
      ["POST", "/v1/giving/campaigns/create", "ops"],
      ["POST", "/v1/engagement/notices/create", "tenant"],
    ] as const) {
      // The notices route is valid for its own kind only.
      expect(() =>
        assertRoutes([{ method, pattern, surface, billing: "write", largeBody: "giving", handle }]),
      ).toThrow(RoutesRejected);
    }
  });

  it('accepts largeBody: "content" only on POST /v1/engagement/service-times/save, and "bulletin" only on the bulletins save', () => {
    const handle = () => new Response(null, { status: 204 });
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/engagement/bulletins/save",
          surface: "tenant",
          billing: "write",
          largeBody: "bulletin",
          handle,
        },
      ]),
    ).not.toThrow();
    for (const [pattern, largeBody] of [
      ["/v1/engagement/bulletins/save", "content"],
      ["/v1/engagement/service-times/save", "bulletin"],
      ["/v1/engagement/bulletins/list", "bulletin"],
    ] as const) {
      expect(() =>
        assertRoutes([
          { method: "POST", pattern, surface: "tenant", billing: "write", largeBody, handle },
        ]),
      ).toThrow(RoutesRejected);
    }
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/engagement/service-times/save",
          surface: "tenant",
          billing: "write",
          largeBody: "content",
          handle,
        },
      ]),
    ).not.toThrow();

    expect(() =>
      assertRoutes([
        {
          method: "GET",
          pattern: "/v1/engagement/service-times/save",
          surface: "tenant",
          billing: "read",
          largeBody: "content",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);

    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/other",
          surface: "tenant",
          billing: "write",
          largeBody: "content",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);

    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "content",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
  });

  it('pin 76: accepts largeBody: "support" only on POST create and reply of /v1/support/requests', () => {
    const handle = () => new Response(null, { status: 204 });
    for (const pattern of ["/v1/support/requests/create", "/v1/support/requests/reply"]) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern,
            surface: "tenant",
            billing: "write",
            largeBody: "support",
            handle,
          },
        ]),
      ).not.toThrow();
    }
    for (const [method, pattern, largeBody] of [
      ["POST", "/v1/support/requests/list", "support"],
      ["POST", "/v1/support/requests/get", "support"],
      ["POST", "/v1/support/requests/close", "support"],
      ["GET", "/v1/support/requests/create", "support"],
      ["POST", "/v1/engagement/service-times/save", "support"],
      ["POST", "/v1/engagement/bulletins/save", "support"],
      ["POST", "/v1/stripe/webhook", "support"],
      ["POST", "/v1/support/requests/create", "content"],
      ["POST", "/v1/support/requests/create", "bulletin"],
      ["POST", "/v1/support/requests/reply", "webhooks"],
    ] as const) {
      expect(() =>
        assertRoutes([{ method, pattern, surface: "tenant", billing: "write", largeBody, handle }]),
      ).toThrow(RoutesRejected);
    }
  });

  it('pin 77: accepts largeBody: "support" on the ops support answer, on the ops surface only', () => {
    const handle = () => new Response(null, { status: 204 });
    const answer = "/v1/ops/support/requests/answer";
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: answer,
          surface: "ops",
          billing: "exempt",
          largeBody: "support",
          handle,
        },
      ]),
    ).not.toThrow();
    for (const surface of ["tenant", "all"] as const) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern: answer,
            surface,
            billing: "exempt",
            largeBody: "support",
            handle,
          },
        ]),
      ).toThrow(RoutesRejected);
    }
    for (const pattern of [
      "/v1/ops/support/requests/list",
      "/v1/ops/support/requests/open",
      "/v1/ops/support/requests/close",
      "/v1/ops/support/requests/remove-text",
    ]) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern,
            surface: "ops",
            billing: "exempt",
            largeBody: "support",
            handle,
          },
        ]),
      ).toThrow(RoutesRejected);
    }
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: answer,
          surface: "ops",
          billing: "exempt",
          largeBody: "notice",
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
  });

  it('pin 74: accepts largeBody: "notice" only on POST create and update of /v1/engagement/notices', () => {
    const handle = () => new Response(null, { status: 204 });
    for (const pattern of ["/v1/engagement/notices/create", "/v1/engagement/notices/update"]) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern,
            surface: "tenant",
            billing: "write",
            largeBody: "notice",
            handle,
          },
        ]),
      ).not.toThrow();
    }
    for (const [method, pattern, largeBody] of [
      ["POST", "/v1/engagement/notices/list", "notice"],
      ["POST", "/v1/engagement/notices/get", "notice"],
      ["POST", "/v1/engagement/notices/view", "notice"],
      ["POST", "/v1/engagement/notices/export", "notice"],
      ["POST", "/v1/engagement/notices/duplicate", "notice"],
      ["POST", "/v1/engagement/notices/delete", "notice"],
      ["POST", "/v1/engagement/notices/approve", "notice"],
      ["POST", "/v1/engagement/notices/reject", "notice"],
      ["POST", "/v1/engagement/notices/pin", "notice"],
      ["POST", "/v1/engagement/notices/unpin", "notice"],
      ["GET", "/v1/engagement/notices/create", "notice"],
      ["POST", "/v1/engagement/bulletins/save", "notice"],
      ["POST", "/v1/engagement/service-times/save", "notice"],
      ["POST", "/v1/support/requests/create", "notice"],
      ["POST", "/v1/stripe/webhook", "notice"],
      ["POST", "/v1/engagement/notices/create", "bulletin"],
      ["POST", "/v1/engagement/notices/update", "support"],
      ["POST", "/v1/engagement/notices/create", "content"],
      ["POST", "/v1/engagement/notices/update", "webhooks"],
    ] as const) {
      expect(() =>
        assertRoutes([{ method, pattern, surface: "tenant", billing: "write", largeBody, handle }]),
      ).toThrow(RoutesRejected);
    }
  });

  it('pin 107: accepts largeBody: "event" only on POST create and update of /v1/engagement/events', () => {
    const handle = () => new Response(null, { status: 204 });
    for (const pattern of ["/v1/engagement/events/create", "/v1/engagement/events/update"]) {
      expect(() =>
        assertRoutes([
          {
            method: "POST",
            pattern,
            surface: "tenant",
            billing: "write",
            largeBody: "event",
            handle,
          },
        ]),
      ).not.toThrow();
    }
    for (const [method, pattern, largeBody] of [
      ["POST", "/v1/engagement/events/list", "event"],
      ["POST", "/v1/engagement/events/get", "event"],
      ["POST", "/v1/engagement/events/view", "event"],
      ["POST", "/v1/engagement/events/export", "event"],
      ["POST", "/v1/engagement/events/unpublish", "event"],
      ["POST", "/v1/engagement/events/duplicate", "event"],
      ["POST", "/v1/engagement/events/delete", "event"],
      ["POST", "/v1/engagement/events/rsvps/list", "event"],
      ["POST", "/v1/engagement/events/rsvps/export", "event"],
      ["POST", "/v1/engagement/events/rsvps/add", "event"],
      ["POST", "/v1/engagement/events/rsvps/delete", "event"],
      ["GET", "/v1/engagement/events/create", "event"],
      ["POST", "/v1/engagement/notices/create", "event"],
      ["POST", "/v1/engagement/bulletins/save", "event"],
      ["POST", "/v1/engagement/service-times/save", "event"],
      ["POST", "/v1/support/requests/create", "event"],
      ["POST", "/v1/stripe/webhook", "event"],
      ["POST", "/v1/engagement/events/create", "notice"],
      ["POST", "/v1/engagement/events/update", "bulletin"],
      ["POST", "/v1/engagement/events/create", "support"],
      ["POST", "/v1/engagement/events/update", "content"],
      ["POST", "/v1/engagement/events/create", "webhooks"],
    ] as const) {
      expect(() =>
        assertRoutes([{ method, pattern, surface: "tenant", billing: "write", largeBody, handle }]),
      ).toThrow(RoutesRejected);
    }
  });

  it("rejects a route with no billing and with an unknown billing marking", () => {
    const handle = () => new Response(null, { status: 204 });
    expect(() =>
      assertRoutes([
        {
          method: "GET",
          pattern: "/health",
          surface: "all",
          handle,
        } as unknown as GateRoute,
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "GET",
          pattern: "/ops-only",
          surface: "ops",
          handle,
        } as unknown as GateRoute,
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "POST",
          pattern: "/v1/x",
          surface: "tenant",
          handle,
        } as unknown as GateRoute,
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        {
          method: "GET",
          pattern: "/health",
          surface: "all",
          billing: "maybe" as unknown as BillingMarking,
          handle,
        },
      ]),
    ).toThrow(RoutesRejected);
  });

  it("rejects malformed static routes", () => {
    const handle = () => new Response(null, { status: 204 });
    const validBase: GateRoute = {
      method: "GET",
      pattern: "/",
      surface: "ops",
      billing: "exempt",
      static: true,
      handle,
    };

    expect(() => assertRoutes([{ ...validBase, method: "POST" }])).toThrow(RoutesRejected);

    expect(() => assertRoutes([{ ...validBase, surface: "tenant" }])).toThrow(RoutesRejected);

    expect(() => assertRoutes([{ ...validBase, billing: "read" }])).toThrow(RoutesRejected);

    expect(() => assertRoutes([{ ...validBase, largeBody: "webhooks" }])).toThrow(RoutesRejected);

    for (const pattern of ["/assets/a/b.js", "/assets/..", "/x y", "/assets/"]) {
      expect(() => assertRoutes([{ ...validBase, pattern }])).toThrow(RoutesRejected);
    }

    expect(() =>
      assertRoutes([
        { ...validBase, pattern: "/" },
        { ...validBase, pattern: "/favicon.ico" },
        { ...validBase, pattern: "/assets/app-1a2b.js" },
      ]),
    ).not.toThrow();
  });
});

describe("the public checkout read's path parameter", () => {
  const PATTERN = "/v1/public/giving/checkouts/{session_id}";
  const SESSION = "cs_test_sentinel-session";

  function gateWith(lines: Record<string, unknown>[]) {
    const handle = vi.fn(async () => new Response("ok"));
    const gate = createGate({
      hostnames: HOSTS,
      routes: [{ method: "GET", pattern: PATTERN, surface: "tenant", billing: "exempt", handle }],
      info: (_message, fields) => {
        lines.push(fields as unknown as Record<string, unknown>);
      },
    });
    return { gate, handle };
  }

  const get = (gate: ReturnType<typeof gateWith>["gate"], path: string) =>
    gate({
      request: new Request(`https://api.test${path}`, {
        headers: { "x-community-hub-hostname": HOSTS.api },
      }),
      remoteAddress: "10.0.0.1",
    });

  it("matches one segment, logs the template and never the session id", async () => {
    const lines: Record<string, unknown>[] = [];
    const { gate, handle } = gateWith(lines);
    expect((await get(gate, `/v1/public/giving/checkouts/${SESSION}?community=x`)).status).toBe(
      200,
    );
    expect(handle).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(lines)).not.toContain(SESSION);
    expect(JSON.stringify(lines)).toContain(PATTERN);
  });

  it("does not match an empty or nested segment", async () => {
    const { gate, handle } = gateWith([]);
    expect((await get(gate, "/v1/public/giving/checkouts/")).status).toBe(404);
    expect((await get(gate, `/v1/public/giving/checkouts/${SESSION}/more`)).status).toBe(404);
    expect(handle).not.toHaveBeenCalled();
  });

  it("refuses a parameter pattern on any other route or method", () => {
    const handle = async () => new Response("ok");
    expect(() =>
      assertRoutes([
        { method: "POST", pattern: PATTERN, surface: "tenant", billing: "exempt", handle },
      ]),
    ).toThrow(RoutesRejected);
    expect(() =>
      assertRoutes([
        { method: "GET", pattern: "/v1/other/{id}", surface: "tenant", billing: "exempt", handle },
      ]),
    ).toThrow(RoutesRejected);
  });
});

describe("the App Registry directory paths (apiOnly)", () => {
  const PATHS = [APP_DIRECTORY_INFO, APP_DIRECTORY_COMMUNITIES, APP_DIRECTORY_LEGACY];

  function directoryGate() {
    const lines: Line[] = [];
    const served = vi.fn();
    const gate = createGate({
      hostnames: HOSTS,
      routes: PATHS.map((pattern): GateRoute => ({
        method: "GET",
        pattern,
        surface: "tenant",
        billing: "exempt",
        apiOnly: true,
        handle: () => {
          served(pattern);
          return Response.json({ ok: true });
        },
      })),
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });
    return { gate, lines, served };
  }

  function get(gate: ReturnType<typeof directoryGate>["gate"], host: string, path: string) {
    return gate({
      request: new Request(`https://api.test${path}?app=parish-hub-au`, {
        headers: { "x-community-hub-hostname": host },
      }),
      remoteAddress: "10.0.0.8",
    });
  }

  it.each(PATHS)("serves %s on the API hostname", async (path) => {
    const { gate, served } = directoryGate();
    expect((await get(gate, HOSTS.api, path)).status).toBe(200);
    expect(served).toHaveBeenCalledWith(path);
  });

  it.each(PATHS.flatMap((path) => [HOSTS.auth, HOSTS.webhooks, HOSTS.ops].map((h) => [path, h])))(
    "refuses %s on the %s hostname with the route unrun and one log line",
    async (path, host) => {
      const { gate, lines, served } = directoryGate();
      const response = await get(gate, host as string, path as string);
      expect(response.status).toBe(404);
      expect(served).not.toHaveBeenCalled();
      expect(lines).toHaveLength(1);
      expect(lines[0]?.reason).toBe("api_only_route_on_other_hostname");
      expect(lines[0]?.path).toBe(path);
      expect(JSON.stringify(lines[0])).not.toContain("parish-hub-au");
    },
  );

  const base = {
    method: "GET",
    pattern: APP_DIRECTORY_INFO,
    surface: "tenant",
    billing: "exempt",
    apiOnly: true,
    handle: () => new Response(null),
  } as const satisfies GateRoute;

  it("assertRoutes accepts the three paths and refuses apiOnly anywhere else", () => {
    expect(() => assertRoutes(PATHS.map((pattern) => ({ ...base, pattern })))).not.toThrow();
    for (const bad of [
      { pattern: "/v1/people/list" },
      { method: "POST" },
      { surface: "ops" as const },
      { billing: "read" as const },
    ]) {
      expect(() => assertRoutes([{ ...base, ...bad }]), JSON.stringify(bad)).toThrow(
        RoutesRejected,
      );
    }
  });
});

describe("the website reads (apiOnly)", () => {
  const base = {
    method: "GET",
    pattern: WEBSITE_PATHS[0],
    surface: "tenant",
    billing: "exempt",
    apiOnly: true,
    handle: () => new Response(null, { status: 204 }),
  } as const satisfies GateRoute;

  function websiteGate() {
    const lines: Line[] = [];
    const gate = createGate({
      hostnames: HOSTS,
      communityHostZone: "example.test",
      routes: WEBSITE_PATHS.map((pattern) => ({ ...base, pattern })),
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });
    const get = async (path: string, host: string = HOSTS.api) =>
      (
        await gate({
          request: new Request(`https://api.test${path}`, {
            headers: { "x-community-hub-hostname": host },
          }),
          remoteAddress: "10.0.0.8",
        })
      ).status;
    return { get, lines };
  }

  const served = [
    ["/jellycube/collections", WEBSITE_PATHS[0]],
    ["/jellycube/collections/engagement.events/items", WEBSITE_PATHS[1]],
    ["/jellycube/collections/engagement.events/items?cursor=x", WEBSITE_PATHS[1]],
    ["/jellycube/collections/engagement.events/items/parish-picnic", WEBSITE_PATHS[2]],
  ] as const;

  it.each(served)("serves %s and logs only its pattern", async (path, pattern) => {
    const { get, lines } = websiteGate();
    expect(await get(path)).toBe(204);
    expect(lines.map((line) => line.path)).toEqual([pattern]);
  });

  it("refuses every other hostname", async () => {
    const { get } = websiteGate();
    const others = [HOSTS.auth, HOSTS.webhooks, HOSTS.ops, "stmary.example.test", "example.test"];
    for (const host of others) {
      for (const [path] of served) {
        expect(await get(path, host), `${host} ${path}`).toBe(404);
      }
    }
  });

  it.each([
    "/jellycube",
    "/jellycube/theme",
    "/jellycube/collections/",
    "/jellycube/collections/engagement.events",
    "/jellycube/collections//items",
    "/jellycube/collections/engagement.events/items/",
    "/jellycube/collections/engagement.events/items/a/b",
    "/jellycube/collections/engagement.events/items/a%2Fb",
    "/jellycube/collections/engagement.events/other/a",
  ])("does not serve %s", async (path) => {
    expect(await websiteGate().get(path)).toBe(404);
  });

  it("assertRoutes accepts the three paths, and nothing else under /jellycube", () => {
    expect(() =>
      assertRoutes(WEBSITE_PATHS.map((pattern) => ({ ...base, pattern }))),
    ).not.toThrow();
    const everyHost = {
      method: base.method,
      pattern: base.pattern,
      surface: base.surface,
      billing: base.billing,
      handle: base.handle,
    } satisfies GateRoute;
    for (const bad of [
      everyHost,
      { ...everyHost, pattern: WEBSITE_PATHS[2] },
      { ...base, method: "POST" },
      { ...base, surface: "ops" as const },
      { ...base, billing: "read" as const },
      { ...base, pattern: "/jellycube/theme" },
      { ...everyHost, pattern: "/jellycube/theme" },
    ]) {
      expect(() => assertRoutes([bad]), JSON.stringify(bad)).toThrow(RoutesRejected);
    }
  });
});

describe("the member paths (apiOnly)", () => {
  const PATHS = [MEMBER_AUTH_START, MEMBER_AUTH_VERIFY, MEMBER_REGISTER, MEMBER_ACCOUNT_DELETE];

  function memberGate() {
    const lines: Line[] = [];
    const served = vi.fn();
    const gate = createGate({
      hostnames: HOSTS,
      routes: PATHS.map((pattern): GateRoute => ({
        method: "POST",
        pattern,
        surface: "tenant",
        billing: "exempt",
        apiOnly: true,
        handle: () => {
          served(pattern);
          return new Response(null, { status: 204 });
        },
      })),
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });
    return { gate, lines, served };
  }

  function post(gate: ReturnType<typeof memberGate>["gate"], host: string, path: string) {
    return gate({
      request: new Request(`https://api.test${path}`, {
        method: "POST",
        headers: { "x-community-hub-hostname": host, "content-type": "application/json" },
        body: "{}",
      }),
      remoteAddress: "10.0.0.8",
    });
  }

  it.each(PATHS)("serves %s on the API hostname", async (path) => {
    const { gate, served } = memberGate();
    expect((await post(gate, HOSTS.api, path)).status).toBe(204);
    expect(served).toHaveBeenCalledWith(path);
  });

  it.each(PATHS.flatMap((path) => [HOSTS.auth, HOSTS.webhooks, HOSTS.ops].map((h) => [path, h])))(
    "refuses %s on the %s hostname with the route unrun",
    async (path, host) => {
      const { gate, lines, served } = memberGate();
      const response = await post(gate, host as string, path as string);
      expect(response.status).toBe(404);
      expect(served).not.toHaveBeenCalled();
      expect(lines[0]?.reason).toBe("api_only_route_on_other_hostname");
    },
  );

  const base = {
    method: "POST",
    pattern: MEMBER_AUTH_START,
    surface: "tenant",
    billing: "exempt",
    apiOnly: true,
    handle: () => new Response(null),
  } as const satisfies GateRoute;

  it("assertRoutes accepts the four paths and refuses apiOnly anywhere else", () => {
    expect(() => assertRoutes(PATHS.map((pattern) => ({ ...base, pattern })))).not.toThrow();
    for (const bad of [
      { pattern: "/v1/people/list" },
      { pattern: APP_DIRECTORY_INFO },
      { method: "GET" },
      { surface: "ops" as const },
      { billing: "write" as const },
    ]) {
      expect(() => assertRoutes([{ ...base, ...bad }]), JSON.stringify(bad)).toThrow(
        RoutesRejected,
      );
    }
  });
});

describe("community hosts and the compat routes (ADR 0041)", () => {
  const ZONE = "example.test";
  type Seen = { lines: Line[]; handled: string[] };

  function compatRoutes(handled: string[]): GateRoute[] {
    const handle = (name: string) => (): Response => {
      handled.push(name);
      return Response.json({ ok: name });
    };
    return [
      {
        method: "GET",
        pattern: "/api/mobile-app/settings",
        surface: "tenant",
        billing: "exempt",
        compat: true,
        handle: handle("settings"),
      },
      {
        method: "GET",
        pattern: "/api/mobile-app/custom-card/{id}",
        surface: "tenant",
        billing: "exempt",
        compat: true,
        handle: handle("card"),
      },
      {
        method: "POST",
        pattern: "/api/forms/{slug}/submit",
        surface: "tenant",
        billing: "exempt",
        compat: true,
        bodyMaxBytes: 65_536,
        handle: handle("submit"),
      },
      {
        method: "GET",
        pattern: APP_DIRECTORY_LEGACY,
        surface: "tenant",
        billing: "exempt",
        apiOnly: true,
        handle: handle("directory"),
      },
      {
        method: "GET",
        pattern: "/v1/core-route",
        surface: "tenant",
        billing: "read",
        handle: handle("core"),
      },
      {
        method: "GET",
        pattern: "/v1/ops-route",
        surface: "ops",
        billing: "exempt",
        handle: handle("ops"),
      },
    ];
  }

  function setup(zone: string | null = ZONE) {
    const seen: Seen = { lines: [], handled: [] };
    const gate = createGate({
      hostnames: HOSTS,
      routes: compatRoutes(seen.handled),
      ...(zone === null ? {} : { communityHostZone: zone }),
      info: (_message, fields) => {
        seen.lines.push(fields as unknown as Line);
      },
    });
    return { gate, seen };
  }

  async function call(
    gate: ReturnType<typeof setup>["gate"],
    host: string,
    method: string,
    path: string,
  ): Promise<Response> {
    return gate({
      request: new Request(`https://api.test${path}`, {
        method,
        headers: { "x-community-hub-hostname": host },
      }),
      remoteAddress: "10.0.0.8",
    });
  }

  const COMMUNITY = `stmary.${ZONE}`;
  const DIRECTORY = ZONE;

  it.each([
    // [host, method, path, status, handler, reason]
    [COMMUNITY, "GET", "/api/mobile-app/settings", 200, "settings", undefined],
    [COMMUNITY, "GET", "/api/mobile-app/custom-card/prayer_1", 200, "card", undefined],
    [COMMUNITY, "POST", "/api/forms/contact-us/submit", 200, "submit", undefined],
    [COMMUNITY, "GET", "/v1/core-route", 404, undefined, "other_route_on_community_hostname"],
    [COMMUNITY, "GET", "/v1/ops-route", 404, undefined, "other_route_on_community_hostname"],
    [COMMUNITY, "GET", "/health", 404, undefined, "other_route_on_community_hostname"],
    [COMMUNITY, "GET", APP_DIRECTORY_LEGACY, 404, undefined, "other_route_on_community_hostname"],
    [COMMUNITY, "GET", "/api/nothing", 404, undefined, "other_route_on_community_hostname"],
    [
      COMMUNITY,
      "OPTIONS",
      "/api/mobile-app/settings",
      404,
      undefined,
      "other_route_on_community_hostname",
    ],
    [DIRECTORY, "GET", APP_DIRECTORY_LEGACY, 200, "directory", undefined],
    [
      DIRECTORY,
      "GET",
      "/api/mobile-app/settings",
      404,
      undefined,
      "other_route_on_community_hostname",
    ],
    [DIRECTORY, "GET", "/v1/core-route", 404, undefined, "other_route_on_community_hostname"],
    [
      HOSTS.api,
      "GET",
      "/api/mobile-app/settings",
      404,
      undefined,
      "compat_route_on_other_hostname",
    ],
    [
      HOSTS.auth,
      "GET",
      "/api/mobile-app/settings",
      404,
      undefined,
      "compat_route_on_other_hostname",
    ],
    [
      HOSTS.webhooks,
      "POST",
      "/api/forms/x/submit",
      404,
      undefined,
      "compat_route_on_other_hostname",
    ],
    [
      HOSTS.ops,
      "GET",
      "/api/mobile-app/settings",
      404,
      undefined,
      "compat_route_on_other_hostname",
    ],
    [HOSTS.api, "GET", APP_DIRECTORY_LEGACY, 200, "directory", undefined],
    [HOSTS.auth, "GET", APP_DIRECTORY_LEGACY, 404, undefined, "api_only_route_on_other_hostname"],
    [HOSTS.api, "GET", "/v1/core-route", 200, "core", undefined],
  ] as const)("%s %s %s -> %s", async (host, method, path, status, handler, reason) => {
    const { gate, seen } = setup();
    const response = await call(gate, host, method, path);
    expect(response.status).toBe(status);
    expect(seen.handled).toEqual(handler === undefined ? [] : [handler]);
    const line = seen.lines.find((l) => l.reason !== undefined);
    expect(line?.reason).toBe(reason);
    if (status === 404) {
      expect(await response.text()).toBe("");
    }
  });

  it.each([
    `x.au.api.${ZONE}`,
    `au.api.${ZONE}.x`,
    `admin.${ZONE}`,
    `www.${ZONE}`,
    `webhooks.${ZONE}`,
    `mail.${ZONE}`,
    `ab.${ZONE}`,
    `$tmary.${ZONE}`,
    `-stmary.${ZONE}`,
    `stmary-.${ZONE}`,
    `st_mary.${ZONE}`,
    `a.b.${ZONE}`,
    `stmary.${ZONE}.evil.test`,
    `stmaryexample.test`,
    `.${ZONE}`,
  ])("%s is not a community host", async (host) => {
    const { gate, seen } = setup();
    const response = await call(gate, host, "GET", "/api/mobile-app/settings");
    expect(response.status).toBe(404);
    expect(seen.handled).toEqual([]);
    expect(seen.lines.find((l) => l.reason !== undefined)?.reason).toBe("unknown_hostname");
  });

  it("answers an OPTIONS preflight on a community host with 404 and no CORS headers", async () => {
    const { gate, seen } = setup();
    const response = await gate({
      request: new Request("https://api.test/api/forms/contact-us/submit", {
        method: "OPTIONS",
        headers: {
          "x-community-hub-hostname": COMMUNITY,
          origin: "https://evil.example",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      }),
      remoteAddress: "10.0.0.8",
    });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("access-control-allow-methods")).toBeNull();
    expect(seen.handled).toEqual([]);
    expect(seen.lines.find((l) => l.reason !== undefined)?.reason).toBe(
      "other_route_on_community_hostname",
    );
  });

  it("matches the host case-insensitively, so an uppercase slug arrives as a lowercase one", async () => {
    const { gate, seen } = setup();
    const response = await call(
      gate,
      `STMARY.${ZONE.toUpperCase()}`,
      "GET",
      "/api/mobile-app/settings",
    );
    expect(response.status).toBe(200);
    expect(seen.handled).toEqual(["settings"]);
  });

  it("has no community or directory host when the zone is unset", async () => {
    const { gate, seen } = setup(null);
    for (const host of [COMMUNITY, DIRECTORY]) {
      const response = await call(gate, host, "GET", "/api/mobile-app/settings");
      expect(response.status).toBe(404);
    }
    expect(seen.handled).toEqual([]);
  });

  it.each([
    "/api/mobile-app/custom-card/",
    "/api/mobile-app/custom-card/a/b",
    "/api/mobile-app/custom-card/a%2Fb",
    "/api/mobile-app/custom-card/a b",
    `/api/mobile-app/custom-card/${"x".repeat(129)}`,
  ])("a path parameter does not match %s", async (path) => {
    const { gate, seen } = setup();
    const response = await call(gate, COMMUNITY, "GET", path);
    expect(response.status).toBe(404);
    expect(seen.handled).toEqual([]);
  });

  it("logs the route pattern, never the host or the path value", async () => {
    const { gate, seen } = setup();
    await call(gate, COMMUNITY, "GET", "/api/mobile-app/custom-card/prayer_1");
    const text = JSON.stringify(seen.lines);
    expect(text).toContain("/api/mobile-app/custom-card/{id}");
    expect(text).not.toContain("prayer_1");
    expect(text).not.toContain("stmary");
  });

  describe("assertRoutes", () => {
    const base: GateRoute = {
      method: "GET",
      pattern: "/api/mobile-app/settings",
      surface: "tenant",
      billing: "exempt",
      compat: true,
      handle: () => new Response(null, { status: 204 }),
    };

    it("accepts a compat route, with single-segment parameters", () => {
      expect(() =>
        assertRoutes([
          base,
          { ...base, pattern: "/api/mobile-app/custom-card/{id}" },
          { ...base, method: "POST", pattern: "/api/forms/{slug}/submit", bodyMaxBytes: 65_536 },
          { ...base, method: "DELETE", pattern: "/api/mobile/account" },
        ]),
      ).not.toThrow();
    });

    it.each([
      ["a compat route that is also apiOnly", { apiOnly: true as const }],
      ["a compat route on a non-tenant surface", { surface: "ops" as const }],
      ["a compat route that bills", { billing: "read" as const }],
      ["a compat route outside /api/", { pattern: "/v1/settings" }],
      ["a compat route with a large body marker", { largeBody: "forms" as const }],
      ["a compat route with a bad method", { method: "PUT" }],
      [
        "a compat route with a partial segment parameter",
        { pattern: "/api/forms/x-{slug}/submit" },
      ],
      ["a compat route with a nested parameter", { pattern: "/api/forms/{a}{b}/submit" }],
      ["a compat route with a wildcard parameter", { pattern: "/api/forms/{slug+}/submit" }],
      [
        "a compat route with a body limit over the forms limit",
        { method: "POST", bodyMaxBytes: 65_537 },
      ],
      ["a compat route with a zero body limit", { method: "POST", bodyMaxBytes: 0 }],
    ])("refuses %s", (_name, change) => {
      expect(() => assertRoutes([{ ...base, ...change }])).toThrow(RoutesRejected);
    });

    const plain: GateRoute = {
      method: "GET",
      pattern: "/api/mobile-app/settings",
      surface: "tenant",
      billing: "exempt",
      handle: () => new Response(null, { status: 204 }),
    };

    it("refuses a parameter on a route that is not compat", () => {
      expect(() => assertRoutes([{ ...plain, pattern: "/v1/things/{id}" }])).toThrow(
        RoutesRejected,
      );
      expect(() => assertRoutes([{ ...plain, pattern: "/api/things/{id}" }])).toThrow(
        RoutesRejected,
      );
    });

    it("refuses a body limit on a route that is not compat", () => {
      expect(() =>
        assertRoutes([{ ...plain, method: "POST", pattern: "/v1/x", bodyMaxBytes: 5000 }]),
      ).toThrow(RoutesRejected);
    });

    it("refuses compat: false", () => {
      expect(() => assertRoutes([{ ...base, compat: false as unknown as true }])).toThrow(
        RoutesRejected,
      );
    });
  });
});

describe("directoryOnly routes", () => {
  const ZONE = "example.test";
  const PATH = "/.well-known/example.json";
  const base = {
    method: "GET",
    pattern: PATH,
    surface: "tenant",
    billing: "exempt",
    directoryOnly: true,
    handle: () => new Response(null, { status: 204 }),
  } as const satisfies GateRoute;

  function setup() {
    const lines: Line[] = [];
    const served = vi.fn();
    const gate = createGate({
      hostnames: HOSTS,
      communityHostZone: ZONE,
      routes: [
        {
          ...base,
          handle: () => {
            served();
            return new Response(null, { status: 204 });
          },
        },
        {
          method: "GET",
          pattern: "/elsewhere",
          surface: "tenant",
          billing: "exempt",
          handle: base.handle,
        },
      ],
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });
    const call = (host: string, path: string, method = "GET") =>
      gate({
        request: new Request(`https://api.test${path}`, {
          method,
          headers: { "x-community-hub-hostname": host },
        }),
        remoteAddress: "10.0.0.8",
      });
    return { call, lines, served };
  }

  it("serves the route on the directory host", async () => {
    const { call, served } = setup();
    expect((await call(ZONE, PATH)).status).toBe(204);
    expect(served).toHaveBeenCalledOnce();
  });

  it.each([
    [HOSTS.api, "directory_route_on_other_hostname", "api"],
    [HOSTS.auth, "directory_route_on_other_hostname", "auth"],
    [HOSTS.webhooks, "directory_route_on_other_hostname", "webhooks"],
    [HOSTS.ops, "directory_route_on_other_hostname", "ops"],
    ["st-example.example.test", "other_route_on_community_hostname", "community"],
  ])("refuses it on %s with the route unrun", async (host, reason, hostname) => {
    const { call, lines, served } = setup();
    expect((await call(host, PATH)).status).toBe(404);
    expect(served).not.toHaveBeenCalled();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.reason).toBe(reason);
    expect(lines[0]?.hostname).toBe(hostname);
  });

  it("keeps the directory host to nothing else", async () => {
    const { call } = setup();
    expect((await call(ZONE, "/elsewhere")).status).toBe(404);
    expect((await call(ZONE, PATH, "POST")).status).toBe(404);
    expect((await call(ZONE, PATH, "OPTIONS")).status).toBe(404);
  });

  it("assertRoutes accepts a fixed GET path alone and refuses it with another host flag", () => {
    expect(() => assertRoutes([base])).not.toThrow();
    for (const bad of [
      { method: "POST" },
      { pattern: "/.well-known/{name}" },
      { pattern: "/.well-known/" },
      { surface: "ops" as const },
      { surface: "all" as const },
      { billing: "read" as const },
      { compat: true as const, pattern: "/api/example" },
      { apiOnly: true as const, pattern: APP_DIRECTORY_INFO },
      { static: true as const },
      { largeBody: "forms" as const },
      { bodyMaxBytes: 1024 },
      { directoryOnly: false as unknown as true },
    ]) {
      expect(() => assertRoutes([{ ...base, ...bad }]), JSON.stringify(bad)).toThrow(
        RoutesRejected,
      );
    }
  });
});

describe("createGate and the app's giving return pages", () => {
  const ID = "abcdefab-cdef-4abc-8def-abcdefabcdef";
  const PATTERNS = [PUBLIC_GIVING_APP_DONE, PUBLIC_GIVING_APP_CANCELLED];
  const routes: GateRoute[] = [...PATTERNS, PUBLIC_CHECKOUT_READ].map((pattern) => ({
    method: "GET",
    pattern,
    surface: "tenant",
    billing: "exempt",
    handle: () => new Response(null, { status: 204 }),
  }));

  it("accepts the three patterns with a path value, on GET only", () => {
    expect(() => assertRoutes(routes)).not.toThrow();
    for (const route of routes) {
      expect(() => assertRoutes([{ ...route, method: "POST" }])).toThrow(RoutesRejected);
    }
    expect(() =>
      assertRoutes([{ ...routes[0]!, pattern: "/v1/public/giving/other/{community}" }]),
    ).toThrow(RoutesRejected);
  });

  it.each(PATTERNS)("matches %s with one uuid and nothing else", (pattern) => {
    const base = pattern.slice(0, pattern.indexOf("{"));
    for (const id of [ID, ID.toUpperCase()]) {
      expect(matchRoute(routes, "GET", `${base}${id}`)?.pattern).toBe(pattern);
    }
    for (const path of [
      base,
      base.slice(0, -1),
      `${base}${ID}/`,
      `${base}${ID}/extra`,
      `${base}not-a-uuid`,
      `${base}${ID}x`,
      `${base}x${ID}`,
      `${base}%7Bcommunity%7D`,
    ]) {
      expect(matchRoute(routes, "GET", path), path).toBeUndefined();
    }
  });

  it("still matches the checkout read on any one segment", () => {
    const base = "/v1/public/giving/checkouts/";
    expect(matchRoute(routes, "GET", `${base}cs_test_abc`)?.pattern).toBe(PUBLIC_CHECKOUT_READ);
    expect(matchRoute(routes, "GET", `${base}cs_test_abc/extra`)).toBeUndefined();
    expect(matchRoute(routes, "GET", base)).toBeUndefined();
  });
});

describe("the origin rule for writes", () => {
  const ZONE = "example.test";
  const ADMIN = "https://admin.au.example.test";
  const COMMUNITY = `stmary.${ZONE}`;
  const SERVED_HOSTS = [HOSTS.api, HOSTS.auth, HOSTS.webhooks, COMMUNITY, ZONE];
  const EVIL = "https://evil.example.org";

  function serviceRoutes(): readonly GateRoute[] {
    const pem = readFileSync(
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "../certs/rds-ap-southeast-2-bundle.pem",
      ),
      "utf8",
    );
    const secret = (name: string) =>
      `arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:${name}`;
    const read = readServiceEnv(
      {
        PORT: "18454",
        PGPORT: "5432",
        AWS_REGION: "ap-southeast-2",
        NODE_ENV: "test",
        COMMUNITY_HUB_ENVIRONMENT: "staging",
        API_HOSTNAME: HOSTS.api,
        AUTH_HOSTNAME: HOSTS.auth,
        WEBHOOKS_HOSTNAME: HOSTS.webhooks,
        OPS_HOSTNAME: HOSTS.ops,
        PGHOST: "db.internal",
        PGDATABASE: "communityhub",
        PGUSER_APP: "app",
        PGUSER_IDENTITY: "identity",
        PGUSER_PLATFORM: "platform",
        PGPASSWORD_APP: "pw-app",
        PGPASSWORD_IDENTITY: "pw-identity",
        PGPASSWORD_PLATFORM: "pw-platform",
        ENVELOPE_KEY_ARN: `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`,
        APP_SECRET_ARN: secret("app"),
        IDENTITY_SECRET_ARN: secret("identity"),
        PLATFORM_SECRET_ARN: secret("platform"),
      },
      pem,
    );
    if (!read.ok) {
      throw new Error("test env rejected");
    }
    return productionRoutes(read.env, pem);
  }

  function setup(routeList: readonly GateRoute[], adminOrigin: string | null = ADMIN) {
    const handled = vi.fn();
    const lines: Line[] = [];
    const gate = createGate({
      hostnames: HOSTS,
      routes: routeList.map((route) => ({
        ...route,
        handle: () => {
          handled(route.pattern);
          return new Response(null, { status: 204 });
        },
      })),
      communityHostZone: ZONE,
      ...(adminOrigin === null ? {} : { adminOrigin }),
      info: (_message, fields) => {
        lines.push(fields as unknown as Line);
      },
    });
    async function send(host: string, method: string, pathname: string, origin?: string) {
      handled.mockClear();
      const headers = new Headers({ "x-community-hub-hostname": host });
      if (origin !== undefined) {
        headers.set("origin", origin);
      }
      const response = await gate({
        request: new Request(`https://api.test${pathname}`, { method, headers }),
        remoteAddress: "10.0.0.8",
      });
      return { response, reached: handled.mock.calls.length === 1 };
    }
    return { send, lines, handled };
  }

  const concrete = (pattern: string) => pattern.replace(/\{[a-z_]+\}/g, "abc");
  const ownOrigin = (host: string) =>
    host === COMMUNITY || host === ZONE ? `https://${host}` : ADMIN;

  it("lets another site's origin reach no write route on any host it is served from, except /v1/public/", async () => {
    const all = serviceRoutes();
    const writes = all.filter(
      (route) => !["GET", "HEAD", "OPTIONS"].includes(route.method) && route.surface !== "ops",
    );
    const { send } = setup(all);
    const served = new Set<GateRoute>();
    let refused = 0;
    for (const route of writes) {
      for (const host of SERVED_HOSTS) {
        const pathname = concrete(route.pattern);
        const label = `${route.method} ${route.pattern} on ${host}`;
        if (!(await send(host, route.method, pathname)).reached) {
          continue;
        }
        served.add(route);
        expect((await send(host, route.method, pathname, ownOrigin(host))).reached, label).toBe(
          true,
        );
        const other = await send(host, route.method, pathname, EVIL);
        if (route.pattern.startsWith("/v1/public/")) {
          expect(other.reached, label).toBe(true);
          continue;
        }
        expect(other.reached, label).toBe(false);
        expect(other.response.status, label).toBe(403);
        expect(await other.response.text(), label).toBe("");
        refused += 1;
      }
    }
    expect(served.size).toBe(writes.length);
    expect(refused).toBeGreaterThan(200);
  });

  it.each([
    [COMMUNITY, "/api/mobile/auth/send-otp"],
    [HOSTS.auth, "/v1/auth/email-otp/start"],
  ])("refuses another site on the sign-in code route (%s %s)", async (host, pathname) => {
    const { send } = setup(serviceRoutes());
    expect((await send(host, "POST", pathname, EVIL)).response.status).toBe(403);
    expect((await send(host, "POST", pathname)).reached).toBe(true);
  });

  const staff: GateRoute = {
    method: "POST",
    pattern: "/v1/staff",
    surface: "tenant",
    billing: "write",
    handle: () => new Response(null, { status: 204 }),
  };
  const compat: GateRoute = {
    method: "POST",
    pattern: "/api/post",
    surface: "tenant",
    billing: "exempt",
    compat: true,
    handle: () => new Response(null, { status: 204 }),
  };

  it.each([
    "",
    "null",
    EVIL,
    `${ADMIN}:8443`,
    `${ADMIN}:443`,
    `${ADMIN}.`,
    `${ADMIN}/`,
    `${ADMIN}.evil.example.org`,
    "https://evil.admin.au.example.test",
    "http://admin.au.example.test",
    "https://ADMIN.au.example.test",
    `${ADMIN}, ${EVIL}`,
    `https://${HOSTS.api}`,
    `https://${COMMUNITY}`,
  ])("refuses the origin %j on a staff route", async (origin) => {
    const { send } = setup([staff]);
    const answer = await send(HOSTS.api, "POST", "/v1/staff", origin);
    expect(answer.reached).toBe(false);
    expect(answer.response.status).toBe(403);
  });

  it.each([
    "",
    "null",
    EVIL,
    ADMIN,
    `https://other.${ZONE}`,
    `https://${ZONE}`,
    `https://${COMMUNITY}.`,
    `https://${COMMUNITY}.evil.example.org`,
    `https://a.${COMMUNITY}`,
    `http://${COMMUNITY}`,
    `https://${COMMUNITY}:8443`,
    `ftp://${COMMUNITY}`,
    `https://${COMMUNITY}/`,
  ])("refuses the origin %j on a parish's app address", async (origin) => {
    const { send } = setup([compat]);
    const answer = await send(COMMUNITY, "POST", "/api/post", origin);
    expect(answer.reached).toBe(false);
    expect(answer.response.status).toBe(403);
  });

  it("matches the parish's own hostname in any case of the presented host", async () => {
    const { send } = setup([compat]);
    const upper = COMMUNITY.toUpperCase();
    expect((await send(upper, "POST", "/api/post", `https://${COMMUNITY}`)).reached).toBe(true);
  });

  it("refuses every origin on the staff hosts when the admin address is unset", async () => {
    const { send } = setup([staff], null);
    for (const host of [HOSTS.api, HOSTS.auth, HOSTS.webhooks]) {
      expect((await send(host, "POST", "/v1/staff", ADMIN)).response.status).toBe(403);
      expect((await send(host, "POST", "/v1/staff")).reached).toBe(true);
    }
  });

  it("decides the public exception from the matched route, and refuses an unmatched path", async () => {
    const { send } = setup([staff]);
    for (const pathname of ["/v1/public/nothing", "/v1/public/../staff", "/nothing"]) {
      const answer = await send(HOSTS.api, "POST", pathname, EVIL);
      expect(answer.reached, pathname).toBe(false);
      expect(answer.response.status, pathname).toBe(403);
    }
    expect((await send(HOSTS.api, "POST", "/nothing")).response.status).toBe(404);
  });

  it("applies to every method but GET, HEAD and OPTIONS", async () => {
    const { send } = setup(
      ["GET", "PUT", "PATCH", "DELETE"].map((method) => ({ ...staff, method })),
    );
    for (const method of ["PUT", "PATCH", "DELETE"]) {
      expect((await send(HOSTS.api, method, "/v1/staff", EVIL)).response.status, method).toBe(403);
    }
    expect((await send(HOSTS.api, "GET", "/v1/staff", EVIL)).reached).toBe(true);
  });

  it("logs a fixed reason and never the origin", async () => {
    const { send, lines } = setup([staff, compat]);
    await send(HOSTS.api, "POST", "/v1/staff", EVIL);
    await send(COMMUNITY, "POST", "/api/post", EVIL);
    expect(lines).toEqual([
      {
        method: "POST",
        path: "/v1/staff",
        status: 403,
        reason: "origin_not_allowed",
        hostname: "api",
      },
      {
        method: "POST",
        path: "/api/post",
        status: 403,
        reason: "origin_not_allowed",
        hostname: "community",
      },
    ]);
  });
});
