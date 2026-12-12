import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("engagement.service_times.saved");
defineAuditPurpose("engagement.service_times.saved");
defineAuditAction("engagement.permission.denied");
defineAuditPurpose("engagement.permission.denied");
defineAuditAction("engagement.bulletin.saved");
defineAuditPurpose("engagement.bulletin.saved");
defineAuditAction("engagement.bulletin.status_changed");
defineAuditPurpose("engagement.bulletin.status_changed");
defineAuditAction("engagement.bulletin.duplicated");
defineAuditPurpose("engagement.bulletin.duplicated");
defineAuditAction("engagement.bulletin.deleted");
defineAuditPurpose("engagement.bulletin.deleted");
defineAuditAction("engagement.notice.saved");
defineAuditPurpose("engagement.notice.saved");
defineAuditAction("engagement.notice.approved");
defineAuditPurpose("engagement.notice.approved");
defineAuditAction("engagement.notice.rejected");
defineAuditPurpose("engagement.notice.rejected");
defineAuditAction("engagement.notice.pinned");
defineAuditPurpose("engagement.notice.pinned");
defineAuditAction("engagement.notice.unpinned");
defineAuditPurpose("engagement.notice.unpinned");
defineAuditAction("engagement.notice.duplicated");
defineAuditPurpose("engagement.notice.duplicated");
defineAuditAction("engagement.notice.deleted");
defineAuditPurpose("engagement.notice.deleted");

export { sanitiseServiceTimesHtml } from "../domain/sanitise.js";
export { ServiceTimesError, type ServiceTimesErrorCode } from "../domain/error.js";
export {
  toPublicServiceTimes,
  PUBLIC_SERVICE_TIMES_COLUMNS,
  type PublicServiceTimes,
} from "../domain/projection.js";
export {
  getServiceTimes,
  saveServiceTimes,
  getPublishedServiceTimes,
  type ServiceTimesRecord,
  type SaveServiceTimesInput,
} from "../infrastructure/service-times.js";
export { BulletinsError, type BulletinsErrorCode } from "../domain/bulletins-error.js";
export {
  BULLETIN_DOWNLOAD_FILENAME,
  BULLETIN_HTML_MAX,
  BULLETIN_STATUSES,
  BULLETIN_TITLE_MAX,
  decidePublish,
  decideSwitch,
  duplicateTitle,
  type BulletinStatus,
  type PublishDecision,
  type RequestedStatus,
} from "../domain/bulletins.js";
export {
  PUBLIC_BULLETIN_COLUMNS,
  toPublicBulletins,
  type PublicBulletin,
} from "../domain/bulletins-projection.js";
export {
  BULK_DELETE_MAX,
  createBulletinsRepository,
  type BulletinDeleteHooks,
  type BulletinList,
  type BulletinWriteHooks,
  type BulletinRecord,
  type BulletinScope,
  type BulletinStats,
  type BulletinsLogEvent,
  type BulletinsLogger,
  type BulletinsRepository,
  type BulletinsRepositoryDeps,
  type SaveBulletinInput,
} from "../infrastructure/bulletins.js";
export { recordBulletinUsage } from "../infrastructure/bulletins-usage.js";
export { NoticesError, type NoticesErrorCode } from "../domain/notices-error.js";
export {
  NOTICE_APPROVALS,
  NOTICE_BULK_DELETE_MAX,
  NOTICE_CATEGORIES,
  NOTICE_EXPORT_MAX,
  NOTICE_HTML_MAX,
  NOTICE_LINK_MAX,
  NOTICE_PAGE_SIZE,
  NOTICE_PRIORITIES,
  NOTICE_RAW_HTML_MAX,
  NOTICE_REASON_MAX,
  NOTICE_STATUSES,
  NOTICE_TITLE_MAX,
  noticeStatus,
  type NoticeApproval,
  type NoticeCategory,
  type NoticePriority,
  type NoticeStatus,
} from "../domain/notices.js";
export { noticesCsv, type NoticeCsvRow } from "../domain/notices-csv.js";
export {
  PUBLIC_NOTICE_COLUMNS,
  PUBLIC_NOTICE_DERIVED,
  PUBLIC_NOTICE_STRUCTURAL_COLUMNS,
  toPublicNotices,
  type NoticeSourceRow,
  type PublicNotice,
} from "../domain/notices-projection.js";
export {
  createNoticesRepository,
  type CreateNoticeInput,
  type NoticeDeleteHooks,
  type NoticeDetail,
  type NoticeFilters,
  type NoticeList,
  type NoticeListQuery,
  type NoticeListRow,
  type NoticeReviewActor,
  type NoticeScope,
  type NoticeStats,
  type NoticeWriteActor,
  type NoticeWriteHooks,
  type NoticesLogEvent,
  type NoticesLogger,
  type NoticesRepository,
  type NoticesRepositoryDeps,
  type UpdateNoticeInput,
} from "../infrastructure/notices.js";
export { recordNoticeUsage } from "../infrastructure/notices-usage.js";
