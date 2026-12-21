import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import {
  birthdayMd,
  isMinor,
  normaliseAddress,
  normaliseEmail,
  normaliseGender,
  normaliseName,
  normalisePhone,
} from "../domain/person.js";
import { lockVisibleHousehold } from "./household-lock.js";
import { openHouseholdLabel } from "./household.js";
import { assertLabelFreeOfChildNames } from "./label-check.js";
import { derivePersonFieldKeys } from "./person-keys.js";
import { indexOf, seal } from "./person.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINOR_UPDATED = "people.minor.updated";

// The fields an edit may set. A field left out keeps its value (spec O2): only `clear` removes one.
const EDITABLE_FIELDS = [
  "givenName",
  "familyName",
  "dateOfBirth",
  "gender",
  "address",
  "email",
  "phone",
] as const;
// A name and a date of birth are never cleared. A full date of birth replaces a held year of birth.
const CLEARABLE_FIELDS = ["gender", "address", "email", "phone"] as const;

export type MinorEditFields = {
  givenName?: string;
  familyName?: string;
  dateOfBirth?: string;
  gender?: string;
  address?: string;
  email?: string;
  phone?: string;
};

export type MinorClearableField = (typeof CLEARABLE_FIELDS)[number];

export type UpdateMinorInput = {
  personId: string;
  version: number;
  fields: MinorEditFields;
  clear: readonly MinorClearableField[];
  actorUserId: string | null;
  now?: Date;
};

export type UpdateMinorResult = {
  version: number;
};

function isUniqueViolation(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && current.code === "23505") {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function checkShape(input: UpdateMinorInput): void {
  if (typeof input.personId !== "string" || !UUID_RE.test(input.personId)) {
    throw new PeopleError("invalid_input");
  }
  if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 1) {
    throw new PeopleError("invalid_input");
  }
  if (
    input.actorUserId !== null &&
    (typeof input.actorUserId !== "string" || !UUID_RE.test(input.actorUserId))
  ) {
    throw new PeopleError("invalid_input");
  }
  if (typeof input.fields !== "object" || input.fields === null) {
    throw new PeopleError("invalid_input");
  }
  if (!Array.isArray(input.clear)) {
    throw new PeopleError("invalid_input");
  }
  const fields: Record<string, unknown> = input.fields;
  for (const key of Object.keys(fields)) {
    if (!(EDITABLE_FIELDS as readonly string[]).includes(key)) {
      throw new PeopleError("invalid_input");
    }
  }
  const cleared = new Set<string>();
  for (const name of input.clear) {
    // A name or a date of birth in clear is refused here, whatever the caller sent.
    if (!(CLEARABLE_FIELDS as readonly string[]).includes(name) || cleared.has(name)) {
      throw new PeopleError("invalid_input");
    }
    cleared.add(name);
    if (fields[name] !== undefined) {
      throw new PeopleError("invalid_input");
    }
  }
}

// Edits one child (spec "Edit"). The family is locked FOR SHARE, then the child FOR UPDATE, so a
// rename of the family cannot pass the label check beside this edit, and a move cannot land in
// between. Every accepted save raises the version and writes one ids-only audit row.
export async function updateMinor(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: UpdateMinorInput,
): Promise<UpdateMinorResult> {
  checkShape(input);
  const now = input.now ?? new Date();
  const { personId, version, actorUserId } = input;
  const fields = input.fields;

  const givenName = fields.givenName === undefined ? undefined : normaliseName(fields.givenName);
  const familyName = fields.familyName === undefined ? undefined : normaliseName(fields.familyName);
  const gender = fields.gender === undefined ? undefined : normaliseGender(fields.gender);
  // A blank address is no value: it keeps the stored one, as a blank field does.
  const address =
    fields.address === undefined ? undefined : (normaliseAddress(fields.address) ?? undefined);
  const email = fields.email === undefined ? undefined : normaliseEmail(fields.email);
  const phone = fields.phone === undefined ? undefined : normalisePhone(fields.phone);
  if (fields.dateOfBirth !== undefined && !isMinor(fields.dateOfBirth, now)) {
    // Eighteen or over: an adult is added with Add adult, not edited into a family as a child.
    throw new PeopleError("invalid_date");
  }
  const dateOfBirth = fields.dateOfBirth;

  const touched =
    [givenName, familyName, dateOfBirth, gender, address, email, phone].some(
      (value) => value !== undefined,
    ) || input.clear.length > 0;
  if (!touched) {
    throw new PeopleError("invalid_input");
  }

  // The family, read without a lock first, so that its lock can be taken before the child's.
  const found = await tx<{ household_id: string | null }[]>`
    select household_id::text as household_id
    from app.persons
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and deleted_at is null
  `;
  const householdId = found[0]?.household_id ?? null;
  if (householdId === null) {
    throw new PeopleError("not_found");
  }
  await lockVisibleHousehold(tx, householdId);

  const locked = await tx<{ household_id: string | null; version: number }[]>`
    select household_id::text as household_id, version
    from app.persons
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and deleted_at is null
    for update
  `;
  const child = locked[0];
  if (child === undefined) {
    throw new PeopleError("not_found");
  }
  // A move between the first read and the lock changes the family: the caller reloads.
  if (child.household_id !== householdId || child.version !== version) {
    throw new PeopleError("version_conflict");
  }

  // A new given name may not be one the family's label holds (spec D5, O3). The label check counts
  // hidden children too (O2), so a restore is always safe.
  if (givenName !== undefined) {
    const family = await openHouseholdLabel(tx, kms, keyArn, householdId);
    if (family !== null && family.label !== null) {
      await assertLabelFreeOfChildNames(tx, kms, keyArn, {
        householdId,
        label: family.label,
        newChildGivenName: givenName,
      });
    }
  }

  // Every value is sealed under the family's key, with the labels createPerson uses for a child.
  const keys = await derivePersonFieldKeys(tx, kms, keyArn, { isMinor: true, householdId });
  const communityRows = await tx<{ id: string }[]>`
    select current_setting('app.community_id') as id
  `;
  const communityId = communityRows[0]?.id;
  if (communityId === undefined || communityId.length === 0) {
    throw new Error("tenant setting is missing");
  }
  const sealed = async (label: string, value: string): Promise<Uint8Array | null> =>
    seal(keys.enc, keys.keyId, personId, communityId, label, value);

  const givenBytes =
    givenName === undefined ? undefined : await sealed("people.given_name", givenName);
  const familyBytes =
    familyName === undefined ? undefined : await sealed("people.family_name", familyName);
  const dobBytes =
    dateOfBirth === undefined ? undefined : await sealed("people.date_of_birth", dateOfBirth);
  const genderBytes =
    gender !== undefined
      ? await sealed("people.person_gender", gender)
      : clearedValue("gender", input.clear);
  const addressBytes =
    address !== undefined
      ? await sealed("people.person_address", address)
      : clearedValue("address", input.clear);
  const emailBytes =
    email !== undefined ? await sealed("people.email", email) : clearedValue("email", input.clear);
  const phoneBytes =
    phone !== undefined ? await sealed("people.phone", phone) : clearedValue("phone", input.clear);
  const emailBidx =
    email !== undefined
      ? await indexOf(keys.bidx, "people.email", email)
      : clearedValue("email", input.clear);
  const phoneBidx =
    phone !== undefined
      ? await indexOf(keys.bidx, "people.phone", phone)
      : clearedValue("phone", input.clear);
  const monthDay = dateOfBirth === undefined ? undefined : birthdayMd(dateOfBirth);

  let newVersion = 0;
  try {
    await tx.savepoint("minor_update", async (sp) => {
      const givenClause =
        givenBytes !== undefined ? sp`, ${sp("given_name_restricted")} = ${givenBytes}` : sp``;
      const familyClause =
        familyBytes !== undefined ? sp`, ${sp("family_name_restricted")} = ${familyBytes}` : sp``;
      const dobClause =
        dobBytes !== undefined
          ? sp`, ${sp("date_of_birth")} = ${dobBytes}, birthday_md = ${monthDay ?? null}, age_basis = ${"date_of_birth"}, birth_year = null`
          : sp``;
      const genderClause =
        genderBytes !== undefined ? sp`, ${sp("gender")} = ${genderBytes}` : sp``;
      const addressClause =
        addressBytes !== undefined ? sp`, ${sp("address")} = ${addressBytes}` : sp``;
      const emailClause =
        emailBytes !== undefined
          ? sp`, ${sp("email")} = ${emailBytes}, ${sp("email_bidx")} = ${emailBidx ?? null}`
          : sp``;
      const phoneClause =
        phoneBytes !== undefined
          ? sp`, ${sp("phone")} = ${phoneBytes}, ${sp("phone_bidx")} = ${phoneBidx ?? null}`
          : sp``;

      const updated = await sp<{ version: number }[]>`
        update app.persons
        set
          version = version + 1
          ${givenClause}
          ${familyClause}
          ${dobClause}
          ${genderClause}
          ${addressClause}
          ${emailClause}
          ${phoneClause}
        where id = ${personId}::uuid
          and org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and is_minor = true
          and deleted_at is null
          and version = ${version}
        returning version
      `;
      if (updated[0] === undefined) {
        throw new PeopleError("version_conflict");
      }
      newVersion = updated[0].version;
    });
  } catch (error) {
    // The index is the family's own, so a clash is with a sibling. The code is all that leaves.
    if (isUniqueViolation(error)) {
      throw new PeopleError("duplicate_contact");
    }
    throw error;
  }

  await appendAuditEvent(tx, {
    actorKind: actorUserId === null ? "system" : "user",
    actorId: actorUserId,
    action: MINOR_UPDATED,
    purpose: MINOR_UPDATED,
    targetIds: [personId],
  });

  return { version: newVersion };
}

// A field named in clear is written as NULL; any other field is not in the statement at all.
function clearedValue(
  field: MinorClearableField,
  cleared: readonly MinorClearableField[],
): null | undefined {
  return cleared.includes(field) ? null : undefined;
}
