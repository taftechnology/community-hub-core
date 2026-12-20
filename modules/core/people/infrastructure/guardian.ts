import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import { recordPersonActivity } from "./activity.js";
import { lockVisibleHousehold } from "./household-lock.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GUARDIAN_LINKED = "people.guardian.linked";
const GUARDIAN_UNLINKED = "people.guardian.unlinked";

export type GuardianInput = {
  now: Date;
  householdId: string;
  guardianPersonId: string;
  childPersonId: string;
  consent: boolean;
  pickup: boolean;
  view: boolean;
  manage: boolean;
  actorUserId: string | null;
};

export type UnlinkGuardianInput = {
  now: Date;
  householdId: string;
  linkId: string;
  actorUserId: string | null;
};

function actor(actorUserId: string | null): {
  actorKind: "system" | "user";
  actorId: string | null;
} {
  if (actorUserId === null) {
    return { actorKind: "system", actorId: null };
  }
  return { actorKind: "user", actorId: actorUserId };
}

function duplicateLink(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if (
      "code" in current &&
      current.code === "23505" &&
      "constraint_name" in current &&
      typeof current.constraint_name === "string" &&
      current.constraint_name.includes("guardian")
    ) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

export async function linkGuardian(
  tx: AppTransaction,
  input: GuardianInput,
): Promise<{ linkId: string }> {
  if (!input.consent && !input.pickup && !input.view && !input.manage) {
    throw new PeopleError("invalid_guardian");
  }
  if (
    typeof input.householdId !== "string" ||
    !UUID_RE.test(input.householdId) ||
    typeof input.guardianPersonId !== "string" ||
    !UUID_RE.test(input.guardianPersonId) ||
    typeof input.childPersonId !== "string" ||
    !UUID_RE.test(input.childPersonId)
  ) {
    throw new PeopleError("invalid_input");
  }

  await lockVisibleHousehold(tx, input.householdId);

  // Pin 23: Lock the guardian first and the child second, both for share, as delete does
  // (the contact, then its children). One order everywhere, so a link, an unlink and a delete of
  // the same guardian cannot deadlock. Each lock is one statement with the tenant scope and
  // deleted_at is null; a missing row is not found.
  const guardianRows = await tx<{ id: string; is_minor: boolean; household_id: string | null }[]>`
    select id::text as id, is_minor, household_id::text as household_id
    from app.persons
    where id = ${input.guardianPersonId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for share
  `;
  const childRows = await tx<{ id: string; is_minor: boolean; household_id: string | null }[]>`
    select id::text as id, is_minor, household_id::text as household_id
    from app.persons
    where id = ${input.childPersonId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for share
  `;

  const guardian = guardianRows[0];
  const child = childRows[0];

  if (guardian === undefined || child === undefined) {
    throw new PeopleError("not_found");
  }
  if (
    guardian.is_minor ||
    !child.is_minor ||
    guardian.household_id !== input.householdId ||
    child.household_id !== input.householdId
  ) {
    throw new PeopleError("invalid_guardian");
  }

  const linkId = newId();
  try {
    await tx.savepoint("guardian_link", async (sp) => {
      await sp`
        insert into app.guardian_links (
          id, org_id, community_id, household_id, guardian_person_id, child_person_id,
          consent, pickup, view, manage
        ) values (
          ${linkId}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${input.householdId}::uuid,
          ${input.guardianPersonId}::uuid,
          ${input.childPersonId}::uuid,
          ${input.consent},
          ${input.pickup},
          ${input.view},
          ${input.manage}
        )
      `;
      // On the child's row, as ever: the reader refuses a minor, so it is never shown.
      await recordPersonActivity(sp, {
        personId: input.childPersonId,
        kind: "guardian_linked",
        actorUserId: input.actorUserId,
        now: input.now,
      });
    });
  } catch (error) {
    if (duplicateLink(error)) {
      throw new PeopleError("duplicate_guardian_link");
    }
    throw error;
  }

  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: GUARDIAN_LINKED,
    purpose: GUARDIAN_LINKED,
    targetIds: [linkId, input.childPersonId, input.guardianPersonId],
  });

  return { linkId };
}

export type RemoveGuardianLinkForMoveInput = {
  now: Date;
  householdId: string;
  linkId: string;
  childPersonId: string;
  actorUserId: string | null;
};

// Removes one of a child's links from the family the child is moving out of (minor-move.ts only).
// It skips the last-guardian rule of unlinkGuardian: the move has just linked the child to the new
// family's guardian in the same transaction, so the child keeps a guardian. It is not reachable
// from any route.
export async function removeGuardianLinkForMove(
  tx: AppTransaction,
  input: RemoveGuardianLinkForMoveInput,
): Promise<void> {
  const deleted = await tx<{ id: string }[]>`
    delete from app.guardian_links
    where id = ${input.linkId}::uuid
      and household_id = ${input.householdId}::uuid
      and child_person_id = ${input.childPersonId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    returning id::text as id
  `;
  if (deleted.length === 0) {
    throw new PeopleError("not_found");
  }

  await recordPersonActivity(tx, {
    personId: input.childPersonId,
    kind: "guardian_unlinked",
    actorUserId: input.actorUserId,
    now: input.now,
  });

  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: GUARDIAN_UNLINKED,
    purpose: GUARDIAN_UNLINKED,
    targetIds: [input.linkId, input.childPersonId],
  });
}

export async function unlinkGuardian(
  tx: AppTransaction,
  input: UnlinkGuardianInput,
): Promise<void> {
  if (
    typeof input.householdId !== "string" ||
    !UUID_RE.test(input.householdId) ||
    typeof input.linkId !== "string" ||
    !UUID_RE.test(input.linkId)
  ) {
    throw new PeopleError("invalid_input");
  }

  await lockVisibleHousehold(tx, input.householdId);

  // Pin 4 & 12: Verify link belongs to the named household and tenant scope
  const links = await tx<{ id: string; child_person_id: string; guardian_person_id: string }[]>`
    select
      id::text as id,
      child_person_id::text as child_person_id,
      guardian_person_id::text as guardian_person_id
    from app.guardian_links
    where id = ${input.linkId}::uuid
      and household_id = ${input.householdId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const link = links[0];
  if (link === undefined) {
    throw new PeopleError("not_found");
  }

  // A hidden guardian's link answers not found. The guardian is locked first and the child
  // second, the order delete uses (the contact, then its children).
  const lockedGuardian = await tx<{ id: string }[]>`
    select id::text as id
    from app.persons
    where id = ${link.guardian_person_id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for update
  `;
  if (lockedGuardian[0] === undefined) {
    throw new PeopleError("not_found");
  }

  // Pin 3: Lock the child person row for update. A hidden child's links answer not found for every
  // caller (pin 33), so the child must be live here as the guardian is.
  const lockedChild = await tx<{ id: string }[]>`
    select id::text as id
    from app.persons
    where id = ${link.child_person_id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for update
  `;
  if (lockedChild[0] === undefined) {
    throw new PeopleError("not_found");
  }

  // Pin 3: Count remaining links in the same transaction; refuse if <= 1. Hidden guardians
  // do not count: the last unhidden guardian of a child stays linked.
  const linkCounts = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.guardian_links gl
    join app.persons guardian
      on guardian.id = gl.guardian_person_id
     and guardian.org_id = gl.org_id
     and guardian.community_id = gl.community_id
    where gl.child_person_id = ${link.child_person_id}::uuid
      and gl.org_id = current_setting('app.org_id')::uuid
      and gl.community_id = current_setting('app.community_id')::uuid
      and guardian.deleted_at is null
  `;
  const count = linkCounts[0]?.count ?? 0;
  if (count <= 1) {
    throw new PeopleError("last_guardian");
  }

  const deleted = await tx<{ id: string }[]>`
    delete from app.guardian_links
    where id = ${input.linkId}::uuid
      and household_id = ${input.householdId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    returning id::text as id
  `;
  if (deleted.length === 0) {
    // A concurrent unlink of the same link removed it first: no audit row.
    throw new PeopleError("not_found");
  }

  await recordPersonActivity(tx, {
    personId: link.child_person_id,
    kind: "guardian_unlinked",
    actorUserId: input.actorUserId,
    now: input.now,
  });

  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: GUARDIAN_UNLINKED,
    purpose: GUARDIAN_UNLINKED,
    targetIds: [input.linkId, link.child_person_id],
  });
}
