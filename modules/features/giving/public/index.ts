import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

// Audit rows carry ids and amounts only, never a donor's name or email (spec "Who can do what").
defineAuditAction("giving.permission.denied");
defineAuditPurpose("giving.permission.denied");
defineAuditAction("giving.campaign.saved");
defineAuditPurpose("giving.campaign.saved");
defineAuditAction("giving.campaign.deleted");
defineAuditPurpose("giving.campaign.deleted");
defineAuditAction("giving.settings.saved");
defineAuditPurpose("giving.settings.saved");
defineAuditAction("giving.payments.onboarding");
defineAuditPurpose("giving.payments.onboarding");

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
export { isValidAbn, normaliseAbn } from "../domain/abn.js";
export {
  ACCOUNT_STATUSES,
  LEGAL_NAME_MAX,
  RECEIPT_WORDING_MAX,
  STATUS_REFRESH_INTERVAL_MS,
  mapAccountStatus,
  publicDisplayName,
  validateSettings,
  type AccountState,
  type Capability,
  type ProviderAccountRead,
  type SettingsInput,
} from "../domain/settings.js";
export {
  createSettingsRepository,
  type SettingsRecord,
  type SettingsRepository,
  type SettingsRepositoryDeps,
  type SettingsScope,
  type SettingsWriteHooks,
} from "../infrastructure/settings.js";
export {
  CHECKOUT_FREQUENCIES,
  CHECKOUT_REFUSALS,
  CheckoutRefusal,
  checkCheckout,
  type CheckoutCampaign,
  type CheckoutFrequency,
  type CheckoutRefusalCode,
  type CheckoutSplitInput,
} from "../domain/checkout.js";
export {
  createPaymentsRepository,
  type GiftStatus,
  type OpenCheckoutInput,
  type PaymentScope,
  type PaymentsRepository,
  type PaymentsRepositoryDeps,
  type PendingGift,
} from "../infrastructure/payments.js";
export {
  RATE_LIMIT_PER_MINUTE,
  RATE_LIMIT_RETENTION_MS,
  createRateLimiter,
  type RateLimitScope,
  type RateLimiter,
} from "../infrastructure/rate-limit.js";
export {
  DONOR_EMAIL_LABEL,
  DONOR_EMAIL_PURPOSE,
  DONOR_NAME_LABEL,
  createLedgerRepository,
  type Donor,
  type DonorSealer,
  type LedgerEnvelope,
  type LedgerEvent,
  type LedgerHooks,
  type LedgerOutcome,
  type LedgerPaymentRead,
  type LedgerProvider,
  type LedgerRepository,
  type LedgerRepositoryDeps,
  type LedgerScope,
  type PaidPayment,
} from "../infrastructure/ledger.js";
export {
  BUILT_IN_WORDING,
  chooseWording,
  formatAud,
  formatSydneyDate,
  mayClaimTax,
  renderReceipt,
  type ReceiptFrequency,
  type ReceiptInput,
  type RenderedReceipt,
} from "../domain/receipt.js";
export {
  RECEIPT_DONOR_WAIT_MS,
  ReceiptMailUnavailable,
  createReceiptsRepository,
  writeReceipt,
  type ReceiptMail,
  type ReceiptsDeps,
  type ReceiptsRepository,
  type SendOutcome,
} from "../infrastructure/receipts.js";
