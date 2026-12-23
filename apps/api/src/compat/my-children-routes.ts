import { bearer } from "../auth-routes.js";
import type { GateRoute } from "../gate.js";
import type { MemberHandlers } from "../member-routes.js";
import {
  compatRoutes,
  legacyError,
  legacyJson,
  type CompatDeps,
  type CompatSpec,
} from "./router.js";
import { secondStepRefusal, stepCallerRefusal } from "./second-step-routes.js";

// A parent's own children (ADR 0045, spec 2026-12-22-my-children-in-the-app): list and remove, both
// behind the second step. The installed app's family calls are not changed: children stay out of
// them. The rules are the member handler's and the people module's.

export const CHILD_REMOVED_MESSAGE =
  "Your child's record was removed. Your parish can restore it for 30 days.";
export const CHILD_NOT_FOUND_MESSAGE = "Child not found";

export function myChildrenSpecs(handlers: MemberHandlers): CompatSpec[] {
  const list: CompatSpec["run"] = async ({ request, community, address }) => {
    const result = await handlers.myChildren({
      communityId: community.id,
      accessToken: bearer(request),
      address,
    });
    switch (result.kind) {
      case "children":
        return legacyJson(200, {
          success: true,
          data: {
            // The five fields and the id, named one by one: nothing else leaves.
            children: result.children.map((child) => ({
              id: child.id,
              name: child.name,
              relationship: child.relationship,
              date_of_birth: child.dateOfBirth,
              birth_year: child.birthYear,
              gender:
                child.gender === null
                  ? null
                  : `${child.gender.slice(0, 1).toUpperCase()}${child.gender.slice(1)}`,
            })),
          },
        });
      case "second_step_required":
        return secondStepRefusal(result.kind);
      default:
        return stepCallerRefusal(result.kind);
    }
  };

  const remove: CompatSpec["run"] = async ({ request, community, params, address }) => {
    const result = await handlers.myChildRemove({
      communityId: community.id,
      accessToken: bearer(request),
      childId: params.id ?? "",
      address,
    });
    switch (result.kind) {
      case "removed":
        return legacyJson(200, { success: true, message: CHILD_REMOVED_MESSAGE });
      case "not_found":
        return legacyError(404, CHILD_NOT_FOUND_MESSAGE);
      case "second_step_required":
        return secondStepRefusal(result.kind);
      default:
        return stepCallerRefusal(result.kind);
    }
  };

  return [
    { method: "GET", path: "/mobile-app/my-children", run: list },
    { method: "DELETE", path: "/mobile-app/my-children/{id}", run: remove },
  ];
}

export function compatMyChildrenRoutes(deps: CompatDeps, handlers: MemberHandlers): GateRoute[] {
  return compatRoutes(deps, myChildrenSpecs(handlers));
}
