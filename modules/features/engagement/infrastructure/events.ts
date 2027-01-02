import type { Sql } from "postgres";

import {
  appendAuditEvent,
  DeletedItemsError,
  listDeletedItems,
  newId,
  pastRestoring,
  stillRestorable,
  withAppTransaction,
  withDeletedItemsTransaction,
  type AppTransaction,
  type DeletedItemsPage,
  type DeletedItemsQuery,
} from "@community-hub/db";

import {
  EVENT_ACTIONS,
  EVENT_EXPORT_MAX,
  EVENT_LIFECYCLES,
  EVENT_PAGE_SIZE,
  EVENT_STATUSES,
  RSVP_LIMIT,
  RSVP_PAGE_SIZE,
  RSVP_STATUSES,
  dateInZone,
  decideDuplicate,
  decidePublish,
  decideUnpublish,
  eventLifecycle,
  eventStatus,
  isValidTimeZone,
  todayInZone,
  validateDraft,
  validatePublish,
  type EventAction,
  type EventInput,
  type EventLifecycle,
  type EventLocationType,
  type EventPicturesInput,
  type EventPublishDecision,
  type EventStatus,
  type EventStoredStatus,
  type NormalizedEvent,
  type RsvpStatus,
} from "../domain/events.js";
import type { EventCsvRow, RsvpCsvRow } from "../domain/events-csv.js";
import { EventsError } from "../domain/events-error.js";
import { type PublicEvent } from "../domain/events-projection.js";
import {
  capacityAllowed,
  matchRsvp,
  seatsLeft,
  wouldExceedCapacity,
} from "../domain/events-rsvps.js";
import { eventOver, usableZone } from "../domain/announcement-times.js";
import { listPublishedEventsIn } from "./public-reads.js";
import {
  createEventPictures,
  decidePictures,
  loadPictures,
  pictureSet,
  picturesChanged,
  type EventPictureSet,
  type EventPictureFiles,
  type EventPictures,
  type EventPicturesDeps,
  type PictureAftermath,
  type StoredPicture,
} from "./event-pictures.js";
import type { CommunityZoneReader, ItemAnnouncer } from "./item-announcer.js";
import type { EventRsvpPeoplePort } from "./event-rsvp-people.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_MAX = 100_000;
const CATEGORIES_LIST_MAX = 200;
const EVENT_RECENT_LIMIT = 3;
const DEFAULT_TIME_ZONE = "Australia/Sydney";
/** The most events one read makes public copies for. */
const PROMOTE_EVENTS = 3;
const ATTEMPTS = 3;
const NO_PICTURES: PictureAftermath = { dropped: [], used: new Set() };

/**
 * The derived status as SQL, matching `eventStatus`. Reads `app.events` as `e` and the injected
 * clock instant as `t.now`:
 * `from app.events e cross join (select $1::timestamptz as now, $2::date as today) t`.
 */
export const EVENT_STATUS_CASE_SQL = `case
  when e.status = 'draft' then 'draft'
  when e.publish_at is not null and e.publish_at > t.now then 'scheduled'
  else 'published'
end`;

/**
 * The derived lifecycle as SQL, matching `eventLifecycle`. Reads `app.events` as `e` and today's
 * calendar date in the viewer's time zone as `t.today`.
 */
export const EVENT_LIFECYCLE_CASE_SQL = `case
  when e.status = 'draft' or e.start_date is null or e.end_date is null then null
  when e.start_date > t.today then 'upcoming'
  when e.end_date < t.today then 'completed'
  else 'ongoing'
end`;

export interface EventScope {
  readonly orgId: string;
  readonly communityId: string;
  /** Set for a support operator: no link is made to a picture nobody has confirmed. */
  readonly linkConfirmedOnly?: boolean;
}

/** Log fields: opaque ids, outcome and error class only. Never a title, name, email, phone or link. */
export interface EventsLogEvent {
  readonly event: string;
  readonly eventId?: string;
  readonly rsvpId?: string;
  readonly outcome?: string;
  readonly errorClass?: string;
  readonly count?: number;
}

export interface EventsLogger {
  log(event: EventsLogEvent): void;
}

export interface EventsRepositoryDeps {
  readonly sql: Sql;
  readonly people: EventRsvpPeoplePort;
  /** Told of every write that can change whether an event is live. */
  readonly announcer?: ItemAnnouncer;
  /** For the announcer: the community's saved zone. Without it the write's own zone counts. */
  readonly communityZone?: CommunityZoneReader;
  readonly logger?: EventsLogger;
  readonly now?: () => Date;
  readonly rsvpLimit?: number;
  /** Without them a save that names a picture is refused. */
  readonly pictures?: EventPicturesDeps;
}

export interface EventDetail extends EventPictureSet {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly categories: string[];
  readonly tags: string[];
  readonly status: EventStatus;
  readonly lifecycle: EventLifecycle | null;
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
  readonly publishAt: Date | null;
  readonly seatsTaken: number;
  readonly rsvpTotal: number;
  readonly views: number;
  readonly authorUserId: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export type EventListRow = Omit<
  EventDetail,
  | "description"
  | "tags"
  | "postcode"
  | "meetingLink"
  | "requireRsvp"
  | "externalTicketingUrl"
  | "videoUrl"
  | "publishAt"
  | "banner"
  | "gallery"
>;

export interface EventStats {
  readonly total: number;
  readonly upcoming: number;
  readonly draft: number;
  readonly completed: number;
}

export interface EventList {
  readonly events: EventListRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly stats: EventStats;
  readonly categories: string[];
}

/** One row of the Dashboard's recent events. The route turns `authorUserId` into an organiser name. */
export interface EventRecentRow {
  readonly id: string;
  readonly title: string;
  readonly lifecycle: EventLifecycle | null;
  readonly startDate: string | null;
  readonly startTime: string | null;
  readonly locationType: EventLocationType;
  readonly address: string | null;
  readonly city: string | null;
  readonly capacity: number | null;
  readonly authorUserId: string;
}

export interface EventRecentList {
  readonly activeCount: number;
  readonly startingThisMonth: number;
  readonly events: EventRecentRow[];
}

export interface EventFilters {
  readonly timeZone: string;
  readonly search?: string;
  readonly category?: string;
  readonly status?: EventStatus;
  readonly lifecycle?: EventLifecycle;
}

export interface EventListQuery extends EventFilters {
  readonly page?: number;
}

export interface CreateEventInput extends EventInput, EventPicturesInput {
  readonly action: EventAction;
  readonly publishAt?: Date | null;
  readonly timeZone: string;
  /** Passed on to the announcer as it comes. */
  readonly announcement?: unknown;
}

export interface UpdateEventInput extends CreateEventInput {
  readonly id: string;
  /** Who saves. Needed when the repository has an announcer. */
  readonly actorUserId?: string;
  readonly expectedUpdatedAt: Date;
}

export interface EventActor {
  readonly actorUserId: string;
}

export interface EventWriteHooks {
  readonly onCommitting?: (tx: AppTransaction, record: EventDetail) => Promise<void>;
  /** Only for a create or update that newly confirms pictures, in its transaction. */
  readonly onPicturesConfirmed?: (
    tx: AppTransaction,
    eventId: string,
    pictureIds: readonly string[],
  ) => Promise<void>;
  readonly afterRead?: (tx: AppTransaction) => Promise<void>;
}

export interface EventDeleteHooks {
  readonly onCommitting?: (
    tx: AppTransaction,
    deletedId: string,
    pictureIds: readonly string[],
  ) => Promise<void>;
  readonly afterRead?: (tx: AppTransaction) => Promise<void>;
}

export interface DeletedEventHooks {
  readonly onCommitting?: (tx: AppTransaction, id: string) => Promise<void>;
}

export interface RsvpListRow {
  readonly id: string;
  readonly kind: "contact" | "removed";
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
  readonly status: RsvpStatus;
  readonly appliedAt: string;
  /** Who added the RSVP: a staff user, or the visitor on the public route. */
  readonly source: RsvpSource;
}

export type RsvpSource = "staff" | "public" | "member" | "app_guest";

export interface RsvpStats {
  readonly total: number;
  readonly attending: number;
  readonly pending: number;
  readonly maybe: number;
  readonly declined: number;
  readonly seatsLeft: number | null;
}

export interface RsvpList {
  readonly event: EventDetail;
  readonly stats: RsvpStats;
  readonly rsvps: RsvpListRow[];
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
}

export interface RsvpFilters {
  readonly eventId: string;
  readonly status?: RsvpStatus;
  readonly search?: string;
  readonly timeZone: string;
  readonly actorUserId: string;
}

export interface RsvpListQuery extends RsvpFilters {
  readonly page?: number;
}

export interface AddRsvpInput {
  readonly eventId: string;
  readonly personId: string;
  readonly status: RsvpStatus;
  readonly timeZone?: string;
}

export interface RsvpWriteHooks {
  readonly onCommitting?: (tx: AppTransaction, record: RsvpListRow) => Promise<void>;
  readonly afterRead?: (tx: AppTransaction) => Promise<void>;
}

export interface DeleteRsvpInput {
  readonly eventId: string;
  readonly rsvpId: string;
  /** The staff user who removes the RSVP, for the Activity Logs line. */
  readonly actorUserId: string;
}

export interface DeletedRsvp {
  readonly deleted: 1;
  readonly personId: string;
  readonly source: RsvpSource;
}

export interface RsvpDeleteHooks {
  readonly onCommitting?: (tx: AppTransaction, deletedId: string) => Promise<void>;
}

export interface RsvpListHooks {
  readonly onCommitting?: (tx: AppTransaction, result: RsvpList) => Promise<void>;
}

export interface RsvpExportHooks {
  readonly onCommitting?: (tx: AppTransaction, rows: RsvpCsvRow[]) => Promise<void>;
}

interface EventDbRow {
  id: string;
  title: string;
  description: string | null;
  categories: string[];
  tags: string[];
  start_date: string | null;
  start_time: string | null;
  end_date: string | null;
  end_time: string | null;
  location_type: EventLocationType;
  address: string | null;
  city: string | null;
  state: string | null;
  postcode: string | null;
  online_platform: string | null;
  meeting_link: string | null;
  capacity: number | null;
  require_rsvp: boolean;
  external_ticketing_url: string | null;
  video_url: string | null;
  status: EventStoredStatus;
  publish_at: Date | null;
  views: number;
  author_user_id: string;
  created_at: Date;
  updated_at: Date;
}

interface EventRecentDbRow {
  id: string;
  title: string;
  start_date: string | null;
  start_time: string | null;
  end_date: string | null;
  location_type: EventLocationType;
  address: string | null;
  city: string | null;
  capacity: number | null;
  author_user_id: string;
}

interface RsvpDbRow {
  id: string;
  person_id: string;
  status: RsvpStatus;
  source: RsvpSource;
  created_at: Date;
}

interface RsvpCounts {
  readonly seatsTaken: number;
  readonly rsvpTotal: number;
}

function columns(prefix = ""): string {
  return [
    `${prefix}id`,
    `${prefix}title`,
    `${prefix}description`,
    `${prefix}categories`,
    `${prefix}tags`,
    `${prefix}start_date::text as start_date`,
    `to_char(${prefix}start_time, 'HH24:MI') as start_time`,
    `${prefix}end_date::text as end_date`,
    `to_char(${prefix}end_time, 'HH24:MI') as end_time`,
    `${prefix}location_type`,
    `${prefix}address`,
    `${prefix}city`,
    `${prefix}state`,
    `${prefix}postcode`,
    `${prefix}online_platform`,
    `${prefix}meeting_link`,
    `${prefix}capacity`,
    `${prefix}require_rsvp`,
    `${prefix}external_ticketing_url`,
    `${prefix}video_url`,
    `${prefix}status`,
    `${prefix}publish_at`,
    `${prefix}views`,
    `${prefix}author_user_id`,
    `${prefix}created_at`,
    `${prefix}updated_at`,
  ].join(", ");
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

function assertScope(scope: EventScope): void {
  if (!isUuid(scope.orgId) || !isUuid(scope.communityId)) {
    throw new EventsError("invalid_input");
  }
}

function assertId(id: unknown): asserts id is string {
  if (!isUuid(id)) {
    throw new EventsError("invalid_input");
  }
}

function assertZone(timeZone: unknown): asserts timeZone is string {
  if (typeof timeZone !== "string" || !isValidTimeZone(timeZone)) {
    throw new EventsError("invalid_input");
  }
}

function assertVersion(version: unknown): asserts version is Date {
  if (!(version instanceof Date) || Number.isNaN(version.getTime())) {
    throw new EventsError("invalid_input");
  }
}

function inList<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function parsePage(page: number | undefined): number {
  if (page === undefined) {
    return 1;
  }
  if (!Number.isInteger(page) || page < 1 || page > PAGE_MAX) {
    throw new EventsError("invalid_input");
  }
  return page;
}

function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, "\\$&")}%`;
}

function validateWritePayload(input: CreateEventInput): {
  readonly normalized: NormalizedEvent;
  readonly action: EventAction;
  readonly publishAt: Date | null;
} {
  assertZone(input.timeZone);
  if (!inList(EVENT_ACTIONS, input.action)) {
    throw new EventsError("invalid_input");
  }
  const publishAt = input.publishAt ?? null;
  if (publishAt !== null && (!(publishAt instanceof Date) || Number.isNaN(publishAt.getTime()))) {
    throw new EventsError("invalid_input");
  }
  const normalized = input.action === "publish" ? validatePublish(input) : validateDraft(input);
  return { normalized, action: input.action, publishAt };
}

function toNormalized(row: EventDbRow): NormalizedEvent {
  return {
    title: row.title,
    description: row.description,
    categories: [...row.categories],
    tags: [...row.tags],
    startDate: row.start_date,
    startTime: row.start_time,
    endDate: row.end_date,
    endTime: row.end_time,
    locationType: row.location_type,
    address: row.address,
    city: row.city,
    state: row.state,
    postcode: row.postcode,
    onlinePlatform: row.online_platform,
    meetingLink: row.meeting_link,
    capacity: row.capacity,
    requireRsvp: row.require_rsvp,
    externalTicketingUrl: row.external_ticketing_url,
    videoUrl: row.video_url,
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

function isEventUnchanged(
  existing: EventDbRow,
  next: NormalizedEvent,
  decision: EventPublishDecision,
): boolean {
  return (
    existing.title === next.title &&
    existing.description === next.description &&
    arraysEqual(existing.categories, next.categories) &&
    arraysEqual(existing.tags, next.tags) &&
    existing.start_date === next.startDate &&
    existing.start_time === next.startTime &&
    existing.end_date === next.endDate &&
    existing.end_time === next.endTime &&
    existing.location_type === next.locationType &&
    existing.address === next.address &&
    existing.city === next.city &&
    existing.state === next.state &&
    existing.postcode === next.postcode &&
    existing.online_platform === next.onlinePlatform &&
    existing.meeting_link === next.meetingLink &&
    existing.capacity === next.capacity &&
    existing.require_rsvp === next.requireRsvp &&
    existing.external_ticketing_url === next.externalTicketingUrl &&
    existing.video_url === next.videoUrl &&
    existing.status === decision.status &&
    (existing.publish_at?.getTime() ?? null) === (decision.publishAt?.getTime() ?? null)
  );
}

function deriveState(row: EventDbRow, at: Date, today: string) {
  const status = eventStatus({ status: row.status, publishAt: row.publish_at }, at);
  const lifecycle = eventLifecycle(
    { startDate: row.start_date, endDate: row.end_date },
    status,
    today,
  );
  return { status, lifecycle };
}

function toDetail(
  row: EventDbRow,
  at: Date,
  today: string,
  counts: RsvpCounts,
  pictures: readonly StoredPicture[] = [],
): EventDetail {
  const { status, lifecycle } = deriveState(row, at, today);
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    categories: [...row.categories],
    tags: [...row.tags],
    status,
    lifecycle,
    startDate: row.start_date,
    startTime: row.start_time,
    endDate: row.end_date,
    endTime: row.end_time,
    locationType: row.location_type,
    address: row.address,
    city: row.city,
    state: row.state,
    postcode: row.postcode,
    onlinePlatform: row.online_platform,
    meetingLink: row.meeting_link,
    capacity: row.capacity,
    requireRsvp: row.require_rsvp,
    externalTicketingUrl: row.external_ticketing_url,
    videoUrl: row.video_url,
    publishAt: row.publish_at,
    seatsTaken: counts.seatsTaken,
    rsvpTotal: counts.rsvpTotal,
    views: row.views,
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...pictureSet(pictures),
  };
}

/** Whether visitors can see the event at `at`: published, and its time has come. */
function isPublic(status: EventStoredStatus, publishAt: Date | null, at: Date): boolean {
  return status === "published" && publishAt !== null && publishAt <= at;
}

function namesPictures(input: EventPicturesInput): boolean {
  return (input.banner !== undefined && input.banner !== null) || (input.gallery?.length ?? 0) > 0;
}

/** The first day of this month and of the next, from a Sydney date string. */
function monthBounds(today: string): { start: string; next: string } {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return {
    start: `${today.slice(0, 7)}-01`,
    next: `${nextYear}-${String(nextMonth).padStart(2, "0")}-01`,
  };
}

function toRecentRow(row: EventRecentDbRow, today: string): EventRecentRow {
  return {
    id: row.id,
    title: row.title,
    lifecycle: eventLifecycle(
      { startDate: row.start_date, endDate: row.end_date },
      "published",
      today,
    ),
    startDate: row.start_date,
    startTime: row.start_time,
    locationType: row.location_type,
    address: row.address,
    city: row.city,
    capacity: row.capacity,
    authorUserId: row.author_user_id,
  };
}

function toListRow(row: EventDbRow, at: Date, today: string, counts: RsvpCounts): EventListRow {
  const { status, lifecycle } = deriveState(row, at, today);
  return {
    id: row.id,
    title: row.title,
    categories: [...row.categories],
    status,
    lifecycle,
    startDate: row.start_date,
    startTime: row.start_time,
    endDate: row.end_date,
    endTime: row.end_time,
    locationType: row.location_type,
    address: row.address,
    city: row.city,
    state: row.state,
    onlinePlatform: row.online_platform,
    capacity: row.capacity,
    seatsTaken: counts.seatsTaken,
    rsvpTotal: counts.rsvpTotal,
    views: row.views,
    authorUserId: row.author_user_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ParsedEventFilters {
  readonly timeZone: string;
  readonly search: string | undefined;
  readonly titlePattern: string;
  readonly category: string | undefined;
  readonly status: EventStatus | undefined;
  readonly lifecycle: EventLifecycle | undefined;
}

function parseEventFilters(query: EventFilters): ParsedEventFilters {
  assertZone(query.timeZone);
  if (query.search !== undefined && typeof query.search !== "string") {
    throw new EventsError("invalid_input");
  }
  if (query.category !== undefined && typeof query.category !== "string") {
    throw new EventsError("invalid_input");
  }
  if (query.status !== undefined && !inList(EVENT_STATUSES, query.status)) {
    throw new EventsError("invalid_input");
  }
  if (query.lifecycle !== undefined && !inList(EVENT_LIFECYCLES, query.lifecycle)) {
    throw new EventsError("invalid_input");
  }
  const searchTrimmed = query.search?.trim();
  const search =
    searchTrimmed === undefined || searchTrimmed.length === 0 ? undefined : searchTrimmed;
  const catTrimmed = query.category?.trim();
  const category = catTrimmed === undefined || catTrimmed.length === 0 ? undefined : catTrimmed;
  return {
    timeZone: query.timeZone,
    search,
    titlePattern: likePattern(search ?? ""),
    category,
    status: query.status,
    lifecycle: query.lifecycle,
  };
}

function eventFilterSql(tx: AppTransaction, f: ParsedEventFilters) {
  return tx`
    ${f.search === undefined ? tx`` : tx`and e.title ilike ${f.titlePattern} escape '\\'`}
    ${f.category === undefined ? tx`` : tx`and ${f.category} = any(e.categories)`}
    ${f.status === undefined ? tx`` : tx`and ${tx.unsafe(EVENT_STATUS_CASE_SQL)} = ${f.status}`}
    ${f.lifecycle === undefined ? tx`` : tx`and ${tx.unsafe(EVENT_LIFECYCLE_CASE_SQL)} = ${f.lifecycle}`}
  `;
}

interface ParsedRsvpFilters {
  readonly eventId: string;
  readonly status: RsvpStatus | undefined;
  readonly search: string | undefined;
  readonly timeZone: string;
  readonly actorUserId: string;
}

function parseRsvpFilters(query: RsvpFilters): ParsedRsvpFilters {
  assertId(query.eventId);
  assertZone(query.timeZone);
  assertId(query.actorUserId);
  if (query.status !== undefined && !inList(RSVP_STATUSES, query.status)) {
    throw new EventsError("invalid_input");
  }
  if (query.search !== undefined && typeof query.search !== "string") {
    throw new EventsError("invalid_input");
  }
  const trimmed = query.search?.trim();
  const search = trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
  return {
    eventId: query.eventId,
    status: query.status,
    search,
    timeZone: query.timeZone,
    actorUserId: query.actorUserId,
  };
}

async function selectEventById(
  tx: AppTransaction,
  scope: EventScope,
  id: string,
  lock: boolean,
): Promise<EventDbRow | null> {
  const rows = lock
    ? await tx<EventDbRow[]>`
        select ${tx.unsafe(columns())}
        from app.events
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
        for update
      `
    : await tx<EventDbRow[]>`
        select ${tx.unsafe(columns())}
        from app.events
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and id = ${id}::uuid
      `;
  return rows[0] ?? null;
}

async function selectRsvpCountsForEvents(
  tx: AppTransaction,
  scope: EventScope,
  eventIds: readonly string[],
): Promise<Map<string, RsvpCounts>> {
  const map = new Map<string, RsvpCounts>();
  if (eventIds.length === 0) {
    return map;
  }
  const rows = await tx<{ event_id: string; seats_taken: number; rsvp_total: number }[]>`
    select
      event_id,
      (count(*) filter (where status <> 'declined'))::int as seats_taken,
      count(*)::int as rsvp_total
    from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = any(${[...eventIds]}::uuid[])
    group by event_id
  `;
  for (const row of rows) {
    map.set(row.event_id, {
      seatsTaken: row.seats_taken,
      rsvpTotal: row.rsvp_total,
    });
  }
  return map;
}

interface NewEventRow {
  readonly id: string;
  readonly event: NormalizedEvent;
  readonly status: EventStoredStatus;
  readonly publishAt: Date | null;
  readonly authorUserId: string;
  readonly at: Date;
}

async function insertEventRow(
  tx: AppTransaction,
  scope: EventScope,
  row: NewEventRow,
): Promise<EventDbRow> {
  const { event } = row;
  const rows = await tx<EventDbRow[]>`
    insert into app.events (
      org_id, community_id, id, title, description, categories, tags,
      start_date, start_time, end_date, end_time, location_type,
      address, city, state, postcode, online_platform, meeting_link,
      capacity, require_rsvp, external_ticketing_url, video_url,
      status, publish_at, views, author_user_id, created_at, updated_at
    ) values (
      ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${row.id}::uuid,
      ${event.title}, ${event.description},
      ${[...event.categories]}::text[], ${[...event.tags]}::text[],
      ${event.startDate}::date, ${event.startTime}::time,
      ${event.endDate}::date, ${event.endTime}::time,
      ${event.locationType}, ${event.address}, ${event.city}, ${event.state}, ${event.postcode},
      ${event.onlinePlatform}, ${event.meetingLink}, ${event.capacity}, ${event.requireRsvp},
      ${event.externalTicketingUrl}, ${event.videoUrl},
      ${row.status}, ${row.publishAt}, 0,
      ${row.authorUserId}::uuid, ${row.at}, ${row.at}
    )
    returning ${tx.unsafe(columns())}
  `;
  const inserted = rows[0];
  if (inserted === undefined) {
    throw new EventsError("not_found");
  }
  return inserted;
}

async function readEventRsvpStats(
  tx: AppTransaction,
  scope: EventScope,
  eventId: string,
  capacity: number | null,
): Promise<{ readonly stats: RsvpStats; readonly seatsTaken: number }> {
  const rows = await tx<
    {
      total: number;
      attending: number;
      pending: number;
      maybe: number;
      declined: number;
    }[]
  >`
    select
      count(*)::int as total,
      (count(*) filter (where status = 'attending'))::int as attending,
      (count(*) filter (where status = 'pending'))::int as pending,
      (count(*) filter (where status = 'maybe'))::int as maybe,
      (count(*) filter (where status = 'declined'))::int as declined
    from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = ${eventId}::uuid
  `;
  const counts = rows[0] ?? { total: 0, attending: 0, pending: 0, maybe: 0, declined: 0 };
  const taken = counts.total - counts.declined;
  return {
    seatsTaken: taken,
    stats: {
      total: counts.total,
      attending: counts.attending,
      pending: counts.pending,
      maybe: counts.maybe,
      declined: counts.declined,
      seatsLeft: seatsLeft(capacity, taken),
    },
  };
}

async function hydrateRsvps(
  tx: AppTransaction,
  people: EventRsvpPeoplePort,
  rows: readonly RsvpDbRow[],
  actorUserId: string,
  timeZone: string,
): Promise<RsvpListRow[]> {
  if (rows.length === 0) {
    return [];
  }
  const personIds = [...new Set(rows.map((r) => r.person_id))];
  const contacts = await people.adultContacts(tx, {
    personIds,
    actorUserId,
    withDetails: true,
  });
  return rows.map((row): RsvpListRow => {
    const contact = contacts.get(row.person_id);
    const appliedAt = dateInZone(row.created_at, timeZone);
    if (contact === undefined) {
      return {
        id: row.id,
        kind: "removed",
        name: null,
        email: null,
        phone: null,
        status: row.status,
        appliedAt,
        source: row.source,
      };
    }
    return {
      id: row.id,
      kind: "contact",
      name: contact.name,
      email: contact.email,
      phone: contact.phone,
      status: row.status,
      appliedAt,
      source: row.source,
    };
  });
}

async function findRsvpId(
  tx: AppTransaction,
  scope: EventScope,
  eventId: string,
  personId: string,
): Promise<string | null> {
  const rows = await tx<{ id: string }[]>`
    select id
    from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = ${eventId}::uuid
      and person_id = ${personId}::uuid
  `;
  return rows[0]?.id ?? null;
}

interface NewRsvpRow {
  readonly id: string;
  readonly eventId: string;
  readonly personId: string;
  readonly status: RsvpStatus;
  readonly source: RsvpSource;
  /** Null exactly when `source` is not "staff" (the pair CHECK on the table). */
  readonly addedByUserId: string | null;
  readonly at: Date;
}

/** The unique key is the backstop against a duplicate: no returned id means the row exists. */
async function insertRsvpRow(
  tx: AppTransaction,
  scope: EventScope,
  row: NewRsvpRow,
): Promise<string | null> {
  const inserted = await tx<{ id: string }[]>`
    insert into app.event_rsvps (
      org_id, community_id, id, event_id, person_id, status, source, added_by_user_id, created_at
    ) values (
      ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${row.id}::uuid,
      ${row.eventId}::uuid, ${row.personId}::uuid, ${row.status}, ${row.source},
      ${row.addedByUserId}::uuid, ${row.at}
    )
    on conflict (org_id, event_id, person_id) do nothing
    returning id
  `;
  return inserted[0]?.id ?? null;
}

/** An event that is open for a public RSVP, with what the write and the enquiry need. */
export interface OpenEvent {
  readonly id: string;
  readonly title: string;
  readonly startDate: string;
  readonly startTime: string | null;
  readonly endDate: string;
  readonly endTime: string | null;
  readonly capacity: number | null;
}

export interface ReadOpenEventInput {
  readonly eventId: string;
  readonly now: Date;
  readonly timeZone: string;
  /** True in the write transaction: it takes the event row lock. */
  readonly forUpdate: boolean;
}

/**
 * Reads one event by organisation, community and id, and returns it only when it is open for an
 * RSVP: published, `publish_at` reached, with dates, not ended in `timeZone`, and `require_rsvp`
 * on. Anything else answers null, so the caller gives one uniform answer.
 */
export async function readOpenEventIn(
  tx: AppTransaction,
  scope: EventScope,
  input: ReadOpenEventInput,
): Promise<OpenEvent | null> {
  assertScope(scope);
  assertId(input.eventId);
  assertZone(input.timeZone);
  const row = await selectEventById(tx, scope, input.eventId, input.forUpdate);
  if (row === null || row.status !== "published") {
    return null;
  }
  if (row.publish_at === null || row.publish_at.getTime() > input.now.getTime()) {
    return null;
  }
  if (!row.require_rsvp) {
    return null;
  }
  if (row.start_date === null || row.end_date === null) {
    return null;
  }
  const status = eventStatus({ status: row.status, publishAt: row.publish_at }, input.now);
  const lifecycle = eventLifecycle(
    { startDate: row.start_date, endDate: row.end_date },
    status,
    todayInZone(input.now, input.timeZone),
  );
  if (lifecycle === null || lifecycle === "completed") {
    return null;
  }
  return {
    id: row.id,
    title: row.title,
    startDate: row.start_date,
    startTime: row.start_time,
    endDate: row.end_date,
    endTime: row.end_time,
    capacity: row.capacity,
  };
}

/** The contact the public add should RSVP, decided by the caller inside the same transaction. */
export type PublicRsvpContact =
  { readonly kind: "person"; readonly personId: string } | { readonly kind: "none" };

export interface AddPublicRsvpInput {
  /** Read with `forUpdate: true` in this transaction, so the lock is held. */
  readonly event: OpenEvent;
  /** Who the RSVP came from: the website, a signed-in member of the app, or a guest in the app. */
  readonly source: "public" | "member" | "app_guest";
  readonly status: RsvpStatus;
  readonly rsvpLimit: number;
  readonly now: Date;
  readonly people: EventRsvpPeoplePort;
  readonly contact: (tx: AppTransaction) => Promise<PublicRsvpContact>;
  /** Test hook: runs between the duplicate check and the insert. */
  readonly afterDuplicateCheck?: (tx: AppTransaction) => Promise<void>;
}

export type AddPublicRsvpResult =
  | { readonly kind: "full" }
  | { readonly kind: "none" }
  | { readonly kind: "repeat" }
  | { readonly kind: "added"; readonly rsvpId: string; readonly personId: string };

/**
 * Whether the event has room for one more RSVP of this status: under the RSVP limit and, for a
 * status that takes a seat, under capacity. A declined status takes no seat. It reads the counts
 * only, so every public caller (a child's enquiry and a visitor with no link included) can ask it
 * before anything personal is looked at. Like `addPublicRsvpIn`, it needs `event` read with
 * `forUpdate: true` in this transaction, or the counts can be stale.
 */
export async function publicRsvpHasRoomIn(
  tx: AppTransaction,
  scope: EventScope,
  input: {
    readonly event: OpenEvent;
    readonly status: RsvpStatus;
    readonly rsvpLimit: number;
  },
): Promise<boolean> {
  assertScope(scope);
  if (!inList(RSVP_STATUSES, input.status)) {
    throw new EventsError("invalid_input");
  }
  const { event } = input;
  const { stats, seatsTaken } = await readEventRsvpStats(tx, scope, event.id, event.capacity);
  return !(
    stats.total >= input.rsvpLimit || wouldExceedCapacity(event.capacity, seatsTaken, input.status)
  );
}

/**
 * The public add, in the public order: capacity and the RSVP limit, then the contact callback,
 * then the duplicate check, then the insert (`source` as given, no adding user). The staff add
 * answers a duplicate before capacity; this one does not, so a full event answers every visitor
 * the same. A declined status takes no seat. Only one writer holds the event lock at a time.
 *
 * The caller's duties:
 * - `event` must come from `readOpenEventIn` with `forUpdate: true` in this same transaction. An
 *   event read without the lock can be stale (capacity lowered since) and is not checked here.
 * - Whatever the `contact` callback writes (a created contact, an enquiry) is not undone here on
 *   `repeat` or `none`: the caller rolls it back (a savepoint) or never writes before the result.
 * - The person the callback returns is checked here, by id only through the people port (no
 *   decryption, so a signed-out request can run it): a visible adult of this organisation and
 *   community, else `not_found` is thrown and nothing is written. A hidden contact and a minor
 *   are refused.
 */
export async function addPublicRsvpIn(
  tx: AppTransaction,
  scope: EventScope,
  input: AddPublicRsvpInput,
): Promise<AddPublicRsvpResult> {
  assertScope(scope);
  if (!inList(RSVP_STATUSES, input.status)) {
    throw new EventsError("invalid_input");
  }
  const { event } = input;
  if (
    !(await publicRsvpHasRoomIn(tx, scope, {
      event,
      status: input.status,
      rsvpLimit: input.rsvpLimit,
    }))
  ) {
    return { kind: "full" };
  }
  const contact = await input.contact(tx);
  if (contact.kind === "none") {
    return { kind: "none" };
  }
  assertId(contact.personId);
  const personId = contact.personId.toLowerCase();
  if (!(await input.people.isVisibleAdult(tx, personId))) {
    throw new EventsError("not_found");
  }
  if ((await findRsvpId(tx, scope, event.id, personId)) !== null) {
    return { kind: "repeat" };
  }
  await input.afterDuplicateCheck?.(tx);
  const rsvpId = newId();
  const insertedId = await insertRsvpRow(tx, scope, {
    id: rsvpId,
    eventId: event.id,
    personId,
    status: input.status,
    source: input.source,
    addedByUserId: null,
    at: input.now,
  });
  if (insertedId === null) {
    return { kind: "repeat" };
  }
  await input.people.recordRsvpActivity(tx, {
    personId,
    eventId: event.id,
    action: "added",
    source: input.source,
    actorUserId: null,
    now: input.now,
  });
  return { kind: "added", rsvpId: insertedId, personId };
}

export interface SetMemberRsvpInput {
  /** Read with `forUpdate: true` in this transaction, so the lock is held. */
  readonly event: OpenEvent;
  /** The signed-in member's own contact, from the member session. */
  readonly personId: string;
  readonly status: RsvpStatus;
  readonly rsvpLimit: number;
  readonly now: Date;
  readonly people: EventRsvpPeoplePort;
  /** Returns the member's own `personId`; used when the member has no RSVP yet. */
  readonly contact: (tx: AppTransaction) => Promise<PublicRsvpContact>;
}

export type SetMemberRsvpResult =
  | { readonly kind: "added"; readonly rsvpId: string }
  | { readonly kind: "changed" }
  | { readonly kind: "unchanged" }
  | { readonly kind: "full" };

/**
 * Sets a signed-in member's RSVP status for an open event.
 * - No RSVP yet: it is added through `addPublicRsvpIn` with source `member` (the RSVP limit and
 *   capacity apply).
 * - An RSVP in the same status: nothing is written.
 * - Declined to a seat-taking status: capacity only (the limit counts rows, and a change adds none).
 * - Any other move: only `status` changes. The source and adding user never change.
 * A change writes a `changed` Activity Logs line with source `member`. The caller holds the event
 * row lock (`event` read with `forUpdate: true` in this transaction), which serialises every
 * writer that adds a row or takes a seat.
 */
export async function setMemberRsvpStatusIn(
  tx: AppTransaction,
  scope: EventScope,
  input: SetMemberRsvpInput,
): Promise<SetMemberRsvpResult> {
  assertScope(scope);
  if (!inList(RSVP_STATUSES, input.status)) {
    throw new EventsError("invalid_input");
  }
  assertId(input.personId);
  const personId = input.personId.toLowerCase();
  const { event } = input;
  const rows = await tx<{ id: string; status: RsvpStatus }[]>`
    select id, status
    from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = ${event.id}::uuid
      and person_id = ${personId}::uuid
  `;
  const existing = rows[0];
  if (existing === undefined) {
    const added = await addPublicRsvpIn(tx, scope, {
      event,
      source: "member",
      status: input.status,
      rsvpLimit: input.rsvpLimit,
      now: input.now,
      people: input.people,
      contact: input.contact,
    });
    switch (added.kind) {
      case "added":
        return { kind: "added", rsvpId: added.rsvpId };
      case "full":
        return { kind: "full" };
      default:
        // `repeat` cannot happen under the event lock; `none` cannot happen with a person.
        return { kind: "unchanged" };
    }
  }
  if (existing.status === input.status) {
    return { kind: "unchanged" };
  }
  if (!(await input.people.isVisibleAdult(tx, personId))) {
    throw new EventsError("not_found");
  }
  if (existing.status === "declined") {
    const { seatsTaken } = await readEventRsvpStats(tx, scope, event.id, event.capacity);
    if (wouldExceedCapacity(event.capacity, seatsTaken, input.status)) {
      return { kind: "full" };
    }
  }
  await tx`
    update app.event_rsvps
    set status = ${input.status}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${existing.id}::uuid
  `;
  await input.people.recordRsvpActivity(tx, {
    personId,
    eventId: event.id,
    action: "changed",
    source: "member",
    actorUserId: null,
    now: input.now,
  });
  return { kind: "changed" };
}

export interface MemberRsvpListRow {
  readonly id: string;
  readonly eventId: string;
  readonly eventTitle: string;
  readonly status: RsvpStatus;
  readonly createdAt: Date;
}

/**
 * The member's own RSVPs to published events (`publish_at` reached), newest first. Only rows of
 * `personId` are read, so no other person's RSVP (a minor's included) can appear.
 */
export async function listMemberRsvpsIn(
  tx: AppTransaction,
  scope: EventScope,
  input: { readonly personId: string; readonly now: Date; readonly limit: number },
): Promise<MemberRsvpListRow[]> {
  assertScope(scope);
  assertId(input.personId);
  const rows = await tx<
    { id: string; event_id: string; title: string; status: RsvpStatus; created_at: Date }[]
  >`
    select r.id, r.event_id, e.title, r.status, r.created_at
    from app.event_rsvps r
    join app.events e
      on e.org_id = r.org_id and e.community_id = r.community_id and e.id = r.event_id
    where r.org_id = ${scope.orgId}::uuid
      and r.community_id = ${scope.communityId}::uuid
      and r.person_id = ${input.personId}::uuid
      and e.status = 'published'
      and e.publish_at <= ${input.now}
    order by r.created_at desc, r.id desc
    limit ${input.limit}
  `;
  return rows.map((row) => ({
    id: row.id,
    eventId: row.event_id,
    eventTitle: row.title,
    status: row.status,
    createdAt: row.created_at,
  }));
}

/** The member's own RSVP to one event (any event state), or null. */
export async function readMemberRsvpIn(
  tx: AppTransaction,
  scope: EventScope,
  input: { readonly personId: string; readonly eventId: string },
): Promise<{ readonly id: string; readonly status: RsvpStatus } | null> {
  assertScope(scope);
  assertId(input.personId);
  assertId(input.eventId);
  const rows = await tx<{ id: string; status: RsvpStatus }[]>`
    select id, status
    from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = ${input.eventId}::uuid
      and person_id = ${input.personId}::uuid
  `;
  return rows[0] ?? null;
}

/**
 * The event's id when it is published and `publish_at` has been reached, else null. Its dates and
 * `require_rsvp` do not matter, so an ended event still answers.
 */
export async function readPublishedEventIn(
  tx: AppTransaction,
  scope: EventScope,
  input: { readonly eventId: string; readonly now: Date },
): Promise<string | null> {
  assertScope(scope);
  assertId(input.eventId);
  const rows = await tx<{ id: string }[]>`
    select id
    from app.events
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${input.eventId}::uuid
      and status = 'published'
      and publish_at <= ${input.now}
  `;
  return rows[0]?.id ?? null;
}

/**
 * Titles for the Activity Logs join, by organisation, community and id. An id outside the scope,
 * or one that no longer exists, is absent from the map.
 */
export async function readEventTitlesIn(
  tx: AppTransaction,
  scope: EventScope,
  eventIds: readonly string[],
): Promise<Map<string, string>> {
  assertScope(scope);
  const titles = new Map<string, string>();
  const ids = [...new Set(eventIds.filter(isUuid).map((id) => id.toLowerCase()))];
  if (ids.length === 0) {
    return titles;
  }
  const rows = await tx<{ id: string; title: string }[]>`
    select id, title
    from app.events
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = any(${ids}::uuid[])
  `;
  for (const row of rows) {
    titles.set(row.id, row.title);
  }
  return titles;
}

/** The columns that decide whether an event is live, and whether it is over. */
type LiveColumns = Pick<
  EventDbRow,
  "status" | "publish_at" | "start_date" | "end_date" | "end_time"
>;

/** The live, unfinished events with a confirmed picture and no public copy of it, soonest first. */
export async function dueForPictures(
  tx: AppTransaction,
  scope: EventScope,
  at: Date,
  today: string,
): Promise<string[]> {
  const rows = await tx<{ id: string }[]>`
    select e.id
    from app.events e
    where e.org_id = ${scope.orgId}::uuid
      and e.community_id = ${scope.communityId}::uuid
      and e.status = 'published'
      and e.publish_at <= ${at}::timestamptz
      and e.end_date >= ${today}::date
      and exists (
        select 1 from app.event_pictures p
        where p.org_id = e.org_id and p.community_id = e.community_id and p.event_id = e.id
          and p.public_object_key is null
      )
      and not exists (
        select 1 from app.event_pictures p
        where p.org_id = e.org_id and p.community_id = e.community_id and p.event_id = e.id
          and p.no_children_confirmed_at is null
      )
    order by e.start_date, e.start_time nulls last, e.id
    limit ${PROMOTE_EVENTS}
  `;
  return rows.map((row) => row.id);
}

/** When the event is or was published; null for a draft. */
function liveAtOf(row: LiveColumns): Date | null {
  return row.status === "published" ? row.publish_at : null;
}

async function reportConfirmed(
  tx: AppTransaction,
  hooks: EventWriteHooks | undefined,
  eventId: string,
  before: readonly StoredPicture[],
  after: readonly StoredPicture[],
): Promise<void> {
  const already = new Set(before.filter((p) => p.confirmedAt !== null).map((p) => p.id));
  const ids = after.filter((p) => p.confirmedAt !== null && !already.has(p.id)).map((p) => p.id);
  if (ids.length > 0) {
    await hooks?.onPicturesConfirmed?.(tx, eventId, ids);
  }
}

const PURGED = "engagement.event.purged";

/**
 * Removes a deleted event for good, with its RSVPs, pictures and files. Delete now and the timer
 * both end here. Without `pictures` the caller takes only an event that has none.
 */
async function removeEventIn(
  tx: AppTransaction,
  pictures: EventPictures | undefined,
  scope: EventScope,
  id: string,
): Promise<{ aftermath: PictureAftermath; fileIds: string[] }> {
  let aftermath = NO_PICTURES;
  let fileIds: string[] = [];
  if (pictures !== undefined) {
    const current = await loadPictures(tx, scope, [id]);
    const change = { eventId: id, current, next: [], live: false, copies: new Map() };
    ({ aftermath } = await pictures.write(tx, scope, change));
    fileIds = current.map((picture) => picture.fileId);
  }
  await tx`
    delete from app.event_rsvps
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and event_id = ${id}::uuid
  `;
  await tx`
    delete from app.events
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
  `;
  return { aftermath, fileIds };
}

/**
 * The hourly timer's part (ADR 0056): removes at most `limit` events that have been in the Deleted
 * list for 720 hours, oldest first, with their RSVPs, pictures and files, and audits their ids.
 * Rows another transaction holds are passed over. Without a files service one with a picture waits.
 */
export async function purgeDeletedEvents(
  sql: Sql,
  files: EventPictureFiles | undefined,
  scope: EventScope,
  limit: number,
): Promise<{ ids: string[]; fileIds: string[] }> {
  // No address is given out here, so there is no public base to name.
  const pictures =
    files === undefined
      ? undefined
      : createEventPictures(sql, { files, publicBaseUrl: "" }, () => {});
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const due = await tx<{ id: string }[]>`
      select id::text as id from app.events
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and ${pastRestoring(tx)}
        ${
          files === undefined
            ? tx`and not exists (
                select 1 from app.event_pictures p
                where p.org_id = events.org_id and p.community_id = events.community_id
                  and p.event_id = events.id
              )`
            : tx``
        }
      order by deleted_at, id
      limit ${limit}
      for update skip locked
    `;
    const ids = due.map((row) => row.id);
    const fileIds: string[] = [];
    for (const id of ids) {
      fileIds.push(...(await removeEventIn(tx, pictures, scope, id)).fileIds);
    }
    if (ids.length > 0) {
      await appendAuditEvent(tx, {
        actorKind: "system",
        actorId: null,
        action: PURGED,
        purpose: PURGED,
        targetIds: ids,
      });
    }
    return { ids, fileIds };
  });
}

export function createEventsRepository(deps: EventsRepositoryDeps) {
  const { sql, people } = deps;
  const now = deps.now ?? (() => new Date());
  const rsvpLimit = deps.rsvpLimit ?? RSVP_LIMIT;

  function log(event: EventsLogEvent): void {
    try {
      deps.logger?.log(event);
    } catch {
      // Logging never breaks an event operation.
    }
  }

  async function run<T>(
    event: string,
    ids: { eventId?: unknown; rsvpId?: unknown },
    kind: "read" | "write",
    work: () => Promise<T>,
  ): Promise<T> {
    const safeIds: { eventId?: string; rsvpId?: string } = {};
    if (isUuid(ids.eventId)) {
      safeIds.eventId = ids.eventId;
    }
    if (isUuid(ids.rsvpId)) {
      safeIds.rsvpId = ids.rsvpId;
    }
    try {
      const result = await work();
      if (kind === "write") {
        log({ event, ...safeIds, outcome: "ok" });
      }
      return result;
    } catch (error) {
      log({
        event,
        ...safeIds,
        outcome: error instanceof EventsError ? "refused" : "error",
        errorClass: errorClass(error),
      });
      throw error;
    }
  }

  const pictures =
    deps.pictures === undefined ? undefined : createEventPictures(sql, deps.pictures, log);

  function needPictures(input: EventPicturesInput): void {
    if (pictures === undefined && namesPictures(input)) {
      throw new EventsError("pictures_failed");
    }
  }

  async function linked(scope: EventScope, record: EventDetail): Promise<EventDetail> {
    return pictures === undefined
      ? record
      : { ...record, ...(await pictures.linked(scope, record.id, record)) };
  }

  /** A unique violation on the file means another save attached it first. */
  function mapWriteError(error: unknown): unknown {
    const found = error as { code?: unknown; constraint_name?: unknown } | null;
    return found?.code === "23505" && found.constraint_name === "event_pictures_file_id_unique"
      ? new EventsError("picture_invalid", "gallery")
      : error;
  }

  /** Staff writes name their actor to the announcer: it has no write without one. */
  function actorOf(actorUserId: string | undefined): string | null {
    if (deps.announcer === undefined) {
      return actorUserId ?? null;
    }
    assertId(actorUserId);
    return actorUserId;
  }

  /**
   * Tells the announcer, inside the write's transaction. `before` is the locked row, or null for a
   * new event; `after` is null for a deleted one.
   */
  async function announce(
    tx: AppTransaction,
    scope: EventScope,
    change: {
      readonly id: string;
      readonly before: LiveColumns | null;
      readonly after: LiveColumns | null;
      readonly actorUserId: string | null;
      readonly request: unknown;
      readonly timeZone: string | undefined;
      readonly now: Date;
    },
  ): Promise<void> {
    if (deps.announcer === undefined) {
      return;
    }
    const zone = usableZone(
      deps.communityZone === undefined ? change.timeZone : await deps.communityZone(tx, scope),
    );
    const { before, after } = change;
    const wasAt = before === null ? null : liveAtOf(before);
    await deps.announcer.changed(tx, scope, {
      type: "event",
      id: change.id,
      wasLive: wasAt !== null && wasAt <= change.now,
      liveAt: after === null ? null : liveAtOf(after),
      wasDueAt: null,
      over:
        after !== null &&
        eventOver(
          { startDate: after.start_date, endDate: after.end_date, endTime: after.end_time },
          change.now,
          zone,
        ),
      actorUserId: change.actorUserId,
      request: change.request,
      now: change.now,
    });
  }

  function list(scope: EventScope, query: EventListQuery): Promise<EventList> {
    return run("events.list", {}, "read", async () => {
      assertScope(scope);
      const f = parseEventFilters(query);
      const page = parsePage(query.page);
      const at = now();
      const today = todayInZone(at, f.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const counted = await tx<{ total: number }[]>`
          select count(*)::int as total
          from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
          where e.org_id = ${scope.orgId}::uuid
            and e.community_id = ${scope.communityId}::uuid
            ${eventFilterSql(tx, f)}
        `;
        const rows = await tx<EventDbRow[]>`
          select ${tx.unsafe(columns("e."))}
          from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
          where e.org_id = ${scope.orgId}::uuid
            and e.community_id = ${scope.communityId}::uuid
            ${eventFilterSql(tx, f)}
          order by e.start_date desc nulls first, e.start_time desc nulls last, e.created_at desc, e.id desc
          limit ${EVENT_PAGE_SIZE} offset ${(page - 1) * EVENT_PAGE_SIZE}
        `;
        const statsRows = await tx<
          {
            total: number;
            upcoming: number;
            draft: number;
            completed: number;
          }[]
        >`
          select
            count(*)::int as total,
            (count(*) filter (where ${tx.unsafe(EVENT_LIFECYCLE_CASE_SQL)} = 'upcoming'))::int as upcoming,
            (count(*) filter (where e.status = 'draft'))::int as draft,
            (count(*) filter (where ${tx.unsafe(EVENT_LIFECYCLE_CASE_SQL)} = 'completed'))::int as completed
          from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
          where e.org_id = ${scope.orgId}::uuid
            and e.community_id = ${scope.communityId}::uuid
        `;
        const categoryRows = await tx<{ cat: string }[]>`
          select distinct cat
          from app.events, unnest(categories) as cat
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
          order by cat asc
          limit ${CATEGORIES_LIST_MAX}
        `;
        const countsByEvent = await selectRsvpCountsForEvents(
          tx,
          scope,
          rows.map((r) => r.id),
        );
        const stats = statsRows[0];
        return {
          events: rows.map((row) =>
            toListRow(row, at, today, countsByEvent.get(row.id) ?? { seatsTaken: 0, rsvpTotal: 0 }),
          ),
          page,
          pageSize: EVENT_PAGE_SIZE,
          total: counted[0]?.total ?? 0,
          stats: {
            total: stats?.total ?? 0,
            upcoming: stats?.upcoming ?? 0,
            draft: stats?.draft ?? 0,
            completed: stats?.completed ?? 0,
          },
          categories: categoryRows.map((c) => c.cat),
        };
      });
    });
  }

  /**
   * The Dashboard's read. The active set is published events that end today or later, in the
   * community's zone. The count and the rows come from one transaction. The past fallback is used
   * only when the active set is empty.
   */
  function recent(scope: EventScope, timeZone: string): Promise<EventRecentList> {
    return run("events.recent", {}, "read", async () => {
      assertScope(scope);
      assertZone(timeZone);
      const at = now();
      const today = todayInZone(at, timeZone);
      const month = monthBounds(today);
      return withAppTransaction(sql, scope, async (tx) => {
        const counted = await tx<{ active: number; starting: number }[]>`
          select
            count(*)::int as active,
            (count(*) filter (where e.start_date >= ${month.start}::date and e.start_date < ${month.next}::date))::int as starting
          from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
          where e.org_id = ${scope.orgId}::uuid
            and e.community_id = ${scope.communityId}::uuid
            and ${tx.unsafe(EVENT_STATUS_CASE_SQL)} = 'published'
            and e.end_date >= t.today
        `;
        const activeCount = counted[0]?.active ?? 0;
        const startingThisMonth = counted[0]?.starting ?? 0;
        const rows =
          activeCount > 0
            ? await tx<EventRecentDbRow[]>`
                select e.id, e.title, e.start_date::text as start_date,
                       to_char(e.start_time, 'HH24:MI') as start_time, e.end_date::text as end_date,
                       e.location_type, e.address, e.city, e.capacity, e.author_user_id
                from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
                where e.org_id = ${scope.orgId}::uuid
                  and e.community_id = ${scope.communityId}::uuid
                  and ${tx.unsafe(EVENT_STATUS_CASE_SQL)} = 'published'
                  and e.end_date >= t.today
                order by e.start_date asc, e.start_time asc nulls last, e.created_at asc, e.id asc
                limit ${EVENT_RECENT_LIMIT}
              `
            : await tx<EventRecentDbRow[]>`
                select e.id, e.title, e.start_date::text as start_date,
                       to_char(e.start_time, 'HH24:MI') as start_time, e.end_date::text as end_date,
                       e.location_type, e.address, e.city, e.capacity, e.author_user_id
                from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
                where e.org_id = ${scope.orgId}::uuid
                  and e.community_id = ${scope.communityId}::uuid
                  and ${tx.unsafe(EVENT_STATUS_CASE_SQL)} = 'published'
                  and e.end_date < t.today
                order by e.start_date desc, e.start_time desc nulls first, e.created_at desc, e.id desc
                limit ${EVENT_RECENT_LIMIT}
              `;
        return {
          activeCount,
          startingThisMonth,
          events: rows.map((row) => toRecentRow(row, today)),
        };
      });
    });
  }

  function listForExport(scope: EventScope, query: EventFilters): Promise<EventCsvRow[]> {
    return run("events.export", {}, "read", async () => {
      assertScope(scope);
      const f = parseEventFilters(query);
      const at = now();
      const today = todayInZone(at, f.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const counted = await tx<{ total: number }[]>`
          select count(*)::int as total
          from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
          where e.org_id = ${scope.orgId}::uuid
            and e.community_id = ${scope.communityId}::uuid
            ${eventFilterSql(tx, f)}
        `;
        if ((counted[0]?.total ?? 0) > EVENT_EXPORT_MAX) {
          throw new EventsError("too_many_rows");
        }
        const rows = await tx<EventDbRow[]>`
          select ${tx.unsafe(columns("e."))}
          from app.events e cross join (select ${at}::timestamptz as now, ${today}::date as today) t
          where e.org_id = ${scope.orgId}::uuid
            and e.community_id = ${scope.communityId}::uuid
            ${eventFilterSql(tx, f)}
          order by e.start_date desc nulls first, e.start_time desc nulls last, e.created_at desc, e.id desc
        `;
        const countsByEvent = await selectRsvpCountsForEvents(
          tx,
          scope,
          rows.map((r) => r.id),
        );
        return rows.map((row): EventCsvRow => ({
          title: row.title,
          categories: [...row.categories],
          status: eventStatus({ status: row.status, publishAt: row.publish_at }, at),
          startDate: row.start_date,
          startTime: row.start_time,
          endDate: row.end_date,
          endTime: row.end_time,
          locationType: row.location_type,
          address: row.address,
          onlinePlatform: row.online_platform,
          seatsTaken: countsByEvent.get(row.id)?.seatsTaken ?? 0,
          capacity: row.capacity,
          authorUserId: row.author_user_id,
        }));
      });
    });
  }

  function get(scope: EventScope, input: { id: string; timeZone: string }): Promise<EventDetail> {
    return run("events.get", { eventId: input.id }, "read", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      const record = await withAppTransaction(sql, scope, async (tx) => {
        const row = await selectEventById(tx, scope, input.id, false);
        if (row === null) {
          throw new EventsError("not_found");
        }
        const countsMap = await selectRsvpCountsForEvents(tx, scope, [row.id]);
        const counts = countsMap.get(row.id) ?? { seatsTaken: 0, rsvpTotal: 0 };
        return toDetail(row, at, today, counts, await loadPictures(tx, scope, [row.id]));
      });
      return linked(scope, record);
    });
  }

  function view(scope: EventScope, input: { id: string; timeZone: string }): Promise<EventDetail> {
    return run("events.view", { eventId: input.id }, "read", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      const record = await withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<EventDbRow[]>`
          update app.events
          set views = views + 1
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
          returning ${tx.unsafe(columns())}
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new EventsError("not_found");
        }
        const countsMap = await selectRsvpCountsForEvents(tx, scope, [row.id]);
        const counts = countsMap.get(row.id) ?? { seatsTaken: 0, rsvpTotal: 0 };
        return toDetail(row, at, today, counts, await loadPictures(tx, scope, [row.id]));
      });
      return linked(scope, record);
    });
  }

  function create(
    scope: EventScope,
    input: CreateEventInput,
    actor: EventActor,
    hooks?: EventWriteHooks,
  ): Promise<EventDetail> {
    const id = newId();
    return run("events.create", { eventId: id }, "write", async () => {
      assertScope(scope);
      assertId(actor.actorUserId);
      const { normalized, action, publishAt } = validateWritePayload(input);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      const decision = decidePublish(at, { action, publishAt }, null);
      needPictures(input);
      const live = isPublic(decision.status, decision.publishAt, at);
      const next = decidePictures([], {
        published: decision.status === "published",
        input,
        actorUserId: actor.actorUserId,
        at,
        eventId: id,
      });
      let copies = new Map<string, string>();
      if (next.length > 0) {
        await pictures?.prepare(scope, next);
        if (live) {
          copies = (await pictures?.copy(scope, next)) ?? copies;
        }
      }
      let aftermath = NO_PICTURES;
      let record: EventDetail;
      try {
        record = await withAppTransaction(sql, scope, async (tx) => {
          const row = await insertEventRow(tx, scope, {
            id,
            event: normalized,
            status: decision.status,
            publishAt: decision.publishAt,
            authorUserId: actor.actorUserId,
            at,
          });
          let stored: StoredPicture[] = [];
          if (pictures !== undefined && next.length > 0) {
            const change = { eventId: id, current: [], next, live, copies };
            ({ rows: stored, aftermath } = await pictures.write(tx, scope, change));
          }
          await announce(tx, scope, {
            id,
            before: null,
            after: row,
            actorUserId: actor.actorUserId,
            request: input.announcement,
            timeZone: input.timeZone,
            now: at,
          });
          const written = toDetail(row, at, today, { seatsTaken: 0, rsvpTotal: 0 }, stored);
          await hooks?.onCommitting?.(tx, written);
          await reportConfirmed(tx, hooks, id, [], stored);
          return written;
        });
      } catch (error) {
        await pictures?.deleteCopies(copies.values());
        throw mapWriteError(error);
      }
      await pictures?.settle(scope, copies, aftermath);
      return linked(scope, record);
    });
  }

  function update(
    scope: EventScope,
    input: UpdateEventInput,
    hooks?: EventWriteHooks,
  ): Promise<EventDetail> {
    return run("events.update", { eventId: input.id }, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertVersion(input.expectedUpdatedAt);
      const { normalized, action, publishAt } = validateWritePayload(input);
      const actorUserId = actorOf(input.actorUserId);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      needPictures(input);
      const pictureDecision = (published: boolean) => ({
        published,
        input,
        actorUserId,
        at,
        eventId: input.id,
      });

      // Copies are made before the transaction, from a first read. The transaction decides again.
      let copies = new Map<string, string>();
      if (pictures !== undefined) {
        const read = await withAppTransaction(sql, scope, async (tx) => ({
          row: await selectEventById(tx, scope, input.id, false),
          current: await loadPictures(tx, scope, [input.id]),
        }));
        const { row, current } = read;
        if (row !== null && row.updated_at.getTime() === input.expectedUpdatedAt.getTime()) {
          const decision = decidePublish(
            at,
            { action, publishAt },
            { status: row.status, publishAt: row.publish_at },
          );
          const next = decidePictures(current, pictureDecision(decision.status === "published"));
          const held = new Set(current.map((picture) => picture.fileId));
          await pictures.prepare(
            scope,
            next.filter((picture) => !held.has(picture.fileId)),
          );
          const changed =
            !isEventUnchanged(row, normalized, decision) || picturesChanged(current, next);
          if (changed && isPublic(decision.status, decision.publishAt, at)) {
            copies = await pictures.copy(
              scope,
              next.filter((picture) => picture.publicObjectKey === null),
            );
          }
        }
      }

      let aftermath = NO_PICTURES;
      const save = async (tx: AppTransaction): Promise<EventDetail> => {
        const existing = await selectEventById(tx, scope, input.id, true);
        if (existing === null) {
          throw new EventsError("not_found");
        }
        const expected = input.expectedUpdatedAt;
        if (existing.updated_at.getTime() !== expected.getTime()) {
          throw new EventsError("stale");
        }
        await hooks?.afterRead?.(tx);
        const countsMap = await selectRsvpCountsForEvents(tx, scope, [existing.id]);
        const counts = countsMap.get(existing.id) ?? { seatsTaken: 0, rsvpTotal: 0 };
        if (!capacityAllowed(normalized.capacity, counts.seatsTaken)) {
          throw new EventsError("capacity_below_seats");
        }
        const decision = decidePublish(
          at,
          { action, publishAt },
          { status: existing.status, publishAt: existing.publish_at },
        );
        const told = {
          id: input.id,
          before: existing,
          actorUserId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        };
        const current = await loadPictures(tx, scope, [existing.id]);
        const next =
          pictures === undefined
            ? current
            : decidePictures(current, pictureDecision(decision.status === "published"));
        const changed = picturesChanged(current, next);
        if (!changed && isEventUnchanged(existing, normalized, decision)) {
          // The email switch alone may have changed.
          await announce(tx, scope, { ...told, after: existing });
          return toDetail(existing, at, today, counts, current);
        }
        const rows = await tx<EventDbRow[]>`
          update app.events
          set title = ${normalized.title},
              description = ${normalized.description},
              categories = ${[...normalized.categories]}::text[],
              tags = ${[...normalized.tags]}::text[],
              start_date = ${normalized.startDate}::date,
              start_time = ${normalized.startTime}::time,
              end_date = ${normalized.endDate}::date,
              end_time = ${normalized.endTime}::time,
              location_type = ${normalized.locationType},
              address = ${normalized.address},
              city = ${normalized.city},
              state = ${normalized.state},
              postcode = ${normalized.postcode},
              online_platform = ${normalized.onlinePlatform},
              meeting_link = ${normalized.meetingLink},
              capacity = ${normalized.capacity},
              require_rsvp = ${normalized.requireRsvp},
              external_ticketing_url = ${normalized.externalTicketingUrl},
              video_url = ${normalized.videoUrl},
              status = ${decision.status},
              publish_at = ${decision.publishAt},
              updated_at = ${at}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
            and updated_at = ${expected}
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new EventsError("stale");
        }
        let stored: StoredPicture[] = current;
        if (pictures !== undefined && (current.length > 0 || next.length > 0)) {
          const live = isPublic(decision.status, decision.publishAt, at);
          const change = { eventId: input.id, current, next, live, copies };
          ({ rows: stored, aftermath } = await pictures.write(tx, scope, change));
        }
        await announce(tx, scope, { ...told, after: written });
        const record = toDetail(written, at, today, counts, stored);
        await hooks?.onCommitting?.(tx, record);
        await reportConfirmed(tx, hooks, input.id, current, stored);
        return record;
      };

      let record: EventDetail;
      try {
        record = await withAppTransaction(sql, scope, save);
      } catch (error) {
        await pictures?.deleteCopies(copies.values());
        throw mapWriteError(error);
      }
      await pictures?.settle(scope, copies, aftermath);
      return linked(scope, record);
    });
  }

  function unpublish(
    scope: EventScope,
    input: {
      id: string;
      expectedUpdatedAt: Date;
      timeZone: string;
      actorUserId?: string;
      announcement?: unknown;
    },
    hooks?: EventWriteHooks,
  ): Promise<EventDetail> {
    return run("events.unpublish", { eventId: input.id }, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertVersion(input.expectedUpdatedAt);
      assertZone(input.timeZone);
      const actorUserId = actorOf(input.actorUserId);
      const at = now();
      const today = todayInZone(at, input.timeZone);
      let aftermath = NO_PICTURES;
      const record = await withAppTransaction(sql, scope, async (tx) => {
        const existing = await selectEventById(tx, scope, input.id, true);
        if (existing === null) {
          throw new EventsError("not_found");
        }
        const expected = input.expectedUpdatedAt;
        const decision = decideUnpublish(
          {
            status: existing.status,
            publishAt: existing.publish_at,
            updatedAt: existing.updated_at,
          },
          expected,
        );
        await hooks?.afterRead?.(tx);
        const countsMap = await selectRsvpCountsForEvents(tx, scope, [existing.id]);
        const counts = countsMap.get(existing.id) ?? { seatsTaken: 0, rsvpTotal: 0 };
        const told = {
          id: input.id,
          before: existing,
          actorUserId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        };
        const current = await loadPictures(tx, scope, [existing.id]);
        if (existing.status === "draft" && existing.publish_at === null) {
          await announce(tx, scope, { ...told, after: existing });
          return toDetail(existing, at, today, counts, current);
        }
        const rows = await tx<EventDbRow[]>`
          update app.events
          set status = ${decision.status},
              publish_at = ${decision.publishAt},
              updated_at = ${at}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
            and updated_at = ${expected}
          returning ${tx.unsafe(columns())}
        `;
        const written = rows[0];
        if (written === undefined) {
          throw new EventsError("stale");
        }
        let stored: StoredPicture[] = current;
        if (pictures !== undefined && current.length > 0) {
          const next = current.map((picture) => ({
            ...picture,
            confirmedAt: null,
            confirmedBy: null,
          }));
          const change = { eventId: input.id, current, next, live: false, copies: new Map() };
          ({ rows: stored, aftermath } = await pictures.write(tx, scope, change));
        }
        await announce(tx, scope, { ...told, after: written });
        const record = toDetail(written, at, today, counts, stored);
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
      await pictures?.settle(scope, new Map(), aftermath);
      return linked(scope, record);
    });
  }

  function duplicate(
    scope: EventScope,
    input: { id: string; timeZone: string; announcement?: unknown },
    actor: EventActor,
    hooks?: EventWriteHooks,
  ): Promise<EventDetail> {
    return run("events.duplicate", { eventId: input.id }, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertZone(input.timeZone);
      assertId(actor.actorUserId);
      const at = now();
      const today = todayInZone(at, input.timeZone);

      // The duplicate's files are copied before the transaction, so the source's pictures must be
      // the same inside it.
      const write = async (
        tx: AppTransaction,
        own: ReadonlyMap<string, string>,
      ): Promise<EventDetail | null> => {
        const source = await selectEventById(tx, scope, input.id, true);
        if (source === null) {
          throw new EventsError("not_found");
        }
        const originals = await loadPictures(tx, scope, [source.id]);
        if (
          pictures !== undefined &&
          (originals.length !== own.size || originals.some((p) => !own.has(p.fileId)))
        ) {
          return null;
        }
        await hooks?.afterRead?.(tx);
        const copy = decideDuplicate(
          {
            ...toNormalized(source),
            status: source.status,
            publishAt: source.publish_at,
            views: source.views,
            authorUserId: source.author_user_id,
          },
          actor.actorUserId,
          at,
        );
        const row = await insertEventRow(tx, scope, {
          id: newId(),
          event: copy,
          status: copy.status,
          publishAt: copy.publishAt,
          authorUserId: copy.authorUserId,
          at,
        });
        await announce(tx, scope, {
          id: row.id,
          before: null,
          after: row,
          actorUserId: actor.actorUserId,
          request: input.announcement,
          timeZone: input.timeZone,
          now: at,
        });
        let stored: StoredPicture[] = [];
        if (pictures !== undefined && originals.length > 0) {
          const next = originals.map((picture) => ({
            ...picture,
            id: newId(),
            eventId: row.id,
            fileId: own.get(picture.fileId) as string,
            publicObjectKey: null,
            confirmedAt: null,
            confirmedBy: null,
            createdAt: at,
          }));
          const change = { eventId: row.id, current: [], next, live: false, copies: new Map() };
          ({ rows: stored } = await pictures.write(tx, scope, change));
        }
        const record = toDetail(row, at, today, { seatsTaken: 0, rsvpTotal: 0 }, stored);
        await hooks?.onCommitting?.(tx, record);
        return record;
      };

      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        let own = new Map<string, string>();
        if (pictures !== undefined) {
          const originals = await withAppTransaction(sql, scope, (tx) =>
            loadPictures(tx, scope, [input.id]),
          );
          own = await pictures.copyFiles(scope, originals);
        }
        let record: EventDetail | null;
        try {
          record = await withAppTransaction(sql, scope, (tx) => write(tx, own));
        } catch (error) {
          await pictures?.discardNew(scope, [...own.values()]);
          throw error;
        }
        if (record !== null) {
          return linked(scope, record);
        }
        await pictures?.discardNew(scope, [...own.values()]);
      }
      throw new EventsError("stale");
    });
  }

  /**
   * Hides the event for 30 days (ADR 0056). Its public pictures are taken down and an announcement
   * that hasn't gone out is withdrawn; its files, RSVPs and picture rows stay. The transaction sees
   * deleted rows, so the lock names a live one.
   */
  function deleteEvent(
    scope: EventScope,
    input: { id: string; actorUserId: string; announcement?: unknown },
    hooks?: EventDeleteHooks,
  ): Promise<{ readonly deleted: 1 }> {
    return run("events.delete", { eventId: input.id }, "write", async () => {
      assertScope(scope);
      assertId(input.id);
      assertId(input.actorUserId);
      const result = await withDeletedItemsTransaction(sql, scope, async (tx) => {
        const locked = await tx<EventDbRow[]>`
          select ${tx.unsafe(columns())}
          from app.events
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
            and deleted_at is null
          for update
        `;
        if (locked[0] === undefined) {
          throw new EventsError("not_found");
        }
        await hooks?.afterRead?.(tx);
        const current = await loadPictures(tx, scope, [input.id]);
        await pictures?.takeDown(tx, scope, current);
        await tx`
          update app.events set deleted_at = now(), deleted_by = ${input.actorUserId}::uuid
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${input.id}::uuid
        `;
        await announce(tx, scope, {
          id: input.id.toLowerCase(),
          before: locked[0],
          after: null,
          actorUserId: input.actorUserId,
          request: input.announcement,
          timeZone: undefined,
          now: now(),
        });
        const pictureIds = current.map((picture) => picture.id);
        await hooks?.onCommitting?.(tx, locked[0].id, pictureIds);
        return { deleted: 1 } as const;
      });
      await pictures?.settle(scope, new Map(), NO_PICTURES);
      return result;
    });
  }

  function listDeleted(
    scope: EventScope,
    query: DeletedItemsQuery = {},
  ): Promise<DeletedItemsPage> {
    return run("events.deleted.list", {}, "read", async () => {
      assertScope(scope);
      return withDeletedItemsTransaction(sql, scope, (tx) =>
        listDeletedItems(tx, "app.events", scope, query),
      );
    });
  }

  /**
   * Brings a deleted event back as a draft, so that nothing is published, announced or sent by it.
   * Its RSVPs and pictures were never removed.
   */
  function restore(scope: EventScope, id: string, hooks?: DeletedEventHooks): Promise<void> {
    return run("events.restore", { eventId: id }, "write", async () => {
      assertScope(scope);
      assertId(id);
      await withDeletedItemsTransaction(sql, scope, async (tx) => {
        const restored = await tx<{ id: string }[]>`
          update app.events set
            deleted_at = null, deleted_by = null, status = 'draft', publish_at = null,
            updated_at = ${now()}
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
            and ${stillRestorable(tx)}
          returning id
        `;
        if (restored[0] === undefined) {
          throw new DeletedItemsError("not_restorable");
        }
        await hooks?.onCommitting?.(tx, restored[0].id);
      });
    });
  }

  /** Removes an event in the Deleted list for good, with its RSVPs, pictures and files. */
  function deleteNow(scope: EventScope, id: string, hooks?: DeletedEventHooks): Promise<void> {
    return run("events.delete_now", { eventId: id }, "write", async () => {
      assertScope(scope);
      assertId(id);
      let aftermath = NO_PICTURES;
      await withDeletedItemsTransaction(sql, scope, async (tx) => {
        const locked = await tx<{ id: string }[]>`
          select id from app.events
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and id = ${id}::uuid
            and ${stillRestorable(tx)}
          for update
        `;
        if (locked[0] === undefined) {
          throw new DeletedItemsError("not_restorable");
        }
        ({ aftermath } = await removeEventIn(tx, pictures, scope, id));
        await hooks?.onCommitting?.(tx, locked[0].id);
      });
      await pictures?.settle(scope, new Map(), aftermath);
    });
  }

  function listRsvps(
    scope: EventScope,
    query: RsvpListQuery,
    hooks?: RsvpListHooks,
  ): Promise<RsvpList> {
    return run("events.rsvps.list", { eventId: query.eventId }, "read", async () => {
      assertScope(scope);
      const f = parseRsvpFilters(query);
      const page = parsePage(query.page);
      const at = now();
      const today = todayInZone(at, f.timeZone);
      return withAppTransaction(sql, scope, async (tx) => {
        const eventRow = await selectEventById(tx, scope, f.eventId, false);
        if (eventRow === null) {
          throw new EventsError("not_found");
        }
        const { stats, seatsTaken } = await readEventRsvpStats(
          tx,
          scope,
          f.eventId,
          eventRow.capacity,
        );
        const event = toDetail(eventRow, at, today, {
          seatsTaken,
          rsvpTotal: stats.total,
        });

        let total: number;
        let rsvps: RsvpListRow[];

        if (f.search === undefined) {
          total = f.status === undefined ? stats.total : stats[f.status];
          const rows = await tx<RsvpDbRow[]>`
            select id, person_id, status, source, created_at
            from app.event_rsvps
            where org_id = ${scope.orgId}::uuid
              and community_id = ${scope.communityId}::uuid
              and event_id = ${f.eventId}::uuid
              ${f.status === undefined ? tx`` : tx`and status = ${f.status}`}
            order by created_at desc, id desc
            limit ${RSVP_PAGE_SIZE} offset ${(page - 1) * RSVP_PAGE_SIZE}
          `;
          rsvps = await hydrateRsvps(tx, people, rows, f.actorUserId, f.timeZone);
        } else {
          const allRows = await tx<RsvpDbRow[]>`
            select id, person_id, status, source, created_at
            from app.event_rsvps
            where org_id = ${scope.orgId}::uuid
              and community_id = ${scope.communityId}::uuid
              and event_id = ${f.eventId}::uuid
              ${f.status === undefined ? tx`` : tx`and status = ${f.status}`}
            order by created_at desc, id desc
            limit ${rsvpLimit}
          `;
          const hydrated = await hydrateRsvps(tx, people, allRows, f.actorUserId, f.timeZone);
          const term = f.search;
          const matched = hydrated.filter((row) => matchRsvp(row, term));
          total = matched.length;
          const offset = (page - 1) * RSVP_PAGE_SIZE;
          rsvps = matched.slice(offset, offset + RSVP_PAGE_SIZE);
        }

        const result: RsvpList = {
          event,
          stats,
          rsvps,
          page,
          pageSize: RSVP_PAGE_SIZE,
          total,
        };
        await hooks?.onCommitting?.(tx, result);
        return result;
      });
    });
  }

  function listRsvpsForExport(
    scope: EventScope,
    query: RsvpFilters,
    hooks?: RsvpExportHooks,
  ): Promise<RsvpCsvRow[]> {
    return run("events.rsvps.export", { eventId: query.eventId }, "read", async () => {
      assertScope(scope);
      const f = parseRsvpFilters(query);
      return withAppTransaction(sql, scope, async (tx) => {
        const eventRow = await selectEventById(tx, scope, f.eventId, false);
        if (eventRow === null) {
          throw new EventsError("not_found");
        }
        const rows = await tx<RsvpDbRow[]>`
          select id, person_id, status, source, created_at
          from app.event_rsvps
          where org_id = ${scope.orgId}::uuid
            and community_id = ${scope.communityId}::uuid
            and event_id = ${f.eventId}::uuid
            ${f.status === undefined ? tx`` : tx`and status = ${f.status}`}
          order by created_at desc, id desc
          limit ${rsvpLimit}
        `;
        const hydrated = await hydrateRsvps(tx, people, rows, f.actorUserId, f.timeZone);
        const filtered =
          f.search === undefined
            ? hydrated
            : hydrated.filter((row) => matchRsvp(row, f.search as string));
        const csvRows: RsvpCsvRow[] = filtered.map((row) => ({
          kind: row.kind,
          name: row.name,
          appliedAt: row.appliedAt,
          phone: row.phone,
          email: row.email,
          status: row.status,
        }));
        await hooks?.onCommitting?.(tx, csvRows);
        return csvRows;
      });
    });
  }

  function addRsvp(
    scope: EventScope,
    input: AddRsvpInput,
    actor: EventActor,
    hooks?: RsvpWriteHooks,
  ): Promise<RsvpListRow> {
    const rsvpId = newId();
    return run("events.rsvps.add", { eventId: input.eventId, rsvpId }, "write", async () => {
      assertScope(scope);
      assertId(input.eventId);
      assertId(input.personId);
      assertId(actor.actorUserId);
      if (!inList(RSVP_STATUSES, input.status)) {
        throw new EventsError("invalid_input");
      }
      const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
      assertZone(timeZone);
      const personId = input.personId.toLowerCase();
      const at = now();

      return withAppTransaction(sql, scope, async (tx) => {
        // 1. Lock the event row and ensure it exists and is not a draft.
        const eventRow = await selectEventById(tx, scope, input.eventId, true);
        if (eventRow === null) {
          throw new EventsError("not_found");
        }
        if (eventRow.status === "draft") {
          throw new EventsError("not_open");
        }

        // 2. Read the adult contact FOR SHARE without details; minor/hidden/foreign answers not_found.
        const contacts = await people.adultContacts(tx, {
          personIds: [personId],
          actorUserId: actor.actorUserId,
          withDetails: false,
          lock: "share",
        });
        const contact = contacts.get(personId);
        if (contact === undefined) {
          throw new EventsError("not_found");
        }

        // 3. A contact who already has an RSVP answers duplicate, even on a full event or at
        // the limit. The event lock keeps the answer true until commit.
        if ((await findRsvpId(tx, scope, input.eventId, personId)) !== null) {
          throw new EventsError("duplicate");
        }

        await hooks?.afterRead?.(tx);

        // 4 & 5. Enforce the per-event RSVP limit and seat capacity under the event lock.
        const { stats, seatsTaken } = await readEventRsvpStats(
          tx,
          scope,
          input.eventId,
          eventRow.capacity,
        );
        if (stats.total >= rsvpLimit) {
          throw new EventsError("limit");
        }
        if (wouldExceedCapacity(eventRow.capacity, seatsTaken, input.status)) {
          throw new EventsError("full");
        }

        // 6. Insert atomically; the unique index is the backstop against a duplicate.
        const insertedId = await insertRsvpRow(tx, scope, {
          id: rsvpId,
          eventId: input.eventId,
          personId,
          status: input.status,
          source: "staff",
          addedByUserId: actor.actorUserId,
          at,
        });
        if (insertedId === null) {
          throw new EventsError("duplicate");
        }
        await people.recordRsvpActivity(tx, {
          personId,
          eventId: input.eventId,
          action: "added",
          source: "staff",
          actorUserId: actor.actorUserId,
          now: at,
        });

        const record: RsvpListRow = {
          id: insertedId,
          kind: "contact",
          name: contact.name,
          email: null,
          phone: null,
          status: input.status,
          appliedAt: dateInZone(at, timeZone),
          source: "staff",
        };
        await hooks?.onCommitting?.(tx, record);
        return record;
      });
    });
  }

  function deleteRsvp(
    scope: EventScope,
    input: DeleteRsvpInput,
    hooks?: RsvpDeleteHooks,
  ): Promise<DeletedRsvp> {
    return run(
      "events.rsvps.delete",
      { eventId: input.eventId, rsvpId: input.rsvpId },
      "write",
      async () => {
        assertScope(scope);
        assertId(input.eventId);
        assertId(input.rsvpId);
        assertId(input.actorUserId);
        const at = now();
        return withAppTransaction(sql, scope, async (tx) => {
          const deleted = await tx<{ id: string; person_id: string; source: RsvpSource }[]>`
            delete from app.event_rsvps
            where org_id = ${scope.orgId}::uuid
              and community_id = ${scope.communityId}::uuid
              and event_id = ${input.eventId}::uuid
              and id = ${input.rsvpId}::uuid
            returning id, person_id, source
          `;
          const removed = deleted[0];
          if (removed === undefined) {
            throw new EventsError("not_found");
          }
          await people.recordRsvpActivity(tx, {
            personId: removed.person_id,
            eventId: input.eventId,
            action: "removed",
            source: removed.source,
            actorUserId: input.actorUserId,
            now: at,
          });
          await hooks?.onCommitting?.(tx, removed.id);
          return { deleted: 1, personId: removed.person_id, source: removed.source } as const;
        });
      },
    );
  }

  /** One due event's copies, all or none. A read that loses the race removes its own. */
  async function promoteEvent(
    tool: NonNullable<typeof pictures>,
    scope: EventScope,
    eventId: string,
    at: Date,
  ): Promise<boolean> {
    let copies = new Map<string, string>();
    let applied = false;
    try {
      const found = await withAppTransaction(sql, scope, (tx) =>
        loadPictures(tx, scope, [eventId]),
      );
      copies = await tool.copy(
        scope,
        found.filter((picture) => picture.publicObjectKey === null),
      );
      applied = await withAppTransaction(sql, scope, async (tx) => {
        const row = await selectEventById(tx, scope, eventId, true);
        if (row === null || !isPublic(row.status, row.publish_at, at)) {
          return false;
        }
        const current = await loadPictures(tx, scope, [eventId]);
        const missing = current.filter((picture) => picture.publicObjectKey === null);
        if (missing.length === 0 || missing.some((picture) => !copies.has(picture.fileId))) {
          return false;
        }
        const { aftermath } = await tool.write(tx, scope, {
          eventId,
          current,
          next: current,
          live: true,
          copies,
        });
        copies = new Map([...copies].filter(([, key]) => !aftermath.used.has(key)));
        return true;
      });
    } catch (error) {
      const outcome = "error";
      log({
        event: "events.pictures.promote_failed",
        eventId,
        outcome,
        errorClass: errorClass(error),
      });
    }
    await tool.deleteCopies(copies.values());
    return applied;
  }

  /**
   * Makes the public copies of live events that have none yet: a scheduled event whose time has
   * come, or one whose copy failed. Three events at most, soonest first, side by side. Nothing here
   * asks whether the community can write: a caller must make sure it can.
   */
  async function promotePictures(
    scope: EventScope,
    options: { readonly timeZone?: string } = {},
  ): Promise<number> {
    assertScope(scope);
    const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
    assertZone(timeZone);
    const tool = pictures;
    if (tool === undefined) {
      return 0;
    }
    const at = now();
    const due = await withAppTransaction(sql, scope, (tx) =>
      dueForPictures(tx, scope, at, todayInZone(at, timeZone)),
    );
    const done = await Promise.all(due.map((id) => promoteEvent(tool, scope, id, at)));
    return done.filter(Boolean).length;
  }

  /**
   * The website collection. A due event's copies are made first, so a caller must make sure the
   * community can write, as with bulletins.
   */
  function readPublic(
    scope: EventScope,
    options: { readonly timeZone?: string } = {},
  ): Promise<PublicEvent[]> {
    return run("events.public", {}, "read", async () => {
      assertScope(scope);
      const timeZone = options.timeZone ?? DEFAULT_TIME_ZONE;
      assertZone(timeZone);
      await promotePictures(scope, { timeZone });
      const listed = await withAppTransaction(sql, scope, (tx) =>
        listPublishedEventsIn(tx, scope, {
          now: now(),
          timeZone,
          ...(deps.pictures === undefined ? {} : { publicBaseUrl: deps.pictures.publicBaseUrl }),
        }),
      );
      return listed.items;
    });
  }

  return {
    list,
    recent,
    listForExport,
    get,
    view,
    create,
    update,
    unpublish,
    duplicate,
    delete: deleteEvent,
    listDeleted,
    restore,
    deleteNow,
    listRsvps,
    listRsvpsForExport,
    addRsvp,
    deleteRsvp,
    readPublic,
    promotePictures,
  };
}

export type EventsRepository = ReturnType<typeof createEventsRepository>;
