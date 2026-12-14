import { readAccount } from "@community-hub/billing";
import { isCatalogueKey } from "@community-hub/contracts/entitlements";
import {
  opsEntitlementsAddOnsSetBody,
  opsEntitlementsAllocateAllBody,
  opsEntitlementsAllocationSetBody,
  opsEntitlementsExceptionGrantBody,
  opsEntitlementsExceptionRevokeBody,
  opsEntitlementsGetBody,
  opsEntitlementsOptionsBody,
  opsEntitlementsPlanSetBody,
  type OpsEntitlementErrorCode,
  type OpsEntitlementsGetResponse,
  type OpsEntitlementsWriteResponse,
} from "@community-hub/contracts/ops";
import { appendAuditEvent, withAppTransaction } from "@community-hub/db";
import {
  allocateAll,
  assignPlan,
  EntitlementError,
  grantOverride,
  readOrganisationModules,
  revokeOverride,
  setAllocation,
  setOrganisationAddOns,
  type OrganisationModules,
} from "@community-hub/entitlements";
import {
  recordPlatformOperatorEvent,
  type PlatformOperatorAction,
  type startOperatorEnrolment,
} from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";

import type { Checkout } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { readJson } from "./ops-cookies.js";
import {
  empty,
  handlePasskeyOptions,
  jsonResponse,
  requireOperator,
  verifyAssertionAndRecheck,
  type OpsAssertion,
  type OpsGuardDeps,
  type OpsOperator,
  type OpsRule,
} from "./ops-guard.js";

type OpsSql = Parameters<typeof startOperatorEnrolment>[0];
type AppSql = Parameters<typeof withAppTransaction>[0];

export type OpsEntitlementDeps = {
  checkout: Checkout<OpsSql>;
  appCheckout: Checkout<AppSql>;
  now: () => Date;
  log: (message: string) => void;
};

export const ENTITLEMENTS_VIEW = "ops.entitlements.view";
export const ENTITLEMENTS_MANAGE = "ops.entitlements.manage";

const viewRule: OpsRule = { permission: ENTITLEMENTS_VIEW };
const manageRule: OpsRule = { permission: ENTITLEMENTS_MANAGE };

const TENANT_AUDIT = "entitlements.operator.changed";
const SYDNEY = "Australia/Sydney";
const DAY_MS = 86_400_000;
const MAX_YEARS_AHEAD = 3;

function error(status: number, code: OpsEntitlementErrorCode): Response {
  return jsonResponse(status, { error: code });
}

const WRITER_ERRORS: Partial<
  Record<EntitlementError["code"], { status: number; code: OpsEntitlementErrorCode }>
> = {
  not_found: { status: 404, code: "organisation_not_found" },
  not_entitled: { status: 422, code: "not_entitled" },
  unknown_add_on: { status: 422, code: "unknown_add_on" },
  invalid_key: { status: 422, code: "unknown_key" },
  invalid_expiry: { status: 422, code: "expiry_out_of_range" },
};

// ---- Dates in Australia/Sydney -------------------------------------------------------------------

function sydneyParts(at: Date): { ymd: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: SYDNEY,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return { ymd: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
}

function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + days * DAY_MS).toISOString().slice(0, 10);
}

function addYears(ymd: string, years: number): string {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y + years, m - 1, d)).toISOString().slice(0, 10);
}

function isRealDate(ymd: string): boolean {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.toISOString().slice(0, 10) === ymd;
}

/** The instant Sydney's calendar day `ymd` starts: the first moment its date reads `ymd` at hour 0. */
function startOfSydneyDay(ymd: string): Date {
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  for (const offsetHours of [11, 10]) {
    const guess = new Date(Date.UTC(y, m - 1, d) - offsetHours * 3_600_000);
    const parts = sydneyParts(guess);
    if (parts.ymd === ymd && parts.hour === 0) {
      return guess;
    }
  }
  return new Date(Date.UTC(y, m - 1, d) - 10 * 3_600_000);
}

/**
 * An exception holds through its last day. The date must be from tomorrow, in Sydney, to three years
 * from today. Returns the instant it ends (the start of the next day), or null when out of range.
 */
function exceptionEnd(expiresOn: string, now: Date): Date | null {
  if (!isRealDate(expiresOn)) {
    return null;
  }
  const today = sydneyParts(now).ymd;
  if (expiresOn < addDays(today, 1) || expiresOn > addYears(today, MAX_YEARS_AHEAD)) {
    return null;
  }
  return startOfSydneyDay(addDays(expiresOn, 1));
}

// ---- The routes ----------------------------------------------------------------------------------

type PlannedEvent = { action: PlatformOperatorAction; subjectKey?: string; communityId?: string };
type Planned = {
  events: PlannedEvent[];
  run: (sql: never) => Promise<string[]>;
  // What a writer's `not_found` means on this route, when it is not the organisation.
  notFound?: OpsEntitlementErrorCode;
};
type Prepared = Response | Planned;

// Every write follows the ops write order (ADR 0023 point 8): Origin, operator session and role,
// body, the operator's fresh passkey with the role read again, every read check (so a refused
// request leaves no event), then the operator event, then the platform change, then the tenant
// audit row for each community the change reached. The event is written BEFORE the change: when it
// cannot be written the answer is 503 and nothing else runs. The audit rows come last; when one
// fails the change and the event stand and the answer is 500 `incomplete`, and the same request
// sent again finishes the job because every writer is idempotent.
export function opsEntitlementRoutes(deps: OpsEntitlementDeps, guard: OpsGuardDeps): GateRoute[] {
  async function recordEvent(input: {
    operatorUserId: string;
    action: PlatformOperatorAction;
    targetOrganisationId: string;
    targetCommunityId?: string;
    subjectKey?: string;
    ticketReference: string;
  }): Promise<boolean> {
    try {
      await deps.checkout("identity", (sql) =>
        recordPlatformOperatorEvent(sql, {
          ...input,
          requestId: getRequestContext().requestId,
          now: deps.now(),
        }),
      );
      return true;
    } catch {
      deps.log(`ops_entitlements_event_failed:${input.action}`);
      return false;
    }
  }

  async function writeAudit(
    organisationId: string,
    communityId: string,
    operatorUserId: string,
  ): Promise<boolean> {
    try {
      await deps.appCheckout("app", (app) =>
        withAppTransaction(app, { orgId: organisationId, communityId }, (tx) =>
          appendAuditEvent(tx, {
            actorKind: "support",
            actorId: operatorUserId,
            action: TENANT_AUDIT,
            purpose: TENANT_AUDIT,
            targetIds: [communityId],
          }),
        ),
      );
      return true;
    } catch {
      deps.log("ops_entitlements_audit_failed");
      return false;
    }
  }

  async function write<
    B extends { organisationId: string; assertion: OpsAssertion; ticketReference: string },
  >(
    request: Request,
    schema: { safeParse(data: unknown): { success: true; data: B } | { success: false } },
    label: string,
    prepare: (body: B, modules: OrganisationModules) => Promise<Prepared>,
  ): Promise<Response> {
    const operator: OpsOperator | Response = await requireOperator(guard, request, manageRule);
    if (operator instanceof Response) {
      return operator;
    }
    const body = await readJson(request, schema);
    if (body === undefined) {
      return empty(400);
    }
    let stage = "passkey";
    try {
      const denied = await verifyAssertionAndRecheck(
        guard,
        operator,
        body.assertion,
        manageRule,
        (next) => {
          stage = next;
        },
      );
      if (denied !== null) {
        return denied;
      }

      stage = "read";
      const modules = await deps.checkout("platform", (sql) =>
        readOrganisationModules(sql as never, {
          organisationId: body.organisationId,
          now: deps.now(),
        }),
      );
      if (modules === null) {
        return error(404, "organisation_not_found");
      }
      const prepared = await prepare(body, modules);
      if (prepared instanceof Response) {
        return prepared;
      }

      stage = "event";
      // An operator event records an attempt, not a result. When the writer then refuses under the
      // organisation lock (a concurrent plan change took the key away), the event stays and the
      // answer is the refusal. No tenant audit row is written, because nothing changed.
      for (const planned of prepared.events) {
        const written = await recordEvent({
          operatorUserId: operator.userId,
          action: planned.action,
          targetOrganisationId: body.organisationId,
          ...(planned.communityId === undefined ? {} : { targetCommunityId: planned.communityId }),
          ...(planned.subjectKey === undefined ? {} : { subjectKey: planned.subjectKey }),
          ticketReference: body.ticketReference,
        });
        if (!written) {
          return error(503, "unavailable");
        }
      }

      stage = "platform";
      let affected: string[];
      try {
        affected = await deps.checkout("platform", (sql) => prepared.run(sql as never));
      } catch (caught) {
        const mapped =
          caught instanceof EntitlementError
            ? caught.code === "not_found" && prepared.notFound !== undefined
              ? { status: 404, code: prepared.notFound }
              : WRITER_ERRORS[caught.code]
            : undefined;
        if (mapped !== undefined) {
          return error(mapped.status, mapped.code);
        }
        throw caught;
      }

      stage = "audit";
      let complete = true;
      for (const communityId of affected) {
        if (!(await writeAudit(body.organisationId, communityId, operator.userId))) {
          complete = false;
        }
      }
      if (!complete) {
        return error(500, "incomplete");
      }
      const answer: OpsEntitlementsWriteResponse = { saved: true, communities: affected.length };
      return jsonResponse(200, answer);
    } catch {
      deps.log(`ops_entitlements_failed:${label}:${stage}`);
      return error(503, "unavailable");
    }
  }

  return [
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/organisations/get",
      surface: "ops",
      billing: "exempt",
      handle: async (request) => {
        const operator = await requireOperator(guard, request, viewRule);
        if (operator instanceof Response) {
          return operator;
        }
        const body = await readJson(request, opsEntitlementsGetBody);
        if (body === undefined) {
          return empty(400);
        }
        try {
          const found = await deps.checkout("platform", async (sql) => {
            const modules = await readOrganisationModules(sql as never, {
              organisationId: body.organisationId,
              now: deps.now(),
            });
            if (modules === null) {
              return null;
            }
            const account = await readAccount(sql as never, body.organisationId);
            return { modules, billingSetsPlan: account?.mode === "self_serve" };
          });
          if (found === null) {
            return error(404, "organisation_not_found");
          }
          const answer: OpsEntitlementsGetResponse = {
            organisationId: found.modules.organisationId,
            planKey: found.modules.planKey,
            billingSetsPlan: found.billingSetsPlan,
            plans: found.modules.plans,
            addOns: found.modules.addOns,
            exceptions: found.modules.exceptions.map((row) => ({
              key: row.key,
              expiresAt: row.expiresAt.toISOString(),
            })),
            entitledKeys: found.modules.entitledKeys,
            communities: found.modules.communities,
          };
          return jsonResponse(200, answer);
        } catch {
          deps.log("ops_entitlements_failed:get");
          return error(503, "unavailable");
        }
      },
    },
    ...["plan", "add-ons", "exceptions", "allocations"].map((group): GateRoute => ({
      method: "POST",
      pattern: `/v1/ops/entitlements/${group}/options`,
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        handlePasskeyOptions(guard, request, manageRule, opsEntitlementsOptionsBody),
    })),
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/plan/set",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsEntitlementsPlanSetBody, "plan_set", async (body, modules) => {
          // Stripe billing owns the plan of an organisation that pays through it. An invoiced
          // organisation, or one with no billing row, may have its plan set here.
          const account = await deps.checkout("platform", (sql) =>
            readAccount(sql as never, body.organisationId),
          );
          if (account?.mode === "self_serve") {
            return error(409, "plan_set_by_billing");
          }
          if (!modules.plans.some((plan) => plan.key === body.planKey)) {
            return error(422, "unknown_plan");
          }
          const now = deps.now();
          return {
            events: [{ action: "entitlements_plan_set", subjectKey: body.planKey }],
            run: (sql) =>
              assignPlan(sql, { organisationId: body.organisationId, planKey: body.planKey, now }),
          };
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/add-ons/set",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsEntitlementsAddOnsSetBody, "add_ons_set", async (body, modules) => {
          const wanted = [...new Set(body.addOnKeys)];
          const known = new Set(modules.addOns.map((addOn) => addOn.key));
          if (wanted.some((key) => !known.has(key))) {
            return error(422, "unknown_add_on");
          }
          const held = new Set(
            modules.addOns.filter((addOn) => addOn.on).map((addOn) => addOn.key),
          );
          const events: PlannedEvent[] = [
            ...wanted
              .filter((key) => !held.has(key))
              .map((key) => ({ action: "entitlements_add_on_add" as const, subjectKey: key })),
            ...[...held]
              .filter((key) => !wanted.includes(key))
              .map((key) => ({ action: "entitlements_add_on_remove" as const, subjectKey: key })),
          ];
          const now = deps.now();
          return {
            events,
            // Nothing changed: nothing is written, and nothing reaches a community.
            run: (sql) =>
              events.length === 0
                ? Promise.resolve([])
                : setOrganisationAddOns(sql, {
                    organisationId: body.organisationId,
                    addOnKeys: wanted,
                    now,
                  }),
          };
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/exceptions/grant",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsEntitlementsExceptionGrantBody, "exception_grant", async (body) => {
          if (!isCatalogueKey(body.entitlementKey)) {
            return error(422, "unknown_key");
          }
          const now = deps.now();
          const expiresAt = exceptionEnd(body.expiresOn, now);
          if (expiresAt === null) {
            return error(422, "expiry_out_of_range");
          }
          return {
            events: [{ action: "entitlements_exception_grant", subjectKey: body.entitlementKey }],
            run: (sql) =>
              grantOverride(sql, {
                organisationId: body.organisationId,
                key: body.entitlementKey,
                expiresAt,
                now,
              }),
          };
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/exceptions/revoke",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsEntitlementsExceptionRevokeBody, "exception_revoke", async (body) => {
          if (!isCatalogueKey(body.entitlementKey)) {
            return error(422, "unknown_key");
          }
          const now = deps.now();
          return {
            events: [{ action: "entitlements_exception_revoke", subjectKey: body.entitlementKey }],
            run: (sql) =>
              revokeOverride(sql, {
                organisationId: body.organisationId,
                entitlementKey: body.entitlementKey,
                now,
              }),
          };
        }),
    },
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/allocations/set",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(
          request,
          opsEntitlementsAllocationSetBody,
          "allocation_set",
          async (body, modules) => {
            // The community's ownership is checked before the key and before any event.
            if (!modules.communities.some((community) => community.id === body.communityId)) {
              return error(404, "community_not_found");
            }
            if (!isCatalogueKey(body.entitlementKey)) {
              return error(422, "unknown_key");
            }
            if (!modules.entitledKeys.includes(body.entitlementKey)) {
              return error(422, "not_entitled");
            }
            // A cell that already has the asked state changes nothing, so it leaves no event and
            // no audit row. The writer is idempotent for the race where the state moved since.
            const current = modules.communities.find(
              (community) => community.id === body.communityId,
            );
            if (current?.allocated.includes(body.entitlementKey) === body.allocated) {
              const unchanged: OpsEntitlementsWriteResponse = { saved: true, communities: 0 };
              return jsonResponse(200, unchanged);
            }
            const now = deps.now();
            return {
              notFound: "community_not_found" as const,
              events: [
                {
                  action: body.allocated
                    ? "entitlements_allocation_add"
                    : "entitlements_allocation_remove",
                  subjectKey: body.entitlementKey,
                  communityId: body.communityId,
                },
              ],
              run: (sql) =>
                setAllocation(sql, {
                  organisationId: body.organisationId,
                  communityId: body.communityId,
                  entitlementKey: body.entitlementKey,
                  allocated: body.allocated,
                  now,
                }),
            };
          },
        ),
    },
    {
      method: "POST",
      pattern: "/v1/ops/entitlements/allocations/all",
      surface: "ops",
      billing: "exempt",
      handle: (request) =>
        write(request, opsEntitlementsAllocateAllBody, "allocate_all", (body) => {
          const now = deps.now();
          return Promise.resolve({
            events: [{ action: "entitlements_allocate_all" as const }],
            run: (sql: never) => allocateAll(sql, { organisationId: body.organisationId, now }),
          });
        }),
    },
  ];
}
