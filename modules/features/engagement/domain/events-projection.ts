import type { EventLocationType } from "./events.js";

/** Public-class event columns. The projection test ties this list to the manifest. */
export const PUBLIC_EVENT_COLUMNS = [
  "title",
  "description",
  "categories",
  "tags",
  "start_date",
  "start_time",
  "end_date",
  "end_time",
  "location_type",
  "address",
  "city",
  "state",
  "postcode",
  "online_platform",
  "meeting_link",
  "capacity",
  "require_rsvp",
  "external_ticketing_url",
  "video_url",
] as const;

/**
 * Columns read only to build or filter the public item. None is returned as stored, except `id`,
 * which is the opaque event id.
 */
export const PUBLIC_EVENT_STRUCTURAL_COLUMNS = ["id", "status", "publish_at"] as const;

/**
 * The one field of the item that is not a `public` column, returned on purpose: `id` is the
 * opaque event id (classed `internal` like every id, and returned as the notices projection
 * returns its own).
 */
export const PUBLIC_EVENT_DERIVED = ["id"] as const;

/** The public-class picture column. */
export const PUBLIC_EVENT_PICTURE_COLUMNS = ["alt"] as const;

/** Read to place and address a picture. The key leaves only as part of its CDN address. */
export const PUBLIC_EVENT_PICTURE_STRUCTURAL_COLUMNS = [
  "event_id",
  "role",
  "position",
  "public_object_key",
] as const;

export interface EventPictureSourceRow {
  readonly event_id: string;
  readonly role: "banner" | "gallery";
  readonly position: number;
  readonly alt: string | null;
  /** Null until the event is live: such a picture is never listed. */
  readonly public_object_key: string | null;
}

export interface EventPictureSources {
  /** Without an https one the pictures are left out. */
  readonly publicBaseUrl: string;
  readonly pictures: readonly EventPictureSourceRow[];
}

export interface PublicEventPicture {
  readonly url: string;
  readonly alt?: string;
}

/** What the projection reads. A row from the database carries more; none of it is used. */
export interface EventSourceRow {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly categories: readonly string[];
  readonly tags: readonly string[];
  /** YYYY-MM-DD, or null on a draft. */
  readonly start_date: string | null;
  /** HH:MM, or null. */
  readonly start_time: string | null;
  /** YYYY-MM-DD, or null on a draft. */
  readonly end_date: string | null;
  /** HH:MM, or null. */
  readonly end_time: string | null;
  readonly location_type: EventLocationType;
  readonly address: string | null;
  readonly city: string | null;
  readonly state: string | null;
  readonly postcode: string | null;
  readonly online_platform: string | null;
  readonly meeting_link: string | null;
  readonly capacity: number | null;
  readonly require_rsvp: boolean;
  readonly external_ticketing_url: string | null;
  readonly video_url: string | null;
  readonly status: string;
  readonly publish_at: Date | null;
}

export interface PublicEvent {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly categories: readonly string[];
  readonly tags: readonly string[];
  readonly startDate: string;
  readonly startTime?: string;
  readonly endDate: string;
  readonly endTime?: string;
  readonly locationType: EventLocationType;
  readonly address?: string;
  readonly city?: string;
  readonly state?: string;
  readonly postcode?: string;
  readonly onlinePlatform?: string;
  readonly meetingLink?: string;
  readonly capacity?: number;
  readonly requireRsvp: boolean;
  readonly externalTicketingUrl?: string;
  readonly videoUrl?: string;
  readonly banner?: PublicEventPicture;
  readonly gallery?: readonly PublicEventPicture[];
}

interface MutablePublicEvent {
  id: string;
  title: string;
  description?: string;
  categories: string[];
  tags: string[];
  startDate: string;
  startTime?: string;
  endDate: string;
  endTime?: string;
  locationType: EventLocationType;
  address?: string;
  city?: string;
  state?: string;
  postcode?: string;
  onlinePlatform?: string;
  meetingLink?: string;
  capacity?: number;
  requireRsvp: boolean;
  externalTicketingUrl?: string;
  videoUrl?: string;
  banner?: PublicEventPicture;
  gallery?: PublicEventPicture[];
}

/** An event's pictures, built field by field. Absent keys when it has none to show. */
function addPictures(item: MutablePublicEvent, sources: EventPictureSources): void {
  if (!sources.publicBaseUrl.startsWith("https://")) {
    return;
  }
  const base = sources.publicBaseUrl.replace(/\/+$/, "");
  const shown = sources.pictures
    .filter((row) => row.event_id === item.id && row.public_object_key !== null)
    .sort((a, b) => a.position - b.position);
  const gallery: PublicEventPicture[] = [];
  for (const row of shown) {
    const picture = {
      url: `${base}/${row.public_object_key}`,
      ...(row.alt === null ? {} : { alt: row.alt }),
    };
    if (row.role === "banner") {
      item.banner = picture;
    } else {
      gallery.push(picture);
    }
  }
  if (gallery.length > 0) {
    item.gallery = gallery;
  }
}

function compareStartTime(a: string | undefined, b: string | undefined): number {
  if (a === b) {
    return 0;
  }
  if (a === undefined) {
    return 1;
  }
  if (b === undefined) {
    return -1;
  }
  return a < b ? -1 : 1;
}

/**
 * The `engagement.events` collection: live events that have not ended, built field by field. A
 * row is never spread, so a new column cannot reach the open web by accident. An event is live
 * when its status is `published`, `publish_at` is not after `now`, and its end date is `today`
 * or later (in the reader's time zone).
 *
 * Order: soonest first (`startDate` ascending, `startTime` ascending with nulls last, then `id`).
 */
export function toPublicEvents(
  rows: readonly EventSourceRow[],
  now: Date,
  today: string,
  media?: EventPictureSources,
): PublicEvent[] {
  const items: PublicEvent[] = [];
  const nowMs = now.getTime();

  for (const row of rows) {
    if (row.status !== "published") {
      continue;
    }
    if (row.publish_at === null || row.publish_at.getTime() > nowMs) {
      continue;
    }
    if (row.start_date === null || row.end_date === null || row.end_date < today) {
      continue;
    }

    const item: MutablePublicEvent = {
      id: row.id,
      title: row.title,
      categories: [...row.categories],
      tags: [...row.tags],
      startDate: row.start_date,
      endDate: row.end_date,
      locationType: row.location_type,
      requireRsvp: row.require_rsvp,
    };

    if (row.description !== null) {
      item.description = row.description;
    }
    if (row.start_time !== null) {
      item.startTime = row.start_time;
    }
    if (row.end_time !== null) {
      item.endTime = row.end_time;
    }
    if (row.location_type === "physical" || row.location_type === "hybrid") {
      if (row.address !== null) {
        item.address = row.address;
      }
      if (row.city !== null) {
        item.city = row.city;
      }
      if (row.state !== null) {
        item.state = row.state;
      }
      if (row.postcode !== null) {
        item.postcode = row.postcode;
      }
    }
    if (row.location_type === "online" || row.location_type === "hybrid") {
      if (row.online_platform !== null) {
        item.onlinePlatform = row.online_platform;
      }
      if (row.meeting_link !== null) {
        item.meetingLink = row.meeting_link;
      }
    }
    if (row.capacity !== null) {
      item.capacity = row.capacity;
    }
    if (row.external_ticketing_url !== null) {
      item.externalTicketingUrl = row.external_ticketing_url;
    }
    if (row.video_url !== null) {
      item.videoUrl = row.video_url;
    }

    if (media !== undefined) {
      addPictures(item, media);
    }
    items.push(item);
  }

  items.sort((a, b) => {
    if (a.startDate !== b.startDate) {
      return a.startDate < b.startDate ? -1 : 1;
    }
    const timeCmp = compareStartTime(a.startTime, b.startTime);
    if (timeCmp !== 0) {
      return timeCmp;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return items;
}
