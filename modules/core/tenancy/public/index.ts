import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

// Written at an organisation's own scope when an operator adds a community to it, so its owners see
// it (spec D6). Three segments each: the audit table's check allows no more.
defineAuditAction("tenancy.community.added");
defineAuditPurpose("tenancy.community.added");

// Written at the organisation's scope when an operator suspends or unsuspends one of its
// communities, so its owners see it (spec D3). The actor is a support operator.
defineAuditAction("tenancy.community.suspended");
defineAuditPurpose("tenancy.community.suspended");
defineAuditAction("tenancy.community.unsuspended");
defineAuditPurpose("tenancy.community.unsuspended");

export { ImplicitOrganisationError } from "../domain/error.js";
export { isSlug } from "../domain/slug.js";
export {
  createImplicitOrganisation,
  findCommunityById,
  findCommunityBySlug,
  findOrganisationBySlug,
} from "../infrastructure/implicit-organisation.js";
export { readCommunitySlug } from "../infrastructure/community-slug.js";
export { listCommunityIds, readCommunityName } from "../infrastructure/communities.js";
export {
  findOrganisationCommunity,
  type CommunityLookup,
} from "../infrastructure/community-lookup.js";
export {
  listDirectory,
  type DirectoryCommunity,
  type DirectoryOrganisation,
  type DirectoryResult,
} from "../infrastructure/directory.js";
export {
  resolveOrCreateCommunity,
  updateCommunity,
  type OrganisationKind,
  type ResolveCommunityInput,
  type ResolveCommunityResult,
  type UpdateCommunityResult,
} from "../infrastructure/community-writes.js";
export {
  findCommunityOrganisationId,
  getOrganisation,
  updateOrganisation,
  type OrganisationDetail,
  type OrganisationDetailCommunity,
  type UpdateOrganisationResult,
} from "../infrastructure/organisations.js";
export {
  createCommunityType,
  listCommunityTypes,
  type CommunityTypeRow,
  type CreateCommunityTypeResult,
} from "../infrastructure/community-types.js";
export {
  isCommunityName,
  isCommunityTypeKey,
  isCommunityTypeLabel,
  isOrganisationName,
  isUuid,
  isVerticalPackKey,
} from "../domain/community-input.js";
export { VERTICAL_PACKS, type VerticalPack } from "../domain/packs.js";
export {
  findCommunityLifecycle,
  isCommunitySuspended,
  organisationSuspensionState,
  suspendCommunity,
  unsuspendCommunity,
  type SuspendResult,
  type UnsuspendResult,
} from "../infrastructure/lifecycle.js";
export {
  isSuspensionReason,
  SUSPENSION_REASONS,
  type SuspensionReason,
} from "../domain/suspension.js";
export * from "./giving-accounts.js";
export * from "./giving-receipt-default.js";
export {
  createApp,
  findAppByKeyOrAlias,
  getApp,
  listApps,
  listEligibleCommunities,
  listListings,
  listLiveListings,
  listPushApps,
  setListing,
  updateApp,
  type AppDetail,
  type AppFields,
  type AppListingRow,
  type AppSummary,
  type AppWriteResult,
  type BundleIds,
  type EligibleCommunity,
  type ListingStatus,
  type LiveListing,
  type SetListingInput,
  type SetListingResult,
} from "../infrastructure/app-registry.js";
export { roundCoordinate, type AppRegistryError } from "../domain/app-registry.js";
export {
  addWebsiteTemplate,
  claimWebsiteTemplate,
  deleteWebsiteTemplate,
  findWebsiteTemplate,
  isWebsiteTemplateBusy,
  listWebsiteTemplates,
  markWebsiteTemplateChecking,
  markWebsiteTemplateFailed,
  markWebsiteTemplateReady,
  readWebsiteTemplateCover,
  readWebsiteTemplateFile,
  saveWebsiteTemplatePiece,
  sweepWebsiteTemplates,
  updateWebsiteTemplate,
  type WebsiteTemplateFault,
  type WebsiteTemplateRow,
  type WebsiteTemplateStatus,
} from "../infrastructure/website-templates.js";
