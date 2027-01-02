import type { EntitlementKey } from "@community-hub/contracts/entitlements";
import { appendAuditEvent, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { GivingError } from "@community-hub/giving";
import { consumeFreshFactor, readSession, readSessionFreshness } from "@community-hub/identity";
import { PaymentError } from "@community-hub/payments";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { guardEntitlement } from "./entitlement-guard.js";
import type { RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";
import { providerLogFields } from "./provider-log.js";
import {
  auditDenied,
  auditWrite,
  callerOf,
  holds,
  refusal,
  supportInScope,
  type Caller,
} from "./support-actor.js";

export type GivingSql = Parameters<typeof readSession>[0];

export const GIVING_DENIED = "giving.permission.denied";
export const GIVING_ENTITLEMENT: EntitlementKey = "module.giving";

export type Scope = { orgId: string; communityId: string };
export type Schema<T> = {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
};

/** What every Giving route needs from its environment. `P` is the ports built for a request. */
export type GivingRouteDeps<P> = {
  checkout: Checkout<GivingSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  ports: (sql: GivingSql) => P;
};

function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  if (raw === null || raw === "") {
    return undefined;
  }
  return raw.toLowerCase();
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  if (raw === null) {
    return false;
  }
  return raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

export function bearerOf(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  return /^Bearer (\S+)$/i.exec(raw)?.[1];
}

export function failure(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

export type Prepared<T, P> =
  | {
      ok: true;
      body: T;
      userId: string;
      caller: Caller;
      token: string;
      scope: Scope;
      build: (sql: GivingSql) => P;
    }
  | { ok: false; response: Response };

/**
 * Spends the caller's fresh second factor (as removing a member does). Null means it was fresh
 * and is now spent; a Response is the refusal. Nothing else has run before this on a refusal.
 */
export async function spendFreshFactor(
  deps: Pick<GivingRouteDeps<unknown>, "checkout" | "kms" | "keyArn" | "now">,
  token: string,
): Promise<Response | null> {
  const freshness = await deps.checkout("identity", (sql) =>
    readSessionFreshness(sql, deps.kms, deps.keyArn, { accessToken: token, now: deps.now() }),
  );
  if (freshness.recovery) {
    return failure(403, "recovery_session");
  }
  if (!freshness.fresh) {
    return failure(403, "fresh_required");
  }
  const spent = await deps.checkout("identity", (sql) =>
    consumeFreshFactor({
      sql,
      kms: deps.kms,
      keyArn: deps.keyArn,
      accessToken: token,
      now: deps.now(),
    }),
  );
  if (spent.outcome === "recovery") {
    return failure(403, "recovery_session");
  }
  if (spent.outcome === "not_fresh") {
    return failure(403, "fresh_required");
  }
  return null;
}

/**
 * The shared shape of an admin Giving route: hostname, media type, body, session, community, the
 * entitlement (before the permission, so a community without it learns nothing and no denial row
 * is written for it), the billing guard on writes, then the permission check (a denial is audited)
 * and the work.
 */
export function givingKit<P>(deps: GivingRouteDeps<P>) {
  function finish(request: Request, response: Response, error?: unknown): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
      ...providerLogFields(error),
    });
    return response;
  }

  async function sessionUser(
    request: Request,
    context: RouteContext,
  ): Promise<{ caller: Caller; token: string } | Response> {
    const token = bearerOf(request);
    if (token === undefined) {
      return empty(401);
    }
    const caller = await callerOf(deps, request, context.pattern);
    return caller === null ? empty(401) : { caller, token };
  }

  async function communityScope(
    slug: string,
    context: RouteContext,
    caller: Caller,
    alsoEntitled?: EntitlementKey,
  ): Promise<Scope | Response | null> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return caller.kind === "support" ? empty(404) : null;
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    if (!supportInScope(caller, scope)) {
      return empty(404);
    }
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    for (const key of [GIVING_ENTITLEMENT, ...(alsoEntitled ? [alsoEntitled] : [])]) {
      const blockedEntitlement = await guardEntitlement(guardDeps, scope, key);
      if (blockedEntitlement !== null) {
        return blockedEntitlement;
      }
    }
    // guardWrite acts only on routes marked "write": a read is never blocked by a read-only or
    // suspended community.
    const blockedBilling = await guardWrite(
      guardDeps,
      scope,
      caller.userId,
      context,
      caller.kind === "support" ? { always: true } : {},
    );
    if (blockedBilling !== null) {
      return blockedBilling;
    }
    return scope;
  }

  async function prepare<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    alsoEntitled?: EntitlementKey,
  ): Promise<Prepared<T, P>> {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return { ok: false, response: finish(request, empty(404)) };
    }
    if (!jsonMediaType(request)) {
      return { ok: false, response: finish(request, empty(415)) };
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return { ok: false, response: finish(request, empty(400)) };
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, response: finish(request, empty(400)) };
    }
    const actor = await sessionUser(request, context);
    if (actor instanceof Response) {
      return { ok: false, response: finish(request, actor) };
    }
    const scope = await communityScope(
      parsed.data.communitySlug,
      context,
      actor.caller,
      alsoEntitled,
    );
    if (scope === null) {
      return { ok: false, response: finish(request, empty(403)) };
    }
    if (scope instanceof Response) {
      return { ok: false, response: finish(request, scope) };
    }
    return {
      ok: true,
      body: parsed.data,
      userId: actor.caller.userId,
      caller: actor.caller,
      token: actor.token,
      scope,
      build: deps.ports,
    };
  }

  /** The error codes a Giving repository raises, as the answers the admin reads. */
  function mapError(request: Request, error: unknown): Response {
    if (error instanceof GivingError) {
      switch (error.code) {
        case "invalid_input":
          return finish(request, empty(400));
        case "not_found":
          return finish(request, empty(404));
        case "stale":
          return finish(request, failure(409, "stale"));
        case "campaign_has_recurring_gifts":
          return finish(request, failure(409, "campaign_has_recurring_gifts"));
        case "payments_not_set_up":
          return finish(request, failure(409, "payments_not_set_up"));
        case "payments_not_ready":
          return finish(request, failure(409, "payments_not_ready"));
        case "amount_too_large":
        case "already_refunded":
        case "refund_pending":
        case "not_refundable":
        case "not_cancellable":
          return finish(request, failure(409, error.code));
        case "contact_gone":
        case "campaign_gone":
        case "date_out_of_range":
        case "likely_duplicate":
        case "daily_limit":
        case "id_conflict":
        case "legal_name_required":
        case "no_receipt":
        case "link_first":
        case "no_email":
        case "no_gifts":
        case "statement_queued":
        case "statement_changed":
        case "run_going":
        case "nobody_to_email":
        case "year_not_ended":
          return finish(request, failure(409, error.code));
        case "contact_view_required":
          return finish(request, empty(403));
        case "export_too_large":
          return finish(request, failure(413, "export_too_large"));
        case "provider_unavailable":
          return finish(request, failure(502, "provider_unavailable"), error);
      }
    }
    if (error instanceof PaymentError) {
      // The provider's own words are never passed on. A code and a status only.
      return finish(
        request,
        error.code === "account_not_ready"
          ? failure(409, "payments_not_ready")
          : failure(502, "provider_unavailable"),
        error,
      );
    }
    return finish(request, empty(500));
  }

  /** Writes one audit event: ids and amounts only, never a name or an address. */
  async function record(
    tx: AppTransaction,
    userId: string,
    action: string,
    targetIds: readonly string[],
  ): Promise<void> {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: userId,
      action,
      purpose: action,
      targetIds,
    });
  }

  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: Schema<T>,
    permission: string,
    work: (input: {
      body: T;
      userId: string;
      token: string;
      scope: Scope;
      sql: GivingSql;
      ports: P;
      /** Writes the caller's audit row: actor kind support, plus the support action row, for an operator. */
      audit: (tx: AppTransaction, action: string, targetIds: readonly string[]) => Promise<void>;
      /** Whether the caller also holds another permission. Nothing is recorded. */
      may: (permission: string) => Promise<boolean>;
      /** Refuses, and records it, a caller who does not also hold the permission. */
      require: (permission: string) => Promise<Response | null>;
    }) => Promise<Response>,
    /** What a support caller needs where it differs from staff: viewing campaigns needs giving.manage. */
    options: { supportPermission?: string; alsoEntitled?: EntitlementKey } = {},
  ): Promise<Response> {
    const prep = await prepare(request, context, schema, options.alsoEntitled);
    if (!prep.ok) {
      return prep.response;
    }
    const { body, userId, caller, token, scope, build } = prep;
    try {
      const response = await deps.checkout("app", async (sql) => {
        const may = (wanted: string) =>
          withAppTransaction(sql, scope, (tx) => holds(tx, caller, wanted));
        const check = (needed: string) =>
          withAppTransaction(sql, scope, async (tx) => {
            if (await holds(tx, caller, needed)) {
              return true;
            }
            await auditDenied(tx, caller, scope, { action: GIVING_DENIED, purpose: GIVING_DENIED });
            return false;
          });
        const held = await check(
          caller.kind === "support" ? (options.supportPermission ?? permission) : permission,
        );
        if (!held) {
          return refusal(caller);
        }
        return work({
          body,
          userId,
          token,
          scope,
          sql,
          ports: build(sql),
          may,
          require: async (wanted) => ((await check(wanted)) ? null : refusal(caller)),
          audit: (tx, action, targetIds) =>
            auditWrite(tx, caller, context.pattern, scope.communityId, {
              action,
              purpose: action,
              targetIds,
            }),
        });
      });
      return finish(request, response);
    } catch (error) {
      return mapError(request, error);
    }
  }

  const requireFresh = (token: string) => spendFreshFactor(deps, token);

  return { finish, handle, record, mapError, prepare, requireFresh };
}
