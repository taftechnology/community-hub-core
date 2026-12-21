import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { decideFamilyMember } from "../domain/family-member.js";
import { PeopleError } from "../domain/error.js";
import {
  normaliseAddress,
  normaliseEmail,
  normaliseGender,
  normaliseName,
  normalisePhone,
  type PersonGender,
} from "../domain/person.js";
import { recordPersonActivity } from "./activity.js";
import { findDuplicateHolder } from "./duplicate-holder.js";
import { linkGuardian } from "./guardian.js";
import { createHousehold } from "./household.js";
import { moveAdult } from "./household-members.js";
import { communityFieldKeys } from "./person-keys.js";
import { createFamilyMemberPerson, indexOf } from "./person.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FAMILY_MEMBER_ADDED = "people.family.member_added";

// One parishioner may add this many people in 24 hours, removed ones included.
const ADD_LIMIT = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_LOCK_ATTEMPTS = 3;
// A label is at most 80 letters (normaliseName) and " Family" takes seven of them.
const LABEL_STEM_MAX = 73;

export type CallerFamily = {
  personId: string;
  version: number;
  givenName: string;
  familyName: string;
  /** The family the caller is in, deleted or not; null when the caller is in none. */
  householdId: string | null;
  /** Staff have deleted the family. It can still be restored, so it is reported and not replaced. */
  familyDeleted: boolean;
};

// Locks the caller's family, then the caller, the one order every path uses (ADR 0044 point 7):
// read the caller's family without a lock, lock that family, lock the caller and read the family
// again in the same statement. If the family changed in between, start again, at most three times,
// then fail with family_changed. A caller with no family is only locked; a second add by the same
// parishioner waits on that row and then finds the family the first one made.
//
// It does not use lockVisibleHousehold, which refuses a deleted family. A family staff have deleted
// is locked and reported, so delete my account (which needs the family locked) still works there.
// The caller is an adult who is not hidden, otherwise not_found.
export async function lockCallerFamilyIn(
  tx: AppTransaction,
  contactId: string,
  strength: "share" | "update",
): Promise<CallerFamily> {
  if (typeof contactId !== "string" || !UUID_RE.test(contactId)) {
    throw new PeopleError("invalid_input");
  }
  for (let attempt = 0; attempt < MAX_LOCK_ATTEMPTS; attempt += 1) {
    const first = await tx<{ household_id: string | null }[]>`
      select household_id::text as household_id
      from app.persons
      where id = ${contactId}::uuid
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and is_minor = false
        and deleted_at is null
    `;
    if (first[0] === undefined) {
      throw new PeopleError("not_found");
    }
    const read = first[0].household_id;
    let familyDeleted = false;
    if (read !== null) {
      const households =
        strength === "update"
          ? await tx<{ deleted: boolean }[]>`
              select deleted_at is not null as deleted
              from app.households
              where id = ${read}::uuid
                and org_id = current_setting('app.org_id')::uuid
                and community_id = current_setting('app.community_id')::uuid
              for update
            `
          : await tx<{ deleted: boolean }[]>`
              select deleted_at is not null as deleted
              from app.households
              where id = ${read}::uuid
                and org_id = current_setting('app.org_id')::uuid
                and community_id = current_setting('app.community_id')::uuid
              for share
            `;
      if (households[0] === undefined) {
        continue;
      }
      familyDeleted = households[0].deleted;
    }
    const locked = await tx<
      {
        id: string;
        version: number;
        household_id: string | null;
        given_name: string | null;
        family_name: string | null;
      }[]
    >`
      select id::text as id, version, household_id::text as household_id, given_name, family_name
      from app.persons
      where id = ${contactId}::uuid
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and is_minor = false
        and deleted_at is null
      for update
    `;
    const caller = locked[0];
    if (caller === undefined) {
      throw new PeopleError("not_found");
    }
    if (caller.household_id !== read) {
      continue;
    }
    return {
      personId: caller.id,
      version: caller.version,
      givenName: caller.given_name ?? "",
      familyName: caller.family_name ?? "",
      householdId: read,
      familyDeleted,
    };
  }
  throw new PeopleError("family_changed");
}

export type AddFamilyMemberInput = {
  now: Date;
  /** The signed-in account. It is the actor of every row this writes. */
  actorUserId: string;
  /** The account's linked contact: the parishioner adding. */
  callerPersonId: string;
  relationship: string;
  givenName: string;
  familyName: string;
  dateOfBirth?: string | null;
  birthYear?: number | null;
  isChild?: boolean | undefined;
  gender?: string | null;
  /** Kept for an adult only. For a child they are never read, stored, refused or audited. */
  email?: string | null;
  phone?: string | null;
  address?: string | null;
};

// The same value whether or not an email or a phone was left off for a clash: it holds no flag, and
// nothing about the values.
export type AddFamilyMemberResult = {
  personId: string;
  givenName: string;
  familyName: string;
  relationship: string;
  isChild: boolean;
};

function familyLabel(familyName: string): string | null {
  const stem = Array.from(familyName.trim()).slice(0, LABEL_STEM_MAX).join("").trim();
  // One-word names are registered with "-" as the family name. It is not a name to put on a family.
  return stem.length === 0 || stem === "-" ? null : `${stem} Family`;
}

function present(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

async function addedInLastDay(
  tx: AppTransaction,
  callerPersonId: string,
  now: Date,
): Promise<number> {
  const since = new Date(now.getTime() - DAY_MS);
  const rows = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.persons
    where added_by_person_id = ${callerPersonId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and created_at > ${since}
  `;
  return rows[0]?.count ?? 0;
}

// Adds one family member for a signed-in parishioner (ADR 0044). A refusal is a PeopleError with a
// code and nothing else: no value the parishioner sent is in it, a log or an audit row. The route
// owns the transaction, so a refusal rolls back every write below.
export async function addFamilyMemberIn(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: AddFamilyMemberInput,
): Promise<AddFamilyMemberResult> {
  if (
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    typeof input.callerPersonId !== "string" ||
    !UUID_RE.test(input.callerPersonId) ||
    typeof input.givenName !== "string" ||
    typeof input.familyName !== "string" ||
    typeof input.relationship !== "string"
  ) {
    throw new PeopleError("invalid_input");
  }
  const { now } = input;

  // 1. Everything that needs no lock and no row: child or adult, then each field.
  const decision = decideFamilyMember({
    dateOfBirth: present(input.dateOfBirth) ? input.dateOfBirth : null,
    birthYear: typeof input.birthYear === "number" ? input.birthYear : null,
    isChild: input.isChild,
    relationship: input.relationship,
    now,
  });
  if (decision.kind === "refused") {
    throw new PeopleError(decision.code);
  }
  const isChild = decision.kind !== "adult";
  const givenName = normaliseName(input.givenName);
  const familyName = normaliseName(input.familyName);
  let gender: PersonGender | null = null;
  if (present(input.gender)) {
    try {
      gender = normaliseGender(input.gender);
    } catch {
      throw new PeopleError("invalid_gender");
    }
  }
  // An adult's own details. A child's email, phone and address are not even looked at.
  let email: string | null = null;
  let phone: string | null = null;
  let address: string | null = null;
  if (!isChild) {
    email = present(input.email) ? normaliseEmail(input.email) : null;
    phone = present(input.phone) ? normalisePhone(input.phone) : null;
    if (present(input.address)) {
      try {
        address = normaliseAddress(input.address);
      } catch {
        throw new PeopleError("invalid_address");
      }
    }
  }
  const adultDate =
    decision.kind === "adult" && present(input.dateOfBirth) ? input.dateOfBirth : null;

  // 2. The locks: the caller's family, then the caller.
  const caller = await lockCallerFamilyIn(tx, input.callerPersonId, "share");
  if (caller.familyDeleted) {
    throw new PeopleError("family_deleted");
  }
  if ((await addedInLastDay(tx, caller.personId, now)) >= ADD_LIMIT) {
    throw new PeopleError("add_limit_reached");
  }

  // 3. A family for a caller with none, in the same transaction.
  let householdId = caller.householdId;
  if (householdId === null) {
    const made = await createHousehold(tx, kms, keyArn, {
      now,
      label: familyLabel(caller.familyName),
      actorUserId: input.actorUserId,
    });
    householdId = made.householdId;
    await moveAdult(tx, {
      personId: caller.personId,
      version: caller.version,
      householdId,
      actorUserId: input.actorUserId,
      now,
    });
  }

  // 4. The person.
  const base = {
    now,
    declaredAdult: !isChild,
    householdId,
    givenName,
    familyName,
    actorUserId: input.actorUserId,
    source: "mobile_app_family" as const,
  };
  const extras = {
    relationship: input.relationship,
    addedByPersonId: caller.personId,
    allowChildGender: true as const,
  };
  let personId: string;
  if (decision.kind === "adult") {
    // An email or a phone that another contact holds, a hidden one included, is left off and the
    // person is still added. The answer is the same either way.
    if (email !== null || phone !== null) {
      const keys = await communityFieldKeys(tx, kms, keyArn);
      if (email !== null) {
        const emailBidx = await indexOf(keys.bidx, "people.email", email);
        if (
          (await findDuplicateHolder(tx, { emailBidx, phoneBidx: null, excludePersonId: null })) !==
          null
        ) {
          email = null;
        }
      }
      if (phone !== null) {
        const phoneBidx = await indexOf(keys.bidx, "people.phone", phone);
        if (
          (await findDuplicateHolder(tx, { emailBidx: null, phoneBidx, excludePersonId: null })) !==
          null
        ) {
          phone = null;
        }
      }
    }
    // A clash made between the look and the insert (two adds at once) is dropped the same way.
    personId = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const created = await tx.savepoint("family_member_add", (inner) =>
          createFamilyMemberPerson(
            inner as unknown as AppTransaction,
            kms,
            keyArn,
            { ...base, dateOfBirth: adultDate, email, phone, gender, address },
            { ...extras, birthYear: null },
          ),
        );
        personId = created.personId;
        break;
      } catch (error) {
        if (!(error instanceof PeopleError) || attempt === 2) {
          throw error;
        }
        if (error.code === "duplicate_email" && email !== null) {
          email = null;
        } else if (error.code === "duplicate_phone" && phone !== null) {
          phone = null;
        } else if (error.code === "duplicate_deleted" && (email !== null || phone !== null)) {
          if (email !== null) {
            email = null;
          } else {
            phone = null;
          }
        } else {
          throw error;
        }
      }
    }
    // moveAdult writes household_left when this person is removed, so the join is written here, as
    // addAdult does. No household_moved audit row: people.family.member_added is the audit.
    await recordPersonActivity(tx, {
      personId,
      kind: "household_joined",
      actorUserId: input.actorUserId,
      now,
      detail: { householdId },
    });
  } else {
    const created = await createFamilyMemberPerson(
      tx,
      kms,
      keyArn,
      {
        ...base,
        dateOfBirth: decision.kind === "child_with_date" ? decision.dateOfBirth : null,
        email: null,
        phone: null,
        gender,
        address: null,
      },
      { ...extras, birthYear: decision.kind === "child_with_year" ? decision.birthYear : null },
    );
    personId = created.personId;
    // The parishioner is the child's guardian from the first moment, with every right but pickup.
    await linkGuardian(tx, {
      now,
      householdId,
      guardianPersonId: caller.personId,
      childPersonId: personId,
      consent: true,
      pickup: false,
      view: true,
      manage: true,
      actorUserId: input.actorUserId,
    });
  }

  // 5. Ids only: the family and the person added.
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: FAMILY_MEMBER_ADDED,
    purpose: FAMILY_MEMBER_ADDED,
    targetIds: [householdId, personId],
  });
  return { personId, givenName, familyName, relationship: input.relationship, isChild };
}
