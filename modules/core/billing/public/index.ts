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
  type CreateScheduleInput,
  type SchedulePhase,
  type SetSubscriptionDiscountInput,
  type StripeCoupon,
  type StripeSchedule,
  type SubscriptionDiscount,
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
  setAccountTaxRate,
  setMode,
  type AccountPriceInfo,
  type BillingAccount,
  type LinkSubscriptionResult,
} from "../infrastructure/accounts.js";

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
