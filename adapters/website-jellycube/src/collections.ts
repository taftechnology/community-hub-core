import { EVENT_GALLERY_MAX, EVENT_LOCATION_TYPES } from "@community-hub/contracts/events";
import { NOTICE_CATEGORIES, NOTICE_PRIORITIES } from "@community-hub/contracts/notices";
import type { HostCollectionDefinition } from "@jellycube/server";

/** What a collection says about itself. The reads behind it belong to `apps/api`. */
export type CollectionShape = Pick<HostCollectionDefinition, "label" | "hasBody" | "fields">;

/** Jellycube has no "list of pictures" field, so a gallery is numbered pairs. */
const galleryFields = Array.from({ length: EVENT_GALLERY_MAX }, (_, index) => [
  { name: `gallery${index + 1}`, type: "image", label: `Gallery picture ${index + 1}` },
  { name: `galleryAlt${index + 1}`, type: "text", label: `Gallery description ${index + 1}` },
]).flat();

/** 48 fields. Jellycube allows 50. */
const events: CollectionShape = {
  label: "Events",
  hasBody: true,
  fields: [
    { name: "title", type: "text", required: true },
    { name: "eventId", type: "text", required: true, label: "Event ID" },
    { name: "startDate", type: "date", required: true, label: "Start date" },
    { name: "endDate", type: "date", label: "End date" },
    { name: "startTime", type: "text", label: "Start time" },
    { name: "endTime", type: "text", label: "End time" },
    { name: "time", type: "text" },
    {
      name: "locationType",
      type: "choice",
      label: "Location type",
      options: [...EVENT_LOCATION_TYPES],
    },
    { name: "location", type: "text" },
    { name: "address", type: "text" },
    { name: "city", type: "text" },
    { name: "state", type: "text" },
    { name: "postcode", type: "text" },
    { name: "onlinePlatform", type: "text", label: "Online platform" },
    { name: "meetingLink", type: "url", label: "Meeting link" },
    { name: "ticketsUrl", type: "url", label: "Tickets link" },
    { name: "videoUrl", type: "url", label: "Video link" },
    { name: "capacity", type: "number" },
    { name: "requireRsvp", type: "boolean", label: "RSVP needed" },
    { name: "categories", type: "tags" },
    { name: "tags", type: "tags" },
    { name: "summary", type: "text" },
    { name: "image", type: "image" },
    { name: "imageAlt", type: "text", label: "Image description" },
    ...galleryFields,
  ],
};

const notices: CollectionShape = {
  label: "Notices",
  hasBody: true,
  fields: [
    { name: "title", type: "text", required: true },
    { name: "date", type: "date", required: true },
    { name: "category", type: "choice", options: [...NOTICE_CATEGORIES] },
    { name: "priority", type: "choice", options: [...NOTICE_PRIORITIES] },
    { name: "pinned", type: "boolean" },
    { name: "link", type: "url" },
    { name: "summary", type: "text" },
  ],
};

const bulletins: CollectionShape = {
  label: "Bulletins",
  hasBody: true,
  fields: [
    { name: "title", type: "text", required: true },
    { name: "date", type: "date", required: true },
    { name: "kind", type: "choice", options: ["pdf", "text"] },
    { name: "pdfUrl", type: "url", label: "PDF link" },
    { name: "summary", type: "text" },
  ],
};

/** The words of `faith-church`, the only pack. The SDK takes one label for all communities. */
export const SERVICE_TIMES_TITLE = "Mass Times";

const serviceTimes: CollectionShape = {
  label: SERVICE_TIMES_TITLE,
  hasBody: true,
  fields: [{ name: "title", type: "text", required: true }],
};

export const WEBSITE_COLLECTIONS = {
  "engagement.events": events,
  "engagement.notices": notices,
  "engagement.bulletins": bulletins,
  "engagement.service_times": serviceTimes,
} as const satisfies Readonly<Record<string, CollectionShape>>;

export type WebsiteCollectionKey = keyof typeof WEBSITE_COLLECTIONS;
