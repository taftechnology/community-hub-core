import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  APPLE_APP_SITE_ASSOCIATION,
  ASSET_LINKS,
  appLinkRoutes,
  type AppLinkRouteDeps,
} from "./app-link-routes.js";
import { readServiceEnv } from "./env.js";
import { createGate, type GateRoute } from "./gate.js";
import { productionRoutes } from "./index.js";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

const ZONE = "example.test";
const HOSTS = {
  api: "au.api.example.test",
  auth: "auth.au.example.test",
  webhooks: "webhooks.au.example.test",
  ops: "ops.au.example.test",
};
const FINGERPRINTS = ["AA", "0B"].map((byte) => Array.from({ length: 32 }, () => byte).join(":"));
const APP_PASSKEY = {
  iosAppId: "ABCDE12345.test.example.parishhub",
  androidPackage: "test.example.parishhub",
  androidCertSha256: FINGERPRINTS,
};

const BODIES: Record<string, unknown> = {
  [APPLE_APP_SITE_ASSOCIATION]: { webcredentials: { apps: [APP_PASSKEY.iosAppId] } },
  [ASSET_LINKS]: [
    {
      relation: [
        "delegate_permission/common.handle_all_urls",
        "delegate_permission/common.get_login_creds",
      ],
      target: {
        namespace: "android_app",
        package_name: APP_PASSKEY.androidPackage,
        sha256_cert_fingerprints: FINGERPRINTS,
      },
    },
  ],
};

const PATHS = [APPLE_APP_SITE_ASSOCIATION, ASSET_LINKS];

function gateOf(routes: readonly GateRoute[]) {
  const gate = createGate({
    hostnames: HOSTS,
    communityHostZone: ZONE,
    routes,
    info: () => undefined,
  });
  return (host: string, pathname: string, method = "GET") =>
    gate({
      request: new Request(`https://api.test${pathname}`, {
        method,
        headers: { "x-community-hub-hostname": host },
      }),
      remoteAddress: "10.0.0.8",
    });
}

const call = (deps: AppLinkRouteDeps) => gateOf(appLinkRoutes(deps));

describe("the two app link files", () => {
  it("are the two well-known paths", () => {
    expect(PATHS).toEqual([
      "/.well-known/apple-app-site-association",
      "/.well-known/assetlinks.json",
    ]);
  });

  it.each(PATHS)("serves %s on the directory host, exactly, cached for an hour", async (file) => {
    const response = await call({ appPasskey: APP_PASSKEY })(ZONE, file);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(response.headers.get("location")).toBeNull();
    expect(await response.json()).toEqual(BODIES[file]);
  });

  it.each(PATHS)("answers 404 for %s when the settings are unset", async (file) => {
    const response = await call({ appPasskey: undefined })(ZONE, file);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe("");
  });

  it.each(
    PATHS.flatMap((file) =>
      [...Object.values(HOSTS), "st-example.example.test"].map((host) => [file, host] as const),
    ),
  )("answers 404 for %s on %s", async (file, host) => {
    const response = await call({ appPasskey: APP_PASSKEY })(host, file);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
  });

  it("is wired from the service settings into the production routes", async () => {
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
        COMMUNITY_HOST_ZONE: ZONE,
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
        APP_PASSKEY_IOS_APP_ID: APP_PASSKEY.iosAppId,
        APP_PASSKEY_ANDROID_PACKAGE: APP_PASSKEY.androidPackage,
        APP_PASSKEY_ANDROID_CERT_SHA256: FINGERPRINTS.join(","),
      },
      pem,
    );
    if (!read.ok) {
      throw new Error("test env rejected");
    }
    const get = gateOf(productionRoutes(read.env, pem));
    for (const file of PATHS) {
      expect(await (await get(ZONE, file)).json()).toEqual(BODIES[file]);
    }
  });
});
