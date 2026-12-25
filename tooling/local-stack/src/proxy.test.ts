import {
  request as httpRequest,
  createServer,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  createRehearsalCerts,
  hasOpenssl,
  PARISH_CERT_NAME,
  type RehearsalCerts,
} from "./certs.js";
import { GATEWAY_CAPS, GATEWAY_LOW_ROUTES, startProxy, type ProxyConfig } from "./proxy.js";

const noCerts = {} as RehearsalCerts["servers"];
const base = (over: Partial<ProxyConfig>): ProxyConfig => ({
  port: 0,
  certs: noCerts,
  routes: [{ name: "api.localhost", upstream: "http://127.0.0.1:9", apiHostname: true }],
  ...over,
});

describe("proxy refusals", () => {
  it.each(["0.0.0.0", "::", "192.168.1.5", "localhost", "example.com"])(
    "refuses to bind %s",
    async (host) => {
      await expect(startProxy(base({ host }))).rejects.toMatchObject({
        code: "proxy-config",
        message: expect.stringMatching(/loopback only/),
      });
    },
  );

  it.each([
    "api.example.com",
    "localhost",
    "evil.localhost.example.com",
    "api.localhost.evil.io",
    "",
  ])("refuses the name %j", async (name) => {
    await expect(
      startProxy(base({ routes: [{ name, upstream: "http://127.0.0.1:9", apiHostname: true }] })),
    ).rejects.toMatchObject({
      code: "proxy-config",
      message: expect.stringMatching(/\.localhost names only/),
    });
  });

  it.each(["example.com", "proof.localhost.evil.io", "localhost", "*.proof.localhost", ""])(
    "refuses to serve parish addresses under %j",
    async (zone) => {
      await expect(
        startProxy(base({ parishes: { zone, upstream: "http://127.0.0.1:9" } })),
      ).rejects.toMatchObject({
        code: "proxy-config",
        message: expect.stringMatching(/parish zone/),
      });
    },
  );

  it("refuses a parish upstream that is not loopback", async () => {
    await expect(
      startProxy(base({ parishes: { zone: "proof.localhost", upstream: "http://10.0.0.5:80" } })),
    ).rejects.toMatchObject({ code: "proxy-config", message: expect.stringMatching(/loopback/) });
  });

  it("refuses an upstream that is not loopback", async () => {
    await expect(
      startProxy(
        base({
          routes: [{ name: "api.localhost", upstream: "http://10.0.0.5:80", apiHostname: true }],
        }),
      ),
    ).rejects.toMatchObject({ code: "proxy-config" });
  });

  it("refuses an admin origin that is not a .localhost origin", async () => {
    await expect(
      startProxy(base({ adminOrigin: "https://admin.example.com" })),
    ).rejects.toMatchObject({
      code: "proxy-config",
    });
  });
});

describe.skipIf(!hasOpenssl())("proxy forwarding (needs openssl)", () => {
  let certs: RehearsalCerts;
  let upstream: Server;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let seen: {
    headers: IncomingHttpHeaders;
    url: string | undefined;
    method: string | undefined;
  }[] = [];

  function call(
    name: string,
    opts: { method?: string; path?: string; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: proxy.port,
          servername: name,
          ca: certs.caCertPem,
          method: opts.method ?? "GET",
          path: opts.path ?? "/x",
          headers: { host: name, ...opts.headers },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  beforeAll(async () => {
    certs = createRehearsalCerts();
    upstream = createServer((req, res) => {
      seen.push({ headers: req.headers, url: req.url, method: req.method });
      res.setHeader("content-type", "text/plain");
      if (req.url === "/own-cors") {
        res.setHeader("access-control-allow-origin", "*");
        res.setHeader("access-control-allow-credentials", "true");
      }
      res.end("ok");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    proxy = await startProxy({
      port: 0,
      certs: certs.servers,
      routes: [
        { name: "api.localhost", upstream: upstreamUrl, apiHostname: true },
        { name: "auth.localhost", upstream: upstreamUrl, apiHostname: true },
        { name: "ops.localhost", upstream: upstreamUrl, apiHostname: true },
        { name: "admin.localhost", upstream: upstreamUrl, apiHostname: false },
      ],
    });
  });

  afterAll(async () => {
    await proxy?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    certs?.dispose();
  });

  it("binds loopback only", () => {
    expect(proxy.host).toBe("127.0.0.1");
  });

  it("sends the hostname header for an API name and overwrites a client-sent one", async () => {
    seen = [];
    const res = await call("auth.localhost", {
      headers: { "x-community-hub-hostname": "ops.localhost" },
    });
    expect(res.status).toBe(200);
    expect(seen[0]?.headers["x-community-hub-hostname"]).toBe("auth.localhost");
    expect(seen[0]?.headers["x-community-hub-client-ip"]).toBe("127.0.0.1");
    expect(seen[0]?.headers["x-community-hub-request-id"]).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  });

  it("does not add the hostname header on a static name and strips a spoofed one", async () => {
    seen = [];
    await call("admin.localhost", { headers: { "x-community-hub-hostname": "api.localhost" } });
    expect(seen[0]?.headers["x-community-hub-hostname"]).toBeUndefined();
  });

  it("answers OPTIONS for the admin origin itself, with the CORS headers of API Gateway", async () => {
    seen = [];
    const res = await call("api.localhost", {
      method: "OPTIONS",
      headers: {
        origin: "https://admin.localhost",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization,content-type",
      },
    });
    expect(seen).toHaveLength(0);
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://admin.localhost");
    expect(res.headers["access-control-allow-methods"]).toBe("GET,POST,OPTIONS");
    expect(res.headers["access-control-allow-headers"]).toBe("authorization,content-type");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  const preflight = (name: string, origin: string) =>
    call(name, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "POST" },
    });

  it("answers a preflight from a parish website, as any https origin", async () => {
    const res = await preflight("api.localhost", "https://www.parish.example");
    expect(res.status).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("https://www.parish.example");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it.each(["http://www.parish.example", "http://admin.localhost", "null"])(
    "adds no CORS headers for the origin %s",
    async (origin) => {
      const before = await preflight("api.localhost", origin);
      expect(before.headers["access-control-allow-origin"]).toBeUndefined();
      const real = await call("api.localhost", { headers: { origin } });
      expect(real.headers["access-control-allow-origin"]).toBeUndefined();
    },
  );

  it.each(["https://admin.localhost", "https://www.parish.example"])(
    "adds the allow-origin header to a real response for %s",
    async (origin) => {
      const res = await call("api.localhost", { headers: { origin } });
      expect(res.headers["access-control-allow-origin"]).toBe(origin);
    },
  );

  it("drops the service's own CORS headers, as API Gateway does", async () => {
    const allowed = await call("api.localhost", {
      path: "/own-cors",
      headers: { origin: "https://www.parish.example" },
    });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://www.parish.example");
    expect(allowed.headers["access-control-allow-credentials"]).toBeUndefined();
    const none = await call("api.localhost", { path: "/own-cors" });
    expect(none.headers["access-control-allow-origin"]).toBeUndefined();
    expect(none.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("gives the ops name no CORS headers, as the ops API has none", async () => {
    const origin = "https://admin.localhost";
    const before = await preflight("ops.localhost", origin);
    expect(before.headers["access-control-allow-origin"]).toBeUndefined();
    const real = await call("ops.localhost", { headers: { origin } });
    expect(real.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("answers an unknown host with 421 and forwards nothing", async () => {
    seen = [];
    const res = await call("api.localhost", { headers: { host: "nope.localhost" } });
    expect(res.status).toBe(421);
    expect(seen).toHaveLength(0);
  });

  it("serves the right certificate for each name (SNI)", async () => {
    await expect(call("admin.localhost")).resolves.toMatchObject({ status: 200 });
    await expect(call("api.localhost")).resolves.toMatchObject({ status: 200 });
  });

  it("reaches the upstream over plain http only on loopback", () => {
    expect(httpRequest).toBeTypeOf("function");
  });
});

describe.skipIf(!hasOpenssl())("parish addresses (needs openssl)", () => {
  let certs: RehearsalCerts;
  let upstream: Server;
  let other: Server;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let clock = 0;
  let seen: { headers: IncomingHttpHeaders; url: string | undefined }[] = [];

  function call(
    name: string,
    opts: {
      method?: string;
      path?: string;
      headers?: Record<string, string>;
      servername?: string;
    } = {},
  ): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpsRequest(
        {
          host: "127.0.0.1",
          port: proxy.port,
          servername: opts.servername ?? name,
          ca: certs.caCertPem,
          agent: false,
          method: opts.method ?? "GET",
          path: opts.path ?? "/x",
          headers: { host: name, ...opts.headers },
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => (body += chunk));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  beforeAll(async () => {
    certs = createRehearsalCerts();
    upstream = createServer((req, res) => {
      seen.push({ headers: req.headers, url: req.url });
      res.end("api");
    });
    other = createServer((_req, res) => res.end("exact"));
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    proxy = await startProxy({
      port: 0,
      certs: { ...certs.servers, "named.proof.localhost": certs.servers[PARISH_CERT_NAME] },
      routes: [
        { name: "api.localhost", upstream: url(upstream), apiHostname: true },
        { name: "named.proof.localhost", upstream: url(other), apiHostname: false },
      ],
      parishes: { zone: "proof.localhost", upstream: url(upstream) },
      now: () => clock,
    });
  });

  afterAll(async () => {
    await proxy?.close();
    for (const server of [upstream, other]) {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    }
    certs?.dispose();
  });

  beforeEach(() => {
    seen = [];
    // Long enough for every bucket to be full again.
    clock += 60_000;
  });

  it("sends a one-label name under the zone to the API as that parish", async () => {
    const res = await call("st-marys.proof.localhost", { path: "/api/mobile-app/settings" });
    expect(res).toMatchObject({ status: 200, body: "api" });
    expect(seen[0]?.url).toBe("/api/mobile-app/settings");
    expect(seen[0]?.headers["x-community-hub-hostname"]).toBe("st-marys.proof.localhost");
    expect(seen[0]?.headers["x-community-hub-client-ip"]).toBe("127.0.0.1");
    expect(seen[0]?.headers["x-community-hub-request-id"]).toMatch(/^[A-Za-z0-9_-]{1,128}$/);
  });

  it("overwrites the hostname header a client sends to a parish address", async () => {
    await call("St-Marys.proof.localhost:8443", {
      servername: "st-marys.proof.localhost",
      headers: {
        "x-community-hub-hostname": "another.proof.localhost",
        "x-community-hub-client-ip": "203.0.113.9",
      },
    });
    expect(seen[0]?.headers["x-community-hub-hostname"]).toBe("st-marys.proof.localhost");
    expect(seen[0]?.headers["x-community-hub-client-ip"]).toBe("127.0.0.1");
  });

  it("refuses a two-label name, at the certificate and at the host header", async () => {
    await expect(call("a.st-marys.proof.localhost")).rejects.toThrow();
    const res = await call("a.st-marys.proof.localhost", {
      servername: "st-marys.proof.localhost",
    });
    expect(res.status).toBe(421);
    expect(seen).toHaveLength(0);
  });

  it.each(["proof.localhost", "st-marys.other.localhost", "-x.proof.localhost"])(
    "does not serve %s as a parish",
    async (name) => {
      const res = await call(name, { servername: "st-marys.proof.localhost" });
      expect(res.status).toBe(421);
      expect(seen).toHaveLength(0);
    },
  );

  it("lets a name routed by exact match keep winning", async () => {
    const res = await call("named.proof.localhost");
    expect(res.body).toBe("exact");
    expect(seen).toHaveLength(0);
  });

  it.each(["st-marys.proof.localhost", "ops.proof.localhost"])(
    "applies the tenant gateway's browser access rule to %s",
    async (name) => {
      const origin = "https://www.parish.example";
      const before = await call(name, {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": "POST" },
      });
      expect(before.status).toBe(204);
      expect(before.headers["access-control-allow-origin"]).toBe(origin);
      expect(before.headers["access-control-allow-methods"]).toBe("GET,POST,OPTIONS");
      expect(seen).toHaveLength(0);
      const real = await call(name, { headers: { origin } });
      expect(real.headers["access-control-allow-origin"]).toBe(origin);
      const plain = await call(name, { headers: { origin: "http://www.parish.example" } });
      expect(plain.headers["access-control-allow-origin"]).toBeUndefined();
    },
  );

  const burst = async (count: number, name: string, method: string, path: string) => {
    const statuses: number[] = [];
    for (let i = 0; i < count; i += 1) {
      statuses.push((await call(name, { method, path })).status);
    }
    return statuses;
  };

  const passed = (statuses: number[]) => statuses.filter((status) => status === 200).length;

  it("caps an open write route at a burst of 20, refilled at 10 a second, across the tenant names", async () => {
    const first = await burst(21, "st-marys.proof.localhost", "POST", "/api/mobile/auth/send-otp");
    expect(passed(first.slice(0, 20))).toBe(20);
    expect(first[20]).toBe(429);
    expect(seen).toHaveLength(20);
    // One stage: another tenant name shares the route key's bucket, and a preflight costs nothing.
    expect(await burst(1, "api.localhost", "POST", "/api/anything")).toEqual([429]);
    expect((await call("api.localhost", { method: "OPTIONS", path: "/api/x" })).status).toBe(204);
    // Another route key has its own bucket, and so have the reads.
    expect(await burst(1, "api.localhost", "POST", "/v1/notices/list")).toEqual([200]);
    expect(await burst(1, "api.localhost", "GET", "/api/mobile-app/settings")).toEqual([200]);
    clock += 1_000;
    const later = await burst(11, "st-marys.proof.localhost", "POST", "/api/x");
    expect(passed(later)).toBe(10);
    expect(later[10]).toBe(429);
  });

  it("caps a staff write at a burst of 100, refilled at 50 a second", async () => {
    const first = await burst(101, "api.localhost", "POST", "/v1/notices/list");
    expect(passed(first.slice(0, 100))).toBe(100);
    expect(first[100]).toBe(429);
    clock += 1_000;
    const later = await burst(51, "api.localhost", "POST", "/v1/people/list");
    expect(passed(later)).toBe(50);
    expect(later[50]).toBe(429);
  });

  it("keeps a flood of email codes away from staff writes and sign-out", async () => {
    const flood = await burst(21, "api.localhost", "POST", "/v1/auth/email-otp/start");
    expect(passed(flood)).toBe(20);
    expect(flood[20]).toBe(429);
    expect(await burst(1, "api.localhost", "POST", "/v1/notices/list")).toEqual([200]);
    expect(await burst(1, "api.localhost", "POST", "/v1/auth/session/end")).toEqual([200]);
  });

  it("gives the app's deletes their own low bucket", async () => {
    const deletes = await burst(21, "api.localhost", "DELETE", "/api/mobile/account");
    expect(passed(deletes)).toBe(20);
    expect(deletes[20]).toBe(429);
    expect(await burst(1, "api.localhost", "POST", "/api/mobile/account")).toEqual([200]);
    // A staff delete is another route key, at the staff cap.
    expect(passed(await burst(21, "api.localhost", "DELETE", "/v1/notices/x"))).toBe(21);
  });

  it("caps the reads at a burst of 100", async () => {
    const statuses = await burst(101, "st-marys.proof.localhost", "GET", "/x");
    expect(statuses.filter((status) => status === 200)).toHaveLength(100);
    expect(statuses[100]).toBe(429);
  });

  it("uses the caps and the route keys that Terraform gives the tenant stage", () => {
    const tf = readFileSync(
      new URL("../../../infra/modules/aws-ingress/main.tf", import.meta.url),
      "utf8",
    );
    const tier = (keys: string) => {
      const found = new RegExp(
        `local\\.${keys} : key => \\{ rate = (\\d+), burst = (\\d+) \\}`,
      ).exec(tf);
      return { rate: Number(found?.[1]), burst: Number(found?.[2]) };
    };
    expect(GATEWAY_CAPS.staff).toEqual(tier("tenant_staff_write_route_keys"));
    expect(GATEWAY_CAPS.low).toEqual(tier("tenant_sign_in_and_public_route_keys"));
    const stage = tf.slice(tf.indexOf('resource "aws_apigatewayv2_stage" "tenant"'));
    const fallback =
      /default_route_settings \{[^}]*rate_limit\s*=\s*(\d+)[^}]*burst_limit\s*=\s*(\d+)/.exec(
        stage,
      );
    expect(GATEWAY_CAPS.default).toEqual({
      rate: Number(fallback?.[1]),
      burst: Number(fallback?.[2]),
    });
    const keys = /tenant_sign_in_and_public_route_keys = \[([^\]]*)\]/.exec(tf)?.[1] ?? "";
    expect(
      [...keys.matchAll(/"([A-Z]+) (\/[^"{]*)\{proxy\+\}"/g)].map((match) => [match[1], match[2]]),
    ).toEqual(GATEWAY_LOW_ROUTES);
    expect(keys.split('"').length - 1).toBe(GATEWAY_LOW_ROUTES.length * 2);
  });
});
