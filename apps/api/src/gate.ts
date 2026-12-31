import { createRequestHandler, type RequestLogFields } from "@community-hub/kernel";
import { isSlug } from "@community-hub/tenancy";

// The ops route for a support answer of up to 5,000 characters.
export const OPS_SUPPORT_ANSWER = "/v1/ops/support/requests/answer";
// The three that carry part of a website template: its cover, or one piece of its zip.
export const OPS_WEBSITE_TEMPLATE_START = "/v1/ops/website-templates/start";
export const OPS_WEBSITE_TEMPLATE_PIECE = "/v1/ops/website-templates/piece";
export const OPS_WEBSITE_TEMPLATE_UPDATE = "/v1/ops/website-templates/update";

export type Surface = "ops" | "tenant" | "all";
export type BillingMarking = "write" | "read" | "exempt";

export type RouteContext = {
  readonly billing: BillingMarking;
  readonly pattern: string;
};

export type GateRoute = {
  method: string;
  pattern: string;
  surface: Surface;
  billing: BillingMarking;
  handle: (request: Request, context: RouteContext) => Response | Promise<Response>;
  largeBody?:
    | "webhooks"
    | "content"
    | "bulletin"
    | "support"
    | "notice"
    | "event"
    | "giving"
    | "forms"
    | "broadcast"
    | "pastoral-note"
    | "website-template";
  static?: true;
  // Served on the API hostname only: the gate refuses it on the auth, webhooks and ops hostnames.
  // Only the App Registry's three public directory reads, the four member routes and the three
  // website reads carry it
  // (`assertRoutes`).
  apiOnly?: true;
  // A legacy path of the mobile compatibility router (ADR 0041). Served on a community host only,
  // never on the four regional hostnames. It may carry single-segment `{name}` parameters, which no
  // other route may.
  compat?: true;
  // Served on the directory host (the apex) only: every other host class refuses it. A fixed GET
  // path, with no other host flag (`assertRoutes`).
  directoryOnly?: true;
  // The POST body limit of a compat route, in bytes. Without it a POST gets the 4,096 byte default.
  bodyMaxBytes?: number;
};

/** The largest body a compat route may ask for: the public form submission's limit. */
export const COMPAT_BODY_MAX_BYTES_CEILING = 65_536;

// The App Registry's public directory (spec 2026-12-16-app-registry). Fixed GET paths with no
// community in them; the legacy one is the path the installed Parish Hub app already calls.
export const APP_DIRECTORY_INFO = "/v1/apps/info";
export const APP_DIRECTORY_COMMUNITIES = "/v1/apps/communities";
export const APP_DIRECTORY_LEGACY = "/api/v1/communities";
const APP_DIRECTORY_PATHS: ReadonlySet<string> = new Set([
  APP_DIRECTORY_INFO,
  APP_DIRECTORY_COMMUNITIES,
  APP_DIRECTORY_LEGACY,
]);

// What Jellycube reads for a parish's website (spec 2026-12-30-public-content-api): signed GET
// requests on the API hostname only. The community is in the signed headers, never in the path. No
// other path under /jellycube is served.
const WEBSITE_ROOT = "/jellycube";
export const WEBSITE_PATHS = [
  "/jellycube/collections",
  "/jellycube/collections/{key}/items",
  "/jellycube/collections/{key}/items/{slug}",
] as const;
const WEBSITE_PATH_SET: ReadonlySet<string> = new Set(WEBSITE_PATHS);

// The public form routes and the public event RSVP. A browser on a parish website calls them across
// origins, so they are the only paths whose preflight the gate answers with CORS headers.
export const PUBLIC_FORMS_SCHEMA = "/v1/public/forms/schema";
export const PUBLIC_FORMS_SUBMIT = "/v1/public/forms/submissions";
export const PUBLIC_FORMS_UPLOAD = "/v1/public/forms/uploads";
export const PUBLIC_EVENT_RSVP = "/v1/public/events/rsvps";
export const PUBLIC_NEWSLETTER_SIGN_UP = "/v1/public/newsletter/sign-ups";

// Joining a parish on its website (spec 2026-12-27-membership): the plans, the join and the return
// page's read. Only the join is a POST from a browser page.
export const PUBLIC_MEMBERSHIPS_PLANS = "/v1/public/memberships/plans";
export const PUBLIC_MEMBERSHIPS_JOIN = "/v1/public/memberships/join";
export const PUBLIC_MEMBERSHIPS_JOIN_READ = "/v1/public/memberships/join/{session_id}";
// Buying from the parish shop on the parish's website (spec 2026-12-28-commerce), with no session.
export const PUBLIC_SHOP_PRODUCTS = "/v1/public/shop/products";
export const PUBLIC_SHOP_PRODUCT = "/v1/public/shop/products/{id}";
export const PUBLIC_SHOP_CHECKOUT = "/v1/public/shop/checkout";
export const PUBLIC_SHOP_ORDER = "/v1/public/shop/orders/{session_id}";

// The Parish Hub app's two reads of a community's home (spec 2026-12-17-mobile-home). Fixed GET
// paths; the community is a query parameter, not a path part. They are not called from a browser
// page, so they are not on the preflight list.
export const PUBLIC_APP_HOME = "/v1/public/app-home";
export const PUBLIC_APP_HOME_SCREEN = "/v1/public/app-home/screen";
// The Parish Hub app's sign-in and register (spec 2026-12-17-member-sign-in, ADR 0039). Fixed POST
// paths on the API hostname only; the community is in the JSON body. The delete route reads a
// member session, not a staff one.
export const MEMBER_AUTH_START = "/v1/member/auth/start";
export const MEMBER_AUTH_VERIFY = "/v1/member/auth/verify";
export const MEMBER_REGISTER = "/v1/member/register";
export const MEMBER_ACCOUNT_DELETE = "/v1/member/account/delete";
const MEMBER_PATHS: ReadonlySet<string> = new Set([
  MEMBER_AUTH_START,
  MEMBER_AUTH_VERIFY,
  MEMBER_REGISTER,
  MEMBER_ACCOUNT_DELETE,
]);
const PUBLIC_SUBMIT_PATHS: ReadonlySet<string> = new Set([
  PUBLIC_FORMS_SCHEMA,
  PUBLIC_FORMS_SUBMIT,
  PUBLIC_FORMS_UPLOAD,
  PUBLIC_EVENT_RSVP,
  PUBLIC_NEWSLETTER_SIGN_UP,
  PUBLIC_MEMBERSHIPS_JOIN,
  PUBLIC_SHOP_CHECKOUT,
]);

/** How long a browser may keep a preflight answer. */
const PREFLIGHT_MAX_AGE_SECONDS = "600";

/**
 * The 204 for a preflight of a public form path. It echoes the request's `Origin` and nothing else
 * about the caller; a preflight cannot name the community, so the real request is what checks the
 * origin against the community's website addresses. No credentials are ever allowed.
 */
export function publicFormsPreflight(origin: string | null): Response {
  const headers = new Headers({
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": PREFLIGHT_MAX_AGE_SECONDS,
    vary: "origin",
  });
  if (origin !== null && origin !== "") {
    headers.set("access-control-allow-origin", origin);
  }
  return new Response(null, { status: 204, headers });
}

// The other routes with a path parameter outside the compat router, each with one as its last segment: the
// public thank-you reads of a gift and of a joining, by Stripe's session id, and the two pages
// Stripe sends an app donor back to (spec 2026-12-22-app-giving), by community id.
export const PUBLIC_CHECKOUT_READ = "/v1/public/giving/checkouts/{session_id}";
export const PUBLIC_GIVING_APP_DONE = "/v1/public/giving/app-done/{community}";
export const PUBLIC_GIVING_APP_CANCELLED = "/v1/public/giving/app-cancelled/{community}";

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// What the last segment of each may be. This list is fixed: no other route gets a path value here.
const PARAM_PATTERNS: ReadonlyMap<string, RegExp> = new Map([
  [PUBLIC_CHECKOUT_READ, /^[^/]+$/],
  [PUBLIC_MEMBERSHIPS_JOIN_READ, /^[^/]+$/],
  [PUBLIC_SHOP_PRODUCT, /^[^/]+$/],
  [PUBLIC_SHOP_ORDER, /^[^/]+$/],
  [PUBLIC_GIVING_APP_DONE, UUID_SEGMENT],
  [PUBLIC_GIVING_APP_CANCELLED, UUID_SEGMENT],
]);

export class RoutesRejected extends Error {
  readonly code = "routes" as const;

  constructor() {
    super("routes");
    this.name = "RoutesRejected";
  }
}

export type Hostnames = {
  api: string;
  auth: string;
  webhooks: string;
  ops: string;
};

export type GateLogFields = {
  method: string;
  path: string;
  status: number;
  duration?: number;
  requestId?: string;
  gatewayRequestId?: string;
  reason?:
    | "missing_hostname_header"
    | "unknown_hostname"
    | "ops_route_on_other_hostname"
    | "other_route_on_ops_hostname"
    | "api_only_route_on_other_hostname"
    | "compat_route_on_other_hostname"
    | "other_route_on_community_hostname"
    | "directory_route_on_other_hostname"
    | "origin_not_allowed";
  hostname?: string;
  errorClass?: string;
  errorCode?: string;
};

// A compat pattern: under /api/, with literal segments and whole-segment `{name}` parameters.
const COMPAT_PATTERN = /^\/api(?:\/(?:[A-Za-z0-9._-]+|\{[a-z_]{1,20}\}))+$/;
// A directoryOnly pattern: literal segments only.
const LITERAL_PATTERN = /^(?:\/[A-Za-z0-9._-]+)+$/;
// What a path parameter may be: a card key, a form slug or a website item's, never personal data.
const PARAM_VALUE = /^[A-Za-z0-9._~-]{1,128}$/;

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const GATEWAY_REQUEST_ID = /^[A-Za-z0-9+/=_-]{1,128}$/;
const STATIC_NAME = /^[A-Za-z0-9._-]+$/;

function isValidStaticPattern(pattern: string): boolean {
  if (pattern === "/") {
    return true;
  }
  if (pattern.startsWith("/assets/")) {
    const name = pattern.slice("/assets/".length);
    return name !== "." && name !== ".." && STATIC_NAME.test(name);
  }
  if (pattern.startsWith("/")) {
    const name = pattern.slice("/".length);
    return name !== "." && name !== ".." && STATIC_NAME.test(name);
  }
  return false;
}

export function assertRoutes(routes: readonly GateRoute[]): void {
  const seen = new Set<string>();
  for (const route of routes) {
    if (route.surface !== "ops" && route.surface !== "tenant" && route.surface !== "all") {
      throw new RoutesRejected();
    }
    if (route.billing !== "write" && route.billing !== "read" && route.billing !== "exempt") {
      throw new RoutesRejected();
    }
    if (route.surface === "all" && !(route.method === "GET" && route.pattern === "/health")) {
      throw new RoutesRejected();
    }
    if (
      route.largeBody !== undefined &&
      !(
        (route.largeBody === "webhooks" &&
          route.method === "POST" &&
          (route.pattern === "/v1/stripe/webhook" ||
            route.pattern === "/v1/webhooks/giving/stripe")) ||
        (route.largeBody === "content" &&
          route.method === "POST" &&
          route.pattern === "/v1/engagement/service-times/save") ||
        (route.largeBody === "bulletin" &&
          route.method === "POST" &&
          route.pattern === "/v1/engagement/bulletins/save") ||
        (route.largeBody === "support" &&
          route.method === "POST" &&
          (route.pattern === "/v1/support/requests/create" ||
            route.pattern === "/v1/support/requests/reply" ||
            (route.pattern === OPS_SUPPORT_ANSWER && route.surface === "ops"))) ||
        (route.largeBody === "pastoral-note" &&
          route.method === "POST" &&
          (route.pattern === "/v1/pastoral-notes/create" ||
            route.pattern === "/v1/pastoral-notes/update")) ||
        (route.largeBody === "notice" &&
          route.method === "POST" &&
          (route.pattern === "/v1/engagement/notices/create" ||
            route.pattern === "/v1/engagement/notices/update")) ||
        (route.largeBody === "event" &&
          route.method === "POST" &&
          (route.pattern === "/v1/engagement/events/create" ||
            route.pattern === "/v1/engagement/events/update")) ||
        (route.largeBody === "giving" &&
          route.method === "POST" &&
          route.surface === "tenant" &&
          (route.pattern === "/v1/giving/campaigns/create" ||
            route.pattern === "/v1/giving/campaigns/update")) ||
        (route.largeBody === "forms" &&
          route.method === "POST" &&
          (route.pattern === PUBLIC_FORMS_SUBMIT ||
            route.pattern === PUBLIC_MEMBERSHIPS_JOIN ||
            route.pattern === PUBLIC_SHOP_CHECKOUT ||
            (route.surface === "tenant" &&
              (route.pattern === "/v1/forms/create" ||
                route.pattern === "/v1/forms/save-draft")))) ||
        (route.largeBody === "broadcast" &&
          route.method === "POST" &&
          route.surface === "tenant" &&
          route.pattern === "/v1/broadcasts/create") ||
        (route.largeBody === "website-template" &&
          route.method === "POST" &&
          route.surface === "ops" &&
          (route.pattern === OPS_WEBSITE_TEMPLATE_START ||
            route.pattern === OPS_WEBSITE_TEMPLATE_PIECE ||
            route.pattern === OPS_WEBSITE_TEMPLATE_UPDATE))
      )
    ) {
      throw new RoutesRejected();
    }
    if (route.compat !== undefined) {
      if (
        route.compat !== true ||
        route.surface !== "tenant" ||
        route.billing !== "exempt" ||
        route.apiOnly !== undefined ||
        route.largeBody !== undefined ||
        route.static !== undefined ||
        !(route.method === "GET" || route.method === "POST" || route.method === "DELETE") ||
        !COMPAT_PATTERN.test(route.pattern)
      ) {
        throw new RoutesRejected();
      }
    } else if (
      route.pattern.includes("{") &&
      !(
        route.method === "GET" &&
        (PARAM_PATTERNS.has(route.pattern) || WEBSITE_PATH_SET.has(route.pattern))
      )
    ) {
      throw new RoutesRejected();
    }
    if (
      route.pattern.startsWith(WEBSITE_ROOT) &&
      !(WEBSITE_PATH_SET.has(route.pattern) && route.apiOnly === true)
    ) {
      throw new RoutesRejected();
    }
    if (
      route.bodyMaxBytes !== undefined &&
      !(
        route.compat === true &&
        route.method === "POST" &&
        Number.isInteger(route.bodyMaxBytes) &&
        route.bodyMaxBytes > 0 &&
        route.bodyMaxBytes <= COMPAT_BODY_MAX_BYTES_CEILING
      )
    ) {
      throw new RoutesRejected();
    }
    if (
      route.apiOnly !== undefined &&
      !(
        route.apiOnly === true &&
        route.surface === "tenant" &&
        route.billing === "exempt" &&
        route.largeBody === undefined &&
        ((route.method === "GET" &&
          (APP_DIRECTORY_PATHS.has(route.pattern) || WEBSITE_PATH_SET.has(route.pattern))) ||
          (route.method === "POST" && MEMBER_PATHS.has(route.pattern)))
      )
    ) {
      throw new RoutesRejected();
    }
    if (
      route.directoryOnly !== undefined &&
      !(
        route.directoryOnly === true &&
        route.method === "GET" &&
        route.surface === "tenant" &&
        route.billing === "exempt" &&
        route.compat === undefined &&
        route.apiOnly === undefined &&
        route.static === undefined &&
        route.largeBody === undefined &&
        LITERAL_PATTERN.test(route.pattern)
      )
    ) {
      throw new RoutesRejected();
    }
    if (route.static !== undefined) {
      if (
        route.static !== true ||
        route.method !== "GET" ||
        route.surface !== "ops" ||
        route.billing !== "exempt" ||
        route.largeBody !== undefined ||
        !isValidStaticPattern(route.pattern)
      ) {
        throw new RoutesRejected();
      }
    }
    const key = `${route.method} ${route.pattern}`;
    if (seen.has(key)) {
      throw new RoutesRejected();
    }
    seen.add(key);
  }
}

const OPS_HOST_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "same-origin"],
  ["Strict-Transport-Security", "max-age=31536000"],
];

function wrapOpsResponse(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of OPS_HOST_HEADERS) {
    headers.set(name, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Whether a route's pattern matches a path. Parameters are single segments, on compat routes, the
 * website reads and `PARAM_PATTERNS`.
 */
function patternMatches(route: GateRoute, pathname: string): boolean {
  if (route.pattern === pathname) {
    return true;
  }
  const lastSegment = PARAM_PATTERNS.get(route.pattern);
  if (lastSegment !== undefined) {
    const prefix = route.pattern.slice(0, route.pattern.indexOf("{"));
    return pathname.startsWith(prefix) && lastSegment.test(pathname.slice(prefix.length));
  }
  const segments = route.compat === true || WEBSITE_PATH_SET.has(route.pattern);
  if (!segments || !route.pattern.includes("{")) {
    return false;
  }
  const want = route.pattern.split("/");
  const have = pathname.split("/");
  if (want.length !== have.length) {
    return false;
  }
  return want.every((part, index) => {
    const value = have[index] ?? "";
    return part.startsWith("{") ? PARAM_VALUE.test(value) : part === value;
  });
}

/** The route for a method and a path, or undefined. The gate and the server both use it. */
export function matchRoute(
  routes: readonly GateRoute[],
  method: string,
  pathname: string,
): GateRoute | undefined {
  return routes.find((route) => route.method === method && patternMatches(route, pathname));
}

type HostClass = "api" | "auth" | "webhooks" | "ops" | "community" | "directory";

/**
 * A community host is exactly one DNS label in front of the zone, and the label is a valid,
 * unreserved community slug. Multi-label names such as `au.api.<zone>` are never community hosts.
 */
export function isCommunityHost(host: string, zone: string): boolean {
  const suffix = `.${zone.toLowerCase()}`;
  const lower = host.toLowerCase();
  if (!lower.endsWith(suffix)) {
    return false;
  }
  const label = lower.slice(0, lower.length - suffix.length);
  return !label.includes(".") && isSlug(label);
}

/** The directory host is the zone's apex. */
export function isDirectoryHost(host: string, zone: string): boolean {
  return host.toLowerCase() === zone.toLowerCase();
}

function knownHostnames(hostnames: Hostnames): {
  api: string;
  auth: string;
  webhooks: string;
  ops: string;
} {
  return {
    api: hostnames.api.toLowerCase(),
    auth: hostnames.auth.toLowerCase(),
    webhooks: hostnames.webhooks.toLowerCase(),
    ops: hostnames.ops.toLowerCase(),
  };
}

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
// These routes check the parish's website list themselves.
const PUBLIC_ROUTE_PREFIX = "/v1/public/";

/**
 * The gateway lets any website call us from a browser, so a write refuses another site's page here.
 * No `Origin` passes (the app, Stripe, GivingJar). The ops host has its own check.
 */
function originRefused(
  request: Request,
  host: { header: string; hostClass: HostClass },
  route: GateRoute | undefined,
  adminOrigin: string | undefined,
): boolean {
  const origin = request.headers.get("origin");
  if (origin === null || SAFE_METHODS.has(request.method) || host.hostClass === "ops") {
    return false;
  }
  if (host.hostClass === "community" || host.hostClass === "directory") {
    return origin !== `https://${host.header}`;
  }
  return !route?.pattern.startsWith(PUBLIC_ROUTE_PREFIX) && origin !== adminOrigin;
}

export function presentedHostname(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-hostname");
  if (raw === null || raw === "") {
    return undefined;
  }
  return raw.toLowerCase();
}

function gatewayRequestId(request: Request): string | undefined {
  const raw = request.headers.get("x-community-hub-request-id");
  if (raw === null || !GATEWAY_REQUEST_ID.test(raw)) {
    return undefined;
  }
  return raw;
}

async function releaseUnreadBody(request: Request): Promise<void> {
  try {
    await request.body?.cancel();
  } catch {
    // Drop the body. The error text stays out of the log.
  }
}

// An empty 404 the gate or the kernel's handler makes. A View path (/v1/people/minors/) answers
// no-store in every case, errors included, and these answers come before a View route can set it. The
// body is empty, so the header costs nothing on any other path.
function notFound(): Response {
  return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
}

function forbidden(): Response {
  return new Response(null, { status: 403, headers: { "cache-control": "no-store" } });
}

export function createGate(options: {
  hostnames: Hostnames;
  routes: readonly GateRoute[];
  // The zone community hosts and the directory host sit under (`COMMUNITY_HOST_ZONE`). Unset, the
  // gate has neither class.
  communityHostZone?: string;
  // The one origin that may write on the API, auth and webhooks hostnames. Unset, none may.
  adminOrigin?: string | undefined;
  info: (message: string, fields: GateLogFields) => void;
}): (input: { request: Request; remoteAddress: string }) => Promise<Response> {
  assertRoutes(options.routes);
  const known = knownHostnames(options.hostnames);

  const zone = options.communityHostZone?.toLowerCase();

  function hostClass(header: string): HostClass | undefined {
    if (header === known.api) return "api";
    if (header === known.auth) return "auth";
    if (header === known.webhooks) return "webhooks";
    if (header === known.ops) return "ops";
    if (zone !== undefined) {
      if (isDirectoryHost(header, zone)) return "directory";
      if (isCommunityHost(header, zone)) return "community";
    }
    return undefined;
  }

  function match(request: Request): GateRoute | undefined {
    return matchRoute(options.routes, request.method, new URL(request.url).pathname);
  }

  const kernel = createRequestHandler(
    {
      info: (fields: RequestLogFields) => {
        options.info("request", fields);
      },
      pathFor: (request) => match(request)?.pattern ?? "unmatched",
      acceptInboundRequestId: false,
    },
    (request) => {
      const route = match(request);
      if (route === undefined) {
        return releaseUnreadBody(request).then(() => notFound());
      }
      return route.handle(request, { billing: route.billing, pattern: route.pattern });
    },
  );

  return async ({ request, remoteAddress }) => {
    const pathname = new URL(request.url).pathname;
    const matched = match(request);
    const path = matched?.pattern ?? "unmatched";
    const header = presentedHostname(request);

    let reason: GateLogFields["reason"];
    let hostname: string | undefined;

    if (header === undefined) {
      const loopbackHealth =
        request.method === "GET" && pathname === "/health" && LOOPBACK.has(remoteAddress);
      if (!loopbackHealth) {
        reason = "missing_hostname_header";
      }
    } else if (hostClass(header) === undefined) {
      reason = "unknown_hostname";
    } else if (hostClass(header) === "community" && matched?.compat !== true) {
      // A community host serves the compat routes and nothing else.
      reason = "other_route_on_community_hostname";
      hostname = "community";
    } else if (
      hostClass(header) === "directory" &&
      !(
        (matched?.method === "GET" && matched.pattern === APP_DIRECTORY_LEGACY) ||
        matched?.directoryOnly === true
      )
    ) {
      // The directory host serves the legacy directory path, the directoryOnly routes and nothing
      // else.
      reason = "other_route_on_community_hostname";
      hostname = "directory";
    } else if (matched?.directoryOnly === true && hostClass(header) !== "directory") {
      reason = "directory_route_on_other_hostname";
      hostname = hostClass(header);
    } else if (matched?.compat === true && hostClass(header) !== "community") {
      reason = "compat_route_on_other_hostname";
      hostname = hostClass(header);
    } else if (matched?.surface === "ops" && header !== known.ops) {
      reason = "ops_route_on_other_hostname";
      hostname = header;
    } else if (
      matched?.apiOnly === true &&
      header !== known.api &&
      hostClass(header) !== "directory"
    ) {
      reason = "api_only_route_on_other_hostname";
      hostname = header;
    } else if (header === known.ops && matched?.surface === "tenant") {
      reason = "other_route_on_ops_hostname";
      hostname = header;
    }

    let status = 404;
    const served = header === undefined ? undefined : hostClass(header);
    if (
      reason === undefined &&
      header !== undefined &&
      served !== undefined &&
      originRefused(request, { header, hostClass: served }, matched, options.adminOrigin)
    ) {
      reason = "origin_not_allowed";
      status = 403;
      hostname = served;
    }

    let response: Response;

    if (reason !== undefined) {
      await releaseUnreadBody(request);
      const fields: GateLogFields = {
        method: request.method,
        path,
        status,
        reason,
      };
      if (hostname !== undefined) {
        fields.hostname = hostname;
      }
      const gatewayId = gatewayRequestId(request);
      if (gatewayId !== undefined) {
        fields.gatewayRequestId = gatewayId;
      }
      options.info("request", fields);
      response = status === 404 ? notFound() : forbidden();
    } else if (request.method === "OPTIONS" && (header === known.api || header === known.auth)) {
      await releaseUnreadBody(request);
      options.info("request", {
        method: request.method,
        path,
        status: 204,
      });
      response =
        header === known.api && PUBLIC_SUBMIT_PATHS.has(pathname)
          ? publicFormsPreflight(request.headers.get("origin"))
          : new Response(null, { status: 204 });
    } else {
      response = await kernel(request);
    }

    if (header === known.ops) {
      return wrapOpsResponse(response);
    }

    return response;
  };
}
