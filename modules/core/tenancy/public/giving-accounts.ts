// The only writers and readers of platform.giving_accounts (AGENTS.md section 6, ADR 0033).
export {
  findGivingAccount,
  findGivingAccountByCommunity,
  findGivingCommunityName,
  recordStripeEmailsOff,
  registerGivingAccount,
  type GivingAccount,
  type RecordStripeEmailsOffResult,
  type RegisterGivingAccountResult,
} from "../infrastructure/giving-accounts.js";
export { isGivingAccountId } from "../domain/giving-input.js";
