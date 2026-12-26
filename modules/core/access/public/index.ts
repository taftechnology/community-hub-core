import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("access.owner.bootstrapped");
defineAuditPurpose("access.owner.bootstrapped");
defineAuditAction("access.role.granted");
defineAuditPurpose("access.role.granted");
defineAuditAction("access.role.revoked");
defineAuditPurpose("access.role.revoked");
defineAuditAction("access.custom_role.created");
defineAuditPurpose("access.custom_role.created");
defineAuditAction("access.custom_role.updated");
defineAuditPurpose("access.custom_role.updated");
defineAuditAction("access.custom_role.deleted");
defineAuditPurpose("access.custom_role.deleted");
defineAuditAction("access.user.linked");
defineAuditPurpose("access.user.linked");
defineAuditAction("access.user.unlinked");
defineAuditPurpose("access.user.unlinked");
defineAuditAction("access.permission.denied");
defineAuditPurpose("access.permission.denied");
defineAuditPurpose("access.roles.manage");
defineAuditPurpose("access.roles.view");
defineAuditPurpose("access.users.manage");
defineAuditAction("access.users.listed");
defineAuditPurpose("access.users.listed");
defineAuditPurpose("access.users.view");
defineAuditAction("access.invitation.created");
defineAuditPurpose("access.invitation.created");
defineAuditAction("access.invitation.resent");
defineAuditPurpose("access.invitation.resent");
defineAuditAction("access.invitation.revoked");
defineAuditPurpose("access.invitation.revoked");
defineAuditAction("access.invitation.accepted");
defineAuditPurpose("access.invitation.accepted");
defineAuditAction("access.invitation.voided");
defineAuditPurpose("access.invitation.voided");
defineAuditAction("access.invitations.listed");
defineAuditPurpose("access.invitations.listed");
defineAuditPurpose("access.user.not_member");
defineAuditPurpose("people.person.view");
defineAuditPurpose("people.restricted.read");
// The Community Admin's View of one child field (ADR 0017). The action is written once per View,
// with the purpose of the field viewed. Three segments each: the audit table's check allows no more.
defineAuditAction("people.minor.field_viewed");
defineAuditPurpose("people.minor_view.name");
defineAuditPurpose("people.minor_view.date_of_birth");
defineAuditPurpose("people.minor_view.email");
defineAuditPurpose("people.minor_view.phone");
defineAuditPurpose("people.minor_view.gender");
defineAuditPurpose("people.minor_view.address");
defineAuditPurpose("people.minor_view.life_event_type");
defineAuditPurpose("people.minor_view.life_event_date");
defineAuditPurpose("people.minor_view.life_event_place");
defineAuditPurpose("people.minor_view.life_event_notes");
defineAuditPurpose("people.minor_view.life_event_title");
defineAuditAction("access.second_factor.reset");
defineAuditPurpose("access.second_factor.reset");
// Issuing a set-up code (ADR 0024). The action is written once per issue; denials use the purpose
// with the existing denied action.
defineAuditAction("access.setup_code.issued");
defineAuditPurpose("access.setup_code.issue");
defineAuditAction("access.member.deactivated");
defineAuditPurpose("access.member.deactivated");
defineAuditAction("access.member.reactivated");
defineAuditPurpose("access.member.reactivated");
defineAuditAction("access.member.removed");
defineAuditPurpose("access.member.removed");
// "Reset app passkey" from Contact Details (ADR 0045). IDs only.
defineAuditAction("access.member.app_passkey_reset");
defineAuditPurpose("access.member.app_passkey_reset");
// A parishioner deletes their own account (ADR 0040). IDs only: the account and the contact.
defineAuditAction("access.member.self_deleted");
defineAuditPurpose("access.member.self_deleted");

export { AccessError } from "../domain/error.js";
export type { InvitationAddresses } from "../domain/invitation-addresses.js";
export {
  type InvitationMail,
  InvitationMailUnavailable,
  rejectingInvitationMail,
} from "../domain/invitation-mail.js";
export { buildInvitationToken, parseInvitationToken } from "../domain/invitation-token.js";
export {
  createCustomRole,
  deleteCustomRole,
  updateCustomRole,
} from "../infrastructure/custom-roles.js";
export {
  grantRole,
  revokeRole,
  bootstrapOwner,
  findOwner,
  linkUser,
  unlinkUser,
} from "../infrastructure/grants.js";
export { holdsAnyGrant } from "../infrastructure/holds-any-grant.js";
export { holdsPermission } from "../infrastructure/holds-permission.js";
export { listPermissionHolders } from "../infrastructure/permission-holders.js";
export { listMembersHoldingPermission } from "../infrastructure/members-holding-permission.js";
export { isCommunityAdmin } from "../infrastructure/community-admin.js";
export {
  communityLabel,
  listUserCommunities,
  type UserCommunity,
} from "../infrastructure/user-communities.js";
export {
  finishMinorView,
  prepareMinorView,
  recordMinorViewFactorRefusal,
  type MinorViewInput,
  type MinorViewValue,
} from "../infrastructure/minor-view.js";
export {
  createInvitation,
  listInvitations,
  resendInvitation,
  revokeInvitation,
  proveInvitation,
  acceptInvitation,
  deleteInvitationAfterMailFailure,
  voidInvitationAfterMailFailure,
  type CreateInvitationInput,
  type ListInvitationsInput,
  type InvitationListItem,
  type ResendInvitationInput,
  type RevokeInvitationInput,
  type ProveInvitationInput,
  type AcceptInvitationInput,
  type MailFailureInput,
} from "../infrastructure/invitations.js";
export { readPersonForActor } from "../infrastructure/restricted-read.js";
export { deleteBlockers, type DeleteBlockersResult } from "../infrastructure/delete-blockers.js";
export {
  readAppOnlyMembers,
  setMemberStatus,
  type MemberStatus,
  type SetMemberStatusInput,
} from "../infrastructure/member-status.js";
export { readAppMember, type AppMember } from "../infrastructure/member-app.js";
export { memberAccess, type MemberAccess } from "../infrastructure/member-access.js";
export {
  enrolMember,
  type EnrolMemberInput,
  type EnrolMemberResult,
} from "../infrastructure/member-enrolment.js";
export { selfDeleteMember, type SelfDeleteResult } from "../infrastructure/self-delete.js";
export {
  authoriseMemberRemoval,
  removeMember,
  type MemberRemovalInput,
} from "../infrastructure/member-removal.js";
export {
  authoriseAppPasskeyReset,
  recordAppPasskeyReset,
  type AppPasskeyResetInput,
} from "../infrastructure/member-passkey-reset.js";
export {
  authoriseSecondFactorReset,
  recordAdminReset,
  recordSetupCodeIssued,
  recordSupportRequired,
  targetInOtherOrganisation,
  type AuthoriseSecondFactorResetResult,
  type SecondFactorAccessPurpose,
  type SecondFactorResetAccessInput,
} from "../infrastructure/second-factor-reset.js";
