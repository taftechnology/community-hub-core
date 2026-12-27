import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({
  startEmailOtp: vi.fn(),
  verifyEmailOtp: vi.fn(),
  readSecondFactorPrompt: vi.fn(),
  beginTenantPasskeyRegistration: vi.fn(),
  finishTenantPasskeyRegistration: vi.fn(),
  beginPasskeyAuthentication: vi.fn(),
  signInWithPasskey: vi.fn(),
  readSession: vi.fn(),
  refreshSession: vi.fn(),
  endSession: vi.fn(),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return { ...actual, ...identity };
});

const billing = vi.hoisted(() => ({
  assertWritable: vi.fn(),
}));

vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});

import { OtpMailUnavailable, rejectingSecondFactorNotice } from "@community-hub/identity";

import { authRoutes, type AuthDeps } from "./auth-routes.js";

const AUTH_HOSTNAME = "auth.au.example.test";
const API_HOSTNAME = "au.api.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";

function deps(
  log: AuthDeps["log"] = () => undefined,
  adminOrigin: string | undefined = ADMIN_ORIGIN,
): AuthDeps {
  return {
    checkout: (_role, run) => run({} as never),
    kms: {} as AuthDeps["kms"],
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-example",
    mail: { send: () => Promise.resolve() },
    notice: rejectingSecondFactorNotice,
    now: () => new Date("2026-10-11T00:00:00.000Z"),
    authHostname: AUTH_HOSTNAME,
    adminOrigin,
    log,
  };
}

function request(path: string, hostname: string, body: unknown, authorization?: string): Request {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": hostname,
  });
  if (authorization !== undefined) {
    headers.set("authorization", authorization);
  }
  return new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function route(path: string, bound: AuthDeps = deps()) {
  const found = authRoutes(bound).find((item) => item.pattern === path);
  if (found === undefined) {
    throw new Error(`missing ${path}`);
  }
  return {
    ...found,
    handle: (request: Request, context = { billing: found.billing, pattern: found.pattern }) =>
      found.handle(request, context),
  };
}

describe("auth routes", () => {
  it("registers the nine tenant routes", () => {
    const routes = authRoutes(deps());
    expect(routes.map((item) => `${item.method} ${item.pattern}`)).toEqual([
      "POST /v1/auth/email-otp/start",
      "POST /v1/auth/email-otp/verify",
      "POST /v1/auth/passkey/register/options",
      "POST /v1/auth/passkey/register/verify",
      "POST /v1/auth/passkey/authenticate/options",
      "POST /v1/auth/passkey/authenticate/verify",
      "POST /v1/auth/session/refresh",
      "POST /v1/auth/session/end",
      "POST /v1/auth/support-session/claim",
    ]);
    expect(routes.every((item) => item.surface === "tenant")).toBe(true);
    const source = readFileSync(new URL("./auth-routes.ts", import.meta.url), "utf8");
    expect(source).toContain('checkout("identity"');
    expect(source).not.toContain('checkout("app"');
    expect(source).not.toContain('checkout("platform"');
  });

  it("starts on the auth hostname and hides the address from the logger", async () => {
    identity.startEmailOtp.mockResolvedValue(undefined);
    const entries: unknown[] = [];
    const bound = deps((message, fields) => {
      entries.push({ message, fields });
    });
    const response = await route("/v1/auth/email-otp/start", bound).handle(
      request("/v1/auth/email-otp/start", AUTH_HOSTNAME, { email: "ada@example.com" }),
    );
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(identity.startEmailOtp).toHaveBeenCalledOnce();

    identity.verifyEmailOtp.mockResolvedValue(null);
    const verify = await route("/v1/auth/email-otp/verify", bound).handle(
      request("/v1/auth/email-otp/verify", AUTH_HOSTNAME, {
        email: "ada@example.com",
        code: "01234567",
      }),
    );
    expect(verify.status).toBe(401);
    const logged = JSON.stringify(entries);
    expect(logged).not.toContain("ada@example.com");
    expect(logged).not.toContain("01234567");
  });

  it("returns 404 with an empty body on the api hostname", async () => {
    identity.startEmailOtp.mockClear();
    const response = await route("/v1/auth/email-otp/start").handle(
      request("/v1/auth/email-otp/start", API_HOSTNAME, { email: "ada@example.com" }),
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    expect(identity.startEmailOtp).not.toHaveBeenCalled();
  });

  it("returns tokens when verify succeeds and 401 when it does not", async () => {
    identity.verifyEmailOtp.mockResolvedValueOnce(null);
    const missing = await route("/v1/auth/email-otp/verify").handle(
      request("/v1/auth/email-otp/verify", AUTH_HOSTNAME, {
        email: "ada@example.com",
        code: "01234567",
      }),
    );
    expect(missing.status).toBe(401);
    expect(await missing.text()).toBe("");

    identity.verifyEmailOtp.mockResolvedValueOnce({
      userId: "user-1",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresIn: 900,
    });
    identity.readSecondFactorPrompt.mockResolvedValueOnce({
      secondFactor: "verify",
      methods: ["totp", "passkey", "backup_code"],
      setupCodeRequired: false,
    });
    const verified = await route("/v1/auth/email-otp/verify").handle(
      request("/v1/auth/email-otp/verify", AUTH_HOSTNAME, {
        email: "ada@example.com",
        code: "01234567",
      }),
    );
    expect(verified.status).toBe(200);
    expect(verified.headers.get("cache-control")).toBe("no-store");
    expect(await verified.json()).toEqual({
      secondFactor: "verify",
      methods: ["totp", "passkey", "backup_code"],
      passkeysAvailable: true,
      setupCodeRequired: false,
      accessToken: "access-token",
      expiresIn: 900,
    });
  });

  it("maps setupCodeRequired from readSecondFactorPrompt and answers 403 on gated passkey register outcomes", async () => {
    identity.verifyEmailOtp.mockResolvedValueOnce({
      userId: "user-1",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresIn: 900,
    });
    identity.readSecondFactorPrompt.mockResolvedValueOnce({
      secondFactor: "setup",
      methods: ["totp", "passkey"],
      setupCodeRequired: true,
    });
    const verified = await route("/v1/auth/email-otp/verify").handle(
      request("/v1/auth/email-otp/verify", AUTH_HOSTNAME, {
        email: "ada@example.test",
        code: "01234567",
      }),
    );
    expect(verified.status).toBe(200);
    expect(await verified.json()).toEqual({
      secondFactor: "setup",
      methods: ["totp", "passkey"],
      passkeysAvailable: true,
      setupCodeRequired: true,
      accessToken: "access-token",
      expiresIn: 900,
    });

    const entries: unknown[] = [];
    const bound = deps((message, fields) => {
      entries.push({ message, fields });
    });
    identity.beginTenantPasskeyRegistration.mockResolvedValueOnce({
      outcome: "setup_code_required",
    });
    const optsRes = await route("/v1/auth/passkey/register/options", bound).handle(
      request("/v1/auth/passkey/register/options", AUTH_HOSTNAME, {}, "Bearer tok-1"),
    );
    expect(optsRes.status).toBe(403);
    expect(await optsRes.text()).toBe("");

    identity.finishTenantPasskeyRegistration.mockResolvedValueOnce({
      outcome: "setup_code_required",
    });
    const verifyRes = await route("/v1/auth/passkey/register/verify", bound).handle(
      request(
        "/v1/auth/passkey/register/verify",
        AUTH_HOSTNAME,
        { clientDataJSON: "YQ", attestationObject: "YQ" },
        "Bearer tok-1",
      ),
    );
    expect(verifyRes.status).toBe(403);
    expect(await verifyRes.text()).toBe("");
    expect(entries).toEqual([
      {
        message: "second_factor",
        fields: {
          route: "/v1/auth/passkey/register/options",
          status: 403,
          reason: "setup_code_required",
        },
      },
      {
        message: "second_factor",
        fields: {
          route: "/v1/auth/passkey/register/verify",
          status: 403,
          reason: "setup_code_required",
        },
      },
    ]);
  });

  it("rejects a body whose content-type is not json", async () => {
    identity.startEmailOtp.mockClear();
    const headers = new Headers({
      "content-type": "text/plain",
      "x-community-hub-hostname": AUTH_HOSTNAME,
    });
    const response = await route("/v1/auth/email-otp/start").handle(
      new Request("http://127.0.0.1/v1/auth/email-otp/start", {
        method: "POST",
        headers,
        body: JSON.stringify({ email: "ada@example.com" }),
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(identity.startEmailOtp).not.toHaveBeenCalled();
  });

  it("answers the passkey registration options, which carry the address, with no-store", async () => {
    identity.beginTenantPasskeyRegistration.mockResolvedValueOnce({
      outcome: "started",
      options: {
        challenge: new Uint8Array(32),
        rp: { id: "admin.au.example.test" },
        user: {
          id: new Uint8Array(16),
          name: "synthetic@example.test",
          displayName: "synthetic@example.test",
        },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        attestation: "none",
        authenticatorSelection: { userVerification: "required", residentKey: "required" },
      },
    });

    const response = await route("/v1/auth/passkey/register/options").handle(
      request("/v1/auth/passkey/register/options", AUTH_HOSTNAME, {}, "Bearer tok-1"),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("rejects register and verify when the bearer is missing or invalid", async () => {
    identity.beginTenantPasskeyRegistration.mockClear();
    identity.finishTenantPasskeyRegistration.mockClear();
    for (const path of ["/v1/auth/passkey/register/options", "/v1/auth/passkey/register/verify"]) {
      for (const authorization of [undefined, "Basic abc", "Bearer"]) {
        const body = path.endsWith("/verify")
          ? { clientDataJSON: "YQ", attestationObject: "YQ" }
          : {};
        const response = await route(path).handle(
          request(path, AUTH_HOSTNAME, body, authorization),
        );
        expect(response.status).toBe(401);
        expect(await response.text()).toBe("");
      }
    }
    expect(identity.beginTenantPasskeyRegistration).not.toHaveBeenCalled();
    expect(identity.finishTenantPasskeyRegistration).not.toHaveBeenCalled();
  });

  it("returns 401 for register options without a bearer token", async () => {
    identity.beginTenantPasskeyRegistration.mockClear();
    const response = await route("/v1/auth/passkey/register/options").handle(
      request("/v1/auth/passkey/register/options", AUTH_HOSTNAME, {}),
    );
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    expect(identity.beginTenantPasskeyRegistration).not.toHaveBeenCalled();
  });

  it("sends no-store on passkey and refresh token responses", async () => {
    const session = {
      userId: "user-1",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresIn: 900 as const,
    };
    identity.signInWithPasskey.mockResolvedValueOnce({
      outcome: "signed_in",
      tokens: session,
    });
    const authenticated = await route("/v1/auth/passkey/authenticate/verify").handle(
      request("/v1/auth/passkey/authenticate/verify", AUTH_HOSTNAME, {
        credentialId: "YQ",
        clientDataJSON: "YQ",
        authenticatorData: "YQ",
        signature: "YQ",
      }),
    );
    expect(authenticated.status).toBe(200);
    expect(authenticated.headers.get("cache-control")).toBe("no-store");

    identity.refreshSession.mockResolvedValueOnce(session);
    const refreshed = await route("/v1/auth/session/refresh").handle(
      request("/v1/auth/session/refresh", AUTH_HOSTNAME, { refreshToken: "refresh-token" }),
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 503 with an empty body when mail is unavailable", async () => {
    identity.startEmailOtp.mockRejectedValue(new OtpMailUnavailable());
    const response = await route("/v1/auth/email-otp/start").handle(
      request("/v1/auth/email-otp/start", AUTH_HOSTNAME, { email: "ada@example.com" }),
    );
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
  });

  it("/v1/auth/session/refresh answers normally and assertWritable is not called", async () => {
    billing.assertWritable.mockRejectedValue(new Error("should not be called"));
    const session = {
      userId: "user-1",
      accessToken: "access-token",
      refreshToken: "refresh-token",
      expiresIn: 900 as const,
    };
    identity.refreshSession.mockResolvedValueOnce(session);
    const refreshed = await route("/v1/auth/session/refresh").handle(
      request("/v1/auth/session/refresh", AUTH_HOSTNAME, { refreshToken: "refresh-token" }),
    );
    expect(refreshed.status).toBe(200);
    expect(billing.assertWritable).not.toHaveBeenCalled();
  });

  it("ends session on /v1/auth/session/end and logs no token", async () => {
    identity.endSession.mockClear();
    const token = "garbled-" + "session-token";
    const entries: unknown[] = [];
    const bound = deps((message, fields) => {
      entries.push({ message, fields });
    });

    const ok = await route("/v1/auth/session/end", bound).handle(
      request("/v1/auth/session/end", AUTH_HOSTNAME, {}, `Bearer ${token}`),
    );
    expect(ok.status).toBe(204);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect(await ok.text()).toBe("");
    expect(identity.endSession).toHaveBeenCalledOnce();
    expect(identity.endSession).toHaveBeenCalledWith(expect.anything(), bound.kms, bound.keyArn, {
      accessToken: token,
      now: bound.now(),
    });

    const logged = JSON.stringify(entries);
    expect(logged).not.toContain(token);
  });

  it("enforces auth, bearer, body, media type, and hostname on /v1/auth/session/end", async () => {
    identity.endSession.mockClear();
    const token = "valid-" + "session-token";

    // No authorization header -> 401, empty body, endSession not called
    const noAuth = await route("/v1/auth/session/end").handle(
      request("/v1/auth/session/end", AUTH_HOSTNAME, {}),
    );
    expect(noAuth.status).toBe(401);
    expect(await noAuth.text()).toBe("");
    expect(identity.endSession).not.toHaveBeenCalled();

    // authorization: Basic abc -> 401
    const basicAuth = await route("/v1/auth/session/end").handle(
      request("/v1/auth/session/end", AUTH_HOSTNAME, {}, "Basic abc"),
    );
    expect(basicAuth.status).toBe(401);
    expect(await basicAuth.text()).toBe("");
    expect(identity.endSession).not.toHaveBeenCalled();

    // Valid bearer and body {"extra":1} -> 400, endSession not called
    const extraBody = await route("/v1/auth/session/end").handle(
      request("/v1/auth/session/end", AUTH_HOSTNAME, { extra: 1 }, `Bearer ${token}`),
    );
    expect(extraBody.status).toBe(400);
    expect(await extraBody.text()).toBe("");
    expect(identity.endSession).not.toHaveBeenCalled();

    // Valid bearer with content-type: text/plain -> 400
    const plainHeaders = new Headers({
      "content-type": "text/plain",
      "x-community-hub-hostname": AUTH_HOSTNAME,
      authorization: `Bearer ${token}`,
    });
    const textPlain = await route("/v1/auth/session/end").handle(
      new Request("http://127.0.0.1/v1/auth/session/end", {
        method: "POST",
        headers: plainHeaders,
        body: JSON.stringify({}),
      }),
    );
    expect(textPlain.status).toBe(400);
    expect(await textPlain.text()).toBe("");
    expect(identity.endSession).not.toHaveBeenCalled();

    // Api hostname instead of the auth hostname -> 404, empty body
    const wrongHost = await route("/v1/auth/session/end").handle(
      request("/v1/auth/session/end", API_HOSTNAME, {}, `Bearer ${token}`),
    );
    expect(wrongHost.status).toBe(404);
    expect(await wrongHost.text()).toBe("");
    expect(identity.endSession).not.toHaveBeenCalled();
  });
});
