import { readFileSync } from "node:fs";
import http, { type IncomingMessage, ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eventsCreateBody } from "@community-hub/contracts/events";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createDeferredTracker } from "./deferred.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import type { GateRoute } from "./gate.js";
import { productionRoutes } from "./index.js";

const db = vi.hoisted(() => ({
  createDirectSql: vi.fn(),
  createAppSql: vi.fn(),
  createIdentitySql: vi.fn(),
  createPlatformSql: vi.fn(),
}));

const kms = vi.hoisted(() => ({
  createAwsKmsPort: vi.fn(),
}));

vi.mock("@community-hub/db", () => db);
vi.mock("./kms/aws-kms-adapter.js", () => kms);

import {
  DRAIN_DEADLINE_AFTER_SIGTERM_MS,
  FORMS_BODY_MAX_BYTES,
  REQUEST_TIMEOUT_MS,
  startServer,
  WEBSITE_TEMPLATE_BODY_MAX_BYTES,
} from "./server.js";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME: "au.api.example.test",
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "db.internal",
      PGDATABASE: "communityhub",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`,
      APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
      IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
      PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

const health: GateRoute = {
  method: "GET",
  pattern: "/health",
  surface: "all",
  billing: "exempt",
  handle: () => Response.json({ ok: true }),
};

async function listening(server: ReturnType<typeof startServer>): Promise<void> {
  if (server.listening) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });
}

describe("startServer", () => {
  const servers: Array<ReturnType<typeof startServer>> = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });

  it("listens and answers loopback health without a factory or send", async () => {
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    expect(source).not.toContain("@community-hub/db");
    expect(source).not.toContain("aws-kms-adapter");

    const env = envFor(18451);
    const server = startServer({ env, routes: productionRoutes(env, pem) });
    servers.push(server);
    await listening(server);

    expect(REQUEST_TIMEOUT_MS).toBe(30000);
    expect(server.requestTimeout).toBe(REQUEST_TIMEOUT_MS);
    expect(server.keepAliveTimeout).toBe(65000);
    expect(server.headersTimeout).toBe(30000);
    expect(server.address()).toMatchObject({ address: "0.0.0.0", port: 18451 });

    const response = await fetch("http://127.0.0.1:18451/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(db.createDirectSql).not.toHaveBeenCalled();
    expect(db.createAppSql).not.toHaveBeenCalled();
    expect(db.createIdentitySql).not.toHaveBeenCalled();
    expect(db.createPlatformSql).not.toHaveBeenCalled();
    expect(kms.createAwsKmsPort).not.toHaveBeenCalled();
  });

  it("drains on an injected signal and exits without stopping the test runner", async () => {
    const env = envFor(18452);
    let exitCode: number | undefined;
    let onTerm: (() => void) | undefined;
    const started = Date.now();
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "GET",
          pattern: "/quick",
          surface: "tenant",
          billing: "exempt",
          handle: async () => {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return Response.json({ ok: true });
          },
        },
        {
          method: "GET",
          pattern: "/hang",
          surface: "tenant",
          billing: "exempt",
          handle: () => new Promise(() => {}),
        },
      ],
      acceptForMs: 30,
      forceCloseMs: 80,
      signals: {
        on(_signal, listener) {
          onTerm = listener;
        },
      },
      exit: (code) => {
        exitCode = code;
      },
    });
    servers.push(server);
    await listening(server);

    const headers = { "x-community-hub-hostname": "au.api.example.test" };
    const quick = fetch("http://127.0.0.1:18452/quick", { headers });
    const hangSettled = fetch("http://127.0.0.1:18452/hang", { headers }).then(
      () => "resolved" as const,
      () => "rejected" as const,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    onTerm?.();

    const finished = await quick;
    expect(finished.status).toBe(200);
    expect(await finished.json()).toEqual({ ok: true });

    await vi.waitFor(() => expect(exitCode).toBe(0), { timeout: 500 });
    expect(Date.now() - started).toBeLessThan(500);
    expect(await hangSettled).toBe("rejected");
  });

  it("hands the gate the admin address even when billing is not set", async () => {
    const env = { ...envFor(18474), ADMIN_ORIGIN: "https://admin.au.example.test" };
    expect(env.BILLING_SECRET_ARN).toBeUndefined();
    const server = startServer({
      env,
      routes: [
        {
          method: "POST",
          pattern: "/v1/staff",
          surface: "tenant",
          billing: "write",
          handle: () => new Response(null, { status: 204 }),
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const post = async (origin: string) =>
      (
        await fetch("http://127.0.0.1:18474/v1/staff", {
          method: "POST",
          headers: { "x-community-hub-hostname": "au.api.example.test", origin },
        })
      ).status;

    expect(await post("https://admin.au.example.test")).toBe(204);
    expect(await post("https://evil.example.org")).toBe(403);
    expect(await post("")).toBe(403);
  });

  it("answers TRACE and still serves the next health check", async () => {
    const env = envFor(18454);
    const server = startServer({ env, routes: [health] });
    servers.push(server);
    await listening(server);

    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(18454, "127.0.0.1");
      let received = "";
      socket.on("data", (chunk) => {
        received += chunk.toString();
        if (received.includes("\r\n\r\n")) {
          socket.end();
          resolve(received);
        }
      });
      socket.on("error", reject);
      socket.write("TRACE /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
    });

    const body = raw.split("\r\n\r\n")[1] ?? "";
    expect(raw.startsWith("HTTP/1.1 ")).toBe(true);
    expect(body).toBe("");
    expect(raw).not.toContain("TypeError");
    const response = await fetch("http://127.0.0.1:18454/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("closes a request that never sends its body", async () => {
    const requestTimeoutMs = 200;
    const env = envFor(18458);
    const server = startServer({ env, routes: [health], requestTimeoutMs });
    servers.push(server);
    await listening(server);

    const started = Date.now();
    const closed = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("still-open")), requestTimeoutMs + 1000);
      const socket = net.connect(18458, "127.0.0.1");
      socket.on("data", () => {});
      socket.on("close", () => {
        clearTimeout(timer);
        resolve(Date.now() - started);
      });
      socket.on("error", () => {});
      socket.write("POST /health HTTP/1.1\r\nHost: parish.example\r\nContent-Length: 64\r\n\r\n");
    });
    expect(closed).toBeLessThan(requestTimeoutMs + 800);
  });

  it("destroys the socket when headers were already sent", async () => {
    const env = envFor(18457);
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "GET",
          pattern: "/partial",
          surface: "tenant",
          billing: "exempt",
          handle: () => new Response("ok"),
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const originalEnd = ServerResponse.prototype.end;
    const originalWriteHead = ServerResponse.prototype.writeHead;
    let thrown = false;
    let writeHeads = 0;
    ServerResponse.prototype.end = function end(this: ServerResponse, ...args: unknown[]) {
      if (!thrown) {
        thrown = true;
        throw new Error("marker-end");
      }
      return Reflect.apply(originalEnd, this, args) as ServerResponse;
    } as typeof ServerResponse.prototype.end;
    ServerResponse.prototype.writeHead = function writeHead(
      this: ServerResponse,
      ...args: unknown[]
    ) {
      writeHeads += 1;
      return Reflect.apply(originalWriteHead, this, args) as ServerResponse;
    } as typeof ServerResponse.prototype.writeHead;

    try {
      const settled = await fetch("http://127.0.0.1:18457/partial", {
        headers: { "x-community-hub-hostname": "au.api.example.test" },
        signal: AbortSignal.timeout(1000),
      }).then(
        () => "resolved" as const,
        () => "rejected" as const,
      );
      expect(settled).toBe("rejected");
      expect(writeHeads).toBe(1);
      expect(writes.join("")).not.toContain("marker-end");
    } finally {
      ServerResponse.prototype.end = originalEnd;
      ServerResponse.prototype.writeHead = originalWriteHead;
      spy.mockRestore();
    }

    const response = await fetch("http://127.0.0.1:18457/health");
    expect(response.status).toBe(200);
  });

  it("keeps listening when a handler throws", async () => {
    const env = envFor(18455);
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "GET",
          pattern: "/boom",
          surface: "tenant",
          billing: "exempt",
          handle: () => {
            throw new Error("marker-handler");
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const boom = await fetch("http://127.0.0.1:18455/boom", {
      headers: { "x-community-hub-hostname": "au.api.example.test" },
    });
    expect(boom.status).toBeGreaterThanOrEqual(400);
    expect(await boom.text()).toBe("");
    expect(writes.join("")).not.toContain("marker-handler");
    const response = await fetch("http://127.0.0.1:18455/health");
    expect(response.status).toBe(200);
    spy.mockRestore();
  });

  it("exits after the accept window when nothing is connected", async () => {
    const env = envFor(18456);
    let exitCode: number | undefined;
    let onTerm: (() => void) | undefined;
    const server = startServer({
      env,
      routes: [health],
      acceptForMs: 40,
      forceCloseMs: 250,
      signals: {
        on(_signal, listener) {
          onTerm = listener;
        },
      },
      exit: (code) => {
        exitCode = code;
      },
    });
    servers.push(server);
    await listening(server);

    const marked = Date.now();
    onTerm?.();
    await vi.waitFor(() => expect(exitCode).toBe(0), { timeout: 400 });
    const elapsed = Date.now() - marked;
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(elapsed).toBeLessThan(150);
  });

  it("rejects a POST body over 4096 bytes without calling the handler", async () => {
    const env = envFor(18459);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/auth/email-otp/start",
          surface: "tenant",
          billing: "exempt",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 204 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18459/v1/auth/email-otp/start", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": "auth.au.example.test",
      },
      body: "a".repeat(4097),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(calls).toBe(0);
  });

  function supportRoute(onCall: () => void): GateRoute {
    return {
      method: "POST",
      pattern: "/v1/support/requests/create",
      surface: "tenant",
      billing: "write",
      largeBody: "support",
      handle: () => {
        onCall();
        return new Response(null, { status: 204 });
      },
    };
  }

  it("pin 75: a support body of 32,768 bytes reaches the handler and 32,769 bytes gets 413 with no handler call", async () => {
    const env = envFor(18551);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        supportRoute(() => {
          calls += 1;
        }),
      ],
    });
    servers.push(server);
    await listening(server);

    const post = (size: number) =>
      fetch("http://127.0.0.1:18551/v1/support/requests/create", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": env.API_HOSTNAME,
        },
        body: "a".repeat(size),
      });

    const atCap = await post(32_768);
    expect(atCap.status).toBe(204);
    expect(calls).toBe(1);

    const over = await post(32_769);
    expect(over.status).toBe(413);
    expect(await over.text()).toBe("");
    expect(calls).toBe(1);
  });

  it("pin 76: an ordinary POST route still refuses 4,097 bytes with 400, and a support route off the API hostname keeps the 4 KiB cap", async () => {
    const env = envFor(18552);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/support/requests/list",
          surface: "tenant",
          billing: "read",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 204 });
          },
        },
        supportRoute(() => {
          calls += 1;
        }),
      ],
    });
    servers.push(server);
    await listening(server);

    const post = (pathName: string, hostname: string, size: number) =>
      fetch(`http://127.0.0.1:18552${pathName}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(size),
      });

    const ordinary = await post("/v1/support/requests/list", env.API_HOSTNAME, 4097);
    expect(ordinary.status).toBe(400);
    expect(await ordinary.text()).toBe("");

    const offHost = await post("/v1/support/requests/create", env.WEBHOOKS_HOSTNAME, 4097);
    expect(offHost.status).toBe(400);
    expect(await offHost.text()).toBe("");
    expect(calls).toBe(0);
  });

  function opsAnswerRoute(onCall: () => void): GateRoute {
    return {
      method: "POST",
      pattern: "/v1/ops/support/requests/answer",
      surface: "ops",
      billing: "exempt",
      largeBody: "support",
      handle: () => {
        onCall();
        return new Response(null, { status: 204 });
      },
    };
  }

  it("pin 77: the ops support answer takes 32,768 bytes on the ops hostname, 32,769 gets 413, and another ops route still refuses 4,097 bytes", async () => {
    const env = envFor(18553);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        opsAnswerRoute(() => {
          calls += 1;
        }),
        {
          method: "POST",
          pattern: "/v1/ops/support/requests/list",
          surface: "ops",
          billing: "exempt",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 204 });
          },
        },
        supportRoute(() => {
          calls += 1;
        }),
      ],
    });
    servers.push(server);
    await listening(server);

    const post = (pathName: string, hostname: string, size: number) =>
      fetch(`http://127.0.0.1:18553${pathName}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(size),
      });

    const answer = "/v1/ops/support/requests/answer";
    expect((await post(answer, env.OPS_HOSTNAME, 32_768)).status).toBe(204);
    expect(calls).toBe(1);
    const over = await post(answer, env.OPS_HOSTNAME, 32_769);
    expect(over.status).toBe(413);
    expect(await over.text()).toBe("");
    expect(calls).toBe(1);

    // Another ops route keeps the 4 KiB cap, and the answer route keeps it off the ops hostname.
    const other = await post("/v1/ops/support/requests/list", env.OPS_HOSTNAME, 4097);
    expect(other.status).toBe(400);
    expect(await other.text()).toBe("");
    const offHost = await post(answer, env.WEBHOOKS_HOSTNAME, 4097);
    expect(offHost.status).toBe(400);
    // The tenant support route does not get the large cap on the ops hostname either.
    const tenantOnOps = await post("/v1/support/requests/create", env.OPS_HOSTNAME, 4097);
    expect(tenantOnOps.status).toBe(400);
    expect(calls).toBe(1);
  });

  it("takes a piece of a website template on the ops hostname, and one byte more gets 413", async () => {
    const env = envFor(18771);
    let calls = 0;
    const pattern = "/v1/ops/website-templates/piece";
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern,
          surface: "ops",
          billing: "exempt",
          largeBody: "website-template",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 204 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);
    const post = (hostname: string, size: number) =>
      fetch(`http://127.0.0.1:18771${pattern}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(size),
      });
    // The largest request the console sends has room to spare.
    expect(WEBSITE_TEMPLATE_BODY_MAX_BYTES).toBeGreaterThan(4 * Math.ceil(1_048_576 / 3) + 200);
    expect((await post(env.OPS_HOSTNAME, WEBSITE_TEMPLATE_BODY_MAX_BYTES)).status).toBe(204);
    expect((await post(env.OPS_HOSTNAME, WEBSITE_TEMPLATE_BODY_MAX_BYTES + 1)).status).toBe(413);
    expect((await post(env.WEBHOOKS_HOSTNAME, 4097)).status).toBe(400);
    expect(calls).toBe(1);
  });

  function noticeRoute(name: string, onCall: () => void, largeBody?: "notice"): GateRoute {
    return {
      method: "POST",
      pattern: `/v1/engagement/notices/${name}`,
      surface: "tenant",
      billing: name === "list" ? "read" : "write",
      ...(largeBody === undefined ? {} : { largeBody }),
      handle: () => {
        onCall();
        return new Response(null, { status: 204 });
      },
    };
  }

  it("pin 74: a notice create body of 262,144 bytes reaches the handler and 262,145 bytes gets 413 with no handler call", async () => {
    const env = envFor(18554);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        noticeRoute(
          "create",
          () => {
            calls += 1;
          },
          "notice",
        ),
        noticeRoute(
          "update",
          () => {
            calls += 1;
          },
          "notice",
        ),
      ],
    });
    servers.push(server);
    await listening(server);

    const post = (name: string, size: number) =>
      fetch(`http://127.0.0.1:18554/v1/engagement/notices/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": env.API_HOSTNAME,
        },
        body: "a".repeat(size),
      });

    for (const name of ["create", "update"]) {
      const before = calls;
      const atCap = await post(name, 262_144);
      expect(atCap.status, name).toBe(204);
      expect(calls, name).toBe(before + 1);

      const over = await post(name, 262_145);
      expect(over.status, name).toBe(413);
      expect(await over.text()).toBe("");
      expect(calls, name).toBe(before + 1);
    }
  });

  it("pin 74: a notice route without the large-body mark, or off the API hostname, keeps the 4 KiB cap", async () => {
    const env = envFor(18555);
    let calls = 0;
    const count = () => {
      calls += 1;
    };
    const server = startServer({
      env,
      routes: [
        health,
        noticeRoute("list", count),
        noticeRoute("approve", count),
        noticeRoute("create", count, "notice"),
      ],
    });
    servers.push(server);
    await listening(server);

    const post = (name: string, hostname: string, size: number) =>
      fetch(`http://127.0.0.1:18555/v1/engagement/notices/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(size),
      });

    for (const name of ["list", "approve"]) {
      const ordinary = await post(name, env.API_HOSTNAME, 4097);
      expect(ordinary.status, name).toBe(400);
      expect(await ordinary.text()).toBe("");
      expect((await post(name, env.API_HOSTNAME, 4096)).status, name).toBe(204);
    }
    const offHost = await post("create", env.WEBHOOKS_HOSTNAME, 4097);
    expect(offHost.status).toBe(400);
    expect(await offHost.text()).toBe("");
    expect(calls).toBe(2);
  });

  function eventRoute(name: string, onCall: () => void, largeBody?: "event"): GateRoute {
    return {
      method: "POST",
      pattern: `/v1/engagement/events/${name}`,
      surface: "tenant",
      billing: name === "list" ? "read" : "write",
      ...(largeBody === undefined ? {} : { largeBody }),
      handle: () => {
        onCall();
        return new Response(null, { status: 204 });
      },
    };
  }

  it("pin 107: an event create or update body of 65,536 bytes or 5,000 four-byte characters reaches the handler, 65,537 gets 413, and list/rsvps/add keep the 4 KiB cap", async () => {
    const env = envFor(18556);
    let calls = 0;
    let parsedFourByte = false;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/events/create",
          surface: "tenant",
          billing: "write",
          largeBody: "event",
          handle: async (request) => {
            calls += 1;
            const raw = await request.text();
            if (raw.startsWith("{")) {
              const parsed = eventsCreateBody.safeParse(JSON.parse(raw));
              parsedFourByte = parsed.success;
            }
            return new Response(null, { status: 204 });
          },
        },
        eventRoute(
          "update",
          () => {
            calls += 1;
          },
          "event",
        ),
        eventRoute("list", () => {
          calls += 1;
        }),
        eventRoute("rsvps/add", () => {
          calls += 1;
        }),
      ],
    });
    servers.push(server);
    await listening(server);

    const post = (name: string, body: string, hostname = env.API_HOSTNAME) =>
      fetch(`http://127.0.0.1:18556/v1/engagement/events/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": hostname,
        },
        body,
      });

    const fiveThousandFourByte = JSON.stringify({
      communitySlug: "st-marys",
      timeZone: "Australia/Sydney",
      title: "Four-byte event",
      description: "\u{1F600}".repeat(5_000),
      action: "draft",
    });
    expect(Buffer.byteLength(fiveThousandFourByte, "utf8")).toBeGreaterThan(20_000);
    expect(Buffer.byteLength(fiveThousandFourByte, "utf8")).toBeLessThan(65_536);

    const bigCreate = await post("create", fiveThousandFourByte);
    expect(bigCreate.status).toBe(204);
    expect(parsedFourByte).toBe(true);
    expect(calls).toBe(1);

    for (const name of ["create", "update"]) {
      const before = calls;
      const atCap = await post(name, "a".repeat(65_536));
      expect(atCap.status, name).toBe(204);
      expect(calls, name).toBe(before + 1);

      const over = await post(name, "a".repeat(65_537));
      expect(over.status, name).toBe(413);
      expect(over.headers.get("content-length")).toBe("0");
      expect(await over.text()).toBe("");
      expect(calls, name).toBe(before + 1);
    }

    for (const name of ["list", "rsvps/add"]) {
      const before = calls;
      const overOrdinary = await post(name, "a".repeat(4097));
      expect(overOrdinary.status, name).toBe(400);
      expect(await overOrdinary.text()).toBe("");
      expect(calls, name).toBe(before);

      const atOrdinary = await post(name, "a".repeat(4096));
      expect(atOrdinary.status, name).toBe(204);
      expect(calls, name).toBe(before + 1);
    }

    const callsBeforeOffHost = calls;
    const offHost = await post("create", "a".repeat(4097), env.WEBHOOKS_HOSTNAME);
    expect(offHost.status).toBe(400);
    expect(await offHost.text()).toBe("");
    expect(calls).toBe(callsBeforeOffHost);
  });

  it("a pastoral note create or update takes 32,768 bytes, 32,769 gets 413, and list and delete keep the 4 KiB cap", async () => {
    const env = envFor(18557);
    let calls = 0;
    const note = (name: string, large: boolean): GateRoute => ({
      method: "POST",
      pattern: `/v1/pastoral-notes/${name}`,
      surface: "tenant",
      billing: large ? "write" : "read",
      ...(large ? { largeBody: "pastoral-note" as const } : {}),
      handle: async (request) => {
        calls += 1;
        await request.text();
        return new Response(null, { status: 204 });
      },
    });
    const server = startServer({
      env,
      routes: [
        health,
        note("create", true),
        note("update", true),
        note("list", false),
        note("delete", false),
      ],
    });
    servers.push(server);
    await listening(server);
    const post = (name: string, size: number) =>
      fetch(`http://127.0.0.1:18557/v1/pastoral-notes/${name}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": env.API_HOSTNAME,
        },
        body: "a".repeat(size),
      });

    for (const name of ["create", "update"]) {
      expect((await post(name, 32_768)).status, name).toBe(204);
      expect((await post(name, 32_769)).status, name).toBe(413);
    }
    for (const name of ["list", "delete"]) {
      expect((await post(name, 4097)).status, name).toBe(400);
      expect((await post(name, 4096)).status, name).toBe(204);
    }
    expect(calls).toBe(4);
  });

  it("only a broadcast create takes 65,536 bytes; 65,537 gets 413, and the other broadcast routes keep the 4 KiB cap", async () => {
    const env = envFor(18770);
    let calls = 0;
    const route = (name: string, largeBody?: "broadcast"): GateRoute => ({
      method: "POST",
      pattern: `/v1/broadcasts/${name}`,
      surface: "tenant",
      billing: "read",
      ...(largeBody === undefined ? {} : { largeBody }),
      handle: () => {
        calls += 1;
        return new Response(null, { status: 204 });
      },
    });
    const server = startServer({
      env,
      routes: [health, route("create", "broadcast"), route("delete")],
    });
    servers.push(server);
    await listening(server);

    const post = (name: string, bytes: number, hostname = env.API_HOSTNAME) =>
      fetch(`http://127.0.0.1:18770/v1/broadcasts/${name}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(bytes),
      });

    expect((await post("create", 65_536)).status).toBe(204);
    expect((await post("create", 65_537)).status).toBe(413);
    expect((await post("delete", 4_097)).status).toBe(400);
    expect((await post("delete", 4_096)).status).toBe(204);
    expect((await post("create", 4_097, env.WEBHOOKS_HOSTNAME)).status).toBe(400);
    expect(calls).toBe(2);
  });

  it("pin 46: a public form submit takes 65,536 bytes, 65,537 gets 413, and other public paths keep the 4 KiB cap", async () => {
    expect(FORMS_BODY_MAX_BYTES).toBe(65_536);
    const env = envFor(18701);
    let calls = 0;
    const route = (pattern: string, largeBody?: "forms"): GateRoute => ({
      method: "POST",
      pattern,
      surface: "tenant",
      billing: "exempt",
      ...(largeBody === undefined ? {} : { largeBody }),
      handle: async (request) => {
        calls += 1;
        await request.text();
        return new Response(null, { status: 204 });
      },
    });
    const server = startServer({
      env,
      routes: [
        health,
        route("/v1/public/forms/submissions", "forms"),
        route("/v1/public/giving/checkouts"),
      ],
      signals: { on: () => undefined },
    });
    servers.push(server);
    await listening(server);

    const post = (path: string, size: number, hostname = env.API_HOSTNAME) =>
      fetch(`http://127.0.0.1:18701${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(size),
      });

    const atCap = await post("/v1/public/forms/submissions", 65_536);
    expect(atCap.status).toBe(204);
    expect(calls).toBe(1);

    const aboveDefault = await post("/v1/public/forms/submissions", 4_097);
    expect(aboveDefault.status).toBe(204);
    expect(calls).toBe(2);

    const over = await post("/v1/public/forms/submissions", 65_537);
    expect(over.status).toBe(413);
    expect(over.headers.get("content-length")).toBe("0");
    expect(await over.text()).toBe("");
    expect(calls).toBe(2);

    const other = await post("/v1/public/giving/checkouts", 4_097);
    expect(other.status).toBe(400);
    expect(calls).toBe(2);

    const offHost = await post("/v1/public/forms/submissions", 4_097, env.WEBHOOKS_HOSTNAME);
    expect(offHost.status).toBe(400);
    expect(calls).toBe(2);
  });

  it("a compat form submit on a community host takes 65,536 bytes, every other compat POST keeps 4 KiB, and a regional host refuses it", async () => {
    const env: ServiceEnv = { ...envFor(18702), COMMUNITY_HOST_ZONE: "example.test" };
    let calls = 0;
    const route = (pattern: string, bodyMaxBytes?: number): GateRoute => ({
      method: "POST",
      pattern,
      surface: "tenant",
      billing: "exempt",
      compat: true,
      ...(bodyMaxBytes === undefined ? {} : { bodyMaxBytes }),
      handle: async (request) => {
        calls += 1;
        await request.text();
        return new Response(null, { status: 204 });
      },
    });
    const server = startServer({
      env,
      routes: [
        health,
        route("/api/forms/{slug}/submit", FORMS_BODY_MAX_BYTES),
        route("/api/mobile/auth/send-otp"),
      ],
      signals: { on: () => undefined },
    });
    servers.push(server);
    await listening(server);

    const post = (path: string, size: number, hostname = "stmary.example.test") =>
      fetch(`http://127.0.0.1:18702${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-community-hub-hostname": hostname },
        body: "a".repeat(size),
      });

    const atCap = await post("/api/forms/contact-us/submit", 65_536);
    expect(atCap.status).toBe(204);
    expect(calls).toBe(1);

    const fiveKb = await post("/api/forms/contact-us/submit", 5_000);
    expect(fiveKb.status).toBe(204);
    expect(calls).toBe(2);

    const over = await post("/api/forms/contact-us/submit", 65_537);
    expect(over.status).toBe(413);
    expect(await over.text()).toBe("");
    expect(calls).toBe(2);

    const other = await post("/api/mobile/auth/send-otp", 4_097);
    expect(other.status).toBe(400);
    expect(calls).toBe(2);

    // A regional host never gets the larger limit, and the gate refuses the route there anyway.
    const regional = await post("/api/forms/contact-us/submit", 4_097, env.API_HOSTNAME);
    expect(regional.status).toBe(400);
    expect(calls).toBe(2);
  });

  describe("the service's own work", () => {
    function start(port: number, drainWait: (ms: number) => Promise<void>) {
      const work = {
        started: 0,
        stopped: 0,
        finish: () => {},
        exits: [] as number[],
        term: () => {},
      };
      const server = startServer({
        env: envFor(port),
        routes: [health],
        acceptForMs: 5,
        forceCloseMs: 20,
        drainWait,
        signals: {
          on(_signal, listener) {
            work.term = listener;
          },
        },
        exit: (code) => {
          work.exits.push(code);
        },
        background: () => {
          work.started += 1;
          return {
            stop: () => {
              work.stopped += 1;
              return new Promise<void>((resolve) => {
                work.finish = resolve;
              });
            },
          };
        },
      });
      return { server, work };
    }
    const never = () => new Promise<void>(() => undefined);
    const pause = () => new Promise((resolve) => setTimeout(resolve, 60));

    it("starts once the server is listening, and stops at SIGTERM, before it exits", async () => {
      const { server, work } = start(18501, never);
      expect(work.started).toBe(0);
      await listening(server);
      expect(work.started).toBe(1);

      work.term();
      expect(work.stopped).toBe(1);
      await pause();
      expect(work.exits).toEqual([]);
      work.finish();
      await pause();
      expect(work.exits).toEqual([0]);
    });

    it("doesn't wait past the drain deadline", async () => {
      const waits: number[] = [];
      const { server, work } = start(18502, async (ms) => {
        waits.push(ms);
      });
      await listening(server);
      work.term();
      await pause();
      expect(waits).toEqual([DRAIN_DEADLINE_AFTER_SIGTERM_MS]);
      expect(work.exits).toEqual([0]);
    });

    it("never starts after a SIGTERM that came first", async () => {
      const { server, work } = start(18503, never);
      work.term();
      await pause();
      expect(work.started).toBe(0);
      expect(server.listening).toBe(false);
    });
  });

  describe("shutdown drain", () => {
    function held() {
      let release: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { promise, release };
    }

    async function closed(server: ReturnType<typeof startServer>): Promise<void> {
      if (!server.listening) {
        return;
      }
      await new Promise<void>((resolve) => server.once("close", () => resolve()));
    }

    async function flush(): Promise<void> {
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
    }

    it("pin 104: the drain starts at SIGTERM, before the server has closed", async () => {
      const env = envFor(18702);
      const pending = held();
      const drain = vi.fn<(limitMs: number, wait: (ms: number) => Promise<void>) => Promise<void>>(
        () => pending.promise,
      );
      const wait = vi.fn(() => new Promise<void>(() => undefined));
      let onTerm: (() => void) | undefined;
      const exits: number[] = [];
      const server = startServer({
        env,
        routes: [health],
        acceptForMs: 60_000,
        forceCloseMs: 120_000,
        deferred: { drain },
        drainWait: wait,
        signals: {
          on(_signal, listener) {
            onTerm = listener;
          },
        },
        exit: (code) => {
          exits.push(code);
        },
      });
      servers.push(server);
      await listening(server);

      expect(DRAIN_DEADLINE_AFTER_SIGTERM_MS).toBe(28_000);
      onTerm?.();
      // Synchronously, with the accept window still open and the server still listening.
      expect(drain).toHaveBeenCalledTimes(1);
      expect(drain.mock.calls[0]?.[0]).toBe(28_000);
      expect(drain.mock.calls[0]?.[1]).toBe(wait);
      expect(server.listening).toBe(true);
      expect(exits).toEqual([]);
    });

    it("pin 94: exit waits for tracked work, and is called once it settles", async () => {
      const env = envFor(18703);
      const tracker = createDeferredTracker();
      const job = held();
      tracker.run(() => job.promise);
      let onTerm: (() => void) | undefined;
      const exits: number[] = [];
      const server = startServer({
        env,
        routes: [health],
        acceptForMs: 0,
        forceCloseMs: 120_000,
        deferred: tracker,
        drainWait: () => new Promise<void>(() => undefined),
        signals: {
          on(_signal, listener) {
            onTerm = listener;
          },
        },
        exit: (code) => {
          exits.push(code);
        },
      });
      servers.push(server);
      await listening(server);

      onTerm?.();
      await closed(server);
      await flush();
      expect(exits).toEqual([]);

      job.release();
      await vi.waitFor(() => expect(exits).toEqual([0]));
    });

    it("pin 94: exit is called at the injected limit when the work never settles", async () => {
      const env = envFor(18704);
      const tracker = createDeferredTracker();
      tracker.run(() => new Promise<void>(() => undefined));
      const limit = held();
      let askedFor: number | undefined;
      let onTerm: (() => void) | undefined;
      const exits: number[] = [];
      const server = startServer({
        env,
        routes: [health],
        acceptForMs: 0,
        forceCloseMs: 120_000,
        deferred: tracker,
        drainWait: (ms) => {
          askedFor = ms;
          return limit.promise;
        },
        signals: {
          on(_signal, listener) {
            onTerm = listener;
          },
        },
        exit: (code) => {
          exits.push(code);
        },
      });
      servers.push(server);
      await listening(server);

      onTerm?.();
      await closed(server);
      await flush();
      expect(askedFor).toBe(28_000);
      expect(exits).toEqual([]);

      limit.release();
      await vi.waitFor(() => expect(exits).toEqual([0]));
    });

    it("exits after the close alone when no tracker is given", async () => {
      const env = envFor(18705);
      let onTerm: (() => void) | undefined;
      const exits: number[] = [];
      const server = startServer({
        env,
        routes: [health],
        acceptForMs: 0,
        forceCloseMs: 120_000,
        signals: {
          on(_signal, listener) {
            onTerm = listener;
          },
        },
        exit: (code) => {
          exits.push(code);
        },
      });
      servers.push(server);
      await listening(server);
      onTerm?.();
      await vi.waitFor(() => expect(exits).toEqual([0]));
    });
  });

  it("a 10 KiB POST to the webhook path with the webhooks hostname header reaches the handler", async () => {
    const env = envFor(18460);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18460/v1/stripe/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.WEBHOOKS_HOSTNAME,
      },
      body: "a".repeat(10240),
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(1);
  });

  it("262145 bytes to the webhook path gets 413, and the handler is not called", async () => {
    const env = envFor(18461);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18461/v1/stripe/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.WEBHOOKS_HOSTNAME,
      },
      body: "a".repeat(262145),
    });
    expect(response.status).toBe(413);
    expect(await response.text()).toBe("");
    expect(calls).toBe(0);
  });

  it("a 4097-byte POST to /v1/access/grants still gets 400", async () => {
    const env = envFor(18462);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/access/grants",
          surface: "tenant",
          billing: "write",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 204 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18462/v1/access/grants", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
      },
      body: "a".repeat(4097),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(calls).toBe(0);
  });

  it("a 10 KiB POST to the webhook path with the api hostname header gets 400", async () => {
    const env = envFor(18463);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18463/v1/stripe/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
      },
      body: "a".repeat(10240),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(calls).toBe(0);
  });

  it("a 10 KiB POST to //x/v1/stripe/webhook with the webhooks hostname gets 400", async () => {
    const env = envFor(18464);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const body = "a".repeat(10240);
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(18464, "127.0.0.1");
      let received = "";
      socket.on("data", (chunk) => {
        received += chunk.toString();
        if (received.includes("\r\n\r\n")) {
          socket.end();
          resolve(received);
        }
      });
      socket.on("error", reject);
      socket.write(
        `POST //x/v1/stripe/webhook HTTP/1.1\r\nHost: 127.0.0.1\r\nx-community-hub-hostname: ${env.WEBHOOKS_HOSTNAME}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
      );
    });

    expect(raw.startsWith("HTTP/1.1 400 ")).toBe(true);
    expect(calls).toBe(0);
  });

  it("a 10 KiB POST to the webhook path with the webhooks hostname upper-cased reaches the handler", async () => {
    const env = envFor(18465);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/stripe/webhook",
          surface: "tenant",
          billing: "exempt",
          largeBody: "webhooks",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18465/v1/stripe/webhook", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.WEBHOOKS_HOSTNAME.toUpperCase(),
      },
      body: "a".repeat(10240),
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(1);
  });

  it("a 131,072-byte body to /v1/engagement/service-times/save with the api hostname reaches the handler", async () => {
    const env = envFor(18467);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/service-times/save",
          surface: "tenant",
          billing: "write",
          largeBody: "content",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18467/v1/engagement/service-times/save", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
      },
      body: "a".repeat(131072),
    });
    expect(response.status).toBe(200);
    expect(calls).toBe(1);
  });

  it("131,073 bytes to /v1/engagement/service-times/save gets 413 with empty body and Content-Length 0", async () => {
    const env = envFor(18468);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/service-times/save",
          surface: "tenant",
          billing: "write",
          largeBody: "content",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18468/v1/engagement/service-times/save", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
      },
      body: "a".repeat(131073),
    });
    expect(response.status).toBe(413);
    expect(response.headers.get("content-length")).toBe("0");
    expect(await response.text()).toBe("");
    expect(calls).toBe(0);
  });

  it("a bulletin save with 100,000 three-byte characters of html is accepted past the gate", async () => {
    const env = envFor(18495);
    let received = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/bulletins/save",
          surface: "tenant",
          billing: "write",
          largeBody: "bulletin",
          handle: async (request) => {
            received = (await request.text()).length;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const body = JSON.stringify({ html: "\u20ac".repeat(100_000) });
    expect(new TextEncoder().encode(body).length).toBeGreaterThan(131_072);
    const response = await fetch("http://127.0.0.1:18495/v1/engagement/bulletins/save", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
      },
      body,
    });
    expect(response.status).toBe(200);
    expect(received).toBeGreaterThan(100_000);
  });

  it("a bulletin save body over 1 MiB gets 413, and 1 MiB exactly is accepted", async () => {
    const env = envFor(18496);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/bulletins/save",
          surface: "tenant",
          billing: "write",
          largeBody: "bulletin",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);
    const send = (size: number) =>
      fetch("http://127.0.0.1:18496/v1/engagement/bulletins/save", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": env.API_HOSTNAME,
        },
        body: "a".repeat(size),
      });
    expect((await send(1_048_576)).status).toBe(200);
    const over = await send(1_048_577);
    expect(over.status).toBe(413);
    expect(over.headers.get("content-length")).toBe("0");
    expect(calls).toBe(1);
  });

  it("the save route on the webhooks hostname rejects a 4097-byte body with 400", async () => {
    const env = envFor(18469);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/service-times/save",
          surface: "tenant",
          billing: "write",
          largeBody: "content",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const response = await fetch("http://127.0.0.1:18469/v1/engagement/service-times/save", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.WEBHOOKS_HOSTNAME,
      },
      body: "a".repeat(4097),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(calls).toBe(0);
  });

  it("a 6,000-byte body to the save path is accepted on API hostname but rejected with 400 on auth, ops, webhooks, and unknown hostnames", async () => {
    const env = envFor(18470);
    let calls = 0;
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "POST",
          pattern: "/v1/engagement/service-times/save",
          surface: "tenant",
          billing: "write",
          largeBody: "content",
          handle: () => {
            calls += 1;
            return new Response(null, { status: 200 });
          },
        },
      ],
    });
    servers.push(server);
    await listening(server);

    // 1. API hostname: 6,000 bytes reaches the handler (status 200)
    const apiResponse = await fetch("http://127.0.0.1:18470/v1/engagement/service-times/save", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-community-hub-hostname": env.API_HOSTNAME,
      },
      body: "a".repeat(6000),
    });
    expect(apiResponse.status).toBe(200);
    expect(calls).toBe(1);

    // 2. Auth, ops, webhooks, and unknown hostnames: limited to 4,096 and rejected with 400
    const nonApiHostnames = [
      env.AUTH_HOSTNAME,
      env.OPS_HOSTNAME,
      env.WEBHOOKS_HOSTNAME,
      "unknown.au.example.test",
    ];

    for (const hostname of nonApiHostnames) {
      const response = await fetch("http://127.0.0.1:18470/v1/engagement/service-times/save", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": hostname,
        },
        body: "a".repeat(6000),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toBe("");
    }

    // Still only 1 call from the API hostname request
    expect(calls).toBe(1);
  });

  it("writes every Set-Cookie value", async () => {
    const env = envFor(18466);
    const server = startServer({
      env,
      routes: [
        health,
        {
          method: "GET",
          pattern: "/cookies",
          surface: "tenant",
          billing: "exempt",
          handle: () => {
            const headers = new Headers();
            headers.set("content-type", "text/plain");
            headers.append("set-cookie", "alpha=one; Path=/; HttpOnly");
            headers.append("set-cookie", "beta=two; Path=/; HttpOnly");
            return new Response("ok", { status: 200, headers });
          },
        },
        {
          method: "GET",
          pattern: "/no-cookies",
          surface: "tenant",
          billing: "exempt",
          handle: () =>
            new Response("plain", {
              status: 200,
              headers: {
                "content-type": "text/plain",
                "x-custom-header": "test-value",
              },
            }),
        },
      ],
    });
    servers.push(server);
    await listening(server);

    const cookieResponse = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = http.get(
        "http://127.0.0.1:18466/cookies",
        {
          headers: { "x-community-hub-hostname": env.API_HOSTNAME },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
    });

    expect(cookieResponse.statusCode).toBe(200);
    expect(cookieResponse.headers["content-type"]).toBe("text/plain");
    expect(cookieResponse.headers["set-cookie"]).toEqual([
      "alpha=one; Path=/; HttpOnly",
      "beta=two; Path=/; HttpOnly",
    ]);

    const plainResponse = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = http.get(
        "http://127.0.0.1:18466/no-cookies",
        {
          headers: { "x-community-hub-hostname": env.API_HOSTNAME },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
    });

    expect(plainResponse.statusCode).toBe(200);
    expect(plainResponse.headers["set-cookie"]).toBeUndefined();
    expect(plainResponse.headers["content-type"]).toBe("text/plain");
    expect(plainResponse.headers["x-custom-header"]).toBe("test-value");
  });
});

// Sent with `http.request` and a raw `path`: `fetch` tidies a path before it leaves.
describe("an address that is not written plainly", () => {
  const PORT = 18590;
  const API = "au.api.example.test";
  const AUTH = "auth.au.example.test";
  const WEBHOOKS = "webhooks.au.example.test";
  const OPS = "ops.au.example.test";
  const PARISH = "st-marys.example.test";
  const calls: string[] = [];
  let server: ReturnType<typeof startServer>;

  const route = (method: string, pattern: string, over: Partial<GateRoute> = {}): GateRoute => ({
    method,
    pattern,
    surface: "tenant",
    billing: "exempt",
    handle: (request) => {
      calls.push(new URL(request.url).pathname);
      return new Response(null, { status: 204 });
    },
    ...over,
  });

  beforeAll(async () => {
    server = startServer({
      env: { ...envFor(PORT), COMMUNITY_HOST_ZONE: "example.test" },
      routes: [
        health,
        route("POST", "/v1/auth/email-otp/start"),
        route("GET", "/v1/things"),
        route("POST", "/v1/stripe/webhook", { largeBody: "webhooks" }),
        route("GET", "/api/events/{id}", { compat: true }),
        route("GET", "/v1/public/giving/checkouts/{session_id}"),
      ],
    });
    await listening(server);
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    calls.length = 0;
  });

  function send(method: string, rawPath: string, host: string | undefined, body?: string) {
    return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: PORT,
            method,
            path: rawPath,
            agent: false,
            headers: {
              ...(host === undefined ? {} : { "x-community-hub-hostname": host }),
              ...(body === undefined ? {} : { "content-length": Buffer.byteLength(body) }),
            },
          },
          (res) => {
            let text = "";
            res.on("data", (chunk) => (text += String(chunk)));
            res.on("end", () => {
              const headers: Record<string, unknown> = { ...res.headers };
              delete headers.date;
              resolve({ status: res.statusCode ?? 0, headers, body: text });
            });
          },
        );
        req.on("error", reject);
        req.end(body);
      },
    );
  }

  const ODD = [
    "/v1/x/../auth/email-otp/start",
    "/v1/./auth/email-otp/start",
    "/v1/x/%2e%2e/auth/email-otp/start",
    "/v1/x/.%2E/auth/email-otp/start",
    "/v1/%2e/auth/email-otp/start",
    "/v1\\auth/email-otp/start",
    "/v1/auth/email-otp\\start",
    "/x/../v1/auth/email-otp/start?a=1",
    "/v1/auth/email-otp/start#x",
    "http://127.0.0.1/v1/auth/email-otp/start",
    "*",
  ];

  it.each(ODD)("answers %s as an unknown route, and calls no handler", async (odd) => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      for (const method of ["POST", "GET", "OPTIONS", "DELETE", "TRACE"]) {
        const unknown = await send("GET", "/v1/nothing-here", AUTH);
        expect(unknown.status).toBe(404);
        expect(await send(method, odd, AUTH), method).toEqual(unknown);
      }
    } finally {
      spy.mockRestore();
    }
    expect(calls).toEqual([]);
    expect(writes.join("")).not.toContain("email-otp");
  });

  it.each([API, OPS, PARISH, "nope.example.test", undefined])(
    "gives the same headers as an unknown route on %s",
    async (host) => {
      const unknown = await send("GET", "/v1/nothing-here", host);
      expect(unknown.status).toBe(404);
      expect(await send("POST", "/v1/x/../things", host)).toEqual(unknown);
    },
  );

  it("answers an odd address with a small body as an unknown route", async () => {
    const res = await send("POST", "/v1/x/../auth/email-otp/start", AUTH, "a".repeat(4096));
    expect(res.status).toBe(404);
    expect(calls).toEqual([]);
  });

  // Sends a 200 KB body and reports the answer, and how much of it the server took off the socket.
  async function sendBigBody(method: string, rawPath: string) {
    const accepted = new Promise<net.Socket>((resolve) => server.once("connection", resolve));
    const socket = net.connect(PORT, "127.0.0.1");
    let received = "";
    socket.on("data", (chunk) => (received += chunk.toString()));
    socket.on("error", () => {});
    socket.write(
      `${method} ${rawPath} HTTP/1.1\r\nHost: x\r\nx-community-hub-hostname: ${AUTH}\r\n` +
        `Content-Length: 204800\r\n\r\n${"a".repeat(204_800)}`,
    );
    const serverSide = await accepted;
    await new Promise((resolve) => setTimeout(resolve, 300));
    socket.destroy();
    return { status: received.split("\r\n")[0], readItAll: serverSide.bytesRead >= 204_800 };
  }

  it.each(["POST", "DELETE"])(
    "stops reading an odd %s over the body limit, as an ordinary POST does",
    async (method) => {
      const ordinary = await sendBigBody("POST", "/v1/nothing-here");
      expect(ordinary).toEqual({ status: "HTTP/1.1 400 Bad Request", readItAll: false });
      expect(await sendBigBody(method, "/v1/x/../auth/email-otp/start")).toEqual(ordinary);
      expect(calls).toEqual([]);
    },
  );

  it.each(["a%20b", "caf%C3%A9"])("lets the encoded id %s reach its route", async (id) => {
    const path = `/v1/public/giving/checkouts/${id}`;
    expect((await send("GET", path, API)).status).toBe(204);
    expect(calls).toEqual([path]);
  });

  it.each([
    ["POST", "/v1/auth/email-otp/start", AUTH, "/v1/auth/email-otp/start"],
    ["POST", "/v1/auth/email-otp/start?next=/a/../b", AUTH, "/v1/auth/email-otp/start"],
    ["GET", "/v1/things?q=..%2F\\", API, "/v1/things"],
    ["GET", "/api/events/0b9f6c1e-2b7a-4f0e-9a57-1d2c3b4a5e6f", PARISH, undefined],
  ])("still serves %s %s", async (method, sent, host, served) => {
    expect((await send(method, sent, host)).status).toBe(204);
    expect(calls).toEqual([served ?? sent]);
  });

  it("still takes a large webhook body", async () => {
    const res = await send("POST", "/v1/stripe/webhook", WEBHOOKS, "a".repeat(10_240));
    expect(res.status).toBe(204);
    expect(calls).toEqual(["/v1/stripe/webhook"]);
  });

  it("still answers the health check, with no hostname", async () => {
    expect((await send("GET", "/health", undefined)).status).toBe(200);
  });
});
