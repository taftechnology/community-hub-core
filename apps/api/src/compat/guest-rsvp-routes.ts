import { randomBytes } from "node:crypto";

import { servePublicRead, type MobileHomePublicDeps } from "../mobile-home-public-routes.js";
import type { GateRoute } from "../gate.js";
import { guestCheckHeaders, guestCheckPage } from "./guest-check-page.js";
import { readRefusal } from "./home-routes.js";
import { compatRoutes, serviceUnavailable, type CompatDeps, type CompatSpec } from "./router.js";

// The guest RSVP in the app (spec 2026-12-22-mobile-guest-rsvp): the check page the app opens in a
// web view, and the guest RSVP itself. The community comes from the host only (ADR 0041). Nothing
// personal is in a path, a query or a log line: a request line holds the route pattern, the status
// and the request id (the router writes it).

export type GuestRsvpDeps = {
  /** For `servePublicRead`: the community's listing and the app's read limit. */
  readonly home: Pick<
    MobileHomePublicDeps,
    "checkout" | "now" | "guardLog" | "tracer" | "config" | "limiter"
  >;
  /** Turnstile's site key, a public value. Without it the page and the route answer 503. */
  readonly siteKey: string | undefined;
};

/** A fresh nonce on every request: 128 random bits, as base64. */
function freshNonce(): string {
  return randomBytes(16).toString("base64");
}

export function guestCheckSpecs(deps: GuestRsvpDeps): CompatSpec[] {
  const check: CompatSpec["run"] = async ({ community, address }) => {
    const siteKey = deps.siteKey;
    if (siteKey === undefined || siteKey.length === 0) {
      return serviceUnavailable();
    }
    // The community's listing and the app's read limit, and nothing else is read.
    const result = await servePublicRead<Record<string, never>>(deps.home, {
      communityId: community.id,
      address,
      work: () => Promise.resolve({}),
    });
    if (result.kind !== "ok") {
      return readRefusal(result);
    }
    const nonce = freshNonce();
    let html: string;
    try {
      html = guestCheckPage(siteKey, nonce);
    } catch {
      // A site key outside the allowed shape is a setting that is wrong: the feature is off.
      return serviceUnavailable();
    }
    return new Response(html, { status: 200, headers: guestCheckHeaders(nonce) });
  };
  return [{ method: "GET", path: "/mobile-app/guest-check", run: check }];
}

export function compatGuestRsvpRoutes(compat: CompatDeps, deps: GuestRsvpDeps): GateRoute[] {
  return compatRoutes(compat, [...guestCheckSpecs(deps)]);
}
