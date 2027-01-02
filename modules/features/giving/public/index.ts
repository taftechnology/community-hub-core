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
defineAuditAction("giving.donation.refunded");
defineAuditPurpose("giving.donation.refunded");
defineAuditAction("giving.donation.deleted");
defineAuditPurpose("giving.donation.deleted");
defineAuditAction("giving.donation.exported");
defineAuditPurpose("giving.donation.exported");
defineAuditAction("giving.recurring.cancelled");
defineAuditPurpose("giving.recurring.cancelled");
defineAuditAction("giving.receipt.resent");
defineAuditPurpose("giving.receipt.resent");
defineAuditAction("giving.donation.added");
defineAuditPurpose("giving.donation.added");
defineAuditAction("giving.receipt.printed");
defineAuditPurpose("giving.receipt.printed");
defineAuditAction("giving.donation.linked");
defineAuditPurpose("giving.donation.linked");
defineAuditAction("giving.donation.unlinked");
defineAuditPurpose("giving.donation.unlinked");
defineAuditAction("giving.contact.read");
defineAuditPurpose("giving.contact.read");
defineAuditAction("giving.statement.read");
defineAuditPurpose("giving.statement.read");
defineAuditAction("giving.statement.sent");
defineAuditPurpose("giving.statement.sent");
defineAuditAction("giving.statements.listed");
defineAuditPurpose("giving.statements.listed");
defineAuditAction("giving.statements.started");
defineAuditPurpose("giving.statements.started");
defineAuditAction("giving.statements.stopped");
defineAuditPurpose("giving.statements.stopped");
defineAuditAction("giving.statements.marked_sent");
defineAuditPurpose("giving.statements.marked_sent");
defineAuditAction("giving.statements.printed");
defineAuditPurpose("giving.statements.printed");

export { GivingError, PAYMENT_NOT_SUCCEEDED, type GivingErrorCode } from "../domain/error.js";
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
export {
  readPublicCampaigns,
  readPublicCampaignsIn,
} from "../infrastructure/campaigns-projection.js";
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
  readReceiptIdentityIn,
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
  lockMembershipPaymentIn,
  lockOrderPaymentIn,
  readMembershipPaymentsIn,
  readOrderPaymentsIn,
  refundMembershipPayment,
  refundOrderPayment,
  settleReviewedMembershipPaymentIn,
  settleReviewedOrderPaymentIn,
  type MembershipPaymentMoney,
  type OrderPaymentMoney,
  type PurposeRefundCommit,
  type PurposeRefundInput,
} from "../infrastructure/purpose-payments.js";
export {
  checkGiftIn,
  createPaymentsRepository,
  lockUnpaidPaymentsIn,
  openMembershipPaymentIn,
  openOrderPaymentIn,
  paymentsReadyIn,
  readMembershipPaymentBySessionIn,
  readOrderPaymentBySessionIn,
  reversedOrderPaymentsIn,
  type MembershipPaymentStatus,
  type CheckGiftInput,
  type GiftCheck,
  type GiftStatus,
  type OpenCheckoutInput,
  type OpenMembershipPaymentInput,
  type OpenOrderPaymentInput,
  type OrderPaymentStatus,
  type PendingMembershipPayment,
  type PendingOrderPayment,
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
  normaliseDonorEmail,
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
  type MembershipPaid,
  type MembershipPaidAgain,
  type MembershipPayments,
  type MembershipRepeat,
  type MembershipRepeatStatus,
  type OrderMoneyChange,
  type OrderPaid,
  type OrderPaymentRef,
  type OrderPayments,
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
  type PrintHooks,
  type PrintedReceipt,
  type ReceiptMail,
  type ReceiptsDeps,
  type ReceiptsRepository,
  type SendOutcome,
} from "../infrastructure/receipts.js";
export {
  ANONYMOUS_LABEL,
  BULK_DELETE_MAX,
  CSV_COLUMNS,
  DONATION_METHODS,
  DONATION_PAGE_SIZE,
  DONATION_STATUSES,
  EXPORT_MAX_ROWS,
  buildCsv,
  centsToDollars,
  csvCell,
  donationStatus,
  receiptDisplayStatus,
  type DonationFrequencyFilter,
  type DonationMethod,
  type DonationStatus,
  type ReceiptDisplayStatus,
} from "../domain/donation.js";
export {
  createDonationsRepository,
  type CancelHooks,
  type DeleteHooks,
  type DonationDetail,
  type DonationFilters,
  type DonationList,
  type DonationProvider,
  type DonationRow,
  type DonationsDeps,
  type DonationsRepository,
  type ExportHooks,
  type RecurringDetail,
  type RefundHooks,
  type RefundInput,
  type RefundOutcome,
  type RefundRecord,
} from "../infrastructure/donations.js";
export {
  TOP_DONORS_MAX,
  createFinanceRepository,
  type FinanceDeps,
  type FinanceRead,
  type FinanceRepository,
} from "../infrastructure/finance.js";
export {
  donorGiftView,
  type DonorGiftStatus,
  type DonorGiftView,
} from "../domain/donor-history.js";
export {
  readDonorHistoryIn,
  type DonorGift,
  type DonorHistory,
  type DonorHistoryInput,
} from "../infrastructure/donor-history.js";
export {
  MANUAL_GIFT_METHODS,
  MANUAL_GIFT_NAME_MAX,
  MANUAL_GIFT_NOTE_MAX,
  MANUAL_GIFTS_PER_DAY,
  oldestReceivedOn,
  type ManualGiftDonor,
  type ManualGiftFields,
  type ManualGiftMethod,
} from "../domain/manual-gift.js";
export {
  DONATION_NOTE_LABEL,
  createManualGiftsRepository,
  type AddGiftHooks,
  type AddedGift,
  type GiftContacts,
  type ManualGiftsDeps,
  type ManualGiftsRepository,
} from "../infrastructure/add-gift.js";
export {
  createGiftLinksRepository,
  LINK_MAX,
  type GiftLink,
  type GiftLinksRepository,
} from "../infrastructure/link-gift.js";
export {
  createStatementsRepository,
  lockStatementsIn,
  type QueuedClaim,
  type StatementAction,
  type StatementClaim,
  type StatementMail,
  type StatementMailResult,
  type StatementOutcome,
  type ContactGiving,
  type PrintedStatement,
  type Statement,
  type StatementScreen,
  type StatementSelector,
  type StatementsRepository,
} from "../infrastructure/statements.js";
export {
  DONOR_STATES,
  STATEMENT_DONOR_PAGE,
  STATEMENT_SENDING_TIMEOUT_MS,
  type DonorState,
  type YearDonor,
  type YearDonorCounts,
  type YearDonorPage,
  type YearStatementRun,
} from "../infrastructure/year-donors.js";
export { STATEMENT_RUN_MAX_MS, type StatementRunState } from "../infrastructure/statement-runs.js";
export { financialYearDays, financialYearOf } from "../domain/statement.js";
