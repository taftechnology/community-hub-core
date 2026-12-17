import { holdsPermission } from "@community-hub/access";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";
import { readSession, readSupportSession } from "@community-hub/identity";

import type { Checkout } from "./checkout.js";

// Admin sessions (ADR 0034, spec 2026-12-14-admin-sessions). A route accepts a support token only if
// it is on SUPPORT_SESSION_ROUTES, and a support caller holds only SUPPORT_PERMISSIONS, in only the
// community the session is bound to. Every other route refuses a support token with 401, because
// readSession reads tenant sessions alone.

type SessionSql = Parameters<typeof readSession>[0];
type SessionKms = Parameters<typeof readSession>[1];

/**
 * `METHOD /pattern` of each route that may be called with a support token. A route is on this list
 * only after its answer was read and holds no `restricted` or `confidential*` field, nothing about a
 * minor, no export and no per-donor giving (ADR 0034). Everything else refuses a support token.
 */
export const SUPPORT_SESSION_ROUTES: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    "POST /v1/auth/session/end",
    // The shell: the community list (the session's community only) and capabilities.
    "POST /v1/access/communities/list",
    "POST /v1/access/capabilities",
    // Module toggles. They change entitlements only, never billing.
    "POST /v1/entitlements/list",
    "POST /v1/entitlements/toggle",
    "POST /v1/engagement/service-times/get",
    "POST /v1/engagement/service-times/save",
    "POST /v1/files/uploads",
    "POST /v1/files/uploads/complete",
    "POST /v1/engagement/bulletins/list",
    "POST /v1/engagement/bulletins/recent",
    "POST /v1/engagement/bulletins/get",
    "POST /v1/engagement/bulletins/view",
    "POST /v1/engagement/bulletins/open",
    "POST /v1/engagement/bulletins/download",
    "POST /v1/engagement/bulletins/save",
    "POST /v1/engagement/bulletins/set-status",
    "POST /v1/engagement/bulletins/duplicate",
    "POST /v1/engagement/bulletins/delete",
    // Notice Board. Not the export.
    "POST /v1/engagement/notices/list",
    "POST /v1/engagement/notices/recent",
    "POST /v1/engagement/notices/get",
    "POST /v1/engagement/notices/view",
    "POST /v1/engagement/notices/create",
    "POST /v1/engagement/notices/update",
    "POST /v1/engagement/notices/duplicate",
    "POST /v1/engagement/notices/delete",
    "POST /v1/engagement/notices/approve",
    "POST /v1/engagement/notices/reject",
    "POST /v1/engagement/notices/pin",
    "POST /v1/engagement/notices/unpin",
    // Events. Not the export, and none of the RSVP routes.
    "POST /v1/engagement/events/list",
    "POST /v1/engagement/events/recent",
    "POST /v1/engagement/events/get",
    "POST /v1/engagement/events/view",
    "POST /v1/engagement/events/create",
    "POST /v1/engagement/events/update",
    "POST /v1/engagement/events/unpublish",
    "POST /v1/engagement/events/duplicate",
    "POST /v1/engagement/events/delete",
    // Giving campaigns only. Never donations, donors, settings, refunds or exports.
    "POST /v1/giving/campaigns/list",
    "POST /v1/giving/campaigns/get",
    "POST /v1/giving/campaigns/create",
    "POST /v1/giving/campaigns/update",
    "POST /v1/giving/campaigns/delete",
  ]),
) as ReadonlySet<string>;

/**
 * The permissions an operator holds inside a community. Never `people.*`, roles, invitations,
 * pastoral notes, certificates, per-donor giving, exports or the per-field View (ADR 0034).
 */
export const SUPPORT_PERMISSIONS: ReadonlySet<string> = Object.freeze(
  new Set<string>([
    "entitlements.view",
    "entitlements.manage",
    "service_times.manage",
    "bulletins.manage",
    "notices.manage",
    "notices.approve",
    "events.manage",
    "giving.manage",
  ]),
) as ReadonlySet<string>;

export type Caller =
  | { kind: "user"; userId: string }
  | { kind: "support"; userId: string; orgId: string; communityId: string };

export type ResolveCallerInput = {
  token: string;
  /** `METHOD /pattern` of the route being served. */
  route: string;
  now: Date;
  /** The routes that accept a support token. Defaults to SUPPORT_SESSION_ROUTES. */
  supportRoutes?: ReadonlySet<string>;
};

export async function resolveCaller(
  sql: SessionSql,
  kms: SessionKms,
  keyArn: string,
  input: ResolveCallerInput,
): Promise<Caller | null> {
  const user = await readSession(sql, kms, keyArn, { accessToken: input.token, now: input.now });
  if (user !== null) {
    return { kind: "user", userId: user.userId };
  }
  if (!(input.supportRoutes ?? SUPPORT_SESSION_ROUTES).has(input.route)) {
    return null;
  }
  const support = await readSupportSession(sql, kms, keyArn, {
    accessToken: input.token,
    now: input.now,
  });
  return support === null
    ? null
    : {
        kind: "support",
        userId: support.userId,
        orgId: support.orgId,
        communityId: support.communityId,
      };
}

/** A support caller holds only SUPPORT_PERMISSIONS. A user's permissions are checked by the route's own rule. */
export function supportAllows(caller: Caller, permission: string): boolean {
  return caller.kind !== "support" || SUPPORT_PERMISSIONS.has(permission);
}

/** A support caller reaches only its own community: any other answers like a community that does not exist. */
export function supportInScope(
  caller: Caller,
  target: { orgId: string; communityId: string },
): boolean {
  return (
    caller.kind !== "support" ||
    (caller.orgId === target.orgId && caller.communityId === target.communityId)
  );
}

/** The actor an audit row names: the operator's id, with actor kind support, for a support caller. */
export function auditActor(caller: Caller): { actorKind: "user" | "support"; actorId: string } {
  return { actorKind: caller.kind, actorId: caller.userId };
}

// The purposes below are defined in the identity module (public/index.ts), where the other
// support.session.* names are, because the api does not import the module registry.
/** The write routes a support session may call, and the purpose of the action row each writes. */
export const SUPPORT_WRITE_PURPOSES: ReadonlyMap<string, string> = new Map([
  ["/v1/entitlements/toggle", "support.action.entitlements_toggle"],
  ["/v1/engagement/service-times/save", "support.action.service_times_save"],
  ["/v1/files/uploads", "support.action.files_upload"],
  ["/v1/files/uploads/complete", "support.action.files_complete"],
  ["/v1/engagement/bulletins/save", "support.action.bulletins_save"],
  ["/v1/engagement/bulletins/set-status", "support.action.bulletins_set_status"],
  ["/v1/engagement/bulletins/duplicate", "support.action.bulletins_duplicate"],
  ["/v1/engagement/bulletins/delete", "support.action.bulletins_delete"],
  ["/v1/engagement/notices/create", "support.action.notices_create"],
  ["/v1/engagement/notices/update", "support.action.notices_update"],
  ["/v1/engagement/notices/duplicate", "support.action.notices_duplicate"],
  ["/v1/engagement/notices/delete", "support.action.notices_delete"],
  ["/v1/engagement/notices/approve", "support.action.notices_approve"],
  ["/v1/engagement/notices/reject", "support.action.notices_reject"],
  ["/v1/engagement/notices/pin", "support.action.notices_pin"],
  ["/v1/engagement/notices/unpin", "support.action.notices_unpin"],
  ["/v1/engagement/events/create", "support.action.events_create"],
  ["/v1/engagement/events/update", "support.action.events_update"],
  ["/v1/engagement/events/unpublish", "support.action.events_unpublish"],
  ["/v1/engagement/events/duplicate", "support.action.events_duplicate"],
  ["/v1/engagement/events/delete", "support.action.events_delete"],
  ["/v1/giving/campaigns/create", "support.action.campaigns_create"],
  ["/v1/giving/campaigns/update", "support.action.campaigns_update"],
  ["/v1/giving/campaigns/delete", "support.action.campaigns_delete"],
]);

type CallerDeps = {
  checkout: Checkout<SessionSql>;
  kms: SessionKms;
  keyArn: string;
  now: () => Date;
};

function bearerToken(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  return /^Bearer (\S+)$/i.exec(raw)?.[1];
}

/** The caller of a tenant route: a staff user, or a support session where the route is on the list. */
export async function callerOf(
  deps: CallerDeps,
  request: Request,
  pattern: string,
): Promise<Caller | null> {
  const token = bearerToken(request);
  if (token === undefined) {
    return null;
  }
  return deps.checkout("identity", (sql) =>
    resolveCaller(sql, deps.kms, deps.keyArn, {
      token,
      route: `${request.method} ${pattern}`,
      now: deps.now(),
    }),
  );
}

/**
 * Whether the caller holds a permission. A support caller holds only SUPPORT_PERMISSIONS and the
 * database is not asked: the operator's identity user may hold tenant grants of its own elsewhere.
 */
export async function holds(
  tx: AppTransaction,
  caller: Caller,
  permission: string,
): Promise<boolean> {
  return caller.kind === "support"
    ? supportAllows(caller, permission)
    : holdsPermission(tx, caller.userId, permission);
}

/** What a refused permission answers: an empty 403 for staff, `support_session_refused` for support. */
export function refusal(caller: Caller): Response {
  return caller.kind === "support"
    ? Response.json({ error: "support_session_refused" }, { status: 403 })
    : new Response(null, { status: 403 });
}

/**
 * Audits a refused permission. Staff keep the route's own denial row. A support caller writes
 * `support.session.refused`, with actor kind support and the operator's id.
 */
export async function auditDenied(
  tx: AppTransaction,
  caller: Caller,
  scope: { orgId: string; communityId: string },
  denied: { action: string; purpose: string },
): Promise<void> {
  await appendAuditEvent(tx, {
    ...auditActor(caller),
    ...(caller.kind === "support"
      ? { action: "support.session.refused", purpose: "support.session.refused" }
      : denied),
    targetIds: [scope.orgId, scope.communityId],
  });
}

/**
 * Writes a route's audit row with the caller's actor kind. For a support caller it then writes the
 * `support.session.action` row, with the route as its purpose, so every support write is one clear
 * line in the community's log even where the route does not audit staff writes.
 */
export async function auditWrite(
  tx: AppTransaction,
  caller: Caller,
  pattern: string,
  communityId: string,
  row: { action: string; purpose: string; targetIds: readonly string[] } | null,
): Promise<void> {
  if (row !== null) {
    await appendAuditEvent(tx, { ...auditActor(caller), ...row });
  }
  if (caller.kind !== "support") {
    return;
  }
  const purpose = SUPPORT_WRITE_PURPOSES.get(pattern);
  if (purpose === undefined) {
    throw new Error("a support write route has no audit purpose");
  }
  await appendAuditEvent(tx, {
    actorKind: "support",
    actorId: caller.userId,
    action: "support.session.action",
    purpose,
    targetIds: [communityId],
  });
}
