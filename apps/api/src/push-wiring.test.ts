import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "@community-hub/observability";
import { describe, expect, it } from "vitest";

import { readServiceEnv } from "./env.js";
import { bindServices } from "./index.js";
import { testKeys } from "./testing.js";

// What the service does with PUSH_KEYS. Nothing here listens, connects or sends.

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

function env(extra: Record<string, string> = {}) {
  const names = ["PGPASSWORD_APP", "PGPASSWORD_IDENTITY", "PGPASSWORD_PLATFORM"];
  const arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:synthetic";
  const read = readServiceEnv(
    {
      PORT: "18456",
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
      ...Object.fromEntries(names.map((name) => [name, "synthetic"])),
      ENVELOPE_KEY_ARN: `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`,
      APP_SECRET_ARN: arn,
      IDENTITY_SECRET_ARN: arn,
      PLATFORM_SECRET_ARN: arn,
      ...extra,
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("test env rejected");
  }
  return read.env;
}

function bound(extra: Record<string, string> = {}) {
  const lines: string[] = [];
  const logger = createLogger({ write: (line: string) => lines.push(line) });
  return { lines, services: bindServices(env(extra), pem, logger) };
}

describe("PUSH_KEYS", () => {
  it("leaves the service running with push off when malformed, and logs one line", () => {
    const value = `{"apple": "synthetic-not-a-key`;
    const { lines, services } = bound({ PUSH_KEYS: value });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("push_keys_invalid");
    expect(lines[0]).not.toContain("synthetic-not-a-key");
    // What is already waiting still ends.
    expect(services.pushTimer).toBeDefined();
  });

  it("says nothing when the keys are whole or absent", () => {
    const whole = bound({ PUSH_KEYS: testKeys().json });
    expect(whole.lines).toEqual([]);
    expect(whole.services.pushTimer).toBeDefined();
    const none = bound();
    expect(none.lines).toEqual([]);
    expect(none.services.pushTimer).toBeUndefined();
  });
});
