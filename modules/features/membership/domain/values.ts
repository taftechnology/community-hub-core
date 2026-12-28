// The fixed lists of the Membership module. db/schema.ts writes the same lists into its checks;
// db/schema.test.ts keeps them equal.
export const PLAN_STATUSES = ["draft", "published"] as const;
export const PLAN_TYPES = ["monthly", "annual"] as const;
// Expired is not stored: it follows the date of the last term.
export const MEMBERSHIP_STATUSES = ["pending", "active", "inactive"] as const;
export const EMAIL_KINDS = ["welcome", "renewal", "expired"] as const;
export const EMAIL_STATUSES = ["waiting", "sent", "failed", "not_sent"] as const;
// Why an email was not sent: no email address, contact inactive or deleted, switched off, too late.
export const EMAIL_REASONS = [
  "no_address",
  "contact_unavailable",
  "switched_off",
  "too_late",
] as const;

export type PlanStatus = (typeof PLAN_STATUSES)[number];
export type PlanType = (typeof PLAN_TYPES)[number];
export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];
export type EmailKind = (typeof EMAIL_KINDS)[number];
export type EmailStatus = (typeof EMAIL_STATUSES)[number];
export type EmailReason = (typeof EMAIL_REASONS)[number];
