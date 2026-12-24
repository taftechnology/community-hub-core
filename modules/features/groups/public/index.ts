import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("groups.group.created");
defineAuditPurpose("groups.group.created");
defineAuditAction("groups.group.updated");
defineAuditPurpose("groups.group.updated");
defineAuditAction("groups.group.archived");
defineAuditPurpose("groups.group.archived");
defineAuditAction("groups.member.added");
defineAuditPurpose("groups.member.added");
defineAuditAction("groups.member.removed");
defineAuditPurpose("groups.member.removed");
defineAuditAction("groups.member.role_changed");
defineAuditPurpose("groups.member.role_changed");
defineAuditAction("groups.roster.exported");
defineAuditPurpose("groups.roster.exported");

export { GroupsError } from "../domain/error.js";
export {
  createGroup,
  updateGroup,
  archiveGroup,
  restoreGroup,
  listGroups,
  readGroup,
  readGroupDetail,
  listGroupsPage,
  GROUPS_PAGE_SIZE,
  type GroupKind,
  type GroupStatus,
  type GroupRecord,
  type CreateGroupInput,
  type UpdateGroupInput,
  type ArchiveGroupInput,
  type RestoreGroupInput,
  type ListGroupsOptions,
  type GroupCrypto,
  type GroupStatusFilter,
  type ListGroupsPageInput,
  type ListGroupsPageResult,
  type GroupLeader,
  type GroupListItem,
  type GroupCounts,
  type ReadGroupDetailInput,
  type GroupDetail,
  type GroupDetailMember,
} from "../infrastructure/groups.js";
export { DEFAULT_GROUP_COLOUR, GROUP_COLOURS, type GroupColour } from "../domain/fields.js";
export {
  activeGroupMemberIds,
  activeGroupsForPersons,
  addMember,
  addMembers,
  MAX_MEMBERS_PER_BATCH,
  removeMember,
  setMemberRole,
  listMembers,
  groupLeaderFact,
  personIdsInGroup,
  type GroupMemberRole,
  type GroupMemberRecord,
  type AddMemberInput,
  type AddMembersInput,
  type RemoveMemberInput,
  type SetMemberRoleInput,
  type ListMembersInput,
  type ListMembersResult,
  type MemberViewOptions,
  type PersonGroup,
} from "../infrastructure/members.js";
export { exportRosterCsv, type ExportRosterCsvInput } from "../infrastructure/export.js";
