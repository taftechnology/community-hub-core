import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { parseUuid } from "../domain/role.js";
import { holdsAnyRole } from "./member-status.js";
import {
  authoriseSecondFactorReset,
  writeDenial,
  type AuthoriseSecondFactorResetResult,
} from "./second-factor-reset.js";

export type AppPasskeyResetInput = {
  readonly actorUserId: string;
  readonly targetUserId: string;
};

const RESET = "access.member.app_passkey_reset";

/**
 * Authorises "Reset app passkey" (ADR 0045 point 6) under the organisation lock: an organisation
 * owner or admin, for an app member of this organisation, meaning a `mobile_app` membership with no
 * role, as `readAppMember` shows it. Anyone else who is named is `not_found`. A refusal writes
 * `access.permission.denied` with this action's purpose and returns, so the row commits.
 */
export async function authoriseAppPasskeyReset(
  tx: AppTransaction,
  input: AppPasskeyResetInput,
): Promise<AuthoriseSecondFactorResetResult> {
  const actorUserId = parseUuid(input.actorUserId);
  const targetUserId = parseUuid(input.targetUserId);
  const authorised = await authoriseSecondFactorReset(tx, {
    actorUserId,
    targetUserId,
    purpose: RESET,
  });
  if (authorised !== "ok") {
    return authorised;
  }
  const rows = await tx<{ source: string }[]>`
    select source
    from app.organisation_members
    where org_id = current_setting('app.org_id')::uuid
      and user_id = ${targetUserId}::uuid
  `;
  if (rows[0]?.source !== "mobile_app" || (await holdsAnyRole(tx, targetUserId))) {
    await writeDenial(tx, actorUserId, targetUserId, RESET);
    return "not_found";
  }
  return "ok";
}

/** The one audit row of a reset, ids only. */
export async function recordAppPasskeyReset(
  tx: AppTransaction,
  input: AppPasskeyResetInput,
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: parseUuid(input.actorUserId),
    action: RESET,
    purpose: RESET,
    targetIds: [parseUuid(input.targetUserId)],
  });
}
