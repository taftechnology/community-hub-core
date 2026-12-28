// The fixed lists of the Volunteers feature (spec docs/specs/2026-12-27-volunteers.md). The same
// values are written out in db/schema.ts's checks, which db/schema.test.ts compares with these.

/** The old site's nine ministry areas, stored as keys. */
export const MINISTRY_AREAS = [
  "childrens_ministry",
  "youth_young_adults",
  "choir_music",
  "pastoral_care",
  "hospitality",
  "finance",
  "safety",
  "facilities",
  "other",
] as const;
export type MinistryArea = (typeof MINISTRY_AREAS)[number];

export const VOLUNTEER_STATUSES = ["pending_review", "approved", "rejected", "archived"] as const;
export type VolunteerStatus = (typeof VOLUNTEER_STATUSES)[number];

export const CHECK_KINDS = [
  "working_with_children",
  "blue_card",
  "ochre_card",
  "vulnerable_people",
  "police",
  "other",
] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

export const CHECK_STATES = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"] as const;
export type CheckStateCode = (typeof CHECK_STATES)[number];

export const CHECK_RESULTS = ["cleared", "in_progress", "not_cleared", "not_found"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];
