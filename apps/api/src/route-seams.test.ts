import { readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { readServiceEnv } from "./env.js";
import type { GateRoute } from "./gate.js";
import { bindServices, buildRoutes, productionRoutes } from "./index.js";
import { startServer } from "./server.js";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

function source(): NodeJS.ProcessEnv {
  return {
    PORT: "18454",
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
  };
}

function serviceEnv() {
  const read = readServiceEnv(source(), pem);
  if (!read.ok) {
    throw new Error("test env rejected");
  }
  return read.env;
}

function routeLines(routes: readonly GateRoute[]): string {
  return `${routes.map((r) => `${r.method} ${r.pattern} ${r.surface} ${r.billing}`).join("\n")}\n`;
}

describe("production route table", () => {
  it("is the committed list, in order", async () => {
    await expect(routeLines(productionRoutes(serviceEnv(), pem))).toMatchFileSnapshot(
      "./__snapshots__/production-routes.txt",
    );
  });
});

describe("notice routes in the production table", () => {
  const noticeRoutes = () =>
    productionRoutes(serviceEnv(), pem).filter((r) =>
      r.pattern.startsWith("/v1/engagement/notices/"),
    );

  it("pin 71: the sixteen notice routes are POST tenant routes, six reads and ten writes, as listed", () => {
    expect(noticeRoutes().map((r) => `${r.method} ${r.pattern} ${r.surface} ${r.billing}`)).toEqual(
      [
        "POST /v1/engagement/notices/list tenant read",
        "POST /v1/engagement/notices/recent tenant read",
        "POST /v1/engagement/notices/get tenant read",
        "POST /v1/engagement/notices/view tenant read",
        "POST /v1/engagement/notices/export tenant read",
        "POST /v1/engagement/notices/create tenant write",
        "POST /v1/engagement/notices/update tenant write",
        "POST /v1/engagement/notices/duplicate tenant write",
        "POST /v1/engagement/notices/delete tenant write",
        "POST /v1/engagement/notices/deleted/list tenant read",
        "POST /v1/engagement/notices/restore tenant write",
        "POST /v1/engagement/notices/delete-now tenant write",
        "POST /v1/engagement/notices/approve tenant write",
        "POST /v1/engagement/notices/reject tenant write",
        "POST /v1/engagement/notices/pin tenant write",
        "POST /v1/engagement/notices/unpin tenant write",
      ],
    );
  });

  it("pin 72: no notice path carries an id, a name or a path parameter", () => {
    const routes = noticeRoutes();
    expect(routes).toHaveLength(16);
    for (const route of routes) {
      expect(route.method, route.pattern).toBe("POST");
      expect(route.pattern, route.pattern).toMatch(
        /^\/v1\/engagement\/notices\/(?:deleted\/)?[a-z]+(?:-now)?$/,
      );
      expect(route.pattern, route.pattern).not.toMatch(/[:{}]|[0-9a-f]{8}-/);
    }
  });
});

describe("event routes in the production table", () => {
  const eventRoutes = () =>
    productionRoutes(serviceEnv(), pem).filter((r) =>
      r.pattern.startsWith("/v1/engagement/events/"),
    );

  it("pin 106: the seventeen event routes are POST tenant routes, eight reads and nine writes, with no id or path parameter", () => {
    const routes = eventRoutes();
    expect(routes.map((r) => `${r.method} ${r.pattern} ${r.surface} ${r.billing}`)).toEqual([
      "POST /v1/engagement/events/list tenant read",
      "POST /v1/engagement/events/recent tenant read",
      "POST /v1/engagement/events/get tenant read",
      "POST /v1/engagement/events/view tenant read",
      "POST /v1/engagement/events/export tenant read",
      "POST /v1/engagement/events/create tenant write",
      "POST /v1/engagement/events/update tenant write",
      "POST /v1/engagement/events/unpublish tenant write",
      "POST /v1/engagement/events/duplicate tenant write",
      "POST /v1/engagement/events/delete tenant write",
      "POST /v1/engagement/events/deleted/list tenant read",
      "POST /v1/engagement/events/restore tenant write",
      "POST /v1/engagement/events/delete-now tenant write",
      "POST /v1/engagement/events/rsvps/list tenant read",
      "POST /v1/engagement/events/rsvps/export tenant read",
      "POST /v1/engagement/events/rsvps/add tenant write",
      "POST /v1/engagement/events/rsvps/delete tenant write",
    ]);
    expect(routes).toHaveLength(17);
    for (const route of routes) {
      expect(route.method, route.pattern).toBe("POST");
      expect(route.pattern, route.pattern).toMatch(
        /^\/v1\/engagement\/events\/(?:rsvps\/|deleted\/)?[a-z-]+$/,
      );
      expect(route.pattern, route.pattern).not.toMatch(/[:{}]|[0-9a-f]{8}-/);
    }
  });
});

describe("forms staff routes in the production table", () => {
  it("pin 90: the fifteen staff forms routes are POST tenant routes, five reads and ten writes, with no id or path parameter", () => {
    const routes = productionRoutes(serviceEnv(), pem).filter((r) =>
      r.pattern.startsWith("/v1/forms/"),
    );
    expect(routes.map((r) => `${r.method} ${r.pattern} ${r.surface} ${r.billing}`)).toEqual([
      "POST /v1/forms/list tenant read",
      "POST /v1/forms/get tenant read",
      "POST /v1/forms/create tenant write",
      "POST /v1/forms/save-draft tenant write",
      "POST /v1/forms/publish tenant write",
      "POST /v1/forms/set-status tenant write",
      "POST /v1/forms/duplicate tenant write",
      "POST /v1/forms/delete tenant write",
      "POST /v1/forms/deleted/list tenant read",
      "POST /v1/forms/restore tenant write",
      "POST /v1/forms/delete-now tenant write",
      "POST /v1/forms/recipient-candidates tenant read",
      "POST /v1/forms/origins/get tenant read",
      "POST /v1/forms/origins/save tenant write",
      "POST /v1/forms/install-ready-made tenant write",
    ]);
    for (const route of routes) {
      expect(route.method, route.pattern).toBe("POST");
      expect(route.pattern, route.pattern).not.toMatch(/[:{}]|[0-9a-f]{8}-/);
    }
  });
});

describe("enquiries routes in the production table", () => {
  it("pin 90: the nine enquiries routes are POST tenant routes, eight reads and one write, with no id or path parameter", () => {
    const routes = productionRoutes(serviceEnv(), pem).filter((r) =>
      r.pattern.startsWith("/v1/enquiries/"),
    );
    expect(routes.map((r) => `${r.method} ${r.pattern} ${r.surface} ${r.billing}`)).toEqual([
      "POST /v1/enquiries/list tenant read",
      "POST /v1/enquiries/summary tenant read",
      "POST /v1/enquiries/recent tenant read",
      "POST /v1/enquiries/get tenant read",
      "POST /v1/enquiries/export tenant read",
      "POST /v1/enquiries/delete tenant write",
      "POST /v1/enquiries/attachment/open tenant read",
      "POST /v1/enquiries/child-field/view tenant read",
      "POST /v1/enquiries/child-attachment/open tenant read",
    ]);
    for (const route of routes) {
      expect(route.method, route.pattern).toBe("POST");
      expect(route.pattern, route.pattern).not.toMatch(/[:{}]|[0-9a-f]{8}-/);
    }
  });
});

describe("buildRoutes", () => {
  it("holds the production list in the same order, with the static routes last", () => {
    const env = serviceEnv();
    const staticRoute: GateRoute = {
      method: "GET",
      pattern: "/static-probe",
      surface: "all",
      billing: "exempt",
      handle: () => new Response(null, { status: 204 }),
    };
    const built = buildRoutes(bindServices(env, pem), [staticRoute]);
    expect(built.at(-1)).toBe(staticRoute);
    expect(routeLines(built.slice(0, -1))).toBe(routeLines(productionRoutes(env, pem)));
  });
});

describe("startServer host", () => {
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

  async function started(host?: string): Promise<AddressInfo> {
    const env = { ...serviceEnv(), PORT: 0 };
    const server = startServer({
      env,
      routes: productionRoutes(env, pem),
      signals: { on: () => undefined },
      ...(host === undefined ? {} : { host }),
    });
    servers.push(server);
    if (!server.listening) {
      await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    }
    return server.address() as AddressInfo;
  }

  it("binds every interface when no host is given, as production does", async () => {
    expect((await started()).address).toBe("0.0.0.0");
  });

  it("binds loopback when given 127.0.0.1", async () => {
    expect((await started("127.0.0.1")).address).toBe("127.0.0.1");
  });
});

describe("the image stays free of tooling", () => {
  // `pnpm deploy --prod` needs the network and the whole workspace, so this pins its two inputs:
  // the package's dependency lists and the source it compiles. Neither may reach into tooling/.
  const apiRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

  it("lists no tooling package or tooling path in any dependency kind", () => {
    const manifest = JSON.parse(readFileSync(path.join(apiRoot, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    const kinds = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const;
    for (const kind of kinds) {
      const deps = (manifest[kind] ?? {}) as Record<string, string>;
      for (const [name, range] of Object.entries(deps)) {
        expect(name).not.toBe("@community-hub/local-stack");
        expect(name).not.toBe("@community-hub/proof");
        expect(`${name} ${range}`).not.toContain("tooling/");
      }
    }
  });

  it("imports nothing from tooling/ in any source file", () => {
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(".ts") && entry.name !== "route-seams.test.ts") {
          const text = readFileSync(full, "utf8");
          if (/from\s+["'][^"']*(tooling\/|@community-hub\/(local-stack|proof))/.test(text)) {
            offenders.push(path.relative(apiRoot, full));
          }
        }
      }
    };
    walk(path.join(apiRoot, "src"));
    expect(offenders).toEqual([]);
  });
});

// The gateway has a low cap for the two sign-in prefixes (infra/modules/aws-ingress), so a flood of
// sign-ins cannot use up the staff's. A new /v1/auth/ route goes on one of these two lists.
describe("sign-in routes and the gateway's low cap", () => {
  const LOW = ["/v1/auth/email-otp/", "/v1/auth/passkey/authenticate/"];
  const auth = () =>
    productionRoutes(serviceEnv(), pem).filter((r) => r.pattern.startsWith("/v1/auth/"));
  const isLow = (pattern: string) => LOW.some((prefix) => pattern.startsWith(prefix));

  it("has every route that starts a sign-in under a low prefix", () => {
    expect(
      auth()
        .filter((r) => isLow(r.pattern))
        .map((r) => `${r.method} ${r.pattern}`),
    ).toEqual([
      "POST /v1/auth/email-otp/start",
      "POST /v1/auth/email-otp/verify",
      "POST /v1/auth/passkey/authenticate/options",
      "POST /v1/auth/passkey/authenticate/verify",
    ]);
  });

  it("has only routes that need a token or a one-use code outside them", () => {
    expect(
      auth()
        .filter((r) => !isLow(r.pattern))
        .map((r) => r.pattern),
    ).toEqual([
      "/v1/auth/passkey/register/options",
      "/v1/auth/passkey/register/verify",
      "/v1/auth/session/refresh",
      "/v1/auth/session/end",
      "/v1/auth/support-session/claim",
      "/v1/auth/second-factor/verify",
      "/v1/auth/second-factor/passkey/options",
      "/v1/auth/second-factor/passkey/verify",
      "/v1/auth/second-factor/setup-code",
      "/v1/auth/second-factor/totp/start",
      "/v1/auth/second-factor/totp/confirm",
      "/v1/auth/second-factor/fresh",
      "/v1/auth/second-factor/fresh/passkey/options",
      "/v1/auth/second-factor/fresh/passkey/verify",
      "/v1/auth/second-factor",
      "/v1/auth/second-factor/totp/remove",
      "/v1/auth/second-factor/passkeys/remove",
      "/v1/auth/second-factor/backup-codes",
    ]);
  });
});
