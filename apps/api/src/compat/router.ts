import { getRequestContext } from "@community-hub/kernel";
import { findCommunityBySlug } from "@community-hub/tenancy";

import type { Checkout } from "../checkout.js";
import { isCommunityHost, presentedHostname, type GateRoute } from "../gate.js";
import { CLIENT_IP_HEADER, jsonAnswer } from "../public-submit-kit.js";

// The mobile compatibility router (ADR 0041, spec 2026-12-17-mobile-compat-router). The installed
// Parish Hub app calls Laravel's paths on `{slug}.<zone>`, with the community in the host and
// Laravel's shapes in the answer. This file is the thin layer every legacy route shares: the slug
// to community step, the legacy body and answers, the two path versions, and the one request line.
// It adds no rule of its own. The mapped handlers run their own target checks, so the router never
// calls `resolvePublicTarget` itself.

type PlatformSql = Parameters<typeof findCommunityBySlug>[0];

export const NOT_AVAILABLE_MESSAGE = "This parish is not available in the app.";
export const TOO_MANY_MESSAGE = "Too many requests. Please try again shortly.";
export const UNAVAILABLE_MESSAGE = "The service is unavailable. Please try again.";

export type CompatDeps = {
  readonly checkout: Checkout<unknown>;
  /** `COMMUNITY_HOST_ZONE`. Without it no host is a community host and every call is refused. */
  readonly communityHostZone: string | undefined;
  /** The one request line: the route pattern, the status and the request id. */
  readonly log: (message: string, fields?: Record<string, unknown>) => void;
};

export type CompatContext = {
  readonly request: Request;
  readonly community: { readonly id: string; readonly slug: string };
  /** The values of the pattern's `{name}` segments. A card key or a form slug, never personal data. */
  readonly params: Readonly<Record<string, string>>;
  /** The client address the gateway wrote, or nothing. */
  readonly address: string | undefined;
};

export type CompatSpec = {
  readonly method: "GET" | "POST" | "DELETE";
  /** The path after `/api`, such as `/mobile/auth/send-otp` or `/forms/{slug}/submit`. */
  readonly path: string;
  /** A POST body limit above the 4,096 default, up to the forms limit. */
  readonly bodyMaxBytes?: number;
  readonly run: (context: CompatContext) => Promise<Response>;
};

// ---- Legacy answers --------------------------------------------------------------------------

/** A legacy answer: JSON, `no-store` unless a read says otherwise. */
export function legacyJson(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return jsonAnswer(status, body, headers);
}

export function legacyError(status: number, message: string): Response {
  return jsonAnswer(status, { success: false, message });
}

/** The one answer for every refusal about the community: unknown, suspended, unentitled. */
export function notAvailable(): Response {
  return legacyError(404, NOT_AVAILABLE_MESSAGE);
}

export function tooMany(): Response {
  return jsonAnswer(429, { success: false, message: TOO_MANY_MESSAGE }, { "retry-after": "60" });
}

export function serviceUnavailable(): Response {
  return legacyError(503, UNAVAILABLE_MESSAGE);
}

/** What a mapped handler's refusal looks like to the app. */
export function refusalAnswer(kind: "not_available" | "rate_limited" | "unavailable"): Response {
  if (kind === "not_available") {
    return notAvailable();
  }
  return kind === "rate_limited" ? tooMany() : serviceUnavailable();
}

/**
 * The legacy body: JSON, with no content-type demand (Laravel read the body either way). Anything
 * that does not parse, or that is not an object, is `undefined`: the caller answers its 422.
 */
export async function readLegacyBody(
  request: Request,
): Promise<Record<string, unknown> | undefined> {
  try {
    const text = await request.text();
    if (text.trim() === "") {
      return undefined;
    }
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

// ---- Routes ----------------------------------------------------------------------------------

/** Every pattern the router serves, so a caller can tell a legacy path from any other. */
export function legacyPatterns(path: string): readonly [string, string] {
  return [`/api${path}`, `/api/v1${path}`];
}

function paramsOf(pattern: string, pathname: string): Record<string, string> {
  const want = pattern.split("/");
  const have = pathname.split("/");
  const out: Record<string, string> = {};
  want.forEach((part, index) => {
    if (part.startsWith("{") && part.endsWith("}")) {
      out[part.slice(1, -1)] = have[index] ?? "";
    }
  });
  return out;
}

/** The community's slug from a community host, or nothing. The gate has already checked the class. */
function slugOf(request: Request, zone: string | undefined): string | undefined {
  const host = presentedHostname(request);
  if (host === undefined || zone === undefined || !isCommunityHost(host, zone)) {
    return undefined;
  }
  return host.slice(0, host.length - zone.length - 1);
}

/**
 * Builds the routes for a set of specs: each in its unversioned and `/api/v1` form, each marked
 * `compat`. The community comes from the host only, through the tenancy reader. A call the router
 * cannot place answers the same 404 as any other refusal about the community.
 */
export function compatRoutes(deps: CompatDeps, specs: readonly CompatSpec[]): GateRoute[] {
  const routes: GateRoute[] = [];
  for (const spec of specs) {
    for (const pattern of legacyPatterns(spec.path)) {
      const handle: GateRoute["handle"] = async (request) => {
        let response: Response;
        try {
          response = await place(request, pattern, spec);
        } catch {
          response = serviceUnavailable();
        }
        // The pattern, never the path, the host or a value.
        deps.log("request", {
          path: pattern,
          status: response.status,
          requestId: getRequestContext().requestId,
        });
        return response;
      };
      routes.push({
        method: spec.method,
        pattern,
        surface: "tenant",
        billing: "exempt",
        compat: true,
        ...(spec.bodyMaxBytes === undefined ? {} : { bodyMaxBytes: spec.bodyMaxBytes }),
        handle,
      });
    }
  }
  return routes;

  async function place(request: Request, pattern: string, spec: CompatSpec): Promise<Response> {
    const slug = slugOf(request, deps.communityHostZone);
    if (slug === undefined) {
      await request.body?.cancel().catch(() => undefined);
      return notAvailable();
    }
    const community = await deps.checkout("platform", (sql) =>
      findCommunityBySlug(sql as PlatformSql, slug),
    );
    if (community === null) {
      await request.body?.cancel().catch(() => undefined);
      return notAvailable();
    }
    return spec.run({
      request,
      community: { id: community.id, slug: community.slug },
      params: paramsOf(pattern, new URL(request.url).pathname),
      address: request.headers.get(CLIENT_IP_HEADER)?.trim(),
    });
  }
}
