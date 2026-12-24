import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";
import {
  personIsMinor,
  readRosterNames,
  recordPersonActivity,
  visiblePersonIds,
  type ChildView,
} from "@community-hub/people";

import { GroupsError } from "../domain/error.js";
import type { GroupColour } from "../domain/fields.js";
import { isChildView } from "./child-view.js";

export type GroupMemberRole = "leader" | "member";

export interface GroupMemberRecord {
  personId: string;
  role: GroupMemberRole;
  isMinor: boolean;
  addedAt: Date;
  // A child's display label ("Child n"), set only on a child listed under childView "admin". A
  // label, never a name: no function here decrypts a child's field.
  label?: string;
}

// childView is required on every input below, with no default. A child's membership is a Community
// Admin's to read or change: under "presence" a child is not found, listed or counted by id.
export interface AddMemberInput {
  groupId: string;
  personId: string;
  role?: GroupMemberRole;
  now: Date;
  actorUserId: string;
  childView: ChildView;
}

// The most people one batch adds.
export const MAX_MEMBERS_PER_BATCH = 50;

// A batch takes a child's id only under childView "admin" (the Community Admin's route). Under
// "presence", or when no view is given, a child's id is answered as a person that does not exist for
// the whole batch. Group create passes "presence" whatever the caller (pin 49).
export interface AddMembersInput {
  groupId: string;
  personIds: string[];
  role?: GroupMemberRole;
  now: Date;
  actorUserId: string;
  childView?: ChildView;
}

export interface RemoveMemberInput {
  groupId: string;
  personId: string;
  now?: Date;
  actorUserId: string;
  childView: ChildView;
}

export interface SetMemberRoleInput {
  groupId: string;
  personId: string;
  role: GroupMemberRole;
  now?: Date;
  actorUserId: string;
  childView: ChildView;
}

export interface ListMembersInput {
  groupId: string;
  actorUserId: string;
  childView: ChildView;
}

export interface ListMembersResult {
  // Under "presence" only adults. Under "admin" a child is a row with a label.
  members: GroupMemberRecord[];
  // The children who are members and not hidden, under both views.
  minorCount: number;
}

// The view for the reads that take ids rather than an input object.
export interface MemberViewOptions {
  childView: ChildView;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function classifyMemberUniqueViolation(error: unknown): "already_member" | undefined {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("code" in current && current.code === "23505") {
      const constraint =
        ("constraint_name" in current && typeof current.constraint_name === "string"
          ? current.constraint_name
          : undefined) ??
        ("constraint" in current && typeof current.constraint === "string"
          ? current.constraint
          : undefined);
      if (
        constraint === "group_members_org_id_group_id_person_id_pk" ||
        constraint === "group_members_pkey"
      ) {
        return "already_member";
      }
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

export async function addMember(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: AddMemberInput,
): Promise<GroupMemberRecord> {
  if (
    typeof input.groupId !== "string" ||
    !UUID_RE.test(input.groupId) ||
    typeof input.personId !== "string" ||
    !UUID_RE.test(input.personId) ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new GroupsError("invalid_input");
  }

  const role: GroupMemberRole = input.role ?? "member";
  if (role !== "leader" && role !== "member") {
    throw new GroupsError("invalid_input");
  }

  const groupRows = await tx<{ id: string; status: string }[]>`
    select id::text as id, status
    from app.groups
    where id = ${input.groupId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const group = groupRows[0];
  if (group === undefined) {
    throw new GroupsError("group_not_found");
  }
  if (group.status === "archived") {
    throw new GroupsError("group_archived");
  }

  // One locked read answers existence, hidden and minor: a contact being deleted waits here.
  const isMinor = await personIsMinor(tx, input.personId, { lock: "share" });
  if (isMinor === null) {
    throw new GroupsError("person_not_found");
  }
  // A child is a Community Admin's to add. Anyone else gets the answer for a person who does not
  // exist, so the refusal says nothing about who is a child.
  if (isMinor && input.childView !== "admin") {
    throw new GroupsError("person_not_found");
  }

  try {
    await tx.savepoint(async (sp) => {
      await sp`
        insert into app.group_members (
          org_id,
          community_id,
          group_id,
          person_id,
          role,
          added_at
        ) values (
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${input.groupId}::uuid,
          ${input.personId}::uuid,
          ${role},
          ${input.now}
        )
      `;
    });
  } catch (error) {
    const violation = classifyMemberUniqueViolation(error);
    if (violation === "already_member") {
      throw new GroupsError("already_member");
    }
    throw error;
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: "groups.member.added",
    purpose: "groups.member.added",
    targetIds: [input.groupId, input.personId],
  });

  return {
    personId: input.personId,
    role,
    isMinor,
    addedAt: input.now,
  };
}

// Adds 1 to MAX_MEMBERS_PER_BATCH people to a group in one transaction, with the checks of addMember.
// Every id must be visible in this community under the batch's childView: one id that is hidden, in
// another community or organisation, or a child under "presence" fails the whole batch with
// person_not_found and adds nobody. A child is added only under "admin", with its real isMinor, and
// gets no activity row (recordPersonActivity is not called for it). A person who is already a
// member fails the batch with already_member. Each added adult gets one group_added activity row;
// the audit rows are the ones addMember writes.
export async function addMembers(
  tx: AppTransaction,
  input: AddMembersInput,
): Promise<GroupMemberRecord[]> {
  if (
    typeof input.groupId !== "string" ||
    !UUID_RE.test(input.groupId) ||
    !Array.isArray(input.personIds) ||
    input.personIds.length < 1 ||
    input.personIds.length > MAX_MEMBERS_PER_BATCH ||
    input.personIds.some((id) => typeof id !== "string" || !UUID_RE.test(id)) ||
    new Set(input.personIds.map((id) => id.toLowerCase())).size !== input.personIds.length ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !(input.now instanceof Date) ||
    (input.childView !== undefined && !isChildView(input.childView))
  ) {
    throw new GroupsError("invalid_input");
  }

  const role: GroupMemberRole = input.role ?? "member";
  if (role !== "leader" && role !== "member") {
    throw new GroupsError("invalid_input");
  }

  const groupRows = await tx<{ id: string; status: string }[]>`
    select id::text as id, status
    from app.groups
    where id = ${input.groupId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const group = groupRows[0];
  if (group === undefined) {
    throw new GroupsError("group_not_found");
  }
  if (group.status === "archived") {
    throw new GroupsError("group_archived");
  }

  // One locked read answers existence, hidden and child for every id: a contact being deleted
  // waits here. "presence" leaves a child out, so a child is as missing as a hidden contact.
  const personIds = input.personIds.map((id) => id.toLowerCase());
  // The view is the caller's (the route sets it from isCommunityAdmin); no view means "presence".
  const visible = await visiblePersonIds(tx, personIds, {
    childView: input.childView === undefined ? "presence" : input.childView,
    lock: "share",
  });
  if (visible.length !== personIds.length) {
    throw new GroupsError("person_not_found");
  }
  // The rows are locked by the read above, so each minor flag is the one the batch sees.
  const minors = new Map<string, boolean>();
  for (const personId of personIds) {
    const isMinor = await personIsMinor(tx, personId);
    if (isMinor === null) {
      throw new GroupsError("person_not_found");
    }
    minors.set(personId, isMinor);
  }

  try {
    await tx.savepoint(async (sp) => {
      for (const personId of personIds) {
        await sp`
          insert into app.group_members (
            org_id,
            community_id,
            group_id,
            person_id,
            role,
            added_at
          ) values (
            current_setting('app.org_id')::uuid,
            current_setting('app.community_id')::uuid,
            ${input.groupId}::uuid,
            ${personId}::uuid,
            ${role},
            ${input.now}
          )
        `;
      }
    });
  } catch (error) {
    const violation = classifyMemberUniqueViolation(error);
    if (violation === "already_member") {
      throw new GroupsError("already_member");
    }
    throw error;
  }

  for (const personId of personIds) {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: input.actorUserId,
      action: "groups.member.added",
      purpose: "groups.member.added",
      targetIds: [input.groupId, personId],
    });
    // Activity is for adults only: a child gets no group_added row, so the writer is not called.
    if (minors.get(personId) !== true) {
      await recordPersonActivity(tx, {
        personId,
        kind: "group_added",
        actorUserId: input.actorUserId,
        now: input.now,
        detail: { groupId: input.groupId },
      });
    }
  }

  return personIds.map((personId) => ({
    personId,
    role,
    isMinor: minors.get(personId) === true,
    addedAt: input.now,
  }));
}

export async function removeMember(tx: AppTransaction, input: RemoveMemberInput): Promise<boolean> {
  if (
    typeof input.groupId !== "string" ||
    !UUID_RE.test(input.groupId) ||
    typeof input.personId !== "string" ||
    !UUID_RE.test(input.personId) ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new GroupsError("invalid_input");
  }

  const groupRows = await tx<{ id: string; status: string }[]>`
    select id::text as id, status
    from app.groups
    where id = ${input.groupId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const group = groupRows[0];
  if (group === undefined) {
    throw new GroupsError("group_not_found");
  }
  if (group.status === "archived") {
    throw new GroupsError("group_archived");
  }

  // A hidden contact is not found, and so is a child for anyone but a Community Admin. A person
  // who is no member keeps the old answer, false.
  const visible = await visiblePersonIds(tx, [input.personId], {
    childView: input.childView,
    lock: "share",
  });
  if (visible.length === 0) {
    const held = await tx<{ person_id: string }[]>`
      select person_id::text as person_id
      from app.group_members
      where group_id = ${input.groupId}::uuid
        and person_id = ${input.personId}::uuid
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
    `;
    if (held.length > 0) {
      throw new GroupsError("person_not_found");
    }
    return false;
  }

  const deletedRows = await tx<{ person_id: string }[]>`
    delete from app.group_members
    where group_id = ${input.groupId}::uuid
      and person_id = ${input.personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    returning person_id::text as person_id
  `;

  if (deletedRows.length === 0) {
    return false;
  }

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: "groups.member.removed",
    purpose: "groups.member.removed",
    targetIds: [input.groupId, input.personId],
  });
  // No row for a child: recordPersonActivity writes nothing for a minor.
  await recordPersonActivity(tx, {
    personId: input.personId,
    kind: "group_removed",
    actorUserId: input.actorUserId,
    now: input.now ?? new Date(),
    detail: { groupId: input.groupId },
  });

  return true;
}

export async function setMemberRole(tx: AppTransaction, input: SetMemberRoleInput): Promise<void> {
  if (
    typeof input.groupId !== "string" ||
    !UUID_RE.test(input.groupId) ||
    typeof input.personId !== "string" ||
    !UUID_RE.test(input.personId) ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new GroupsError("invalid_input");
  }

  if (input.role !== "leader" && input.role !== "member") {
    throw new GroupsError("invalid_input");
  }

  const groupRows = await tx<{ id: string; status: string }[]>`
    select id::text as id, status
    from app.groups
    where id = ${input.groupId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const group = groupRows[0];
  if (group === undefined) {
    throw new GroupsError("group_not_found");
  }
  if (group.status === "archived") {
    throw new GroupsError("group_archived");
  }

  // A child's role is never changed, by anyone: a child is not found here under either view, as a
  // hidden contact is.
  const isMinor = await personIsMinor(tx, input.personId, { lock: "share" });
  if (isMinor !== false) {
    throw new GroupsError("person_not_found");
  }

  const memberRows = await tx<{ role: string }[]>`
    select role
    from app.group_members
    where group_id = ${input.groupId}::uuid
      and person_id = ${input.personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const existing = memberRows[0];
  if (existing === undefined) {
    throw new GroupsError("person_not_found");
  }

  if (existing.role === input.role) {
    return;
  }

  await tx`
    update app.group_members
    set "role" = ${input.role}
    where group_id = ${input.groupId}::uuid
      and person_id = ${input.personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;

  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action: "groups.member.role_changed",
    purpose: "groups.member.role_changed",
    targetIds: [input.groupId, input.personId],
  });
  await recordPersonActivity(tx, {
    personId: input.personId,
    kind: "group_role_changed",
    actorUserId: input.actorUserId,
    now: input.now ?? new Date(),
    detail: { groupId: input.groupId, role: input.role },
  });
}

export async function listMembers(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListMembersInput,
): Promise<ListMembersResult> {
  if (
    typeof input.groupId !== "string" ||
    !UUID_RE.test(input.groupId) ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new GroupsError("invalid_input");
  }

  const groupRows = await tx<{ id: string }[]>`
    select id::text as id
    from app.groups
    where id = ${input.groupId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  if (groupRows[0] === undefined) {
    throw new GroupsError("group_not_found");
  }

  const rows = await tx<{ person_id: string; role: string; added_at: Date | string }[]>`
    select person_id::text as person_id, role, added_at
    from app.group_members
    where group_id = ${input.groupId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by added_at asc, person_id asc
  `;

  if (rows.length === 0) {
    return { members: [], minorCount: 0 };
  }

  const personIds = rows.map((r) => r.person_id);
  const roster = await readRosterNames(tx, kms, keyArn, {
    personIds,
    childView: input.childView,
    actorUserId: input.actorUserId,
  });

  const adults = new Set(roster.adults.map((person) => person.personId));
  const labelOf = new Map(roster.children.map((child) => [child.personId, child.label]));

  // A member absent from the roster is hidden (or gone) and is not listed. A child is listed, with
  // a label, only under "admin"; under "presence" the roster has no child row, and the child is
  // only in minorCount.
  const members = rows.flatMap((row): GroupMemberRecord[] => {
    const role = row.role as GroupMemberRole;
    const addedAt = new Date(row.added_at);
    if (adults.has(row.person_id)) {
      return [{ personId: row.person_id, role, isMinor: false, addedAt }];
    }
    const label = labelOf.get(row.person_id);
    if (label !== undefined) {
      return [{ personId: row.person_id, role, isMinor: true, addedAt, label }];
    }
    return [];
  });
  return { members, minorCount: roster.minorCount };
}

export async function groupLeaderFact(
  tx: AppTransaction,
  groupId: string,
  personId: string,
): Promise<boolean> {
  if (
    typeof groupId !== "string" ||
    !UUID_RE.test(groupId) ||
    typeof personId !== "string" ||
    !UUID_RE.test(personId)
  ) {
    return false;
  }

  const rows = await tx<{ exists: boolean }[]>`
    select true as exists
    from app.group_members
    where group_id = ${groupId}::uuid
      and person_id = ${personId}::uuid
      and role = 'leader'
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    limit 1
  `;
  return rows.length > 0;
}

export async function personIdsInGroup(
  tx: AppTransaction,
  groupId: string,
  options: MemberViewOptions,
): Promise<string[]> {
  if (!isChildView(options?.childView)) {
    throw new GroupsError("invalid_input");
  }
  if (typeof groupId !== "string" || !UUID_RE.test(groupId)) {
    return [];
  }

  const rows = await tx<{ person_id: string }[]>`
    select gm.person_id::text as person_id
    from app.group_members gm
    inner join app.groups g
      on g.id = gm.group_id
      and g.org_id = gm.org_id
      and g.community_id = gm.community_id
    where gm.group_id = ${groupId}::uuid
      and gm.org_id = current_setting('app.org_id')::uuid
      and gm.community_id = current_setting('app.community_id')::uuid
      and g.status = 'active'
    order by gm.added_at asc, gm.person_id asc
  `;

  // Under "presence" a child's id is left out, as a hidden contact's is.
  const visible = new Set(
    await visiblePersonIds(
      tx,
      rows.map((r) => r.person_id),
      { childView: options.childView },
    ),
  );
  return rows.map((r) => r.person_id).filter((id) => visible.has(id));
}

// An active group a person belongs to, with the person's role in it and the group's colour.
export interface PersonGroup {
  id: string;
  name: string;
  role: GroupMemberRole;
  colour: GroupColour;
}

export async function activeGroupsForPersons(
  tx: AppTransaction,
  personIds: string[],
  options: MemberViewOptions,
): Promise<Map<string, PersonGroup[]>> {
  if (!isChildView(options?.childView)) {
    throw new GroupsError("invalid_input");
  }
  if (!Array.isArray(personIds) || personIds.length === 0) {
    return new Map();
  }

  const validIds = personIds.filter((id) => typeof id === "string" && UUID_RE.test(id));
  if (validIds.length === 0) {
    return new Map();
  }

  // Under "presence" a child is not given a key or a group, as a hidden contact is not.
  const ids = await visiblePersonIds(tx, [...new Set(validIds)], { childView: options.childView });
  if (ids.length === 0) {
    return new Map();
  }
  const result = new Map<string, PersonGroup[]>();
  for (const id of ids) {
    result.set(id, []);
  }

  const rows = await tx<
    { person_id: string; id: string; name: string; role: string; colour: string }[]
  >`
    select
      gm.person_id::text as person_id,
      g.id::text as id,
      g.name,
      gm.role,
      g.colour
    from app.group_members gm
    inner join app.groups g
      on g.id = gm.group_id
      and g.org_id = gm.org_id
      and g.community_id = gm.community_id
    where gm.person_id = any(${ids}::uuid[])
      and gm.org_id = current_setting('app.org_id')::uuid
      and gm.community_id = current_setting('app.community_id')::uuid
      and g.status = 'active'
    order by g.name_key asc, g.id asc
  `;

  for (const row of rows) {
    result.get(row.person_id)?.push({
      id: row.id,
      name: row.name,
      role: row.role as GroupMemberRole,
      colour: row.colour as GroupColour,
    });
  }

  return result;
}

// Who email to groups goes to: the adult members of these active groups, or of every active group
// when groupIds is null. Ids only. A child and a hidden contact are never in the answer. With
// personId, the answer is about that person alone.
export async function activeGroupMemberIds(
  tx: AppTransaction,
  input: { groupIds: readonly string[] | null; personId?: string },
): Promise<string[]> {
  const { groupIds, personId } = input;
  const ids = [...(groupIds ?? []), ...(personId === undefined ? [] : [personId])];
  if (ids.some((id) => typeof id !== "string" || !UUID_RE.test(id))) {
    throw new GroupsError("invalid_input");
  }
  const rows = await tx<{ person_id: string }[]>`
    select distinct gm.person_id::text as person_id
    from app.group_members gm
    inner join app.groups g
      on g.id = gm.group_id
      and g.org_id = gm.org_id
      and g.community_id = gm.community_id
    where gm.org_id = current_setting('app.org_id')::uuid
      and gm.community_id = current_setting('app.community_id')::uuid
      and g.status = 'active'
      ${groupIds === null ? tx`` : tx`and g.id = any(${[...groupIds]}::uuid[])`}
      ${personId === undefined ? tx`` : tx`and gm.person_id = ${personId}::uuid`}
  `;
  return visiblePersonIds(
    tx,
    rows.map((row) => row.person_id),
    { childView: "presence" },
  );
}
