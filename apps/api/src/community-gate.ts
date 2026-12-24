import type { CommunityBlock } from "@community-hub/communications";
import { readSnapshot } from "@community-hub/entitlements";
import { evaluate } from "@community-hub/entitlements-eval";
import { readCommunityName } from "@community-hub/tenancy";

import { assertCommunityWritable, type CommunityScope, writeRefusal } from "./billing-guard.js";
import type { Checkout } from "./checkout.js";
import { COMMUNITY_NAME_FALLBACK } from "./forms-mail.js";

// What both senders ask about a community before they send: whether it may, and its name.

// Why the community can't send, or null; `keys` are what its plan must hold. A failed read throws:
// it must never stop a message, as the routes' entitlement guard, which answers "no" to any error,
// would.
export async function blockedReason(
  checkout: Checkout<unknown>,
  now: () => Date,
  scope: CommunityScope,
  keys: readonly string[],
): Promise<CommunityBlock | null> {
  try {
    await assertCommunityWritable({ checkout, now }, scope);
  } catch (error) {
    const status = writeRefusal(error)?.status;
    if (status === 402) {
      return "read_only";
    }
    if (status === 423) {
      return "suspended";
    }
    throw error;
  }
  const at = now();
  const snapshot = await checkout("platform", (sql) =>
    readSnapshot(sql as Parameters<typeof readSnapshot>[0], {
      organisationId: scope.orgId,
      communityId: scope.communityId,
      now: at,
    }),
  );
  return keys.every((key) => evaluate(snapshot, key, at).ok) ? null : "no_plan";
}

// The community's own name, for one with no Site Title.
export async function recordedCommunityName(
  checkout: Checkout<unknown>,
  scope: CommunityScope,
): Promise<string> {
  const name = await checkout("platform", (sql) =>
    readCommunityName(sql as Parameters<typeof readCommunityName>[0], scope.communityId),
  );
  return name ?? COMMUNITY_NAME_FALLBACK;
}
