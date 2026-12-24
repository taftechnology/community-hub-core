import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import { removeGuardianLinkForMove, linkGuardian } from "./guardian.js";
import { openHouseholdLabel } from "./household.js";
import { assertLabelFreeOfChildNames } from "./label-check.js";
import { MINOR_RESEAL } from "./minor-reseal.js";
import { derivePersonFieldKeys, type PersonFieldKeys } from "./person-keys.js";
import { indexOf, openField, seal } from "./person.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINOR_MOVED = "people.minor.moved";

type SealedColumn = (typeof MINOR_RESEAL.persons.sealed)[number];
type IndexColumn = (typeof MINOR_RESEAL.persons.index)[number];
type LifeEventColumn = (typeof MINOR_RESEAL.life_events.sealed)[number];

// The per-column AAD labels are the ones minor-update.ts and createPerson use: a move changes the
// key, never the label.
const SEALED_LABEL: Record<SealedColumn, string> = {
  given_name_restricted: "people.given_name",
  family_name_restricted: "people.family_name",
  date_of_birth: "people.date_of_birth",
  email: "people.email",
  phone: "people.phone",
  gender: "people.person_gender",
  address: "people.person_address",
  birth_year: "people.birth_year",
  relationship: "people.relationship",
};

// Each blind index is computed from the clear value of one sealed column, with the family's index key.
const INDEX_SOURCE: Record<
  IndexColumn,
  { source: "email" | "phone"; purpose: "people.email" | "people.phone" }
> = {
  email_bidx: { source: "email", purpose: "people.email" },
  phone_bidx: { source: "phone", purpose: "people.phone" },
};

const LIFE_EVENT_LABEL: Record<LifeEventColumn, string> = {
  event_type: "people.life_event_type",
  event_date: "people.life_event_date",
  place: "people.life_event_place",
  notes: "people.life_event_notes",
  title: "people.life_event_title",
};

export type MoveMinorInput = {
  personId: string;
  version: number;
  targetHouseholdId: string;
  guardianId: string;
  actorUserId: string | null;
  now?: Date;
};

export type MoveMinorResult = {
  version: number;
  householdId: string;
  guardianLinkId: string;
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

function checkShape(input: MoveMinorInput): void {
  if (typeof input.personId !== "string" || !UUID_RE.test(input.personId)) {
    throw new PeopleError("invalid_input");
  }
  if (
    typeof input.targetHouseholdId !== "string" ||
    !UUID_RE.test(input.targetHouseholdId) ||
    typeof input.guardianId !== "string" ||
    !UUID_RE.test(input.guardianId)
  ) {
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
}

// One household, locked FOR NO KEY UPDATE. A missing, deleted or other-tenant household is not found.
async function lockHouseholdForMove(tx: AppTransaction, householdId: string): Promise<void> {
  const rows = await tx<{ id: string }[]>`
    select id::text as id
    from app.households
    where id = ${householdId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for no key update
  `;
  if (rows[0] === undefined) {
    throw new PeopleError("not_found");
  }
}

// Moves one child to another family in the same community (spec "Move"). The caller's transaction
// is the only one: a failure at any step rolls back the child, the life events and the links.
// The child's sealed fields and life events are opened with the old family's key and sealed with
// the new one; the database refuses any child whose columns or key ids are not re-sealed.
// Returns ids and the new version only. Nothing is logged.
export async function moveMinor(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: MoveMinorInput,
): Promise<MoveMinorResult> {
  checkShape(input);
  const now = input.now ?? new Date();
  const { personId, version, guardianId, actorUserId } = input;
  // The database writes ids in lower case: the target is compared and locked in that form.
  const targetHouseholdId = input.targetHouseholdId.toLowerCase();

  // The child's family, read without a lock first, so that the households can be locked in order.
  const found = await tx<{ household_id: string | null }[]>`
    select household_id::text as household_id
    from app.persons
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and deleted_at is null
  `;
  const oldHouseholdId = found[0]?.household_id ?? null;
  if (oldHouseholdId === null) {
    throw new PeopleError("not_found");
  }
  if (oldHouseholdId === targetHouseholdId) {
    throw new PeopleError("same_household");
  }

  // Both households, one at a time in ascending id order, so two crossing moves wait on each other
  // and never hold one household each while waiting for the other (spec Move, pin 24).
  const [first, second] = [oldHouseholdId, targetHouseholdId].sort();
  if (first === undefined || second === undefined) {
    throw new PeopleError("invalid_input");
  }
  await lockHouseholdForMove(tx, first);
  await lockHouseholdForMove(tx, second);

  // The child, FOR UPDATE, then re-read: a move or an edit that landed first is a conflict.
  const locked = await tx<
    {
      household_id: string | null;
      version: number;
      given_name_restricted: Uint8Array | null;
      family_name_restricted: Uint8Array | null;
      date_of_birth: Uint8Array | null;
      email: Uint8Array | null;
      phone: Uint8Array | null;
      gender: Uint8Array | null;
      address: Uint8Array | null;
      birth_year: Uint8Array | null;
      relationship: Uint8Array | null;
    }[]
  >`
    select
      household_id::text as household_id,
      version,
      given_name_restricted,
      family_name_restricted,
      date_of_birth,
      email,
      phone,
      gender,
      address,
      birth_year,
      relationship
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
  if (child.household_id !== oldHouseholdId || child.version !== version) {
    throw new PeopleError("version_conflict");
  }

  // The guardian, FOR SHARE, must be a live adult of the target family. The child is locked before
  // the guardian here, the reverse of guardian.ts. That is safe: the target guardian has no link to
  // this child (a link needs both in one family, and the child is not in the target yet), so no
  // transaction can hold this guardian and wait for this child.
  const guardianRows = await tx<{ is_minor: boolean; household_id: string | null }[]>`
    select is_minor, household_id::text as household_id
    from app.persons
    where id = ${guardianId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for share
  `;
  const guardian = guardianRows[0];
  if (guardian === undefined || guardian.is_minor || guardian.household_id !== targetHouseholdId) {
    throw new PeopleError("invalid_guardian");
  }

  const communityRows = await tx<{ id: string }[]>`
    select current_setting('app.community_id') as id
  `;
  const communityId = communityRows[0]?.id;
  if (communityId === undefined || communityId.length === 0) {
    throw new Error("tenant setting is missing");
  }

  const oldKeys: PersonFieldKeys = await derivePersonFieldKeys(tx, kms, keyArn, {
    isMinor: true,
    householdId: oldHouseholdId,
  });
  const newKeys: PersonFieldKeys = await derivePersonFieldKeys(tx, kms, keyArn, {
    isMinor: true,
    householdId: targetHouseholdId,
  });

  // Open every sealed field with the old key (only the non-NULL ones have a value).
  const sealedColumns = [...MINOR_RESEAL.persons.sealed] as SealedColumn[];
  const opened = Object.fromEntries(
    await Promise.all(
      sealedColumns.map(async (column) => [
        column,
        await openField(child[column], oldKeys.enc, personId, communityId, SEALED_LABEL[column]),
      ]),
    ),
  ) as Record<SealedColumn, string | null>;

  // A new family's label may not hold the child's name (spec D5).
  const family = await openHouseholdLabel(tx, kms, keyArn, targetHouseholdId);
  if (family !== null && family.label !== null) {
    const childGivenName = opened.given_name_restricted;
    await assertLabelFreeOfChildNames(tx, kms, keyArn, {
      householdId: targetHouseholdId,
      label: family.label,
      ...(childGivenName === null ? {} : { newChildGivenName: childGivenName }),
    });
  }

  // Seal every sealed field with the new key, and every blind index with the new family's index key.
  const sealedNew = Object.fromEntries(
    await Promise.all(
      sealedColumns.map(async (column) => [
        column,
        await seal(
          newKeys.enc,
          newKeys.keyId,
          personId,
          communityId,
          SEALED_LABEL[column],
          opened[column],
        ),
      ]),
    ),
  ) as Record<SealedColumn, Uint8Array | null>;
  const indexColumns = [...MINOR_RESEAL.persons.index] as IndexColumn[];
  const indexNew = Object.fromEntries(
    await Promise.all(
      indexColumns.map(async (column) => {
        const spec = INDEX_SOURCE[column];
        return [column, await indexOf(newKeys.bidx, spec.purpose, opened[spec.source])];
      }),
    ),
  ) as Record<IndexColumn, Uint8Array | null>;

  // The child's row: the household and every sealed and index column in one UPDATE. The database
  // refuses a move that leaves a column under the old key (migration 0055).
  let newVersion = 0;
  try {
    await tx.savepoint("minor_move", async (sp) => {
      let setClause = sp``;
      for (const column of sealedColumns) {
        setClause = sp`${setClause}, ${sp(column)} = ${sealedNew[column]}`;
      }
      for (const column of indexColumns) {
        setClause = sp`${setClause}, ${sp(column)} = ${indexNew[column]}`;
      }
      const updated = await sp<{ version: number }[]>`
        update app.persons
        set
          household_id = ${targetHouseholdId}::uuid,
          version = version + 1
          ${setClause}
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
    // The index is the new family's own, so a clash is with a sibling. The code is all that leaves.
    if (isUniqueViolation(error)) {
      throw new PeopleError("duplicate_contact");
    }
    throw error;
  }

  // Every life event of the child, re-sealed under the new key with the event id as the row id.
  // This runs after the child's UPDATE: the database checks each event against the child's new family.
  const lifeEventColumns = [...MINOR_RESEAL.life_events.sealed] as LifeEventColumn[];
  const events = await tx<
    ({ id: string; version: number } & Record<LifeEventColumn, Uint8Array | null>)[]
  >`
    select id::text as id, version, ${tx(lifeEventColumns)}
    from app.life_events
    where person_id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    for update
  `;
  for (const event of events) {
    const values = Object.fromEntries(
      await Promise.all(
        lifeEventColumns.map(async (column) => [
          column,
          await openField(
            event[column],
            oldKeys.enc,
            event.id,
            communityId,
            LIFE_EVENT_LABEL[column],
          ),
        ]),
      ),
    ) as Record<LifeEventColumn, string | null>;
    const resealed = Object.fromEntries(
      await Promise.all(
        lifeEventColumns.map(async (column) => [
          column,
          await seal(
            newKeys.enc,
            newKeys.keyId,
            event.id,
            communityId,
            LIFE_EVENT_LABEL[column],
            values[column],
          ),
        ]),
      ),
    ) as Record<LifeEventColumn, Uint8Array | null>;
    let setClause = tx``;
    for (const column of lifeEventColumns) {
      setClause = tx`${setClause}, ${tx(column)} = ${resealed[column]}`;
    }
    const nextVersion = event.version + 1;
    const updatedEvent = await tx<{ version: number }[]>`
      update app.life_events
      set version = ${nextVersion} ${setClause}
      where id = ${event.id}::uuid
        and version = ${event.version}
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
      returning version
    `;
    if (updatedEvent[0] === undefined) {
      throw new PeopleError("version_conflict");
    }
  }

  // The new family's guardian is linked (consent and view, as add-minor does). Then the old family's
  // links are removed without the last-guardian rule: the child now has the new link.
  const link = await linkGuardian(tx, {
    now,
    householdId: targetHouseholdId,
    guardianPersonId: guardianId,
    childPersonId: personId,
    consent: true,
    pickup: false,
    view: true,
    manage: false,
    actorUserId,
  });
  const oldLinks = await tx<{ id: string }[]>`
    select id::text as id
    from app.guardian_links
    where child_person_id = ${personId}::uuid
      and household_id = ${oldHouseholdId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by id
  `;
  for (const oldLink of oldLinks) {
    await removeGuardianLinkForMove(tx, {
      now,
      householdId: oldHouseholdId,
      linkId: oldLink.id,
      childPersonId: personId,
      actorUserId,
    });
  }

  await appendAuditEvent(tx, {
    actorKind: actorUserId === null ? "system" : "user",
    actorId: actorUserId,
    action: MINOR_MOVED,
    purpose: MINOR_MOVED,
    targetIds: [personId, oldHouseholdId, targetHouseholdId, link.linkId],
  });

  return { version: newVersion, householdId: targetHouseholdId, guardianLinkId: link.linkId };
}
