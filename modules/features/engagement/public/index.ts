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
defineAuditAction("engagement.bulletin.restored");
defineAuditPurpose("engagement.bulletin.restored");
defineAuditAction("engagement.bulletin.deleted_now");
defineAuditPurpose("engagement.bulletin.deleted_now");
defineAuditAction("engagement.bulletin.purged");
defineAuditPurpose("engagement.bulletin.purged");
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
defineAuditAction("engagement.notice.restored");
defineAuditPurpose("engagement.notice.restored");
defineAuditAction("engagement.notice.deleted_now");
defineAuditPurpose("engagement.notice.deleted_now");
defineAuditAction("engagement.notice.purged");
defineAuditPurpose("engagement.notice.purged");
defineAuditAction("engagement.event.saved");
defineAuditPurpose("engagement.event.saved");
defineAuditAction("engagement.event.unpublished");
defineAuditPurpose("engagement.event.unpublished");
defineAuditAction("engagement.event.duplicated");
defineAuditPurpose("engagement.event.duplicated");
defineAuditAction("engagement.event.deleted");
defineAuditPurpose("engagement.event.deleted");
defineAuditAction("engagement.event.restored");
defineAuditPurpose("engagement.event.restored");
defineAuditAction("engagement.event.deleted_now");
defineAuditPurpose("engagement.event.deleted_now");
defineAuditAction("engagement.event.purged");
defineAuditPurpose("engagement.event.purged");
defineAuditAction("engagement.event.pictures_confirmed");
defineAuditPurpose("engagement.event.pictures_confirmed");
defineAuditAction("engagement.event.rsvp_added");
defineAuditPurpose("engagement.event.rsvp_added");
defineAuditAction("engagement.event.rsvp_unlinked");
defineAuditPurpose("engagement.event.rsvp_unlinked");
defineAuditAction("engagement.event.rsvp_deleted");
defineAuditPurpose("engagement.event.rsvp_deleted");
defineAuditAction("engagement.event.rsvps_listed");
defineAuditPurpose("engagement.event.rsvps_listed");
defineAuditAction("engagement.event.rsvps_exported");
defineAuditPurpose("engagement.event.rsvps_exported");

export {
  listCurrentNoticesIn,
  listPublishedBulletinsIn,
  listPublishedEventsIn,
  readPublicTitlesIn,
  readPublishedServiceTimesIn,
  type PublicReadScope,
} from "../infrastructure/public-reads.js";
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
  PUBLIC_BULLETIN_STRUCTURAL_COLUMNS,
  toPublicBulletins,
  type PublicBulletin,
} from "../domain/bulletins-projection.js";
export {
  BULK_DELETE_MAX,
  createBulletinsRepository,
  purgeDeletedBulletins,
  type BulletinDeleteHooks,
  type DeletedBulletinHooks,
  type BulletinList,
  type BulletinRecentRow,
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
  purgeDeletedNotices,
  type CreateNoticeInput,
  type DeletedNoticeHooks,
  type NoticeDeleteHooks,
  type NoticeDetail,
  type NoticeFilters,
  type NoticeList,
  type NoticeListQuery,
  type NoticeListRow,
  type NoticeRecentRow,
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
export { EVENT_ERROR_CODES, EventsError, type EventsErrorCode } from "../domain/events-error.js";
export {
  EVENT_ACTIONS,
  EVENT_ADDRESS_MAX,
  EVENT_CAPACITY_MAX,
  EVENT_CITY_MAX,
  EVENT_DESCRIPTION_MAX,
  EVENT_EXPORT_MAX,
  EVENT_LIFECYCLES,
  EVENT_LINK_MAX,
  EVENT_LIST_ITEM_MAX,
  EVENT_LIST_MAX,
  EVENT_LOCATION_TYPES,
  EVENT_ONLINE_PLATFORM_MAX,
  EVENT_PAGE_SIZE,
  EVENT_POSTCODE_MAX,
  EVENT_STATE_MAX,
  EVENT_STATUSES,
  EVENT_STORED_STATUSES,
  EVENT_TITLE_MAX,
  RSVP_LIMIT,
  RSVP_PAGE_SIZE,
  RSVP_STATUSES,
  clearInapplicableLocation,
  dateInZone,
  decideDuplicate as decideEventDuplicate,
  decidePublish as decideEventPublish,
  decideUnpublish,
  eventLifecycle,
  eventStatus,
  isValidDate,
  isValidTime,
  isValidTimeZone,
  todayInZone,
  validateDraft,
  validateLink,
  validatePublish,
  type EventAction,
  type EventCopy,
  type EventInput,
  type EventLifecycle,
  type EventLifecycleRow,
  type EventLocationFields,
  type EventLocationType,
  type EventPublishDecision,
  type EventPublishInput,
  type EventStatus,
  type EventStatusRow,
  type EventStoredStatus,
  type ExistingEventPublishState,
  type NormalizedEvent,
  type NormalizedPublishedEvent,
  type RsvpStatus,
} from "../domain/events.js";
export {
  EVENT_CSV_HEADER,
  RSVP_CSV_HEADER,
  eventsCsv,
  rsvpsCsv,
  type EventCsvRow,
  type RsvpCsvRow,
} from "../domain/events-csv.js";
export {
  PUBLIC_EVENT_COLUMNS,
  PUBLIC_EVENT_DERIVED,
  PUBLIC_EVENT_PICTURE_COLUMNS,
  PUBLIC_EVENT_PICTURE_STRUCTURAL_COLUMNS,
  PUBLIC_EVENT_STRUCTURAL_COLUMNS,
  toPublicEvents,
  type EventSourceRow,
  type PublicEvent,
  type PublicEventPicture,
} from "../domain/events-projection.js";
export {
  capacityAllowed,
  matchRsvp,
  seatsLeft,
  seatsTaken,
  takesSeat,
  wouldExceedCapacity,
  type RsvpSearchRow,
  type RsvpStatusRow,
} from "../domain/events-rsvps.js";
export type {
  EventRsvpActivityInput,
  EventRsvpContact,
  EventRsvpPeopleInput,
  EventRsvpPeoplePort,
} from "../infrastructure/event-rsvp-people.js";
export {
  EVENT_LIFECYCLE_CASE_SQL,
  EVENT_STATUS_CASE_SQL,
  dueForPictures,
  addPublicRsvpIn,
  listMemberRsvpsIn,
  readMemberRsvpIn,
  readPublishedEventIn,
  setMemberRsvpStatusIn,
  publicRsvpHasRoomIn,
  createEventsRepository,
  purgeDeletedEvents,
  readEventTitlesIn,
  readOpenEventIn,
  type AddPublicRsvpInput,
  type AddPublicRsvpResult,
  type MemberRsvpListRow,
  type SetMemberRsvpInput,
  type SetMemberRsvpResult,
  type AddRsvpInput,
  type CreateEventInput,
  type DeleteRsvpInput,
  type DeletedRsvp,
  type EventActor,
  type DeletedEventHooks,
  type EventDeleteHooks,
  type EventDetail,
  type EventFilters,
  type EventList,
  type EventListQuery,
  type EventListRow,
  type EventRecentList,
  type EventRecentRow,
  type EventScope,
  type EventStats,
  type EventWriteHooks,
  type EventsLogEvent,
  type EventsLogger,
  type EventsRepository,
  type EventsRepositoryDeps,
  type OpenEvent,
  type PublicRsvpContact,
  type ReadOpenEventInput,
  type RsvpDeleteHooks,
  type RsvpExportHooks,
  type RsvpFilters,
  type RsvpList,
  type RsvpListHooks,
  type RsvpListQuery,
  type RsvpListRow,
  type RsvpSource,
  type RsvpStats,
  type RsvpWriteHooks,
  type UpdateEventInput,
} from "../infrastructure/events.js";
export { recordEventUsage } from "../infrastructure/events-usage.js";
export {
  type AnnouncedItemType,
  type CommunityZoneReader,
  type ItemAnnouncer,
  type ItemLiveChange,
  type ItemWriter,
} from "../infrastructure/item-announcer.js";
export {
  eventExists,
  eventRsvpPersonIds,
  itemExists,
  readItemForEmail,
  type ItemEmailScope,
  type ItemForEmail,
  type ReadItemForEmailInput,
} from "../infrastructure/item-email.js";
export { readItemForPush, type ItemForPush } from "../infrastructure/item-push.js";
export {
  ANNOUNCEMENT_DEFAULT_ZONE,
  noticeLiveAt,
  usableZone,
} from "../domain/announcement-times.js";
