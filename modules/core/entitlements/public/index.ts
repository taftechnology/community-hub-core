import { defineAuditAction, defineAuditPurpose } from "@community-hub/kernel/module";

defineAuditAction("entitlements.permission.denied");
defineAuditAction("entitlements.toggle.changed");
defineAuditPurpose("entitlements.toggles.view");
defineAuditPurpose("entitlements.toggles.manage");
// The tenant audit row for a change an operator made to a community's modules (ids only). Audit names have three parts.
defineAuditAction("entitlements.operator.changed");
defineAuditPurpose("entitlements.operator.changed");

export { EntitlementError } from "../domain/error.js";
export {
  allocateAll,
  allocateNewCommunity,
  assignPlan,
  entitledKeys,
  grantOverride,
  revokeOverride,
  setAllocation,
  setFeatureFlag,
  setOrganisationAddOns,
  upsertAddOn,
  upsertPlan,
} from "../infrastructure/writes.js";
export {
  hasPlan,
  readOrganisationModules,
  type OrganisationModules,
} from "../infrastructure/overview.js";
export { readSnapshot } from "../infrastructure/snapshot.js";
export { listEntitledCommunities, type CommunityPair } from "../infrastructure/batch.js";
export { setToggle } from "../infrastructure/toggle.js";
export {
  currentPlan,
  planBilling,
  planByLookupKey,
  setPlanBilling,
} from "../infrastructure/plan-billing.js";
export type {
  CurrentPlanResult,
  PlanBillingResult,
  PlanLookupResult,
  SetPlanBillingInput,
} from "../infrastructure/plan-billing.js";
export { listCheckoutPlans, type CheckoutPlan } from "../infrastructure/checkout-plans.js";
