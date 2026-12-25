import { randomUUID } from "node:crypto";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { createSecureContext, type SecureContext } from "node:tls";

import type { ServerCertificate } from "./certs.js";
import { LocalStackError } from "./errors.js";

export const PROXY_HOST = "127.0.0.1";
export const PROXY_PORT = 8443;

const LOOPBACK_BIND = new Set(["127.0.0.1", "::1"]);
const LOOPBACK_UPSTREAM = new Set(["127.0.0.1", "[::1]", "localhost"]);
/** One or more DNS labels, then `.localhost`. Nothing else. */
const LOCALHOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+localhost$/;

const CORS_METHODS = "GET,POST,OPTIONS";
const CORS_HEADERS = "authorization,content-type";

/**
 * The tenant stage's rate caps (infra/modules/aws-ingress/main.tf). A test holds these to the
 * Terraform. Each write route key has its own bucket; everything else shares the default one.
 */
export const GATEWAY_CAPS = {
  default: { rate: 50, burst: 100 },
  staff: { rate: 50, burst: 100 },
  /** Starting a sign-in, and app, member and public writes. */
  low: { rate: 10, burst: 20 },
} as const;
/** The `{method} {prefix}{proxy+}` route keys that have the low cap, each its own bucket. */
export const GATEWAY_LOW_ROUTES: readonly (readonly [method: string, prefix: string])[] = [
  ["POST", "/api/"],
  ["DELETE", "/api/"],
  ["POST", "/v1/auth/email-otp/"],
  ["POST", "/v1/auth/passkey/authenticate/"],
  ["POST", "/v1/member/"],
  ["POST", "/v1/public/"],
];
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
/** One DNS label. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type ProxyRoute = {
  /** A `.localhost` name. */
  name: string;
  /** `http://127.0.0.1:<port>` of the local service behind it. */
  upstream: string;
  /** True for the API names, which get `x-community-hub-hostname` and the CORS answers. */
  apiHostname: boolean;
};

export type ProxyConfig = {
  /** Defaults to 127.0.0.1. Only loopback is accepted. */
  host?: string;
  /** Defaults to 8443. 0 picks a free port (tests). */
  port?: number;
  certs: Record<string, ServerCertificate>;
  routes: readonly ProxyRoute[];
  /** Checked at start only: CORS allows any https origin. */
  adminOrigin?: string;
  /**
   * Parish addresses: any one-label name under `zone` (a `.localhost` name) goes to the API as that
   * parish, as the gateway's wildcard domain does. A name in `routes` wins. The certificate is
   * `certs["*.{zone}"]`.
   */
  parishes?: { zone: string; upstream: string };
  /** The clock the rate caps run on, in milliseconds. A test moves it. */
  now?: () => number;
};

export type RunningProxy = {
  host: string;
  port: number;
  close(): Promise<void>;
};

function refuse(message: string): never {
  throw new LocalStackError("proxy-config", message);
}

/** `tenant`: the gateway's tenant API, with its browser access rule and rate caps. */
type Entry = { target: URL; route: ProxyRoute; tenant: boolean };

/** The route for a host name: an exact one, or a parish address. */
type Lookup = (name: string) => Entry | undefined;

function loopbackTarget(upstream: string, name: string): URL {
  let target: URL;
  try {
    target = new URL(upstream);
  } catch {
    return refuse(`the upstream for ${name} is not a URL`);
  }
  if (target.protocol !== "http:" || !LOOPBACK_UPSTREAM.has(target.hostname)) {
    refuse(`the upstream for ${name} must be http on loopback`);
  }
  return target;
}

function validate(config: ProxyConfig): {
  host: string;
  port: number;
  routes: Map<string, Entry>;
  parishes: { suffix: string; target: URL } | undefined;
} {
  const host = config.host ?? PROXY_HOST;
  if (!LOOPBACK_BIND.has(host)) {
    refuse(`the proxy binds loopback only, not ${host}`);
  }
  const adminOrigin = config.adminOrigin ?? "https://admin.localhost";
  let adminUrl: URL;
  try {
    adminUrl = new URL(adminOrigin);
  } catch {
    return refuse("the admin origin is not a URL");
  }
  if (
    adminUrl.protocol !== "https:" ||
    adminUrl.origin !== adminOrigin ||
    !LOCALHOST_NAME.test(adminUrl.hostname)
  ) {
    refuse("the admin origin must be an https origin on a .localhost name");
  }
  const routes = new Map<string, Entry>();
  for (const route of config.routes) {
    if (!LOCALHOST_NAME.test(route.name)) {
      refuse(`the proxy serves .localhost names only, not ${JSON.stringify(route.name)}`);
    }
    routes.set(route.name, {
      target: loopbackTarget(route.upstream, route.name),
      route,
      // The ops API is its own gateway, with no CORS at all.
      tenant: route.apiHostname && !route.name.startsWith("ops."),
    });
  }
  let parishes: { suffix: string; target: URL } | undefined;
  if (config.parishes !== undefined) {
    const { zone, upstream } = config.parishes;
    if (!LOCALHOST_NAME.test(zone)) {
      refuse(`the parish zone must be a .localhost name, not ${JSON.stringify(zone)}`);
    }
    parishes = { suffix: `.${zone}`, target: loopbackTarget(upstream, `*.${zone}`) };
  }
  return { host, port: config.port ?? PROXY_PORT, routes, parishes };
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function hostOf(request: IncomingMessage): string {
  const raw = request.headers.host ?? "";
  return raw.replace(/:\d+$/, "").toLowerCase();
}

/** Takes one request from its bucket, or says there is none left. */
type Throttle = (method: string, path: string) => boolean;

function createThrottle(now: () => number): Throttle {
  const buckets = new Map<string, { tokens: number; at: number }>();
  return (method, path) => {
    let key = "$default";
    let cap: { rate: number; burst: number } = GATEWAY_CAPS.default;
    if (WRITE_METHODS.has(method)) {
      const low = GATEWAY_LOW_ROUTES.find(
        ([lowMethod, prefix]) =>
          lowMethod === method && path.startsWith(prefix) && path.length > prefix.length,
      );
      key = `${method} ${low ? `${low[1]}{proxy+}` : path === "/" ? "/" : "/{proxy+}"}`;
      cap = low ? GATEWAY_CAPS.low : GATEWAY_CAPS.staff;
    }
    const at = now();
    const bucket = buckets.get(key) ?? { tokens: cap.burst, at };
    bucket.tokens = Math.min(cap.burst, bucket.tokens + ((at - bucket.at) / 1000) * cap.rate);
    bucket.at = at;
    buckets.set(key, bucket);
    if (bucket.tokens < 1) {
      return false;
    }
    bucket.tokens -= 1;
    return true;
  };
}

/**
 * Starts the loopback HTTPS proxy for a local rehearsal. It serves each
 * `.localhost` name with its own certificate (SNI), forwards to the matching
 * local service, and for the API names does what API Gateway does: sets
 * `x-community-hub-hostname` (overwriting any client value), answers CORS
 * preflight itself, adds the allow-origin header to responses for any https
 * origin, and drops the service's own CORS headers. The ops name gets no CORS.
 * A parish address is a tenant API name like the others. The tenant names share the gateway
 * stage's rate caps and are answered 429 past them.
 * It refuses a non-loopback bind and any name that does not end in
 * `.localhost`, before it listens.
 */
export async function startProxy(config: ProxyConfig): Promise<RunningProxy> {
  const { host, port, routes, parishes } = validate(config);
  const lookup: Lookup = (name) => {
    const exact = routes.get(name);
    if (exact !== undefined || parishes === undefined || !name.endsWith(parishes.suffix)) {
      return exact;
    }
    return LABEL.test(name.slice(0, -parishes.suffix.length))
      ? {
          target: parishes.target,
          route: { name, upstream: parishes.target.origin, apiHostname: true },
          tenant: true,
        }
      : undefined;
  };
  const throttle = createThrottle(config.now ?? Date.now);

  const contexts = new Map<string, SecureContext>();
  for (const name of routes.keys()) {
    const cert = config.certs[name];
    if (!cert) {
      refuse(`no certificate for ${name}`);
    }
    contexts.set(name, createSecureContext({ cert: cert.cert, key: cert.key }));
  }
  let parishContext: SecureContext | undefined;
  if (parishes !== undefined) {
    const cert = config.certs[`*${parishes.suffix}`];
    if (!cert) {
      refuse(`no certificate for *${parishes.suffix}`);
    }
    parishContext = createSecureContext({ cert: cert.cert, key: cert.key });
  }

  const server: Server = createServer(
    {
      SNICallback(servername, callback) {
        const name = servername.toLowerCase();
        const context =
          contexts.get(name) ?? (lookup(name) !== undefined ? parishContext : undefined);
        if (context) {
          callback(null, context);
        } else {
          callback(new Error("unknown name"));
        }
      },
    },
    (req, res) => {
      handle(req, res, lookup, throttle);
    },
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    host,
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function handle(
  req: IncomingMessage,
  res: ServerResponse,
  lookup: Lookup,
  throttle: Throttle,
): void {
  const entry = lookup(hostOf(req));
  if (!entry) {
    res.statusCode = 421;
    res.end("unknown host");
    return;
  }
  const { target, route, tenant } = entry;
  const origin = req.headers.origin;
  // The gateway's "https://*".
  const originAllowed = tenant && origin?.startsWith("https://") === true;

  if (route.apiHostname && req.method === "OPTIONS") {
    // API Gateway answers preflight itself and never forwards it.
    res.statusCode = 204;
    if (originAllowed) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-methods", CORS_METHODS);
      res.setHeader("access-control-allow-headers", CORS_HEADERS);
      res.setHeader("access-control-max-age", "300");
      res.setHeader("vary", "origin");
    }
    res.end();
    return;
  }

  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (tenant && !throttle(req.method ?? "GET", path)) {
    res.statusCode = 429;
    res.setHeader("content-type", "application/json");
    if (originAllowed) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
    res.end('{"message":"Too Many Requests"}');
    return;
  }

  const headers: IncomingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (HOP_BY_HOP.has(key) || key.startsWith("x-community-hub-")) {
      continue;
    }
    headers[key] = value;
  }
  if (route.apiHostname) {
    headers["x-community-hub-hostname"] = route.name;
    headers["x-community-hub-client-ip"] = req.socket.remoteAddress ?? PROXY_HOST;
    headers["x-community-hub-request-id"] = randomUUID();
  }

  const upstream = httpRequest(
    {
      host: target.hostname.replace(/^\[|\]$/g, ""),
      port: target.port || 80,
      method: req.method,
      path: req.url,
      headers,
    },
    (upstreamRes) => {
      res.statusCode = upstreamRes.statusCode ?? 502;
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        // With CORS configured, the gateway ignores the service's own CORS headers.
        const ownCors = route.apiHostname && key.startsWith("access-control-");
        if (value !== undefined && !HOP_BY_HOP.has(key) && !ownCors) {
          res.setHeader(key, value);
        }
      }
      if (route.apiHostname && originAllowed) {
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "origin");
      }
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (!res.headersSent) {
      res.statusCode = 502;
    }
    res.end("bad gateway");
  });
  req.pipe(upstream);
}
