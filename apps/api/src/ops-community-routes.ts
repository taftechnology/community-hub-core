import {
  opsCommunityCreateBody,
  opsCommunityCreateOptionsBody,
  opsCommunityLifecycleOptionsBody,
  opsCommunitySuspendBody,
  opsCommunityTypeCreateBody,
  opsCommunityTypesListBody,
  opsCommunityUnsuspendBody,
  opsCommunityUpdateBody,
  opsOrganisationBillingReconcileBody,
  opsOrganisationGetBody,
  opsOrganisationUpdateBody,
  type OpsCommunityCreateResponse,
  type OpsCommunitySuspendResponse,
  type OpsCommunityUnsuspendResponse,
  type OpsOrganisationBillingReconcileResponse,
  type OpsOrganisationDetailResponse,
} from "@community-hub/contracts/ops";
import {
  readCollectionState,
  reconcileCollection,
  setInitialMode,
  type ReconcileOutcome,
  type StripeBilling,
} from "@community-hub/billing";
import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, withAppTransaction } from "@community-hub/db";
import {
  checkEmailFormat,
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { allocateNewCommunity } from "@community-hub/entitlements";
import { getRequestContext } from "@community-hub/kernel";
import {
  createCommunityType,
  findCommunityBySlug,
  findCommunityLifecycle,
  findCommunityOrganisationId,
  findOrganisationBySlug,
  getOrganisation,
  listCommunityTypes,
  resolveOrCreateCommunity,
  suspendCommunity,
  unsuspendCommunity,
  updateCommunity,
  updateOrganisation,
} from "@community-hub/tenancy";

import type { Checkout } from "./checkout.js";
import { bootstrapFirstOwner } from "./first-owner.js";
import type { GateRoute } from "./gate.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  handlePasskeyOptions,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsGuardDeps,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type PlatformSql = Parameters<typeof reconcileCollection>[0]["sql"];
type AppSql = Parameters<typeof withAppTransaction>[0];

export type OpsCommunityDeps = {
  checkout: Checkout<OpsSql>;
  appCheckout: Checkout<AppSql>;
  // The Stripe port, for the billing reconcile. Read on use, so it may resolve lazily.
  stripe: StripeBilling;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
  log: (message: string) => void;
};

export const COMMUNITIES_VIEW = "ops.communities.view";
export const COMMUNITIES_CREATE = "ops.communities.create";
export const COMMUNITIES_EDIT = "ops.communities.edit";
export const COMMUNITY_TYPES_MANAGE = "ops.community_types.manage";
export const COMMUNITIES_LIFECYCLE = "ops.communities.lifecycle";

const viewRule: OpsRule = { permission: COMMUNITIES_VIEW };
const createRule: OpsRule = { permission: COMMUNITIES_CREATE };
const editRule: OpsRule = { permission: COMMUNITIES_EDIT };
const typesRule: OpsRule = { permission: COMMUNITY_TYPES_MANAGE };
const lifecycleRule: OpsRule = { permission: COMMUNITIES_LIFECYCLE };

function error(status: number, code: string): Response {
  return jsonResponse(status, { error: code });
}

const RESOLVE_STATUS = {
  slug_taken: 409,
  slug_invalid: 400,
  name_invalid: 400,
  type_unknown: 400,
  not_found: 404,
} as const;

const UPDATE_STATUS = {
  name_invalid: 400,
  type_unknown: 400,
  pack_unknown: 400,
  not_found: 404,
} as const;

const LIFECYCLE_STATUS = {
  not_found: 404,
  already_suspended: 409,
  not_suspended: 409,
  reason_invalid: 400,
} as const;

const TYPE_STATUS = {
  key_invalid: 400,
  label_invalid: 400,
  pack_unknown: 400,
  key_taken: 409,
} as const;

// Routes for communities, community types and the first owner (spec "ops-communities").
//
// Every write follows the ops write order (ADR 0023 point 8): Origin, operator session and role,
// body, then (create only) the operator's fresh passkey and the role read again. Every write records
// its operator event BEFORE it changes anything, in its own identity transaction, so a change never
// exists without a record. The event holds IDs and a ticket only: no name, slug, address or label.
//
// No answer and no log line carries the owner's address. Failures are logged by stage only.
export function opsCommunityRoutes(deps: OpsCommunityDeps, guard: OpsGuardDeps): GateRoute[] {
  /**
   * The event's id when it is written, null when it is not. A failure is logged by action only and
   * the change is not made.
   */
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId?: string;
    targetCommunityId?: string;
    ticketReference?: string;
  }): Promise<string | null> {
    try {
      return await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          ...input,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
    } catch {
      deps.log(`ops_community_event_failed:${input.action}`);
      return null;
    }
  }

  /**
   * Brings the organisation's Stripe collection and quantity in step with its communities, after a
   * change has committed. It never throws and never changes the answer's status: a failure is
   * logged by kind only and answered as `failed`, and the organisation page then shows the mismatch
   * with a Reconcile billing button.
   */
  async function reconcile(
    organisationId: string,
    eventId: string,
    caller: "create" | "suspend" | "unsuspend" | "reconcile",
  ): Promise<ReconcileOutcome> {
    let outcome: ReconcileOutcome;
    try {
      outcome = await deps.checkout("platform", (sql) =>
        reconcileCollection({ sql: sql as PlatformSql, port: deps.stripe }, organisationId, {
          eventId,
        }),
      );
    } catch {
      outcome = "failed";
    }
    if (outcome === "failed") {
      deps.log(`ops_community_billing_failed:${caller}`);
    }
    return outcome;
  }

  /**
   * The organisation's own audit row for a suspend or unsuspend, at its scope, so its owners see it.
   * True when written. A failure is logged by action only: the change has already committed.
   */
  async function writeLifecycleAudit(
    scope: { orgId: string; communityId: string },
    operatorUserId: string,
    action: "tenancy.community.suspended" | "tenancy.community.unsuspended",
  ): Promise<boolean> {
    try {
      await deps.appCheckout("app", (app) =>
        withAppTransaction(app, scope, (tx) =>
          appendAuditEvent(tx, {
            actorKind: "support",
            actorId: operatorUserId,
            action,
            purpose: action,
            targetIds: [scope.communityId],
          }),
        ),
      );
      return true;
    } catch {
      deps.log(`ops_community_audit_failed:${action}`);
      return false;
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/organisations/get",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOrganisationGetBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const detail = await deps.checkout("platform", (sql) =>
            getOrganisation(sql, body.organisationId),
          );
          if (detail === null) {
            return error(404, "not_found");
          }
          // Platform data only, plus what Stripe says about the collection (no personal data).
          const billingCollection = await deps.checkout("platform", (sql) =>
            readCollectionState({ sql: sql as PlatformSql, port: deps.stripe }, detail.id),
          );
          const answer: OpsOrganisationDetailResponse = {
            id: detail.id,
            slug: detail.slug,
            name: detail.name,
            kind: detail.kind,
            region: detail.region,
            createdAt: detail.createdAt === null ? null : detail.createdAt.toISOString(),
            communities: detail.communities.map((community) => ({
              id: community.id,
              slug: community.slug,
              name: community.name,
              typeKey: community.typeKey,
              typeLabel: community.typeLabel,
              verticalPack: community.verticalPack,
              suspendedAt:
                community.suspendedAt === null ? null : community.suspendedAt.toISOString(),
              // The database check keeps it to the four reasons the contract lists.
              suspendedReason:
                community.suspendedReason as OpsOrganisationDetailResponse["communities"][number]["suspendedReason"],
            })),
            billingCollection,
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log("ops_organisation_get_failed");
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/community-types/list",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsCommunityTypesListBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const types = await deps.checkout("platform", (sql) => listCommunityTypes(sql));
          return jsonResponse(200, types);
        } catch {
          deps.log("ops_community_types_list_failed");
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/communities/create/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, createRule, opsCommunityCreateOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/communities/create",
      surface: "ops",
      billing: "exempt",
      // The order of the checks:
      //   1 Origin  2 session, role, permission  3 body, address format  4 passkey
      //   5 role read again  6 read the slugs (platform only)  7 operator event
      //   8 platform rows, then the community's modules, then (new organisation) how it pays
      //   9 the tenant audit row (existing organisation) or the first owner (new)
      // Steps 1 to 8 answer 503 when they fail. Step 9 answers 500 incomplete: the organisation and
      // community exist, and the same form sent again finishes the job.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, createRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsCommunityCreateBody);
        if (body === undefined) {
          return empty(400);
        }
        let ownerEmail: string | undefined;
        if (body.ownerEmail !== undefined) {
          const address = checkEmailFormat(body.ownerEmail);
          if (!address.ok) {
            return empty(400);
          }
          ownerEmail = address.email;
        }

        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            createRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }

          // A retry takes the ids the first attempt made, found by slug. Anything that does not
          // match is left to the platform write, which refuses it as slug_taken.
          stage = "lookup";
          const organisationSlug = "new" in body.organisation ? body.organisation.new.slug : null;
          const existingOrganisation =
            organisationSlug === null
              ? null
              : await deps.checkout("platform", (sql) =>
                  findOrganisationBySlug(sql, organisationSlug),
                );
          const existingCommunity = await deps.checkout("platform", (sql) =>
            findCommunityBySlug(sql, body.community.slug),
          );
          const organisationId =
            "existingId" in body.organisation
              ? body.organisation.existingId
              : (existingOrganisation?.id ?? newId());
          const communityId =
            existingCommunity !== null && existingCommunity.organisationId === organisationId
              ? existingCommunity.id
              : newId();

          stage = "event";
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "community_create",
            targetOrganisationId: organisationId,
            targetCommunityId: communityId,
            ticketReference: body.ticketReference,
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }

          stage = "platform";
          const resolved = await deps.checkout("platform", (sql) =>
            resolveOrCreateCommunity(sql, {
              organisation:
                "new" in body.organisation
                  ? {
                      new: {
                        id: organisationId,
                        name: body.organisation.new.name,
                        slug: body.organisation.new.slug,
                        several: body.organisation.new.several,
                      },
                    }
                  : { existingId: body.organisation.existingId },
              community: {
                id: communityId,
                name: body.community.name,
                slug: body.community.slug,
                typeKey: body.community.typeKey,
              },
            }),
          );
          if (!resolved.ok) {
            return error(RESOLVE_STATUS[resolved.error], resolved.error);
          }
          const scope = { orgId: resolved.organisationId, communityId: resolved.communityId };

          // The community gets every key its organisation is entitled to. This is a separate write,
          // because core/tenancy cannot call core/entitlements. It is idempotent and it also runs on
          // a resumed create, so a retry after a failure here completes it.
          stage = "allocate";
          await deps.checkout("platform", (sql) =>
            allocateNewCommunity(sql as unknown as Parameters<typeof allocateNewCommunity>[0], {
              organisationId: resolved.organisationId,
              communityId: resolved.communityId,
              now: deps.now(),
            }),
          );

          if ("new" in body.organisation) {
            // How the client pays. A separate write, because billing owns its table. It only
            // ever makes the record, so a resumed create keeps a mode changed since.
            stage = "billing";
            const billingMode = body.billingMode;
            if (billingMode === undefined) {
              // The contract refuses this shape, so it cannot happen. Fail closed.
              return empty(400);
            }
            const storedMode = await deps.checkout("platform", (sql) =>
              setInitialMode(sql as unknown as PlatformSql, resolved.organisationId, billingMode),
            );

            stage = "owner";
            if (ownerEmail === undefined) {
              // The contract refuses this shape, so it cannot happen. Fail closed.
              return empty(400);
            }
            // The identity and app handles are opened once here and handed in, so a credential
            // rotation retry of a checkout never re-runs the whole step.
            const outcome = await deps.checkout("identity", (identity) =>
              deps.appCheckout("app", (app) =>
                bootstrapFirstOwner(
                  { app, identity, kms: deps.kms, keyArn: deps.keyArn, now: deps.now },
                  { ...scope, email: ownerEmail },
                ),
              ),
            );
            // One answer for both (spec D7): the operator learns only that this address cannot
            // be used, not whether it has an account or why.
            if (outcome === "in_use" || outcome === "other_owner") {
              return error(409, "owner_unavailable");
            }
            const answer: OpsCommunityCreateResponse = {
              organisationId: resolved.organisationId,
              communityId: resolved.communityId,
              owner: "marked",
              billingMode: storedMode,
            };
            return jsonResponse(200, answer);
          }

          // An existing organisation: its owners see the addition in their own audit log (spec D6).
          // A resumed create writes the row again; a duplicate is accepted.
          stage = "audit";
          await deps.appCheckout("app", (app) =>
            withAppTransaction(app, scope, (tx) =>
              appendAuditEvent(tx, {
                actorKind: "support",
                actorId: operator.userId,
                action: "tenancy.community.added",
                purpose: "tenancy.community.added",
                targetIds: [resolved.communityId],
              }),
            ),
          );
          // The client is billed for one more community, and a new active community in a fully
          // suspended organisation ends the pause. The create is done either way: a failure is
          // logged, the answer says so and the organisation page shows the mismatch.
          const outcome = await reconcile(resolved.organisationId, recorded, "create");
          const answer: OpsCommunityCreateResponse = {
            organisationId: resolved.organisationId,
            communityId: resolved.communityId,
            owner: "none",
            ...(outcome === "failed" ? { billing: "failed" as const } : {}),
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log(`ops_community_create_failed:${stage}`);
          return stage === "owner" || stage === "audit"
            ? error(500, "incomplete")
            : error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/communities/lifecycle/options",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, lifecycleRule, opsCommunityLifecycleOptionsBody),
    },
    {
      method: "POST",
      pattern: "/v1/ops/communities/suspend",
      surface: "ops",
      billing: "exempt",
      // Suspend (spec D3). The order of the checks:
      //   1 Origin  2 session, role, permission  3 body  4 passkey  5 role read again
      //   6 read the community (404, or 409 already_suspended before anything is written)
      //   7 operator event  8 the change and its history row (one platform transaction)
      //   9 the organisation's own audit row. Step 9 failing does not undo step 8: the answer
      //   carries audit: "failed", and the operator event and history row are the record.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, lifecycleRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsCommunitySuspendBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            lifecycleRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }

          stage = "read";
          const state = await deps.checkout("platform", (sql) =>
            findCommunityLifecycle(sql, body.communityId),
          );
          if (state === null) {
            return error(404, "not_found");
          }
          if (state.suspended) {
            return error(409, "already_suspended");
          }

          stage = "event";
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "community_suspend",
            targetOrganisationId: state.organisationId,
            targetCommunityId: body.communityId,
            ticketReference: body.ticketReference,
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }

          stage = "platform";
          const result = await deps.checkout("platform", (sql) =>
            suspendCommunity(sql, {
              communityId: body.communityId,
              reason: body.reason,
              operatorUserId: operator.userId,
              now: deps.now(),
            }),
          );
          if (!result.ok) {
            // A lost race: the community was suspended after the read. The event stays.
            return error(LIFECYCLE_STATUS[result.error], result.error);
          }

          const audit = await writeLifecycleAudit(
            { orgId: result.organisationId, communityId: body.communityId },
            operator.userId,
            "tenancy.community.suspended",
          );
          // The reconcile runs after the commit and the audit row, never inside the suspension. It
          // may answer `resumed` when it corrects a stale pause; the suspend answer has no word for
          // that, so it reads as unchanged and the organisation page shows the state.
          const outcome = await reconcile(result.organisationId, recorded, "suspend");
          const answer: OpsCommunitySuspendResponse = {
            billing: outcome === "paused" || outcome === "failed" ? outcome : "unchanged",
            ...(audit ? {} : { audit: "failed" as const }),
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log(`ops_community_suspend_failed:${stage}`);
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/communities/unsuspend",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, lifecycleRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsCommunityUnsuspendBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            lifecycleRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }

          stage = "read";
          const state = await deps.checkout("platform", (sql) =>
            findCommunityLifecycle(sql, body.communityId),
          );
          if (state === null) {
            return error(404, "not_found");
          }
          if (!state.suspended) {
            return error(409, "not_suspended");
          }

          stage = "event";
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "community_unsuspend",
            targetOrganisationId: state.organisationId,
            targetCommunityId: body.communityId,
            ticketReference: body.ticketReference,
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }

          stage = "platform";
          const result = await deps.checkout("platform", (sql) =>
            unsuspendCommunity(sql, {
              communityId: body.communityId,
              operatorUserId: operator.userId,
              now: deps.now(),
            }),
          );
          if (!result.ok) {
            return error(LIFECYCLE_STATUS[result.error], result.error);
          }

          const audit = await writeLifecycleAudit(
            { orgId: result.organisationId, communityId: body.communityId },
            operator.userId,
            "tenancy.community.unsuspended",
          );
          const outcome = await reconcile(result.organisationId, recorded, "unsuspend");
          const answer: OpsCommunityUnsuspendResponse = {
            billing: outcome === "resumed" || outcome === "failed" ? outcome : "unchanged",
            ...(audit ? {} : { audit: "failed" as const }),
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log(`ops_community_unsuspend_failed:${stage}`);
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/organisations/billing/reconcile",
      surface: "ops",
      billing: "exempt",
      // Reconcile billing (spec "Billing reconcile"). The order of the checks:
      //   1 Origin  2 session, role, permission  3 body  4 passkey  5 role read again
      //   6 read the organisation (404 before anything is written)  7 operator event
      //   8 the reconcile. A Stripe failure answers 200 with billing "failed": the event stands
      //   and the button can be pressed again.
      handle: async (request) => {
        const operator = await requireOperator(guard, request, lifecycleRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOrganisationBillingReconcileBody);
        if (body === undefined) {
          return empty(400);
        }
        let stage = "passkey";
        try {
          const denied = await verifyAssertionAndRecheck(
            guard,
            operator,
            body.assertion,
            lifecycleRule,
            (next) => {
              stage = next;
            },
          );
          if (denied !== null) {
            return denied;
          }

          stage = "read";
          const detail = await deps.checkout("platform", (sql) =>
            getOrganisation(sql, body.organisationId),
          );
          if (detail === null) {
            return error(404, "not_found");
          }

          stage = "event";
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "billing_reconcile",
            targetOrganisationId: body.organisationId,
            ticketReference: body.ticketReference,
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }

          stage = "reconcile";
          const answer: OpsOrganisationBillingReconcileResponse = {
            billing: await reconcile(body.organisationId, recorded, "reconcile"),
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log(`ops_billing_reconcile_failed:${stage}`);
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/organisations/update",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, editRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsOrganisationUpdateBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "organisation_update",
            targetOrganisationId: body.organisationId,
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }
          const result = await deps.checkout("platform", (sql) =>
            updateOrganisation(sql, { organisationId: body.organisationId, name: body.name }),
          );
          return result.ok ? empty(204) : error(UPDATE_STATUS[result.error], result.error);
        } catch {
          deps.log("ops_organisation_update_failed");
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/communities/update",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, editRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsCommunityUpdateBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          // The event names the organisation too, so it is looked up first. A community that does
          // not exist has nothing to record.
          const organisationId = await deps.checkout("platform", (sql) =>
            findCommunityOrganisationId(sql, body.communityId),
          );
          if (organisationId === null) {
            return error(404, "not_found");
          }
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "community_update",
            targetOrganisationId: organisationId,
            targetCommunityId: body.communityId,
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }
          const result = await deps.checkout("platform", (sql) =>
            updateCommunity(sql, {
              communityId: body.communityId,
              ...(body.name === undefined ? {} : { name: body.name }),
              ...(body.typeKey === undefined ? {} : { typeKey: body.typeKey }),
              ...(body.verticalPack === undefined ? {} : { verticalPack: body.verticalPack }),
            }),
          );
          return result.ok ? empty(204) : error(UPDATE_STATUS[result.error], result.error);
        } catch {
          deps.log("ops_community_update_failed");
          return error(503, "unavailable");
        }
      },
    },
    {
      method: "POST",
      pattern: "/v1/ops/community-types/create",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, typesRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsCommunityTypeCreateBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          // No target and no ticket: the type key is not stored in the event.
          const recorded = await recordEvent({
            operatorUserId: operator.userId,
            action: "community_type_create",
          });
          if (recorded === null) {
            return error(503, "unavailable");
          }
          const result = await deps.checkout("platform", (sql) =>
            createCommunityType(sql, {
              key: body.key,
              label: body.label,
              defaultVerticalPack: body.defaultVerticalPack,
            }),
          );
          return result.ok ? empty(201) : error(TYPE_STATUS[result.error], result.error);
        } catch {
          deps.log("ops_community_type_create_failed");
          return error(503, "unavailable");
        }
      },
    },
  ];
}
