import type { webcrypto } from "node:crypto";

import { blindIndex, decrypt, encrypt, type Ciphertext, type KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import { recordSuccess } from "@community-hub/usage";

import { PeopleError } from "../domain/error.js";
import {
  type AgeBasis,
  birthdayMd,
  normaliseAddress,
  normaliseEmail,
  normaliseGender,
  normaliseName,
  normalisePhone,
  type PersonGender,
  type PersonSource,
  type PersonStatus,
  resolveAge,
} from "../domain/person.js";
import { recordPersonActivity } from "./activity.js";
import { findDuplicateHolder } from "./duplicate-holder.js";
import { lockVisibleHousehold } from "./household-lock.js";
import { openHouseholdLabel } from "./household.js";
import { assertLabelFreeOfChildNames } from "./label-check.js";
import { derivePersonFieldKeys } from "./person-keys.js";

const PERSON_CREATED = "people.person.created";
const PERSON_READ = "people.person.read";

type PersonInput = {
  now: Date;
  declaredAdult: boolean;
  householdId: string | null;
  dateOfBirth: string | null;
  givenName: string;
  familyName: string;
  email: string | null;
  phone: string | null;
  gender?: PersonGender | null;
  address?: string | null;
  actorUserId: string | null;
  source?: PersonSource;
};

// What only the family-member path may set (spec: Family members in the app). createPerson, the
// door every other caller uses, refuses all four: a child's gender, and the three new columns.
export type FamilyMemberExtras = {
  /** A child's year of birth, when no full date is held. Never for an adult. */
  birthYear: number | null;
  /** One of the seven relationships. */
  relationship: string;
  /** The contact who added this person in the app. */
  addedByPersonId: string;
  /** A child's gender is kept for this path only. A child's address never is. */
  allowChildGender: true;
};

type StoredAdult = {
  id: string;
  household_id: string | null;
  version: number;
  status: string;
  source: string;
  age_basis: string;
  birthday_md: number | null;
  given_name: string | null;
  family_name: string | null;
  date_of_birth: Uint8Array | null;
  email: Uint8Array | null;
  phone: Uint8Array | null;
  gender: Uint8Array | null;
  address: Uint8Array | null;
};

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function asCiphertext(bytes: Uint8Array): Ciphertext {
  return bytes as never;
}

function ageBasisOf(value: string): AgeBasis {
  if (
    value === "date_of_birth" ||
    value === "birth_year" ||
    value === "declared_adult" ||
    value === "unknown"
  ) {
    return value;
  }
  throw new Error("age basis is missing");
}

function actor(actorUserId: string | null): {
  actorKind: "system" | "user";
  actorId: string | null;
} {
  if (actorUserId === null) {
    return { actorKind: "system", actorId: null };
  }
  return { actorKind: "user", actorId: actorUserId };
}

function duplicateError(error: unknown): PeopleError | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      "code" in current &&
      current.code === "23505" &&
      "constraint_name" in current &&
      typeof current.constraint_name === "string"
    ) {
      if (current.constraint_name.includes("email")) {
        return new PeopleError("duplicate_email");
      }
      if (current.constraint_name.includes("phone")) {
        return new PeopleError("duplicate_phone");
      }
      return undefined;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

async function setting(tx: AppTransaction, name: "app.community_id"): Promise<string> {
  const rows = await tx<{ value: string }[]>`
    select current_setting(${name}) as value
  `;
  const value = rows[0]?.value;
  if (value === undefined || value.length === 0) {
    throw new Error("tenant setting is missing");
  }
  return value;
}

async function requireHousehold(tx: AppTransaction, householdId: string): Promise<void> {
  await lockVisibleHousehold(tx, householdId);
}

export async function seal(
  enc: webcrypto.CryptoKey,
  keyId: string,
  personId: string,
  communityId: string,
  label: string,
  value: string | null,
): Promise<Uint8Array | null> {
  if (value === null) {
    return null;
  }
  const ciphertext = await encrypt(enc, new TextEncoder().encode(value), uuidToBytes(keyId), {
    tag: "chub/field/v1",
    label,
    rowId: uuidToBytes(personId),
    communityId: uuidToBytes(communityId),
  });
  const bytes: Uint8Array = ciphertext;
  return bytes;
}

export async function indexOf(
  bidx: webcrypto.CryptoKey,
  purpose: "people.email" | "people.phone",
  value: string | null,
): Promise<Uint8Array | null> {
  if (value === null) {
    return null;
  }
  const mac = await blindIndex(bidx, purpose, new TextEncoder().encode(value));
  const bytes: Uint8Array = mac;
  return bytes;
}

export async function openField(
  bytes: Uint8Array | null,
  enc: webcrypto.CryptoKey,
  personId: string,
  communityId: string,
  label: string,
): Promise<string | null> {
  if (bytes === null) {
    return null;
  }
  const plain = await decrypt(asCiphertext(bytes), async () => enc, {
    tag: "chub/field/v1",
    label,
    rowId: uuidToBytes(personId),
    communityId: uuidToBytes(communityId),
  });
  return new TextDecoder().decode(plain);
}

const FAMILY_ONLY_KEYS = ["birthYear", "relationship", "addedByPersonId", "allowChildGender"];

export async function createPerson(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: PersonInput,
): Promise<{ personId: string; isMinor: boolean }> {
  // The family-member path has its own door. A value for one of its fields here is a mistake.
  if (FAMILY_ONLY_KEYS.some((key) => key in (input as object))) {
    throw new PeopleError("invalid_input");
  }
  return insertPerson(tx, kms, keyArn, input, null);
}

// Reached only from addFamilyMemberIn (member-family.ts); not exported from public/.
export async function createFamilyMemberPerson(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: PersonInput,
  extras: FamilyMemberExtras,
): Promise<{ personId: string; isMinor: boolean }> {
  return insertPerson(tx, kms, keyArn, input, extras);
}

async function insertPerson(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: PersonInput,
  extras: FamilyMemberExtras | null,
): Promise<{ personId: string; isMinor: boolean }> {
  const birthYear = extras === null ? null : extras.birthYear;
  if (birthYear !== null && input.dateOfBirth !== null) {
    throw new PeopleError("invalid_input");
  }
  const age =
    birthYear !== null
      ? { isMinor: true, ageBasis: "birth_year" as AgeBasis }
      : resolveAge(input.dateOfBirth, input.declaredAdult, input.now);
  const minor = age.isMinor;
  const monthDay = birthdayMd(input.dateOfBirth);
  if (minor && input.householdId === null) {
    throw new PeopleError("household_required");
  }
  const childGenderAllowed = extras !== null && extras.allowChildGender;
  if (
    minor &&
    ((input.gender !== undefined && input.gender !== null && !childGenderAllowed) ||
      (input.address !== undefined && input.address !== null))
  ) {
    throw new PeopleError("invalid_input");
  }
  const givenName = normaliseName(input.givenName);
  const familyName = normaliseName(input.familyName);
  const email = input.email === null ? null : normaliseEmail(input.email);
  const phone = input.phone === null ? null : normalisePhone(input.phone);
  const gender =
    input.gender === undefined || input.gender === null ? null : normaliseGender(input.gender);
  const address =
    input.address === undefined || input.address === null ? null : normaliseAddress(input.address);
  if (input.householdId !== null) {
    await requireHousehold(tx, input.householdId);
  }
  // A child may not join a family whose label holds the child's given name (spec D5, O3). The
  // family is locked above, so the label read here still stands when the child is written.
  if (minor && input.householdId !== null) {
    const family = await openHouseholdLabel(tx, kms, keyArn, input.householdId);
    if (family !== null && family.label !== null) {
      await assertLabelFreeOfChildNames(tx, kms, keyArn, {
        householdId: input.householdId,
        label: family.label,
        newChildGivenName: givenName,
      });
    }
  }
  const personId = newId();
  const communityId = await setting(tx, "app.community_id");
  const keys = await derivePersonFieldKeys(tx, kms, keyArn, {
    isMinor: minor,
    householdId: input.householdId,
  });
  const keyId = minor ? input.householdId : communityId;
  if (keyId === null) {
    throw new PeopleError("household_required");
  }
  const fieldKeyId = (
    await (minor
      ? tx<{ id: string }[]>`
          select id::text as id from app.household_keys where household_id = ${keyId}::uuid
        `
      : tx<{ id: string }[]>`
          select id::text as id from app.community_keys where community_id = ${keyId}::uuid
        `)
  )[0]?.id;
  if (fieldKeyId === undefined) {
    throw new Error("field key is missing");
  }
  const givenRestricted = minor
    ? await seal(keys.enc, fieldKeyId, personId, communityId, "people.given_name", givenName)
    : null;
  const familyRestricted = minor
    ? await seal(keys.enc, fieldKeyId, personId, communityId, "people.family_name", familyName)
    : null;
  const dateOfBirth = await seal(
    keys.enc,
    fieldKeyId,
    personId,
    communityId,
    "people.date_of_birth",
    input.dateOfBirth,
  );
  const emailBytes = await seal(keys.enc, fieldKeyId, personId, communityId, "people.email", email);
  const phoneBytes = await seal(keys.enc, fieldKeyId, personId, communityId, "people.phone", phone);
  const genderBytes = await seal(
    keys.enc,
    fieldKeyId,
    personId,
    communityId,
    "people.person_gender",
    gender,
  );
  const addressBytes = await seal(
    keys.enc,
    fieldKeyId,
    personId,
    communityId,
    "people.person_address",
    address,
  );
  const birthYearBytes =
    birthYear === null
      ? null
      : await seal(
          keys.enc,
          fieldKeyId,
          personId,
          communityId,
          "people.birth_year",
          String(birthYear),
        );
  const relationshipBytes =
    extras === null
      ? null
      : await seal(
          keys.enc,
          fieldKeyId,
          personId,
          communityId,
          "people.relationship",
          extras.relationship,
        );
  const addedBy = extras === null ? null : extras.addedByPersonId;
  const emailBidx = await indexOf(keys.bidx, "people.email", email);
  const phoneBidx = await indexOf(keys.bidx, "people.phone", phone);
  const clearGiven = minor ? null : givenName;
  const clearFamily = minor ? null : familyName;
  const source: PersonSource = input.source ?? "manual";
  try {
    await tx.savepoint("person_insert", async (sp) => {
      await sp`
        insert into app.persons (
          id, org_id, community_id, household_id, is_minor, age_basis, birthday_md,
          given_name, family_name, given_name_restricted, family_name_restricted,
          date_of_birth, email, email_bidx, phone, phone_bidx,
          gender, address,
          birth_year, relationship, added_by_person_id,
          source, created_at
        ) values (
          ${personId}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${input.householdId}::uuid,
          ${minor},
          ${age.ageBasis},
          ${monthDay},
          ${clearGiven},
          ${clearFamily},
          ${givenRestricted},
          ${familyRestricted},
          ${dateOfBirth},
          ${emailBytes},
          ${emailBidx},
          ${phoneBytes},
          ${phoneBidx},
          ${genderBytes},
          ${addressBytes},
          ${birthYearBytes},
          ${relationshipBytes},
          ${addedBy}::uuid,
          ${source},
          ${input.now}
        )
      `;
      await recordPersonActivity(sp, {
        personId,
        kind: "created",
        actorUserId: input.actorUserId,
        now: input.now,
      });
    });
  } catch (error) {
    const duplicate = duplicateError(error);
    if (duplicate !== undefined) {
      const holder = await findDuplicateHolder(tx, {
        emailBidx,
        phoneBidx,
        excludePersonId: null,
      });
      if (holder?.hidden === true) {
        throw new PeopleError("duplicate_deleted");
      }
      throw duplicate;
    }
    throw error;
  }
  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: PERSON_CREATED,
    purpose: PERSON_CREATED,
    targetIds: [personId],
  });
  await recordSuccess(tx, "people.directory", input.now);
  return { personId, isMinor: minor };
}

export type AdultReadPersonResult = {
  personId: string;
  householdId: string | null;
  isMinor: false;
  ageBasis: AgeBasis;
  birthdayMd: number | null;
  givenName: string;
  familyName: string;
  email: string | null;
  phone: string | null;
  dateOfBirth: string | null;
  gender: PersonGender | null;
  address: string | null;
  version: number;
  status: PersonStatus;
  source: PersonSource;
};

// An adult, or null. A minor is answered as a person that does not exist: no function reads a
// child's fields except the Community Admin's View (ADR 0017), so nothing here opens a household
// key or decrypts a child's value, and nothing is audited as read.
export type ReadPersonResult = AdultReadPersonResult | null;

export async function readPerson(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: { personId: string; actorUserId: string | null },
): Promise<ReadPersonResult> {
  // is_minor = false is in the query, so a child's row is never loaded: its ciphertext and its
  // household key stay shut, and the answer is the same null as for a person that is not there.
  const rows = await tx<StoredAdult[]>`
    select
      p.id::text as id,
      case
        when h.id is not null then p.household_id::text
        else null
      end as household_id,
      p.version,
      p.status,
      p.source,
      p.age_basis,
      p.birthday_md,
      p.given_name,
      p.family_name,
      p.date_of_birth,
      p.email,
      p.phone,
      p.gender,
      p.address
    from app.persons p
    left join app.households h
      on h.id = p.household_id
      and h.org_id = current_setting('app.org_id')::uuid
      and h.community_id = current_setting('app.community_id')::uuid
      and h.deleted_at is null
    where p.id = ${input.personId}::uuid
      and p.is_minor = false
      and p.deleted_at is null
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  const communityId = await setting(tx, "app.community_id");
  const keys = await derivePersonFieldKeys(tx, kms, keyArn, {
    isMinor: false,
    householdId: row.household_id,
  });
  const givenName = row.given_name;
  const familyName = row.family_name;
  if (givenName === null || familyName === null) {
    throw new Error("person name is missing");
  }
  const email = await openField(row.email, keys.enc, row.id, communityId, "people.email");
  const phone = await openField(row.phone, keys.enc, row.id, communityId, "people.phone");
  const dateOfBirth = await openField(
    row.date_of_birth,
    keys.enc,
    row.id,
    communityId,
    "people.date_of_birth",
  );
  const rawGender = await openField(
    row.gender,
    keys.enc,
    row.id,
    communityId,
    "people.person_gender",
  );
  const gender = rawGender === null ? null : normaliseGender(rawGender);
  const address = await openField(
    row.address,
    keys.enc,
    row.id,
    communityId,
    "people.person_address",
  );
  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: PERSON_READ,
    purpose: PERSON_READ,
    targetIds: [row.id],
  });
  return {
    personId: row.id,
    householdId: row.household_id,
    isMinor: false,
    ageBasis: ageBasisOf(row.age_basis),
    birthdayMd: row.birthday_md,
    givenName,
    familyName,
    email,
    phone,
    dateOfBirth,
    gender,
    address,
    version: row.version,
    status: row.status as PersonStatus,
    source: row.source as PersonSource,
  };
}
