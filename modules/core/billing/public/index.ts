import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("billing.permission.denied");
defineAuditPurpose("billing.permission.denied");

export { deriveState, type Account, type BillingMode, type BillingState } from "../domain/state.js";

export { BillingReadOnly, isWritable } from "../domain/writable.js";

export { checkoutDecision, type CheckoutDecision } from "../domain/checkout.js";

export { trialDaysFor, type TrialPlanInput, type TrialSettingsInput } from "../domain/trial.js";

export {
  transition,
  type TransitionPrevious,
  type TransitionResult,
} from "../domain/transition.js";

export {
  BillingUnavailable,
  type BillingErrorCode,
  type CheckoutLineItem,
  type CheckoutSessionResult,
  type CheckoutSessionState,
  type CreateCheckoutSessionInput,
  type CreateCouponInput,
  type CreateCustomPriceInput,
  type CreateSetupFeePriceInput,
  type CreateScheduleInput,
  type SchedulePhase,
  type SetSubscriptionDiscountInput,
  type StripeCoupon,
  type StripeSchedule,
  type SubscriptionDiscount,
  type MarkScheduleInput,
  type UpdateSchedulePhasesInput,
  type CreatePlatformPriceInput,
  type CreatePlatformProductInput,
  type CreatePortalSessionInput,
  type CreateTaxRateInput,
  type EnsurePriceInput,
  type EnsureProductInput,
  type PauseBehavior,
  type PortalSessionResult,
  type PriceTaxBehavior,
  type StripeBilling,
  type StripePrice,
  type StripeProduct,
  type StripeSubscription,
  type StripeTaxRate,
  type StripeWebhookEvent,
  type UpdateDefaultTaxRateInput,
  type UpdateQuantityInput,
} from "../domain/port.js";

export {
  findByCustomer,
  findBySubscription,
  linkSubscription,
  markSetupFeePaid,
  readAccount,
  readAccountPriceInfo,
  readBillingSummaries,
  setAccountTaxRate,
  setInitialMode,
  setMode,
  type AccountPriceInfo,
  type BillingAccount,
  type BillingSummary,
  type LinkSubscriptionResult,
  changeMode,
  type ChangeModeResult,
} from "../infrastructure/accounts.js";

export { openChangeOf } from "../infrastructure/open-change.js";
export { hasLiveSubscription } from "../domain/state.js";

export { assertWritable } from "../infrastructure/writable.js";

export {
  claimCheckoutSlot,
  clearCheckoutSlot,
  isPendingClaim,
  readHeldSession,
  releasePendingClaim,
  restoreCheckoutSlot,
  setupFeePaid,
  storeCheckoutSession,
  type CheckoutSlotClaim,
} from "../infrastructure/checkout-slot.js";

export {
  isReplayOutcome,
  markOutcome,
  recordReceived,
  type BillingEventOutcome,
} from "../infrastructure/events.js";

export {
  currentSettings,
  insertSettings,
  type BillingSettings,
  type InsertSettingsInput,
} from "../infrastructure/settings.js";

export {
  applySubscription,
  syncQuantity,
  type ApplySubscriptionHooks,
  type ApplySubscriptionResult,
} from "../infrastructure/apply.js";

export {
  readCollectionState,
  reconcileCollection,
  type CollectionState,
  type ReconcileDeps,
  type ReconcileOptions,
  type ReconcileOutcome,
} from "../infrastructure/reconcile.js";

export {
  appendPlanPrice,
  latestPlanPrice,
  planPriceByStripeId,
  planPriceHistory,
  subscriptionsOnOlderPrice,
  subscriptionsWithUnknownPrice,
  type AppendPlanPriceInput,
  type PlanPrice,
  type PlanPriceKey,
  type PlanPriceReason,
} from "../infrastructure/plan-prices.js";

export {
  productFor,
  recordProduct,
  type StripeProductRow,
} from "../infrastructure/stripe-products.js";

export {
  applyCurrentTaxRate,
  changeTaxSettings,
  TaxSettingsError,
  type ChangeTaxSettingsInput,
  type TaxSettingsDeps,
  type TaxSettingsErrorCode,
  type TaxSettingsStore,
} from "../infrastructure/tax-settings.js";

export {
  changePrice,
  classifyStripeError,
  createPrice,
  previewSync,
  recordSync,
  tagCurrentPrices,
  MAX_AMOUNT_MINOR,
  MIN_AMOUNT_MINOR,
  PLAN_PRICE_KEYS,
  type ChangePriceInput,
  type CreatePriceInput,
  type PriceOperationDeps,
  type PriceOperationErrorCode,
  type PriceOperationHooks,
  type PriceOperationResult,
  type RecordSyncInput,
  type StripeFailure,
  type SyncRow,
  type TagResult,
  type TagStatus,
} from "../infrastructure/price-operations.js";

export {
  BillingNoticeError,
  BillingNoticeMailUnavailable,
  rejectingBillingNoticeMail,
  type BillingContacts,
  type BillingNoticeErrorCode,
  type BillingNoticeMail,
  type PriceMoveCancelledNotice,
  type PriceMoveNotice,
  type SpecialPricingEndingNotice,
  type SpecialPricingSetNotice,
} from "../domain/notice-mail.js";

export {
  createBillingNotices,
  type BillingNotices,
  type NoticeLogFields,
  type NoticeResult,
} from "../infrastructure/notices.js";

export {
  billingDateAfterPeriods,
  firstBillingDateAfter,
  startMeetsNotice,
  FULL_DISCOUNT_MAX_MONTHS,
  INVOICE_LABEL_PATTERN,
  MONTHS_MAX,
  MONTHS_MIN,
  NOTICE_DAYS,
  openChange,
  OPEN_MOVE_STATES,
  OPEN_SPECIAL_PRICE_STATES,
  SPECIAL_PRICE_DURATIONS,
  SPECIAL_PRICE_KINDS,
  SPECIAL_PRICE_REASONS,
  SPECIAL_PRICE_STARTS,
  START_DATE_MAX_DAYS_AHEAD,
  sydneyDate,
  validateSpecialPrice,
  type PriceMoveState,
  type SpecialPriceDuration,
  type SpecialPriceKind,
  type SpecialPriceReason,
  type SpecialPriceRefusal,
  type SpecialPriceStart,
  type SpecialPriceState,
} from "../domain/special-pricing.js";

export {
  movePhases,
  specialPhases,
  specialWindow,
  sydneyStartOfDay,
  type PhaseContext,
  type SpecialWindow,
} from "../domain/schedule-phases.js";

export {
  cancelSpecialPrice,
  endSpecialPrice,
  ensureStripeObjects,
  lockAccount,
  overrideSetupFee,
  readOpenSpecialPrice,
  readSetupFeeOverride,
  readSpecialPrice,
  readSpecialPriceById,
  setSpecialPrice,
  specialMonthlyTotal,
  writeSpecialPrice,
  type SetSpecialPriceInput,
  type SetupFeeOverrideInput,
  type SpecialPriceRecord,
  type SpecialPricingDeps,
  type SpecialPricingError,
  type SpecialPricingResult,
} from "../infrastructure/special-pricing.js";

export {
  readOpenPriceMove,
  readPriceMove,
  type PriceMoveRecord,
} from "../infrastructure/price-move-records.js";

export {
  cancelPriceMove,
  cancelPriceMoveRun,
  continuePriceMoveRun,
  listPriceMoveRuns,
  previewPriceMoves,
  readPriceMoveRun,
  resumePriceMoveRun,
  startPriceMove,
  startPriceMoveRun,
  RUN_BATCH_SIZE,
  SEND_CLAIM_STALE_MS,
  type PriceMoveCounts,
  type PriceMoveDeps,
  type PriceMoveError,
  type PriceMoveResult,
  type PriceMoveRunProgress,
  type PriceMoveRunRecord,
} from "../infrastructure/price-moves.js";

export {
  checkSubscription,
  communityCount,
  createAndRecordSchedule,
  currentPhaseStart,
  isPlanKey,
  loadBillingContext,
  phaseContext,
  planName,
  stripeFailureOf,
  transact,
  type BillingContext,
  type PlanKey,
  type StripeFailureCode,
  type SubscriptionCheck,
} from "../infrastructure/schedule-support.js";

export {
  attachWaitingSpecialPrice,
  checkoutSetupFeePrice,
  checkoutSpecialPricing,
  type AttachResult,
  type CheckoutSpecialPricing,
} from "../infrastructure/special-pricing-checkout.js";
