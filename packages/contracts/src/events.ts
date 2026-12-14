import { z } from "zod";

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

const EVENT_LINK_MAX = 2_048;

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

/**
 * One item of the `engagement.events` collection (architecture 15.5). An allow-list: the nineteen
 * public columns of `app.events` plus the opaque `id` (`internal`, returned on purpose as the
 * item id). Draft, scheduled and completed events are never items, and there is no image, banner,
 * gallery, organiser or RSVP count field.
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
  })
  .strict();
export type EventsCollectionItem = z.infer<typeof eventsCollectionItem>;
