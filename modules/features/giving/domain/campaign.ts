import { GivingError } from "./error.js";

// Campaign rules (Giving spec, "Campaigns"). Amounts are integer cents in AUD.

export const CAMPAIGN_TITLE_MAX = 120;
export const CAMPAIGN_DESCRIPTION_MAX = 10_000;
export const CAMPAIGN_SLUG_MAX = 120;
export const CAMPAIGN_PRESET_MAX_COUNT = 8;
/** A$1. */
export const GIFT_MIN_CENTS = 100;
/** A$100,000. */
export const GIFT_MAX_CENTS = 10_000_000;
/** A$1. */
export const CAMPAIGN_GOAL_MIN_CENTS = 100;
/** A$10,000,000. */
export const CAMPAIGN_GOAL_MAX_CENTS = 1_000_000_000;
export const CAMPAIGN_SPLIT_MAX_COUNT = 8;
export const CAMPAIGN_SPLIT_NAME_MAX = 60;
export const CAMPAIGN_SPLIT_DESCRIPTION_MAX = 200;
export const CAMPAIGN_PAGE_SIZE = 25;

export const CAMPAIGN_STORED_STATUSES = ["active", "inactive"] as const;
export type CampaignStoredStatus = (typeof CAMPAIGN_STORED_STATUSES)[number];

/** The status staff see, in the order of the filter. */
export const CAMPAIGN_STATUSES = ["active", "completed", "ended", "inactive"] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

export interface CampaignSplit {
  readonly name: string;
  readonly description: string | null;
  /** A media library file id, or null. */
  readonly iconFileId: string | null;
}

export interface CampaignInput {
  readonly title: string;
  readonly description: string;
  readonly status: CampaignStoredStatus;
  readonly goalCents: number | null;
  /** YYYY-MM-DD, or null. */
  readonly startDate: string | null;
  readonly endDate: string | null;
  readonly presetAmountsCents: readonly number[];
  readonly allowRecurring: boolean;
  readonly showGoal: boolean;
  readonly showRaised: boolean;
  readonly splits: readonly CampaignSplit[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function codePointLength(value: string): number {
  return Array.from(value).length;
}

/**
 * The title is sent to Stripe as the line description, which refuses an email address, a web
 * address and a phone number. It also must carry no personal data, so the same three tests as the
 * database check apply here: no `@`, no `://`, no run of seven digits.
 */
export function validateTitle(input: unknown): string {
  if (typeof input !== "string") {
    throw new GivingError("invalid_input");
  }
  const title = input.trim();
  const length = codePointLength(title);
  if (length < 1 || length > CAMPAIGN_TITLE_MAX) {
    throw new GivingError("invalid_input");
  }
  if (title.includes("@") || title.includes("://") || /[0-9]{7}/.test(title)) {
    throw new GivingError("invalid_input");
  }
  return title;
}

export function validateDescription(input: unknown): string {
  if (typeof input !== "string") {
    throw new GivingError("invalid_input");
  }
  const description = input.trim();
  const length = codePointLength(description);
  if (length < 1 || length > CAMPAIGN_DESCRIPTION_MAX) {
    throw new GivingError("invalid_input");
  }
  return description;
}

export function isValidDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Optional dates; the end must be on or after the start. */
export function validateDates(
  start: unknown,
  end: unknown,
): { startDate: string | null; endDate: string | null } {
  const startDate = start === undefined || start === null ? null : start;
  const endDate = end === undefined || end === null ? null : end;
  if (startDate !== null && !isValidDate(startDate)) {
    throw new GivingError("invalid_input");
  }
  if (endDate !== null && !isValidDate(endDate)) {
    throw new GivingError("invalid_input");
  }
  if (startDate !== null && endDate !== null && endDate < startDate) {
    throw new GivingError("invalid_input");
  }
  return { startDate, endDate };
}

export function validateGoal(input: unknown): number | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (
    typeof input !== "number" ||
    !Number.isInteger(input) ||
    input < CAMPAIGN_GOAL_MIN_CENTS ||
    input > CAMPAIGN_GOAL_MAX_CENTS
  ) {
    throw new GivingError("invalid_input");
  }
  return input;
}

/** 0 to 8 whole-cent amounts, A$1 to A$100,000, unique, kept in the order entered. */
export function validatePresets(input: unknown): number[] {
  if (input === undefined || input === null) {
    return [];
  }
  if (!Array.isArray(input) || input.length > CAMPAIGN_PRESET_MAX_COUNT) {
    throw new GivingError("invalid_input");
  }
  const seen = new Set<number>();
  for (const amount of input as unknown[]) {
    if (
      typeof amount !== "number" ||
      !Number.isInteger(amount) ||
      amount < GIFT_MIN_CENTS ||
      amount > GIFT_MAX_CENTS ||
      seen.has(amount)
    ) {
      throw new GivingError("invalid_input");
    }
    seen.add(amount);
  }
  return [...seen];
}

/** 0 to 8 splits with a name (at most 60), an optional description (at most 200) and an icon. */
export function validateSplits(input: unknown): CampaignSplit[] {
  if (input === undefined || input === null) {
    return [];
  }
  if (!Array.isArray(input) || input.length > CAMPAIGN_SPLIT_MAX_COUNT) {
    throw new GivingError("invalid_input");
  }
  const names = new Set<string>();
  const splits: CampaignSplit[] = [];
  for (const item of input as unknown[]) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new GivingError("invalid_input");
    }
    const raw = item as Record<string, unknown>;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const nameLength = codePointLength(name);
    if (nameLength < 1 || nameLength > CAMPAIGN_SPLIT_NAME_MAX) {
      throw new GivingError("invalid_input");
    }
    // A donor names a split in the checkout, so two splits with one name could not be told apart.
    if (names.has(name)) {
      throw new GivingError("invalid_input");
    }
    names.add(name);
    let description: string | null = null;
    if (raw.description !== undefined && raw.description !== null) {
      if (typeof raw.description !== "string") {
        throw new GivingError("invalid_input");
      }
      const text = raw.description.trim();
      if (codePointLength(text) > CAMPAIGN_SPLIT_DESCRIPTION_MAX) {
        throw new GivingError("invalid_input");
      }
      description = text.length === 0 ? null : text;
    }
    let iconFileId: string | null = null;
    if (raw.iconFileId !== undefined && raw.iconFileId !== null) {
      if (typeof raw.iconFileId !== "string" || !UUID_RE.test(raw.iconFileId)) {
        throw new GivingError("invalid_input");
      }
      iconFileId = raw.iconFileId.toLowerCase();
    }
    splits.push({ name, description, iconFileId });
  }
  return splits;
}

/** Validates every field in the domain, whatever the route did. */
export function validateCampaign(input: CampaignInput): CampaignInput {
  if (!(CAMPAIGN_STORED_STATUSES as readonly string[]).includes(input.status)) {
    throw new GivingError("invalid_input");
  }
  for (const flag of [input.allowRecurring, input.showGoal, input.showRaised]) {
    if (typeof flag !== "boolean") {
      throw new GivingError("invalid_input");
    }
  }
  const { startDate, endDate } = validateDates(input.startDate, input.endDate);
  return {
    title: validateTitle(input.title),
    description: validateDescription(input.description),
    status: input.status,
    goalCents: validateGoal(input.goalCents),
    startDate,
    endDate,
    presetAmountsCents: validatePresets(input.presetAmountsCents),
    allowRecurring: input.allowRecurring,
    showGoal: input.showGoal,
    showRaised: input.showRaised,
    splits: validateSplits(input.splits),
  };
}

/**
 * The slug from the title: lower case letters and digits joined by single hyphens, at most 120
 * characters. A title with no letter or digit gives "campaign".
 */
export function slugFromTitle(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, CAMPAIGN_SLUG_MAX)
    .replace(/-+$/g, "");
  return slug.length === 0 ? "campaign" : slug;
}

/** The slug itself, or `-2`, `-3`... on it, whichever is not taken. The result stays within 120. */
export function uniqueSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) {
    return base;
  }
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, CAMPAIGN_SLUG_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}

export interface CampaignStatusRow {
  readonly status: CampaignStoredStatus;
  readonly goalCents: number | null;
  readonly endDate: string | null;
}

/**
 * The status staff see. Ended if the end date has passed, Completed if there is a goal and the
 * amount raised meets it, Inactive if switched off, Active otherwise. `today` is YYYY-MM-DD.
 */
export function campaignStatus(
  row: CampaignStatusRow,
  raisedCents: number,
  today: string,
): CampaignStatus {
  if (row.endDate !== null && row.endDate < today) {
    return "ended";
  }
  if (row.goalCents !== null && raisedCents >= row.goalCents) {
    return "completed";
  }
  if (row.status === "inactive") {
    return "inactive";
  }
  return "active";
}

/**
 * A gift can be made only to an Active campaign that has started and not ended. Completed still
 * takes gifts, as in Laravel; Ended, Inactive and not-yet-started do not.
 */
export function takesGifts(
  row: CampaignStatusRow & { readonly startDate: string | null },
  today: string,
): boolean {
  if (row.status !== "active") {
    return false;
  }
  if (row.startDate !== null && row.startDate > today) {
    return false;
  }
  if (row.endDate !== null && row.endDate < today) {
    return false;
  }
  return true;
}

/** The date in a zone, YYYY-MM-DD. */
export function todayInZone(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The zone every campaign date uses until a community stores its own. */
export const GIVING_TIME_ZONE = "Australia/Sydney";
