import { withAppTransaction } from "@community-hub/db";
import { purgeDeletedHouseholds, purgeDeletedLifeEvents } from "@community-hub/people";

import { type CommunityScope, guardWrite } from "./billing-guard.js";
import { errorClassFor, sweepFiles, type SweepDeps } from "./contact-sweep.js";
import type { RouteContext } from "./gate.js";

// One call purges at most this many households, and this many life events; the people functions
// refuse more than 50.
const SWEEP_LIMIT = 50;

// Permanently deletes the community's families and life events that have been hidden for 720 hours
// or more.
// Called by the household routes after a permitted 200 (household list, Deleted list, delete, restore),
// once the route's own transaction has committed, and awaited before the response returns.
// A purge that erased anything may have marked a life event's photos, so the files sweep follows.
// It never changes the route's answer: a read-only community, a failed billing check and a
// failed purge all return quietly, and a failure is logged by error class only.
export async function sweepDeletedHouseholds(
  deps: SweepDeps,
  scope: CommunityScope,
  userId: string,
  context: RouteContext,
): Promise<void> {
  // A suspended community's deleted families are still purged on schedule (spec D3, setting 10).
  // Billing read-only still stops it.
  const blocked = await guardWrite(
    deps,
    scope,
    userId,
    {
      billing: "write",
      pattern: context.pattern,
    },
    { suspension: "ignore" },
  );
  if (blocked !== null) {
    return;
  }

  // Each purge in its own transaction, so one failing does not stop the other.
  let erased = false;
  for (const purge of [purgeDeletedHouseholds, purgeDeletedLifeEvents]) {
    try {
      const ids = await deps.checkout("app", (sql) =>
        withAppTransaction(sql, scope, (tx) => purge(tx, SWEEP_LIMIT)),
      );
      erased ||= ids.length > 0;
    } catch (error) {
      deps.log("family_sweep_failed", {
        errorClass: errorClassFor(error),
        path: context.pattern,
      });
    }
  }
  if (erased) {
    await sweepFiles(deps, scope, context.pattern);
  }
}
