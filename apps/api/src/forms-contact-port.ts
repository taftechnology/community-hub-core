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
  recordPersonActivity,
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

export type ResolveContactDeps = Pick<FormContactDeps, "kms" | "keyArn" | "now" | "beforeCreate">;

export type ResolveContactInput = {
  /**
   * The given and family names to create a contact with. Null when the typed name has no usable
   * parts: the contact is then looked up and linked if one matches, and never created.
   */
  readonly names: { readonly given: string; readonly family: string } | null;
  /** Already null when its index was absent or refused: a value without an index is dropped. */
  readonly email: string | null;
  readonly phone: string | null;
  readonly address: string | null;
  readonly emailBidx: Uint8Array | null;
  readonly phoneBidx: Uint8Array | null;
  /** Where a new contact came from: a public form or RSVP, the newsletter, a volunteer or a member. */
  readonly source:
    "form" | "event_rsvp" | "newsletter" | "volunteer_application" | "membership" | "shop";
  /** Handed to the `beforeCreate` test hook. */
  readonly submissionId: string;
};

export type ResolvedContact =
  { readonly kind: "person"; readonly personId: string } | { readonly kind: "none" };

/**
 * The contact decision, once, inside the caller's transaction. It links an existing visible adult
 * and never changes it; a deleted contact, a minor, and any ambiguous match are neither linked nor
 * created. A new contact is made as the system, inside a savepoint, because the loser of a
 * unique-index race would otherwise abort the transaction. Without usable names it never creates.
 * It does not link a submission: the caller does, when it keeps the submission.
 */
export async function resolveContactIn(
  deps: ResolveContactDeps,
  tx: AppTransaction,
  input: ResolveContactInput,
): Promise<ResolvedContact> {
  if (input.email === null && input.phone === null) {
    return { kind: "none" };
  }
  const emailGiven = input.emailBidx !== null;
  const lookup = async (): Promise<Decision> => {
    const byEmail =
      input.emailBidx === null
        ? null
        : await findAdultByContact(tx, { emailBidx: input.emailBidx });
    const byPhone =
      input.phoneBidx === null
        ? null
        : await findAdultByContact(tx, { phoneBidx: input.phoneBidx });
    return decide(emailGiven, byEmail, byPhone);
  };
  let decision = await lookup();
  if (decision.kind === "create") {
    if (input.names === null) {
      return { kind: "none" };
    }
    const names = input.names;
    await deps.beforeCreate?.(input.submissionId);
    try {
      const made = await tx.savepoint("form_contact", async (inner) =>
        createPerson(inner as unknown as AppTransaction, deps.kms(), deps.keyArn, {
          now: deps.now(),
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: names.given,
          familyName: names.family,
          email: input.email,
          phone: input.phone,
          address: input.address,
          actorUserId: null,
          source: input.source,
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
  return decision.kind === "link"
    ? { kind: "person", personId: decision.personId }
    : { kind: "none" };
}

/**
 * Saves a contact for an adult's submission, after the answer, in its own transaction (see
 * `resolveContactIn` for the rules). When the submission is linked, the contact's Activity Logs get
 * one `form_submission` line in that transaction, so both commit or neither does. A submission
 * whose typed name does not split into two parts is dropped here before anything is looked up, as
 * it always was.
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
      // Guard (a): a typed email the people rules refused never links and never creates, even when
      // the phone matches a contact (RSVP does the same). An absent email keeps the phone rules.
      const typedEmail = (request.mapped.email ?? "").trim().length > 0;
      if (typedEmail && request.emailBidx === null) {
        return;
      }
      const names = namesOf(request);
      // A value whose index is null was absent or refused: it is dropped from the contact.
      const email = request.emailBidx === null ? null : (request.mapped.email ?? null);
      const phone = request.phoneBidx === null ? null : (request.mapped.phone ?? null);
      if (names === null || (email === null && phone === null)) {
        return;
      }
      await deps.checkout("app", (sql) =>
        withRequest({ requestId: newId() }, () =>
          withAppTransaction(sql as Parameters<typeof withAppTransaction>[0], scope, async (tx) => {
            let resolved: ResolvedContact;
            try {
              resolved = await resolveContactIn(deps, tx, {
                names,
                email,
                phone,
                address: request.mapped.address ?? null,
                emailBidx: request.emailBidx,
                phoneBidx: request.phoneBidx,
                source: "form",
                submissionId: request.submissionId,
              });
            } catch (error) {
              // Guard (b): a contact made and hidden, or a name the people rules refuse, between the
              // lookup and the create is a submission with no link, not an error. The savepoint has
              // already rolled back. Every other error still escapes to forms_contact_failed.
              if (
                error instanceof PeopleError &&
                (error.code === "duplicate_deleted" || error.code === "invalid_name")
              ) {
                return;
              }
              throw error;
            }
            if (
              resolved.kind === "person" &&
              (await linkContactIn(tx, request.submissionId, resolved.personId))
            ) {
              // The submission's id only. Timed after the contact is made, so that a new
              // contact's "Contact created" line comes first.
              await recordPersonActivity(tx, {
                personId: resolved.personId,
                kind: "form_submission",
                actorUserId: null,
                now: deps.now(),
                detail: { submissionId: request.submissionId },
              });
            }
          }),
        ),
      );
    },
  };
}
