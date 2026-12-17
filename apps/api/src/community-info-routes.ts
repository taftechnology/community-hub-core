import {
  communityInfoGetBody,
  communityInfoSaveBody,
  type CommunityInfoFieldErrors,
  type CommunityInfoGetResponse,
  type CommunityInfoProfile,
  type CommunityInfoSaveResponse,
} from "@community-hub/contracts/community-info";
import {
  CommunityInfoError,
  getProfile,
  saveProfile,
  validateProfile,
  type ProfileRecord,
} from "@community-hub/community-info";
import { withAppTransaction } from "@community-hub/db";
import { FilesError, type FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug, findOrganisationCommunity } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import type { GateRoute, RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { empty } from "./people-routes.js";
import {
  auditDenied,
  auditWrite,
  callerOf,
  holds,
  refusal,
  supportInScope,
  type Caller,
} from "./support-actor.js";

type InfoSql = Parameters<typeof readSession>[0];

const DENIED = "community_info.permission.denied";
const SAVED = "community_info.profile.saved";
const MANAGE = "settings.manage";
const LOGO_PURPOSE = "community_logo";
const BASE = "/v1/community-info";

type Scope = { orgId: string; communityId: string };

/** What the routes need from a request's database connection. Built per request. */
export type CommunityInfoPorts = {
  files: Pick<
    FilesService,
    | "prepareAttach"
    | "claimForAttach"
    | "publishCopy"
    | "confirmPublicCopy"
    | "deletePublicCopy"
    | "queueRemoval"
    | "discard"
    | "drainRemovals"
  >;
};

export type CommunityInfoRouteDeps = {
  checkout: Checkout<InfoSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  /** The CDN base address of the public bucket, for the logo's address. */
  publicBaseUrl: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** A failed best-effort step: the step and the error class only. */
  housekeepingLog: (fields: { step: "drain" | "cleanup"; errorClass: string }) => void;
  /** Unset when the files variables are unset: the routes then answer 503. */
  ports?: ((sql: InfoSql) => CommunityInfoPorts) | undefined;
};

function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  return raw === null || raw === "" ? undefined : raw.toLowerCase();
}

function jsonMediaType(request: Request): boolean {
  const raw = request.headers.get("content-type");
  return raw !== null && raw.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function failure(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

const LOGO_REFUSED = "Choose a PNG, JPEG or WebP image of up to 2 MB.";

export function toProfile(record: ProfileRecord, publicBaseUrl: string): CommunityInfoProfile {
  const base = publicBaseUrl.replace(/\/+$/, "");
  return {
    siteTitle: record.siteTitle,
    siteDescription: record.siteDescription,
    denomination: record.denomination,
    missionStatement: record.missionStatement,
    description: record.description,
    physicalAddress: record.physicalAddress,
    mailingAddress: record.mailingAddress,
    phone: record.phone,
    emergencyPhone: record.emergencyPhone,
    fax: record.fax,
    generalEmail: record.generalEmail,
    website: record.website,
    timeZone: record.timeZone,
    logoFileId: record.logoFileId,
    logoUrl: record.logoPublicKey === null ? null : `${base}/${record.logoPublicKey}`,
    version: record.version,
    updatedAt: record.updatedAt.toISOString(),
  };
}

export function communityInfoRoutes(deps: CommunityInfoRouteDeps): GateRoute[] {
  function finish(request: Request, response: Response): Response {
    deps.log("request", {
      path: new URL(request.url).pathname,
      status: response.status,
      requestId: getRequestContext().requestId,
    });
    return response;
  }

  async function communityScope(
    slug: string,
    context: RouteContext,
    caller: Caller,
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
    const blockedBilling = await guardWrite(
      guardDeps,
      scope,
      caller.userId,
      context,
      caller.kind === "support" ? { always: true } : {},
    );
    return blockedBilling ?? scope;
  }

  /** The shared shape of both routes: guards, the permission check (a denial is audited), the work. */
  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    work: (input: {
      body: T;
      caller: Caller;
      scope: Scope;
      sql: InfoSql;
      ports: CommunityInfoPorts;
    }) => Promise<Response>,
  ): Promise<Response> {
    if (presentedHostname(request) !== deps.apiHostname.toLowerCase()) {
      return finish(request, empty(404));
    }
    const build = deps.ports;
    if (build === undefined) {
      return finish(request, failure(503, "files_unavailable"));
    }
    if (!jsonMediaType(request)) {
      return finish(request, empty(415));
    }
    let raw: unknown;
    try {
      raw = await request.json();
    } catch {
      return finish(request, empty(400));
    }
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return finish(request, empty(400));
    }
    const caller = await callerOf(deps, request, context.pattern);
    if (caller === null) {
      return finish(request, empty(401));
    }
    const scope = await communityScope(parsed.data.communitySlug, context, caller);
    if (scope === null) {
      return finish(request, empty(403));
    }
    if (scope instanceof Response) {
      return finish(request, scope);
    }
    try {
      const response = await deps.checkout("app", async (sql) => {
        const allowed = await withAppTransaction(sql, scope, async (tx) => {
          const held = await holds(tx, caller, MANAGE);
          if (!held) {
            await auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED });
          }
          return held;
        });
        if (!allowed) {
          return refusal(caller);
        }
        return work({ body: parsed.data, caller, scope, sql, ports: build(sql) });
      });
      return finish(request, response);
    } catch (error) {
      return finish(request, mapError(error));
    }
  }

  function mapError(error: unknown): Response {
    if (error instanceof CommunityInfoError) {
      if (error.code === "version_conflict") {
        return failure(409, "version_conflict");
      }
      if (error.code === "invalid_fields") {
        const body: CommunityInfoFieldErrors = {
          error: "invalid",
          fields: error.fields as CommunityInfoFieldErrors["fields"],
        };
        return Response.json(body, { status: 400 });
      }
      return empty(400);
    }
    if (error instanceof FilesError) {
      if (error.code === "forbidden") {
        return empty(403);
      }
      if (error.code === "store_failed") {
        return failure(502, "files_failed");
      }
      const body: CommunityInfoFieldErrors = { error: "invalid", fields: { logo: LOGO_REFUSED } };
      return Response.json(body, { status: 400 });
    }
    return empty(500);
  }

  async function bestEffort(step: "drain" | "cleanup", run: () => Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      try {
        deps.housekeepingLog({ step, errorClass: errorClass(error) });
      } catch {
        // Logging never breaks a request.
      }
    }
  }

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, communityInfoGetBody, async ({ scope, sql, ports }) => {
      await bestEffort("drain", () => ports.files.drainRemovals(scope));
      const record = await withAppTransaction(sql, scope, (tx) => getProfile(tx, scope));
      const named = await deps.checkout("platform", (platform) =>
        findOrganisationCommunity(platform, {
          organisationId: scope.orgId,
          communityId: scope.communityId,
        }),
      );
      const body: CommunityInfoGetResponse = {
        profile: record === null ? null : toProfile(record, deps.publicBaseUrl),
        opsName: named?.name ?? null,
      };
      return Response.json(body);
    });

  const save = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, communityInfoSaveBody, async ({ body, caller, scope, sql, ports }) => {
      const checked = validateProfile({
        siteTitle: body.siteTitle,
        siteDescription: body.siteDescription,
        denomination: body.denomination,
        missionStatement: body.missionStatement,
        description: body.description,
        physicalAddress: body.physicalAddress,
        mailingAddress: body.mailingAddress,
        phone: body.phone,
        emergencyPhone: body.emergencyPhone,
        fax: body.fax,
        generalEmail: body.generalEmail,
        website: body.website,
        timeZone: body.timeZone,
      });
      if (!checked.ok) {
        throw new CommunityInfoError("invalid_fields", checked.errors);
      }

      const current = await withAppTransaction(sql, scope, (tx) => getProfile(tx, scope));
      const logoChanged = body.logoFileId !== (current?.logoFileId ?? null);

      // Object-store work runs before the transaction, which holds database work only.
      let newKey: string | null = null;
      if (logoChanged && body.logoFileId !== null) {
        await ports.files.prepareAttach(scope, body.logoFileId, LOGO_PURPOSE);
        newKey = await ports.files.publishCopy(scope, body.logoFileId);
      }
      const logoFileId = body.logoFileId;
      const logoPublicKey = logoChanged ? newKey : (current?.logoPublicKey ?? null);

      let saved;
      try {
        saved = await withAppTransaction(sql, scope, async (tx) => {
          const result = await saveProfile(tx, scope, {
            profile: checked.value,
            expectedVersion: body.version,
            logoFileId,
            logoPublicKey,
            actorUserId: caller.userId,
            now: deps.now(),
          });
          if (logoChanged) {
            if (logoFileId !== null && newKey !== null) {
              await ports.files.claimForAttach(tx, scope, logoFileId, LOGO_PURPOSE);
              await ports.files.confirmPublicCopy(tx, scope, newKey);
            }
            if (result.previousLogoFileId !== null) {
              await ports.files.discard(tx, scope, result.previousLogoFileId);
            }
            if (result.previousLogoPublicKey !== null) {
              await ports.files.queueRemoval(tx, scope, result.previousLogoPublicKey);
            }
          }
          // The community's ID only: no field value reaches the audit log.
          await auditWrite(tx, caller, "/v1/community-info/save", scope.communityId, {
            action: SAVED,
            purpose: SAVED,
            targetIds: [scope.communityId],
          });
          return result;
        });
      } catch (error) {
        const copy = newKey;
        if (copy !== null) {
          await bestEffort("cleanup", () => ports.files.deletePublicCopy(copy));
        }
        throw error;
      }
      if (logoChanged) {
        await bestEffort("drain", () => ports.files.drainRemovals(scope));
      }
      const response: CommunityInfoSaveResponse = toProfile(saved.record, deps.publicBaseUrl);
      return Response.json(response);
    });

  return [
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: getOne },
    { method: "POST", pattern: `${BASE}/save`, surface: "tenant", billing: "write", handle: save },
  ];
}
