import {
  mobileHomeGetBody,
  mobileHomeSaveBody,
  mobilePostCreateBody,
  mobilePostDeleteBody,
  mobilePostUpdateBody,
  mobilePostsListBody,
  type MobileHomeFieldErrors,
  type MobileHomeGetResponse,
  type MobileHomeSaveResponse,
  type MobileNavItem,
  type MobilePost,
  type MobilePostsListResponse,
  type MobileTile,
} from "@community-hub/contracts/mobile-home";
import { withAppTransaction } from "@community-hub/db";
import { FilesError, type FilesService } from "@community-hub/files";
import { readSession } from "@community-hub/identity";
import { getRequestContext } from "@community-hub/kernel";
import {
  MobileHomeError,
  createMobileHomeService,
  defaultNavigation,
  defaultTiles,
  type AdminHome,
  type HomeRecord,
  type MobileHomeService,
  type PostRecord,
  type WriteHooks,
} from "@community-hub/mobile-home";
import { findCommunityBySlug } from "@community-hub/tenancy";

import { guardWrite } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { checkEntitlement } from "./entitlement-guard.js";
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

type HomeSql = Parameters<typeof readSession>[0];

const DENIED = "mobile_home.permission.denied";
const SAVED = "mobile_home.settings.saved";
const POST_CREATED = "mobile_home.post.created";
const POST_UPDATED = "mobile_home.post.updated";
const POST_DELETED = "mobile_home.post.deleted";
const MANAGE = "settings.manage";
const ENTITLEMENT = "mobile.listing";
const BASE = "/v1/mobile-home";

type Scope = { orgId: string; communityId: string };

/** What the routes need from a request's database connection. Built per request. */
export type MobileHomePorts = {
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

export type MobileHomeRouteDeps = {
  checkout: Checkout<HomeSql>;
  kms: Parameters<typeof readSession>[1];
  keyArn: string;
  now: () => Date;
  apiHostname: string;
  /** The CDN base address of the public bucket, for the pictures' addresses. */
  publicBaseUrl: string;
  log: (message: string, fields?: Record<string, unknown>) => void;
  guardLog: (message: string, fields: BillingLogFields) => void;
  /** A failed best-effort step: the step and the error class only. */
  housekeepingLog: (fields: { step: "drain" | "cleanup"; errorClass: string }) => void;
  /** Unset when the files variables are unset: the routes then answer 503. */
  ports?: ((sql: HomeSql) => MobileHomePorts) | undefined;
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

const PICTURE_REFUSED = "Choose a PNG, JPEG or WebP image of up to 2 MB.";

function addressOf(base: string, key: string | null): string | null {
  return key === null ? null : `${base.replace(/\/+$/, "")}/${key}`;
}

export function toGetResponse(admin: AdminHome, publicBaseUrl: string): MobileHomeGetResponse {
  const { home, forms, contact } = admin;
  return {
    ...toSaveResponse(home, publicBaseUrl),
    fallbackLogoUrl: addressOf(publicBaseUrl, contact.logoPublicKey),
    forms: forms.map((form) => ({ id: form.id, slug: form.slug, title: form.title })),
    contact: {
      physicalAddress: contact.physicalAddress,
      phone: contact.phone,
      emergencyPhone: contact.emergencyPhone,
      email: contact.generalEmail,
    },
  };
}

export function toSaveResponse(
  home: HomeRecord | null,
  publicBaseUrl: string,
): MobileHomeSaveResponse {
  return {
    version: home?.version ?? null,
    logoFileId: home?.logoFileId ?? null,
    logoUrl: addressOf(publicBaseUrl, home?.logoPublicKey ?? null),
    fallbackLogoUrl: null,
    welcome: {
      show: home?.welcomeShow ?? true,
      style: home?.welcomeStyle ?? "text",
      title: home?.welcomeTitle ?? "",
      description: home?.welcomeDescription ?? "",
      showTag: home?.welcomeShowTag ?? true,
      pictureFileId: home?.welcomePictureFileId ?? null,
      pictureUrl: addressOf(publicBaseUrl, home?.welcomePicturePublicKey ?? null),
    },
    tiles: home === null ? defaultTiles() : (home.tiles as MobileTile[]),
    navigation: home === null ? defaultNavigation() : (home.navigation as MobileNavItem[]),
  };
}

export function toPost(record: PostRecord, publicBaseUrl: string): MobilePost {
  return {
    id: record.id,
    title: record.title,
    text: record.text,
    pictureFileId: record.pictureFileId,
    pictureUrl: addressOf(publicBaseUrl, record.picturePublicKey),
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

export function mobileHomeRoutes(deps: MobileHomeRouteDeps): GateRoute[] {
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
    // The permission comes first, so a caller without it gets the same answer whatever the
    // community's plan. Only a permitted caller is told the plan lacks the app.
    const allowed = await deps.checkout("app", (sql) =>
      withAppTransaction(sql, scope, async (tx) => {
        const held = await holds(tx, caller, MANAGE);
        if (!held) {
          await auditDenied(tx, caller, scope, { action: DENIED, purpose: DENIED });
        }
        return held;
      }),
    );
    if (!allowed) {
      return refusal(caller);
    }
    const guardDeps = { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog };
    if (!(await checkEntitlement(guardDeps, scope, ENTITLEMENT))) {
      return failure(403, "entitlement_missing");
    }
    const blockedBilling = await guardWrite(
      guardDeps,
      scope,
      caller.userId,
      context,
      caller.kind === "support" ? { always: true } : {},
    );
    return blockedBilling ?? scope;
  }

  /** The shared shape of every route: guards, the permission check (a denial is audited), the work. */
  async function handle<T extends { communitySlug: string }>(
    request: Request,
    context: RouteContext,
    schema: { safeParse(data: unknown): { success: true; data: T } | { success: false } },
    work: (input: {
      body: T;
      caller: Caller;
      scope: Scope;
      sql: HomeSql;
      ports: MobileHomePorts;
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
      const response = await deps.checkout("app", (sql) =>
        work({ body: parsed.data, caller, scope, sql, ports: build(sql) }),
      );
      return finish(request, response);
    } catch (error) {
      return finish(request, mapError(error));
    }
  }

  function fieldErrors(
    error: MobileHomeFieldErrors["error"],
    fields: Readonly<Record<string, string>>,
  ): Response {
    const body: MobileHomeFieldErrors = { error, fields: { ...fields } };
    return Response.json(body, { status: 400 });
  }

  function mapError(error: unknown): Response {
    if (error instanceof MobileHomeError) {
      switch (error.code) {
        case "version_conflict":
          return failure(409, "version_conflict");
        case "too_many_posts":
          return failure(409, "too_many_posts");
        case "not_found":
          return empty(404);
        case "form_not_found":
          return fieldErrors("form_not_found", error.fields);
        case "invalid_fields":
          return fieldErrors(
            error.refusal === "picture_required" || error.refusal === "contact_title_required"
              ? error.refusal
              : "validation_failed",
            error.fields,
          );
        default:
          return empty(400);
      }
    }
    if (error instanceof FilesError) {
      if (error.code === "forbidden") {
        return empty(403);
      }
      if (error.code === "store_failed") {
        return failure(502, "files_failed");
      }
      return fieldErrors("validation_failed", { picture: PICTURE_REFUSED });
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

  function serviceFor(sql: HomeSql, ports: MobileHomePorts): MobileHomeService {
    return createMobileHomeService({
      sql: sql as never,
      files: ports.files,
      now: deps.now,
      log: (event) => {
        deps.housekeepingLog({ step: "cleanup", errorClass: event.errorClass });
      },
    });
  }

  /** The audit row of a write: the community's or the post's id only, never a value. */
  function hooksFor(caller: Caller, pattern: string, scope: Scope, action: string): WriteHooks {
    return {
      onCommitting: async (tx, result) => {
        await auditWrite(tx, caller, pattern, scope.communityId, {
          action,
          purpose: action,
          targetIds: result.targetIds,
        });
      },
    };
  }

  const getOne = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, mobileHomeGetBody, async ({ scope, sql, ports }) => {
      await bestEffort("drain", () => ports.files.drainRemovals(scope));
      const admin = await serviceFor(sql, ports).readAdmin(scope);
      return Response.json(toGetResponse(admin, deps.publicBaseUrl));
    });

  const save = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, mobileHomeSaveBody, async ({ body, caller, scope, sql, ports }) => {
      const svc = serviceFor(sql, ports);
      const hooks = hooksFor(caller, `${BASE}/save`, scope, SAVED);
      const common = { expectedVersion: body.version, actorUserId: caller.userId };
      let record: HomeRecord;
      if (body.tab === "latest") {
        record = await svc.saveLatest(
          scope,
          { ...common, latest: { logoFileId: body.logoFileId, welcome: body.welcome } },
          hooks,
        );
      } else if (body.tab === "screens") {
        record = await svc.saveScreens(scope, { ...common, tiles: body.tiles }, hooks);
      } else {
        record = await svc.saveNavigation(scope, { ...common, navigation: body.navigation }, hooks);
      }
      const response: MobileHomeSaveResponse = toSaveResponse(record, deps.publicBaseUrl);
      return Response.json(response);
    });

  const listPosts = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, mobilePostsListBody, async ({ scope, sql, ports }) => {
      const records = await serviceFor(sql, ports).listPosts(scope);
      const body: MobilePostsListResponse = {
        posts: records.map((record) => toPost(record, deps.publicBaseUrl)),
      };
      return Response.json(body);
    });

  const createPost = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, mobilePostCreateBody, async ({ body, caller, scope, sql, ports }) => {
      const record = await serviceFor(sql, ports).createPost(
        scope,
        {
          actorUserId: caller.userId,
          title: body.title,
          text: body.text,
          pictureFileId: body.pictureFileId,
        },
        hooksFor(caller, `${BASE}/posts/create`, scope, POST_CREATED),
      );
      return Response.json(toPost(record, deps.publicBaseUrl));
    });

  const updatePost = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, mobilePostUpdateBody, async ({ body, caller, scope, sql, ports }) => {
      const record = await serviceFor(sql, ports).updatePost(
        scope,
        { id: body.id, title: body.title, text: body.text, pictureFileId: body.pictureFileId },
        hooksFor(caller, `${BASE}/posts/update`, scope, POST_UPDATED),
      );
      return Response.json(toPost(record, deps.publicBaseUrl));
    });

  const deletePost = (request: Request, context: RouteContext): Promise<Response> =>
    handle(request, context, mobilePostDeleteBody, async ({ body, caller, scope, sql, ports }) => {
      await serviceFor(sql, ports).deletePost(
        scope,
        body.id,
        hooksFor(caller, `${BASE}/posts/delete`, scope, POST_DELETED),
      );
      return empty(204);
    });

  return [
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: getOne },
    { method: "POST", pattern: `${BASE}/save`, surface: "tenant", billing: "write", handle: save },
    {
      method: "POST",
      pattern: `${BASE}/posts/list`,
      surface: "tenant",
      billing: "read",
      handle: listPosts,
    },
    {
      method: "POST",
      pattern: `${BASE}/posts/create`,
      surface: "tenant",
      billing: "write",
      handle: createPost,
    },
    {
      method: "POST",
      pattern: `${BASE}/posts/update`,
      surface: "tenant",
      billing: "write",
      handle: updatePost,
    },
    {
      method: "POST",
      pattern: `${BASE}/posts/delete`,
      surface: "tenant",
      billing: "write",
      handle: deletePost,
    },
  ];
}
