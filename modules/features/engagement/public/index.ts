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
