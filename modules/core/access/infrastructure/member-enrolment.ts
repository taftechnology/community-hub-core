import type { AppTransaction } from "@community-hub/db";
import { findVisibleAdultByEmail } from "@community-hub/people";

import { AccessError } from "../domain/error.js";
import { parseUuid } from "../domain/role.js";
import { writeUserLink } from "./grants.js";
import { memberAccess, membershipStatus } from "./member-access.js";
import { insertMembership, isMember, lockOrganisation } from "./membership.js";

export type EnrolMemberInput = {
  readonly userId: string;
  /** The address index of the typed address, made by the caller with the community's key. */
  readonly emailBidx: Uint8Array;
  readonly now: Date;
};

export type EnrolMemberResult =
  | { readonly kind: "enrolled"; readonly personId: string }
  | { readonly kind: "blocked" }
  | { readonly kind: "no_contact" };

/**
 * Self-enrolment after a correct code (ADR 0039), under the organisation lock, in the caller's
 * scoped transaction:
 *
 * 1. An account already linked to a visible adult is enrolled through that link.
 * 2. A deactivated membership is `blocked`, and nothing is written.
 * 3. Otherwise the visible adult contact with the address is found by the address index only. With
 *    none, or with one already linked to another account, the answer is `no_contact`.
 * 4. The `mobile_app` membership is added first if the account has none, then the contact is
 *    linked. No role is granted.
 */
export async function enrolMember(
  tx: AppTransaction,
  input: EnrolMemberInput,
): Promise<EnrolMemberResult> {
  const userId = parseUuid(input.userId);
  await lockOrganisation(tx);

  const access = await memberAccess(tx, userId);
  if (access.kind === "ok") {
    return { kind: "enrolled", personId: access.personId };
  }
  if (access.kind === "blocked" || (await membershipStatus(tx, userId)) === "deactivated") {
    return { kind: "blocked" };
  }

  const contact = await findVisibleAdultByEmail(tx, { emailBidx: input.emailBidx });
  if (contact === null) {
    return { kind: "no_contact" };
  }

  if (!(await isMember(tx, userId))) {
    await insertMembership(tx, { userId, source: "mobile_app", now: input.now });
  }
  try {
    await writeUserLink(tx, {
      userId,
      personId: contact.personId,
      actorUserId: userId,
      skipDuplicate: true,
    });
  } catch (error) {
    if (error instanceof AccessError && error.code === "duplicate_link") {
      return { kind: "no_contact" };
    }
    throw error;
  }
  return { kind: "enrolled", personId: contact.personId };
}
