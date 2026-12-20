import type { RsvpStatus } from "@community-hub/engagement";

import { bearer } from "../auth-routes.js";
import type { GateRoute } from "../gate.js";
import type { MemberHandlers } from "../member-routes.js";
import { DEACTIVATED_MESSAGE } from "./auth-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  readLegacyBody,
  refusalAnswer,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The legacy RSVP, My RSVPs and my-status calls (spec 2026-12-19-mobile-rsvps). Each one reads the
// bearer token and the path's event id, calls A10d3a's handler with the community from the host, and
// answers in Laravel's words. The rules (the session, the community binding, capacity, the limit)
// are the handler's and are not repeated here. The query string is never read: the app sends
// `?email=` and it is ignored.

export const NOT_FOUND_MESSAGE = "Event not found";
export const FULL_MESSAGE = "Sorry, this event has reached full capacity.";
export const RSVP_DONE_MESSAGE = "RSVP updated successfully";
export const INVALID_STATUS_MESSAGE = "The selected status is invalid.";
export const UNAUTHENTICATED_MESSAGE = "Unauthenticated.";

const TITLE_TO_CORE: ReadonlyMap<string, RsvpStatus> = new Map([
  ["Attending", "attending"],
  ["Maybe", "maybe"],
  ["Pending", "pending"],
  ["Declined", "declined"],
]);
const CORE_TO_TITLE: Readonly<Record<RsvpStatus, string>> = {
  attending: "Attending",
  maybe: "Maybe",
  pending: "Pending",
  declined: "Declined",
};

/** What `auth:sanctum` answers for a missing, dead or other-community token. */
function unauthenticated(): Response {
  return legacyJson(401, { message: UNAUTHENTICATED_MESSAGE });
}

function notFound(): Response {
  return legacyError(404, NOT_FOUND_MESSAGE);
}

/** `M j, Y` (for example `Dec 19, 2026`) of an instant, in the community's time zone. */
export function rsvpDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
    year: "numeric",
  }).format(at);
}

export function rsvpSpecs(handlers: MemberHandlers): CompatSpec[] {
  const rsvp: CompatSpec["run"] = async ({ request, community, params, address }) => {
    const body = await readLegacyBody(request);
    const given = body?.status;
    // Only the four Title-case words count. Anything else goes to the handler as a status it
    // refuses, after the session check, so a bad status never answers before a 401.
    const status = typeof given === "string" ? (TITLE_TO_CORE.get(given) ?? "?") : "?";
    const result = await handlers.rsvp({
      communityId: community.id,
      accessToken: bearer(request),
      eventId: params.id ?? "",
      status,
      address,
    });
    switch (result.kind) {
      case "done":
        return legacyJson(200, { success: true, message: RSVP_DONE_MESSAGE });
      case "full":
        return legacyError(422, FULL_MESSAGE);
      case "not_found":
        return notFound();
      case "invalid_status":
        return legacyJson(422, {
          message: INVALID_STATUS_MESSAGE,
          errors: { status: [INVALID_STATUS_MESSAGE] },
        });
      case "unauthenticated":
        return unauthenticated();
      case "blocked":
        return legacyError(403, DEACTIVATED_MESSAGE);
      default:
        return refusalAnswer(result.kind);
    }
  };

  const mine: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.myRsvps({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    switch (result.kind) {
      case "list":
        return legacyJson(200, {
          success: true,
          data: result.items.map((item) => ({
            id: item.id,
            event_id: item.eventId,
            event_title: item.eventTitle,
            status: CORE_TO_TITLE[item.status],
            date: rsvpDate(item.createdAt, result.timeZone),
          })),
        });
      case "unauthenticated":
        return unauthenticated();
      case "blocked":
        return legacyError(403, DEACTIVATED_MESSAGE);
      default:
        return refusalAnswer(result.kind);
    }
  };

  const myStatus: CompatSpec["run"] = async ({ request, community, params, address }) => {
    const result = await handlers.rsvpStatus({
      communityId: community.id,
      accessToken: bearer(request),
      eventId: params.id ?? "",
      address,
    });
    switch (result.kind) {
      case "status":
        return legacyJson(200, {
          success: true,
          has_rsvp: result.rsvp !== null,
          // Core events have no price, so there is never a ticket.
          has_ticket: false,
          rsvp_status: result.rsvp === null ? null : CORE_TO_TITLE[result.rsvp],
        });
      case "not_found":
        return notFound();
      case "unauthenticated":
        return unauthenticated();
      case "blocked":
        return legacyError(403, DEACTIVATED_MESSAGE);
      default:
        return refusalAnswer(result.kind);
    }
  };

  return [
    { method: "POST", path: "/mobile-app/events/{id}/rsvp", run: rsvp },
    { method: "GET", path: "/mobile-app/rsvps", run: mine },
    { method: "GET", path: "/mobile-app/events/{id}/my-status", run: myStatus },
  ];
}

export function compatRsvpRoutes(deps: CompatDeps, handlers: MemberHandlers): GateRoute[] {
  return compatRoutes(deps, rsvpSpecs(handlers));
}
