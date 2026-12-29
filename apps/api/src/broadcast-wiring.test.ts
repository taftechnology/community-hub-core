import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

// What the service builds for Broadcast Messages with the switch on and off. The sender, the timer,
// the adapter and the server are stand-ins: nothing listens, connects or sends.

const made = vi.hoisted(() => ({
  mail: vi.fn(() => ({ send: async () => "sent" as const })),
  sender: vi.fn<(options: unknown) => object>(() => ({})),
  timer: vi.fn<(options: unknown) => object>(() => ({})),
  server: vi.fn<(options: unknown) => object>(() => ({})),
  publisher: vi.fn<(options: unknown) => object>(() => ({})),
  newsletter: vi.fn<(deps: unknown) => []>(() => []),
  payments: vi.fn<(options: unknown) => object>(() => ({})),
}));

vi.mock("./mail/ses-bulk-mail.js", () => ({ createSesBulkMail: made.mail }));
vi.mock("./broadcast-sender.js", () => ({
  createApiBroadcastSender: made.sender,
  startBroadcastTimer: made.timer,
}));
vi.mock("./newsletter-routes.js", () => ({ newsletterRoutes: made.newsletter }));
vi.mock("./membership-payments-timer.js", () => ({
  startMembershipPaymentsTimer: made.payments,
}));
vi.mock("./bulletin-timer.js", () => ({ startBulletinTimer: made.publisher }));
vi.mock("./server.js", async () => ({
  ...(await vi.importActual<typeof import("./server.js")>("./server.js")),
  startServer: made.server,
}));

import { readServiceEnv } from "./env.js";
import { bindServices, run } from "./index.js";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

function source(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PORT: "18455",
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
    MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
    SES_CONFIGURATION_SET: "community-hub-test",
    ...extra,
  };
}

function env(extra: Record<string, string> = {}) {
  const read = readServiceEnv(source(extra), pem);
  if (!read.ok) {
    throw new Error("test env rejected");
  }
  return read.env;
}

// What `run` handed the server to start once it listens.
function background(): (() => unknown) | undefined {
  return (made.server.mock.calls[0]?.[0] as { background?: () => unknown }).background;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("the switch off", () => {
  it("builds no mail adapter, sender or timer, and tells the routes", () => {
    expect(run(source(), pem, [])).toBe(0);
    // Only the membership payments timer, which waits for no switch, has anything to run.
    background()?.();
    expect(made.payments).toHaveBeenCalledTimes(1);
    expect(bindServices(env(), pem).broadcasts.enabled()).toBe(false);
    expect(made.mail).not.toHaveBeenCalled();
    expect(made.sender).not.toHaveBeenCalled();
    expect(made.timer).not.toHaveBeenCalled();
  });

  it("still publishes scheduled bulletins on time, where files are set up", () => {
    const files = {
      FILES_BUCKET: "synthetic-private-files",
      PUBLIC_FILES_BUCKET: "synthetic-public-files",
      PUBLIC_FILES_BASE_URL: "https://files.example.test",
      PUBLIC_FILES_DISTRIBUTION_ID: "E2SYNTHETIC123",
    };
    expect(run(source(files), pem, [])).toBe(0);
    expect(made.publisher).not.toHaveBeenCalled();
    background()?.();
    expect(made.publisher).toHaveBeenCalledTimes(1);
    expect(made.timer).not.toHaveBeenCalled();
    expect(made.mail).not.toHaveBeenCalled();
  });
});

describe("the switch on", () => {
  const on = { BROADCAST_MAIL_ENABLED: "true", BULK_MAIL_PER_SECOND: "7" };

  it("starts nothing until the server says it is listening", () => {
    expect(run(source(on), pem, [])).toBe(0);
    expect(made.timer).not.toHaveBeenCalled();
    expect(made.sender).not.toHaveBeenCalled();

    background()?.();
    expect(made.timer).toHaveBeenCalledTimes(1);
    expect(made.mail).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "no-reply@mail.example.test",
        configurationSet: "community-hub-test",
      }),
    );
    expect(made.sender).toHaveBeenCalledWith(
      expect.objectContaining({
        unsubscribeBaseUrl: "https://au.api.example.test",
        mailPerSecond: 7,
        brake: expect.objectContaining({ holds: expect.any(Function) }),
      }),
    );
    // No client is handed in, so the adapter's own, without retries, is the one used.
    expect(made.mail.mock.calls[0]).not.toContainEqual(
      expect.objectContaining({ client: expect.anything() }),
    );
    expect(bindServices(env(on), pem).broadcasts.enabled()).toBe(true);
  });

  it("gives the newsletter routes and the sender one brake, so their mail is counted together", () => {
    expect(run(source(on), pem, [])).toBe(0);
    background()?.();
    const routes = made.newsletter.mock.calls[0]?.[0] as { brake: unknown };
    const sender = made.sender.mock.calls[0]?.[0] as { brake: unknown };
    expect(routes.brake).toBeDefined();
    expect(routes.brake).toBe(sender.brake);
  });

  it("isn't started by building the routes", () => {
    bindServices(env(on), pem);
    expect(made.timer).not.toHaveBeenCalled();
  });
});
