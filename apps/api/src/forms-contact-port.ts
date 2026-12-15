import type { KmsPort } from "@community-hub/crypto";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  linkContactIn,
  splitFullName,
  type FormContactPort,
  type FormContactRequest,
} from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import {
  PeopleError,
  createPerson,
  findAdultByContact,
  type FoundAdult,
} from "@community-hub/people";

import type { Checkout } from "./checkout.js";
import { checkEntitlement, type EntitlementGuardDeps } from "./entitlement-guard.js";

export const DIRECTORY_ENTITLEMENT = "people.directory" as const;

export type FormContactDeps = {
  readonly checkout: Checkout<unknown>;
  readonly kms: () => KmsPort;
  readonly keyArn: string;
  readonly now: () => Date;
  readonly guardLog?: EntitlementGuardDeps["guardLog"];
  /** A test hook between the lookup and the create, to run two saves to the same point. */
  readonly beforeCreate?: (submissionId: string) => Promise<void>;
};

type Decision =
  | { readonly kind: "link"; readonly personId: string }
  | { readonly kind: "create" }
  | { readonly kind: "none" };

/**
 * The spec's no-link rules, once. `emailGiven` and `phoneGiven` say which index was made (an index
 * is null when the value was absent or refused by its normaliser).
 */
function decide(
  emailGiven: boolean,
  byEmail: FoundAdult | null,
  byPhone: FoundAdult | null,
): Decision {
  if (emailGiven) {
    if (byEmail !== null) {
      if (byEmail.hidden) {
        return { kind: "none" };
      }
      if (byPhone !== null && byPhone.personId !== byEmail.personId) {
        return { kind: "none" };
      }
      return { kind: "link", personId: byEmail.personId };
    }
    return byPhone === null ? { kind: "create" } : { kind: "none" };
  }
  if (byPhone === null) {
    return { kind: "create" };
  }
  return byPhone.hidden ? { kind: "none" } : { kind: "link", personId: byPhone.personId };
}

function namesOf(request: FormContactRequest): { given: string; family: string } | null {
  const { givenName, familyName, fullName } = request.mapped;
  if (givenName !== undefined && familyName !== undefined) {
    return { given: givenName, family: familyName };
  }
  if (fullName !== undefined) {
    const split = splitFullName(fullName);
    return split === null ? null : { given: split.first, family: split.last };
  }
  return null;
}

/**
 * Saves a contact for an adult's submission, after the answer, in its own transaction. It links
 * an existing visible adult and never changes it; a deleted contact, a minor, and any ambiguous
 * match are neither linked nor created. A new contact is made as the system, inside a savepoint,
 * because the loser of a unique-index race would otherwise abort the transaction.
 */
export function createFormContactPort(deps: FormContactDeps): FormContactPort {
  return {
    async saveContact(request) {
      const scope = { orgId: request.orgId, communityId: request.communityId };
      const entitled = await checkEntitlement(
        { checkout: deps.checkout, now: deps.now, guardLog: deps.guardLog },
        scope,
        DIRECTORY_ENTITLEMENT,
      );
      if (!entitled) {
        return;
      }
      const names = namesOf(request);
      // A value whose index is null was absent or refused: it is dropped from the contact.
      const email = request.emailBidx === null ? null : (request.mapped.email ?? null);
      const phone = request.phoneBidx === null ? null : (request.mapped.phone ?? null);
      if (names === null || (email === null && phone === null)) {
        return;
      }
      const emailGiven = request.emailBidx !== null;
      await deps.checkout("app", (sql) =>
        withRequest({ requestId: newId() }, () =>
          withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, async (tx) => {
            const lookup = async (): Promise<Decision> => {
              const byEmail =
                request.emailBidx === null
                  ? null
                  : await findAdultByContact(tx, { emailBidx: request.emailBidx });
              const byPhone =
                request.phoneBidx === null
                  ? null
                  : await findAdultByContact(tx, { phoneBidx: request.phoneBidx });
              return decide(emailGiven, byEmail, byPhone);
            };
            let decision = await lookup();
            if (decision.kind === "create") {
              await deps.beforeCreate?.(request.submissionId);
              try {
                const made = await tx.savepoint("form_contact", async (inner) =>
                  createPerson(inner as unknown as AppTransaction, deps.kms(), deps.keyArn, {
                    now: deps.now(),
                    declaredAdult: true,
                    householdId: null,
                    dateOfBirth: null,
                    givenName: names.given,
                    familyName: names.family,
                    email,
                    phone,
                    address: request.mapped.address ?? null,
                    actorUserId: null,
                    source: "form",
                  }),
                );
                decision = { kind: "link", personId: made.personId };
              } catch (error) {
                if (
                  !(error instanceof PeopleError) ||
                  (error.code !== "duplicate_email" && error.code !== "duplicate_phone")
                ) {
                  throw error;
                }
                // The other submission won the race. Look once more and link its contact.
                decision = await lookup();
                if (decision.kind === "create") {
                  decision = { kind: "none" };
                }
              }
            }
            if (decision.kind === "link") {
              await linkContactIn(tx, request.submissionId, decision.personId);
            }
          }),
        ),
      );
    },
  };
}
