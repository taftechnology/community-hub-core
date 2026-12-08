import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import {
  beginPasskeyAuthentication,
  readOperatorSession,
  verifyPasskeyAssertion,
} from "@community-hub/identity";

import {
  handlePasskeyOptions,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsAssertion,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

vi.mock("@community-hub/identity", async (importOriginal) => ({
  ...(await importOriginal()),
  readOperatorSession: vi.fn(),
  beginPasskeyAuthentication: vi.fn(),
  verifyPasskeyAssertion: vi.fn(),
}));

const mSession = vi.mocked(readOperatorSession);
const mBegin = vi.mocked(beginPasskeyAuthentication);
const mVerify = vi.mocked(verifyPasskeyAssertion);

const HOST = "ops.example.test";
const USER_ID = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-12-08T00:00:00.000Z");
const PERMISSION = "ops.second_factor.reset";
const SECURITY_RULE: OpsRule = { permission: PERMISSION, requiredRole: "platform_security" };
const NO_ROLE_RULE: OpsRule = { permission: PERMISSION };
const ASSERTION: OpsAssertion = {
  credentialId: "AQ",
  clientDataJSON: "AQ",
  authenticatorData: "AQ",
  signature: "AQ",
};

function sessionFor(roles: string[]): Awaited<ReturnType<typeof readOperatorSession>> {
  return { userId: USER_ID, roles } as unknown as Awaited<ReturnType<typeof readOperatorSession>>;
}

function makeDeps(
  permissions: ReadonlyMap<string, readonly string[]> = new Map([
    ["platform_security", [PERMISSION]],
  ]),
): OpsGuardDeps {
  return {
    checkout: (_role, run) => run({} as never),
    kms: {} as KmsPort,
    keyArn: "arn:aws:kms:ap-southeast-2:123456789012:key/mrk-0",
    now: () => NOW,
    opsHostname: HOST,
    permissions,
  };
}

function post(
  init: { origin?: string | null; cookie?: string | null; body?: unknown } = {},
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  const origin = init.origin === undefined ? `https://${HOST}` : init.origin;
  if (origin !== null) {
    headers.set("origin", origin);
  }
  const cookie = init.cookie === undefined ? "__Host-ops_at=token-1" : init.cookie;
  if (cookie !== null) {
    headers.set("cookie", cookie);
  }
  return new Request(`https://${HOST}/v1/ops/x`, {
    method: "POST",
    headers,
    body: JSON.stringify(init.body ?? {}),
  });
}

const acceptAny = { safeParse: (data: unknown) => ({ success: true as const, data }) };
const rejectAll = { safeParse: () => ({ success: false as const }) };

beforeEach(() => {
  vi.resetAllMocks();
  mBegin.mockResolvedValue({
    challenge: new Uint8Array([1, 2, 3]),
    rpId: HOST,
  } as unknown as Awaited<ReturnType<typeof beginPasskeyAuthentication>>);
});

describe("ops guard order (ADR 0023 point 8)", () => {
  it("refuses a bad Origin before it reads the cookie or the session", async () => {
    const response = await requireOperator(
      makeDeps(),
      post({ origin: "https://evil.example.test" }),
      SECURITY_RULE,
    );
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(403);
    expect(mSession).not.toHaveBeenCalled();
  });

  it("refuses a missing cookie with 401 before it reads a session", async () => {
    const response = await requireOperator(makeDeps(), post({ cookie: null }), SECURITY_RULE);
    expect((response as Response).status).toBe(401);
    expect(mSession).not.toHaveBeenCalled();
  });

  it("refuses an unknown session with 401, and a failing rule with 403, before the body is read", async () => {
    mSession.mockResolvedValueOnce(null);
    const unknown = await handlePasskeyOptions(makeDeps(), post(), SECURITY_RULE, rejectAll);
    expect(unknown.status).toBe(401);

    mSession.mockResolvedValueOnce(sessionFor(["platform_support"]));
    // The body is invalid too; the rule answers first.
    const denied = await handlePasskeyOptions(makeDeps(), post(), SECURITY_RULE, rejectAll);
    expect(denied.status).toBe(403);
    expect(mBegin).not.toHaveBeenCalled();
  });

  it("reads the body after the rule and starts the challenge only after both", async () => {
    mSession.mockResolvedValue(sessionFor(["platform_security"]));
    const badBody = await handlePasskeyOptions(makeDeps(), post(), SECURITY_RULE, rejectAll);
    expect(badBody.status).toBe(400);
    expect(mBegin).not.toHaveBeenCalled();

    const ok = await handlePasskeyOptions(makeDeps(), post(), SECURITY_RULE, acceptAny);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      challenge: "AQID",
      rpId: HOST,
      userVerification: "required",
    });
    expect(mBegin).toHaveBeenCalledTimes(1);
    expect(mBegin.mock.calls[0]?.[1]).toMatchObject({ challengeUserId: USER_ID });
  });

  it("verifies the assertion first and reads the session again only after it passes", async () => {
    const calls: string[] = [];
    mVerify.mockImplementation(() => {
      calls.push("assertion");
      return Promise.resolve(null);
    });
    mSession.mockImplementation(() => {
      calls.push("session");
      return Promise.resolve(sessionFor(["platform_security"]));
    });
    const stages: string[] = [];
    const refused = await verifyAssertionAndRecheck(
      makeDeps(),
      { token: "token-1", userId: USER_ID },
      ASSERTION,
      SECURITY_RULE,
      (stage) => stages.push(stage),
    );
    expect(refused?.status).toBe(403);
    expect(await refused?.json()).toEqual({ error: "fresh_required" });
    expect(calls).toEqual(["assertion"]);
    expect(stages).toEqual([]);

    mVerify.mockImplementation(() => {
      calls.push("assertion");
      return Promise.resolve({} as never);
    });
    calls.length = 0;
    const passed = await verifyAssertionAndRecheck(
      makeDeps(),
      { token: "token-1", userId: USER_ID },
      ASSERTION,
      SECURITY_RULE,
      (stage) => stages.push(stage),
    );
    expect(passed).toBeNull();
    expect(calls).toEqual(["assertion", "session"]);
    expect(stages).toEqual(["role"]);
  });
});

describe("a role removed between the first check and the assertion", () => {
  it("refuses with 403 when the rule no longer holds at the second read", async () => {
    mSession.mockResolvedValueOnce(sessionFor(["platform_security"]));
    const operator = await requireOperator(makeDeps(), post(), SECURITY_RULE);
    expect(operator).toEqual({ token: "token-1", userId: USER_ID });

    mVerify.mockResolvedValue({} as never);
    mSession.mockResolvedValueOnce(sessionFor(["platform_support"]));
    const refused = await verifyAssertionAndRecheck(
      makeDeps(),
      operator as { token: string; userId: string },
      ASSERTION,
      SECURITY_RULE,
      () => undefined,
    );
    expect(mVerify).toHaveBeenCalledTimes(1);
    expect(refused?.status).toBe(403);
  });

  it("refuses with 401 when the session is gone at the second read", async () => {
    mVerify.mockResolvedValue({} as never);
    mSession.mockResolvedValueOnce(null);
    const refused = await verifyAssertionAndRecheck(
      makeDeps(),
      { token: "token-1", userId: USER_ID },
      ASSERTION,
      SECURITY_RULE,
      () => undefined,
    );
    expect(refused?.status).toBe(401);
  });
});

describe("the rule: required role and permission", () => {
  it("gives 403 to platform_admin when the map grants it the permission but the role is required", async () => {
    const deps = makeDeps(
      new Map([
        ["platform_admin", [PERMISSION]],
        ["platform_support", [PERMISSION]],
        ["platform_security", [PERMISSION]],
      ]),
    );
    mSession.mockResolvedValue(sessionFor(["platform_admin"]));
    const first = await requireOperator(deps, post(), SECURITY_RULE);
    expect((first as Response).status).toBe(403);

    mVerify.mockResolvedValue({} as never);
    const second = await verifyAssertionAndRecheck(
      deps,
      { token: "token-1", userId: USER_ID },
      ASSERTION,
      SECURITY_RULE,
      () => undefined,
    );
    expect(second?.status).toBe(403);
  });

  it("gives 403 to the required role when the map has no such permission for it", async () => {
    mSession.mockResolvedValue(sessionFor(["platform_security"]));
    const deps = makeDeps(new Map([["platform_security", ["ops.directory.view"]]]));
    const response = await requireOperator(deps, post(), SECURITY_RULE);
    expect((response as Response).status).toBe(403);
  });

  it("lets a holder of the required role and the permission through, with any extra role", async () => {
    mSession.mockResolvedValue(sessionFor(["platform_support", "platform_security"]));
    const response = await requireOperator(makeDeps(), post(), SECURITY_RULE);
    expect(response).toEqual({ token: "token-1", userId: USER_ID });
  });

  it("needs only the permission when no role is required", async () => {
    const deps = makeDeps(new Map([["platform_admin", [PERMISSION]]]));
    mSession.mockResolvedValue(sessionFor(["platform_admin"]));
    expect(await requireOperator(deps, post(), NO_ROLE_RULE)).toEqual({
      token: "token-1",
      userId: USER_ID,
    });
    mSession.mockResolvedValue(sessionFor(["platform_support"]));
    expect(((await requireOperator(deps, post(), NO_ROLE_RULE)) as Response).status).toBe(403);
  });

  it("reads the permission map on every check", async () => {
    let permissions: ReadonlyMap<string, readonly string[]> = new Map([
      ["platform_security", [PERMISSION]],
    ]);
    const deps: OpsGuardDeps = {
      ...makeDeps(),
      get permissions() {
        return permissions;
      },
    };
    mSession.mockResolvedValue(sessionFor(["platform_security"]));
    expect(await requireOperator(deps, post(), SECURITY_RULE)).not.toBeInstanceOf(Response);
    permissions = new Map();
    expect(await requireOperator(deps, post(), SECURITY_RULE)).toBeInstanceOf(Response);
  });
});
