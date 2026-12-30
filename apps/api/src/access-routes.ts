import {
  capabilitiesBody,
  createCustomRoleBody,
  deleteCustomRoleBody,
  grantBody,
  issueSetupCodeRequest,
  linkUserBody,
  listCommunitiesBody,
  listGrantsBody,
  listUsersBody,
  appMemberBody,
  memberActionBody,
  memberStatusBody,
  revokeGrantBody,
  secondFactorResetRequest,
  unlinkUserBody,
  updateCustomRoleBody,
  CAPABILITIES_ALLOW_LIST,
  type CapabilitiesResponse,
} from "@community-hub/contracts/access";
import {
  AccessError,
  authoriseAppPasskeyReset,
  authoriseMemberRemoval,
  readAppMember,
  readAppOnlyMembers,
  authoriseSecondFactorReset,
  communityLabel,
  createCustomRole,
  deleteCustomRole,
  grantRole,
  holdsAnyGrant,
  holdsPermission,
  isCommunityAdmin,
  linkUser,
  listUserCommunities,
  recordAdminReset,
  recordAppPasskeyReset,
  recordSetupCodeIssued,
  recordSupportRequired,
  removeMember,
  revokeRole,
  setMemberStatus,
  targetInOtherOrganisation,
  unlinkUser,
  updateCustomRole,
  type MemberStatus,
} from "@community-hub/access";
import {
  appendAuditEvent,
  withAppTransaction,
  withUnscopedAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import { hasPlan } from "@community-hub/entitlements";
import { readCommunityFacts } from "@community-hub/community-info";
import { bundle, catalogue, decide } from "@community-hub/policy";
import {
  findCommunityBySlug,
  findOrganisationCommunity,
  isCommunitySuspended,
} from "@community-hub/tenancy";
import {
  consumeFreshFactor,
  hasMemberPasskey,
  resetMemberPasskeys,
  sendMemberPasskeyResetNotice,
  type MemberAccountMail,
  deleteSetupCode,
  endMemberSessions,
  formatSetupCode,
  issueSetupCode,
  lastSignIns,
  readSession,
  readSessionFreshness,
  readSetupCodeStatus,
  readUserProfiles,
  runAdminResetB,
  sendResetNotice,
  sendSetupCodeNotice,
  type SecondFactorNotice,
} from "@community-hub/identity";
import { personIsMinor, readLinkedContacts, type LinkedContact } from "@community-hub/people";
import { getRequestContext } from "@community-hub/kernel";

import { adminRpIdFrom } from "./auth-routes.js";
import type { Checkout } from "./checkout.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { guardWrite } from "./billing-guard.js";
import { checkEntitlement } from "./entitlement-guard.js";
import { callerOf, supportAllows, type Caller } from "./support-actor.js";

type AccessSql = Parameters<typeof readSession>[0];

const DENIED = "access.permission.denied";
const VIEW = "access.roles.view";
const USERS_MANAGE = "access.users.manage";
const SETUP_CODE_ISSUE_PURPOSE = "access.setup_code.issue";

const BUILT_IN = [
  ["org_owner", "organisation"],
  ["org_admin", "organisation"],
  ["org_billing", "organisation"],
  ["org_auditor", "organisation"],
  ["community_admin", "community"],
  ["staff", "community"],
  ["finance", "community"],
  ["safeguarding_officer", "community"],
  ["volunteer_coordinator", "community"],
  ["content_editor", "community"],
  ["member", "community"],
] as const;

const CONFLICT = new Set([
  "already_bootstrapped",
  "duplicate_grant",
  "duplicate_role",
  "duplicate_name",
  "duplicate_link",
  "last_owner",
  "limit_reached",
  "role_in_use",
  "minor_forbidden",
  "too_many",
]);

type Scope = { orgId: string; communityId: string };

type GrantView = {
  grantId: string;
  scope: "organisation" | "community";
  userId: string;
  roleKey: string | null;
  customRoleId: string | null;
  customRoleKey: string | null;
};

type CustomRoleView = {
  customRoleId: string;
  key: string;
  name: string | null;
  description: string | null;
  permissions: string[];
};

type Directory = {
  grants: GrantView[];
  customRoles: CustomRoleView[];
  userLinks: { userId: string; personId: string }[];
  memberStatuses: Map<string, string>;
};

export type AccessLog = (message: string, fields: Record<string, unknown>) => void;

export type AccessDeps = {
  checkout: Checkout<AccessSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  log: AccessLog;
  guardLog: (message: string, fields: BillingLogFields) => void;
  // The admin second-factor reset needs both; issuing a set-up code needs `notice`. They are
  // optional so the tests that build accessRoutes by hand need not carry them; either route
  // answers 500 and changes nothing when a required dependency is missing (fail closed).
  notice?: SecondFactorNotice | undefined;
  // "Reset app passkey" needs it, and likewise answers 500 and changes nothing without it.
  memberAccountMail?: MemberAccountMail | undefined;
  adminOrigin?: string | undefined;
  // Whether Help & Support is switched on (SUPPORT_REQUESTS_ENABLED). The capabilities answer
  // carries it so the admin knows whether to show the menu item. Not given means off.
  supportRequestsEnabled?: boolean | undefined;
};

function empty(status: number): Response {
  return new Response(null, { status });
}

function noStore(response: Response): Response {
  response.headers.set("cache-control", "no-store");
  return response;
}

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function errorClassFor(error: unknown): string {
  if (error instanceof Error) {
    const name: unknown = error.name;
    return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
  }
  return "NonError";
}

export type UserListItem = {
  userId: string;
  personId: string | null;
  name: { given: string; family: string } | null;
  email: string | null;
  accountName: string | null;
  phone: string | null;
  minor: boolean;
  awaitingSetupCode: boolean;
  status: MemberStatus | null;
};

export function sortUsers(users: readonly UserListItem[]): UserListItem[] {
  return [...users].sort((a, b) => {
    if (a.name !== null && b.name === null) {
      return -1;
    }
    if (a.name === null && b.name !== null) {
      return 1;
    }
    if (a.name !== null && b.name !== null) {
      const fam = a.name.family.localeCompare(b.name.family, "en-AU", { sensitivity: "base" });
      if (fam !== 0) {
        return fam;
      }
      const giv = a.name.given.localeCompare(b.name.given, "en-AU", { sensitivity: "base" });
      if (giv !== 0) {
        return giv;
      }
    }
    // Then the account name, as the fallback for a member with no contact name.
    if (a.accountName !== null && b.accountName === null) {
      return -1;
    }
    if (a.accountName === null && b.accountName !== null) {
      return 1;
    }
    if (a.accountName !== null && b.accountName !== null) {
      const acc = a.accountName.localeCompare(b.accountName, "en-AU", { sensitivity: "base" });
      if (acc !== 0) {
        return acc;
      }
    }
    if (a.email !== null && b.email === null) {
      return -1;
    }
    if (a.email === null && b.email !== null) {
      return 1;
    }
    if (a.email !== null && b.email !== null) {
      const em = a.email.localeCompare(b.email, "en-AU", { sensitivity: "base" });
      if (em !== 0) {
        return em;
      }
    }
    return a.userId.localeCompare(b.userId, "en-AU", { sensitivity: "base" });
  });
}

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

async function parse<T>(
  request: Request,
  schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
): Promise<T | undefined> {
  if (!jsonMediaType(request)) {
    return undefined;
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

function bearer(request: Request): string | undefined {
  const raw = request.headers.get("authorization");
  if (raw === null) {
    return undefined;
  }
  const match = /^Bearer (\S+)$/i.exec(raw);
  return match?.[1];
}

function statusFor(error: AccessError, route?: "grants" | "user-links"): Response | undefined {
  if (error.code === "not_member") {
    if (route === "grants" || route === "user-links") {
      return new Response(JSON.stringify({ error: "user_not_member" }), {
        status: 422,
        headers: { "content-type": "application/json" },
      });
    }
    return undefined;
  }
  if (error.code === "forbidden") {
    return empty(403);
  }
  if (error.code === "self") {
    return noStore(Response.json({ error: "self" }, { status: 422 }));
  }
  if (error.code === "not_found") {
    return empty(404);
  }
  // A link to a child answers as a link to a person that does not exist, whoever asks: a child's id
  // is not confirmed to a caller who guesses it (spec Scope 6). A grant to a user who is already
  // linked to a child is another case, and stays a conflict.
  if (error.code === "minor_forbidden" && route === "user-links") {
    return empty(404);
  }
  if (error.code === "duplicate_name") {
    return noStore(Response.json({ error: "duplicate_name" }, { status: 409 }));
  }
  if (CONFLICT.has(error.code)) {
    return empty(409);
  }
  if (
    error.code === "invalid_id" ||
    error.code === "invalid_role" ||
    error.code === "invalid_name" ||
    error.code === "invalid_description" ||
    error.code === "invalid_permission"
  ) {
    return empty(400);
  }
  return undefined;
}

function allows(directory: Directory, actorUserId: string, permission: string): boolean {
  if (directory.memberStatuses.get(actorUserId) !== "active") {
    return false;
  }
  const mine = directory.grants.filter((grant) => grant.userId === actorUserId);
  const customIds = new Set(
    mine.flatMap((grant) => (grant.customRoleId === null ? [] : [grant.customRoleId])),
  );
  return decide({
    permission,
    organisationRoleKeys: mine.flatMap((grant) =>
      grant.scope === "organisation" && grant.roleKey !== null ? [grant.roleKey] : [],
    ),
    communityRoleKeys: mine.flatMap((grant) =>
      grant.scope === "community" && grant.roleKey !== null ? [grant.roleKey] : [],
    ),
    customPermissions: directory.customRoles
      .filter((role) => customIds.has(role.customRoleId))
      .flatMap((role) => role.permissions),
    guardianView: false,
    personScoped: false,
  });
}

async function loadDirectory(tx: AppTransaction): Promise<Directory> {
  const organisation = await tx<{ grant_id: string; user_id: string; role_key: string }[]>`
    select id::text as grant_id, user_id::text as user_id, role_key
    from app.organisation_role_grants
    where org_id = current_setting('app.org_id')::uuid
  `;
  const community = await tx<
    {
      grant_id: string;
      user_id: string;
      role_key: string | null;
      custom_role_id: string | null;
      custom_role_key: string | null;
    }[]
  >`
    select
      g.id::text as grant_id,
      g.user_id::text as user_id,
      g.role_key,
      g.custom_role_id::text as custom_role_id,
      r.key as custom_role_key
    from app.community_role_grants g
    left join app.custom_roles r on r.id = g.custom_role_id and r.org_id = g.org_id
    where g.org_id = current_setting('app.org_id')::uuid
      and g.community_id = current_setting('app.community_id')::uuid
  `;
  const roles = await tx<
    {
      custom_role_id: string;
      key: string;
      name: string | null;
      description: string | null;
    }[]
  >`
    select id::text as custom_role_id, key, name, description
    from app.custom_roles
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const permissions = await tx<{ custom_role_id: string; permission: string }[]>`
    select custom_role_id::text as custom_role_id, permission
    from app.custom_role_permissions
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const links = await tx<{ user_id: string; person_id: string }[]>`
    select user_id::text as user_id, person_id::text as person_id
    from app.user_links
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const members = await tx<{ user_id: string; status: string }[]>`
    select user_id::text as user_id, status
    from app.organisation_members
    where org_id = current_setting('app.org_id')::uuid
  `;
  return {
    grants: [
      ...organisation.map((row) => ({
        grantId: row.grant_id,
        scope: "organisation" as const,
        userId: row.user_id,
        roleKey: row.role_key,
        customRoleId: null,
        customRoleKey: null,
      })),
      ...community.map((row) => ({
        grantId: row.grant_id,
        scope: "community" as const,
        userId: row.user_id,
        roleKey: row.role_key,
        customRoleId: row.custom_role_id,
        customRoleKey: row.custom_role_key,
      })),
    ],
    customRoles: roles.map((role) => ({
      customRoleId: role.custom_role_id,
      key: role.key,
      name: role.name,
      description: role.description,
      permissions: permissions
        .filter((row) => row.custom_role_id === role.custom_role_id)
        .map((row) => row.permission),
    })),
    userLinks: links.map((row) => ({ userId: row.user_id, personId: row.person_id })),
    memberStatuses: new Map(members.map((row) => [row.user_id, row.status])),
  };
}

function callerPermissions(directory: Directory, actorUserId: string): string[] {
  return catalogue().filter((permission) => allows(directory, actorUserId, permission));
}

function listBody(
  directory: Directory,
  permissions: readonly string[],
): {
  grants: GrantView[];
  customRoles: CustomRoleView[];
  catalogue: readonly string[];
  builtIn: {
    roleKey: string;
    scope: "organisation" | "community";
    permissions: readonly string[];
  }[];
  userLinks: { userId: string; personId: string }[];
  permissions: readonly string[];
} {
  return {
    grants: directory.grants,
    customRoles: directory.customRoles,
    catalogue: catalogue(),
    builtIn: BUILT_IN.map(([roleKey, scope]) => ({
      roleKey,
      scope,
      permissions: bundle(roleKey) ?? [],
    })),
    userLinks: directory.userLinks,
    permissions,
  };
}

// A user's link names a person by id. A link to a child is for a Community Admin only (ADR 0017),
// so anyone else gets the directory without it, and with it no child's id. A link is kept only when
// the person is known to be an adult: an unknown person, or one who is hidden (personIsMinor reads
// visible persons only), fails closed, as the users list does. An adult's link is listed as before.
// (The product no longer links a user to a child, so a link like this is a record from before that
// rule.)
async function withoutChildLinks(tx: AppTransaction, directory: Directory): Promise<Directory> {
  const userLinks: Directory["userLinks"] = [];
  for (const link of directory.userLinks) {
    if ((await personIsMinor(tx, link.personId)) === false) {
      userLinks.push(link);
    }
  }
  return { ...directory, userLinks };
}

export function accessRoutes(deps: AccessDeps): GateRoute[] {
  function foreignHost(request: Request): Response | undefined {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return empty(404);
    }
    return undefined;
  }

  async function sessionUser(request: Request): Promise<{ userId: string } | Response> {
    const token = bearer(request);
    if (token === undefined) {
      return empty(401);
    }
    const session = await deps.checkout("identity", (sql) =>
      readSession(sql, deps.kms, deps.keyArn, {
        accessToken: token,
        now: deps.now(),
      }),
    );
    if (session === null) {
      return empty(401);
    }
    return { userId: session.userId };
  }

  // The two shell routes an admin session may call (ADR 0034) read the caller this way. Every other
  // route here reads a staff session alone, through sessionUser.
  async function sessionCaller(
    request: Request,
    context: RouteContext,
  ): Promise<Caller | Response> {
    const caller = await callerOf(deps, request, context.pattern);
    return caller === null ? empty(401) : caller;
  }

  async function communityScope(
    slug: string,
    context: RouteContext,
    userId: string,
  ): Promise<Scope | Response | null> {
    const found = await deps.checkout("platform", (sql) => findCommunityBySlug(sql, slug));
    if (found === null) {
      return null;
    }
    const scope = { orgId: found.organisationId, communityId: found.id };
    const blocked = await guardWrite(
      {
        checkout: deps.checkout,
        now: deps.now,
        guardLog: deps.guardLog,
      },
      scope,
      userId,
      context,
    );
    if (blocked !== null) {
      return blocked;
    }
    return scope;
  }

  async function transact<T>(
    scope: Scope,
    run: (tx: AppTransaction) => Promise<T>,
  ): Promise<T | AccessError> {
    return deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        try {
          return await run(tx);
        } catch (error) {
          if (error instanceof AccessError) {
            return error;
          }
          throw error;
        }
      }),
    );
  }

  function finish<T>(
    outcome: T | AccessError,
    ok: (value: T) => Response,
    route?: "grants" | "user-links",
  ): Response {
    if (outcome instanceof AccessError) {
      const response = statusFor(outcome, route);
      if (response !== undefined) {
        return response;
      }
      throw outcome;
    }
    return ok(outcome);
  }

  async function deny(tx: AppTransaction, actorUserId: string, purpose: string): Promise<never> {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: actorUserId,
      action: DENIED,
      purpose,
      targetIds: [actorUserId],
    });
    throw new AccessError("forbidden");
  }

  function errorBody(status: number, error: string): Response {
    return noStore(Response.json({ error }, { status }));
  }

  type ScopedTargetContext = {
    fromApp: boolean;
    scope: Scope;
    actorUserId: string;
    token: string;
    targetUserId: string;
  };

  // Whether the organisation has a plan at all, which both kinds of capabilities answer carry.
  function organisationHasPlan(organisationId: string): Promise<boolean> {
    return deps.checkout("platform", (sql) =>
      hasPlan(sql as Parameters<typeof hasPlan>[0], organisationId, deps.now()),
    );
  }

  // What an admin session sees of its community: the fixed support permission set and no role. The
  // operator's own tenant grants are never read (ADR 0034).
  async function supportCapabilities(
    actor: Extract<Caller, { kind: "support" }>,
    scope: Scope,
  ): Promise<Response> {
    const own = await deps.checkout("platform", (sql) =>
      findOrganisationCommunity(sql, {
        organisationId: scope.orgId,
        communityId: scope.communityId,
      }),
    );
    const entitlementEntries = await Promise.all(
      CAPABILITIES_ALLOW_LIST.entitlements.map(
        async (key) =>
          [
            key,
            await checkEntitlement(
              { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
              scope,
              key,
            ),
          ] as const,
      ),
    );
    const suspended = await deps.checkout("platform", (sql) => isCommunitySuspended(sql, scope));
    const response: CapabilitiesResponse = {
      userId: actor.userId,
      permissions: Object.fromEntries(
        CAPABILITIES_ALLOW_LIST.permissions.map(
          (permission) => [permission, supportAllows(actor, permission)] as const,
        ),
      ) as CapabilitiesResponse["permissions"],
      entitlements: Object.fromEntries(entitlementEntries) as CapabilitiesResponse["entitlements"],
      roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
      suspended,
      supportRequests: false,
      hasPlan: await organisationHasPlan(scope.orgId),
      supportSession: { communityName: own?.name ?? own?.slug ?? "this community" },
    };
    return Response.json(response);
  }

  async function resolveScopedTarget(
    request: Request,
    context: RouteContext,
    schema: {
      safeParse(data: unknown):
        | {
            success: true;
            data: { communitySlug: string; userId: string; fromApp?: boolean | undefined };
          }
        | { success: false };
    },
  ): Promise<ScopedTargetContext | Response> {
    const hidden = foreignHost(request);
    if (hidden !== undefined) {
      return noStore(hidden);
    }
    const body = await parse(request, schema);
    if (body === undefined) {
      return noStore(empty(400));
    }
    const actor = await sessionUser(request);
    if (actor instanceof Response) {
      return noStore(actor);
    }
    const token = bearer(request);
    if (token === undefined) {
      return noStore(empty(401));
    }
    const scope = await communityScope(body.communitySlug, context, actor.userId);
    if (scope === null) {
      return noStore(empty(403));
    }
    if (scope instanceof Response) {
      return noStore(scope);
    }
    // One spelling of the id from here on: the identity locks, the sorted lock order and the
    // notice all read it.
    return {
      fromApp: body.fromApp === true,
      scope,
      actorUserId: actor.userId,
      token,
      targetUserId: body.userId.toLowerCase(),
    };
  }

  async function readFreshnessRefusal(token: string): Promise<Response | null> {
    const freshness = await deps.checkout("identity", (sql) =>
      readSessionFreshness(sql, deps.kms, deps.keyArn, {
        accessToken: token,
        now: deps.now(),
      }),
    );
    if (freshness.recovery) {
      return errorBody(403, "recovery_session");
    }
    if (!freshness.fresh) {
      return errorBody(403, "fresh_required");
    }
    return null;
  }

  async function sendPostCommitNotice(
    kind: "reset_by_admin" | "setup_code_issued",
    send: (
      sql: AccessSql,
      notice: SecondFactorNotice,
      log: (fields: { event: string; kind: string }) => void,
    ) => Promise<void>,
  ): Promise<void> {
    const notice = deps.notice;
    if (notice === undefined) {
      return;
    }
    const logNotice = (fields: { event: string; kind: string }): void => {
      deps.log(fields.event, { kind: fields.kind });
    };
    try {
      await deps.checkout("identity", (sql) => send(sql, notice, logNotice));
    } catch {
      logNotice({ event: "second_factor_notice_failed", kind });
    }
  }

  // Any exit after the identity call that gives the caller no code removes the code row; the
  // delete matches only that call's issue time, so a later re-issue is never removed.
  async function removeUndeliveredSetupCode(input: {
    actorUserId: string;
    targetUserId: string;
    issuedAt: Date;
  }): Promise<void> {
    const { actorUserId, targetUserId, issuedAt } = input;
    let compensated = false;
    try {
      await deps.checkout("identity", (sql) => deleteSetupCode(sql, { targetUserId, issuedAt }));
      compensated = true;
    } catch (compensationError) {
      deps.log("setup_code_compensate_failed", {
        requestId: getRequestContext().requestId,
        actorUserId,
        targetUserId,
        errorClass: errorClassFor(compensationError),
      });
    }
    deps.log("setup_code_audit_failed", {
      requestId: getRequestContext().requestId,
      actorUserId,
      targetUserId,
      compensated,
    });
  }

  // Admin reset of another member's second factor (spec "Admin answers and the order of checks").
  // Every answer carries Cache-Control: no-store, and none echoes the user id or personal data.
  //
  //   1. session (401), body (400), community (403)
  //   2. transaction A (`app`, tenant scope) takes the organisation lock and authorises the reset:
  //      403, 422 self_reset or 404, returned from the callback so the denial row commits
  //   3. the caller's fresh check is read, before anything about the person's other memberships
  //   4. the person's other memberships are read, still inside A
  //   5. identity transaction B resets the person, marks them and writes a set-up code, or spends
  //      only the caller's fresh check (409)
  //   6. A writes its audit rows and commits; the answer is 200 with the code, shown once. If A
  //      fails, the reset and the mark stand, the code row is removed and the answer is 500
  //   7. once B has committed the person gets a notice, also when A then fails; a send failure
  //      never changes the answer
  async function resetSecondFactor(request: Request, context: RouteContext): Promise<Response> {
    let issuedAt: Date | undefined;
    let delivered = false;
    let actorUserId: string | undefined;
    let targetUserId: string | undefined;
    const outcomeState = { reset: false };
    const notifyPerson = async (): Promise<void> => {
      const userId = targetUserId;
      if (!outcomeState.reset || userId === undefined) {
        return;
      }
      outcomeState.reset = false;
      await sendPostCommitNotice("reset_by_admin", (sql, notice, log) =>
        sendResetNotice(
          sql,
          deps.kms,
          deps.keyArn,
          { notice, log },
          { userId, kind: "reset_by_admin" },
        ),
      );
    };
    try {
      const resolved = await resolveScopedTarget(request, context, secondFactorResetRequest);
      if (resolved instanceof Response) {
        return resolved;
      }

      actorUserId = resolved.actorUserId;
      targetUserId = resolved.targetUserId;
      const input = { actorUserId: resolved.actorUserId, targetUserId: resolved.targetUserId };
      const answer = await transact(resolved.scope, async (tx): Promise<Response> => {
        const authorised = await authoriseSecondFactorReset(tx, input);
        if (authorised === "forbidden") {
          return noStore(empty(403));
        }
        if (authorised === "self_reset") {
          return errorBody(422, "self_reset");
        }
        if (authorised === "not_found") {
          return noStore(empty(404));
        }

        const freshnessRefusal = await readFreshnessRefusal(resolved.token);
        if (freshnessRefusal !== null) {
          return freshnessRefusal;
        }

        // Fail closed before identity changes anything: without the admin relying-party id the
        // reset could not remove the admin passkeys, and without a sender the person gets no notice.
        const adminRpId = adminRpIdFrom(deps.adminOrigin);
        if (adminRpId === null || deps.notice === undefined) {
          deps.log("request", {
            path: new URL(request.url).pathname,
            status: 500,
            requestId: getRequestContext().requestId,
            errorClass: "ResetNotConfigured",
          });
          return noStore(empty(500));
        }

        const otherOrganisation = await targetInOtherOrganisation(tx, resolved.targetUserId);
        const issueTime = deps.now();
        // Taken before the identity call: a throw after identity commits still reaches the compensation.
        issuedAt = issueTime;
        const outcome = await deps.checkout("identity", (sql) =>
          runAdminResetB(sql, deps.kms, deps.keyArn, {
            accessToken: resolved.token,
            targetUserId: resolved.targetUserId,
            otherOrganisation,
            adminRpId,
            now: issueTime,
          }),
        );
        if (outcome.outcome === "recovery_session") {
          return errorBody(403, "recovery_session");
        }
        if (outcome.outcome === "fresh_required") {
          return errorBody(403, "fresh_required");
        }
        if (outcome.outcome === "support_required") {
          await recordSupportRequired(tx, input);
          return errorBody(409, "support_required");
        }
        outcomeState.reset = true;
        await recordAdminReset(tx, input);
        await recordSetupCodeIssued(tx, input);
        return noStore(Response.json({ code: formatSetupCode(outcome.code) }, { status: 200 }));
      });
      if (answer instanceof AccessError) {
        throw answer;
      }

      delivered = outcomeState.reset;
      await notifyPerson();
      return answer;
    } catch (error) {
      // The reset may already have committed in identity; the identity events name both people.
      if (
        issuedAt !== undefined &&
        !delivered &&
        actorUserId !== undefined &&
        targetUserId !== undefined
      ) {
        await removeUndeliveredSetupCode({ actorUserId, targetUserId, issuedAt });
      }
      await notifyPerson();
      deps.log("request", {
        path: new URL(request.url).pathname,
        status: 500,
        requestId: getRequestContext().requestId,
        errorClass: errorClassFor(error),
      });
      return noStore(empty(500));
    }
  }

  // Issue a single-use set-up code for another member with no second factor (spec D5 to D10).
  // Every answer carries Cache-Control: no-store, and none logs or echoes the code or address.
  async function issueUserSetupCode(request: Request, context: RouteContext): Promise<Response> {
    let issuedAt: Date | undefined;
    let delivered = false;
    let actorUserId: string | undefined;
    let targetUserId: string | undefined;
    try {
      const resolved = await resolveScopedTarget(request, context, issueSetupCodeRequest);
      if (resolved instanceof Response) {
        return resolved;
      }
      actorUserId = resolved.actorUserId;
      targetUserId = resolved.targetUserId;
      const input = {
        actorUserId: resolved.actorUserId,
        targetUserId: resolved.targetUserId,
        purpose: SETUP_CODE_ISSUE_PURPOSE,
      } as const;
      let issued = false;

      const answer = await transact(resolved.scope, async (tx): Promise<Response> => {
        const authorised = await authoriseSecondFactorReset(tx, input);
        if (authorised === "forbidden") {
          return noStore(empty(403));
        }
        if (authorised === "self_reset") {
          return errorBody(422, "self_issue");
        }
        if (authorised === "not_found") {
          return noStore(empty(404));
        }

        const freshnessRefusal = await readFreshnessRefusal(resolved.token);
        if (freshnessRefusal !== null) {
          return freshnessRefusal;
        }

        // Fail closed before identity changes anything: without a sender the person gets no notice.
        if (deps.notice === undefined) {
          deps.log("request", {
            path: new URL(request.url).pathname,
            status: 500,
            requestId: getRequestContext().requestId,
            errorClass: "SetupCodeNotConfigured",
          });
          return noStore(empty(500));
        }

        const otherOrganisation = await targetInOtherOrganisation(tx, resolved.targetUserId);
        const issueTime = deps.now();
        // Taken before the identity call: a throw after identity commits still reaches the compensation.
        issuedAt = issueTime;
        const outcome = await deps.checkout("identity", (sql) =>
          issueSetupCode(sql, deps.kms, deps.keyArn, {
            accessToken: resolved.token,
            targetUserId: resolved.targetUserId,
            otherOrganisation,
            now: issueTime,
          }),
        );
        if (outcome.outcome === "recovery_session") {
          return errorBody(403, "recovery_session");
        }
        if (outcome.outcome === "fresh_required") {
          return errorBody(403, "fresh_required");
        }
        if (outcome.outcome === "support_required") {
          await recordSupportRequired(tx, input);
          return errorBody(409, "support_required");
        }
        if (outcome.outcome === "setup_code_not_required") {
          return errorBody(409, "setup_code_not_required");
        }

        await recordSetupCodeIssued(tx, input);
        issued = true;
        return noStore(Response.json({ code: formatSetupCode(outcome.code) }, { status: 200 }));
      });
      if (answer instanceof AccessError) {
        throw answer;
      }

      if (issued) {
        await sendPostCommitNotice("setup_code_issued", (sql, notice, log) =>
          sendSetupCodeNotice(
            sql,
            deps.kms,
            deps.keyArn,
            { notice, log },
            { userId: resolved.targetUserId },
          ),
        );
      }
      delivered = issued;
      return answer;
    } catch (error) {
      // Any exit after the identity call that gives the caller no code removes the code row; the
      // delete matches only this call's issue time, so a later re-issue is never removed.
      if (
        issuedAt !== undefined &&
        !delivered &&
        actorUserId !== undefined &&
        targetUserId !== undefined
      ) {
        await removeUndeliveredSetupCode({ actorUserId, targetUserId, issuedAt });
      }
      deps.log("request", {
        path: new URL(request.url).pathname,
        status: 500,
        requestId: getRequestContext().requestId,
        errorClass: errorClassFor(error),
      });
      return noStore(empty(500));
    }
  }

  async function changeMemberStatus(
    request: Request,
    context: RouteContext,
    status: MemberStatus,
  ): Promise<Response> {
    try {
      const resolved = await resolveScopedTarget(request, context, memberStatusBody);
      if (resolved instanceof Response) {
        return resolved;
      }
      const outcome = await transact(resolved.scope, (tx) =>
        setMemberStatus(tx, {
          now: deps.now(),
          userId: resolved.targetUserId,
          status,
          actorUserId: resolved.actorUserId,
          fromApp: resolved.fromApp,
        }),
      );
      // A Block from Contact Details ends the account's member sessions in the blocking
      // organisation, after the status commits. The status is per organisation, so another
      // organisation's sessions stay. The per-call re-check already refuses the token; this ends
      // the rows. A failure here is logged and does not undo the Block, which has committed.
      if (!(outcome instanceof AccessError) && status === "deactivated" && resolved.fromApp) {
        try {
          await deps.checkout("identity", (sql) =>
            endMemberSessions(sql, {
              userId: resolved.targetUserId,
              orgId: resolved.scope.orgId,
              now: deps.now(),
            }),
          );
        } catch (error) {
          deps.log("member_sessions_end_failed", {
            accountId: resolved.targetUserId,
            errorClass: errorClassFor(error),
          });
        }
      }
      return noStore(finish(outcome, () => Response.json({})));
    } catch (error) {
      deps.log("request", {
        path: new URL(request.url).pathname,
        status: 500,
        requestId: getRequestContext().requestId,
        errorClass: errorClassFor(error),
      });
      return noStore(empty(500));
    }
  }

  // Remove a member from the organisation (spec "Remove from organisation", D2 and D3). Every
  // answer carries Cache-Control: no-store, and none echoes the user id or personal data.
  //
  //   1. session (401), body (400), community (403)
  //   2. transaction A (`app`, tenant scope) authorises (D2) under the organisation lock; a
  //      refusal (403, 422 self, 404) returns here, its denial row committed, before anything is
  //      read from identity or spent
  //   3. the caller's fresh check is read: 403 fresh_required or recovery_session
  //   4. the fresh factor is spent in its own identity transaction, which commits on its own; a
  //      not_fresh or recovery outcome returns the matching 403 and nothing is removed
  //   5. transaction B authorises again under the lock (a role may have changed since A), removes
  //      the member and writes the audit row. A failure here rolls B back: nothing is removed
  //      and the factor stays spent, so the caller checks again
  async function removeFromOrganisation(
    request: Request,
    context: RouteContext,
  ): Promise<Response> {
    try {
      const resolved = await resolveScopedTarget(request, context, memberActionBody);
      if (resolved instanceof Response) {
        return resolved;
      }
      const input = { actorUserId: resolved.actorUserId, userId: resolved.targetUserId };

      const refused = await transact(resolved.scope, (tx) => authoriseMemberRemoval(tx, input));
      if (refused instanceof AccessError) {
        return noStore(finish(refused, () => Response.json({})));
      }

      const freshnessRefusal = await readFreshnessRefusal(resolved.token);
      if (freshnessRefusal !== null) {
        return freshnessRefusal;
      }

      const spent = await deps.checkout("identity", (sql) =>
        consumeFreshFactor({
          sql,
          kms: deps.kms,
          keyArn: deps.keyArn,
          accessToken: resolved.token,
          now: deps.now(),
        }),
      );
      if (spent.outcome === "recovery") {
        return errorBody(403, "recovery_session");
      }
      if (spent.outcome === "not_fresh") {
        return errorBody(403, "fresh_required");
      }

      const outcome = await transact(resolved.scope, async (tx) => {
        await authoriseMemberRemoval(tx, input);
        await removeMember(tx, input);
      });
      return noStore(finish(outcome, () => Response.json({})));
    } catch (error) {
      deps.log("request", {
        path: new URL(request.url).pathname,
        status: 500,
        requestId: getRequestContext().requestId,
        errorClass: errorClassFor(error),
      });
      return noStore(empty(500));
    }
  }

  // "Reset app passkey" (ADR 0045 point 6). Every answer carries Cache-Control: no-store, and none
  // echoes the user id or personal data. It follows the steps of "Remove from organisation": 1 to 4
  // are the same, with a person who is not an app member answered as app-status answers them
  // (200 `{app: null}`). Then:
  //
  //   5. transaction B authorises again, writes the audit row and then, still open, resets in
  //      identity. If the identity write fails, B rolls back: no audit row and no reset, and the
  //      factor stays spent. If B fails to commit after it, the identity event names both people
  //   6. after both commits the person gets an email; a send failure never changes the answer
  async function resetAppPasskey(request: Request, context: RouteContext): Promise<Response> {
    try {
      const resolved = await resolveScopedTarget(request, context, memberActionBody);
      if (resolved instanceof Response) {
        return resolved;
      }
      const input = {
        actorUserId: resolved.actorUserId,
        targetUserId: resolved.targetUserId,
      };
      const refusal = (authorised: "forbidden" | "self_reset" | "not_found"): Response => {
        if (authorised === "forbidden") {
          return noStore(empty(403));
        }
        if (authorised === "self_reset") {
          return errorBody(422, "self_reset");
        }
        return noStore(Response.json({ app: null }));
      };
      const authorise = (tx: AppTransaction) => authoriseAppPasskeyReset(tx, input);

      const first = await transact(resolved.scope, authorise);
      if (first instanceof AccessError) {
        throw first;
      }
      if (first !== "ok") {
        return refusal(first);
      }

      const freshnessRefusal = await readFreshnessRefusal(resolved.token);
      if (freshnessRefusal !== null) {
        return freshnessRefusal;
      }

      // Fail closed before anything is spent: without a sender the person gets no email.
      const mail = deps.memberAccountMail;
      if (mail === undefined) {
        deps.log("request", {
          path: new URL(request.url).pathname,
          status: 500,
          requestId: getRequestContext().requestId,
          errorClass: "ResetNotConfigured",
        });
        return noStore(empty(500));
      }

      const spent = await deps.checkout("identity", (sql) =>
        consumeFreshFactor({
          sql,
          kms: deps.kms,
          keyArn: deps.keyArn,
          accessToken: resolved.token,
          now: deps.now(),
        }),
      );
      if (spent.outcome === "recovery") {
        return errorBody(403, "recovery_session");
      }
      if (spent.outcome === "not_fresh") {
        return errorBody(403, "fresh_required");
      }

      const second = await transact(resolved.scope, async (tx) => {
        const authorised = await authorise(tx);
        if (authorised !== "ok") {
          return authorised;
        }
        await recordAppPasskeyReset(tx, input);
        await deps.checkout("identity", (sql) =>
          resetMemberPasskeys(
            sql,
            deps.kms,
            deps.keyArn,
            {
              userId: resolved.targetUserId,
              orgId: resolved.scope.orgId,
              actorUserId: resolved.actorUserId,
              now: deps.now(),
            },
            "notice_by_caller",
          ),
        );
        return "ok" as const;
      });
      if (second instanceof AccessError) {
        throw second;
      }
      if (second !== "ok") {
        return refusal(second);
      }

      const logNotice = ({ event, kind }: { event: string; kind: string }): void => {
        deps.log(event, { kind });
      };
      try {
        await deps.checkout("identity", (sql) =>
          sendMemberPasskeyResetNotice(sql, deps.kms, deps.keyArn, resolved.targetUserId, {
            mail,
            log: logNotice,
          }),
        );
      } catch {
        logNotice({ event: "member_passkey_notice_failed", kind: "member_passkey_reset" });
      }
      return noStore(empty(204));
    } catch (error) {
      deps.log("request", {
        path: new URL(request.url).pathname,
        status: 500,
        requestId: getRequestContext().requestId,
        errorClass: errorClassFor(error),
      });
      return noStore(empty(500));
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/access/grants/list",
      surface: "tenant",
      billing: "read",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, listGrantsBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, async (tx) => {
          const directory = await loadDirectory(tx);
          if (!allows(directory, actor.userId, VIEW)) {
            return deny(tx, actor.userId, VIEW);
          }
          const visible = (await isCommunityAdmin(tx, actor.userId))
            ? directory
            : await withoutChildLinks(tx, directory);
          return listBody(visible, callerPermissions(visible, actor.userId));
        });
        return finish(outcome, (value) => Response.json(value));
      },
    },
    {
      // The communities the signed-in user holds a role in. It names no community, so there is no
      // organisation to check billing for and nothing is written (`billing: "exempt"`). The user is
      // the session's, never the request's, and the body is strict and empty (pin 19). This is the
      // one handler that calls `listUserCommunities` and the second that opens the unscoped
      // transaction (pins 26 and 40); it answers `no-store` on every path (pin 28a), and logs nothing.
      method: "POST",
      pattern: "/v1/access/communities/list",
      surface: "tenant",
      billing: "exempt",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return noStore(hidden);
        }
        const actor = await sessionCaller(request, context);
        if (actor instanceof Response) {
          return noStore(actor);
        }
        const body = await parse(request, listCommunitiesBody);
        if (body === undefined) {
          return noStore(empty(400));
        }
        if (actor.kind === "support") {
          // An admin session is for one community: the list holds that community and no other.
          const own = await deps.checkout("platform", (sql) =>
            findOrganisationCommunity(sql, {
              organisationId: actor.orgId,
              communityId: actor.communityId,
            }),
          );
          const title =
            own === null
              ? null
              : await deps.checkout("app", (sql) =>
                  withAppTransaction(
                    sql,
                    { orgId: actor.orgId, communityId: actor.communityId },
                    (tx) =>
                      readCommunityFacts(tx, {
                        orgId: actor.orgId,
                        communityId: actor.communityId,
                      }),
                  ),
                );
          const communities =
            own === null
              ? []
              : [
                  {
                    id: own.id,
                    slug: own.slug,
                    label: communityLabel(title?.siteTitle, own.name, own.slug),
                  },
                ];
          return noStore(Response.json({ communities }, { status: 200 }));
        }
        const communities = await deps.checkout("app", (sql) =>
          withUnscopedAppTransaction(sql, (tx) => listUserCommunities(tx, actor.userId)),
        );
        return noStore(Response.json({ communities }, { status: 200 }));
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/users/list",
      surface: "tenant",
      billing: "read",
      handle: async (request, context) => {
        try {
          const hidden = foreignHost(request);
          if (hidden !== undefined) {
            return noStore(hidden);
          }
          const body = await parse(request, listUsersBody);
          if (body === undefined) {
            return noStore(empty(400));
          }
          const actor = await sessionUser(request);
          if (actor instanceof Response) {
            return noStore(actor);
          }
          const scope = await communityScope(body.communitySlug, context, actor.userId);
          if (scope === null) {
            return noStore(empty(403));
          }
          if (scope instanceof Response) {
            return noStore(scope);
          }

          const outcome = await transact(scope, async (tx) => {
            const directory = await loadDirectory(tx);
            const permissions = callerPermissions(directory, actor.userId);

            if (!permissions.includes("access.roles.view")) {
              return deny(tx, actor.userId, "access.roles.view");
            }
            if (!permissions.includes("access.users.view")) {
              return deny(tx, actor.userId, "access.users.view");
            }

            const directoryUserIds = Array.from(
              new Set([
                ...directory.grants.map((g) => g.userId),
                ...directory.userLinks.map((l) => l.userId),
              ]),
            );

            if (directoryUserIds.length > 500) {
              throw new AccessError("too_many");
            }

            const memberRows =
              directoryUserIds.length > 0
                ? await tx<{ user_id: string }[]>`
                    select distinct m.user_id::text as user_id
                    from app.organisation_members m
                    left join app.invitations i
                      on i.id = m.invitation_id
                     and i.org_id = m.org_id
                     and i.community_id = current_setting('app.community_id')::uuid
                    where m.org_id = current_setting('app.org_id')::uuid
                      and (
                        m.user_id = any(${directoryUserIds}::uuid[])
                        or i.id is not null
                      )
                  `
                : await tx<{ user_id: string }[]>`
                    select distinct m.user_id::text as user_id
                    from app.organisation_members m
                    join app.invitations i
                      on i.id = m.invitation_id
                     and i.org_id = m.org_id
                     and i.community_id = current_setting('app.community_id')::uuid
                    where m.org_id = current_setting('app.org_id')::uuid
                  `;

            const userIds = memberRows.map((r) => r.user_id);
            if (userIds.length > 500) {
              throw new AccessError("too_many");
            }

            const userToPersonId = new Map<string, string>();
            for (const link of directory.userLinks) {
              userToPersonId.set(link.userId, link.personId);
            }

            const personIds = Array.from(new Set(directory.userLinks.map((l) => l.personId)));
            const includePhone = permissions.includes("people.view");

            // Whether a linked user is a child is shown to a Community Admin only (ADR 0017).
            const isAdmin = await isCommunityAdmin(tx, actor.userId);

            let linkedContacts = new Map<string, LinkedContact>();
            if (personIds.length > 0) {
              linkedContacts = await readLinkedContacts(tx, deps.kms, deps.keyArn, {
                personIds,
                includePhone,
                actorUserId: actor.userId,
                childView: isAdmin ? "admin" : "presence",
              });
            }

            const emailUserIds: string[] = [];
            for (const userId of userIds) {
              const personId = userToPersonId.get(userId);
              const contact = personId !== undefined ? linkedContacts.get(personId) : undefined;
              if (personId === undefined || contact?.minor === false) {
                emailUserIds.push(userId);
              }
            }

            let userProfiles = new Map<string, { email: string; name: string | null }>();
            let signedInAt = new Map<string, Date>();
            let setupCodeStatus = new Map<string, boolean>();
            if (userIds.length > 0) {
              const identityData = await deps.checkout("identity", async (sql) => {
                // The account name goes through the same id set as the email: never a hidden,
                // minor-linked or other-organisation user, also for a Community Admin (O4).
                const profiles =
                  emailUserIds.length > 0
                    ? await readUserProfiles(sql, deps.kms, deps.keyArn, emailUserIds)
                    : new Map<string, { email: string; name: string | null }>();
                // Only for the users whose details are shown (O3): never for a hidden user.
                const signIns = await lastSignIns(sql, emailUserIds);
                const statuses = await readSetupCodeStatus(sql, userIds);
                return { profiles, signIns, statuses };
              });
              userProfiles = identityData.profiles;
              signedInAt = identityData.signIns;
              setupCodeStatus = new Map(
                identityData.statuses.map((row) => [
                  row.userId.toLowerCase(),
                  row.awaitingSetupCode,
                ]),
              );
            }

            const appOnlyUserIds = await readAppOnlyMembers(tx, userIds);

            const rows: UserListItem[] = userIds.map((userId) => {
              const personId = userToPersonId.get(userId) ?? null;
              const contact = personId !== null ? linkedContacts.get(personId) : undefined;
              const isMinor =
                contact?.minor === true || (personId !== null && contact === undefined);
              const awaitingSetupCode = setupCodeStatus.get(userId.toLowerCase()) ?? false;
              const rawStatus = directory.memberStatuses.get(userId);
              const status: MemberStatus | null =
                rawStatus === "active" || rawStatus === "deactivated" ? rawStatus : null;

              if (isMinor) {
                if (!isAdmin) {
                  // A user linked to a child, or to a person who cannot be shown, is listed with
                  // no linked contact: no person id, no flag and no email. The set-up flag is
                  // also false here, as the branch carries no other flag (amendment A2, M1).
                  return {
                    userId,
                    personId: null,
                    name: null,
                    email: null,
                    accountName: null,
                    phone: null,
                    minor: false,
                    awaitingSetupCode: false,
                    appOnly: false,
                    lastSignedInAt: null,
                    status,
                  };
                }
                return {
                  userId,
                  personId,
                  name: null,
                  email: null,
                  accountName: null,
                  phone: null,
                  minor: true,
                  awaitingSetupCode,
                  appOnly: appOnlyUserIds.has(userId),
                  lastSignedInAt: null,
                  status,
                };
              }

              let name: { given: string; family: string } | null = null;
              let phone: string | null = null;
              if (contact !== undefined && !contact.minor) {
                name = { given: contact.given, family: contact.family };
                phone = includePhone ? contact.phone : null;
              }
              const profile = userProfiles.get(userId);
              const email = profile?.email ?? null;
              // The account name is only the fallback: a linked adult contact's name wins.
              const accountName = name === null ? (profile?.name ?? null) : null;

              return {
                userId,
                personId,
                name,
                email,
                accountName,
                phone,
                minor: false,
                awaitingSetupCode,
                appOnly: appOnlyUserIds.has(userId),
                lastSignedInAt: signedInAt.get(userId)?.toISOString() ?? null,
                status,
              };
            });

            const sortedUsers = sortUsers(rows);

            await appendAuditEvent(tx, {
              actorKind: "user",
              actorId: actor.userId,
              action: "access.users.listed",
              purpose: "access.users.listed",
              targetIds: sortedUsers.map((u) => u.userId),
            });

            return {
              phoneVisible: includePhone,
              users: sortedUsers,
            };
          });

          return noStore(finish(outcome, (value) => Response.json(value)));
        } catch (error) {
          if (error instanceof AccessError) {
            const mapped = statusFor(error);
            if (mapped !== undefined) {
              return noStore(mapped);
            }
          }
          const errorClass = errorClassFor(error);
          deps.log("request", {
            path: new URL(request.url).pathname,
            status: 500,
            requestId: getRequestContext().requestId,
            errorClass,
          });
          return noStore(empty(500));
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/capabilities",
      surface: "tenant",
      billing: "read",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, capabilitiesBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionCaller(request, context);
        if (actor instanceof Response) {
          return actor;
        }
        const found = await deps.checkout("platform", (sql) =>
          findCommunityBySlug(sql, body.communitySlug),
        );
        if (found === null) {
          return empty(actor.kind === "support" ? 404 : 403);
        }
        const scope = { orgId: found.organisationId, communityId: found.id };
        if (
          actor.kind === "support" &&
          (actor.orgId !== scope.orgId || actor.communityId !== scope.communityId)
        ) {
          return empty(404);
        }
        if (actor.kind === "support") {
          return supportCapabilities(actor, scope);
        }

        const perms = await deps.checkout("app", (sql) =>
          withAppTransaction(sql, scope, async (tx) => {
            const hasRole = await holdsAnyGrant(tx, actor.userId);
            if (!hasRole) {
              return null;
            }
            const permissionEntries = await Promise.all(
              CAPABILITIES_ALLOW_LIST.permissions.map(
                async (perm) => [perm, await holdsPermission(tx, actor.userId, perm)] as const,
              ),
            );
            const orgRoleRows = await tx<{ role_key: string }[]>`
              select role_key
              from app.organisation_role_grants
              where user_id = ${actor.userId}::uuid
                and org_id = current_setting('app.org_id')::uuid
            `;
            const orgRoles = new Set(orgRoleRows.map((row) => row.role_key));
            // The role flag comes from the grant itself, not from a permission the
            // owner and admin roles also hold (children's data access, amendment A7).
            return {
              permissions: Object.fromEntries(
                permissionEntries,
              ) as CapabilitiesResponse["permissions"],
              roles: {
                communityAdmin: await isCommunityAdmin(tx, actor.userId),
                orgOwner: orgRoles.has("org_owner"),
                orgAdmin: orgRoles.has("org_admin"),
              },
            };
          }),
        );

        if (perms === null) {
          return empty(403);
        }

        const entitlementEntries = await Promise.all(
          CAPABILITIES_ALLOW_LIST.entitlements.map(
            async (key) =>
              [
                key,
                await checkEntitlement(
                  { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
                  scope,
                  key,
                ),
              ] as const,
          ),
        );
        const entitlements = Object.fromEntries(
          entitlementEntries,
        ) as CapabilitiesResponse["entitlements"];

        // Asked only after the caller is known to hold a grant here, so a stranger learns nothing
        // about this community. It names the community, not the organisation.
        const suspended = await deps.checkout("platform", (sql) =>
          isCommunitySuspended(sql, scope),
        );

        const response: CapabilitiesResponse = {
          // The caller's own id, from their session, never another person's.
          userId: actor.userId,
          permissions: perms.permissions,
          entitlements,
          roles: perms.roles,
          suspended,
          supportRequests: deps.supportRequestsEnabled === true,
          hasPlan: await organisationHasPlan(scope.orgId),
        };

        return Response.json(response);
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/grants",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, grantBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, (tx) =>
          grantRole(tx, {
            now: deps.now(),
            userId: body.userId,
            roleKey: "roleKey" in body ? body.roleKey : null,
            customRoleId: "customRoleId" in body ? body.customRoleId : null,
            actorUserId: actor.userId,
          }),
        );
        return finish(outcome, (value) => Response.json(value), "grants");
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/grants/revoke",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, revokeGrantBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, (tx) =>
          revokeRole(tx, {
            now: deps.now(),
            grantId: body.grantId,
            scope: body.scope,
            actorUserId: actor.userId,
          }),
        );
        return finish(outcome, () => empty(200));
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/custom-roles",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, createCustomRoleBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, (tx) =>
          createCustomRole(tx, {
            now: deps.now(),
            key: body.key,
            name: body.name,
            description: body.description,
            permissions: body.permissions,
            actorUserId: actor.userId,
          }),
        );
        return finish(outcome, (value) => Response.json(value));
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/custom-roles/update",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, updateCustomRoleBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, (tx) =>
          updateCustomRole(tx, {
            now: deps.now(),
            customRoleId: body.customRoleId,
            name: body.name,
            description: body.description,
            permissions: body.permissions,
            actorUserId: actor.userId,
          }),
        );
        return finish(outcome, () => noStore(Response.json({})));
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/custom-roles/delete",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, deleteCustomRoleBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, (tx) =>
          deleteCustomRole(tx, {
            now: deps.now(),
            customRoleId: body.customRoleId,
            actorUserId: actor.userId,
          }),
        );
        return finish(outcome, () => empty(200));
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/user-links",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, linkUserBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, async (tx) => {
          const directory = await loadDirectory(tx);
          if (!allows(directory, actor.userId, USERS_MANAGE)) {
            return deny(tx, actor.userId, USERS_MANAGE);
          }
          return linkUser(tx, {
            now: deps.now(),
            userId: body.userId,
            personId: body.personId,
            actorUserId: actor.userId,
          });
        });
        return finish(outcome, (value) => Response.json(value), "user-links");
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/user-links/delete",
      surface: "tenant",
      billing: "write",
      handle: async (request, context) => {
        const hidden = foreignHost(request);
        if (hidden !== undefined) {
          return hidden;
        }
        const body = await parse(request, unlinkUserBody);
        if (body === undefined) {
          return empty(400);
        }
        const actor = await sessionUser(request);
        if (actor instanceof Response) {
          return actor;
        }
        const scope = await communityScope(body.communitySlug, context, actor.userId);
        if (scope === null) {
          return empty(403);
        }
        if (scope instanceof Response) {
          return scope;
        }
        const outcome = await transact(scope, async (tx) => {
          const directory = await loadDirectory(tx);
          if (!allows(directory, actor.userId, USERS_MANAGE)) {
            return deny(tx, actor.userId, USERS_MANAGE);
          }
          await unlinkUser(tx, {
            now: deps.now(),
            userId: body.userId,
            actorUserId: actor.userId,
          });
        });
        return finish(outcome, () => empty(200));
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/second-factor/reset",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => resetSecondFactor(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/access/users/setup-code",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => issueUserSetupCode(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/access/members/app-status",
      surface: "tenant",
      billing: "read",
      handle: async (request, context) => {
        try {
          const hidden = foreignHost(request);
          if (hidden !== undefined) {
            return noStore(hidden);
          }
          const body = await parse(request, appMemberBody);
          if (body === undefined) {
            return noStore(empty(400));
          }
          const actor = await sessionUser(request);
          if (actor instanceof Response) {
            return noStore(actor);
          }
          const scope = await communityScope(body.communitySlug, context, actor.userId);
          if (scope === null) {
            return noStore(empty(403));
          }
          if (scope instanceof Response) {
            return noStore(scope);
          }
          const app = await deps.checkout("app", (sql) =>
            withAppTransaction(sql, scope, (tx) =>
              readAppMember(tx, { actorUserId: actor.userId, personId: body.personId }),
            ),
          );
          if (app === null) {
            return noStore(Response.json({ app }));
          }
          const passkey = await deps.checkout("identity", (sql) =>
            hasMemberPasskey(sql, app.userId),
          );
          return noStore(Response.json({ app: { ...app, passkey } }));
        } catch (error) {
          deps.log("request", {
            path: new URL(request.url).pathname,
            status: 500,
            requestId: getRequestContext().requestId,
            errorClass: errorClassFor(error),
          });
          return noStore(empty(500));
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/access/members/deactivate",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => changeMemberStatus(request, context, "deactivated"),
    },
    {
      method: "POST",
      pattern: "/v1/access/members/reactivate",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => changeMemberStatus(request, context, "active"),
    },
    {
      method: "POST",
      pattern: "/v1/access/members/remove",
      surface: "tenant",
      billing: "read",
      handle: (request, context) => removeFromOrganisation(request, context),
    },
    {
      method: "POST",
      pattern: "/v1/access/members/app-passkey/reset",
      surface: "tenant",
      billing: "write",
      handle: (request, context) => resetAppPasskey(request, context),
    },
  ];
}
