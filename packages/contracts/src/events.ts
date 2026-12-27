import { z } from "zod";

import { announcementState, announcementWriteFields } from "./announcements.js";

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

export const EVENT_LINK_MAX = 2_048;

function isHttpsUrl(value: string): boolean {
  if (value.length > EVENT_LINK_MAX || /\s/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.hostname.length > 0 &&
      url.username.length === 0 &&
      url.password.length === 0
    );
  } catch {
    return false;
  }
}

const httpsUrl = z.string().url().max(EVENT_LINK_MAX).refine(isHttpsUrl, {
  message: "https_only",
});

export const EVENT_LOCATION_TYPES = ["physical", "online", "hybrid"] as const;
export type EventLocationType = (typeof EVENT_LOCATION_TYPES)[number];

/** A published event's picture: a public CDN address, and what it shows when someone said. */
const eventsCollectionPicture = z
  .object({ url: httpsUrl, alt: z.string().min(1).optional() })
  .strict();

/**
 * One item of the `engagement.events` collection (architecture 15.5). An allow-list: the nineteen
 * public columns of `app.events` plus the opaque `id` (`internal`, returned on purpose as the
 * item id), and the banner and gallery when the event has them. Draft, scheduled and completed
 * events are never items, and there is no organiser or RSVP count field.
 */
export const eventsCollectionItem = z
  .object({
    id: uuid,
    title: z.string().min(1),
    description: z.string().optional(),
    categories: z.array(z.string()),
    tags: z.array(z.string()),
    startDate: isoDate,
    startTime: isoTime.optional(),
    endDate: isoDate,
    endTime: isoTime.optional(),
    locationType: z.enum(EVENT_LOCATION_TYPES),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    postcode: z.string().optional(),
    onlinePlatform: z.string().optional(),
    meetingLink: httpsUrl.optional(),
    capacity: z.number().int().min(1).max(100_000).optional(),
    requireRsvp: z.boolean(),
    externalTicketingUrl: httpsUrl.optional(),
    videoUrl: httpsUrl.optional(),
    banner: eventsCollectionPicture.optional(),
    gallery: z.array(eventsCollectionPicture).min(1).max(12).optional(),
  })
  .strict();
export type EventsCollectionItem = z.infer<typeof eventsCollectionItem>;

// ---- Admin routes (Engagement -> Events) ----------------------------------------------------
//
// Every route is a POST with a JSON body carrying `communitySlug` (and `timeZone` on the ten
// routes that derive dates/lifecycles in the viewer's zone), never an id or personal data in a
// path. No body has a field for event status, author, views, organisation, community id, price,
// ticket type, image, guest or recipients: the server decides them.

export const EVENT_TITLE_MAX = 255;
export const EVENT_DESCRIPTION_MAX = 5_000;
export const EVENT_LIST_MAX = 20;
export const EVENT_LIST_ITEM_MAX = 50;
export const EVENT_ADDRESS_MAX = 255;
export const EVENT_CITY_MAX = 255;
export const EVENT_STATE_MAX = 255;
export const EVENT_POSTCODE_MAX = 20;
export const EVENT_ONLINE_PLATFORM_MAX = 255;
export const EVENT_CAPACITY_MAX = 100_000;
export const EVENT_PAGE_MAX = 100_000;
export const EVENT_SEARCH_MAX = 200;
export const EVENT_PAGE_SIZE = 25;
export const RSVP_PAGE_SIZE = 50;

export const EVENT_STATUSES = ["draft", "scheduled", "published"] as const;
export type EventStatus = (typeof EVENT_STATUSES)[number];

export const EVENT_LIFECYCLES = ["upcoming", "ongoing", "completed"] as const;
export type EventLifecycle = (typeof EVENT_LIFECYCLES)[number];

export const EVENT_ACTIONS = ["draft", "publish"] as const;
export type EventAction = (typeof EVENT_ACTIONS)[number];

export const RSVP_STATUSES = ["attending", "maybe", "pending", "declined"] as const;
export type RsvpStatus = (typeof RSVP_STATUSES)[number];

export const RSVP_ROW_KINDS = ["contact", "removed"] as const;
export type RsvpRowKind = (typeof RSVP_ROW_KINDS)[number];

export const RSVP_SOURCES = ["staff", "public", "member", "app_guest"] as const;
export type RsvpSource = (typeof RSVP_SOURCES)[number];

export const EVENT_CONFLICT_CODES = [
  "stale",
  "full",
  "duplicate",
  "not_open",
  "limit",
  "capacity_below_seats",
] as const;
export type EventConflictCode = (typeof EVENT_CONFLICT_CODES)[number];

/** Refusals of an event's pictures: two the caller can put right (422) and a failed copy (502). */
export const EVENT_PICTURE_CODES = [
  "confirm_no_children",
  "picture_invalid",
  "pictures_failed",
] as const;

export const EVENT_ERROR_CODES = [
  "invalid_input",
  "not_found",
  ...EVENT_CONFLICT_CODES,
  "too_many_rows",
  ...EVENT_PICTURE_CODES,
] as const;
export type EventErrorCode = (typeof EVENT_ERROR_CODES)[number];

export const EVENT_HTTP_ERROR_CODES = [
  ...EVENT_CONFLICT_CODES,
  "too_many_rows",
  ...EVENT_PICTURE_CODES,
] as const;
export type EventHttpErrorCode = (typeof EVENT_HTTP_ERROR_CODES)[number];

const slug = z.string().min(1);
const isoInstant = z.string().datetime({ offset: true });

function codePointLength(value: string): number {
  let length = 0;
  for (const _ of value) {
    void _;
    length += 1;
  }
  return length;
}

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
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

function isOptionalHttpsLink(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  if (hasWhitespaceOrControl(trimmed)) {
    return false;
  }
  try {
    const url = new URL(trimmed);
    return (
      url.protocol === "https:" &&
      url.hostname.length > 0 &&
      url.username.length === 0 &&
      url.password.length === 0 &&
      url.href.length <= EVENT_LINK_MAX
    );
  } catch {
    return false;
  }
}

function nonEmptyText(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

const timeZone = z.string().min(1).max(64).refine(isTimeZone, { message: "time_zone" });

/** Trimmed, 1 to 255 code points. */
const eventTitle = z.string().refine(
  (value) => {
    const length = codePointLength(value.trim());
    return length >= 1 && length <= EVENT_TITLE_MAX;
  },
  { message: "title" },
);

const optionalBoundedText = (max: number, message: string) =>
  z
    .string()
    .refine((value) => codePointLength(value.trim()) <= max, { message })
    .nullable()
    .optional();

const stringList = z
  .array(
    z.string().refine((item) => codePointLength(item.trim()) <= EVENT_LIST_ITEM_MAX, {
      message: "list_item",
    }),
  )
  .max(EVENT_LIST_MAX)
  .nullable()
  .optional();

const optionalDate = z
  .string()
  .refine((value) => value.trim().length === 0 || isValidDate(value), { message: "invalid_date" })
  .nullable()
  .optional();

const optionalTime = z
  .string()
  .refine((value) => value.trim().length === 0 || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value), {
    message: "invalid_time",
  })
  .nullable()
  .optional();

const optionalLink = z
  .string()
  .refine(isOptionalHttpsLink, { message: "https_only" })
  .nullable()
  .optional();

export const EVENT_GALLERY_MAX = 12;
export const EVENT_PICTURE_ALT_MAX = 200;

/** A picture as a save names it: an uploaded file of this community, and what it shows. */
const eventPictureInput = z
  .object({
    fileId: uuid,
    alt: optionalBoundedText(EVENT_PICTURE_ALT_MAX, "alt"),
  })
  .strict();

/** A key that is left out changes nothing. The server asks for the confirmation itself. */
const eventPictureFields = {
  banner: eventPictureInput.nullable().optional(),
  gallery: z.array(eventPictureInput).max(EVENT_GALLERY_MAX).optional(),
  noChildrenConfirmed: z.literal(true).optional(),
};

/** What the create and update forms send. No status, author, views, price or recipient field. */
const eventFields = {
  timeZone,
  title: eventTitle,
  description: optionalBoundedText(EVENT_DESCRIPTION_MAX, "description"),
  categories: stringList,
  tags: stringList,
  startDate: optionalDate,
  startTime: optionalTime,
  endDate: optionalDate,
  endTime: optionalTime,
  locationType: z.enum(EVENT_LOCATION_TYPES).optional(),
  address: optionalBoundedText(EVENT_ADDRESS_MAX, "address"),
  city: optionalBoundedText(EVENT_CITY_MAX, "city"),
  state: optionalBoundedText(EVENT_STATE_MAX, "state"),
  postcode: optionalBoundedText(EVENT_POSTCODE_MAX, "postcode"),
  onlinePlatform: optionalBoundedText(EVENT_ONLINE_PLATFORM_MAX, "online_platform"),
  meetingLink: optionalLink,
  capacity: z.number().int().min(1).max(EVENT_CAPACITY_MAX).nullable().optional(),
  requireRsvp: z.boolean().optional(),
  externalTicketingUrl: optionalLink,
  videoUrl: optionalLink,
  action: z.enum(EVENT_ACTIONS),
  publishAt: isoInstant.nullable().optional(),
  ...eventPictureFields,
  ...announcementWriteFields,
};

type EventWriteShape = {
  description?: string | null | undefined;
  categories?: string[] | null | undefined;
  startDate?: string | null | undefined;
  startTime?: string | null | undefined;
  endDate?: string | null | undefined;
  endTime?: string | null | undefined;
  locationType?: EventLocationType | undefined;
  address?: string | null | undefined;
  city?: string | null | undefined;
  state?: string | null | undefined;
  postcode?: string | null | undefined;
  onlinePlatform?: string | null | undefined;
  meetingLink?: string | null | undefined;
  action: EventAction;
  publishAt?: string | null | undefined;
};

function validateEventWrite(body: EventWriteShape, ctx: z.RefinementCtx): void {
  const startDate = nonEmptyText(body.startDate);
  const startTime = nonEmptyText(body.startTime);
  const endDate = nonEmptyText(body.endDate);
  const endTime = nonEmptyText(body.endTime);

  if (startDate !== null && endDate !== null) {
    if (endDate < startDate) {
      ctx.addIssue({ code: "custom", path: ["endDate"], message: "end_before_start" });
    } else if (
      endDate === startDate &&
      startTime !== null &&
      endTime !== null &&
      endTime <= startTime
    ) {
      ctx.addIssue({ code: "custom", path: ["endTime"], message: "end_before_start" });
    }
  }

  if (body.action === "draft") {
    if (body.publishAt !== undefined && body.publishAt !== null) {
      ctx.addIssue({ code: "custom", path: ["publishAt"], message: "not_allowed_on_draft" });
    }
    return;
  }

  if (nonEmptyText(body.description) === null) {
    ctx.addIssue({ code: "custom", path: ["description"], message: "required" });
  }
  const hasCategory = (body.categories ?? []).some((item) => item.trim().length > 0);
  if (!hasCategory) {
    ctx.addIssue({ code: "custom", path: ["categories"], message: "required" });
  }
  if (startDate === null) {
    ctx.addIssue({ code: "custom", path: ["startDate"], message: "required" });
  }
  if (startTime === null) {
    ctx.addIssue({ code: "custom", path: ["startTime"], message: "required" });
  }
  if (endDate === null) {
    ctx.addIssue({ code: "custom", path: ["endDate"], message: "required" });
  }
  if (endTime === null) {
    ctx.addIssue({ code: "custom", path: ["endTime"], message: "required" });
  }

  const locType = body.locationType ?? "physical";
  if (locType === "physical" || locType === "hybrid") {
    if (nonEmptyText(body.address) === null) {
      ctx.addIssue({ code: "custom", path: ["address"], message: "required" });
    }
    if (nonEmptyText(body.city) === null) {
      ctx.addIssue({ code: "custom", path: ["city"], message: "required" });
    }
    if (nonEmptyText(body.state) === null) {
      ctx.addIssue({ code: "custom", path: ["state"], message: "required" });
    }
    if (nonEmptyText(body.postcode) === null) {
      ctx.addIssue({ code: "custom", path: ["postcode"], message: "required" });
    }
  }
  if (locType === "online" || locType === "hybrid") {
    if (nonEmptyText(body.onlinePlatform) === null) {
      ctx.addIssue({ code: "custom", path: ["onlinePlatform"], message: "required" });
    }
    if (nonEmptyText(body.meetingLink) === null) {
      ctx.addIssue({ code: "custom", path: ["meetingLink"], message: "required" });
    }
  }
}

const eventFilters = {
  timeZone,
  search: z.string().max(EVENT_SEARCH_MAX).optional(),
  category: z.string().max(EVENT_SEARCH_MAX).optional(),
  status: z.enum(EVENT_STATUSES).optional(),
  lifecycle: z.enum(EVENT_LIFECYCLES).optional(),
};

export const eventsListBody = z
  .object({
    communitySlug: slug,
    ...eventFilters,
    page: z.number().int().min(1).max(EVENT_PAGE_MAX).optional(),
  })
  .strict();
export type EventsListBody = z.infer<typeof eventsListBody>;

export const eventsExportBody = z.object({ communitySlug: slug, ...eventFilters }).strict();
export type EventsExportBody = z.infer<typeof eventsExportBody>;

const oneEventBody = z.object({ communitySlug: slug, timeZone, id: uuid }).strict();

export const eventsGetBody = oneEventBody;
export const eventsViewBody = oneEventBody;
export const eventsDuplicateBody = oneEventBody;
export type EventsOneBody = z.infer<typeof oneEventBody>;

export const eventsCreateBody = z
  .object({ communitySlug: slug, ...eventFields })
  .strict()
  .superRefine(validateEventWrite);
export type EventsCreateBody = z.infer<typeof eventsCreateBody>;

export const eventsUpdateBody = z
  .object({
    communitySlug: slug,
    id: uuid,
    expectedUpdatedAt: isoInstant,
    ...eventFields,
  })
  .strict()
  .superRefine(validateEventWrite);
export type EventsUpdateBody = z.infer<typeof eventsUpdateBody>;

export const eventsUnpublishBody = z
  .object({
    communitySlug: slug,
    timeZone,
    id: uuid,
    expectedUpdatedAt: isoInstant,
  })
  .strict();
export type EventsUnpublishBody = z.infer<typeof eventsUnpublishBody>;

export const eventsDeleteBody = z
  .object({
    communitySlug: slug,
    id: uuid,
  })
  .strict();
export type EventsDeleteBody = z.infer<typeof eventsDeleteBody>;

const rsvpFilters = {
  timeZone,
  eventId: uuid,
  status: z.enum(RSVP_STATUSES).optional(),
  search: z.string().max(EVENT_SEARCH_MAX).optional(),
};

export const eventRsvpsListBody = z
  .object({
    communitySlug: slug,
    ...rsvpFilters,
    page: z.number().int().min(1).max(EVENT_PAGE_MAX).optional(),
  })
  .strict();
export type EventRsvpsListBody = z.infer<typeof eventRsvpsListBody>;

export const eventRsvpsExportBody = z.object({ communitySlug: slug, ...rsvpFilters }).strict();
export type EventRsvpsExportBody = z.infer<typeof eventRsvpsExportBody>;

export const eventRsvpsAddBody = z
  .object({
    communitySlug: slug,
    eventId: uuid,
    personId: uuid,
    status: z.enum(RSVP_STATUSES),
  })
  .strict();
export type EventRsvpsAddBody = z.infer<typeof eventRsvpsAddBody>;

export const eventRsvpsDeleteBody = z
  .object({
    communitySlug: slug,
    eventId: uuid,
    rsvpId: uuid,
  })
  .strict();
export type EventRsvpsDeleteBody = z.infer<typeof eventRsvpsDeleteBody>;

export const eventRow = z
  .object({
    id: uuid,
    title: z.string(),
    categories: z.array(z.string()),
    status: z.enum(EVENT_STATUSES),
    lifecycle: z.enum(EVENT_LIFECYCLES).nullable(),
    startDate: isoDate.nullable(),
    startTime: isoTime.nullable(),
    endDate: isoDate.nullable(),
    endTime: isoTime.nullable(),
    locationType: z.enum(EVENT_LOCATION_TYPES),
    address: z.string().nullable(),
    city: z.string().nullable(),
    state: z.string().nullable(),
    onlinePlatform: z.string().nullable(),
    capacity: z.number().int().min(1).max(EVENT_CAPACITY_MAX).nullable(),
    seatsTaken: z.number().int().min(0),
    rsvpTotal: z.number().int().min(0),
    views: z.number().int().min(0),
    /** The name the Users & Roles list shows, or "Unknown". Filled in by the route. */
    organiser: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type EventRow = z.infer<typeof eventRow>;

/** A picture as staff see it: the link is private and works for five minutes. */
export const eventPicture = z
  .object({
    fileId: uuid,
    alt: z.string().nullable(),
    confirmed: z.boolean(),
    // Null for a support session and an unconfirmed picture, or when the link can't be made.
    url: z.string().nullable(),
  })
  .strict();
export type EventPicture = z.infer<typeof eventPicture>;

export const eventDetail = eventRow
  .extend({
    description: z.string().nullable(),
    tags: z.array(z.string()),
    postcode: z.string().nullable(),
    meetingLink: z.string().nullable(),
    requireRsvp: z.boolean(),
    externalTicketingUrl: z.string().nullable(),
    videoUrl: z.string().nullable(),
    publishAt: z.string().nullable(),
    /** On every answer that is one event, the RSVP report's included, as the next two are. */
    banner: eventPicture.nullable(),
    gallery: z.array(eventPicture).max(EVENT_GALLERY_MAX),
    announcement: announcementState.optional(),
  })
  .strict();
export type EventDetail = z.infer<typeof eventDetail>;

export const eventsListResponse = z
  .object({
    events: z.array(eventRow),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
    /** The community's saved time zone, which dates and times are read in; null when none is saved. */
    timeZone: z.string().nullable(),
    stats: z
      .object({
        total: z.number().int().min(0),
        upcoming: z.number().int().min(0),
        draft: z.number().int().min(0),
        completed: z.number().int().min(0),
      })
      .strict(),
    categories: z.array(z.string()),
  })
  .strict();
export type EventsListResponse = z.infer<typeof eventsListResponse>;

/** The Dashboard's read: the community only. Its time zone is Australia/Sydney, set by the server. */
export const eventsRecentBody = z.object({ communitySlug: slug }).strict();
export type EventsRecentBody = z.infer<typeof eventsRecentBody>;

export const eventRecentRow = z
  .object({
    id: uuid,
    title: z.string(),
    lifecycle: z.enum(EVENT_LIFECYCLES).nullable(),
    startDate: isoDate.nullable(),
    startTime: isoTime.nullable(),
    locationType: z.enum(EVENT_LOCATION_TYPES),
    address: z.string().nullable(),
    city: z.string().nullable(),
    capacity: z.number().int().min(1).max(EVENT_CAPACITY_MAX).nullable(),
    /** The name the Users & Roles list shows, or "Unknown". Filled in by the route. */
    organiser: z.string(),
  })
  .strict();
export type EventRecentRow = z.infer<typeof eventRecentRow>;

export const eventsRecentResponse = z
  .object({
    activeCount: z.number().int().min(0),
    startingThisMonth: z.number().int().min(0),
    events: z.array(eventRecentRow).max(3),
  })
  .strict()
  .refine((r) => r.startingThisMonth <= r.activeCount, { path: ["startingThisMonth"] });
export type EventsRecentResponse = z.infer<typeof eventsRecentResponse>;

export const eventsDeleteResponse = z.object({ deleted: z.literal(1) }).strict();
export type EventsDeleteResponse = z.infer<typeof eventsDeleteResponse>;

export const rsvpRow = z
  .object({
    id: uuid,
    kind: z.enum(RSVP_ROW_KINDS),
    name: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    status: z.enum(RSVP_STATUSES),
    appliedAt: isoDate,
    source: z.enum(RSVP_SOURCES),
  })
  .strict()
  .superRefine((row, ctx) => {
    if (row.kind === "removed" && (row.name !== null || row.email !== null || row.phone !== null)) {
      ctx.addIssue({ code: "custom", path: ["kind"], message: "removed_must_be_null" });
    }
  });
export type RsvpRow = z.infer<typeof rsvpRow>;

export const rsvpStats = z
  .object({
    total: z.number().int().min(0),
    attending: z.number().int().min(0),
    pending: z.number().int().min(0),
    maybe: z.number().int().min(0),
    declined: z.number().int().min(0),
    seatsLeft: z.number().int().min(0).nullable(),
  })
  .strict();
export type RsvpStats = z.infer<typeof rsvpStats>;

export const rsvpsListResponse = z
  .object({
    event: eventDetail,
    stats: rsvpStats,
    rsvps: z.array(rsvpRow),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
  })
  .strict();
export type RsvpsListResponse = z.infer<typeof rsvpsListResponse>;

export const eventRsvpsDeleteResponse = z.object({ deleted: z.literal(1) }).strict();
export type EventRsvpsDeleteResponse = z.infer<typeof eventRsvpsDeleteResponse>;

export const eventsErrorBody = z
  .object({
    error: z.enum(EVENT_HTTP_ERROR_CODES),
    /** The input a picture refusal belongs to. */
    field: z.enum(["banner", "gallery", "noChildrenConfirmed"]).optional(),
  })
  .strict();
export type EventsErrorBody = z.infer<typeof eventsErrorBody>;
