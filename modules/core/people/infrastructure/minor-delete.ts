import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import { lockVisibleHousehold } from "./household-lock.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MINOR_DELETED = "people.minor.deleted";
const MINOR_RESTORED = "people.minor.restored";

export type HideMinorInput = {
  personId: string;
  version: number;
  actorUserId: string;
};

export type HideMinorResult = {
  version: number;
  purgeAfter: Date;
};

export type RestoreMinorInput = {
  personId: string;
  version: number;
  actorUserId: string;
};

export type RestoreMinorResult = {
  version: number;
};

// A hidden child, as the family's Deleted children list shows it: an id and dates, never a name or a
// label (spec Behaviour, Delete). It reads clear columns only, so no key is opened.
export type DeletedChildItem = {
  personId: string;
  version: number;
  deletedAt: Date;
  purgeAfter: Date;
};

function checkShape(input: { personId: string; version: number; actorUserId: string }): void {
  if (typeof input.personId !== "string" || !UUID_RE.test(input.personId)) {
    throw new PeopleError("invalid_input");
  }
  if (typeof input.version !== "number" || !Number.isInteger(input.version) || input.version < 1) {
    throw new PeopleError("invalid_input");
  }
  if (typeof input.actorUserId !== "string" || !UUID_RE.test(input.actorUserId)) {
    throw new PeopleError("invalid_input");
  }
}

// Locks a child for hiding (live) or restoring (hidden): the family FOR SHARE, then the child FOR
// UPDATE, the order minor-update.ts uses. The version is compared here, in code, under the lock.
async function lockChild(
  tx: AppTransaction,
  personId: string,
  version: number,
  hidden: boolean,
): Promise<void> {
  const state = hidden
    ? tx`deleted_at is not null and deleted_at > now() - interval '720 hours'`
    : tx`deleted_at is null`;

  // The family is read without a lock first, so that its lock can be taken before the child's.
  const found = await tx<{ household_id: string | null }[]>`
    select household_id::text as household_id
    from app.persons
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and ${state}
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
      and ${state}
    for update
  `;
  const child = locked[0];
  if (child === undefined) {
    throw new PeopleError("not_found");
  }
  // A move between the first read and the lock changes the family: the caller reloads.
  if (child.household_id !== householdId) {
    throw new PeopleError("version_conflict");
  }
  // Pin 29: hide and restore check the version
  if (child.version !== version) {
    throw new PeopleError("version_conflict");
  }
}

// Hides one child for 720 hours (spec D1, Delete). A child in another community or organisation, an
// adult, a child already hidden, or a child whose family is hidden is not found. The version is
// checked, and every accepted hide raises it. The audit row names the child id only.
export async function hideMinor(
  tx: AppTransaction,
  input: HideMinorInput,
): Promise<HideMinorResult> {
  checkShape(input);
  const { personId, version, actorUserId } = input;

  await lockChild(tx, personId, version, false);

  // No version in this statement: the compare above, under the lock, is the one check (pin 29).
  const updated = await tx<{ version: number; purge_after: Date }[]>`
    update app.persons
    set deleted_at = now(),
        deleted_by = ${actorUserId}::uuid,
        version = version + 1
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and deleted_at is null
    returning
      version,
      (deleted_at + interval '720 hours') as purge_after
  `;
  const row = updated[0];
  if (row === undefined) {
    throw new PeopleError("not_found");
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: MINOR_DELETED,
    purpose: MINOR_DELETED,
    targetIds: [personId],
  });

  return { version: row.version, purgeAfter: row.purge_after };
}

// Restores one hidden child who is still inside the 720 hours. It is allowed even when every guardian
// is hidden (spec Behaviour, Delete; pin 32): nothing here looks at the guardians. The version is
// checked, and every accepted restore raises it.
export async function restoreMinor(
  tx: AppTransaction,
  input: RestoreMinorInput,
): Promise<RestoreMinorResult> {
  checkShape(input);
  const { personId, version, actorUserId } = input;

  await lockChild(tx, personId, version, true);

  const updated = await tx<{ version: number }[]>`
    update app.persons
    set deleted_at = null,
        deleted_by = null,
        version = version + 1
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and deleted_at is not null
    returning version
  `;
  const row = updated[0];
  if (row === undefined) {
    throw new PeopleError("not_found");
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action: MINOR_RESTORED,
    purpose: MINOR_RESTORED,
    targetIds: [personId],
  });

  return { version: row.version };
}

// The children of one family that are hidden and can still be restored, oldest first. Ids, versions
// and dates only: a name or a label is never selected here (pin 31).
export async function listDeletedChildren(
  tx: AppTransaction,
  householdId: string,
): Promise<DeletedChildItem[]> {
  if (typeof householdId !== "string" || !UUID_RE.test(householdId)) {
    throw new PeopleError("invalid_input");
  }
  const rows = await tx<
    {
      person_id: string;
      version: number;
      deleted_at: Date;
      purge_after: Date;
    }[]
  >`
    select
      id::text as person_id,
      version,
      deleted_at,
      (deleted_at + interval '720 hours') as purge_after
    from app.persons
    where household_id = ${householdId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and is_minor = true
      and deleted_at is not null
      and deleted_at > now() - interval '720 hours'
    order by deleted_at asc, id asc
  `;
  return rows.map((row) => ({
    personId: row.person_id,
    version: row.version,
    deletedAt: row.deleted_at,
    purgeAfter: row.purge_after,
  }));
}
