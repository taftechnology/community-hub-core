// The reasons an operator can give for suspending a community (spec D3). The database checks on
// platform.communities.suspended_reason and platform.community_suspension_events.reason list
// exactly these; the ops contract lists the same four, and a test in the API pins that.
export const SUSPENSION_REASONS = ["non_payment", "client_request", "abuse", "other"] as const;

export type SuspensionReason = (typeof SUSPENSION_REASONS)[number];

export function isSuspensionReason(value: unknown): value is SuspensionReason {
  return typeof value === "string" && (SUSPENSION_REASONS as readonly string[]).includes(value);
}
