import {
  createServer,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";

import { createLogger } from "@community-hub/observability";

import { createGate, OPS_SUPPORT_ANSWER, type GateRoute } from "./gate.js";
import type { ServiceEnv } from "./env.js";

export const KEEP_ALIVE_TIMEOUT_MS = 65_000;
export const HEADERS_TIMEOUT_MS = 30_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const ACCEPT_AFTER_SIGTERM_MS = 5_000;
export const FORCE_CLOSE_AFTER_SIGTERM_MS = 25_000;

export type SignalSource = {
  on(signal: "SIGTERM", listener: () => void): void;
};

const logger = createLogger();
const POST_BODY_MAX_BYTES = 4096;
const WEBHOOK_BODY_MAX_BYTES = 262_144;
const CONTENT_BODY_MAX_BYTES = 131_072;
const BULLETIN_BODY_MAX_BYTES = 1_048_576;
const SUPPORT_BODY_MAX_BYTES = 32_768;
const NOTICE_BODY_MAX_BYTES = 262_144;
const EVENT_BODY_MAX_BYTES = 65_536;
// A campaign: a description of up to 10,000 characters and up to eight splits.
const GIVING_BODY_MAX_BYTES = 131_072;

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
}): Server {
  const gate = createGate({
    hostnames: {
      api: options.env.API_HOSTNAME,
      auth: options.env.AUTH_HOSTNAME,
      webhooks: options.env.WEBHOOKS_HOSTNAME,
      ops: options.env.OPS_HOSTNAME,
    },
    routes: options.routes,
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

          if (matchingRoute?.largeBody === "webhooks" && isWebhookHost) {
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
          }

          const read = await readPostBody(req, maxBytes);
          if (read === "over") {
            const status = isLargeBody ? 413 : 400;
            if (!res.headersSent && !res.writableEnded && !res.socket?.destroyed) {
              res.writeHead(status, { "Content-Length": "0" });
              res.end();
            }
            req.destroy();
            return;
          }
          body = read;
        }
        const remoteAddress = req.socket.remoteAddress ?? "";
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
  server.listen(options.env.PORT, options.host ?? "0.0.0.0");

  const signals = options.signals ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const acceptForMs = options.acceptForMs ?? ACCEPT_AFTER_SIGTERM_MS;
  const forceCloseMs = options.forceCloseMs ?? FORCE_CLOSE_AFTER_SIGTERM_MS;
  signals.on("SIGTERM", () => {
    setTimeout(() => {
      server.close(() => {
        exit(0);
      });
    }, acceptForMs);
    setTimeout(() => {
      server.closeAllConnections();
    }, forceCloseMs);
  });

  return server;
}
