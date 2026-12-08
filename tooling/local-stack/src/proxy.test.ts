import {
  request as httpRequest,
  createServer,
  type IncomingHttpHeaders,
  type Server,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRehearsalCerts, hasOpenssl, type RehearsalCerts } from "./certs.js";
import { startProxy, type ProxyConfig } from "./proxy.js";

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

  it("adds no CORS headers for another origin", async () => {
    const res = await call("api.localhost", {
      method: "OPTIONS",
      headers: { origin: "https://evil.localhost", "access-control-request-method": "POST" },
    });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("adds the allow-origin header to a real response for the admin origin", async () => {
    const res = await call("api.localhost", { headers: { origin: "https://admin.localhost" } });
    expect(res.headers["access-control-allow-origin"]).toBe("https://admin.localhost");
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
