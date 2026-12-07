import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import {
  openCommunityField,
  readPerson,
  readRosterNames,
  sealCommunityField,
  visiblePersonIds,
  type ChildView,
} from "@community-hub/people";
import { recordSuccess } from "@community-hub/usage";

import { GroupsError } from "../domain/error.js";
import {
  checkMeetingPair,
  DEFAULT_GROUP_COLOUR,
  parseCategory,
  parseColour,
  parseLocation,
  parseMeetingDay,
  parseMeetingTime,
  type GroupColour,
} from "../domain/fields.js";
import { normaliseName, parseGroupName } from "../domain/name.js";
import { isChildView } from "./child-view.js";
import { addMember, type GroupMemberRole } from "./members.js";

// The label a group's location is sealed under (the same label the schema column declares).
const LOCATION_LABEL = "groups.group_location";
const MAX_MEMBERS_ON_CREATE = 50;
export const GROUPS_PAGE_SIZE = 25;
const MAX_SEARCH = 120;
const MAX_PAGE = 100_000;

// What a function needs to seal or open a location, or to add members: the KMS and the key ARN. It
// is optional on the functions that only need it when a location or members are given.
export interface GroupCrypto {
  kms: KmsPort;
  keyArn: string;
}

export type GroupKind = "ministry" | "group";
export type GroupStatus = "active" | "archived";

export interface GroupRecord {
  id: string;
  name: string;
  nameKey: string;
  description: string | null;
  kind: GroupKind;
  status: GroupStatus;
  category: string | null;
  colour: GroupColour;
  // ISO day of the week (Monday is 1) and "HH:MM". The location is not on the record: it is
  // encrypted, and only readGroupDetail opens it.
  meetingDay: number | null;
  meetingTime: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateGroupInput {
  groupId?: string;
  name: string;
  description?: string | null;
  kind: GroupKind;
  category?: string | null;
  colour?: string;
  // Sealed before it is stored; needs the crypto argument.
  location?: string | null;
  meetingDay?: number | null;
  meetingTime?: string | null;
  // Adults to add in the same transaction (at most 50, no duplicates). Needs the crypto argument,
  // childView and an actor. A bad id fails the create, and the caller's transaction rolls back.
  memberIds?: string[];
  childView?: ChildView;
  now: Date;
  actorUserId: string | null;
}

export interface UpdateGroupInput {
  name?: string;
  description?: string | null;
  kind?: GroupKind;
  category?: string | null;
  colour?: string;
  // A value is sealed and needs the crypto argument; null clears it; leaving it out keeps it.
  location?: string | null;
  meetingDay?: number | null;
  meetingTime?: string | null;
  // The updatedAt the caller read. When it is given and the group has moved on, the update raises
  // "stale" and writes nothing.
  expectedUpdatedAt?: Date;
  now: Date;
  actorUserId: string | null;
}

export interface ArchiveGroupInput {
  now: Date;
  actorUserId: string | null;
}

export interface RestoreGroupInput {
  now: Date;
  actorUserId: string | null;
}

export interface ListGroupsOptions {
  includeArchived?: boolean;
}

interface StoredGroup {
  id: string;
  name: string;
  name_key: string;
  description: string | null;
  kind: string;
  status: string;
  category: string | null;
  colour: string;
  meeting_day: number | null;
  meeting_time: string | null;
  created_at: Date | string;
  updated_at: Date | string;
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireActorUserId(actorUserId: string | null): void {
  if (!(actorUserId === null || (typeof actorUserId === "string" && UUID_RE.test(actorUserId)))) {
    throw new GroupsError("invalid_input");
  }
}

function classifyUniqueViolation(error: unknown): "duplicate_name" | "invalid_input" | undefined {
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
      if (constraint === "groups_active_name_key_unique") {
        return "duplicate_name";
      }
      return "invalid_input";
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

function mapGroup(row: StoredGroup): GroupRecord {
  return {
    id: row.id,
    name: row.name,
    nameKey: row.name_key,
    description: row.description,
    kind: row.kind as GroupKind,
    status: row.status as GroupStatus,
    category: row.category,
    colour: row.colour as GroupColour,
    meetingDay: row.meeting_day,
    meetingTime: row.meeting_time,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
  };
}

function requireCrypto(crypto: GroupCrypto | undefined): GroupCrypto {
  if (
    crypto === undefined ||
    typeof crypto.keyArn !== "string" ||
    crypto.keyArn.length === 0 ||
    typeof crypto.kms !== "object" ||
    crypto.kms === null
  ) {
    throw new GroupsError("invalid_input");
  }
  return crypto;
}

export async function createGroup(
  tx: AppTransaction,
  input: CreateGroupInput,
  crypto?: GroupCrypto,
): Promise<GroupRecord> {
  requireActorUserId(input.actorUserId);
  const { name: cleanName, nameKey } = parseGroupName(input.name);

  if (
    input.description !== undefined &&
    input.description !== null &&
    input.description.length > 2000
  ) {
    throw new GroupsError("invalid_input");
  }
  if (input.kind !== "ministry" && input.kind !== "group") {
    throw new GroupsError("invalid_input");
  }
  if (input.groupId !== undefined && !UUID_RE.test(input.groupId)) {
    throw new GroupsError("invalid_input");
  }
  const category = input.category === undefined ? null : parseCategory(input.category);
  const colour = input.colour === undefined ? DEFAULT_GROUP_COLOUR : parseColour(input.colour);
  const location = input.location === undefined ? null : parseLocation(input.location);
  const meetingDay = input.meetingDay === undefined ? null : parseMeetingDay(input.meetingDay);
  const meetingTime = input.meetingTime === undefined ? null : parseMeetingTime(input.meetingTime);
  checkMeetingPair(meetingDay, meetingTime);

  const memberIds = input.memberIds ?? [];
  if (
    !Array.isArray(memberIds) ||
    memberIds.length > MAX_MEMBERS_ON_CREATE ||
    new Set(memberIds).size !== memberIds.length ||
    memberIds.some((id) => typeof id !== "string" || !UUID_RE.test(id))
  ) {
    throw new GroupsError("invalid_input");
  }
  if (memberIds.length > 0) {
    // Adding members needs an actor to audit, and a view that says which children an actor may add.
    if (input.actorUserId === null || !isChildView(input.childView)) {
      throw new GroupsError("invalid_input");
    }
  }

  const groupId = input.groupId ?? newId();
  const description = input.description ?? null;
  // A location is sealed under the community key, bound to this group's id. Without the crypto
  // argument it is refused: it is never stored in the clear.
  let locationBytes: Uint8Array | null = null;
  if (location !== null) {
    const sealing = requireCrypto(crypto);
    locationBytes = await sealCommunityField(tx, sealing.kms, sealing.keyArn, {
      label: LOCATION_LABEL,
      rowId: groupId,
      value: location,
    });
  }

  let inserted: StoredGroup;
  try {
    await tx.savepoint(async (sp) => {
      const rows = await sp<StoredGroup[]>`
        insert into app.groups (
          id, org_id, community_id, name, name_key, description, kind, status,
          category, colour, location, meeting_day, meeting_time, created_at, updated_at
        ) values (
          ${groupId}::uuid,
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${cleanName},
          ${nameKey},
          ${description},
          ${input.kind},
          'active',
          ${category},
          ${colour},
          ${locationBytes},
          ${meetingDay},
          ${meetingTime}::time,
          ${input.now},
          ${input.now}
        )
        returning id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
      `;
      inserted = rows[0]!;
    });
  } catch (error) {
    const violation = classifyUniqueViolation(error);
    if (violation) {
      throw new GroupsError(violation);
    }
    throw error;
  }

  const rec = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: rec.actorKind,
    actorId: rec.actorId,
    action: "groups.group.created",
    purpose: "groups.group.created",
    targetIds: [groupId],
  });

  // The members go in the same transaction. A bad id throws, and the caller's transaction rolls
  // the group back with it.
  for (const personId of memberIds) {
    const members = requireCrypto(crypto);
    await addMember(tx, members.kms, members.keyArn, {
      groupId,
      personId,
      role: "member" satisfies GroupMemberRole,
      now: input.now,
      actorUserId: input.actorUserId as string,
      childView: input.childView as ChildView,
    });
  }

  await recordSuccess(tx, "groups.basic", input.now);
  return mapGroup(inserted!);
}

export async function readGroup(tx: AppTransaction, groupId: string): Promise<GroupRecord> {
  if (!UUID_RE.test(groupId)) {
    throw new GroupsError("group_not_found");
  }
  const rows = await tx<StoredGroup[]>`
    select id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
    from app.groups
    where id = ${groupId}::uuid
  `;
  if (rows.length === 0) {
    throw new GroupsError("group_not_found");
  }
  return mapGroup(rows[0]!);
}

export async function updateGroup(
  tx: AppTransaction,
  groupId: string,
  input: UpdateGroupInput,
  crypto?: GroupCrypto,
): Promise<GroupRecord> {
  requireActorUserId(input.actorUserId);
  if (
    input.expectedUpdatedAt !== undefined &&
    !(input.expectedUpdatedAt instanceof Date && !Number.isNaN(input.expectedUpdatedAt.getTime()))
  ) {
    throw new GroupsError("invalid_input");
  }
  const existing = await readGroup(tx, groupId);
  if (existing.status === "archived") {
    throw new GroupsError("group_archived");
  }

  let cleanName = existing.name;
  let nameKey = existing.nameKey;
  if (input.name !== undefined) {
    const parsed = parseGroupName(input.name);
    cleanName = parsed.name;
    nameKey = parsed.nameKey;
  }

  let description = existing.description;
  if (input.description !== undefined) {
    if (input.description !== null && input.description.length > 2000) {
      throw new GroupsError("invalid_input");
    }
    description = input.description;
  }

  let kind = existing.kind;
  if (input.kind !== undefined) {
    if (input.kind !== "ministry" && input.kind !== "group") {
      throw new GroupsError("invalid_input");
    }
    kind = input.kind;
  }

  const category = input.category === undefined ? existing.category : parseCategory(input.category);
  const colour = input.colour === undefined ? existing.colour : parseColour(input.colour);
  const meetingDay =
    input.meetingDay === undefined ? existing.meetingDay : parseMeetingDay(input.meetingDay);
  const meetingTime =
    input.meetingTime === undefined ? existing.meetingTime : parseMeetingTime(input.meetingTime);
  checkMeetingPair(meetingDay, meetingTime);

  // A location that is not given stays as it is. One that is given is sealed (or cleared by null).
  const setLocation = input.location !== undefined;
  let locationBytes: Uint8Array | null = null;
  if (input.location !== undefined) {
    const location = parseLocation(input.location);
    if (location !== null) {
      const sealing = requireCrypto(crypto);
      locationBytes = await sealCommunityField(tx, sealing.kms, sealing.keyArn, {
        label: LOCATION_LABEL,
        rowId: groupId,
        value: location,
      });
    }
  }

  const expected = input.expectedUpdatedAt ?? null;
  const outcome: { row: StoredGroup | undefined } = { row: undefined };
  try {
    await tx.savepoint(async (sp) => {
      const rows = await sp<StoredGroup[]>`
        update app.groups
        set name = ${cleanName},
            name_key = ${nameKey},
            description = ${description},
            kind = ${kind},
            category = ${category},
            colour = ${colour},
            location = case when ${setLocation}::boolean then ${locationBytes} else location end,
            meeting_day = ${meetingDay},
            meeting_time = ${meetingTime}::time,
            updated_at = ${input.now}
        where id = ${groupId}::uuid
          and status = 'active'
          and (${expected}::timestamptz is null or updated_at = ${expected}::timestamptz)
        returning id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
      `;
      outcome.row = rows[0];
    });
  } catch (error) {
    if (error instanceof GroupsError) {
      throw error;
    }
    const violation = classifyUniqueViolation(error);
    if (violation) {
      throw new GroupsError(violation);
    }
    throw error;
  }

  const updated = outcome.row;
  if (updated === undefined) {
    // Nothing matched: the group was archived since the read above, or another edit landed first.
    const current = await readGroup(tx, groupId);
    throw new GroupsError(current.status === "archived" ? "group_archived" : "stale");
  }

  const rec = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: rec.actorKind,
    actorId: rec.actorId,
    action: "groups.group.updated",
    purpose: "groups.group.updated",
    targetIds: [groupId],
  });

  return mapGroup(updated);
}

export async function archiveGroup(
  tx: AppTransaction,
  groupId: string,
  input: ArchiveGroupInput,
): Promise<GroupRecord> {
  requireActorUserId(input.actorUserId);
  const existing = await readGroup(tx, groupId);
  if (existing.status === "archived") {
    return existing;
  }

  const rows = await tx<StoredGroup[]>`
    update app.groups
    set status = 'archived',
        updated_at = ${input.now}
    where id = ${groupId}::uuid
    returning id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
  `;
  if (rows.length === 0) {
    throw new GroupsError("group_not_found");
  }

  const rec = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: rec.actorKind,
    actorId: rec.actorId,
    action: "groups.group.archived",
    purpose: "groups.group.archived",
    targetIds: [groupId],
  });

  return mapGroup(rows[0]!);
}

export async function restoreGroup(
  tx: AppTransaction,
  groupId: string,
  input: RestoreGroupInput,
): Promise<GroupRecord> {
  requireActorUserId(input.actorUserId);
  const existing = await readGroup(tx, groupId);
  if (existing.status === "active") {
    return existing;
  }

  let restored: StoredGroup;
  try {
    await tx.savepoint(async (sp) => {
      const rows = await sp<StoredGroup[]>`
        update app.groups
        set status = 'active',
            updated_at = ${input.now}
        where id = ${groupId}::uuid
        returning id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
      `;
      restored = rows[0]!;
    });
  } catch (error) {
    if (error instanceof GroupsError) {
      throw error;
    }
    const violation = classifyUniqueViolation(error);
    if (violation) {
      throw new GroupsError(violation);
    }
    throw error;
  }

  const rec = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: rec.actorKind,
    actorId: rec.actorId,
    action: "groups.group.updated",
    purpose: "groups.group.updated",
    targetIds: [groupId],
  });

  return mapGroup(restored!);
}

export async function listGroups(
  tx: AppTransaction,
  options?: ListGroupsOptions,
): Promise<GroupRecord[]> {
  if (options?.includeArchived) {
    const rows = await tx<StoredGroup[]>`
      select id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
      from app.groups
      order by name_key asc, id asc
    `;
    return rows.map(mapGroup);
  }

  const rows = await tx<StoredGroup[]>`
    select id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
    from app.groups
    where status = 'active'
    order by name_key asc, id asc
  `;
  return rows.map(mapGroup);
}

export type GroupStatusFilter = GroupStatus | "all";

export interface ListGroupsPageInput {
  // A case-insensitive substring of the name.
  search?: string | null;
  // An exact category.
  category?: string | null;
  // Default "active".
  status?: GroupStatusFilter;
  // 1-based, default 1; GROUPS_PAGE_SIZE a page.
  page?: number;
  actorUserId: string;
  // Required, with no default. Children are counted only under "admin"; they are never leaders.
  childView: ChildView;
}

export interface GroupLeader {
  personId: string;
  givenName: string;
  familyName: string;
}

// A group as the list shows it. The location is not here: a list never opens it.
export interface GroupListItem extends GroupRecord {
  // Members who are not hidden; children only under childView "admin".
  memberCount: number;
  // Adults with the leader role, for every caller.
  leaders: GroupLeader[];
}

export interface GroupCounts {
  totalGroups: number;
  activeGroups: number;
  archivedGroups: number;
  // Memberships of groups that are not archived, counted as memberCount is.
  totalMembers: number;
}

export interface ListGroupsPageResult {
  items: GroupListItem[];
  page: number;
  pageSize: number;
  // The groups the filters match, over all pages.
  total: number;
  // Counts for the whole community, not narrowed by the filters.
  counts: GroupCounts;
  // The categories in use in this community.
  categories: string[];
}

export async function listGroupsPage(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListGroupsPageInput,
): Promise<ListGroupsPageResult> {
  if (
    typeof input !== "object" ||
    input === null ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new GroupsError("invalid_input");
  }
  const status = input.status ?? "active";
  if (status !== "active" && status !== "archived" && status !== "all") {
    throw new GroupsError("invalid_input");
  }
  const page = input.page ?? 1;
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
    throw new GroupsError("invalid_input");
  }
  let search: string | null = null;
  if (input.search !== undefined && input.search !== null) {
    if (typeof input.search !== "string" || input.search.trim().length > MAX_SEARCH) {
      throw new GroupsError("invalid_input");
    }
    const key = normaliseName(input.search);
    search = key.length === 0 ? null : key;
  }
  const category =
    input.category === undefined || input.category === null ? null : parseCategory(input.category);

  const countRows = await tx<{ total: number; active: number; archived: number }[]>`
    select
      count(*)::int as total,
      (count(*) filter (where status = 'active'))::int as active,
      (count(*) filter (where status = 'archived'))::int as archived
    from app.groups
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const categoryRows = await tx<{ category: string }[]>`
    select distinct category
    from app.groups
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and category is not null
    order by category asc
  `;
  const totalRows = await tx<{ total: number }[]>`
    select count(*)::int as total
    from app.groups
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and (${search}::text is null or strpos(name_key, ${search}::text) > 0)
      and (${category}::text is null or category = ${category}::text)
      and (${status}::text = 'all' or status = ${status}::text)
  `;
  const pageRows = await tx<StoredGroup[]>`
    select id, name, name_key, description, kind, status, category, colour, meeting_day,
          to_char(meeting_time, 'HH24:MI') as meeting_time, created_at, updated_at
    from app.groups
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and (${search}::text is null or strpos(name_key, ${search}::text) > 0)
      and (${category}::text is null or category = ${category}::text)
      and (${status}::text = 'all' or status = ${status}::text)
    order by name_key asc, id asc
    limit ${GROUPS_PAGE_SIZE} offset ${(page - 1) * GROUPS_PAGE_SIZE}
  `;

  // Every membership of the community, with its group's status: one read serves the member counts
  // of the page, the leaders, and the Total Members card.
  const memberships = await tx<
    { group_id: string; person_id: string; role: string; status: string }[]
  >`
    select gm.group_id::text as group_id, gm.person_id::text as person_id, gm.role, g.status
    from app.group_members gm
    inner join app.groups g
      on g.org_id = gm.org_id
      and g.id = gm.group_id
    where gm.org_id = current_setting('app.org_id')::uuid
      and gm.community_id = current_setting('app.community_id')::uuid
    order by gm.added_at asc, gm.person_id asc
  `;
  // A hidden contact is left out, and a child unless the view is "admin".
  const visible = new Set(
    await visiblePersonIds(tx, [...new Set(memberships.map((row) => row.person_id))], {
      childView: input.childView,
    }),
  );
  const visibleMemberships = memberships.filter((row) => visible.has(row.person_id));
  const totalMembers = visibleMemberships.filter((row) => row.status !== "archived").length;

  const pageIds = new Set(pageRows.map((row) => row.id));
  const leaderIds = [
    ...new Set(
      visibleMemberships
        .filter((row) => row.role === "leader" && pageIds.has(row.group_id))
        .map((row) => row.person_id),
    ),
  ];
  const roster = await readRosterNames(tx, kms, keyArn, {
    personIds: leaderIds,
    childView: input.childView,
    actorUserId: input.actorUserId,
  });
  // Adults only: a child with the leader role is in roster.children, which is never read here.
  const adultLeaders = new Map(roster.adults.map((person) => [person.personId, person]));

  const items = pageRows.map((row): GroupListItem => {
    const inGroup = visibleMemberships.filter((member) => member.group_id === row.id);
    const leaders = inGroup.flatMap((member): GroupLeader[] => {
      const adult = adultLeaders.get(member.person_id);
      if (member.role !== "leader" || adult === undefined) {
        return [];
      }
      return [
        { personId: adult.personId, givenName: adult.givenName, familyName: adult.familyName },
      ];
    });
    return { ...mapGroup(row), memberCount: inGroup.length, leaders };
  });

  const counts = countRows[0];
  return {
    items,
    page,
    pageSize: GROUPS_PAGE_SIZE,
    total: totalRows[0]?.total ?? 0,
    counts: {
      totalGroups: counts?.total ?? 0,
      activeGroups: counts?.active ?? 0,
      archivedGroups: counts?.archived ?? 0,
      totalMembers,
    },
    categories: categoryRows.map((row) => row.category),
  };
}

export interface ReadGroupDetailInput {
  groupId: string;
  actorUserId: string;
  // Required, with no default. A child is listed, as an id and a label, only under "admin".
  childView: ChildView;
}

export type GroupDetailMember =
  | {
      kind: "adult";
      personId: string;
      givenName: string;
      familyName: string;
      email: string | null;
      phone: string | null;
      role: GroupMemberRole;
      addedAt: Date;
    }
  | {
      // A child has no name, contact, role or date here: an id and a label.
      kind: "child";
      personId: string;
      label: string;
    };

export interface GroupDetail {
  group: GroupRecord & { location: string | null };
  members: GroupDetailMember[];
}

// One group, with its decrypted location and its members. Each adult is read as a contact (and
// audited as such, for email and phone); a child is never opened. A hidden contact is not listed.
export async function readGroupDetail(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ReadGroupDetailInput,
): Promise<GroupDetail> {
  if (
    typeof input !== "object" ||
    input === null ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new GroupsError("invalid_input");
  }
  const group = await readGroup(tx, input.groupId);
  const locationRows = await tx<{ location: Uint8Array | null }[]>`
    select location
    from app.groups
    where id = ${group.id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  const location = await openCommunityField(tx, kms, keyArn, {
    label: LOCATION_LABEL,
    rowId: group.id,
    bytes: locationRows[0]?.location ?? null,
  });

  const memberRows = await tx<{ person_id: string; role: string; added_at: Date | string }[]>`
    select person_id::text as person_id, role, added_at
    from app.group_members
    where group_id = ${group.id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by added_at asc, person_id asc
  `;
  const roster = await readRosterNames(tx, kms, keyArn, {
    personIds: memberRows.map((row) => row.person_id),
    childView: input.childView,
    actorUserId: input.actorUserId,
  });
  const adults = new Set(roster.adults.map((person) => person.personId));
  const labelOf = new Map(roster.children.map((child) => [child.personId, child.label]));

  const members: GroupDetailMember[] = [];
  for (const row of memberRows) {
    if (adults.has(row.person_id)) {
      const person = await readPerson(tx, kms, keyArn, {
        personId: row.person_id,
        actorUserId: input.actorUserId,
      });
      if (person === null) {
        continue;
      }
      members.push({
        kind: "adult",
        personId: person.personId,
        givenName: person.givenName,
        familyName: person.familyName,
        email: person.email,
        phone: person.phone,
        role: row.role as GroupMemberRole,
        addedAt: new Date(row.added_at),
      });
      continue;
    }
    const label = labelOf.get(row.person_id);
    if (label !== undefined) {
      members.push({ kind: "child", personId: row.person_id, label });
    }
  }
  return { group: { ...group, location }, members };
}
