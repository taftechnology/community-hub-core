import { z } from "zod";

// Communication -> Broadcast Messages (spec 2026-12-23-broadcast-messages). Every route is a POST
// with a JSON body. No answer holds a recipient's id or address: only counts, and the sender's
// name.

const uuid = z.string().uuid();
const slug = z.string().min(1);
const count = z.number().int().min(0);

export const BROADCAST_STATUSES = ["scheduled", "sending", "sent", "stopped"] as const;
export type BroadcastStatus = (typeof BROADCAST_STATUSES)[number];

/** Why the sender stopped a message. A message staff deleted is not answered at all. */
export const BROADCAST_STOP_REASONS = [
  "suspended",
  "read_only",
  "no_plan",
  "expired",
  "event_deleted",
] as const;
export type BroadcastStopReason = (typeof BROADCAST_STOP_REASONS)[number];

export const broadcastsListBody = z
  .object({
    communitySlug: slug,
    status: z.enum(BROADCAST_STATUSES).optional(),
    /** The `nextCursor` of the page before. */
    cursor: uuid.optional(),
  })
  .strict();
export type BroadcastsListBody = z.infer<typeof broadcastsListBody>;

const oneBroadcastBody = z.object({ communitySlug: slug, id: uuid }).strict();
export const broadcastsReadBody = oneBroadcastBody;
export const broadcastsDeleteBody = oneBroadcastBody;
export type BroadcastsOneBody = z.infer<typeof oneBroadcastBody>;

/**
 * For the contacts with an Active membership. It takes no ids, and can't be given with an event.
 */
const membersAudience = z.literal("members").optional();
const oneAudience = (body: { eventId?: string | undefined; audience?: "members" | undefined }) =>
  body.eventId === undefined || body.audience === undefined;

export const broadcastsAudienceCountBody = z
  .object({
    communitySlug: slug,
    /** For the people who RSVP'd to this event. With neither, for everyone. */
    eventId: uuid.optional(),
    audience: membersAudience,
  })
  .strict()
  .refine(oneAudience);
export type BroadcastsAudienceCountBody = z.infer<typeof broadcastsAudienceCountBody>;

/** A day that is on the calendar, and a time on the community's clock. */
const schedule = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((value) => {
        const at = new Date(`${value}T00:00:00.000Z`);
        return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(value);
      }),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  })
  .strict();

/**
 * The text's limits (1 to 150 and 1 to 10,000 characters, counted after trimming) are the module's
 * to check: a limit here would count UTF-16 units. The body's size is capped by the service.
 */
export const broadcastsCreateBody = z
  .object({
    communitySlug: slug,
    /** Made by the browser for this message, so a double click or a retry queues it once. */
    clientKey: uuid,
    subject: z.string(),
    body: z.string(),
    /** Null to send now. */
    schedule: schedule.nullable(),
    /** For the people who RSVP'd to this event. With neither, for everyone. */
    eventId: uuid.optional(),
    audience: membersAudience,
  })
  .strict()
  .refine(oneAudience);
export type BroadcastsCreateBody = z.infer<typeof broadcastsCreateBody>;

/** Who a message was for. `eventTitle` is null once the event is gone. */
export const broadcastAudience = z.discriminatedUnion("audience", [
  z.object({ audience: z.literal("everyone") }).strict(),
  z.object({ audience: z.literal("event_rsvps"), eventTitle: z.string().nullable() }).strict(),
  z.object({ audience: z.literal("members") }).strict(),
]);
export type BroadcastAudienceState = z.infer<typeof broadcastAudience>;

export const broadcastRow = z
  .object({
    id: uuid,
    status: z.enum(BROADCAST_STATUSES),
    stopReason: z.enum(BROADCAST_STOP_REASONS).nullable(),
    subject: z.string(),
    /** The staff member's name, or "Unknown". Never an address. */
    sender: z.string(),
    /** An instant. For "send now", when it was queued. */
    scheduledAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    /** While sending, `notSent` includes the people still waiting. */
    counts: z
      .object({ people: count, sent: count, failed: count, unsure: count, notSent: count })
      .strict(),
    /** On list rows and on one message. */
    audience: broadcastAudience.optional(),
  })
  .strict();
export type BroadcastRow = z.infer<typeof broadcastRow>;

export const broadcastDetail = broadcastRow
  .extend({
    body: z.string(),
    /** How many may already have it (sent, unsure and in hand), for the delete confirm step. */
    mayHaveIt: count,
  })
  .strict();
export type BroadcastDetail = z.infer<typeof broadcastDetail>;

export const broadcastsListResponse = z
  .object({
    broadcasts: z.array(broadcastRow),
    nextCursor: uuid.nullable(),
    /** The cards, over every message still in the history, whatever the filter. */
    totals: z.object({ total: count, sent: count, scheduled: count }).strict(),
    /** False while the service has sending switched off: `create` then answers 503. */
    sendingEnabled: z.boolean(),
    /** The time zone a schedule's date and time are read in. */
    timeZone: z.string(),
  })
  .strict();
export type BroadcastsListResponse = z.infer<typeof broadcastsListResponse>;

export const broadcastsAudienceCountResponse = z
  .object({
    /** How many people would get it now. */
    recipients: count,
    /** How many are left out only because they unsubscribed. */
    unsubscribed: count,
  })
  .strict();
export type BroadcastsAudienceCountResponse = z.infer<typeof broadcastsAudienceCountResponse>;

export const broadcastsCreateResponse = z
  .object({
    id: uuid,
    /** False when this `clientKey` had already made the message. */
    created: z.boolean(),
  })
  .strict();
export type BroadcastsCreateResponse = z.infer<typeof broadcastsCreateResponse>;

export const broadcastsDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export type BroadcastsDeleteResponse = z.infer<typeof broadcastsDeleteResponse>;

// ---- POST /v1/broadcasts/month-count, for the Dashboard card ----------------------------------

export const broadcastsMonthCountBody = z.object({ communitySlug: slug }).strict();
export type BroadcastsMonthCountBody = z.infer<typeof broadcastsMonthCountBody>;

export const broadcastsMonthCountResponse = z
  .object({
    /** Messages that started this month in the community's time zone. Announcements don't count. */
    count,
  })
  .strict();
export type BroadcastsMonthCountResponse = z.infer<typeof broadcastsMonthCountResponse>;
