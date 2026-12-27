import type {
  AnnouncementSetting,
  AnnouncementState,
} from "@community-hub/contracts/announcements";
import type { StatusBadgeTone } from "@community-hub/ui";

import { post } from "./api";
import { browserTimeZone } from "./bulletins-api";

export { browserTimeZone };

export const EVENT_STATUSES = ["draft", "scheduled", "published"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const EVENT_LIFECYCLES = ["upcoming", "ongoing", "completed"] as const;
export type EventLifecycle = (typeof EVENT_LIFECYCLES)[number];

export const EVENT_LOCATION_TYPES = ["physical", "online", "hybrid"] as const;
export type EventLocationType = (typeof EVENT_LOCATION_TYPES)[number];

export const RSVP_STATUSES = ["attending", "pending", "maybe", "declined"] as const;
export type RsvpStatus = (typeof RSVP_STATUSES)[number];

export const RSVP_STATUS_LABELS: Readonly<Record<RsvpStatus, string>> = {
  attending: "Attending",
  pending: "Pending",
  maybe: "Maybe",
  declined: "Declined",
};

export const EVENT_TITLE_MAX = 255;
export const EVENT_DESCRIPTION_MAX = 5_000;
export const EVENT_LIST_MAX = 20;
export const EVENT_LIST_ITEM_MAX = 50;
export const EVENT_TEXT_MAX = 255;
export const EVENT_POSTCODE_MAX = 20;
export const EVENT_LINK_MAX = 2_048;
export const EVENT_CAPACITY_MAX = 100_000;
export const EVENT_SEARCH_MAX = 200;
/** The longest search the people list takes. */
const PEOPLE_SEARCH_MAX = 100;

export const STATUS_LABELS: Readonly<Record<EventStatus, string>> = {
  draft: "Draft",
  scheduled: "Scheduled",
  published: "Published",
};

export const LIFECYCLE_LABELS: Readonly<Record<EventLifecycle, string>> = {
  upcoming: "Upcoming",
  ongoing: "Ongoing",
  completed: "Completed",
};

export const LOCATION_LABELS: Readonly<Record<EventLocationType, string>> = {
  physical: "Physical location",
  online: "Online event",
  hybrid: "Hybrid",
};

export interface EventBadge {
  readonly label: string;
  readonly tone: StatusBadgeTone;
}

/** A Draft or Scheduled badge, else the lifecycle of the published event. */
export function eventBadge(row: {
  readonly status: EventStatus;
  readonly lifecycle: EventLifecycle | null;
}): EventBadge {
  if (row.status === "draft") {
    return { label: STATUS_LABELS.draft, tone: "neutral" };
  }
  if (row.status === "scheduled") {
    return { label: STATUS_LABELS.scheduled, tone: "warning" };
  }
  if (row.lifecycle === null) {
    return { label: STATUS_LABELS.published, tone: "success" };
  }
  const tones = { upcoming: "info", ongoing: "success", completed: "neutral" } as const;
  return { label: LIFECYCLE_LABELS[row.lifecycle], tone: tones[row.lifecycle] };
}

/** Words every Events screen shows for the answers every call can come back with. */
export const EVENT_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  stale: "This event was changed by someone else. Reload to see the latest.",
  forbidden: "You do not have permission to do that.",
  gone: "This event no longer exists.",
} as const;

/** ICU puts a narrow or a non-breaking space before "am"; the screens use a plain one. */
function plainSpaces(value: string): string {
  return value.replace(/[\u00a0\u202f]/g, " ");
}

const DATE_FORMAT = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const TIME_FORMAT = new Intl.DateTimeFormat("en-AU", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "UTC",
});

/** "2026-03-08" reads "8 Mar 2026". The date has no time zone: read as UTC and shown as UTC. */
export function formatEventDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return value;
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return Number.isNaN(date.getTime()) ? value : plainSpaces(DATE_FORMAT.format(date));
}

/** "11:30" reads "11:30 am". */
export function formatEventTime(value: string): string {
  const match = /^(\d{2}):(\d{2})/.exec(value);
  if (match === null) {
    return value;
  }
  const date = new Date(Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])));
  return plainSpaces(TIME_FORMAT.format(date)).toLowerCase();
}

const INSTANT_DATE_FORMAT = { day: "numeric", month: "short", year: "numeric" } as const;
const INSTANT_TIME_FORMAT = { hour: "numeric", minute: "2-digit", hour12: true } as const;

/** An instant reads "8 Mar 2026, 11:30 am" in the viewer's zone. */
export function formatInstant(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const timeZone = browserTimeZone();
  const day = new Intl.DateTimeFormat("en-AU", { ...INSTANT_DATE_FORMAT, timeZone }).format(date);
  const time = new Intl.DateTimeFormat("en-AU", { ...INSTANT_TIME_FORMAT, timeZone }).format(date);
  return `${plainSpaces(day)}, ${plainSpaces(time).toLowerCase()}`;
}

export interface EventWhen {
  readonly startDate: string | null;
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly endTime: string | null;
}

/** The day or days, or null when no start date is recorded. */
export function formatEventDays(when: EventWhen): string | null {
  if (when.startDate === null) {
    return null;
  }
  const start = formatEventDate(when.startDate);
  return when.endDate === null || when.endDate === when.startDate
    ? start
    : `${start} to ${formatEventDate(when.endDate)}`;
}

/** "11:30 am to 2:30 pm", or null when no start time is recorded. */
export function formatEventTimes(when: EventWhen): string | null {
  if (when.startTime === null) {
    return null;
  }
  const start = formatEventTime(when.startTime);
  return when.endTime === null ? start : `${start} to ${formatEventTime(when.endTime)}`;
}

/** The address of a physical or hybrid event, else the online platform, else "Online". */
export function eventPlace(row: {
  readonly locationType: EventLocationType;
  readonly address: string | null;
  readonly onlinePlatform: string | null;
}): string | null {
  if (row.locationType === "online") {
    return row.onlinePlatform ?? "Online";
  }
  return row.address;
}

export interface EventRow extends EventWhen {
  readonly id: string;
  readonly title: string;
  readonly categories: readonly string[];
  readonly status: EventStatus;
  readonly lifecycle: EventLifecycle | null;
  readonly locationType: EventLocationType;
  readonly address: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly onlinePlatform: string | null;
  readonly capacity: number | null;
  readonly seatsTaken: number;
  readonly rsvpTotal: number;
  readonly views: number;
  readonly organiser: string;
  readonly createdAt: string;
  /** The version update and move to drafts carry. */
  readonly updatedAt: string;
}

export interface EventPicture {
  readonly fileId: string;
  readonly alt: string | null;
  readonly confirmed: boolean;
  /** A private link that works for five minutes, or null when there is none to give. */
  readonly url: string | null;
}

export interface EventPictureInput {
  readonly fileId: string;
  readonly alt: string | null;
}

export interface EventDetail extends EventRow {
  readonly banner: EventPicture | null;
  readonly gallery: readonly EventPicture[];
  readonly description: string | null;
  readonly tags: readonly string[];
  readonly postcode: string | null;
  readonly meetingLink: string | null;
  readonly requireRsvp: boolean;
  readonly externalTicketingUrl: string | null;
  readonly videoUrl: string | null;
  readonly publishAt: string | null;
  readonly announcement?: AnnouncementState;
}

/** What the form sends. There is no status, author, views, price or recipient field. */
export interface EventInput {
  /** The three picture keys: one left out changes nothing. */
  readonly banner?: EventPictureInput | null;
  readonly gallery?: readonly EventPictureInput[];
  readonly noChildrenConfirmed?: true;
  readonly announcement?: AnnouncementSetting;
  readonly emailConfirmed?: boolean;
  readonly pushConfirmed?: boolean;
  readonly title: string;
  readonly description: string | null;
  readonly categories: readonly string[];
  readonly tags: readonly string[];
  readonly startDate: string | null;
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly endTime: string | null;
  readonly locationType: EventLocationType;
  readonly address: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly postcode: string | null;
  readonly onlinePlatform: string | null;
  readonly meetingLink: string | null;
  readonly capacity: number | null;
  readonly requireRsvp: boolean;
  readonly externalTicketingUrl: string | null;
  readonly videoUrl: string | null;
  readonly action: "draft" | "publish";
  /** An ISO instant; sent only when the publish time is scheduled or must be kept. */
  readonly publishAt?: string;
}

export interface EventStats {
  readonly total: number;
  readonly upcoming: number;
  readonly draft: number;
  readonly completed: number;
}

export interface EventsList {
  readonly events: readonly EventRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  /** The community's saved time zone; null or absent when none is saved. */
  readonly timeZone?: string | null;
  readonly stats: EventStats;
  readonly categories: readonly string[];
}

export interface RsvpRow {
  readonly id: string;
  /** `removed` is a contact that was taken out of the community: it carries no details. */
  readonly kind: "contact" | "removed";
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly status: RsvpStatus;
  /** Where the RSVP came from: `public` is the website's RSVP form, `member` the mobile app. */
  readonly source: "staff" | "public" | "member" | "app_guest";
  /** The day in the viewer's zone. */
  readonly appliedAt: string;
}

export interface RsvpStats {
  readonly total: number;
  readonly attending: number;
  readonly pending: number;
  readonly maybe: number;
  readonly declined: number;
  /** Null when the event has no capacity. */
  readonly seatsLeft: number | null;
}

export interface RsvpsList {
  readonly event: EventDetail;
  readonly stats: RsvpStats;
  readonly rsvps: readonly RsvpRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

/** The filters the report and its export share. An empty string means "no filter". */
export interface RsvpFilters {
  readonly status: string;
  readonly search: string;
}

/** A contact the Add RSVP picker can offer: an adult only. */
export interface AdultContact {
  readonly id: string;
  readonly name: string;
  readonly email: string | null;
}

/** The filters the list and the export share. An empty string means "no filter". */
export interface EventFilters {
  readonly search: string;
  readonly category: string;
  readonly status: string;
  readonly lifecycle: string;
}

/**
 * What a call came to. `failed` carries the HTTP status and the API's error code, if any.
 * `stale` means a newer request started (or the community changed) while this one was open: the
 * answer is dropped and the screen must do nothing with it.
 */
export type Outcome<T> =
  | { readonly kind: "ok"; readonly data: T }
  | { readonly kind: "failed"; readonly status: number; readonly error: string | null }
  | { readonly kind: "unavailable" }
  | { readonly kind: "stale" };

/** Asked after every await: false once a newer request has started or the community changed. */
export type IsCurrent = () => boolean;

export type Failure = Extract<Outcome<unknown>, { kind: "failed" | "unavailable" }>;

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return EVENT_MESSAGES.offline;
  }
  if (outcome.status === 409 && outcome.error === "stale") {
    return EVENT_MESSAGES.stale;
  }
  if (outcome.status === 403) {
    return EVENT_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return EVENT_MESSAGES.gone;
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isOneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function isText(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isRow(value: unknown): value is EventRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    isStrings(value.categories) &&
    isOneOf(EVENT_STATUSES, value.status) &&
    (value.lifecycle === null || isOneOf(EVENT_LIFECYCLES, value.lifecycle)) &&
    isText(value.startDate) &&
    isText(value.startTime) &&
    isText(value.endDate) &&
    isText(value.endTime) &&
    isOneOf(EVENT_LOCATION_TYPES, value.locationType) &&
    isText(value.address) &&
    isText(value.city) &&
    isText(value.state) &&
    isText(value.onlinePlatform) &&
    (value.capacity === null || typeof value.capacity === "number") &&
    typeof value.seatsTaken === "number" &&
    typeof value.rsvpTotal === "number" &&
    typeof value.views === "number" &&
    typeof value.organiser === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

function isPicture(value: unknown): value is EventPicture {
  return (
    isRecord(value) &&
    typeof value.fileId === "string" &&
    isText(value.alt) &&
    typeof value.confirmed === "boolean" &&
    (value.url === null || typeof value.url === "string")
  );
}

function isDetail(value: unknown): value is EventDetail {
  if (!isRow(value)) {
    return false;
  }
  const extra = value as unknown as Record<string, unknown>;
  // The admin can be live before the service: an answer from before pictures has none.
  if (extra.banner === undefined) {
    extra.banner = null;
  }
  if (extra.gallery === undefined) {
    extra.gallery = [];
  }
  return (
    isText(extra.description) &&
    isStrings(extra.tags) &&
    isText(extra.postcode) &&
    isText(extra.meetingLink) &&
    typeof extra.requireRsvp === "boolean" &&
    isText(extra.externalTicketingUrl) &&
    isText(extra.videoUrl) &&
    isText(extra.publishAt) &&
    (extra.banner === null || isPicture(extra.banner)) &&
    Array.isArray(extra.gallery) &&
    extra.gallery.every(isPicture)
  );
}

function isStats(value: unknown): value is EventStats {
  return (
    isRecord(value) &&
    typeof value.total === "number" &&
    typeof value.upcoming === "number" &&
    typeof value.draft === "number" &&
    typeof value.completed === "number"
  );
}

function isList(value: unknown): value is EventsList {
  return (
    isRecord(value) &&
    Array.isArray(value.events) &&
    value.events.every(isRow) &&
    typeof value.page === "number" &&
    typeof value.pageSize === "number" &&
    typeof value.total === "number" &&
    (value.timeZone === undefined ||
      value.timeZone === null ||
      typeof value.timeZone === "string") &&
    isStats(value.stats) &&
    isStrings(value.categories)
  );
}

function isDeleted(value: unknown): value is { deleted: number } {
  return isRecord(value) && typeof value.deleted === "number";
}

function isRsvp(value: unknown): value is RsvpRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    (value.kind === "contact" || value.kind === "removed") &&
    isText(value.name) &&
    isText(value.email) &&
    isText(value.phone) &&
    isOneOf(RSVP_STATUSES, value.status) &&
    (value.source === "staff" ||
      value.source === "public" ||
      value.source === "member" ||
      value.source === "app_guest") &&
    typeof value.appliedAt === "string"
  );
}

function isRsvpStats(value: unknown): value is RsvpStats {
  return (
    isRecord(value) &&
    typeof value.total === "number" &&
    typeof value.attending === "number" &&
    typeof value.pending === "number" &&
    typeof value.maybe === "number" &&
    typeof value.declined === "number" &&
    (value.seatsLeft === null || typeof value.seatsLeft === "number")
  );
}

function isRsvpsList(value: unknown): value is RsvpsList {
  return (
    isRecord(value) &&
    isDetail(value.event) &&
    isRsvpStats(value.stats) &&
    Array.isArray(value.rsvps) &&
    value.rsvps.every(isRsvp) &&
    typeof value.page === "number" &&
    typeof value.pageSize === "number" &&
    typeof value.total === "number"
  );
}

function errorCode(parsed: unknown): string | null {
  return isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
}

/**
 * One call. The generation is asked twice, after the request and again after the body is read, so
 * a response that was overtaken is dropped before and after `response.json()`. A non-200 answer is
 * always a failure, whatever its body says (409 codes, 422 too_many_rows, empty 400, 403, 404).
 */
async function call<T>(
  path: string,
  body: object,
  accept: (value: unknown) => value is T,
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  const response = await post(`/v1/engagement/events/${path}`, body);
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response.status !== 200) {
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  if (!accept(parsed)) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: parsed };
}

function filterFields(filters: EventFilters): Record<string, unknown> {
  return {
    ...(filters.search !== "" ? { search: filters.search } : {}),
    ...(filters.category !== "" ? { category: filters.category } : {}),
    ...(filters.status !== "" ? { status: filters.status } : {}),
    ...(filters.lifecycle !== "" ? { lifecycle: filters.lifecycle } : {}),
  };
}

export const listEvents = (
  communitySlug: string,
  filters: EventFilters,
  page: number,
  isCurrent: IsCurrent,
) =>
  call(
    "list",
    { communitySlug, timeZone: browserTimeZone(), ...filterFields(filters), page },
    isList,
    isCurrent,
  );

/**
 * Reads one event and counts nothing: the edit form uses this. Only `viewEvent` (opening the page
 * from the list) counts a view.
 */
export const getEvent = (
  communitySlug: string,
  id: string,
  timeZone: string,
  isCurrent: IsCurrent,
) => call("get", { communitySlug, timeZone, id }, isDetail, isCurrent);

/** Opening an event from the list counts one view. */
export const viewEvent = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("view", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const createEvent = (
  communitySlug: string,
  timeZone: string,
  input: EventInput,
  isCurrent: IsCurrent,
) => call("create", { communitySlug, timeZone, ...input }, isDetail, isCurrent);

export const updateEvent = (
  communitySlug: string,
  timeZone: string,
  id: string,
  expectedUpdatedAt: string,
  input: EventInput,
  isCurrent: IsCurrent,
) =>
  call("update", { communitySlug, timeZone, id, expectedUpdatedAt, ...input }, isDetail, isCurrent);

export const unpublishEvent = (
  communitySlug: string,
  id: string,
  expectedUpdatedAt: string,
  isCurrent: IsCurrent,
) =>
  call(
    "unpublish",
    { communitySlug, timeZone: browserTimeZone(), id, expectedUpdatedAt },
    isDetail,
    isCurrent,
  );

export const duplicateEvent = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("duplicate", { communitySlug, timeZone: browserTimeZone(), id }, isDetail, isCurrent);

export const deleteEvent = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, id }, isDeleted, isCurrent);

/**
 * A CSV the service builds (never from the rows on the screen). The answer is text, not JSON, so
 * the guard is asked after the request and again after the text is read.
 */
async function exportCsvFrom(
  path: string,
  body: object,
  isCurrent: IsCurrent,
): Promise<Outcome<string>> {
  const response = await post(`/v1/engagement/events/${path}`, body);
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  if (response.status !== 200) {
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!isCurrent()) {
      return { kind: "stale" };
    }
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (text === "") {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: text };
}

/** The CSV of every event that matches the filters. */
export const exportEvents = (communitySlug: string, filters: EventFilters, isCurrent: IsCurrent) =>
  exportCsvFrom(
    "export",
    { communitySlug, timeZone: browserTimeZone(), ...filterFields(filters) },
    isCurrent,
  );

function rsvpFilterFields(filters: RsvpFilters): Record<string, unknown> {
  return {
    ...(filters.status !== "" ? { status: filters.status } : {}),
    ...(filters.search !== "" ? { search: filters.search } : {}),
  };
}

export const listRsvps = (
  communitySlug: string,
  eventId: string,
  filters: RsvpFilters,
  page: number,
  isCurrent: IsCurrent,
) =>
  call(
    "rsvps/list",
    {
      communitySlug,
      timeZone: browserTimeZone(),
      eventId,
      ...rsvpFilterFields(filters),
      page,
    },
    isRsvpsList,
    isCurrent,
  );

/** The CSV of every RSVP of one event that matches the filters. */
export const exportRsvps = (
  communitySlug: string,
  eventId: string,
  filters: RsvpFilters,
  isCurrent: IsCurrent,
) =>
  exportCsvFrom(
    "rsvps/export",
    { communitySlug, timeZone: browserTimeZone(), eventId, ...rsvpFilterFields(filters) },
    isCurrent,
  );

export const addRsvp = (
  communitySlug: string,
  eventId: string,
  personId: string,
  status: RsvpStatus,
  isCurrent: IsCurrent,
) => call("rsvps/add", { communitySlug, eventId, personId, status }, isRsvp, isCurrent);

export const deleteRsvp = (
  communitySlug: string,
  eventId: string,
  rsvpId: string,
  isCurrent: IsCurrent,
) => call("rsvps/delete", { communitySlug, eventId, rsvpId }, isDeleted, isCurrent);

/**
 * Adult contacts for the Add RSVP picker, from the people search. A minor is never offered, even
 * if an answer carried one.
 */
export async function searchAdultContacts(
  communitySlug: string,
  search: string,
  isCurrent: IsCurrent,
): Promise<Outcome<AdultContact[]>> {
  const term = search.trim().slice(0, PEOPLE_SEARCH_MAX);
  const response = await post("/v1/people/list", {
    communitySlug,
    kind: "adults",
    ...(term !== "" ? { search: term } : {}),
  });
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response.status !== 200) {
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  const contacts: AdultContact[] = [];
  for (const item of parsed.items) {
    if (!isRecord(item) || typeof item.id !== "string" || item.isMinor === true) {
      continue;
    }
    const given = typeof item.givenName === "string" ? item.givenName : "";
    const family = typeof item.familyName === "string" ? item.familyName : "";
    contacts.push({
      id: item.id,
      name: `${given} ${family}`.trim(),
      email: typeof item.email === "string" ? item.email : null,
    });
  }
  return { kind: "ok", data: contacts };
}

/** Hands the browser a CSV the service built, under a fixed file name. */
export function downloadCsv(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
