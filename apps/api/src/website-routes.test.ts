import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { TEST_KEYS, signedRequest } from "@community-hub/website-jellycube/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  createAppSql: vi.fn(),
  createIdentitySql: vi.fn(),
  createPlatformSql: vi.fn(),
}));
vi.mock("@community-hub/db", async () => ({
  ...(await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db")),
  ...db,
}));

import { readServiceEnv } from "./env.js";
import { WEBSITE_PATHS } from "./gate.js";
import { productionRoutes } from "./index.js";
import { startServer } from "./server.js";

// The routes as production builds them, over real HTTP. The database is a stand-in that fails.

const API = "au.api.example.test";
const COMMUNITY = "00000000-0000-4000-8000-0000000000aa";
const LIST = "/collections/engagement.events/items";
const PATHS = ["/collections", LIST, `${LIST}/00000000-0000-4000-8000-0000000000bb`];
const KEYS = {
  JELLYCUBE_API_URL: TEST_KEYS.apiUrl,
  JELLYCUBE_HOST_ID: TEST_KEYS.hostId,
  JELLYCUBE_KEY_ID: TEST_KEYS.keyId,
  JELLYCUBE_KEY_SECRET: TEST_KEYS.keySecret,
  JELLYCUBE_TEMPLATE_ID: "template-1",
};
const pem = readFileSync(
  new URL("../certs/rds-ap-southeast-2-bundle.pem", import.meta.url),
  "utf8",
);

function serviceEnv(over: Record<string, string>) {
  const secret = (name: string) =>
    `arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:${name}`;
  const read = readServiceEnv(
    {
      PORT: "18456",
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME: API,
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
      APP_SECRET_ARN: secret("app"),
      IDENTITY_SECRET_ARN: secret("identity"),
      PLATFORM_SECRET_ARN: secret("platform"),
      ...over,
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return { ...read.env, PORT: 0 };
}

const servers: ReturnType<typeof startServer>[] = [];

async function serve(over: Record<string, string>) {
  const env = serviceEnv(over);
  const server = startServer({
    env,
    routes: productionRoutes(env, pem),
    signals: { on: () => undefined },
    host: "127.0.0.1",
  });
  servers.push(server);
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  }
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** Sends the request as the gateway would, to the hostname given. */
  return async (request: Request, host = API, method = "GET") => {
    const { pathname, search } = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set("x-community-hub-hostname", host);
    return fetch(`${base}${pathname}${search}`, { method, headers });
  };
}

const signed = (path: string) =>
  signedRequest({ path, communityId: COMMUNITY, publicUrl: `https://${API}` });
const unsigned = (path: string) => new Request(`https://${API}/jellycube${path}`);

function noDatabase(): void {
  for (const open of Object.values(db)) {
    expect(open).not.toHaveBeenCalled();
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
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

describe("the website reads in production's own wiring", () => {
  it("answers 404 on all three, signed or not, while the keys are not set", async () => {
    const send = await serve({});
    for (const path of PATHS) {
      for (const request of [await signed(path), unsigned(path)]) {
        const response = await send(request);
        expect(response.status, path).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).toBe("");
      }
    }
    noDatabase();
  });

  it("checks the signature before it opens the database", async () => {
    const send = await serve(KEYS);
    for (const path of PATHS) {
      const response = await send(unsigned(path));
      expect(response.status, path).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    // The list of collections is the same for every community, so it needs no database.
    expect((await send(await signed("/collections"))).status).toBe(200);
    noDatabase();
  });

  it("answers 500 when the database fails, and logs no community, message or secret", async () => {
    db.createPlatformSql.mockReturnValue(() => {
      throw Object.assign(new RangeError("SECRET row"), { code: "57P01" });
    });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const send = await serve(KEYS);
    for (const path of PATHS.slice(1)) {
      const response = await send(await signed(`${path}?cursor=SECRETCURSOR`));
      expect(response.status, path).toBe(500);
      expect(await response.text()).not.toContain("SECRET");
    }
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const faults = logged.filter((line) => line.message === "website.fault");
    const requests = logged.filter((line) => line.message === "request");
    expect(requests.map((line) => [line.path, line.status])).toEqual([
      [WEBSITE_PATHS[1], 500],
      [WEBSITE_PATHS[2], 500],
    ]);
    // Each fault has its request's id, which is how the two lines are put together.
    expect(faults).toEqual(
      requests.map((line) => ({
        level: "info",
        message: "website.fault",
        requestId: line.requestId,
        errorClass: "RangeError",
        errorCode: "57P01",
      })),
    );
    const all = lines.join("\n");
    for (const secret of [COMMUNITY, "SECRET", TEST_KEYS.keySecret, TEST_KEYS.keyId]) {
      expect(all, secret).not.toContain(secret);
    }
  });

  it("serves nothing else under /jellycube, no other method and no other hostname", async () => {
    const send = await serve(KEYS);
    for (const path of ["", "/", "/token", "/theme", "/islands", "/webhooks", "/collections/"]) {
      expect((await send(await signed(path))).status, path).toBe(404);
    }
    for (const method of ["POST", "PUT", "DELETE"]) {
      expect((await send(await signed("/collections"), API, method)).status, method).toBe(404);
    }
    for (const host of ["auth.au", "webhooks.au", "ops.au"]) {
      const response = await send(await signed("/collections"), `${host}.example.test`);
      expect(response.status, host).toBe(404);
    }
    noDatabase();
  });
});
