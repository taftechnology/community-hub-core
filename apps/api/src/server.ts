import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";

import { createLogger } from "@community-hub/observability";

import type { DeferredTracker } from "./deferred.js";
import {
  createGate,
  isCommunityHost,
  matchRoute,
  OPS_SUPPORT_ANSWER,
  type GateRoute,
} from "./gate.js";
import type { ServiceEnv } from "./env.js";

export const KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HEADERS_TIMEOUT_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const ACCEPT_AFTER_SIGTERM_MS = 5_000;
export const FORCE_CLOSE_AFTER_SIGTERM_MS = 25_000;
// Work that runs after an answer gets until here to finish. The container's stop timeout is 30 s, so
// the process exits on its own just before the platform would kill it.
export const DRAIN_DEADLINE_AFTER_SIGTERM_MS = 28_000;

export type SignalSource = {
  on(signal: "SIGTERM", listener: () => void): void;
};

const logger = createLogger();
const POST_BODY_MAX_BYTES = 4096;
const WEBHOOK_BODY_MAX_BYTES = 262_144;
const CONTENT_BODY_MAX_BYTES = 131_072;
const BULLETIN_BODY_MAX_BYTES = 1_048_576;
const SUPPORT_BODY_MAX_BYTES = 32_768;
// A pastoral note: up to 5,000 characters of up to four bytes each, plus the envelope.
const PASTORAL_NOTE_BODY_MAX_BYTES = 32_768;
const NOTICE_BODY_MAX_BYTES = 262_144;
const EVENT_BODY_MAX_BYTES = 65_536;
// A campaign: a description of up to 10,000 characters and up to eight splits.
const GIVING_BODY_MAX_BYTES = 131_072;
// A public form submission: up to 48 KiB of answers plus the envelope.
export const FORMS_BODY_MAX_BYTES = 65_536;
// A broadcast: a subject of up to 150 characters and a body of up to 10,000.
const BROADCAST_BODY_MAX_BYTES = 65_536;
// 1 MiB of a template in base64, and the JSON around it.
export const WEBSITE_TEMPLATE_BODY_MAX_BYTES = 1_400_000;

function presentedHostnameFromReq(req: IncomingMessage): string | undefined {
  const raw = req.headers["x-community-hub-hostname"];
  if (typeof raw === "string" && raw.length > 0) {
    return raw.toLowerCase();
  }
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string" && raw[0].length > 0) {
    return raw[0].toLowerCase();
  }
  return undefined;
}

function requestFrom(req: IncomingMessage, body?: Uint8Array): Request {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === "string") {
      headers.set(key, value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    }
  }
  const path = req.url ?? "/";
  return new Request(`http://127.0.0.1${path}`, {
    method: req.method ?? "GET",
    headers,
    ...(body === undefined ? {} : { body }),
  });
}

/**
 * Whether the path was sent as the service reads it. `new URL` resolves `.` and `..`, their `%2e`
 * forms and backslashes, so the gateway could count a path under one route and we serve another.
 */
function isPlainPath(target: string): boolean {
  if (!target.startsWith("/")) {
    return false;
  }
  try {
    return new URL(`http://127.0.0.1${target}`).pathname === target.split("?", 1)[0];
  } catch {
    return false;
  }
}

/** A request the gate answers as an unknown route, in place of one whose path is not plain. */
function unknownRouteRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const name of ["x-community-hub-hostname", "x-community-hub-request-id"]) {
    const value = req.headers[name];
    if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  const method = req.method ?? "GET";
  // The gate answers a preflight with 204, and `Request` refuses TRACE.
  return new Request("http://127.0.0.1/_unknown", {
    method: method === "OPTIONS" || method === "TRACE" ? "GET" : method,
    headers,
  });
}

async function readPostBody(req: IncomingMessage, maxBytes: number): Promise<Uint8Array | "over"> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.byteLength;
    if (size > maxBytes) {
      return "over";
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Answers a body over its limit, and reads no more of it. */
function refuseOverLimit(req: IncomingMessage, res: ServerResponse, status: 400 | 413): void {
  if (!res.headersSent && !res.writableEnded && !res.socket?.destroyed) {
    res.writeHead(status, { "Content-Length": "0", "Cache-Control": "no-store" });
    res.end();
  }
  req.destroy();
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const bytes = Buffer.from(await response.arrayBuffer());
  const headers: OutgoingHttpHeaders = {};
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") {
      headers[key] = value;
    }
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) {
    headers["set-cookie"] = cookies;
  }
  res.writeHead(response.status, headers);
  res.end(bytes);
}

export function startServer(options: {
  env: ServiceEnv;
  routes: readonly GateRoute[];
  signals?: SignalSource;
  exit?: (code: number) => void;
  acceptForMs?: number;
  forceCloseMs?: number;
  requestTimeoutMs?: number;
  host?: string;
  /** Work started after an answer. SIGTERM waits for it, up to `drainLimitMs`, before it exits. */
  deferred?: Pick<DeferredTracker, "drain">;
  drainLimitMs?: number;
  /** Settles after the given milliseconds. A test settles it by hand. */
  drainWait?: (ms: number) => Promise<void>;
  /**
   * The service's own work, such as the broadcast sender. It starts once the server is listening.
   * SIGTERM stops it at once, and the drain waits for what it has in hand.
   */
  background?: () => { stop(): Promise<void> };
}): Server {
  const gate = createGate({
    hostnames: {
      api: options.env.API_HOSTNAME,
      auth: options.env.AUTH_HOSTNAME,
      webhooks: options.env.WEBHOOKS_HOSTNAME,
      ops: options.env.OPS_HOSTNAME,
    },
    routes: options.routes,
    adminOrigin: options.env.ADMIN_ORIGIN,
    ...(options.env.COMMUNITY_HOST_ZONE === undefined
      ? {}
      : { communityHostZone: options.env.COMMUNITY_HOST_ZONE }),
    info: (message, fields) => {
      logger.info(message, fields);
    },
  });
  const server = createServer((req, res) => {
    if (!req.complete) {
      const timer = setTimeout(() => {
        if (!req.complete) {
          req.socket?.destroy();
        }
      }, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);
      timer.unref();
      const clear = () => clearTimeout(timer);
      req.on("end", clear);
      req.on("close", clear);
    }
    void (async () => {
      try {
        const remoteAddress = req.socket.remoteAddress ?? "";
        if (!isPlainPath(req.url ?? "/")) {
          // Read no more of a body than an unknown route does.
          if ((await readPostBody(req, POST_BODY_MAX_BYTES)) === "over") {
            refuseOverLimit(req, res, 400);
            return;
          }
          await writeResponse(
            res,
            await gate({ request: unknownRouteRequest(req), remoteAddress }),
          );
          return;
        }
        let body: Uint8Array | undefined;
        if (req.method === "POST") {
          const pathname = new URL(`http://127.0.0.1${req.url ?? "/"}`).pathname;
          const matchingRoute = options.routes.find(
            (route) => route.method === "POST" && route.pattern === pathname,
          );
          const presentedHost = presentedHostnameFromReq(req);
          const isWebhookHost =
            presentedHost !== undefined &&
            presentedHost === options.env.WEBHOOKS_HOSTNAME.toLowerCase();

          let maxBytes = POST_BODY_MAX_BYTES;
          let isLargeBody = false;

          // A compat route names its own limit, and only a community host gets it.
          const compatRoute = matchRoute(options.routes, "POST", pathname);
          if (
            compatRoute?.compat === true &&
            compatRoute.bodyMaxBytes !== undefined &&
            options.env.COMMUNITY_HOST_ZONE !== undefined &&
            presentedHost !== undefined &&
            isCommunityHost(presentedHost, options.env.COMMUNITY_HOST_ZONE)
          ) {
            maxBytes = compatRoute.bodyMaxBytes;
            isLargeBody = true;
          } else if (matchingRoute?.largeBody === "webhooks" && isWebhookHost) {
            maxBytes = WEBHOOK_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "content" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = CONTENT_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "bulletin" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = BULLETIN_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "support" &&
            (presentedHost === options.env.API_HOSTNAME.toLowerCase() ||
              (presentedHost === options.env.OPS_HOSTNAME.toLowerCase() &&
                pathname === OPS_SUPPORT_ANSWER))
          ) {
            maxBytes = SUPPORT_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "pastoral-note" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = PASTORAL_NOTE_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "notice" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = NOTICE_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "event" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = EVENT_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "giving" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = GIVING_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "forms" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = FORMS_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "broadcast" &&
            presentedHost === options.env.API_HOSTNAME.toLowerCase()
          ) {
            maxBytes = BROADCAST_BODY_MAX_BYTES;
            isLargeBody = true;
          } else if (
            matchingRoute?.largeBody === "website-template" &&
            presentedHost === options.env.OPS_HOSTNAME.toLowerCase()
          ) {
            maxBytes = WEBSITE_TEMPLATE_BODY_MAX_BYTES;
            isLargeBody = true;
          }

          const read = await readPostBody(req, maxBytes);
          if (read === "over") {
            refuseOverLimit(req, res, isLargeBody ? 413 : 400);
            return;
          }
          body = read;
        }
        const response = await gate({ request: requestFrom(req, body), remoteAddress });
        if (!res.writableEnded) {
          await writeResponse(res, response);
        }
      } catch {
        if (res.socket?.destroyed) {
          return;
        }
        if (res.headersSent) {
          res.socket?.destroy();
        } else if (!res.writableEnded) {
          res.writeHead(400, { "Content-Length": "0" });
          res.end();
        }
      }
    })();
  });
  server.requestTimeout = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  let terminating = false;
  let background: { stop(): Promise<void> } | undefined;
  server.once("listening", () => {
    if (!terminating) {
      background = options.background?.();
    }
  });
  server.listen(options.env.PORT, options.host ?? "0.0.0.0");

  const signals = options.signals ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const acceptForMs = options.acceptForMs ?? ACCEPT_AFTER_SIGTERM_MS;
  const forceCloseMs = options.forceCloseMs ?? FORCE_CLOSE_AFTER_SIGTERM_MS;
  const drainLimitMs = options.drainLimitMs ?? DRAIN_DEADLINE_AFTER_SIGTERM_MS;
  const drainWait =
    options.drainWait ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref();
      }));
  signals.on("SIGTERM", () => {
    terminating = true;
    const stopped =
      background === undefined
        ? Promise.resolve()
        : Promise.race([background.stop(), drainWait(drainLimitMs)]);
    // The drain starts now, in parallel with the close: work the close callback cannot see (a
    // contact save, a mail) is still running when the last connection ends.
    const drained = options.deferred?.drain(drainLimitMs, drainWait) ?? Promise.resolve();
    const closed = new Promise<void>((resolve) => {
      setTimeout(() => {
        server.close(() => {
          resolve();
        });
      }, acceptForMs);
    });
    setTimeout(() => {
      server.closeAllConnections();
    }, forceCloseMs);
    void Promise.all([closed, drained, stopped]).then(() => {
      exit(0);
    });
  });

  return server;
}
