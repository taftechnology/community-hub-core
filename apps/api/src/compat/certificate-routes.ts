import { bearer } from "../auth-routes.js";
import type { GateRoute } from "../gate.js";
import type { MemberHandlers } from "../member-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  readLegacyBody,
  refusalAnswer,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";

// The legacy certificate calls (spec 2026-12-19-certifications): request a certificate, read the
// history, cancel a request. Each one reads the bearer token and the path's id, calls the member
// handler with the community from the host, and answers in Laravel's words. The rules (the session,
// the community binding, the limit, the child decision, the sealing) are the handler's and are not
// repeated here. Every answer carries `no-store`: `legacyJson` and `legacyError` set it.

export const CERTIFICATES_UNAVAILABLE_MESSAGE = "Certificate requests are not available.";
export const REQUEST_NOT_FOUND_MESSAGE = "Request not found";
export const NOT_CANCELLABLE_MESSAGE = "Can only cancel pending or processing requests";
export const CANCELLED_MESSAGE = "Request canceled successfully";
export const VALIDATION_MESSAGE = "Validation error";
export const UNAUTHENTICATED_MESSAGE = "Unauthenticated.";
export const UNAUTHORIZED_MESSAGE = "Unauthorized";

const FALLBACK_TIME_ZONE = "Australia/Sydney";

function unauthenticated(): Response {
  return legacyJson(401, { message: UNAUTHENTICATED_MESSAGE });
}

function unauthorized(): Response {
  return legacyError(401, UNAUTHORIZED_MESSAGE);
}

function unavailable(): Response {
  return legacyError(404, CERTIFICATES_UNAVAILABLE_MESSAGE);
}

/** `Y-m-d` of an instant, in the community's time zone (Sydney when the zone is unusable). */
export function certificateDate(at: Date, timeZone: string): string {
  const format = (zone: string): string =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(at);
  try {
    return format(timeZone);
  } catch {
    return format(FALLBACK_TIME_ZONE);
  }
}

export function certificateSpecs(handlers: MemberHandlers): CompatSpec[] {
  const create: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const result = await handlers.certificateRequest({
      communityId: community.id,
      accessToken: bearer(request),
      body,
      address,
    });
    switch (result.kind) {
      case "created":
        return legacyJson(200, {
          success: true,
          data: {
            id: result.id,
            reference_no: result.referenceNo,
            status: "PENDING",
            estimated_days: result.estimatedDays,
          },
        });
      case "invalid":
        return legacyJson(422, {
          success: false,
          message: VALIDATION_MESSAGE,
          errors: result.errors,
        });
      case "unauthenticated":
        return unauthenticated();
      case "unauthorized":
        return unauthorized();
      case "not_available":
        return unavailable();
      default:
        return refusalAnswer(result.kind);
    }
  };

  const history: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.certificateHistory({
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
            type: item.type,
            status: item.status,
            for: item.person,
            requested_at: certificateDate(item.createdAt, result.timeZone),
            reference_no: item.referenceNo,
            estimated_days: item.estimatedDays,
            download_url: item.downloadUrl,
          })),
        });
      case "unauthenticated":
        return unauthenticated();
      case "unauthorized":
        return unauthorized();
      case "not_available":
        return unavailable();
      default:
        return refusalAnswer(result.kind);
    }
  };

  const cancel: CompatSpec["run"] = async ({ request, community, params, address }) => {
    const result = await handlers.certificateCancel({
      communityId: community.id,
      accessToken: bearer(request),
      requestId: params.id ?? "",
      address,
    });
    switch (result.kind) {
      case "cancelled":
        return legacyJson(200, { success: true, message: CANCELLED_MESSAGE });
      case "not_found":
        return legacyError(404, REQUEST_NOT_FOUND_MESSAGE);
      case "not_cancellable":
        return legacyError(400, NOT_CANCELLABLE_MESSAGE);
      case "unauthenticated":
        return unauthenticated();
      case "unauthorized":
        return unauthorized();
      case "not_available":
        return unavailable();
      default:
        return refusalAnswer(result.kind);
    }
  };

  return [
    { method: "POST", path: "/mobile-app/certificate-request", run: create },
    { method: "GET", path: "/mobile-app/certificate-history", run: history },
    { method: "DELETE", path: "/mobile-app/certificate-requests/{id}", run: cancel },
  ];
}

export function compatCertificateRoutes(deps: CompatDeps, handlers: MemberHandlers): GateRoute[] {
  return compatRoutes(deps, certificateSpecs(handlers));
}
