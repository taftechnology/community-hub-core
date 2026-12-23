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
};

export type RunningProxy = {
  host: string;
  port: number;
  close(): Promise<void>;
};

function refuse(message: string): never {
  throw new LocalStackError("proxy-config", message);
}

function validate(config: ProxyConfig): {
  host: string;
  port: number;
  routes: Map<string, { target: URL; route: ProxyRoute }>;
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
  const routes = new Map<string, { target: URL; route: ProxyRoute }>();
  for (const route of config.routes) {
    if (!LOCALHOST_NAME.test(route.name)) {
      refuse(`the proxy serves .localhost names only, not ${JSON.stringify(route.name)}`);
    }
    let target: URL;
    try {
      target = new URL(route.upstream);
    } catch {
      return refuse(`the upstream for ${route.name} is not a URL`);
    }
    if (target.protocol !== "http:" || !LOOPBACK_UPSTREAM.has(target.hostname)) {
      refuse(`the upstream for ${route.name} must be http on loopback`);
    }
    routes.set(route.name, { target, route });
  }
  return { host, port: config.port ?? PROXY_PORT, routes };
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

/**
 * Starts the loopback HTTPS proxy for a local rehearsal. It serves each
 * `.localhost` name with its own certificate (SNI), forwards to the matching
 * local service, and for the API names does what API Gateway does: sets
 * `x-community-hub-hostname` (overwriting any client value), answers CORS
 * preflight itself, adds the allow-origin header to responses for any https
 * origin, and drops the service's own CORS headers. The ops name gets no CORS.
 * It refuses a non-loopback bind and any name that does not end in
 * `.localhost`, before it listens.
 */
export async function startProxy(config: ProxyConfig): Promise<RunningProxy> {
  const { host, port, routes } = validate(config);

  const contexts = new Map<string, SecureContext>();
  for (const name of routes.keys()) {
    const cert = config.certs[name];
    if (!cert) {
      refuse(`no certificate for ${name}`);
    }
    contexts.set(name, createSecureContext({ cert: cert.cert, key: cert.key }));
  }

  const server: Server = createServer(
    {
      SNICallback(servername, callback) {
        const context = contexts.get(servername.toLowerCase());
        if (context) {
          callback(null, context);
        } else {
          callback(new Error("unknown name"));
        }
      },
    },
    (req, res) => {
      handle(req, res, routes);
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
  routes: Map<string, { target: URL; route: ProxyRoute }>,
): void {
  const entry = routes.get(hostOf(req));
  if (!entry) {
    res.statusCode = 421;
    res.end("unknown host");
    return;
  }
  const { target, route } = entry;
  const origin = req.headers.origin;
  // The gateway's "https://*". The ops API has no CORS at all.
  const originAllowed = !route.name.startsWith("ops.") && origin?.startsWith("https://") === true;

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
