import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

// The tenant audit rows of an admin session (ADR 0034). Written with actor kind `support` and the
// operator's user id. Audit names have three parts.
defineAuditAction("support.session.started");
defineAuditAction("support.session.ended");
defineAuditAction("support.session.action");
defineAuditAction("support.session.refused");
defineAuditPurpose("support.session.started");
defineAuditPurpose("support.session.ended");
defineAuditPurpose("support.session.action");
defineAuditPurpose("support.session.refused");
// The App Store review account: the sign-in start that used it (written in the demo community's
// own log, ids only), and the owner's one-off that set or disabled it.
defineAuditAction("identity.review_account.used");
defineAuditAction("identity.review_account.set");
defineAuditAction("identity.review_account.disabled");
defineAuditPurpose("identity.review_account.used");
defineAuditPurpose("identity.review_account.set");
defineAuditPurpose("identity.review_account.disabled");
// The purpose of the support.session.action row each successful support write adds, one per write
// route an admin session may call (apps/api support-actor.ts SUPPORT_WRITE_PURPOSES).
defineAuditPurpose("support.action.entitlements_toggle");
defineAuditPurpose("support.action.service_times_save");
defineAuditPurpose("support.action.files_upload");
defineAuditPurpose("support.action.files_complete");
defineAuditPurpose("support.action.bulletins_save");
defineAuditPurpose("support.action.bulletins_set_status");
defineAuditPurpose("support.action.bulletins_duplicate");
defineAuditPurpose("support.action.bulletins_delete");
defineAuditPurpose("support.action.notices_create");
defineAuditPurpose("support.action.notices_update");
defineAuditPurpose("support.action.notices_duplicate");
defineAuditPurpose("support.action.notices_delete");
defineAuditPurpose("support.action.notices_approve");
defineAuditPurpose("support.action.notices_reject");
defineAuditPurpose("support.action.notices_pin");
defineAuditPurpose("support.action.notices_unpin");
defineAuditPurpose("support.action.events_create");
defineAuditPurpose("support.action.events_update");
defineAuditPurpose("support.action.events_unpublish");
defineAuditPurpose("support.action.events_duplicate");
defineAuditPurpose("support.action.events_delete");
defineAuditPurpose("support.action.campaigns_create");
defineAuditPurpose("support.action.campaigns_update");
defineAuditPurpose("support.action.campaigns_delete");

export { IdentityError } from "../domain/error.js";
export {
  MemberAccountMailUnavailable,
  rejectingMemberAccountMail,
  type MemberAccountMail,
} from "../domain/member-account-mail.js";
export {
  OperatorEnrolmentMailUnavailable,
  rejectingOperatorEnrolmentMail,
  type OperatorEnrolmentMail,
} from "../domain/operator-enrolment-mail.js";
export {
  OtpMailUnavailable,
  rejectingOtpMail,
  type OtpMail,
  type OtpMailPurpose,
} from "../domain/otp-mail.js";
export {
  rejectingSecondFactorNotice,
  SecondFactorNoticeUnavailable,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
} from "../domain/second-factor-notice.js";
export { androidApkKeyHashOrigin } from "../domain/member-passkey-origin.js";
export { formatSetupCode, generateSetupCode, normaliseSetupCode } from "../domain/setup-code.js";
export {
  readSecondFactorPrompt,
  startEmailOtp,
  verifyEmailOtp,
  type EmailOtpSecondFactorMethod,
  type EmailOtpSecondFactorState,
  type OtpPurpose,
} from "../infrastructure/email-otp.js";
export {
  createMemberSession,
  endMemberSessions,
  startMemberSignIn,
  verifyMemberSignIn,
  MEMBER_WRONG_TRIES_PER_HOUR,
  type MemberSessionTokens,
  type StartMemberSignInInput,
  type StartMemberSignInResult,
  type VerifyMemberSignInInput,
} from "../infrastructure/member-sign-in.js";
export {
  beginMemberPasskeyConfirm,
  beginMemberPasskeySetUp,
  finishMemberPasskeyConfirm,
  finishMemberPasskeySetUp,
  hasMemberPasskey,
  isMemberStepOpen,
  memberStepState,
  resetMemberPasskeys,
  sendMemberPasskeyResetNotice,
  type BeginMemberPasskeyConfirmResult,
  type BeginMemberPasskeySetUpResult,
  type FinishMemberPasskeyConfirmInput,
  type FinishMemberPasskeyConfirmResult,
  type FinishMemberPasskeySetUpInput,
  type FinishMemberPasskeySetUpResult,
  type MemberPasskeyConfig,
  type MemberPasskeyConfirmOptions,
  type MemberPasskeyDeps,
  type MemberPasskeyLogFields,
  type MemberStepInput,
  type MemberStepStateResult,
  type ResetMemberPasskeysInput,
} from "../infrastructure/member-passkey.js";
export {
  disableReviewAccount,
  isReviewAddress,
  setReviewAccount,
  startReviewSignIn,
} from "../infrastructure/review-account.js";
export { closeAccount, closedAccountAddress } from "../infrastructure/close-account.js";
export { ensureIdentityKey } from "../infrastructure/identity-key.js";
export {
  findOrCreateUserByEmail,
  findUserByEmail,
  type FindOrCreateUserByEmailInput,
  type FindOrCreateUserByEmailResult,
  type SetupCodeCreationOutcome,
} from "../infrastructure/email-lookup.js";
export {
  deleteSetupCode,
  enterSetupCode,
  issueSetupCode,
  issueSetupCodeBySupport,
  issueSetupCodeForProvision,
  readSetupCodeStatus,
  requireSetupCode,
  sendSetupCodeNotice,
  type DeleteSetupCodeInput,
  type EnterSetupCodeInput,
  type EnterSetupCodeResult,
  type IssueSetupCodeBySupportInput,
  type IssueSetupCodeBySupportResult,
  type IssueSetupCodeForProvisionInput,
  type IssueSetupCodeForProvisionResult,
  type IssueSetupCodeInput,
  type IssueSetupCodeResult,
  type RequireSetupCodeInput,
  type RequireSetupCodeResult,
  type SendSetupCodeNoticeInput,
  type SetupCodeStatusRow,
} from "../infrastructure/setup-code.js";
export {
  readUserEmails,
  readUserProfiles,
  type UserProfile,
} from "../infrastructure/user-emails.js";
export {
  readOwnProfile,
  updateOwnName,
  type OwnProfile,
  type ReadOwnProfileInput,
  type UpdateOwnNameInput,
} from "../infrastructure/account-profile.js";
export {
  cancelEmailChange,
  confirmEmailChange,
  startEmailChange,
  type CancelEmailChangeInput,
  type ConfirmEmailChangeInput,
  type ConfirmEmailChangeResult,
  type EmailChangeMailDeps,
  type EmailChangeMailLogFields,
  type StartEmailChangeInput,
  type StartEmailChangeResult,
} from "../infrastructure/email-change.js";
export {
  closeInvitationEmail,
  createInvitationEmail,
  openInvitationEmails,
  proveInvitationCode,
  refreshInvitationEmail,
  sweepInvitationEmails,
  type InvitationCodeProof,
} from "../infrastructure/invitation-email.js";
export {
  beginPasskeyAuthentication,
  beginPasskeyRegistration,
  finishPasskeyRegistration,
  verifyPasskeyAssertion,
  type PasskeyAuthenticationOptions,
  type PasskeyBeforeStore,
  type PasskeyBinding,
  type PasskeyOnStored,
  type PasskeyRegistrationOnStored,
  type PasskeyRegistrationOptions,
  type VerifyPasskeyAssertionInput,
} from "../infrastructure/passkey.js";
export {
  endAllTenantSessions,
  endSession,
  readSession,
  readSessionWithKind,
  refreshSession,
  type EndSessionInput,
  type ReadSessionResult,
  type RefreshCheck,
  type SessionKind,
  type SessionTokens,
} from "../infrastructure/session.js";
export { lastSignIns } from "../infrastructure/session-events.js";
export {
  beginOperatorAuthentication,
  beginOperatorPasskeyRegistration,
  changeOperatorRolesAs,
  endOperatorSession,
  finishOperatorAuthentication,
  finishOperatorPasskeyRegistration,
  grantOperator,
  grantOperatorAs,
  readOperatorSession,
  recordPlatformOperatorEvent,
  recoverOperator,
  recoverOperatorAs,
  refreshOperatorSession,
  revokeOperator,
  revokeOperatorAs,
  sendEnrolmentLinkAs,
  startOperatorEnrolment,
  verifyOperatorEnrolment,
  type BeginOperatorAuthenticationInput,
  type BeginOperatorPasskeyRegistrationInput,
  type ChangeOperatorRolesAsInput,
  type EndOperatorSessionInput,
  type FinishOperatorAuthenticationInput,
  type FinishOperatorPasskeyRegistrationInput,
  type GrantOperatorAsInput,
  type GrantOperatorInput,
  type OperatorEnrolmentIssued,
  type PlatformOperatorAction,
  type ReadOperatorSessionInput,
  type RecordPlatformOperatorEventInput,
  type RecoverOperatorAsInput,
  type RecoverOperatorInput,
  type RefreshOperatorSessionInput,
  type RevokeOperatorAsInput,
  type RevokeOperatorInput,
  type SendEnrolmentLinkAsInput,
  type StartOperatorEnrolmentInput,
  type VerifyOperatorEnrolmentInput,
  type VerifyOperatorEnrolmentResult,
} from "../infrastructure/operator.js";
export {
  findOperatorByEmail,
  isLiveOperator,
  hasOperatorEvent,
  listOperatorEvents,
  listOperators,
  type HasOperatorEventInput,
  type ListOperatorEventsInput,
  type ListOperatorEventsResult,
  type ListOperatorsInput,
  type OperatorEventRow,
  type OperatorRoleStatus,
  type OperatorRosterRole,
  type OperatorRosterRow,
} from "../infrastructure/operator-read.js";
export {
  beginFreshPasskey,
  beginSecondStepPasskey,
  beginTenantPasskeyRegistration,
  confirmTotpSetup,
  consumeFreshFactor,
  finishTenantPasskeyRegistration,
  freshCheckTotp,
  listSecondFactors,
  regenerateBackupCodes,
  removePasskey,
  removeTotp,
  signInWithPasskey,
  startTotpSetup,
  verifyFreshPasskey,
  verifySecondStep,
  verifySecondStepPasskey,
  type BeginFreshPasskeyInput,
  type BeginFreshPasskeyResult,
  type BeginSecondStepPasskeyInput,
  type BeginSecondStepPasskeyResult,
  type BeginTenantPasskeyRegistrationInput,
  type BeginTenantPasskeyRegistrationResult,
  type ConfirmTotpSetupInput,
  type ConfirmTotpSetupResult,
  type ConsumeFreshFactorInput,
  type ConsumeFreshFactorResult,
  type FinishTenantPasskeyRegistrationInput,
  type FinishTenantPasskeyRegistrationResult,
  type FreshCheckTotpInput,
  type FreshCheckTotpResult,
  type ListedPasskey,
  type ListSecondFactorsInput,
  type ListSecondFactorsResult,
  type RegenerateBackupCodesInput,
  type RegenerateBackupCodesResult,
  type RemovePasskeyInput,
  type RemovePasskeyResult,
  type RemoveTotpInput,
  type RemoveTotpResult,
  type SecondFactorNoticeDeps,
  type SecondFactorNoticeLogFields,
  type SignInWithPasskeyInput,
  type SignInWithPasskeyResult,
  type StartTotpSetupInput,
  type StartTotpSetupResult,
  type VerifyFreshPasskeyInput,
  type VerifyFreshPasskeyResult,
  type VerifySecondStepInput,
  type VerifySecondStepMethod,
  type VerifySecondStepPasskeyInput,
  type VerifySecondStepPasskeyResult,
  type VerifySecondStepResult,
} from "../infrastructure/second-factor.js";
export {
  checkEmailFormat,
  readSessionFreshness,
  runAdminResetB,
  runSupportResetS1,
  runSupportResetS3,
  sendResetNotice,
  type CheckEmailFormatResult,
  type ReadSessionFreshnessInput,
  type ReadSessionFreshnessResult,
  type ResetNoticeKind,
  type RunAdminResetBInput,
  type RunAdminResetBResult,
  type RunSupportResetS1Input,
  type RunSupportResetS1Result,
  type RunSupportResetS3Input,
  type RunSupportResetS3Result,
  type SendResetNoticeInput,
} from "../infrastructure/second-factor-reset.js";

export {
  claimSupportHandoff,
  endSupportSession,
  listSupportSessions,
  peekSupportHandoff,
  readOperatorFamily,
  readSupportSession,
  startSupportSession,
  type ClaimedSupportSession,
  type EndedSupportSession,
  type StartSupportSessionInput,
  type SupportSessionRead,
} from "../infrastructure/support-session.js";
export { purgeOldChallenges } from "../infrastructure/retention.js";
