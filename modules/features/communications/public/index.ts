import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("communications.broadcast.queued");
defineAuditPurpose("communications.broadcast.queued");
defineAuditAction("communications.broadcast.deleted");
defineAuditPurpose("communications.broadcast.deleted");

export { BroadcastsError, type BroadcastsErrorCode } from "../domain/error.js";
export {
  BODY_MAX,
  parseBody,
  parseSchedule,
  parseSubject,
  SCHEDULE_MIN_MS,
  SUBJECT_MAX,
} from "../domain/broadcast.js";
export {
  audienceQuery,
  countAudience,
  type AudienceCount,
  type AudienceScope,
} from "../infrastructure/audience.js";
export {
  BROADCAST_PAGE_SIZE,
  createBroadcast,
  deleteBroadcast,
  listBroadcasts,
  readBroadcast,
  type BroadcastContext,
  type BroadcastDetail,
  type BroadcastPage,
  type BroadcastStatus,
  type BroadcastSummary,
  type CreateBroadcastInput,
  type CreatedBroadcast,
} from "../infrastructure/broadcasts.js";
