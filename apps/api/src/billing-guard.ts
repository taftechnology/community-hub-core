import { withAppTransaction } from "@community-hub/db";
import { holdsAnyGrant } from "@community-hub/access";
import { assertWritable, BillingReadOnly } from "@community-hub/billing";
import { type readSession } from "@community-hub/identity";
import { isCommunitySuspended } from "@community-hub/tenancy";
import type { RouteContext } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import type { Checkout } from "./checkout.js";

type GuardSql = Parameters<typeof readSession>[0];

export type BillingGuardDeps = {
  readonly checkout: Checkout<unknown>;
  readonly now: () => Date;
  readonly guardLog: (message: string, fields: BillingLogFields) => void;
};

export type CommunityScope = {
  readonly orgId: string;
  readonly communityId: string;
};

// Raised for a write to a suspended community (spec D3). It is raised only after billing has passed,
// so a community that is both read-only for billing and suspended answers 402.
export class CommunitySuspended extends Error {
  constructor() {
    super("Community is suspended");
    this.name = "CommunitySuspended";
  }
}

// `suspension: "ignore"` is for the retention sweeps only: a suspended community's deleted records
// are still purged on schedule, and billing read-only still stops them as it does today.
// `always: true` is for a support caller (ADR 0034). It holds no tenant grant, so the grant check
// below would skip the guard and let a support write into a read-only or suspended community.
export type WritableOptions = {
  readonly suspension?: "enforce" | "ignore";
  readonly always?: boolean;
};

// The one question every staff write asks of a community: may it change? Billing read-only first
// (BillingReadOnly, 402), then suspension (CommunitySuspended, 423). It is per community: the
// suspension read names the community and its organisation, so a sibling community is unaffected.
export async function assertCommunityWritable(
  deps: Pick<BillingGuardDeps, "checkout" | "now">,
  scope: CommunityScope,
  options: WritableOptions = {},
): Promise<void> {
  await deps.checkout("platform", async (sql) => {
    await assertWritable(sql as GuardSql, scope.orgId, deps.now());
    if (options.suspension !== "ignore" && (await isCommunitySuspended(sql as never, scope))) {
      throw new CommunitySuspended();
    }
  });
}

// The answer for a refused write: 402 with no body for billing, 423 with the one error code for
// suspension. Anything else is not a refusal and is left to the caller.
export function writeRefusal(error: unknown): Response | null {
  if (
    error instanceof BillingReadOnly ||
    (error instanceof Error && error.name === "BillingReadOnly")
  ) {
    return new Response(null, { status: 402 });
  }
  if (
    error instanceof CommunitySuspended ||
    (error instanceof Error && error.name === "CommunitySuspended")
  ) {
    return Response.json({ error: "community_suspended" }, { status: 423 });
  }
  return null;
}

// The same question for work that nobody asked for, such as publishing on time: a community that
// may not change is left alone. A read that fails is thrown, not answered.
export async function canWrite(
  deps: Pick<BillingGuardDeps, "checkout" | "now">,
  scope: CommunityScope,
): Promise<boolean> {
  try {
    await assertCommunityWritable(deps, scope);
    return true;
  } catch (error) {
    if (writeRefusal(error) !== null) {
      return false;
    }
    throw error;
  }
}

export async function guardWrite(
  deps: BillingGuardDeps,
  scope: CommunityScope,
  userId: string,
  context: RouteContext,
  options: WritableOptions = {},
): Promise<Response | null> {
  if (context.billing !== "write") {
    return null;
  }

  try {
    const hasGrant =
      options.always === true ||
      (await deps.checkout("app", (sql) =>
        withAppTransaction(sql as GuardSql, scope, (tx) => holdsAnyGrant(tx, userId)),
      ));
    if (!hasGrant) {
      return null;
    }

    await assertCommunityWritable(deps, scope, options);
    return null;
  } catch (error) {
    const refusal = writeRefusal(error);
    if (refusal !== null) {
      deps.guardLog(refusal.status === 402 ? "billing_write_blocked" : "community_write_blocked", {
        path: context.pattern,
        organisationId: scope.orgId,
      });
      return refusal;
    }
    return new Response(null, { status: 503 });
  }
}
