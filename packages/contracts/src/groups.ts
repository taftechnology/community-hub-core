import { z } from "zod";

const slug = z.string().min(1);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

// The ten design-system tones a group may take (packages/tokens/src/tokens.json). The groups module
// and the database CHECK list the same keys; a test in apps/api compares them.
export const GROUP_COLOURS = [
  "blue",
  "green",
  "orange",
  "violet",
  "pink",
  "fuchsia",
  "teal",
  "amber",
  "rose",
  "cyan",
] as const;

export const GROUP_KINDS = ["ministry", "group"] as const;
export const GROUP_STATUSES = ["active", "archived"] as const;
export const GROUP_LIST_STATUSES = ["active", "archived", "all"] as const;
export const GROUP_MEMBER_ROLES = ["leader", "member"] as const;

// The most people one add-members request, or one create, may carry.
export const MAX_GROUP_MEMBERS_PER_REQUEST = 50;

export type GroupColour = (typeof GROUP_COLOURS)[number];
export type GroupKind = (typeof GROUP_KINDS)[number];
export type GroupStatus = (typeof GROUP_STATUSES)[number];
export type GroupMemberRole = (typeof GROUP_MEMBER_ROLES)[number];

const groupName = z.string().trim().min(1).max(120);
const description = z.string().max(2000);
const category = z.string().trim().min(1).max(60);
const location = z.string().trim().min(1).max(200);
const meetingDay = z.number().int().min(1).max(7);
const meetingTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const listSearch = z.string().trim().min(1).max(120);

const memberIds = z
  .array(uuid)
  .min(1)
  .max(MAX_GROUP_MEMBERS_PER_REQUEST)
  .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
    message: "person ids must be unique",
  });

// Every request body is strict: a field the contract does not name (childView, includeRestricted,
// a community or organisation id) is a 400. Who may see a child is read on the server from the
// caller's community_admin role, never from the body (ADR 0017).

export const listGroupsBody = z
  .object({
    communitySlug: slug,
    search: listSearch.optional(),
    category: category.optional(),
    status: z.enum(GROUP_LIST_STATUSES).optional(),
    page: z.number().int().min(1).max(100_000).optional(),
  })
  .strict();

export const readGroupBody = z
  .object({
    communitySlug: slug,
    groupId: uuid,
  })
  .strict();

export const listGroupMembersBody = readGroupBody;

export const createGroupBody = z
  .object({
    communitySlug: slug,
    name: groupName,
    description: description.nullable().optional(),
    kind: z.enum(GROUP_KINDS),
    category: category.nullable().optional(),
    colour: z.enum(GROUP_COLOURS).optional(),
    location: location.nullable().optional(),
    meetingDay: meetingDay.nullable().optional(),
    meetingTime: meetingTime.nullable().optional(),
    memberIds: memberIds.optional(),
  })
  .strict();

// updatedAt is the version: the value the caller read. It answers 409 stale when the group moved on.
export const updateGroupBody = z
  .object({
    communitySlug: slug,
    groupId: uuid,
    updatedAt: z.string().datetime(),
    name: groupName.optional(),
    description: description.nullable().optional(),
    kind: z.enum(GROUP_KINDS).optional(),
    category: category.nullable().optional(),
    colour: z.enum(GROUP_COLOURS).optional(),
    location: location.nullable().optional(),
    meetingDay: meetingDay.nullable().optional(),
    meetingTime: meetingTime.nullable().optional(),
  })
  .strict();

export const archiveGroupBody = readGroupBody;
export const restoreGroupBody = readGroupBody;
export const exportGroupBody = readGroupBody;

export const addGroupMembersBody = z
  .object({
    communitySlug: slug,
    groupId: uuid,
    personIds: memberIds,
  })
  .strict();

export const removeGroupMemberBody = z
  .object({
    communitySlug: slug,
    groupId: uuid,
    personId: uuid,
  })
  .strict();

export const setGroupMemberRoleBody = z
  .object({
    communitySlug: slug,
    groupId: uuid,
    personId: uuid,
    role: z.enum(GROUP_MEMBER_ROLES),
  })
  .strict();

// A contact's groups (POST /v1/people/groups).
export const personGroupsBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
  })
  .strict();

export const groupSummary = z
  .object({
    id: uuid,
    name: z.string().min(1),
    description: z.string().nullable(),
    kind: z.enum(GROUP_KINDS),
    status: z.enum(GROUP_STATUSES),
    category: z.string().nullable(),
    colour: z.enum(GROUP_COLOURS),
    meetingDay: z.number().int().min(1).max(7).nullable(),
    meetingTime: z.string().nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

// A leader is an adult, for every caller. A child is never a leader in any list.
export const groupLeader = z
  .object({
    personId: uuid,
    givenName: z.string(),
    familyName: z.string(),
  })
  .strict();

export const groupListItem = groupSummary
  .extend({
    memberCount: z.number().int().min(0),
    leaders: z.array(groupLeader),
  })
  .strict();

export const listGroupsResponse = z
  .object({
    items: z.array(groupListItem),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
    counts: z
      .object({
        totalGroups: z.number().int().min(0),
        activeGroups: z.number().int().min(0),
        archivedGroups: z.number().int().min(0),
        totalMembers: z.number().int().min(0),
      })
      .strict(),
    categories: z.array(z.string()),
  })
  .strict();

// One group with its decrypted location, as the group page and the edit form read it.
export const groupDetail = groupListItem
  .extend({
    location: z.string().nullable(),
  })
  .strict();

export const readGroupResponse = z.object({ group: groupDetail }).strict();

export const groupMemberAdult = z
  .object({
    kind: z.literal("adult"),
    personId: uuid,
    givenName: z.string(),
    familyName: z.string(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    role: z.enum(GROUP_MEMBER_ROLES),
    addedAt: z.string().datetime(),
  })
  .strict();

// A child is an id and a label ("Child n") and nothing else: no name, contact, role or date.
export const groupMemberChild = z
  .object({
    kind: z.literal("child"),
    personId: uuid,
    label: z.string().min(1),
  })
  .strict();

export const groupMember = z.discriminatedUnion("kind", [groupMemberAdult, groupMemberChild]);

export const listGroupMembersResponse = z.object({ members: z.array(groupMember) }).strict();

export const groupWriteResponse = z.object({ group: groupSummary }).strict();

export const addGroupMembersResponse = z.object({ personIds: z.array(uuid) }).strict();

export const removeGroupMemberResponse = z.object({ removed: z.literal(true) }).strict();

export const setGroupMemberRoleResponse = z.object({ role: z.enum(GROUP_MEMBER_ROLES) }).strict();

// A group a contact belongs to. A child has no role here: it is never shown.
export const personGroup = z
  .object({
    id: uuid,
    name: z.string().min(1),
    colour: z.enum(GROUP_COLOURS),
    role: z.enum(GROUP_MEMBER_ROLES).optional(),
  })
  .strict();

export const personGroupsResponse = z.object({ groups: z.array(personGroup) }).strict();

// A 409 carries one of these codes; every other refusal is an empty body.
export const GROUP_CONFLICT_CODES = [
  "duplicate_name",
  "group_archived",
  "stale",
  "already_member",
] as const;

export const groupConflictBody = z.object({ code: z.enum(GROUP_CONFLICT_CODES) }).strict();

export const GROUP_EXPORT_FILE_NAME = "group-members.csv";

export type ListGroupsBody = z.infer<typeof listGroupsBody>;
export type ReadGroupBody = z.infer<typeof readGroupBody>;
export type CreateGroupBody = z.infer<typeof createGroupBody>;
export type UpdateGroupBody = z.infer<typeof updateGroupBody>;
export type AddGroupMembersBody = z.infer<typeof addGroupMembersBody>;
export type RemoveGroupMemberBody = z.infer<typeof removeGroupMemberBody>;
export type SetGroupMemberRoleBody = z.infer<typeof setGroupMemberRoleBody>;
export type PersonGroupsBody = z.infer<typeof personGroupsBody>;
export type GroupSummary = z.infer<typeof groupSummary>;
export type GroupListItem = z.infer<typeof groupListItem>;
export type ListGroupsResponse = z.infer<typeof listGroupsResponse>;
export type GroupDetail = z.infer<typeof groupDetail>;
export type ReadGroupResponse = z.infer<typeof readGroupResponse>;
export type GroupMember = z.infer<typeof groupMember>;
export type ListGroupMembersResponse = z.infer<typeof listGroupMembersResponse>;
export type GroupWriteResponse = z.infer<typeof groupWriteResponse>;
export type AddGroupMembersResponse = z.infer<typeof addGroupMembersResponse>;
export type RemoveGroupMemberResponse = z.infer<typeof removeGroupMemberResponse>;
export type SetGroupMemberRoleResponse = z.infer<typeof setGroupMemberRoleResponse>;
export type PersonGroup = z.infer<typeof personGroup>;
export type PersonGroupsResponse = z.infer<typeof personGroupsResponse>;
export type GroupConflictBody = z.infer<typeof groupConflictBody>;
