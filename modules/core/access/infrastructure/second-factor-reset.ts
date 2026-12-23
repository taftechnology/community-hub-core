import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { parseUuid } from "../domain/role.js";
import { isMember, lockOrganisation } from "./membership.js";

const DENIED = "access.permission.denied";
const RESET = "access.second_factor.reset";
const SETUP_CODE_ISSUE = "access.setup_code.issue";
const SETUP_CODE_ISSUED = "access.setup_code.issued";

export type AuthoriseSecondFactorResetResult = "forbidden" | "self_reset" | "not_found" | "ok";

/** The purpose a denial row carries: the reset's by default, or another org-member action's. */
export type SecondFactorAccessPurpose =
  | typeof RESET
  | typeof SETUP_CODE_ISSUE
  | "access.member.deactivated"
  | "access.member.reactivated"
  | "access.member.removed"
  | "access.member.app_passkey_reset";

export type SecondFactorResetAccessInput = {
  readonly actorUserId: string;
  readonly targetUserId: string;
  readonly purpose?: SecondFactorAccessPurpose | undefined;
};

async function readOrganisationRoles(
  tx: AppTransaction,
  userId: string,
  activeOnly: boolean,
): Promise<Set<string>> {
  const rows = activeOnly
    ? await tx<{ role_key: string }[]>`
        select organisation_role_grants.role_key
        from app.organisation_role_grants
        join app.organisation_members
          on organisation_members.org_id = organisation_role_grants.org_id
         and organisation_members.user_id = organisation_role_grants.user_id
         and organisation_members.status = 'active'
        where organisation_role_grants.user_id = ${userId}::uuid
          and organisation_role_grants.org_id = current_setting('app.org_id')::uuid
      `
    : await tx<{ role_key: string }[]>`
        select role_key
        from app.organisation_role_grants
        where user_id = ${userId}::uuid
          and org_id = current_setting('app.org_id')::uuid
      `;
  return new Set(rows.map((row) => row.role_key));
}

export async function writeDenial(
  tx: AppTransaction,
  actorUserId: string,
  targetUserId: string,
  purpose: SecondFactorAccessPurpose,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: DENIED,
    purpose,
    targetIds: [targetUserId],
  });
}

/**
 * Authorises a tenant admin second-factor reset, or a set-up code issue (`purpose`), inside the
 * caller's `app` transaction. It takes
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
  const purpose = input.purpose ?? RESET;

  const actorRoles = await readOrganisationRoles(tx, actorUserId, true);
  const actorIsOwner = actorRoles.has("org_owner");
  const actorIsAdmin = actorRoles.has("org_admin");
  if (!actorIsOwner && !actorIsAdmin) {
    await writeDenial(tx, actorUserId, targetUserId, purpose);
    return "forbidden";
  }

  if (actorUserId.toLowerCase() === targetUserId.toLowerCase()) {
    await writeDenial(tx, actorUserId, targetUserId, purpose);
    return "self_reset";
  }

  if (!(await isMember(tx, targetUserId))) {
    await writeDenial(tx, actorUserId, targetUserId, purpose);
    return "not_found";
  }

  if (!actorIsOwner) {
    const targetRoles = await readOrganisationRoles(tx, targetUserId, false);
    if (targetRoles.has("org_owner")) {
      await writeDenial(tx, actorUserId, targetUserId, purpose);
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
 * Writes the denial audit row when an admin reset, or a set-up code issue, returns
 * `409 support_required`. The purpose is the reset's unless the input names the issue's.
 */
export async function recordSupportRequired(
  tx: AppTransaction,
  input: SecondFactorResetAccessInput,
): Promise<void> {
  const actorUserId = parseUuid(input.actorUserId);
  const targetUserId = parseUuid(input.targetUserId);
  await writeDenial(tx, actorUserId, targetUserId, input.purpose ?? RESET);
}

/**
 * Writes the success audit row after a set-up code issue commits in identity. Ids only: never the
 * code.
 */
export async function recordSetupCodeIssued(
  tx: AppTransaction,
  input: SecondFactorResetAccessInput,
): Promise<void> {
  const actorUserId = parseUuid(input.actorUserId);
  const targetUserId = parseUuid(input.targetUserId);
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: SETUP_CODE_ISSUED,
    purpose: SETUP_CODE_ISSUE,
    targetIds: [targetUserId],
  });
}
