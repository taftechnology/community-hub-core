import { z } from "zod";

const slug = z.string().min(1);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

export const LIFE_EVENT_TYPES = [
  "baptism",
  "first_communion",
  "marriage",
  "funeral",
  "birth",
  "death",
  "graduation",
  "anniversary",
  "other",
] as const;

export type LifeEventType = (typeof LIFE_EVENT_TYPES)[number];

export const lifeEventTypeSchema = z.enum(LIFE_EVENT_TYPES);

// The event's photos after the save, in order. Left out, its photos stay as they are.
const photoFields = {
  photos: z.array(uuid).max(12).optional(),
  // The promise that no child can be seen. Asked for when a photo is new to the event.
  noChildrenConfirmed: z.literal(true).optional(),
};

function isValidLifeEventDate(val: string): boolean {
  const match = DATE_REGEX.exec(val);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999) return false;

  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return false;
  }

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Australia/Sydney",
    calendar: "gregory",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const nowYear = Number(parts.find((p) => p.type === "year")?.value);
  const nowMonth = Number(parts.find((p) => p.type === "month")?.value);
  const nowDay = Number(parts.find((p) => p.type === "day")?.value);

  if (year > nowYear) return false;
  if (year === nowYear && month > nowMonth) return false;
  if (year === nowYear && month === nowMonth && day > nowDay) return false;

  return true;
}

export const lifeEventDateSchema = z
  .string()
  .regex(DATE_REGEX, "Invalid date format, expected YYYY-MM-DD")
  .refine(isValidLifeEventDate, "Date must be a calendar date between 1900 and today");

const lifeEventTitleSchema = z.string().trim().min(1).max(200);

// deleted asks for the hidden events that can still be restored, in place of the visible ones.
const deletedFlag = z.literal(true).optional();

export const listLifeEventsBody = z
  .object({
    communitySlug: slug,
    personId: uuid,
    deleted: deletedFlag,
  })
  .strict();

export const listFamilyLifeEventsBody = z
  .object({
    communitySlug: slug,
    householdId: uuid,
    deleted: deletedFlag,
  })
  .strict();

// What the list route takes: a person or a family, never both.
export const listLifeEventsRouteBody = z.union([listLifeEventsBody, listFamilyLifeEventsBody]);

const lifeEventVersionBody = z
  .object({
    communitySlug: slug,
    eventId: uuid,
    version: z.number().int().positive(),
  })
  .strict();

export const deleteLifeEventBody = lifeEventVersionBody;
export const restoreLifeEventBody = lifeEventVersionBody;

const createLifeEventFields = {
  communitySlug: slug,
  title: lifeEventTitleSchema,
  type: lifeEventTypeSchema,
  date: lifeEventDateSchema,
  place: z.string().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
  ...photoFields,
};

// An event is a person's or a family's: exactly one of the two ids. Each shape is strict, so a
// body that names both, or neither, matches neither.
export const createLifeEventBody = z.union([
  z.object({ ...createLifeEventFields, personId: uuid }).strict(),
  z.object({ ...createLifeEventFields, householdId: uuid }).strict(),
]);

export const updateLifeEventBody = z
  .object({
    communitySlug: slug,
    eventId: uuid,
    version: z.number().int().positive(),
    title: lifeEventTitleSchema,
    type: lifeEventTypeSchema,
    date: lifeEventDateSchema,
    place: z.string().max(200).nullable().optional(),
    notes: z.string().max(2000).nullable().optional(),
    ...photoFields,
  })
  .strict();

// The photos of one event.
export const listLifeEventPhotosBody = z.object({ communitySlug: slug, eventId: uuid }).strict();

export type ListLifeEventPhotosBody = z.infer<typeof listLifeEventPhotosBody>;
export type ListLifeEventsBody = z.infer<typeof listLifeEventsBody>;
export type ListFamilyLifeEventsBody = z.infer<typeof listFamilyLifeEventsBody>;
export type ListLifeEventsRouteBody = z.infer<typeof listLifeEventsRouteBody>;
export type CreateLifeEventBody = z.infer<typeof createLifeEventBody>;
export type UpdateLifeEventBody = z.infer<typeof updateLifeEventBody>;
export type DeleteLifeEventBody = z.infer<typeof deleteLifeEventBody>;
export type RestoreLifeEventBody = z.infer<typeof restoreLifeEventBody>;

export const lifeEventItemSchema = z
  .object({
    eventId: uuid,
    version: z.number().int().positive(),
    // Null for an event saved before events had titles.
    title: z.string().nullable(),
    type: lifeEventTypeSchema,
    date: z.string().regex(DATE_REGEX),
    place: z.string().nullable(),
    notes: z.string().nullable(),
    photoCount: z.number().int().nonnegative(),
    // A short-lived private link. Null when there is no photo or no link can be made.
    firstPhotoUrl: z.string().url().nullable(),
  })
  .strict();

// A child's life event in the list: the id, and the version a write needs. Its title, type, date,
// place and notes are read one at a time through the Community Admin's View (ADR 0017).
export const minorLifeEventItemSchema = z
  .object({
    eventId: uuid,
    version: z.number().int().positive(),
  })
  .strict();

export const listLifeEventsResponse = z
  .object({
    items: z.array(z.union([lifeEventItemSchema, minorLifeEventItemSchema])),
  })
  .strict();

// An event in a family's list: the whole family's, or one adult's by their id. A child's event is
// never in this list. truncated says that older events were left out.
export const familyLifeEventItemSchema = lifeEventItemSchema.extend({
  subject: z.union([z.literal("family"), uuid]),
});

export const listFamilyLifeEventsResponse = z
  .object({
    items: z.array(familyLifeEventItemSchema).max(200),
    truncated: z.boolean(),
  })
  .strict();

export const createLifeEventResponse = z
  .object({
    eventId: uuid,
    version: z.number().int().positive(),
  })
  .strict();

export const updateLifeEventResponse = z
  .object({
    version: z.number().int().positive(),
  })
  .strict();

export type LifeEventItem = z.infer<typeof lifeEventItemSchema>;
export type MinorLifeEventItem = z.infer<typeof minorLifeEventItemSchema>;
export type ListLifeEventsResponse = z.infer<typeof listLifeEventsResponse>;
export type FamilyLifeEventItem = z.infer<typeof familyLifeEventItemSchema>;
export type ListFamilyLifeEventsResponse = z.infer<typeof listFamilyLifeEventsResponse>;
export type CreateLifeEventResponse = z.infer<typeof createLifeEventResponse>;
export type UpdateLifeEventResponse = z.infer<typeof updateLifeEventResponse>;

export const listLifeEventPhotosResponse = z
  .object({
    photos: z.array(z.object({ fileId: uuid, url: z.string().url().nullable() }).strict()).max(12),
  })
  .strict();

// The body of a 422 from a save that names photos.
export const lifeEventPhotoRefusal = z
  .object({
    error: z.enum(["no_children_confirmation", "photo_unusable", "photo_not_allowed"]),
  })
  .strict();

export type ListLifeEventPhotosResponse = z.infer<typeof listLifeEventPhotosResponse>;
export type LifeEventPhotoRefusal = z.infer<typeof lifeEventPhotoRefusal>;
