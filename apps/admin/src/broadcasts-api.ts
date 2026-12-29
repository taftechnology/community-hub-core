import type {
  BroadcastDetail,
  BroadcastRow,
  BroadcastsAudienceCountResponse,
  BroadcastsCreateBody,
  BroadcastsCreateResponse,
  BroadcastsDeleteResponse,
  BroadcastsListResponse,
  BroadcastStatus,
  BroadcastStopReason,
} from "@community-hub/contracts/broadcasts";
import type { StatusBadgeTone } from "@community-hub/ui";

import { post } from "./api";

export const SUBJECT_MAX = 150;
export const BODY_MAX = 10_000;
/** Said wherever staff write words that are emailed. */
export const PRIVATE_HINT =
  "Don't include private details, such as a child's name or anything about someone's health. Each person's mail provider may store email outside Australia.";

export const STATUS_LABELS: Readonly<Record<BroadcastStatus, string>> = {
  scheduled: "Scheduled",
  sending: "Sending",
  sent: "Sent",
  stopped: "Stopped",
};

export const STATUS_TONES: Readonly<Record<BroadcastStatus, StatusBadgeTone>> = {
  scheduled: "neutral",
  sending: "info",
  sent: "success",
  stopped: "warning",
};

export const STOP_REASONS: Readonly<Record<BroadcastStopReason, string>> = {
  suspended: "The community was suspended",
  read_only: "The subscription was read-only",
  no_plan: "The plan did not include email",
  expired: "Not finished within 48 hours",
  event_deleted: "The event was deleted",
};

export const MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  forbidden: "You do not have permission to do that.",
  gone: "This message no longer exists.",
  sendingOff: "Sending is switched off at the moment. Messages can't be sent or scheduled.",
  sentMeans: "“Sent” means our mail service accepted the email.",
} as const;

export function people(count: number): string {
  return count === 1 ? "1 person" : `${count.toLocaleString("en-AU")} people`;
}

/** An instant as the community's clock reads it: "5 Jan 2026, 9:30 am". */
export function formatMoment(
  value: string | Date,
  timeZone: string,
  month: "short" | "long" = "short",
): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return String(value);
  }
  const zoned = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-AU", { ...options, timeZone }).format(date);
  const day = zoned({ day: "numeric", month, year: "numeric" });
  const time = zoned({ hour: "numeric", minute: "2-digit" });
  return month === "long" ? `${day} at ${time}` : `${day}, ${time}`;
}

export function zoneName(timeZone: string): string {
  return timeZone.replaceAll("_", " ");
}

// The wall clock of an instant in a zone, as the milliseconds the same clock reading has in UTC.
function wallClock(instant: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instant));
  const part = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"));
}

/** The instant the community's clock reads this date and time, read as the service reads it. */
export function instantInZone(date: string, time: string, timeZone: string): Date {
  const wall = Date.parse(`${date}T${time}:00.000Z`);
  const offset = (instant: number): number => wallClock(instant, timeZone) - instant;
  return new Date(wall - offset(wall - offset(wall)));
}

export type Outcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "failed"; readonly status: number; readonly error: string | null }
  | { readonly kind: "unavailable" };

export type Failure = Exclude<Outcome<unknown>, { kind: "ok" }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isRow(value: unknown): value is BroadcastRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.status === "string" &&
    value.status in STATUS_LABELS &&
    typeof value.subject === "string" &&
    typeof value.sender === "string" &&
    typeof value.scheduledAt === "string" &&
    isRecord(value.counts)
  );
}

function isList(value: unknown): value is BroadcastsListResponse {
  return (
    isRecord(value) &&
    Array.isArray(value.broadcasts) &&
    value.broadcasts.every(isRow) &&
    isRecord(value.totals) &&
    typeof value.sendingEnabled === "boolean" &&
    typeof value.timeZone === "string"
  );
}

function isDetail(value: unknown): value is BroadcastDetail {
  return (
    isRow(value) &&
    "body" in value &&
    typeof value.body === "string" &&
    "mayHaveIt" in value &&
    typeof value.mayHaveIt === "number"
  );
}

function isCount(value: unknown): value is BroadcastsAudienceCountResponse {
  return (
    isRecord(value) &&
    typeof value.recipients === "number" &&
    typeof value.unsubscribed === "number"
  );
}

function isCreated(value: unknown): value is BroadcastsCreateResponse {
  return isRecord(value) && typeof value.id === "string";
}

function isDeleted(value: unknown): value is BroadcastsDeleteResponse {
  return isRecord(value) && value.deleted === true;
}

async function call<T>(
  path: string,
  body: object,
  accept: (value: unknown) => value is T,
): Promise<Outcome<T>> {
  const response = await post(`/v1/broadcasts/${path}`, body);
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (response.status !== 200) {
    const error = isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
    return { kind: "failed", status: response.status, error };
  }
  return accept(parsed)
    ? { kind: "ok", data: parsed }
    : { kind: "failed", status: 200, error: "unexpected_response" };
}

export const listBroadcasts = (communitySlug: string, status: string, cursor: string | null) =>
  call(
    "list",
    {
      communitySlug,
      ...(status === "" ? {} : { status }),
      ...(cursor === null ? {} : { cursor }),
    },
    isList,
  );

export const readBroadcast = (communitySlug: string, id: string) =>
  call("read", { communitySlug, id }, isDetail);

export const countAudience = (communitySlug: string, eventId?: string, audience?: "members") =>
  call(
    "audience-count",
    {
      communitySlug,
      ...(eventId === undefined ? {} : { eventId }),
      ...(audience === undefined ? {} : { audience }),
    },
    isCount,
  );

/** Who a message was for. A row without it went to everyone. */
export function audienceText(audience: BroadcastRow["audience"]): string {
  if (audience?.audience === "members") {
    return "Active members";
  }
  if (audience?.audience !== "event_rsvps") {
    return "Everyone";
  }
  return `People who RSVP'd to ${audience.eventTitle ?? "a deleted event"}`;
}

export const createBroadcast = (body: BroadcastsCreateBody) => call("create", body, isCreated);

export const deleteBroadcast = (communitySlug: string, id: string) =>
  call("delete", { communitySlug, id }, isDeleted);

/** The words for a read or delete that failed; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return MESSAGES.offline;
  }
  switch (outcome.status) {
    case 402:
      return "Your subscription is read-only, so the message was not deleted.";
    case 403:
      return MESSAGES.forbidden;
    case 404:
      return MESSAGES.gone;
    case 423:
      return "This community is suspended, so the message was not deleted.";
    default:
      return fallback;
  }
}

/** The words for a create that failed. */
export function createFailureText(outcome: Failure): string {
  const maybeQueued =
    "We didn't get an answer, so your message may have been queued. Nothing is sent twice: pressing Send again is safe.";
  if (outcome.kind === "unavailable") {
    return maybeQueued;
  }
  if (outcome.error === "audience_unknown") {
    return "That event can no longer be messaged, so your message was not queued.";
  }
  switch (outcome.status) {
    case 400:
    case 404:
    case 415:
      return "Your message could not be queued. Check the subject, message and time, and try again.";
    case 402:
      return "Your subscription is read-only, so your message was not queued.";
    case 403:
      return "You do not have permission to send messages, so your message was not queued.";
    case 409:
      return "A different version of this message was already queued. Check the history before sending again.";
    case 413:
      return "Your message is too large to send. Shorten it and try again.";
    case 423:
      return "This community is suspended, so your message was not queued.";
    case 503:
      return outcome.error === "sending_off"
        ? "Sending is switched off, so your message was not queued."
        : maybeQueued;
    default:
      return maybeQueued;
  }
}
