import { BulletinsError } from "./bulletins-error.js";
import { sanitiseServiceTimesHtml } from "./sanitise.js";

export const BULLETIN_STATUSES = ["draft", "scheduled", "published", "archived"] as const;
export type BulletinStatus = (typeof BULLETIN_STATUSES)[number];

/** What the form asks for. "publish" becomes published or scheduled by the rules below. */
export type RequestedStatus = "draft" | "publish" | "archived";

/** The download filename is fixed, so a title never appears in a URL. */
export const BULLETIN_DOWNLOAD_FILENAME = "bulletin.pdf";

export const BULLETIN_TITLE_MAX = 255;
export const BULLETIN_HTML_MAX = 100_000;
/** Raw HTML accepted before sanitising. */
export const BULLETIN_RAW_HTML_MAX = 400_000;

export interface PublishInput {
  readonly status: RequestedStatus;
  /** The instant the user picked, from their own time zone. */
  readonly publishAt: Date | null;
  /** The date as picked, YYYY-MM-DD. */
  readonly publishDate: string | null;
  /** The user's IANA time zone, used for "today". */
  readonly timeZone: string;
}

export interface ExistingPublishState {
  readonly status: BulletinStatus;
  readonly publishAt: Date | null;
  readonly publishedAt: Date | null;
  readonly publishDate: string;
}

export interface PublishDecision {
  readonly status: BulletinStatus;
  readonly publishAt: Date | null;
  readonly publishedAt: Date | null;
  readonly publishDate: string;
}

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 64) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function isValidDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The calendar date of an instant in a zone, as YYYY-MM-DD. */
export function dateInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")}`;
}

export function todayInZone(now: Date, timeZone: string): string {
  return dateInZone(now, timeZone);
}

/**
 * Laravel's publishing() rules.
 * - A draft or archived bulletin keeps its date and is never published or scheduled.
 * - Publish with no date is published now, dated today in the user's zone.
 * - Publish with an instant at or before now is published, and keeps the date picked.
 * - Publish with a future instant is scheduled.
 * - A published bulletin saved with the same date keeps its published_at.
 */
export function decidePublish(
  now: Date,
  input: PublishInput,
  existing: ExistingPublishState | null,
): PublishDecision {
  if (!isValidTimeZone(input.timeZone)) {
    throw new BulletinsError("invalid_input");
  }
  if (input.publishDate !== null && !isValidDate(input.publishDate)) {
    throw new BulletinsError("invalid_input");
  }
  if (input.publishAt !== null && Number.isNaN(input.publishAt.getTime())) {
    throw new BulletinsError("invalid_input");
  }
  const today = todayInZone(now, input.timeZone);

  if (input.status === "draft" || input.status === "archived") {
    return {
      status: input.status,
      publishAt: null,
      publishedAt: null,
      publishDate: input.publishDate ?? existing?.publishDate ?? today,
    };
  }

  if (input.publishAt === null) {
    if (input.publishDate !== null) {
      // A date with no instant cannot say whether it is past or future.
      throw new BulletinsError("invalid_input");
    }
    if (existing?.status === "published") {
      return {
        status: "published",
        publishAt: null,
        publishedAt: existing.publishedAt ?? now,
        publishDate: existing.publishDate,
      };
    }
    return { status: "published", publishAt: null, publishedAt: now, publishDate: today };
  }

  const date = input.publishDate ?? dateInZone(input.publishAt, input.timeZone);
  if (input.publishAt.getTime() > now.getTime()) {
    return {
      status: "scheduled",
      publishAt: input.publishAt,
      publishedAt: null,
      publishDate: date,
    };
  }
  const unchanged = existing?.status === "published" && existing.publishDate === date;
  return {
    status: "published",
    publishAt: null,
    publishedAt: unchanged ? (existing.publishedAt ?? now) : now,
    publishDate: date,
  };
}

/**
 * The publish switch: published <-> draft only. Publishing is always "now" and clears
 * publish_at, so a scheduled bulletin is never left unpublished (Laravel's toggle bug).
 */
export function decideSwitch(
  now: Date,
  target: "published" | "draft",
  existing: ExistingPublishState,
  timeZone: string,
): PublishDecision {
  if (!isValidTimeZone(timeZone)) {
    throw new BulletinsError("invalid_input");
  }
  if (target === "draft") {
    return {
      status: "draft",
      publishAt: null,
      publishedAt: null,
      publishDate: existing.publishDate,
    };
  }
  if (existing.status === "published") {
    return {
      status: "published",
      publishAt: null,
      publishedAt: existing.publishedAt ?? now,
      publishDate: existing.publishDate,
    };
  }
  const today = todayInZone(now, timeZone);
  return {
    status: "published",
    publishAt: null,
    publishedAt: now,
    publishDate: existing.publishDate > today ? today : existing.publishDate,
  };
}

const COPY_SUFFIX = " (Copy)";

export function duplicateTitle(title: string): string {
  return `${title.slice(0, BULLETIN_TITLE_MAX - COPY_SUFFIX.length)}${COPY_SUFFIX}`;
}

/** Sanitises rich text with the service times rules and limits it to 100,000 characters. */
export function cleanBulletinHtml(input: unknown): string {
  if (typeof input !== "string" || input.length > BULLETIN_RAW_HTML_MAX) {
    throw new BulletinsError("invalid_input");
  }
  const cleaned = sanitiseServiceTimesHtml(input);
  if (cleaned.length === 0 || cleaned.length > BULLETIN_HTML_MAX) {
    throw new BulletinsError("invalid_input");
  }
  return cleaned;
}
