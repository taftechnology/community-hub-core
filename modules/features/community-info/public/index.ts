import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("community_info.profile.saved");
defineAuditPurpose("community_info.profile.saved");
defineAuditAction("community_info.permission.denied");
defineAuditPurpose("community_info.permission.denied");

export { DENOMINATIONS } from "../db/schema.js";
export { CommunityInfoError } from "../domain/error.js";
export {
  LIMITS,
  canonicalTimeZone,
  isValidTimeZone,
  validateProfile,
  type Profile,
  type ProfileInput,
} from "../domain/profile.js";
export {
  getProfile,
  readAppContact,
  readCommunityFacts,
  readDirectoryProfiles,
  saveProfile,
  type AppContact,
  type CommunityFacts,
  type DirectoryProfile,
  type ProfileRecord,
  type ProfileScope,
  type SaveProfileInput,
  type SavedProfile,
} from "../infrastructure/profile.js";
