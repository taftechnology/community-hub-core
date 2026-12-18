import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("mobile_home.settings.saved");
defineAuditPurpose("mobile_home.settings.saved");
defineAuditAction("mobile_home.post.created");
defineAuditPurpose("mobile_home.post.created");
defineAuditAction("mobile_home.post.updated");
defineAuditPurpose("mobile_home.post.updated");
defineAuditAction("mobile_home.post.deleted");
defineAuditPurpose("mobile_home.post.deleted");
defineAuditAction("mobile_home.permission.denied");
defineAuditPurpose("mobile_home.permission.denied");

export { WELCOME_STYLES } from "../db/schema.js";
export {
  CONTACT_KEY,
  DEFAULT_CUSTOM_KEYS,
  DEFAULT_WELCOME,
  defaultNavigation,
  defaultTiles,
  newCustomKey,
} from "../domain/defaults.js";
export {
  projectHome,
  projectScreen,
  type AppContact,
  type HomeRow,
  type PostRow,
  type ProjectionNote,
  type PublishedFormRef,
} from "../domain/projection.js";
export {
  CONTACT_TITLE_MESSAGE,
  validateLatest,
  validateNavigation,
  validatePost,
  validateTile,
  validateTiles,
  type Checked,
  type FieldErrors,
  type Latest,
  type LatestInput,
  type Post,
  type RefusalCode,
} from "../domain/validate.js";
export {
  MOBILE_HOME_ERROR_CODES,
  MobileHomeError,
  type MobileHomeErrorCode,
} from "../domain/error.js";
export {
  getHome,
  saveHomeTab,
  type HomeRecord,
  type HomeScope,
  type LatestSave,
  type PreviousPictures,
  type SavedHome,
} from "../infrastructure/home.js";
export { MAX_POSTS, PUBLIC_POSTS, type PostRecord } from "../infrastructure/posts.js";
export {
  createMobileHomeService,
  readPublicHomeIn,
  readPublicScreenIn,
  type AdminHome,
  type MobileHomeLogEvent,
  type MobileHomeService,
  type MobileHomeServiceDeps,
  type TabSave,
  type WriteHooks,
} from "../infrastructure/service.js";
