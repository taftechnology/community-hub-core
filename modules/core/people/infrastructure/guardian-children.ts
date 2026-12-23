import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import { civilAgeOn, normaliseGender, sydneyYear, type PersonGender } from "../domain/person.js";
import { lockCallerFamilyIn } from "./member-family.js";
import { hideMinor } from "./minor-delete.js";
import { derivePersonFieldKeys, type PersonFieldKeys } from "./person-keys.js";
import { openField } from "./person.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUARDIAN_VIEWED = "people.minor.guardian_viewed";
const GUARDIAN_REMOVED = "people.minor.guardian_removed";
const PERMISSION_DENIED = "people.permission.denied";

const LIST_LIMIT = 50;
// A child added by staff has no relationship stored.
const NO_RELATIONSHIP = "Child";

export type ListOwnChildrenInput = {
  now: Date;
  /** The signed-in account. It is the actor of the audit row. */
  actorUserId: string;
  /** The account's linked contact: the guardian. */
  callerPersonId: string;
};

export type OwnChild = {
  id: string;
  name: string;
  /** The stored word, or "Child" when none is stored. */
  relationship: string;
  /** YYYY-MM-DD, or null. */
  dateOfBirth: string | null;
  /** Only when there is no date of birth. */
  birthYear: number | null;
  gender: PersonGender | null;
};

export type ListOwnChildrenResult = { children: OwnChild[] };

export type RemoveOwnChildInput = {
  now: Date;
  /** The signed-in account. It is the actor of every row this writes. */
  actorUserId: string;
  /** The account's linked contact: the guardian. */
  callerPersonId: string;
  /** The id that was sent. */
  childPersonId: string;
};

export type RemoveOwnChildResult =
  { kind: "removed"; personId: string } | { kind: "refused"; code: "not_found" };

type ChildRow = {
  id: string;
  household_id: string;
  community_id: string;
  version: number;
  given_name_restricted: Uint8Array | null;
  family_name_restricted: Uint8Array | null;
  relationship: Uint8Array | null;
  age_basis: string;
  date_of_birth: Uint8Array | null;
  birth_year: Uint8Array | null;
  gender: Uint8Array | null;
};

type Age = { dateOfBirth: string | null; birthYear: number | null };

// The children the caller is a guardian of with `view`: the caller's own link, the link's family
// equal to the child's family (no foreign key holds them together), the child and the family not
// hidden. Oldest record first. With `childId` it is that one child, and with `lock` the child's row
// is locked, so a staff edit made meanwhile is read and is no conflict.
//
// It has no SQL limit on purpose: who is 18 is inside encrypted fields, so a limit here would let
// an adult's row take the place of a child's.
async function readOwnChildRows(
  tx: AppTransaction,
  callerPersonId: string,
  options: { childId: string | null; lock: boolean },
): Promise<ChildRow[]> {
  return tx<ChildRow[]>`
    select c.id::text as id, c.household_id::text as household_id,
      c.community_id::text as community_id, c.version,
      c.given_name_restricted, c.family_name_restricted, c.relationship,
      c.age_basis, c.date_of_birth, c.birth_year, c.gender
    from app.guardian_links l
    join app.persons c
      on c.id = l.child_person_id
     and c.household_id = l.household_id
     and c.org_id = l.org_id
     and c.community_id = l.community_id
    join app.households h
      on h.id = c.household_id
     and h.org_id = c.org_id
     and h.community_id = c.community_id
    where l.guardian_person_id = ${callerPersonId}::uuid
      and l.view = true
      and l.org_id = current_setting('app.org_id')::uuid
      and l.community_id = current_setting('app.community_id')::uuid
      and c.is_minor = true
      and c.deleted_at is null
      and h.deleted_at is null
      and (${options.childId}::uuid is null or c.id = ${options.childId}::uuid)
    order by c.created_at asc, c.id asc
    ${options.lock ? tx`for update of c` : tx``}
  `;
}

// The child's date or year of birth, opened, or null when they are 18 or over (ADR 0044 point 5):
// by date, on the Sydney date; by year, from 1 January after the year they turn 18. A child with
// neither is a child. A date that cannot be read as one is not shown.
async function openAgeIfChild(
  row: ChildRow,
  keys: PersonFieldKeys,
  now: Date,
): Promise<Age | null> {
  if (row.age_basis === "birth_year") {
    const year = await openField(
      row.birth_year,
      keys.enc,
      row.id,
      row.community_id,
      "people.birth_year",
    );
    const birthYear = year === null ? null : Number(year);
    if (birthYear !== null && birthYear < sydneyYear(now) - 18) {
      return null;
    }
    return { dateOfBirth: null, birthYear };
  }
  const dateOfBirth = await openField(
    row.date_of_birth,
    keys.enc,
    row.id,
    row.community_id,
    "people.date_of_birth",
  );
  if (dateOfBirth !== null) {
    const age = civilAgeOn(dateOfBirth, now);
    if (age.kind === "invalid" || (age.kind === "age" && age.years >= 18)) {
      return null;
    }
  }
  return { dateOfBirth, birthYear: null };
}

async function openChild(row: ChildRow, keys: PersonFieldKeys, age: Age): Promise<OwnChild> {
  const open = (bytes: Uint8Array | null, label: string) =>
    openField(bytes, keys.enc, row.id, row.community_id, label);
  const given = (await open(row.given_name_restricted, "people.given_name")) ?? "";
  const family = ((await open(row.family_name_restricted, "people.family_name")) ?? "").trim();
  const relationship = await open(row.relationship, "people.relationship");
  const gender = await open(row.gender, "people.person_gender");
  return {
    id: row.id,
    // A one-word name is stored with "-" as the family name; it is not part of the name.
    name: `${given.trim()} ${family === "-" ? "" : family}`.trim(),
    relationship:
      relationship === null || relationship.length === 0 ? NO_RELATIONSHIP : relationship,
    ...age,
    gender: gender === null ? null : normaliseGender(gender),
  };
}

function householdKeys(tx: AppTransaction, kms: KmsPort, keyArn: string, row: ChildRow) {
  return derivePersonFieldKeys(tx, kms, keyArn, {
    isMinor: true,
    householdId: row.household_id,
  });
}

// The one opener of a child's fields for a guardian (ADR 0045 point 9). It opens a child's name,
// relationship, date or year of birth and gender, only through the caller's own guardian link with
// `view`, checked in this transaction. The caller of this function has asked for the second step.
// An answer with a child writes one ids-only audit row in the same transaction, so if the row
// cannot be written nothing is returned. A caller who is not a visible adult is not_found.
export async function listOwnChildrenIn(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListOwnChildrenInput,
): Promise<ListOwnChildrenResult> {
  if (
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    typeof input.callerPersonId !== "string" ||
    !UUID_RE.test(input.callerPersonId)
  ) {
    throw new PeopleError("invalid_input");
  }
  const caller = await tx<{ id: string }[]>`
    select id::text as id
    from app.persons
    where id = ${input.callerPersonId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = false
      and deleted_at is null
  `;
  if (caller[0] === undefined) {
    throw new PeopleError("not_found");
  }

  const rows = await readOwnChildRows(tx, input.callerPersonId, { childId: null, lock: false });
  const keys = new Map<string, PersonFieldKeys>();
  const children: OwnChild[] = [];
  for (const row of rows) {
    if (children.length === LIST_LIMIT) {
      break;
    }
    let family = keys.get(row.household_id);
    if (family === undefined) {
      family = await householdKeys(tx, kms, keyArn, row);
      keys.set(row.household_id, family);
    }
    const age = await openAgeIfChild(row, family, input.now);
    if (age !== null) {
      children.push(await openChild(row, family, age));
    }
  }

  if (children.length > 0) {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: input.actorUserId,
      action: GUARDIAN_VIEWED,
      purpose: GUARDIAN_VIEWED,
      targetIds: children.map((child) => child.id),
    });
  }
  return { children };
}

// A guardian removes their own child: the staff Delete (hideMinor), for a child the list would
// show. The family is locked, then the caller (ADR 0044 point 7), then the child. A refusal is a
// returned value, never a throw, so its ids-only denial row commits with the route's transaction.
// A caller who is not an adult contact is not_found (thrown), and a malformed id is invalid_input.
export async function removeOwnChildIn(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: RemoveOwnChildInput,
): Promise<RemoveOwnChildResult> {
  if (
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    typeof input.callerPersonId !== "string" ||
    !UUID_RE.test(input.callerPersonId) ||
    typeof input.childPersonId !== "string" ||
    !UUID_RE.test(input.childPersonId)
  ) {
    throw new PeopleError("invalid_input");
  }

  // "update": two removals in one family run one after the other, and the second finds the child
  // already hidden.
  await lockCallerFamilyIn(tx, input.callerPersonId, "update");

  const rows = await readOwnChildRows(tx, input.callerPersonId, {
    childId: input.childPersonId,
    lock: true,
  });
  const child = rows[0];
  if (
    child === undefined ||
    (await openAgeIfChild(child, await householdKeys(tx, kms, keyArn, child), input.now)) === null
  ) {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: input.actorUserId,
      action: PERMISSION_DENIED,
      purpose: GUARDIAN_REMOVED,
      targetIds: [input.childPersonId],
    });
    return { kind: "refused", code: "not_found" };
  }
  await hideMinor(tx, {
    personId: child.id,
    version: child.version,
    actorUserId: input.actorUserId,
  });
  return { kind: "removed", personId: child.id };
}
