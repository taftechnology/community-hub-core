import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "@community-hub/observability";
import { OtpMailUnavailable } from "@community-hub/identity";
import { SupportReceiptMailUnavailable } from "@community-hub/support";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { BillingReadOnly, BillingUnavailable } from "@community-hub/billing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const accessMock = vi.hoisted(() => ({
  holdsAnyGrant: vi.fn(),
  holdsPermission: vi.fn(),
  createInvitation: vi.fn(),
}));
const billingMock = vi.hoisted(() => ({
  assertWritable: vi.fn(),
  readAccount: vi.fn(),
  currentSettings: vi.fn(),
}));
const entitlementsMock = vi.hoisted(() => ({
  planBilling: vi.fn(),
}));
const identityMock = vi.hoisted(() => ({
  readSession: vi.fn(),
}));
const tenancyMock = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
}));
const dbMock = vi.hoisted(() => ({
  withAppTransaction: vi.fn(
    async (_sql: unknown, _scope: unknown, run: (tx: unknown) => Promise<unknown>) =>
      run({} as never),
  ),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return { ...actual, readSession: identityMock.readSession };
});
vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return {
    ...actual,
    assertWritable: billingMock.assertWritable,
    readAccount: billingMock.readAccount,
    currentSettings: billingMock.currentSettings,
  };
});
vi.mock("@community-hub/access", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/access")>("@community-hub/access");
  return {
    ...actual,
    holdsAnyGrant: accessMock.holdsAnyGrant,
    holdsPermission: accessMock.holdsPermission,
    createInvitation: accessMock.createInvitation,
  };
});
vi.mock("@community-hub/entitlements", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/entitlements")>(
    "@community-hub/entitlements",
  );
  return { ...actual, planBilling: entitlementsMock.planBilling };
});
vi.mock("@community-hub/tenancy", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/tenancy")>("@community-hub/tenancy");
  return { ...actual, findCommunityBySlug: tenancyMock.findCommunityBySlug };
});
vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return { ...actual, withAppTransaction: dbMock.withAppTransaction };
});

import { withRequest } from "@community-hub/kernel";
import { readServiceEnv } from "./env.js";
import { bindServices, boot, listeningServer, productionRoutes, run } from "./index.js";
import { accessRoutes } from "./access-routes.js";
import { entitlementRoutes } from "./entitlement-routes.js";
import * as serverModule from "./server.js";
import { rejectingStripeBilling } from "./billing/stripe-adapter.js";
import { createGate, type GateRoute } from "./gate.js";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

const marker = "arn:aws:kms:ap-southeast-2:123456789012:alias/not-a-key";

function source(): NodeJS.ProcessEnv {
  return {
    PORT: "18453",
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
    ENVELOPE_KEY_ARN: marker,
    APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
    IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
    PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
  };
}

describe("api entrypoint", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    listeningServer()?.closeAllConnections();
    listeningServer()?.close();
  });

  it("does not listen when the module is imported", () => {
    expect(listeningServer()).toBeUndefined();
  });

  it("writes env and does not listen when the envelope key is an alias", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    const code = run(source(), pem, [
      {
        method: "GET",
        pattern: "/health",
        surface: "all",
        billing: "exempt",
        handle: () => Response.json({ ok: true }),
      },
    ]);

    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["env\n"]);
    expect(stderr.join("")).not.toContain(marker);
    expect(listeningServer()).toBeUndefined();
  });

  it("writes routes when the table is rejected", () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const env = source();
    env.ENVELOPE_KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;

    const code = run(env, pem, [
      {
        method: "GET",
        pattern: "/other",
        surface: "all",
        billing: "exempt",
        handle: () => new Response(null, { status: 204 }),
      },
    ]);

    expect(code).toBe(1);
    expect(stderr).toEqual(["routes\n"]);
    expect(stderr.join("")).not.toContain("/other");
    expect(listeningServer()).toBeUndefined();
  });

  it("writes static when OPS_STATIC_DIR points at a missing directory", () => {
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    const env = source();
    env.ENVELOPE_KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
    env.OPS_STATIC_DIR = path.join(os.tmpdir(), `missing-static-dir-${Date.now()}`);

    const code = run(env, pem, [
      {
        method: "GET",
        pattern: "/health",
        surface: "all",
        billing: "exempt",
        handle: () => new Response(null, { status: 204 }),
      },
    ]);

    expect(code).toBe(1);
    expect(stderr).toEqual(["static\n"]);
    expect(listeningServer()).toBeUndefined();
  });

  it("prints env and exits 1 when the certificate file is missing", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    let code: number | undefined;
    boot({
      readPem: () => {
        throw new Error("marker-missing-cert");
      },
      source: source(),
      routes: [
        {
          method: "GET",
          pattern: "/health",
          surface: "all",
          billing: "exempt",
          handle: () => Response.json({ ok: true }),
        },
      ],
      exit: (value) => {
        code = value;
      },
    });
    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr).toEqual(["env\n"]);
    expect(stderr.join("")).not.toContain("marker-missing-cert");
    expect(listeningServer()).toBeUndefined();
  });
});

describe("api boot wiring of the kms adapter log", () => {
  const keyArn = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
  const otherKeyId = "marker-not-the-configured-key-9d41";
  const context = { key_kind: "identity", region: "au", key_version: "1" } as const;

  function env() {
    const read = readServiceEnv({ ...source(), ENVELOPE_KEY_ARN: keyArn }, pem);
    if (!read.ok) {
      throw new Error("test env is invalid");
    }
    return read.env;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("writes a kms line with only allow-listed fields when the adapter reports a failure", async () => {
    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const bound = bindServices(env(), pem, logger);

    await expect(
      bound.auth.kms.decrypt(otherKeyId, new Uint8Array([1, 2, 3]), context),
    ).rejects.toThrow();

    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? "{}")).toEqual({
      level: "info",
      message: "kms",
      operation: "decrypt",
      key_kind: "identity",
      outcome: "rejected",
    });
    expect(written[0]).not.toContain(otherKeyId);
    expect(written[0]).not.toContain(keyArn);
    expect(written[0]).not.toContain("123456789012");
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("shares one adapter between the auth and access routes", async () => {
    const written: string[] = [];
    const bound = bindServices(env(), pem, createLogger({ write: (line) => written.push(line) }));

    await expect(bound.access.kms.generateDataKey(otherKeyId, context)).rejects.toThrow();

    expect(bound.access.kms).toBe(bound.auth.kms);
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? "{}")).toMatchObject({
      message: "kms",
      operation: "generate_data_key",
      outcome: "rejected",
    });
  });

  it("uses a real logger when none is passed", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const bound = bindServices(env(), pem);

    await expect(
      bound.auth.kms.decrypt(otherKeyId, new Uint8Array([1]), context),
    ).rejects.toThrow();

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ message: "kms", outcome: "rejected" });
  });
});

const { sesInstances, FakeSESv2Client } = vi.hoisted(() => {
  const instances: Array<{
    options: unknown;
    send: ReturnType<typeof vi.fn>;
  }> = [];

  class FakeSESv2Client {
    public options: unknown;
    public static sendImpl: ((cmd: unknown) => Promise<unknown>) | undefined;
    public send = vi.fn(async (cmd: unknown) => {
      if (FakeSESv2Client.sendImpl) {
        return FakeSESv2Client.sendImpl(cmd);
      }
      return { MessageId: "msg-12345" };
    });

    constructor(options?: unknown) {
      this.options = options;
      instances.push(this);
    }
  }

  return { sesInstances: instances, FakeSESv2Client };
});

vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-sesv2")>();
  return {
    ...actual,
    SESv2Client: FakeSESv2Client,
  };
});

describe("api boot wiring of the ses mail adapter", () => {
  const keyArn = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;

  function envWithMail() {
    const read = readServiceEnv(
      {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
        SES_CONFIGURATION_SET: "community-hub-otp",
      },
      pem,
    );
    if (!read.ok) {
      throw new Error("test env is invalid");
    }
    return read.env;
  }

  function envWithoutMail() {
    const read = readServiceEnv({ ...source(), ENVELOPE_KEY_ARN: keyArn }, pem);
    if (!read.ok) {
      throw new Error("test env is invalid");
    }
    return read.env;
  }

  beforeEach(() => {
    FakeSESv2Client.sendImpl = undefined;
    sesInstances.length = 0;
  });

  afterEach(() => {
    FakeSESv2Client.sendImpl = undefined;
    vi.restoreAllMocks();
  });

  it("with both variables, auth.mail.send calls spy send once, constructor receives exact options, and logger outputs ok with 0 dropped fields", async () => {
    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const e = envWithMail();
    const bound = bindServices(e, pem, logger);

    await bound.auth.mail.send({ to: "user@example.test", code: "12345678", purpose: "sign_in" });

    expect(sesInstances).toHaveLength(1);
    const instance = sesInstances[0]!;
    expect(instance.options).toEqual({ region: e.AWS_REGION, maxAttempts: 1 });
    expect(instance.send).toHaveBeenCalledTimes(1);

    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
    expect(line).toEqual({
      level: "info",
      message: "mail",
      operation: "send_email",
      outcome: "ok",
    });
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("with a failing spy send, logger outputs failed outcome and errorClass with 0 dropped fields", async () => {
    class MessageRejected extends Error {
      constructor() {
        super("Message rejected");
        this.name = "MessageRejected";
      }
    }

    FakeSESv2Client.sendImpl = async () => {
      throw new MessageRejected();
    };

    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const bound = bindServices(envWithMail(), pem, logger);

    await expect(
      bound.auth.mail.send({ to: "user@example.test", code: "12345678", purpose: "sign_in" }),
    ).rejects.toBeInstanceOf(OtpMailUnavailable);

    expect(written).toHaveLength(1);
    const line = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
    expect(line).toEqual({
      level: "info",
      message: "mail",
      operation: "send_email",
      outcome: "failed",
      errorClass: "MessageRejected",
    });
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("pin 65: the support receipt client is built in ap-southeast-2 and sends through it", async () => {
    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const e = envWithMail();
    const bound = bindServices(e, pem, logger);

    await bound.support.receiptMail.send({
      to: "sender@example.test",
      reference: "SR-7KQ4-M2XD-9H3W",
      kind: "received",
    });

    expect(sesInstances).toHaveLength(1);
    const instance = sesInstances[0]!;
    expect(instance.options).toEqual({ region: "ap-southeast-2", maxAttempts: 1 });
    expect(e.AWS_REGION).toBe("ap-southeast-2");
    expect(instance.send).toHaveBeenCalledTimes(1);
    expect(written).toHaveLength(1);
    expect(JSON.parse(written[0] ?? "{}")).toEqual({
      level: "info",
      message: "mail",
      operation: "send_email",
      outcome: "ok",
    });
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("without the mail variables the support receipt is refused and no client is built", async () => {
    const bound = bindServices(envWithoutMail(), pem);
    await expect(
      bound.support.receiptMail.send({
        to: "sender@example.test",
        reference: "SR-7KQ4-M2XD-9H3W",
        kind: "received",
      }),
    ).rejects.toBeInstanceOf(SupportReceiptMailUnavailable);
    expect(sesInstances).toHaveLength(0);
  });

  it("the support setting reaches both the support routes and the capabilities answer", () => {
    const off = bindServices(envWithoutMail(), pem);
    expect(off.support.enabled).toBe(false);
    expect(off.access.supportRequestsEnabled).toBe(false);
    const on = bindServices({ ...envWithoutMail(), SUPPORT_REQUESTS_ENABLED: true }, pem);
    expect(on.support.enabled).toBe(true);
    expect(on.access.supportRequestsEnabled).toBe(true);
  });

  it("without the variables, auth.mail.send rejects with OtpMailUnavailable and spy constructor was never called", async () => {
    const bound = bindServices(envWithoutMail(), pem);

    await expect(
      bound.auth.mail.send({ to: "user@example.test", code: "12345678", purpose: "sign_in" }),
    ).rejects.toBeInstanceOf(OtpMailUnavailable);

    expect(sesInstances).toHaveLength(0);
  });
});

describe("api boot wiring of the billing adapter and logger", () => {
  const keyArn = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
  const billingSecretArn =
    "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:staging-billing-123456";
  const adminOrigin = "https://admin.example.test";

  function envWithBilling() {
    const read = readServiceEnv(
      {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        BILLING_SECRET_ARN: billingSecretArn,
        ADMIN_ORIGIN: adminOrigin,
      },
      pem,
    );
    if (!read.ok) {
      throw new Error("test env is invalid");
    }
    return read.env;
  }

  function envWithoutBilling() {
    const read = readServiceEnv({ ...source(), ENVELOPE_KEY_ARN: keyArn }, pem);
    if (!read.ok) {
      throw new Error("test env is invalid");
    }
    return read.env;
  }

  it("boot with neither billing variable succeeds and the port rejects with BILLING_KEY_UNAVAILABLE", async () => {
    const bound = bindServices(envWithoutBilling(), pem);
    await expect(bound.billing.port.retrieveSubscription("sub_test1")).rejects.toThrow(
      new BillingUnavailable("BILLING_KEY_UNAVAILABLE"),
    );
  });

  it("boot with both billing variables wires the real adapter and lazily calls secrets manager (M3)", async () => {
    const sendSpy = vi
      .spyOn(SecretsManagerClient.prototype, "send")
      .mockImplementation(async () => {
        return {
          SecretString: JSON.stringify({
            // live key in staging triggers BILLING_KEY_MODE_MISMATCH on get(), verifying laziness without Stripe network calls
            secret_key: "sk_live_synthetic_for_m3",
            webhook_secret: "whsec_synthetic_for_m3",
          }),
        } as never;
      });
    try {
      const bound = bindServices(envWithBilling(), pem);
      expect(bound.billing).toBeDefined();
      expect(bound.billing.port).not.toBe(rejectingStripeBilling);
      expect(sendSpy).not.toHaveBeenCalled();

      // First port method call invokes SecretsManagerClient.prototype.send
      await expect(bound.billing.port.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("BILLING_KEY_MODE_MISMATCH"),
      );
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("writes adapter stripe_call lines through the real logger with 0 dropped fields (L1)", async () => {
    const sendSpy = vi
      .spyOn(SecretsManagerClient.prototype, "send")
      .mockImplementation(async () => {
        return {
          SecretString: JSON.stringify({
            // live key in staging triggers BILLING_KEY_MODE_MISMATCH
            secret_key: "sk_live_synthetic_for_l1",
            webhook_secret: "whsec_synthetic_for_l1",
          }),
        } as never;
      });
    try {
      const written: string[] = [];
      const logger = createLogger({ write: (line) => written.push(line) });
      const bound = bindServices(envWithBilling(), pem, logger);

      await expect(bound.billing.port.retrieveSubscription("sub_test1")).rejects.toThrow(
        new BillingUnavailable("BILLING_KEY_MODE_MISMATCH"),
      );

      expect(written).toHaveLength(1);
      const logLine = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
      expect(logLine).toEqual({
        level: "info",
        message: "stripe",
        operation: "stripe_call",
        outcome: "failed",
        errorCode: "BILLING_KEY_MODE_MISMATCH",
      });
      expect(logger.getDroppedFieldCount()).toBe(0);
    } finally {
      sendSpy.mockRestore();
    }
  });

  it("a billing log line through the real logger parses with getDroppedFieldCount() === 0", () => {
    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const bound = bindServices(envWithBilling(), pem, logger);

    bound.billing.log("billing test line", {
      operation: "stripe_call",
      outcome: "ok",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });

    expect(written).toHaveLength(1);
    const parsed = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
    expect(parsed).toMatchObject({
      level: "info",
      message: "billing test line",
      operation: "stripe_call",
      outcome: "ok",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("a 402 from an access write route through bindServices writes one billing_write_blocked line with path and organisationId and 0 dropped fields (pin 13)", async () => {
    identityMock.readSession.mockResolvedValue({ userId: "u-1" });
    tenancyMock.findCommunityBySlug.mockResolvedValue({
      id: "comm-1",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });
    accessMock.holdsAnyGrant.mockResolvedValue(true);
    billingMock.assertWritable.mockImplementation(() => {
      throw new BillingReadOnly("read_only");
    });

    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const bound = bindServices(envWithBilling(), pem, logger);
    const routes = accessRoutes(bound.access);
    const grantsRoute = routes.find(
      (r) => r.method === "POST" && r.pattern === "/v1/access/grants",
    );
    expect(grantsRoute).toBeDefined();

    const req = new Request("http://localhost/v1/access/grants", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer valid-token",
        "x-community-hub-hostname": "au.api.example.test",
      },
      body: JSON.stringify({
        communitySlug: "slug-1",
        userId: "11111111-1111-4111-8111-111111111111",
        roleKey: "member",
      }),
    });

    const res = await grantsRoute!.handle(req, {
      billing: grantsRoute!.billing,
      pattern: grantsRoute!.pattern,
    });

    expect(res.status).toBe(402);
    expect(await res.text()).toBe("");
    expect(written).toHaveLength(1);
    const logLine = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
    expect(logLine).toEqual({
      level: "info",
      message: "billing_write_blocked",
      path: "/v1/access/grants",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("a 402 through entitlementRoutes(bound.entitlements) on /v1/entitlements/toggle writes exactly one billing_write_blocked line with path and organisationId and 0 dropped fields", async () => {
    identityMock.readSession.mockResolvedValue({ userId: "u-1" });
    tenancyMock.findCommunityBySlug.mockResolvedValue({
      id: "comm-1",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });
    accessMock.holdsAnyGrant.mockResolvedValue(true);
    billingMock.assertWritable.mockImplementation(() => {
      throw new BillingReadOnly("read_only");
    });

    const written: string[] = [];
    const logger = createLogger({ write: (line) => written.push(line) });
    const bound = bindServices(envWithBilling(), pem, logger);
    const routes = entitlementRoutes(bound.entitlements);
    const toggleRoute = routes.find(
      (r) => r.method === "POST" && r.pattern === "/v1/entitlements/toggle",
    );
    expect(toggleRoute).toBeDefined();

    const req = new Request("http://localhost/v1/entitlements/toggle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer valid-token",
        "x-community-hub-hostname": "au.api.example.test",
      },
      body: JSON.stringify({
        communitySlug: "slug-1",
        key: "feature.test",
        enabled: true,
      }),
    });

    const res = await withRequest({ requestId: "66666666-6666-4666-8666-666666666666" }, async () =>
      toggleRoute!.handle(req, {
        billing: toggleRoute!.billing,
        pattern: toggleRoute!.pattern,
      }),
    );

    expect(res.status).toBe(402);
    expect(await res.text()).toBe("");
    expect(written).toHaveLength(1);
    const logLine = JSON.parse(written[0] ?? "{}") as Record<string, unknown>;
    expect(logLine).toEqual({
      level: "info",
      message: "billing_write_blocked",
      path: "/v1/entitlements/toggle",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });
    expect(logger.getDroppedFieldCount()).toBe(0);
  });

  it("productionRoutes includes POST /v1/stripe/webhook with largeBody webhooks", () => {
    const routes = productionRoutes(envWithBilling(), pem);
    const webhookRoute = routes.find(
      (r) => r.method === "POST" && r.pattern === "/v1/stripe/webhook",
    );
    expect(webhookRoute).toBeDefined();
    expect(webhookRoute?.surface).toBe("tenant");
    expect(webhookRoute?.largeBody).toBe("webhooks");
  });

  it("serves the app's guest RSVP and check page on community hosts only", async () => {
    const env = { ...envWithBilling(), COMMUNITY_HOST_ZONE: "example.test" };
    const routes = productionRoutes(env, pem);
    const guest = routes.filter(
      (r) => r.pattern.includes("/mobile-app/") && /guest-/.test(r.pattern),
    );
    expect(guest.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual([
      "GET /api/mobile-app/guest-check",
      "GET /api/v1/mobile-app/guest-check",
      "POST /api/mobile-app/events/{id}/guest-rsvp",
      "POST /api/v1/mobile-app/events/{id}/guest-rsvp",
    ]);
    for (const route of guest) {
      expect(route.compat).toBe(true);
      expect(route.surface).toBe("tenant");
      expect(route.billing).toBe("exempt");
      expect(route.bodyMaxBytes).toBe(route.method === "POST" ? 8_192 : undefined);
    }
    const lines: unknown[] = [];
    const gate = createGate({
      hostnames: {
        api: env.API_HOSTNAME,
        auth: env.AUTH_HOSTNAME,
        webhooks: env.WEBHOOKS_HOSTNAME,
        ops: env.OPS_HOSTNAME,
      },
      routes,
      communityHostZone: "example.test",
      info: (message, fields) => {
        lines.push([message, fields]);
      },
    });
    for (const host of [
      env.API_HOSTNAME,
      env.AUTH_HOSTNAME,
      env.WEBHOOKS_HOSTNAME,
      env.OPS_HOSTNAME,
    ]) {
      for (const [method, path] of [
        ["GET", "/api/mobile-app/guest-check"],
        ["GET", "/api/v1/mobile-app/guest-check"],
        ["POST", "/api/mobile-app/events/00000000-0000-4000-8000-000000000001/guest-rsvp"],
        ["POST", "/api/v1/mobile-app/events/00000000-0000-4000-8000-000000000001/guest-rsvp"],
      ] as const) {
        const response = await gate({
          request: new Request(`https://api.test${path}`, {
            method,
            headers: { "x-community-hub-hostname": host, "content-type": "application/json" },
            ...(method === "POST" ? { body: "{}" } : {}),
          }),
          remoteAddress: "10.0.0.8",
        });
        expect(response.status, `${method} ${path} on ${host}`).toBe(404);
      }
    }
  });

  it("registers the billing routes and the webhook route in productionRoutes and run", () => {
    const startServerSpy = vi.spyOn(serverModule, "startServer").mockReturnValue({} as never);
    try {
      const routes = productionRoutes(envWithBilling(), pem);
      const expectedBillingRoutes = [
        { method: "POST", pattern: "/v1/billing/checkout", surface: "tenant" },
        { method: "POST", pattern: "/v1/billing/portal", surface: "tenant" },
        { method: "POST", pattern: "/v1/billing/status", surface: "tenant" },
        { method: "POST", pattern: "/v1/billing/plans", surface: "tenant" },
        { method: "POST", pattern: "/v1/stripe/webhook", surface: "tenant", largeBody: "webhooks" },
      ];

      for (const expected of expectedBillingRoutes) {
        const found = routes.find(
          (r) => r.method === expected.method && r.pattern === expected.pattern,
        );
        expect(found).toBeDefined();
        expect(found?.surface).toBe(expected.surface);
        if (expected.largeBody) {
          expect(found?.largeBody).toBe(expected.largeBody);
        }
      }

      const envSource = {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        BILLING_SECRET_ARN: billingSecretArn,
        ADMIN_ORIGIN: adminOrigin,
      };
      const runResult = run(envSource, pem, []);
      expect(runResult).toBe(0);
      expect(startServerSpy).toHaveBeenCalledTimes(1);
      const passedRoutes = startServerSpy.mock.calls[0]?.[0]?.routes ?? [];

      for (const expected of expectedBillingRoutes) {
        const found = passedRoutes.find(
          (r) => r.method === expected.method && r.pattern === expected.pattern,
        );
        expect(found).toBeDefined();
        expect(found?.surface).toBe(expected.surface);
        if (expected.largeBody) {
          expect(found?.largeBody).toBe(expected.largeBody);
        }
      }

      const expectedLifeEventRoutes = [
        { method: "POST", pattern: "/v1/people/life-events/list", billing: "read" },
        { method: "POST", pattern: "/v1/people/life-events/photos", billing: "read" },
        { method: "POST", pattern: "/v1/people/life-events/create", billing: "write" },
        { method: "POST", pattern: "/v1/people/life-events/update", billing: "write" },
        { method: "POST", pattern: "/v1/people/life-events/delete", billing: "write" },
        { method: "POST", pattern: "/v1/people/life-events/restore", billing: "write" },
      ];

      const expectedMinorViewRoutes = [
        { method: "POST", pattern: "/v1/people/minors/view", billing: "read" },
        { method: "POST", pattern: "/v1/people/minors/life-events/view", billing: "read" },
      ];

      const expectedHouseholdRoutes = [
        { method: "POST", pattern: "/v1/households/list", billing: "read" },
        { method: "POST", pattern: "/v1/households/read", billing: "read" },
        { method: "POST", pattern: "/v1/households/create", billing: "write" },
        { method: "POST", pattern: "/v1/households/rename", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/move-adult", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/add-minor", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/add-adult", billing: "write" },
        { method: "POST", pattern: "/v1/households/guardians/link", billing: "write" },
        { method: "POST", pattern: "/v1/households/guardians/unlink", billing: "write" },
        { method: "POST", pattern: "/v1/households/status", billing: "write" },
        { method: "POST", pattern: "/v1/households/delete", billing: "write" },
        { method: "POST", pattern: "/v1/households/restore", billing: "write" },
        { method: "POST", pattern: "/v1/households/emergency-contacts/read", billing: "read" },
        { method: "POST", pattern: "/v1/households/emergency-contacts/save", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/minor/update", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/minor/move", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/minor/delete", billing: "write" },
        { method: "POST", pattern: "/v1/households/members/minor/restore", billing: "write" },
      ];

      const expectedEngagementRoutes = [
        { method: "POST", pattern: "/v1/engagement/service-times/get", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/service-times/save", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/list", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/notices/get", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/notices/view", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/notices/export", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/notices/create", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/update", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/duplicate", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/delete", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/deleted/list", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/notices/restore", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/delete-now", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/approve", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/reject", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/pin", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/notices/unpin", billing: "write" },
        { method: "POST", pattern: "/v1/broadcasts/list", billing: "read" },
        { method: "POST", pattern: "/v1/broadcasts/read", billing: "read" },
        { method: "POST", pattern: "/v1/broadcasts/audience-count", billing: "read" },
        { method: "POST", pattern: "/v1/broadcasts/month-count", billing: "read" },
        { method: "POST", pattern: "/v1/announcements/audience-count", billing: "read" },
        { method: "POST", pattern: "/v1/broadcasts/create", billing: "write" },
        { method: "POST", pattern: "/v1/broadcasts/delete", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/list", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/get", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/view", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/export", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/create", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/update", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/unpublish", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/duplicate", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/delete", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/deleted/list", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/restore", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/delete-now", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/rsvps/list", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/rsvps/export", billing: "read" },
        { method: "POST", pattern: "/v1/engagement/events/rsvps/add", billing: "write" },
        { method: "POST", pattern: "/v1/engagement/events/rsvps/delete", billing: "write" },
      ];

      const expectedSupportRoutes = [
        { method: "POST", pattern: "/v1/support/requests/create", billing: "write" },
        { method: "POST", pattern: "/v1/support/requests/list", billing: "read" },
        { method: "POST", pattern: "/v1/support/requests/get", billing: "read" },
        { method: "POST", pattern: "/v1/support/requests/reply", billing: "write" },
        { method: "POST", pattern: "/v1/support/requests/close", billing: "write" },
        { method: "POST", pattern: "/v1/support/requests/remove-text", billing: "exempt" },
      ];

      for (const expected of [
        ...expectedLifeEventRoutes,
        ...expectedMinorViewRoutes,
        ...expectedHouseholdRoutes,
        ...expectedEngagementRoutes,
        ...expectedSupportRoutes,
      ]) {
        const found = passedRoutes.find(
          (r: { method: string; pattern: string }) =>
            r.method === expected.method && r.pattern === expected.pattern,
        );
        expect(found).toBeDefined();
        expect((found as { billing?: string })?.billing).toBe(expected.billing);
        expect((found as { surface?: string })?.surface).toBe("tenant");
      }
    } finally {
      startServerSpy.mockRestore();
    }
  });

  it("pins that run boots exactly the production routes", () => {
    const startServerSpy = vi.spyOn(serverModule, "startServer").mockReturnValue({} as never);
    try {
      const env = envWithBilling();
      const envSource = {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        BILLING_SECRET_ARN: billingSecretArn,
        ADMIN_ORIGIN: adminOrigin,
      };

      const routeDescriptor = (r: GateRoute): string =>
        `${r.method} ${r.pattern} ${r.surface} ${r.billing} ${r.largeBody ?? ""}`;

      const runResult = run(envSource, pem, []);
      expect(runResult).toBe(0);
      expect(startServerSpy).toHaveBeenCalledTimes(1);

      const passedRoutes = startServerSpy.mock.calls[0]?.[0]?.routes ?? [];
      const prodRoutes = productionRoutes(env, pem);

      expect(passedRoutes.map(routeDescriptor)).toEqual(prodRoutes.map(routeDescriptor));
      const healthRoutes = passedRoutes.filter(
        (r) => r.method === "GET" && r.pattern === "/health",
      );
      expect(healthRoutes).toHaveLength(1);

      const extraRoute: GateRoute = {
        method: "POST",
        pattern: "/v1/extra-test-route",
        surface: "tenant",
        billing: "exempt",
        handle: () => new Response("extra"),
      };
      startServerSpy.mockClear();
      const extraRunResult = run(envSource, pem, [extraRoute]);
      expect(extraRunResult).toBe(0);
      expect(startServerSpy).toHaveBeenCalledTimes(1);
      const passedExtraRoutes = startServerSpy.mock.calls[0]?.[0]?.routes ?? [];
      expect(passedExtraRoutes.map(routeDescriptor)).toEqual([
        routeDescriptor(extraRoute),
        ...prodRoutes.map(routeDescriptor),
      ]);
    } finally {
      startServerSpy.mockRestore();
    }
  });

  it("marks every production route as exempt, read, or write matching the spec exactly", () => {
    const routes = productionRoutes(envWithBilling(), pem);
    const markings = new Map(
      routes.map((route) => [
        `${route.method} ${route.pattern}`,
        (route as { billing?: string }).billing,
      ]),
    );
    expect(routes).toHaveLength(519);
    expect(markings).toEqual(
      new Map([
        ["GET /health", "exempt"],
        ["POST /v1/support/requests/remove-text", "exempt"],
        ["POST /v1/auth/email-otp/start", "exempt"],
        ["POST /v1/auth/email-otp/verify", "exempt"],
        ["POST /v1/auth/passkey/register/options", "exempt"],
        ["POST /v1/auth/passkey/register/verify", "exempt"],
        ["POST /v1/auth/passkey/authenticate/options", "exempt"],
        ["POST /v1/auth/passkey/authenticate/verify", "exempt"],
        ["POST /v1/auth/session/refresh", "exempt"],
        ["POST /v1/auth/session/end", "exempt"],
        ["POST /v1/auth/support-session/claim", "exempt"],
        ["POST /v1/auth/second-factor/verify", "exempt"],
        ["POST /v1/auth/second-factor/passkey/options", "exempt"],
        ["POST /v1/auth/second-factor/passkey/verify", "exempt"],
        ["POST /v1/auth/second-factor/setup-code", "exempt"],
        ["POST /v1/auth/second-factor/totp/start", "exempt"],
        ["POST /v1/auth/second-factor/totp/confirm", "exempt"],
        ["POST /v1/auth/second-factor/fresh", "exempt"],
        ["POST /v1/auth/second-factor/fresh/passkey/options", "exempt"],
        ["POST /v1/auth/second-factor/fresh/passkey/verify", "exempt"],
        ["GET /v1/auth/second-factor", "exempt"],
        ["POST /v1/auth/second-factor/totp/remove", "exempt"],
        ["POST /v1/auth/second-factor/passkeys/remove", "exempt"],
        ["POST /v1/auth/second-factor/backup-codes", "exempt"],
        ["POST /v1/billing/checkout", "exempt"],
        ["POST /v1/billing/portal", "exempt"],
        ["POST /v1/billing/status", "exempt"],
        ["POST /v1/billing/plans", "exempt"],
        ["POST /v1/stripe/webhook", "exempt"],
        ["POST /v1/invitations/accept", "exempt"],
        ["POST /v1/account/profile/read", "exempt"],
        ["POST /v1/account/profile/update", "exempt"],
        ["POST /v1/account/email/start", "exempt"],
        ["POST /v1/account/email/confirm", "exempt"],
        ["POST /v1/account/email/cancel", "exempt"],
        ["POST /v1/account/sessions/end-all", "exempt"],
        ["POST /v1/access/grants/list", "read"],
        ["POST /v1/access/communities/list", "exempt"],
        ["POST /v1/access/users/list", "read"],
        ["POST /v1/access/capabilities", "read"],
        ["POST /v1/access/second-factor/reset", "read"],
        ["POST /v1/access/users/setup-code", "read"],
        ["POST /v1/access/members/deactivate", "read"],
        ["POST /v1/access/members/app-status", "read"],
        ["POST /v1/access/invitations/list", "read"],
        ["POST /v1/people/list", "read"],
        ["POST /v1/people/read", "read"],
        ["POST /v1/people/summary", "read"],
        ["POST /v1/people/activity", "read"],
        ["POST /v1/people/family", "read"],
        ["POST /v1/people/groups", "read"],
        ["POST /v1/groups/list", "read"],
        ["POST /v1/groups/read", "read"],
        ["POST /v1/groups/members/list", "read"],
        ["POST /v1/groups/export", "read"],
        ["POST /v1/people/life-events/list", "read"],
        ["POST /v1/people/life-events/photos", "read"],
        ["POST /v1/people/minors/view", "read"],
        ["POST /v1/people/minors/life-events/view", "read"],
        ["POST /v1/households/list", "read"],
        ["POST /v1/households/read", "read"],
        ["POST /v1/households/emergency-contacts/read", "read"],
        ["POST /v1/engagement/service-times/get", "read"],
        ["POST /v1/engagement/bulletins/list", "read"],
        ["POST /v1/engagement/bulletins/recent", "read"],
        ["POST /v1/engagement/bulletins/get", "read"],
        ["POST /v1/engagement/bulletins/view", "read"],
        ["POST /v1/engagement/bulletins/open", "read"],
        ["POST /v1/engagement/bulletins/download", "read"],
        ["POST /v1/community-info/get", "read"],
        ["POST /v1/mobile-home/get", "read"],
        ["POST /v1/mobile-home/posts/list", "read"],
        ["POST /v1/engagement/notices/list", "read"],
        ["POST /v1/engagement/notices/recent", "read"],
        ["POST /v1/engagement/notices/get", "read"],
        ["POST /v1/engagement/notices/view", "read"],
        ["POST /v1/engagement/notices/export", "read"],
        ["POST /v1/engagement/events/list", "read"],
        ["POST /v1/engagement/events/recent", "read"],
        ["POST /v1/engagement/events/get", "read"],
        ["POST /v1/engagement/events/view", "read"],
        ["POST /v1/engagement/events/export", "read"],
        ["POST /v1/engagement/events/rsvps/list", "read"],
        ["POST /v1/engagement/events/rsvps/export", "read"],
        ["POST /v1/support/requests/list", "read"],
        ["POST /v1/support/requests/get", "read"],
        ["POST /v1/entitlements/list", "read"],
        ["POST /v1/access/grants", "write"],
        ["POST /v1/access/grants/revoke", "write"],
        ["POST /v1/access/custom-roles", "write"],
        ["POST /v1/access/custom-roles/update", "write"],
        ["POST /v1/access/custom-roles/delete", "write"],
        ["POST /v1/access/user-links", "write"],
        ["POST /v1/access/user-links/delete", "write"],
        ["POST /v1/access/members/reactivate", "write"],
        ["POST /v1/access/members/remove", "read"],
        ["POST /v1/access/members/app-passkey/reset", "write"],
        ["POST /v1/access/invitations/create", "write"],
        ["POST /v1/access/invitations/resend", "write"],
        ["POST /v1/access/invitations/revoke", "write"],
        ["POST /v1/people/create", "write"],
        ["POST /v1/people/update", "write"],
        ["POST /v1/people/status", "write"],
        ["POST /v1/people/delete", "write"],
        ["POST /v1/people/restore", "write"],
        ["POST /v1/groups/create", "write"],
        ["POST /v1/groups/update", "write"],
        ["POST /v1/groups/archive", "write"],
        ["POST /v1/groups/restore", "write"],
        ["POST /v1/groups/members/add", "write"],
        ["POST /v1/groups/members/remove", "write"],
        ["POST /v1/groups/members/role", "write"],
        ["POST /v1/people/life-events/create", "write"],
        ["POST /v1/people/life-events/update", "write"],
        ["POST /v1/people/life-events/delete", "write"],
        ["POST /v1/people/life-events/restore", "write"],
        ["POST /v1/households/create", "write"],
        ["POST /v1/households/rename", "write"],
        ["POST /v1/households/members/move-adult", "write"],
        ["POST /v1/households/members/add-minor", "write"],
        ["POST /v1/households/members/add-adult", "write"],
        ["POST /v1/households/guardians/link", "write"],
        ["POST /v1/households/guardians/unlink", "write"],
        ["POST /v1/households/status", "write"],
        ["POST /v1/households/delete", "write"],
        ["POST /v1/households/restore", "write"],
        ["POST /v1/households/emergency-contacts/save", "write"],
        ["POST /v1/households/members/minor/update", "write"],
        ["POST /v1/households/members/minor/move", "write"],
        ["POST /v1/households/members/minor/delete", "write"],
        ["POST /v1/households/members/minor/restore", "write"],
        ["POST /v1/engagement/service-times/save", "write"],
        ["POST /v1/community-info/save", "write"],
        ["POST /v1/mobile-home/save", "write"],
        ["POST /v1/mobile-home/posts/create", "write"],
        ["POST /v1/mobile-home/posts/update", "write"],
        ["POST /v1/mobile-home/posts/delete", "write"],
        ["POST /v1/engagement/bulletins/save", "write"],
        ["POST /v1/engagement/bulletins/set-status", "write"],
        ["POST /v1/engagement/bulletins/duplicate", "write"],
        ["POST /v1/engagement/bulletins/delete", "write"],
        ["POST /v1/engagement/bulletins/deleted/list", "read"],
        ["POST /v1/engagement/bulletins/restore", "write"],
        ["POST /v1/engagement/bulletins/delete-now", "write"],
        ["POST /v1/engagement/notices/create", "write"],
        ["POST /v1/engagement/notices/update", "write"],
        ["POST /v1/engagement/notices/duplicate", "write"],
        ["POST /v1/engagement/notices/delete", "write"],
        ["POST /v1/engagement/notices/deleted/list", "read"],
        ["POST /v1/engagement/notices/restore", "write"],
        ["POST /v1/engagement/notices/delete-now", "write"],
        ["POST /v1/engagement/notices/approve", "write"],
        ["POST /v1/engagement/notices/reject", "write"],
        ["POST /v1/engagement/notices/pin", "write"],
        ["POST /v1/engagement/notices/unpin", "write"],
        ["POST /v1/broadcasts/list", "read"],
        ["POST /v1/broadcasts/read", "read"],
        ["POST /v1/broadcasts/audience-count", "read"],
        ["POST /v1/broadcasts/month-count", "read"],
        ["POST /v1/announcements/audience-count", "read"],
        ["POST /v1/broadcasts/create", "write"],
        ["POST /v1/broadcasts/delete", "write"],
        ["GET /v1/public/unsubscribe", "exempt"],
        ["POST /v1/public/unsubscribe", "exempt"],
        ["POST /v1/public/newsletter/sign-ups", "exempt"],
        ["GET /v1/public/newsletter/confirm", "exempt"],
        ["POST /v1/public/newsletter/confirm", "exempt"],
        ["POST /v1/newsletter/contact-status", "read"],
        ["POST /v1/engagement/events/create", "write"],
        ["POST /v1/engagement/events/update", "write"],
        ["POST /v1/engagement/events/unpublish", "write"],
        ["POST /v1/engagement/events/duplicate", "write"],
        ["POST /v1/engagement/events/delete", "write"],
        ["POST /v1/engagement/events/deleted/list", "read"],
        ["POST /v1/engagement/events/restore", "write"],
        ["POST /v1/engagement/events/delete-now", "write"],
        ["POST /v1/engagement/events/rsvps/add", "write"],
        ["POST /v1/engagement/events/rsvps/delete", "write"],
        ["POST /v1/giving/campaigns/list", "read"],
        ["POST /v1/giving/campaigns/get", "read"],
        ["POST /v1/giving/campaigns/create", "write"],
        ["POST /v1/giving/campaigns/update", "write"],
        ["POST /v1/giving/campaigns/delete", "write"],
        ["POST /v1/giving/donations/list", "read"],
        ["POST /v1/giving/donations/get", "read"],
        ["POST /v1/giving/donations/refund", "write"],
        ["POST /v1/giving/donations/resend-receipt", "write"],
        ["POST /v1/giving/donations/delete", "write"],
        ["POST /v1/giving/donations/export", "read"],
        ["POST /v1/giving/recurring/cancel", "write"],
        ["POST /v1/giving/finance/get", "read"],
        ["POST /v1/giving/finance/week", "read"],
        ["POST /v1/giving/donations/add", "write"],
        ["POST /v1/giving/donations/link", "write"],
        ["POST /v1/giving/donations/receipt-print", "read"],
        ["POST /v1/giving/contact", "read"],
        ["POST /v1/giving/statement/read", "read"],
        ["POST /v1/giving/statement/send", "write"],
        // A year's statements: the list and printing read; starting, stopping and settling change.
        ["POST /v1/giving/statements/list", "read"],
        ["POST /v1/giving/statements/start", "write"],
        ["POST /v1/giving/statements/stop", "write"],
        ["POST /v1/giving/statements/settle", "write"],
        ["POST /v1/giving/statements/print", "read"],
        ["POST /v1/giving/settings/get", "read"],
        ["POST /v1/giving/settings/save", "write"],
        ["POST /v1/giving/settings/onboarding-link", "write"],
        ["POST /v1/giving/settings/dashboard-link", "read"],
        ["POST /v1/giving/settings/refresh-status", "write"],
        ["POST /v1/ops/entitlements/organisations/get", "exempt"],
        ["POST /v1/ops/entitlements/plan/options", "exempt"],
        ["POST /v1/ops/entitlements/add-ons/options", "exempt"],
        ["POST /v1/ops/entitlements/exceptions/options", "exempt"],
        ["POST /v1/ops/entitlements/allocations/options", "exempt"],
        ["POST /v1/ops/entitlements/plan/set", "exempt"],
        ["POST /v1/ops/entitlements/add-ons/set", "exempt"],
        ["POST /v1/ops/entitlements/exceptions/grant", "exempt"],
        ["POST /v1/ops/entitlements/exceptions/revoke", "exempt"],
        ["POST /v1/ops/entitlements/allocations/set", "exempt"],
        ["POST /v1/ops/entitlements/allocations/all", "exempt"],
        ["POST /v1/ops/admin-sessions/options", "exempt"],
        ["POST /v1/ops/admin-sessions/start", "exempt"],
        ["POST /v1/ops/admin-sessions/list", "exempt"],
        ["POST /v1/ops/admin-sessions/end", "exempt"],
        ["POST /v1/ops/giving/receipt-default/get", "exempt"],
        ["POST /v1/ops/giving/receipt-default/options", "exempt"],
        ["POST /v1/ops/giving/receipt-default/set", "exempt"],
        ["POST /v1/ops/giving/stripe-emails-off/options", "exempt"],
        ["POST /v1/ops/giving/stripe-emails-off/confirm", "exempt"],
        ["POST /v1/webhooks/giving/stripe", "exempt"],
        ["POST /v1/public/giving/checkouts", "exempt"],
        ["GET /v1/public/giving/checkouts/{session_id}", "exempt"],
        ["GET /v1/public/giving/app-done/{community}", "exempt"],
        ["GET /v1/public/giving/app-cancelled/{community}", "exempt"],
        ["GET /v1/public/forms/schema", "exempt"],
        ["POST /v1/public/forms/submissions", "exempt"],
        ["POST /v1/public/forms/uploads", "exempt"],
        ["GET /v1/public/app-home", "exempt"],
        ["GET /v1/public/app-home/screen", "exempt"],
        ["POST /v1/member/auth/start", "exempt"],
        ["POST /v1/member/auth/verify", "exempt"],
        ["POST /v1/member/register", "exempt"],
        ["POST /v1/member/account/delete", "exempt"],
        ["POST /api/mobile/auth/send-otp", "exempt"],
        ["POST /api/v1/mobile/auth/send-otp", "exempt"],
        ["POST /api/mobile/auth/verify-otp", "exempt"],
        ["POST /api/v1/mobile/auth/verify-otp", "exempt"],
        ["POST /api/mobile-app/register", "exempt"],
        ["POST /api/v1/mobile-app/register", "exempt"],
        ["DELETE /api/mobile/account", "exempt"],
        ["DELETE /api/v1/mobile/account", "exempt"],
        ["GET /api/mobile-app/settings", "exempt"],
        ["GET /api/v1/mobile-app/settings", "exempt"],
        ["GET /api/mobile-app/custom-card/{id}", "exempt"],
        ["GET /api/v1/mobile-app/custom-card/{id}", "exempt"],
        ["GET /api/community/info", "exempt"],
        ["GET /api/v1/community/info", "exempt"],
        ["GET /api/mobile-app/events", "exempt"],
        ["GET /api/v1/mobile-app/events", "exempt"],
        ["GET /api/mobile-app/bulletins", "exempt"],
        ["GET /api/v1/mobile-app/bulletins", "exempt"],
        ["GET /api/mobile-app/notices", "exempt"],
        ["GET /api/v1/mobile-app/notices", "exempt"],
        ["GET /api/mobile-app/mass-timings", "exempt"],
        ["GET /api/v1/mobile-app/mass-timings", "exempt"],
        ["GET /api/mobile-app/articles", "exempt"],
        ["GET /api/v1/mobile-app/articles", "exempt"],
        ["GET /api/mobile-app/notifications", "exempt"],
        ["GET /api/v1/mobile-app/notifications", "exempt"],
        ["POST /api/mobile-app/phone-notifications", "exempt"],
        ["POST /api/v1/mobile-app/phone-notifications", "exempt"],
        ["GET /api/mobile-app/form/{id}", "exempt"],
        ["GET /api/v1/mobile-app/form/{id}", "exempt"],
        ["POST /api/forms/{slug}/submit", "exempt"],
        ["POST /api/v1/forms/{slug}/submit", "exempt"],
        ["POST /api/mobile-app/events/{id}/rsvp", "exempt"],
        ["POST /api/v1/mobile-app/events/{id}/rsvp", "exempt"],
        ["GET /api/mobile-app/rsvps", "exempt"],
        ["GET /api/v1/mobile-app/rsvps", "exempt"],
        ["GET /api/mobile-app/events/{id}/my-status", "exempt"],
        ["GET /api/v1/mobile-app/events/{id}/my-status", "exempt"],
        ["POST /api/mobile-app/certificate-request", "exempt"],
        ["POST /api/v1/mobile-app/certificate-request", "exempt"],
        ["GET /api/mobile-app/certificate-history", "exempt"],
        ["GET /api/v1/mobile-app/certificate-history", "exempt"],
        ["DELETE /api/mobile-app/certificate-requests/{id}", "exempt"],
        ["DELETE /api/v1/mobile-app/certificate-requests/{id}", "exempt"],
        ["GET /api/mobile-app/family-members", "exempt"],
        ["GET /api/v1/mobile-app/family-members", "exempt"],
        ["POST /api/mobile-app/family-members/add", "exempt"],
        ["POST /api/v1/mobile-app/family-members/add", "exempt"],
        ["DELETE /api/mobile-app/family-members/{id}", "exempt"],
        ["DELETE /api/v1/mobile-app/family-members/{id}", "exempt"],
        ["GET /api/mobile-app/second-step", "exempt"],
        ["GET /api/v1/mobile-app/second-step", "exempt"],
        ["POST /api/mobile-app/second-step/set-up/options", "exempt"],
        ["POST /api/v1/mobile-app/second-step/set-up/options", "exempt"],
        ["POST /api/mobile-app/second-step/set-up", "exempt"],
        ["POST /api/v1/mobile-app/second-step/set-up", "exempt"],
        ["POST /api/mobile-app/second-step/confirm/options", "exempt"],
        ["POST /api/v1/mobile-app/second-step/confirm/options", "exempt"],
        ["POST /api/mobile-app/second-step/confirm", "exempt"],
        ["POST /api/v1/mobile-app/second-step/confirm", "exempt"],
        ["GET /api/mobile-app/my-children", "exempt"],
        ["GET /api/v1/mobile-app/my-children", "exempt"],
        ["DELETE /api/mobile-app/my-children/{id}", "exempt"],
        ["DELETE /api/v1/mobile-app/my-children/{id}", "exempt"],
        ["GET /api/mobile-app/guest-check", "exempt"],
        ["GET /api/v1/mobile-app/guest-check", "exempt"],
        ["POST /api/mobile-app/events/{id}/guest-rsvp", "exempt"],
        ["POST /api/v1/mobile-app/events/{id}/guest-rsvp", "exempt"],
        ["GET /api/mobile-app/campaigns", "exempt"],
        ["GET /api/v1/mobile-app/campaigns", "exempt"],
        ["POST /api/mobile-app/donation", "exempt"],
        ["POST /api/v1/mobile-app/donation", "exempt"],
        ["GET /api/mobile-app/donation-history", "exempt"],
        ["GET /api/v1/mobile-app/donation-history", "exempt"],
        ["GET /api/mobile-app/give", "exempt"],
        ["GET /api/v1/mobile-app/give", "exempt"],
        ["POST /api/mobile-app/give/checkout", "exempt"],
        ["POST /api/v1/mobile-app/give/checkout", "exempt"],
        ["POST /v1/public/events/rsvps", "exempt"],
        ["GET /v1/apps/info", "exempt"],
        ["GET /v1/apps/communities", "exempt"],
        ["GET /api/v1/communities", "exempt"],
        ["GET /.well-known/apple-app-site-association", "exempt"],
        ["GET /.well-known/assetlinks.json", "exempt"],
        ["POST /v1/forms/list", "read"],
        ["POST /v1/forms/get", "read"],
        ["POST /v1/forms/create", "write"],
        ["POST /v1/forms/save-draft", "write"],
        ["POST /v1/forms/publish", "write"],
        ["POST /v1/forms/set-status", "write"],
        ["POST /v1/forms/duplicate", "write"],
        ["POST /v1/forms/delete", "write"],
        ["POST /v1/forms/deleted/list", "read"],
        ["POST /v1/forms/restore", "write"],
        ["POST /v1/forms/delete-now", "write"],
        ["POST /v1/forms/recipient-candidates", "read"],
        ["POST /v1/forms/origins/get", "read"],
        ["POST /v1/forms/origins/save", "write"],
        ["POST /v1/forms/install-ready-made", "write"],
        ["POST /v1/enquiries/list", "read"],
        ["POST /v1/enquiries/summary", "read"],
        ["POST /v1/enquiries/recent", "read"],
        ["POST /v1/enquiries/get", "read"],
        ["POST /v1/enquiries/export", "read"],
        ["POST /v1/enquiries/delete", "write"],
        ["POST /v1/enquiries/attachment/open", "read"],
        ["POST /v1/enquiries/child-field/view", "read"],
        ["POST /v1/enquiries/child-attachment/open", "read"],
        ["POST /v1/certifications/list", "read"],
        ["POST /v1/certifications/read", "read"],
        ["POST /v1/certifications/status", "write"],
        ["POST /v1/certifications/attach", "write"],
        ["POST /v1/certifications/delete", "write"],
        ["POST /v1/certifications/child-field/view", "read"],
        ["POST /v1/certifications/open", "read"],
        ["POST /v1/records/list", "read"],
        ["POST /v1/records/read", "read"],
        ["POST /v1/records/create", "write"],
        ["POST /v1/records/update", "write"],
        ["POST /v1/records/delete", "write"],
        ["POST /v1/records/deleted/list", "read"],
        ["POST /v1/records/restore", "write"],
        ["POST /v1/records/delete-now", "write"],
        ["POST /v1/records/documents/list", "read"],
        ["POST /v1/records/documents/add", "write"],
        ["POST /v1/records/documents/open", "read"],
        ["POST /v1/records/documents/remove", "write"],
        ["POST /v1/pastoral-notes/list", "read"],
        ["POST /v1/pastoral-notes/create", "write"],
        ["POST /v1/pastoral-notes/update", "write"],
        ["POST /v1/pastoral-notes/delete", "write"],
        ["POST /v1/volunteers/list", "read"],
        ["POST /v1/volunteers/read", "read"],
        ["POST /v1/volunteers/create", "write"],
        ["POST /v1/volunteers/update", "write"],
        ["POST /v1/volunteers/status", "write"],
        ["POST /v1/volunteers/delete", "write"],
        ["POST /v1/volunteers/deleted/list", "read"],
        ["POST /v1/volunteers/restore", "write"],
        ["POST /v1/volunteers/delete-now", "write"],
        ["POST /v1/volunteers/identity-checked", "write"],
        ["POST /v1/volunteers/checks/add", "write"],
        ["POST /v1/volunteers/checks/remove", "write"],
        ["POST /v1/volunteers/checks/number", "read"],
        ["POST /v1/volunteers/documents/list", "read"],
        ["POST /v1/volunteers/documents/add", "write"],
        ["POST /v1/volunteers/documents/open", "read"],
        ["POST /v1/volunteers/documents/remove", "write"],
        ["POST /v1/memberships/list", "read"],
        ["POST /v1/memberships/read", "read"],
        ["POST /v1/memberships/quote", "read"],
        ["POST /v1/memberships/create", "write"],
        ["POST /v1/memberships/update", "write"],
        ["POST /v1/memberships/renew", "write"],
        ["POST /v1/memberships/status", "write"],
        ["POST /v1/memberships/delete", "write"],
        ["POST /v1/memberships/plans/list", "read"],
        ["POST /v1/memberships/plans/create", "write"],
        ["POST /v1/memberships/plans/update", "write"],
        ["POST /v1/memberships/plans/delete", "write"],
        ["POST /v1/memberships/emails/list", "read"],
        ["POST /v1/memberships/emails/remove", "write"],
        ["POST /v1/memberships/templates/list", "read"],
        ["POST /v1/memberships/templates/save", "write"],
        ["POST /v1/memberships/templates/test", "write"],
        ["POST /v1/memberships/attention/list", "read"],
        ["POST /v1/memberships/attention/resolve", "write"],
        ["POST /v1/memberships/attention/remove", "write"],
        ["POST /v1/memberships/payments/refund", "write"],
        ["POST /v1/memberships/payments/cancel-repeat", "write"],
        ["POST /v1/memberships/settings/save", "write"],
        ["POST /v1/memberships/payments/resend-receipt", "write"],
        ["POST /v1/shop/products/list", "read"],
        ["POST /v1/shop/products/read", "read"],
        ["POST /v1/shop/products/create", "write"],
        ["POST /v1/shop/products/update", "write"],
        ["POST /v1/shop/products/delete", "write"],
        ["POST /v1/shop/categories/list", "read"],
        ["POST /v1/shop/categories/create", "write"],
        ["POST /v1/shop/categories/update", "write"],
        ["POST /v1/shop/categories/delete", "write"],
        ["POST /v1/shop/settings/read", "read"],
        ["POST /v1/shop/settings/save", "write"],
        ["POST /v1/shop/orders/list", "read"],
        ["POST /v1/shop/orders/read", "read"],
        ["POST /v1/shop/orders/status", "write"],
        ["POST /v1/shop/orders/refund", "write"],
        ["POST /v1/shop/orders/accept", "write"],
        ["POST /v1/shop/orders/delete", "write"],
        ["POST /v1/shop/orders/resend-receipt", "write"],
        ["POST /v1/shop/orders/alert/read", "read"],
        ["POST /v1/shop/orders/alert/save", "write"],
        ["GET /v1/public/memberships/plans", "exempt"],
        ["POST /v1/public/memberships/join", "exempt"],
        ["GET /v1/public/memberships/join/{session_id}", "exempt"],
        ["GET /v1/public/shop/products", "exempt"],
        ["GET /v1/public/shop/products/{id}", "exempt"],
        ["POST /v1/public/shop/checkout", "exempt"],
        ["GET /v1/public/shop/orders/{session_id}", "exempt"],
        ["POST /v1/support/requests/create", "write"],
        ["POST /v1/support/requests/reply", "write"],
        ["POST /v1/support/requests/close", "write"],
        ["POST /v1/files/uploads", "write"],
        ["POST /v1/files/uploads/complete", "write"],
        ["POST /v1/entitlements/toggle", "write"],
        ["POST /v1/ops/enrolment/start", "exempt"],
        ["POST /v1/ops/enrolment/verify", "exempt"],
        ["POST /v1/ops/passkey/register/options", "exempt"],
        ["POST /v1/ops/passkey/register/verify", "exempt"],
        ["POST /v1/ops/passkey/authenticate/options", "exempt"],
        ["POST /v1/ops/passkey/authenticate/verify", "exempt"],
        ["POST /v1/ops/session/refresh", "exempt"],
        ["POST /v1/ops/session/end", "exempt"],
        ["POST /v1/ops/second-factor/reset/options", "exempt"],
        ["POST /v1/ops/second-factor/reset", "exempt"],
        ["POST /v1/ops/second-factor/setup-code/options", "exempt"],
        ["POST /v1/ops/second-factor/setup-code", "exempt"],
        ["POST /v1/ops/organisations/get", "exempt"],
        ["POST /v1/ops/community-types/list", "exempt"],
        ["POST /v1/ops/communities/create/options", "exempt"],
        ["POST /v1/ops/communities/create", "exempt"],
        ["POST /v1/ops/communities/lifecycle/options", "exempt"],
        ["POST /v1/ops/communities/suspend", "exempt"],
        ["POST /v1/ops/communities/unsuspend", "exempt"],
        ["POST /v1/ops/organisations/billing/reconcile", "exempt"],
        ["POST /v1/ops/organisations/update", "exempt"],
        ["POST /v1/ops/communities/update", "exempt"],
        ["POST /v1/ops/community-types/create", "exempt"],
        ["POST /v1/ops/apps/list", "exempt"],
        ["POST /v1/ops/apps/get", "exempt"],
        ["POST /v1/ops/apps/create", "exempt"],
        ["POST /v1/ops/apps/update", "exempt"],
        ["POST /v1/ops/apps/listings/list", "exempt"],
        ["POST /v1/ops/apps/listings/eligible", "exempt"],
        ["POST /v1/ops/apps/listings/set", "exempt"],
        ["POST /v1/ops/billing/options", "exempt"],
        ["POST /v1/ops/billing/prices/list", "exempt"],
        ["POST /v1/ops/billing/prices/tag", "exempt"],
        ["POST /v1/ops/billing/prices/create", "exempt"],
        ["POST /v1/ops/billing/prices/change", "exempt"],
        ["POST /v1/ops/billing/prices/sync", "exempt"],
        ["POST /v1/ops/billing/prices/sync/record", "exempt"],
        ["POST /v1/ops/billing/settings/get", "exempt"],
        ["POST /v1/ops/billing/settings/change", "exempt"],
        ["POST /v1/ops/billing/organisations/get", "exempt"],
        ["POST /v1/ops/billing/organisations/special-price/set", "exempt"],
        ["POST /v1/ops/billing/organisations/special-price/cancel", "exempt"],
        ["POST /v1/ops/billing/organisations/special-price/end", "exempt"],
        ["POST /v1/ops/billing/organisations/setup-fee/override", "exempt"],
        ["POST /v1/ops/billing/organisations/price-move/start", "exempt"],
        ["POST /v1/ops/billing/organisations/price-move/cancel", "exempt"],
        ["POST /v1/ops/billing/price-moves/preview", "exempt"],
        ["POST /v1/ops/billing/price-moves/run", "exempt"],
        ["POST /v1/ops/billing/price-moves/cancel-run", "exempt"],
        ["POST /v1/ops/billing/price-moves/runs/list", "exempt"],
        ["POST /v1/ops/billing/organisations/apply-tax-rate", "exempt"],
        ["POST /v1/ops/billing/organisations/setup-fee-paid", "exempt"],
        ["POST /v1/ops/billing/organisations/mode/set", "exempt"],
        ["POST /v1/ops/support/requests/list", "exempt"],
        ["POST /v1/ops/support/requests/counts", "exempt"],
        ["POST /v1/ops/support/requests/find", "exempt"],
        ["POST /v1/ops/support/requests/options", "exempt"],
        ["POST /v1/ops/support/requests/open", "exempt"],
        ["POST /v1/ops/support/requests/answer", "exempt"],
        ["POST /v1/ops/support/requests/close", "exempt"],
        ["POST /v1/ops/support/requests/remove-text", "exempt"],
        ["POST /v1/ops/operators/options", "exempt"],
        ["POST /v1/ops/operators/grant", "exempt"],
        ["POST /v1/ops/operators/revoke", "exempt"],
        ["POST /v1/ops/operators/roles", "exempt"],
        ["POST /v1/ops/operators/enrolment-link", "exempt"],
        ["POST /v1/ops/operators/recover", "exempt"],
        ["POST /v1/ops/operators/list", "exempt"],
        ["POST /v1/ops/operators/find", "exempt"],
        ["POST /v1/ops/audit/events", "exempt"],
        ["GET /v1/ops/me", "exempt"],
        ["GET /v1/ops/directory", "exempt"],
      ]),
    );
  });

  it("enumerates every route with a largeBody marking and pins allowed patterns", () => {
    const routes = productionRoutes(envWithBilling(), pem);
    const largeBodyRoutes = Object.fromEntries(
      routes
        .filter((r) => r.largeBody !== undefined)
        .map((r) => [`${r.method} ${r.pattern}`, r.largeBody]),
    );

    expect(largeBodyRoutes).toEqual({
      "POST /v1/stripe/webhook": "webhooks",
      "POST /v1/webhooks/giving/stripe": "webhooks",
      "POST /v1/engagement/service-times/save": "content",
      "POST /v1/engagement/bulletins/save": "bulletin",
      "POST /v1/engagement/notices/create": "notice",
      "POST /v1/engagement/notices/update": "notice",
      "POST /v1/pastoral-notes/create": "pastoral-note",
      "POST /v1/pastoral-notes/update": "pastoral-note",
      "POST /v1/broadcasts/create": "broadcast",
      "POST /v1/engagement/events/create": "event",
      "POST /v1/engagement/events/update": "event",
      "POST /v1/giving/campaigns/create": "giving",
      "POST /v1/giving/campaigns/update": "giving",
      "POST /v1/public/forms/submissions": "forms",
      "POST /v1/public/memberships/join": "forms",
      "POST /v1/public/shop/checkout": "forms",
      "POST /v1/forms/create": "forms",
      "POST /v1/forms/save-draft": "forms",
      "POST /v1/support/requests/create": "support",
      "POST /v1/support/requests/reply": "support",
      "POST /v1/ops/support/requests/answer": "support",
    });

    const invalidContentRoutes = routes.filter(
      (r) =>
        (r.largeBody === "content" &&
          (r.method !== "POST" || r.pattern !== "/v1/engagement/service-times/save")) ||
        (r.largeBody === "bulletin" &&
          (r.method !== "POST" || r.pattern !== "/v1/engagement/bulletins/save")) ||
        (r.largeBody === "notice" &&
          (r.method !== "POST" ||
            !["/v1/engagement/notices/create", "/v1/engagement/notices/update"].includes(
              r.pattern,
            ))) ||
        (r.largeBody === "pastoral-note" &&
          (r.method !== "POST" ||
            !["/v1/pastoral-notes/create", "/v1/pastoral-notes/update"].includes(r.pattern))) ||
        (r.largeBody === "broadcast" &&
          (r.method !== "POST" || r.pattern !== "/v1/broadcasts/create")) ||
        (r.largeBody === "event" &&
          (r.method !== "POST" ||
            !["/v1/engagement/events/create", "/v1/engagement/events/update"].includes(
              r.pattern,
            ))) ||
        (r.largeBody === "giving" &&
          (r.method !== "POST" ||
            !["/v1/giving/campaigns/create", "/v1/giving/campaigns/update"].includes(r.pattern))) ||
        (r.largeBody === "support" &&
          (r.method !== "POST" ||
            ![
              "/v1/support/requests/create",
              "/v1/support/requests/reply",
              "/v1/ops/support/requests/answer",
            ].includes(r.pattern))),
    );
    expect(invalidContentRoutes).toEqual([]);
  });
});

describe("api boot wiring of ADMIN_ORIGIN without billing secret", () => {
  const keyArn = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
  const adminOrigin = "https://admin.example.test";

  afterEach(() => {
    FakeSESv2Client.sendImpl = undefined;
    sesInstances.length = 0;
    identityMock.readSession.mockReset();
    tenancyMock.findCommunityBySlug.mockReset();
    accessMock.holdsAnyGrant.mockReset();
    accessMock.holdsPermission.mockReset();
    accessMock.createInvitation.mockReset();
    billingMock.assertWritable.mockReset();
    billingMock.readAccount.mockReset();
    billingMock.currentSettings.mockReset();
    entitlementsMock.planBilling.mockReset();
    vi.restoreAllMocks();
  });

  it("wires ADMIN_ORIGIN onto auth deps when BILLING_SECRET_ARN is absent", () => {
    const withOrigin = readServiceEnv(
      {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        ADMIN_ORIGIN: adminOrigin,
      },
      pem,
    );
    expect(withOrigin.ok).toBe(true);
    if (!withOrigin.ok) {
      throw new Error("expected readServiceEnv to accept ADMIN_ORIGIN alone");
    }
    const boundWithOrigin = bindServices(withOrigin.env, pem);
    expect(boundWithOrigin.auth).toMatchObject({ adminOrigin });

    const withoutOrigin = readServiceEnv(
      {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
      },
      pem,
    );
    expect(withoutOrigin.ok).toBe(true);
    if (!withoutOrigin.ok) {
      throw new Error("expected readServiceEnv to accept env without ADMIN_ORIGIN");
    }
    const boundWithoutOrigin = bindServices(withoutOrigin.env, pem);
    expect(boundWithoutOrigin.auth).toMatchObject({ adminOrigin: undefined });
  });

  it("with ADMIN_ORIGIN and no billing secret, invitation create and checkout answer 503", async () => {
    const read = readServiceEnv(
      {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        ADMIN_ORIGIN: adminOrigin,
        MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
        SES_CONFIGURATION_SET: "community-hub-otp",
      },
      pem,
    );
    expect(read.ok).toBe(true);
    if (!read.ok) {
      throw new Error("expected readServiceEnv to accept ADMIN_ORIGIN without billing secret");
    }

    identityMock.readSession.mockResolvedValue({
      userId: "00000000-0000-4000-8000-000000000002",
    });
    tenancyMock.findCommunityBySlug.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000011",
      organisationId: "12345678-1234-4234-8234-1234567890ab",
    });
    accessMock.holdsAnyGrant.mockResolvedValue(true);
    accessMock.holdsPermission.mockResolvedValue(true);
    accessMock.createInvitation.mockResolvedValue({
      invitationId: "00000000-0000-4000-8000-000000000099",
      token: "sample-invite-token",
      expiresAt: new Date("2026-12-01T00:00:00.000Z"),
    });
    billingMock.assertWritable.mockResolvedValue(undefined);
    billingMock.readAccount.mockResolvedValue({
      organisationId: "12345678-1234-4234-8234-1234567890ab",
      mode: "self_serve",
      stripeCustomerId: "cus_test1",
      stripeSubscriptionId: null,
      stripeStatus: null,
      planLookupKey: null,
      quantity: null,
      currentPeriodEnd: null,
      trialEnd: null,
      trialUsedAt: null,
      unpaidSince: null,
      graceUntil: null,
      taxRateId: null,
      syncedAt: null,
    });
    billingMock.currentSettings.mockResolvedValue({
      id: "00000000-0000-4000-8000-000000000099",
      gstRateBps: 1000,
      pricesIncludeGst: true,
      trialDays: 14,
      graceDays: 7,
      stripeTaxRateId: "txr_test1",
      note: "GST settings",
      createdAt: new Date("2026-10-18T00:00:00.000Z"),
    });
    entitlementsMock.planBilling.mockResolvedValue({
      stripeLookupKey: "starter_monthly",
      trialEligible: true,
    });

    const routes = productionRoutes(read.env, pem);
    const inviteRoute = routes.find(
      (r) => r.method === "POST" && r.pattern === "/v1/access/invitations/create",
    );
    const checkoutRoute = routes.find(
      (r) => r.method === "POST" && r.pattern === "/v1/billing/checkout",
    );
    expect(inviteRoute).toBeDefined();
    expect(checkoutRoute).toBeDefined();

    const inviteReq = new Request("http://localhost/v1/access/invitations/create", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer valid-token",
        "x-community-hub-hostname": "au.api.example.test",
      },
      body: JSON.stringify({
        communitySlug: "slug-1",
        email: "invitee@example.test",
        roleKey: "staff",
      }),
    });
    const inviteRes = await withRequest(
      { requestId: "66666666-6666-4666-8666-666666666666" },
      async () =>
        inviteRoute!.handle(inviteReq, {
          billing: inviteRoute!.billing,
          pattern: inviteRoute!.pattern,
        }),
    );
    expect(inviteRes.status).toBe(503);
    expect(await inviteRes.text()).toBe("");
    expect(accessMock.createInvitation).not.toHaveBeenCalled();

    const checkoutReq = new Request("http://localhost/v1/billing/checkout", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer valid-token",
        "x-community-hub-hostname": "au.api.example.test",
      },
      body: JSON.stringify({
        communitySlug: "slug-1",
        planKey: "starter",
      }),
    });
    const checkoutRes = await withRequest(
      { requestId: "66666666-6666-4666-8666-666666666666" },
      async () =>
        checkoutRoute!.handle(checkoutReq, {
          billing: checkoutRoute!.billing,
          pattern: checkoutRoute!.pattern,
        }),
    );
    expect(checkoutRes.status).toBe(503);
    expect(await checkoutRes.text()).toBe("");
  });
});

describe("api boot wiring of the form uploads flag", () => {
  const keyArn = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;

  it("FU-23 production wiring passes the uploads flag to the forms routes", () => {
    const unset = readServiceEnv({ ...source(), ENVELOPE_KEY_ARN: keyArn }, pem);
    expect(unset.ok).toBe(true);
    if (!unset.ok) {
      throw new Error("expected readServiceEnv to accept env without FORM_UPLOADS_ENABLED");
    }
    expect(bindServices(unset.env, pem).forms.uploadsEnabled).toBe(false);
    // The public upload route ships off with the same switch (A26, M2).
    expect(bindServices(unset.env, pem).formsUpload.uploadsEnabled).toBe(false);
    const formRead = productionRoutes(unset.env, pem).find(
      (r) => r.method === "POST" && r.pattern === "/v1/forms/get",
    );
    expect(formRead).toBeDefined();

    const set = readServiceEnv(
      { ...source(), ENVELOPE_KEY_ARN: keyArn, FORM_UPLOADS_ENABLED: "true" },
      pem,
    );
    expect(set.ok).toBe(true);
    if (!set.ok) {
      throw new Error("expected readServiceEnv to accept FORM_UPLOADS_ENABLED=true");
    }
    expect(bindServices(set.env, pem).forms.uploadsEnabled).toBe(true);
    expect(bindServices(set.env, pem).formsUpload.uploadsEnabled).toBe(true);
  });

  it("FU-A26-L1 with the bucket variables set, each files-backed bind has a files service", () => {
    const withFiles = readServiceEnv(
      {
        ...source(),
        ENVELOPE_KEY_ARN: keyArn,
        FILES_BUCKET: "synthetic-private-files",
        PUBLIC_FILES_BUCKET: "synthetic-public-files",
        PUBLIC_FILES_BASE_URL: "https://files.example.test",
        PUBLIC_FILES_DISTRIBUTION_ID: "ESYNTHETIC0001",
      },
      pem,
    );
    expect(withFiles.ok).toBe(true);
    if (!withFiles.ok) {
      throw new Error("expected readServiceEnv to accept the files bucket variables");
    }
    const bound = bindServices(withFiles.env, pem);
    expect(bound.formsPublic.files).toBeTypeOf("function");
    expect(bound.formsUpload.files).toBeTypeOf("function");
    expect(bound.enquiries.files).toBeTypeOf("function");
    expect(bound.enquiriesChildView.files).toBeTypeOf("function");
    expect(bound.retention.releaseFiles).toBeTypeOf("function");
    // A27 L2: the forms delete and the retention pass each hold the files service.
    expect(bound.forms.files).toBeTypeOf("function");
    expect(bound.retention.files).toBeTypeOf("function");

    const unset = readServiceEnv({ ...source(), ENVELOPE_KEY_ARN: keyArn }, pem);
    expect(unset.ok).toBe(true);
    if (!unset.ok) {
      throw new Error("expected readServiceEnv to accept env without the bucket variables");
    }
    const bare = bindServices(unset.env, pem);
    expect(bare.formsUpload.files).toBeUndefined();
    expect(bare.retention.releaseFiles).toBeUndefined();
    expect(bare.forms.files).toBeUndefined();
    expect(bare.retention.files).toBeUndefined();
  });
});
