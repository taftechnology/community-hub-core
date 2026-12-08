import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

// Written at an organisation's own scope when an operator adds a community to it, so its owners see
// it (spec D6). Three segments each: the audit table's check allows no more.
defineAuditAction("tenancy.community.added");
defineAuditPurpose("tenancy.community.added");

export { ImplicitOrganisationError } from "../domain/error.js";
export {
  createImplicitOrganisation,
  findCommunityById,
  findCommunityBySlug,
  findOrganisationBySlug,
} from "../infrastructure/implicit-organisation.js";
export { listCommunityIds } from "../infrastructure/communities.js";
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
