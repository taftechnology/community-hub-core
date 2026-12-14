import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

// Audit rows carry ids and amounts only, never a donor's name or email (spec "Who can do what").
defineAuditAction("giving.permission.denied");
defineAuditPurpose("giving.permission.denied");
defineAuditAction("giving.campaign.saved");
defineAuditPurpose("giving.campaign.saved");
defineAuditAction("giving.campaign.deleted");
defineAuditPurpose("giving.campaign.deleted");

export { GivingError, type GivingErrorCode } from "../domain/error.js";
export {
  CAMPAIGN_DESCRIPTION_MAX,
  CAMPAIGN_PAGE_SIZE,
  CAMPAIGN_PRESET_MAX_COUNT,
  CAMPAIGN_SPLIT_DESCRIPTION_MAX,
  CAMPAIGN_SPLIT_MAX_COUNT,
  CAMPAIGN_SPLIT_NAME_MAX,
  CAMPAIGN_STATUSES,
  CAMPAIGN_TITLE_MAX,
  GIFT_MAX_CENTS,
  GIFT_MIN_CENTS,
  GIVING_TIME_ZONE,
  campaignStatus,
  slugFromTitle,
  takesGifts,
  todayInZone,
  uniqueSlug,
  validateCampaign,
  type CampaignInput,
  type CampaignSplit,
  type CampaignStatus,
  type CampaignStoredStatus,
} from "../domain/campaign.js";
export {
  PUBLIC_CAMPAIGN_COLUMNS,
  toPublicCampaigns,
  type PublicCampaign,
} from "../domain/campaigns-projection.js";
export {
  createCampaignRepository,
  type CampaignDeleteHooks,
  type CampaignDetail,
  type CampaignFilters,
  type CampaignList,
  type CampaignListRow,
  type CampaignLogEvent,
  type CampaignLogger,
  type CampaignRepository,
  type CampaignRepositoryDeps,
  type CampaignScope,
  type CampaignTotals,
  type CampaignWriteHooks,
  type SplitTotal,
  type UpdateCampaignInput,
} from "../infrastructure/campaigns.js";
export { readPublicCampaigns } from "../infrastructure/campaigns-projection.js";
