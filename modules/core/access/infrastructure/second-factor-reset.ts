import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { parseUuid } from "../domain/role.js";
import { isMember, lockOrganisation } from "./membership.js";

const DENIED = "access.permission.denied";
const RESET = "access.second_factor.reset";

export type AuthoriseSecondFactorResetResult = "forbidden" | "self_reset" | "not_found" | "ok";

export type SecondFactorResetAccessInput = {
  readonly actorUserId: string;
  readonly targetUserId: string;
};

async function readOrganisationRoles(tx: AppTransaction, userId: string): Promise<Set<string>> {
  const rows = await tx<{ role_key: string }[]>`
    select role_key
    from app.organisation_role_grants
    where user_id = ${userId}::uuid
      and org_id = current_setting('app.org_id')::uuid
  `;
  return new Set(rows.map((row) => row.role_key));
}

async function writeDenial(
  tx: AppTransaction,
  actorUserId: string,
  targetUserId: string,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: DENIED,
    purpose: RESET,
    targetIds: [targetUserId],
  });
}

/**
 * Authorises a tenant admin second-factor reset inside the caller's `app` transaction. It takes
 * the organisation lock first, the same lock `grantRole`, `revokeRole` and `acceptInvitation` take,
 * so no organisation role of the resetter or the person changes until that transaction ends.
 * Refusals write committed denial rows and return a status rather than throwing.
 */
export async function authoriseSecondFactorReset(
  tx: AppTransaction,
  input: SecondFactorResetAccessInput,
): Promise<AuthoriseSecondFactorResetResult> {
  await lockOrganisation(tx);

  const actorUserId = parseUuid(input.actorUserId);
  const targetUserId = parseUuid(input.targetUserId);

  const actorRoles = await readOrganisationRoles(tx, actorUserId);
  const actorIsOwner = actorRoles.has("org_owner");
  const actorIsAdmin = actorRoles.has("org_admin");
  if (!actorIsOwner && !actorIsAdmin) {
    await writeDenial(tx, actorUserId, targetUserId);
    return "forbidden";
  }

  if (actorUserId.toLowerCase() === targetUserId.toLowerCase()) {
    await writeDenial(tx, actorUserId, targetUserId);
    return "self_reset";
  }

  if (!(await isMember(tx, targetUserId))) {
    await writeDenial(tx, actorUserId, targetUserId);
    return "not_found";
  }

  if (!actorIsOwner) {
    const targetRoles = await readOrganisationRoles(tx, targetUserId);
    if (targetRoles.has("org_owner")) {
      await writeDenial(tx, actorUserId, targetUserId);
      return "forbidden";
    }
  }

  return "ok";
}

/**
 * Checks via `app.user_in_other_organisation` whether `targetUserId` belongs to any
 * organisation outside the current `app.org_id` tenant scope.
 */
export async function targetInOtherOrganisation(
  tx: AppTransaction,
  targetUserId: string,
): Promise<boolean> {
  const parsedTargetUserId = parseUuid(targetUserId);
  const rows = await tx<{ other: boolean }[]>`
    select app.user_in_other_organisation(${parsedTargetUserId}::uuid) as other
  `;
  return rows[0]?.other ?? false;
}

/**
 * Writes the success audit row after an admin second-factor reset commits in identity.
 */
export async function recordAdminReset(
  tx: AppTransaction,
  input: SecondFactorResetAccessInput,
): Promise<void> {
  const actorUserId = parseUuid(input.actorUserId);
  const targetUserId = parseUuid(input.targetUserId);
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: RESET,
    purpose: RESET,
    targetIds: [targetUserId],
  });
}

/**
 * Writes the denial audit row when an admin reset returns `409 support_required`.
 */
export async function recordSupportRequired(
  tx: AppTransaction,
  input: SecondFactorResetAccessInput,
): Promise<void> {
  const actorUserId = parseUuid(input.actorUserId);
  const targetUserId = parseUuid(input.targetUserId);
  await writeDenial(tx, actorUserId, targetUserId);
}
