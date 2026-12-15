import { readSession, readSupportSession } from "@community-hub/identity";

// Admin sessions (ADR 0034, spec 2026-12-14-admin-sessions). A route accepts a support token only if
// it is on SUPPORT_SESSION_ROUTES, and a support caller holds only SUPPORT_PERMISSIONS, in only the
// community the session is bound to. Every other route refuses a support token with 401, because
// readSession reads tenant sessions alone.

type SessionSql = Parameters<typeof readSession>[0];
type SessionKms = Parameters<typeof readSession>[1];

/** `METHOD /pattern` of each route that may be called with a support token. */
export const SUPPORT_SESSION_ROUTES: ReadonlySet<string> = Object.freeze(
  new Set<string>(["POST /v1/auth/session/end"]),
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
