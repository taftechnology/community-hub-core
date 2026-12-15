import type { KmsPort } from "@community-hub/crypto";
import {
  beginPasskeyAuthentication,
  readOperatorSession,
  verifyPasskeyAssertion,
  type PasskeyBinding,
} from "@community-hub/identity";

import type { Checkout } from "./checkout.js";
import { OPS_ACCESS_COOKIE, originAllowed, readJson, readOpsCookie } from "./ops-cookies.js";

// The write guard of the ops surface (ADR 0023 point 8). The checks run in this order, so nobody
// learns anything without passing the earlier ones: Origin, operator session, rule (role and
// permission), body shape, passkey assertion, and the rule read again from a fresh session read.

type OpsSql = Parameters<typeof readOperatorSession>[0];

export type OpsGuardDeps = {
  checkout: Checkout<OpsSql>;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
  opsHostname: string;
  // Read on every check, so a role map that changes between calls is honoured.
  readonly permissions: ReadonlyMap<string, readonly string[]>;
};

// The operator holds `requiredRole` when one is given, and holds a role that maps to `permission`.
export type OpsRule = { permission: string; requiredRole?: string | undefined };

export type OpsOperator = { token: string; userId: string };

export type OpsAssertion = {
  credentialId: string;
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
};

export function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

export function bytesFrom(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

export function empty(status: number, headersInit?: Headers): Response {
  const headers = new Headers(headersInit);
  if (!headers.has("cache-control")) {
    headers.set("cache-control", "no-store");
  }
  return new Response(null, { status, headers });
}

export function jsonResponse(status: number, body: unknown, headersInit?: Headers): Response {
  const headers = new Headers(headersInit);
  if (!headers.has("cache-control")) {
    headers.set("cache-control", "no-store");
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return new Response(JSON.stringify(body), { status, headers });
}

function satisfies(deps: OpsGuardDeps, roles: readonly string[], rule: OpsRule): boolean {
  return (
    (rule.requiredRole === undefined || roles.includes(rule.requiredRole)) &&
    roles.some((role) => deps.permissions.get(role)?.includes(rule.permission))
  );
}

export async function requireOperator(
  deps: OpsGuardDeps,
  request: Request,
  rule: OpsRule,
): Promise<OpsOperator | Response> {
  if (!originAllowed(request, deps.opsHostname)) {
    return empty(403);
  }
  const token = readOpsCookie(request, OPS_ACCESS_COOKIE);
  if (token === undefined) {
    return empty(401);
  }
  const session = await deps.checkout("identity", (sql) =>
    readOperatorSession(sql, deps.kms, deps.keyArn, {
      accessToken: token,
      now: deps.now(),
    }),
  );
  if (session === null) {
    return empty(401);
  }
  if (!satisfies(deps, session.roles, rule)) {
    return empty(403);
  }
  return { token, userId: session.userId };
}

export async function handlePasskeyOptions(
  deps: OpsGuardDeps,
  request: Request,
  rule: OpsRule,
  schema: { safeParse(data: unknown): { success: true; data: unknown } | { success: false } },
): Promise<Response> {
  const operator = await requireOperator(deps, request, rule);
  if (operator instanceof Response) {
    return operator;
  }
  const body = await readJson(request, schema);
  if (body === undefined) {
    return empty(400);
  }
  // The challenge belongs to this operator, so another operator's passkey cannot answer it.
  const options = await deps.checkout("identity", (sql) =>
    beginPasskeyAuthentication(sql, {
      rpId: deps.opsHostname.toLowerCase(),
      now: deps.now(),
      userVerification: "required",
      challengeUserId: operator.userId,
    }),
  );
  return jsonResponse(200, {
    challenge: base64url(options.challenge),
    rpId: options.rpId,
    userVerification: "required",
  });
}

export async function verifyAssertionAndRecheck(
  deps: OpsGuardDeps,
  operator: OpsOperator,
  assertion: OpsAssertion,
  rule: OpsRule,
  onStage: (stage: string) => void,
  // The organisation, community and ticket the challenge must have been issued for (admin sessions).
  binding?: PasskeyBinding,
): Promise<Response | null> {
  const verified = await deps.checkout("identity", (sql) =>
    verifyPasskeyAssertion(sql, {
      rpId: deps.opsHostname.toLowerCase(),
      now: deps.now(),
      credentialId: bytesFrom(assertion.credentialId),
      clientDataJSON: bytesFrom(assertion.clientDataJSON),
      authenticatorData: bytesFrom(assertion.authenticatorData),
      signature: bytesFrom(assertion.signature),
      acceptLegacy: false,
      requireUvFlag: true,
      requireUserVerified: true,
      challengeUserId: operator.userId,
      expectedUserId: operator.userId,
      ...(binding === undefined ? {} : { expectedBinding: binding }),
    }),
  );
  if (verified === null) {
    return jsonResponse(403, { error: "fresh_required" });
  }

  onStage("role");
  const current = await deps.checkout("identity", (sql) =>
    readOperatorSession(sql, deps.kms, deps.keyArn, {
      accessToken: operator.token,
      now: deps.now(),
    }),
  );
  if (current === null) {
    return empty(401);
  }
  if (!satisfies(deps, current.roles, rule)) {
    return empty(403);
  }
  return null;
}
