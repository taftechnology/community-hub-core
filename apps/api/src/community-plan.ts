import { readSnapshot } from "@community-hub/entitlements";
import { evaluate } from "@community-hub/entitlements-eval";

import type { CommunityScope } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";

/** Whether the plan holds every key. A failed read throws, so it is never taken for a no. */
export async function planHolds(
  deps: { readonly checkout: Checkout<unknown>; readonly now: () => Date },
  scope: CommunityScope,
  keys: readonly string[],
): Promise<boolean> {
  const at = deps.now();
  const snapshot = await deps.checkout("platform", (sql) =>
    readSnapshot(sql as Parameters<typeof readSnapshot>[0], {
      organisationId: scope.orgId,
      communityId: scope.communityId,
      now: at,
    }),
  );
  return keys.every((key) => evaluate(snapshot, key, at).ok);
}
