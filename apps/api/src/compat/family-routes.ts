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

// The legacy family calls (spec 2026-12-20-mobile-family-members): list, add and remove. Each one
// reads the bearer token and the path's id, calls the member handler with the community from the
// host, and answers in Laravel's words. The rules (the session, the community binding, the limits,
// child or adult, the sealing) are the handler's and the people module's, and are not repeated
// here. Every answer carries `no-store`: `legacyJson` and `legacyError` set it.

export const FAMILY_UNAVAILABLE_MESSAGE = "Family members are not available.";
export const DAILY_LIMIT_MESSAGE =
  "Too many family members were added today. Please try again tomorrow.";
export const ADDED_MESSAGE = "Family member added successfully";
export const REMOVED_MESSAGE = "Family member removed successfully";
export const SELF_MESSAGE = "You cannot remove yourself from the family";
export const MEMBER_NOT_FOUND_MESSAGE = "Member not found in your family";
export const FAMILY_NOT_FOUND_MESSAGE = "Family not found";
export const GUARDIAN_MESSAGE =
  "This person cannot be removed in the app. Please contact your parish.";
const VALIDATION_MESSAGE = "Validation error";
const UNAUTHENTICATED_MESSAGE = "Unauthenticated.";
const UNAUTHORIZED_MESSAGE = "Unauthorized";

function unauthenticated(): Response {
  return legacyJson(401, { message: UNAUTHENTICATED_MESSAGE });
}

function unauthorized(): Response {
  return legacyError(401, UNAUTHORIZED_MESSAGE);
}

function unavailable(): Response {
  return legacyError(404, FAMILY_UNAVAILABLE_MESSAGE);
}

export function familySpecs(handlers: MemberHandlers): CompatSpec[] {
  const list: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.familyList({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    switch (result.kind) {
      case "list":
        return legacyJson(200, {
          success: true,
          data: {
            ...(result.familyId === null ? {} : { family_id: result.familyId }),
            family_name: result.familyName,
            members: result.members.map((person) => ({
              id: person.id,
              name: person.name,
              relationship: person.relationship,
              email: person.email,
              phone: person.phone,
              gender: person.gender,
              dob: person.dob,
              address: person.address,
              avatar_initials: person.avatarInitials,
            })),
          },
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

  const add: CompatSpec["run"] = async ({ request, community, address }) => {
    const body = await readLegacyBody(request);
    const result = await handlers.familyAdd({
      communityId: community.id,
      accessToken: bearer(request),
      body,
      address,
    });
    switch (result.kind) {
      case "added":
        return legacyJson(200, {
          success: true,
          message: ADDED_MESSAGE,
          data: { id: result.id, name: result.name, relationship: result.relationship },
        });
      case "invalid":
        return legacyJson(422, {
          success: false,
          message: VALIDATION_MESSAGE,
          errors: result.errors,
        });
      case "limit_reached":
        return legacyError(429, DAILY_LIMIT_MESSAGE);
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

  const remove: CompatSpec["run"] = async ({ request, community, params, address }) => {
    const result = await handlers.familyRemove({
      communityId: community.id,
      accessToken: bearer(request),
      memberId: params.id ?? "",
      address,
    });
    switch (result.kind) {
      case "removed":
        return legacyJson(200, { success: true, message: REMOVED_MESSAGE });
      case "self":
        return legacyError(403, SELF_MESSAGE);
      case "guardian":
        return legacyError(409, GUARDIAN_MESSAGE);
      case "not_found":
        return legacyError(404, MEMBER_NOT_FOUND_MESSAGE);
      case "family_not_found":
        return legacyError(404, FAMILY_NOT_FOUND_MESSAGE);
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
    { method: "GET", path: "/mobile-app/family-members", run: list },
    { method: "POST", path: "/mobile-app/family-members/add", run: add },
    { method: "DELETE", path: "/mobile-app/family-members/{id}", run: remove },
  ];
}

export function compatFamilyRoutes(deps: CompatDeps, handlers: MemberHandlers): GateRoute[] {
  return compatRoutes(deps, familySpecs(handlers));
}
