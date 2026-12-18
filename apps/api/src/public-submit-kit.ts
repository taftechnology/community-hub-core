import { createHmac } from "node:crypto";

import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { assertWritable, BillingReadOnly } from "@community-hub/billing";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import { readSnapshot } from "@community-hub/entitlements";
import { evaluate } from "@community-hub/entitlements-eval";
import { isAllowedOriginIn } from "@community-hub/forms";
import { findCommunityOrganisationId, isCommunitySuspended } from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import { checkEntitlement, type EntitlementGuardDeps } from "./entitlement-guard.js";
import { presentedHostname } from "./gate.js";
import { PUBLIC_RATE_LIMIT_KEY_MIN_BYTES } from "./env.js";
import type { TurnstileResult } from "./turnstile.js";

/**
 * The steps every public write shares: the form submit now, the event RSVP next. A route imports
 * these and keeps only what is its own (its body, its target and its work). Nothing here reads or
 * logs a value a visitor typed, an address, or a community id.
 */

/** Written by the API gateway from the connection's source address. Never a client's own claim. */
export const CLIENT_IP_HEADER = "x-community-hub-client-ip";

const MAX_ADDRESS_LENGTH = 64;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

export type PublicScope = { readonly orgId: string; readonly communityId: string };

// ---- Uniform answers ------------------------------------------------------------------------

/** The bare 404 every not-available cause gets: one status, no body, one header set. */
export function notFound(): Response {
  return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
}

export function bare(status: number): Response {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}

export function jsonAnswer(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

/** 503 `{"error":"unavailable"}`: a secret or the client address is missing, or Turnstile is down. */
export function unavailable(): Response {
  return jsonAnswer(503, { error: "unavailable" });
}

/** 429 `{"error":"rate_limited"}` with `retry-after: 60`. */
export function rateLimited(): Response {
  return jsonAnswer(429, { error: "rate_limited" }, { "retry-after": "60" });
}

/** Turnstile's verdict as an answer: `null` means it passed and the route goes on. */
export function turnstileRefusal(result: TurnstileResult): Response | null {
  if (result === "passed") {
    return null;
  }
  return result === "failed" ? jsonAnswer(403, { error: "turnstile_failed" }) : unavailable();
}

// ---- Request steps --------------------------------------------------------------------------

/** Step 1: the request names the API hostname. */
export function onApiHostname(request: Request, apiHostname: string): boolean {
  return presentedHostname(request) === apiHostname.toLowerCase();
}

/** Step 2: `content-type` is `application/json`, parameters ignored. */
export function isJsonRequest(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** Step 3a: the body parses as JSON. A parse failure is the caller's bare 400. */
export async function readJsonBody(
  request: Request,
): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false }> {
  try {
    return { ok: true, value: await request.json() };
  } catch {
    return { ok: false };
  }
}

export type PublicConfig = {
  /** The Turnstile secret, or nothing when it is not provisioned. */
  readonly turnstileSecret: string | undefined;
  /** The decoded limiter key, or nothing when it is missing or under 32 bytes. */
  readonly limiterKey: Uint8Array | undefined;
};

export type ConfigCheck =
  | { readonly ok: true; readonly key: Uint8Array; readonly address: string }
  | { readonly ok: false; readonly response: Response };

/**
 * Step 4: the secrets and the client address are all present, or the answer is 503 before Turnstile
 * is called and before anything is counted. There is no fallback key and no shared bucket for a
 * request without the gateway's address header: both fail closed.
 */
export function checkConfig(config: PublicConfig, request: Request): ConfigCheck {
  const key = config.limiterKey;
  if (
    config.turnstileSecret === undefined ||
    config.turnstileSecret.length === 0 ||
    key === undefined ||
    key.length < PUBLIC_RATE_LIMIT_KEY_MIN_BYTES
  ) {
    return { ok: false, response: unavailable() };
  }
  const address = request.headers.get(CLIENT_IP_HEADER)?.trim();
  if (address === undefined || address.length === 0 || address.length > MAX_ADDRESS_LENGTH) {
    return { ok: false, response: unavailable() };
  }
  return { ok: true, key, address };
}

export type OriginHeader =
  | { readonly kind: "absent" }
  | { readonly kind: "malformed" }
  | { readonly kind: "present"; readonly origin: string };

/** Step 5: an `Origin` header, if present, is a well-formed origin (scheme, host, optional port). */
export function readOrigin(request: Request): OriginHeader {
  const raw = request.headers.get("origin");
  if (raw === null) {
    return { kind: "absent" };
  }
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== raw) {
      return { kind: "malformed" };
    }
    return { kind: "present", origin: raw };
  } catch {
    return { kind: "malformed" };
  }
}

/**
 * Headers for a response to a public path. The allow-origin header goes on only when the caller
 * has found the origin in the community's website addresses; credentials are never allowed.
 */
export function publicCors(allowedOrigin: string | undefined): Record<string, string> {
  return allowedOrigin === undefined
    ? {}
    : { "access-control-allow-origin": allowedOrigin, vary: "origin" };
}

/**
 * The keyed hash the limiter stores. The address goes into the HMAC and nowhere else: it is not
 * logged, not stored and not returned.
 */
export function limiterHash(key: Uint8Array, communityId: string, address: string): Uint8Array {
  // The id is hashed in lower case: a uuid is the same community in any letter case.
  return createHmac("sha256", key).update(`${communityId.toLowerCase()}\0${address}`).digest();
}

// ---- Target resolution ----------------------------------------------------------------------

export const TARGET_STEPS = [
  "community",
  "entitlement",
  "read_only",
  "suspended",
  "origin",
  "target",
] as const;
export type TargetStep = (typeof TARGET_STEPS)[number];

/** Records the step names and statement counts. Never durations, never a value. */
export type TargetTracer = {
  step(name: TargetStep, statements: number): void;
};

/** The calls a resolver makes. The defaults are the real ones; a unit test swaps them. */
export type TargetPorts = {
  findCommunity(sql: unknown, communityId: string): Promise<string | null>;
  entitled(deps: EntitlementGuardDeps, scope: PublicScope, key: EntitlementKey): Promise<boolean>;
  assertWritable(sql: unknown, orgId: string, now: Date): Promise<void>;
  isSuspended(sql: unknown, scope: PublicScope): Promise<boolean>;
  inTransaction<R>(
    sql: unknown,
    scope: PublicScope,
    run: (tx: AppTransaction) => Promise<R>,
  ): Promise<R>;
  originAllowed(tx: AppTransaction, origin: string): Promise<boolean>;
};

const realPorts: TargetPorts = {
  findCommunity: (sql, communityId) =>
    findCommunityOrganisationId(
      sql as Parameters<typeof findCommunityOrganisationId>[0],
      communityId,
    ),
  entitled: checkEntitlement,
  assertWritable: async (sql, orgId, now) => {
    await assertWritable(sql as Parameters<typeof assertWritable>[0], orgId, now);
  },
  isSuspended: (sql, scope) =>
    isCommunitySuspended(sql as Parameters<typeof isCommunitySuspended>[0], scope),
  inTransaction: (sql, scope, run) =>
    withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, run),
  originAllowed: (tx, origin) => isAllowedOriginIn(tx, origin),
};

/**
 * A second entitlement, asked from inside the target's own transaction (a route's `find`). It reads
 * the same snapshot `checkEntitlement` read a moment earlier, which the entitlements reader keeps for
 * a minute per community, so in practice it adds no statement. The caller must pass the same `now`
 * as the entitlement check before it, so the entry cannot expire between the two. Under the `app`
 * role a cache miss always fails (it cannot read `platform`): the savepoint rolls back, the failure
 * is logged by class only, and the answer is false, the route's uniform not-found.
 */
export async function entitledIn(
  tx: AppTransaction,
  scope: PublicScope,
  key: EntitlementKey,
  now: Date,
  guardLog?: EntitlementGuardDeps["guardLog"],
): Promise<boolean> {
  try {
    return await tx.savepoint(async (inner) => {
      const snapshot = await readSnapshot(inner as unknown as Parameters<typeof readSnapshot>[0], {
        organisationId: scope.orgId,
        communityId: scope.communityId,
        now,
      });
      return evaluate(snapshot, key, now).ok;
    });
  } catch (error) {
    guardLog?.("entitlement_guard_failed", {
      errorClass:
        typeof error === "object" && error !== null && "constructor" in error
          ? error.constructor.name
          : typeof error,
    });
    return false;
  }
}

export type PublicTargetDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  readonly tracer?: TargetTracer;
  readonly ports?: TargetPorts;
};

export type PublicTargetInput<T> = {
  readonly communityId: string;
  /** The request's `Origin`, or nothing when it had none (the app, a server). */
  readonly origin: string | undefined;
  readonly entitlement: EntitlementKey;
  /**
   * `write` (the default) is every public write: billing read-only refuses it and a present
   * `Origin` must be one of the community's website addresses. `read` is a read that changes
   * nothing and is not made from a browser page (the app): it skips those two steps and still asks
   * the community, the entitlement, suspension and the target, in the same order.
   */
  readonly mode?: "write" | "read";
  /**
   * Finds the route's own target (a form, an event) inside the community's transaction. It is given
   * the scope the transaction runs under: the community's, or the nil scope for an unknown one.
   */
  readonly find: (tx: AppTransaction, scope: PublicScope) => Promise<T | null>;
};

export type PublicTarget<T> =
  | { readonly ok: true; readonly scope: PublicScope; readonly target: T }
  | {
      readonly ok: false;
      /** Set when the community exists, so the limiter has something to count under. */
      readonly scope: PublicScope | null;
    };

function counted<S extends object>(sql: S, onStatement: () => void): S {
  return new Proxy(sql, {
    apply(target, thisArg, args) {
      onStatement();
      return Reflect.apply(target as never, thisArg, args) as unknown;
    },
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") {
        return value;
      }
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (property === "unsafe") {
        return (...args: unknown[]) => {
          onStatement();
          return bound(...args);
        };
      }
      return bound;
    },
  });
}

/**
 * Finds a public route's target. It always runs the same steps in the same order, whatever is
 * wrong: the community, the entitlement, billing read-only, suspension, the origin and the route's
 * own lookup. An unknown community runs them all under a nil scope, where row level security shows
 * nothing, and a failed step never skips the rest. It decides only at the end, so the work done
 * (and the answer) does not tell a caller which cause it was. Read-only and suspension are two
 * separate questions, both asked every time; no helper that throws at the first refusal is used.
 */
export async function resolvePublicTarget<T>(
  deps: PublicTargetDeps,
  input: PublicTargetInput<T>,
): Promise<PublicTarget<T>> {
  const ports = deps.ports ?? realPorts;
  let statements = 0;
  const tick = () => {
    statements += 1;
  };
  const record = (name: TargetStep) => {
    deps.tracer?.step(name, statements);
    statements = 0;
  };
  const counting: Checkout<unknown> = (role, run) =>
    deps.checkout(role, (sql) => run(counted(sql as object, tick)));

  const foundOrg = await counting("platform", (sql) => ports.findCommunity(sql, input.communityId));
  record("community");
  const scope: PublicScope =
    foundOrg === null
      ? { orgId: NIL_UUID, communityId: NIL_UUID }
      : { orgId: foundOrg, communityId: input.communityId };

  const entitled = await ports.entitled(
    {
      checkout: counting,
      now: deps.now,
      ...(deps.guardLog === undefined ? {} : { guardLog: deps.guardLog }),
    },
    scope,
    input.entitlement,
  );
  record("entitlement");

  const readMode = input.mode === "read";
  let readOnly = false;
  if (!readMode) {
    await counting("platform", async (sql) => {
      try {
        await ports.assertWritable(sql, scope.orgId, deps.now());
      } catch (error) {
        if (
          error instanceof BillingReadOnly ||
          (error instanceof Error && error.name === "BillingReadOnly")
        ) {
          readOnly = true;
          return;
        }
        throw error;
      }
    });
    record("read_only");
  }

  const suspended = await counting("platform", (sql) => ports.isSuspended(sql, scope));
  record("suspended");

  const found = await counting("app", (sql) =>
    ports.inTransaction(sql, scope, async (rawTx) => {
      const tx = counted(rawTx, tick);
      // Always asked, with an empty address when the request had no `Origin`; the answer is used
      // only when it had one.
      const originAllowed = readMode ? true : await ports.originAllowed(tx, input.origin ?? "");
      if (!readMode) {
        record("origin");
      }
      const target = await input.find(tx, scope);
      record("target");
      return { originAllowed, target };
    }),
  );

  const originOk = input.origin === undefined || found.originAllowed;
  if (
    foundOrg !== null &&
    entitled &&
    !readOnly &&
    !suspended &&
    originOk &&
    found.target !== null
  ) {
    return { ok: true, scope, target: found.target };
  }
  return { ok: false, scope: foundOrg === null ? null : scope };
}
