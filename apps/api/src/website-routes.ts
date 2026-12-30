import { getRequestContext } from "@community-hub/kernel";
import type { LogFields, Logger } from "@community-hub/observability";
import type { WebsiteHandler } from "@community-hub/website-jellycube";

import { WEBSITE_PATHS, type GateRoute } from "./gate.js";

/**
 * The three reads Jellycube makes for a parish's website (spec 2026-12-30-public-content-api). They
 * need no session: the SDK checks Jellycube's signature before anything is read. Without the keys
 * there is no handler, and all three answer 404.
 */
export type WebsiteRouteDeps = { readonly handler: WebsiteHandler | undefined };

/**
 * The log of the website reads. It passes on an error's class and code, the collection and an
 * item's id, and nothing else, so that no title, text or community reaches a log line.
 */
export function createWebsiteLog(
  logger: Pick<Logger, "info">,
): (message: string, fields?: Readonly<Record<string, unknown>>) => void {
  return (message, fields = {}) => {
    const { collection, errorClass, errorCode, itemId } = fields;
    const safe: LogFields = {
      requestId: getRequestContext().requestId,
      ...(typeof errorClass === "string" ? { errorClass } : {}),
      ...(typeof errorCode === "string" ? { errorCode } : {}),
      ...(typeof itemId === "string" ? { itemId } : {}),
    };
    logger.info(typeof collection === "string" ? `${message}.${collection}` : message, safe);
  };
}

export function websiteRoutes(deps: WebsiteRouteDeps): GateRoute[] {
  return WEBSITE_PATHS.map((pattern) => ({
    method: "GET",
    pattern,
    surface: "tenant",
    billing: "exempt",
    apiOnly: true,
    handle: (request) =>
      deps.handler === undefined
        ? new Response(null, { status: 404, headers: { "cache-control": "no-store" } })
        : deps.handler(request),
  }));
}
