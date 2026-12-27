import { isValidDate } from "./bulletins.js";
import { EventsError } from "./events-error.js";

export { dateInZone, isValidDate, isValidTimeZone, todayInZone } from "./bulletins.js";
export { RSVP_LIMIT, RSVP_PAGE_SIZE, RSVP_STATUSES, type RsvpStatus } from "./events-rsvps.js";

export const EVENT_TITLE_MAX = 255;
export const EVENT_DESCRIPTION_MAX = 5_000;
export const EVENT_LIST_MAX = 20;
export const EVENT_LIST_ITEM_MAX = 50;
export const EVENT_LINK_MAX = 2_048;
export const EVENT_ADDRESS_MAX = 255;
export const EVENT_CITY_MAX = 255;
export const EVENT_STATE_MAX = 255;
export const EVENT_POSTCODE_MAX = 20;
export const EVENT_ONLINE_PLATFORM_MAX = 255;
export const EVENT_CAPACITY_MAX = 100_000;
export const EVENT_PAGE_SIZE = 25;
export const EVENT_EXPORT_MAX = 5_000;

export const EVENT_STORED_STATUSES = ["draft", "published"] as const;
export type EventStoredStatus = (typeof EVENT_STORED_STATUSES)[number];

export const EVENT_STATUSES = ["draft", "scheduled", "published"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const EVENT_LIFECYCLES = ["upcoming", "ongoing", "completed"] as const;
export type EventLifecycle = (typeof EVENT_LIFECYCLES)[number];

export const EVENT_LOCATION_TYPES = ["physical", "online", "hybrid"] as const;
export type EventLocationType = (typeof EVENT_LOCATION_TYPES)[number];

export const EVENT_ACTIONS = ["draft", "publish"] as const;
export type EventAction = (typeof EVENT_ACTIONS)[number];

export interface EventStatusRow {
  readonly status: EventStoredStatus;
  readonly publishAt: Date | null;
}

export interface EventLifecycleRow {
  readonly startDate: string | null;
  readonly endDate: string | null;
}

export interface EventLocationFields {
  readonly locationType: EventLocationType;
  readonly address: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly postcode: string | null;
  readonly onlinePlatform: string | null;
  readonly meetingLink: string | null;
}

export interface EventInput {
  readonly title: unknown;
  readonly description?: unknown;
  readonly categories?: unknown;
  readonly tags?: unknown;
  readonly startDate?: unknown;
  readonly startTime?: unknown;
  readonly endDate?: unknown;
  readonly endTime?: unknown;
  readonly locationType?: unknown;
  readonly address?: unknown;
  readonly city?: unknown;
  readonly state?: unknown;
  readonly postcode?: unknown;
  readonly onlinePlatform?: unknown;
  readonly meetingLink?: unknown;
  readonly capacity?: unknown;
  readonly requireRsvp?: unknown;
  readonly externalTicketingUrl?: unknown;
  readonly videoUrl?: unknown;
}

export interface NormalizedEvent extends EventLocationFields {
  readonly title: string;
  readonly description: string | null;
  readonly categories: readonly string[];
  readonly tags: readonly string[];
  readonly startDate: string | null;
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly endTime: string | null;
  readonly capacity: number | null;
  readonly requireRsvp: boolean;
  readonly externalTicketingUrl: string | null;
  readonly videoUrl: string | null;
}

export interface NormalizedPublishedEvent extends NormalizedEvent {
  readonly description: string;
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
}

export interface EventPublishInput {
  readonly action: EventAction;
  readonly publishAt: Date | null;
}

export interface ExistingEventPublishState {
  readonly status: EventStoredStatus;
  readonly publishAt: Date | null;
}

export interface EventPublishDecision {
  readonly status: EventStoredStatus;
  readonly publishAt: Date | null;
}

export interface EventCopy extends NormalizedEvent {
  readonly status: EventStoredStatus;
  readonly publishAt: null;
  readonly views: number;
  readonly authorUserId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function isValidTime(value: unknown): value is string {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function validateTitle(input: unknown): string {
  if (typeof input !== "string") {
    throw new EventsError("invalid_input");
  }
  const title = input.trim();
  const length = codePointLength(title);
  if (length < 1 || length > EVENT_TITLE_MAX) {
    throw new EventsError("invalid_input");
  }
  return title;
}

function validateOptionalText(input: unknown, max: number): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (typeof input !== "string") {
    throw new EventsError("invalid_input");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (codePointLength(trimmed) > max) {
    throw new EventsError("invalid_input");
  }
  return trimmed;
}

function validateStringList(input: unknown): string[] {
  if (input === undefined || input === null) {
    return [];
  }
  if (!Array.isArray(input)) {
    throw new EventsError("invalid_input");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (typeof item !== "string") {
      throw new EventsError("invalid_input");
    }
    const trimmed = item.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (codePointLength(trimmed) > EVENT_LIST_ITEM_MAX) {
      throw new EventsError("invalid_input");
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  if (out.length > EVENT_LIST_MAX) {
    throw new EventsError("invalid_input");
  }
  return out;
}

function validateOptionalDate(input: unknown): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (typeof input !== "string") {
    throw new EventsError("invalid_input");
  }
  if (input.trim().length === 0) {
    return null;
  }
  if (!isValidDate(input)) {
    throw new EventsError("invalid_input");
  }
  return input;
}

function validateOptionalTime(input: unknown): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (typeof input !== "string") {
    throw new EventsError("invalid_input");
  }
  if (input.trim().length === 0) {
    return null;
  }
  if (!isValidTime(input)) {
    throw new EventsError("invalid_input");
  }
  return input;
}

function validateEventDates(dates: {
  readonly startDate: string | null;
  readonly startTime: string | null;
  readonly endDate: string | null;
  readonly endTime: string | null;
}): void {
  const { startDate, startTime, endDate, endTime } = dates;
  if (startDate === null || endDate === null) {
    return;
  }
  if (endDate < startDate) {
    throw new EventsError("invalid_input");
  }
  if (endDate === startDate && startTime !== null && endTime !== null && endTime <= startTime) {
    throw new EventsError("invalid_input");
  }
}

function validateLocationType(input: unknown): EventLocationType {
  if (input === undefined) {
    return "physical";
  }
  if (typeof input !== "string" || !(EVENT_LOCATION_TYPES as readonly string[]).includes(input)) {
    throw new EventsError("invalid_input");
  }
  return input as EventLocationType;
}

function validateCapacity(input: unknown): number | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (
    typeof input !== "number" ||
    !Number.isInteger(input) ||
    input < 1 ||
    input > EVENT_CAPACITY_MAX
  ) {
    throw new EventsError("invalid_input");
  }
  return input;
}

function validateRequireRsvp(input: unknown): boolean {
  if (input === undefined) {
    return true;
  }
  if (typeof input !== "boolean") {
    throw new EventsError("invalid_input");
  }
  return input;
}

function hasWhitespaceOrControl(value: string): boolean {
  if (/\s/.test(value)) {
    return true;
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/**
 * An optional https address. Empty or missing is none. Otherwise: no whitespace or control
 * character, https only, no user name or password, a host, and the stored (canonical, ASCII)
 * form at most 2,048 characters.
 */
export function validateLink(input: unknown): string | null {
  if (input === undefined || input === null) {
    return null;
  }
  if (typeof input !== "string") {
    throw new EventsError("invalid_input");
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (hasWhitespaceOrControl(trimmed)) {
    throw new EventsError("invalid_input");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new EventsError("invalid_input");
  }
  if (url.protocol !== "https:" || url.hostname.length === 0) {
    throw new EventsError("invalid_input");
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new EventsError("invalid_input");
  }
  const stored = url.href;
  if (stored.length > EVENT_LINK_MAX) {
    throw new EventsError("invalid_input");
  }
  return stored;
}

/** Drops location fields that do not apply to the event's locationType. */
export function clearInapplicableLocation<T extends EventLocationFields>(record: T): T {
  if (record.locationType === "physical") {
    return {
      ...record,
      onlinePlatform: null,
      meetingLink: null,
    };
  }
  if (record.locationType === "online") {
    return {
      ...record,
      address: null,
      city: null,
      state: null,
      postcode: null,
    };
  }
  return { ...record };
}

/** Validates and normalises a draft event. Only title is required; any field present is checked. */
export function validateDraft(input: EventInput): NormalizedEvent {
  if (typeof input !== "object" || input === null) {
    throw new EventsError("invalid_input");
  }
  const title = validateTitle(input.title);
  const description = validateOptionalText(input.description, EVENT_DESCRIPTION_MAX);
  const categories = validateStringList(input.categories);
  const tags = validateStringList(input.tags);
  const startDate = validateOptionalDate(input.startDate);
  const startTime = validateOptionalTime(input.startTime);
  const endDate = validateOptionalDate(input.endDate);
  const endTime = validateOptionalTime(input.endTime);
  validateEventDates({ startDate, startTime, endDate, endTime });

  const locationType = validateLocationType(input.locationType);
  const address = validateOptionalText(input.address, EVENT_ADDRESS_MAX);
  const city = validateOptionalText(input.city, EVENT_CITY_MAX);
  const state = validateOptionalText(input.state, EVENT_STATE_MAX);
  const postcode = validateOptionalText(input.postcode, EVENT_POSTCODE_MAX);
  const onlinePlatform = validateOptionalText(input.onlinePlatform, EVENT_ONLINE_PLATFORM_MAX);
  const meetingLink = validateLink(input.meetingLink);
  const capacity = validateCapacity(input.capacity);
  const requireRsvp = validateRequireRsvp(input.requireRsvp);
  const externalTicketingUrl = validateLink(input.externalTicketingUrl);
  const videoUrl = validateLink(input.videoUrl);

  return clearInapplicableLocation({
    title,
    description,
    categories,
    tags,
    startDate,
    startTime,
    endDate,
    endTime,
    locationType,
    address,
    city,
    state,
    postcode,
    onlinePlatform,
    meetingLink,
    capacity,
    requireRsvp,
    externalTicketingUrl,
    videoUrl,
  });
}

/** Validates and normalises an event for publishing, enforcing all required publish fields. */
export function validatePublish(input: EventInput): NormalizedPublishedEvent {
  const normalized = validateDraft(input);
  if (normalized.description === null) {
    throw new EventsError("invalid_input");
  }
  if (normalized.categories.length === 0) {
    throw new EventsError("invalid_input");
  }
  if (
    normalized.startDate === null ||
    normalized.startTime === null ||
    normalized.endDate === null ||
    normalized.endTime === null
  ) {
    throw new EventsError("invalid_input");
  }
  if (normalized.locationType === "physical" || normalized.locationType === "hybrid") {
    if (
      normalized.address === null ||
      normalized.city === null ||
      normalized.state === null ||
      normalized.postcode === null
    ) {
      throw new EventsError("invalid_input");
    }
  }
  if (normalized.locationType === "online" || normalized.locationType === "hybrid") {
    if (normalized.onlinePlatform === null || normalized.meetingLink === null) {
      throw new EventsError("invalid_input");
    }
  }
  return {
    ...normalized,
    description: normalized.description,
    startDate: normalized.startDate,
    startTime: normalized.startTime,
    endDate: normalized.endDate,
    endTime: normalized.endTime,
  };
}

/** Derived status read from the stored status, `publish_at` and injected `now`. */
export function eventStatus(row: EventStatusRow, now: Date): EventStatus {
  if (row.status === "draft") {
    return "draft";
  }
  if (row.publishAt !== null && row.publishAt.getTime() > now.getTime()) {
    return "scheduled";
  }
  return "published";
}

/** Derived lifecycle for scheduled or published events from `today` in the viewer's zone. */
export function eventLifecycle(
  row: EventLifecycleRow,
  status: EventStatus,
  today: string,
): EventLifecycle | null {
  if (status === "draft" || row.startDate === null || row.endDate === null) {
    return null;
  }
  if (row.startDate > today) {
    return "upcoming";
  }
  if (row.endDate < today) {
    return "completed";
  }
  return "ongoing";
}

/**
 * Decides the stored `status` and `publish_at` on create or update:
 * - `draft` clears `publish_at`.
 * - `publish` with no `publishAt` publishes now unless editing an already-published event.
 * - `publish` with a future `publishAt` schedules for that instant; keeping the same instant on
 *   an edit preserves it.
 * - `publish` with a `publishAt` at or before `now` publishes now.
 */
export function decidePublish(
  now: Date,
  input: EventPublishInput,
  existing: ExistingEventPublishState | null,
): EventPublishDecision {
  if (Number.isNaN(now.getTime())) {
    throw new EventsError("invalid_input");
  }
  if (input.publishAt !== null && Number.isNaN(input.publishAt.getTime())) {
    throw new EventsError("invalid_input");
  }
  if (input.action === "draft") {
    return { status: "draft", publishAt: null };
  }

  const existingWasPublished =
    existing !== null &&
    existing.status === "published" &&
    (existing.publishAt === null || existing.publishAt.getTime() <= now.getTime());

  if (input.publishAt === null) {
    if (existingWasPublished && existing.publishAt !== null) {
      return { status: "published", publishAt: existing.publishAt };
    }
    return { status: "published", publishAt: now };
  }

  if (
    existing !== null &&
    existing.status === "published" &&
    existing.publishAt !== null &&
    input.publishAt.getTime() === existing.publishAt.getTime()
  ) {
    return { status: "published", publishAt: existing.publishAt };
  }

  if (input.publishAt.getTime() > now.getTime()) {
    return { status: "published", publishAt: input.publishAt };
  }

  return { status: "published", publishAt: now };
}

/** Moves a published or scheduled event back to draft, clearing `publish_at`. */
export function decideUnpublish(
  existing?: {
    readonly status?: EventStoredStatus | undefined;
    readonly publishAt?: Date | null | undefined;
    readonly updatedAt?: Date | undefined;
  },
  expectedUpdatedAt?: Date,
): EventPublishDecision {
  if (expectedUpdatedAt !== undefined) {
    if (
      existing?.updatedAt === undefined ||
      existing.updatedAt.getTime() !== expectedUpdatedAt.getTime()
    ) {
      throw new EventsError("stale");
    }
  }
  return { status: "draft", publishAt: null };
}

const COPY_SUFFIX = " (Copy)";

function duplicateEventTitle(title: string): string {
  const prefix = Array.from(title)
    .slice(0, EVENT_TITLE_MAX - COPY_SUFFIX.length)
    .join("");
  return `${prefix}${COPY_SUFFIX}`;
}

/** Copies an event as a fresh draft with views 0, null `publish_at`, and `actorUserId` as author. */
export function decideDuplicate(
  existing: NormalizedEvent & {
    readonly status?: EventStoredStatus | undefined;
    readonly publishAt?: Date | null | undefined;
    readonly views?: number | undefined;
    readonly authorUserId?: string | undefined;
  },
  actorUserId: string,
  now: Date,
): EventCopy {
  if (typeof actorUserId !== "string" || actorUserId.trim().length === 0) {
    throw new EventsError("invalid_input");
  }
  if (Number.isNaN(now.getTime())) {
    throw new EventsError("invalid_input");
  }
  const cleaned = clearInapplicableLocation({
    title: duplicateEventTitle(existing.title),
    description: existing.description,
    categories: [...existing.categories],
    tags: [...existing.tags],
    startDate: existing.startDate,
    startTime: existing.startTime,
    endDate: existing.endDate,
    endTime: existing.endTime,
    locationType: existing.locationType,
    address: existing.address,
    city: existing.city,
    state: existing.state,
    postcode: existing.postcode,
    onlinePlatform: existing.onlinePlatform,
    meetingLink: existing.meetingLink,
    capacity: existing.capacity,
    requireRsvp: existing.requireRsvp,
    externalTicketingUrl: existing.externalTicketingUrl,
    videoUrl: existing.videoUrl,
  });
  return {
    ...cleaned,
    status: "draft",
    publishAt: null,
    views: 0,
    authorUserId: actorUserId,
    createdAt: now,
    updatedAt: now,
  };
}

// The pictures of an event (spec 2026-12-25-event-images): one optional banner and a gallery.

export const EVENT_GALLERY_MAX = 12;
export const EVENT_PICTURE_ALT_MAX = 200;

export type EventPictureRole = "banner" | "gallery";

export interface EventPictureInput {
  readonly fileId: string;
  readonly alt?: string | null | undefined;
}

/** A key left out changes nothing. */
export interface EventPicturesInput {
  readonly banner?: EventPictureInput | null | undefined;
  readonly gallery?: readonly EventPictureInput[] | undefined;
  readonly noChildrenConfirmed?: boolean | undefined;
}

export interface EventPictureSlot {
  readonly role: EventPictureRole;
  readonly position: number;
  readonly fileId: string;
  readonly alt: string | null;
}

const PICTURE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function pictureSlot(
  input: EventPictureInput,
  role: EventPictureRole,
  position: number,
): EventPictureSlot {
  if (typeof input?.fileId !== "string" || !PICTURE_ID_RE.test(input.fileId)) {
    throw new EventsError("invalid_input");
  }
  const alt = input.alt?.trim() ?? "";
  if (alt.length > EVENT_PICTURE_ALT_MAX) {
    throw new EventsError("invalid_input");
  }
  return { role, position, fileId: input.fileId.toLowerCase(), alt: alt === "" ? null : alt };
}

/** The pictures the event is to have: the ones it has, with each key the save names replaced. */
export function arrangeEventPictures(
  current: readonly EventPictureSlot[],
  input: EventPicturesInput,
): EventPictureSlot[] {
  if ((input.gallery?.length ?? 0) > EVENT_GALLERY_MAX) {
    throw new EventsError("invalid_input");
  }
  const banner =
    input.banner === undefined
      ? current.filter((slot) => slot.role === "banner")
      : input.banner === null
        ? []
        : [pictureSlot(input.banner, "banner", 0)];
  const gallery =
    input.gallery === undefined
      ? current.filter((slot) => slot.role === "gallery")
      : input.gallery.map((picture, position) => pictureSlot(picture, "gallery", position));
  const seen = new Set<string>();
  for (const slot of [...banner, ...gallery]) {
    if (seen.has(slot.fileId)) {
      throw new EventsError("picture_invalid", slot.role);
    }
    seen.add(slot.fileId);
  }
  return [...banner, ...gallery];
}
