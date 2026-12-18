import { createRequestHandler, type RequestLogFields } from "@community-hub/kernel";

// The one ops route that takes a large body: a support answer of up to 5,000 characters.
export const OPS_SUPPORT_ANSWER = "/v1/ops/support/requests/answer";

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
    "webhooks" | "content" | "bulletin" | "support" | "notice" | "event" | "giving" | "forms";
  static?: true;
  // Served on the API hostname only: the gate refuses it on the auth, webhooks and ops hostnames.
  // Only the App Registry's three public directory reads and the four member routes carry it
  // (`assertRoutes`).
  apiOnly?: true;
};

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

// The public form routes and the public event RSVP. A browser on a parish website calls them across
// origins, so they are the only paths whose preflight the gate answers with CORS headers.
export const PUBLIC_FORMS_SCHEMA = "/v1/public/forms/schema";
export const PUBLIC_FORMS_SUBMIT = "/v1/public/forms/submissions";
export const PUBLIC_EVENT_RSVP = "/v1/public/events/rsvps";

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
  PUBLIC_EVENT_RSVP,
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

// The one route with a path parameter: the public thank-you read, by Stripe's session id.
export const PUBLIC_CHECKOUT_READ = "/v1/public/giving/checkouts/{session_id}";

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
    | "api_only_route_on_other_hostname";
  hostname?: string;
  errorClass?: string;
  errorCode?: string;
};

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
            (route.surface === "tenant" &&
              (route.pattern === "/v1/forms/create" || route.pattern === "/v1/forms/save-draft"))))
      )
    ) {
      throw new RoutesRejected();
    }
    if (
      route.pattern.includes("{") &&
      !(route.method === "GET" && route.pattern === PUBLIC_CHECKOUT_READ)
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
        ((route.method === "GET" && APP_DIRECTORY_PATHS.has(route.pattern)) ||
          (route.method === "POST" && MEMBER_PATHS.has(route.pattern)))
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

export function createGate(options: {
  hostnames: Hostnames;
  routes: readonly GateRoute[];
  info: (message: string, fields: GateLogFields) => void;
}): (input: { request: Request; remoteAddress: string }) => Promise<Response> {
  assertRoutes(options.routes);
  const known = knownHostnames(options.hostnames);
  const knownValues = new Set([known.api, known.auth, known.webhooks, known.ops]);

  function match(request: Request): GateRoute | undefined {
    const pathname = new URL(request.url).pathname;
    return options.routes.find(
      (route) =>
        route.method === request.method &&
        (route.pattern === pathname ||
          (route.pattern === PUBLIC_CHECKOUT_READ &&
            pathname.startsWith(PUBLIC_CHECKOUT_READ.slice(0, PUBLIC_CHECKOUT_READ.indexOf("{"))) &&
            !pathname.slice(PUBLIC_CHECKOUT_READ.indexOf("{")).includes("/") &&
            pathname.length > PUBLIC_CHECKOUT_READ.indexOf("{"))),
    );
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
    } else if (!knownValues.has(header)) {
      reason = "unknown_hostname";
    } else if (matched?.surface === "ops" && header !== known.ops) {
      reason = "ops_route_on_other_hostname";
      hostname = header;
    } else if (matched?.apiOnly === true && header !== known.api) {
      reason = "api_only_route_on_other_hostname";
      hostname = header;
    } else if (header === known.ops && matched?.surface === "tenant") {
      reason = "other_route_on_ops_hostname";
      hostname = header;
    }

    let response: Response;

    if (reason !== undefined) {
      await releaseUnreadBody(request);
      const fields: GateLogFields = {
        method: request.method,
        path,
        status: 404,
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
      response = notFound();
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
