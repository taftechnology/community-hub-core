import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("communications.broadcast.queued");
defineAuditPurpose("communications.broadcast.queued");
defineAuditAction("communications.broadcast.deleted");
defineAuditPurpose("communications.broadcast.deleted");
defineAuditAction("communications.broadcast.stopped");
defineAuditPurpose("communications.broadcast.stopped");
defineAuditAction("communications.announcement.enabled");
defineAuditPurpose("communications.announcement.enabled");
defineAuditAction("communications.announcement.audience_changed");
defineAuditPurpose("communications.announcement.audience_changed");
defineAuditAction("communications.announcement.queued");
defineAuditPurpose("communications.announcement.queued");
defineAuditAction("communications.announcement.stopped");
defineAuditPurpose("communications.announcement.stopped");
defineAuditAction("communications.push_announcement.enabled");
defineAuditPurpose("communications.push_announcement.enabled");
defineAuditAction("communications.push_announcement.audience_changed");
defineAuditPurpose("communications.push_announcement.audience_changed");
defineAuditAction("communications.push_announcement.queued");
defineAuditPurpose("communications.push_announcement.queued");
defineAuditAction("communications.push_announcement.stopped");
defineAuditPurpose("communications.push_announcement.stopped");
defineAuditAction("communications.newsletter.confirmed");
defineAuditPurpose("communications.newsletter.confirmed");
defineAuditAction("communications.newsletter.unsubscribe_lifted");
defineAuditPurpose("communications.newsletter.unsubscribe_lifted");
defineAuditAction("communications.permission.denied");
defineAuditPurpose("communications.permission.denied");

export { BroadcastsError, type BroadcastsErrorCode } from "../domain/error.js";
export {
  BODY_MAX,
  parseBody,
  parseSchedule,
  parseSubject,
  SCHEDULE_MIN_MS,
  scheduleInZone,
  SUBJECT_MAX,
} from "../domain/broadcast.js";
export {
  broadcastText,
  type BulkMail,
  type BulkMailMessage,
  type BulkMailResult,
  type SendBrake,
} from "../domain/bulk-mail.js";
export {
  createBroadcastSender,
  hashUnsubscribeToken,
  resolveUnsubscribe,
  UNSUBSCRIBE_PATH,
  type AnnouncementItemNow,
  type AnnouncementItems,
  type BroadcastSender,
  type BroadcastSenderDeps,
  type CommunityBlock,
  type SenderCommunity,
  type StopReason,
  type UnsubscribeLink,
} from "../infrastructure/sender.js";
export { blockRecipient } from "../infrastructure/unsubscribe.js";
export {
  audienceQuery,
  countAudience,
  countPushAudience,
  pushAudienceQuery,
  resolveAudience,
  type AudienceCount,
  type AudienceMembers,
  type AudienceScope,
  type PushAudienceRow,
  type ResolvedAudience,
} from "../infrastructure/audience.js";
export {
  EVERYONE,
  parseAnnouncementAudience,
  type AnnouncementAudience,
  type AnnouncementEffect,
  type AnnouncementItemType,
  type AnnouncementOutcome,
  type AudienceChoice,
  type BroadcastAudience,
  type ItemState,
} from "../domain/announcement.js";
export {
  itemChanged,
  NEVER_SET,
  readAnnouncements,
  type AnnouncementChannelState,
  type AnnouncementSettingInput,
  type AnnouncementState,
  type ItemChange,
  type ItemChangeResult,
} from "../infrastructure/announcements.js";
export {
  BROADCAST_PAGE_SIZE,
  countBroadcastsStarted,
  createBroadcast,
  deleteBroadcast,
  listBroadcasts,
  readBroadcast,
  stopEventMessages,
  type BroadcastContext,
  type BroadcastDetail,
  type BroadcastPage,
  type BroadcastStatus,
  type BroadcastSummary,
  type CreateBroadcastInput,
  type CreatedBroadcast,
} from "../infrastructure/broadcasts.js";
export {
  NEWSLETTER_CONFIRM_PATH,
  NEWSLETTER_LIMITS,
  NEWSLETTER_WORDING_VERSION,
  newsletterConfirmation,
  newsletterConsent,
  type NewsletterMail,
  type NewsletterMailMessage,
} from "../domain/newsletter.js";
export {
  confirmSignUp,
  isSignUpConfirmed,
  readContactNewsletter,
  requestSignUp,
  resolveConfirmation,
  type ConfirmationLink,
  type ConfirmResult,
  type ContactNewsletter,
  type SignUpContact,
  type SignUpResult,
} from "../infrastructure/newsletter.js";
export {
  applePayload,
  googlePayload,
  PUSH_ANDROID_CHANNEL,
  PUSH_TITLE_MAX,
  pushMessage,
  pushTitle,
  type PushMessage,
  type PushOutcome,
  type PushProvider,
  type PushSend,
} from "../domain/push.js";
export {
  removePushDevice,
  savePushDevice,
  type PushDeviceKey,
  type SavePushDeviceInput,
  type SavePushDeviceResult,
} from "../infrastructure/push-devices.js";
export { listPushesToEveryone, type SentPush } from "../infrastructure/push-inbox.js";
export {
  createPushSender,
  type PushItemNow,
  type PushItems,
  type PushPlatform,
  type PushRoutes,
  type PushSender,
  type PushSenderDeps,
} from "../infrastructure/push-sender.js";
export { purgeSenderRows, SENDER_PURGE_SIZE, type SenderPurge } from "../infrastructure/purge.js";
