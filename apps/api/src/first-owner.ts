import { bootstrapOwner, findOwner } from "@community-hub/access";
import type { KmsPort } from "@community-hub/crypto";
import { withAppTransaction, type createPlatformSql } from "@community-hub/db";
import { findOrCreateUserByEmail, findUserByEmail } from "@community-hub/identity";

/** The `postgres` Sql type, taken from a db export so this package need not depend on `postgres`. */
type Sql = ReturnType<typeof createPlatformSql>;

export type FirstOwnerDeps = {
  /** Plain handles the caller opened once. This step never opens its own checkout. */
  app: Sql;
  identity: Sql;
  kms: KmsPort;
  keyArn: string;
  now: () => Date;
};

export type FirstOwnerInput = {
  orgId: string;
  communityId: string;
  email: string;
  /**
   * Runs inside the app transaction after the mark and before the owner grant, only
   * when this call is creating the owner. A throw rolls the grant back. The staging
   * proof path uses it to issue its chosen set-up code.
   */
  beforeGrant?: (userId: string) => Promise<void>;
};

/**
 * `created`: this call made the first owner. `same_owner`: this address already owns
 * the organisation (a retry). `other_owner`: a different address does. `in_use`: the
 * address already has a second factor, so nothing was written to the tenant.
 */
export type FirstOwnerOutcome = "created" | "same_owner" | "other_owner" | "in_use";

function isLostRace(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "AccessError" &&
    (error as { code?: unknown }).code === "already_bootstrapped"
  );
}

/**
 * The first-owner step shared by provision-owner and the ops create route
 * (ADR 0024 points 8 and 10). The mark happens inside `findOrCreateUserByEmail`
 * with `setupCodeRequired`, on the identity connection, before the organisation lock
 * is taken in `bootstrapOwner`, so the two locks never nest. This file never calls
 * `requireSetupCode` itself (pin 42).
 *
 * The caller owns the request context and the connections; the step opens neither.
 */
export async function bootstrapFirstOwner(
  deps: FirstOwnerDeps,
  input: FirstOwnerInput,
): Promise<FirstOwnerOutcome> {
  const scope = { orgId: input.orgId, communityId: input.communityId };
  const { email } = input;

  try {
    return await withAppTransaction(deps.app, scope, async (tx): Promise<FirstOwnerOutcome> => {
      // The existing-owner check runs before any create, so a second run naming a
      // different email refuses rather than creating a stray identity.users row.
      const owner = await findOwner(tx);
      if (owner === null) {
        const { userId, setupCode } = await findOrCreateUserByEmail(
          deps.identity,
          deps.kms,
          deps.keyArn,
          { email, setupCodeRequired: true },
        );
        if (setupCode === "in_use") {
          return "in_use";
        }
        if (input.beforeGrant !== undefined) {
          await input.beforeGrant(userId);
        }
        await bootstrapOwner(tx, { now: deps.now(), userId, actorUserId: userId });
        return "created";
      }
      // Read-only lookup only: never the create path.
      const found = await findUserByEmail(deps.identity, deps.kms, deps.keyArn, { email });
      return found !== null && found.userId === owner.userId ? "same_owner" : "other_owner";
    });
  } catch (error) {
    if (!isLostRace(error)) {
      throw error;
    }
  }

  // Lost a race to another first-owner call: its grant is committed, ours rolled back.
  // Read the owner again, with the same read-only lookup.
  return withAppTransaction(deps.app, scope, async (tx): Promise<FirstOwnerOutcome> => {
    const owner = await findOwner(tx);
    if (owner === null) {
      throw new Error("first_owner_race");
    }
    const found = await findUserByEmail(deps.identity, deps.kms, deps.keyArn, { email });
    return found !== null && found.userId === owner.userId ? "same_owner" : "other_owner";
  });
}
