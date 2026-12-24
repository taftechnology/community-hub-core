import { z } from "zod";

// "Email this to your community" and "Notify people in the app" on bulletins, notices and events
// (specs 2026-12-23-announcement-email and 2026-12-24-push-and-inbox). The item routes carry each
// setting and its state.

const uuid = z.string().uuid();
const count = z.number().int().min(0);

export const ANNOUNCEMENT_AUDIENCES = ["everyone", "contacts", "all_groups", "groups"] as const;
export type AnnouncementAudience = (typeof ANNOUNCEMENT_AUDIENCES)[number];

export const ANNOUNCEMENT_ITEM_TYPES = ["bulletin", "notice", "event"] as const;
export type AnnouncementItemType = (typeof ANNOUNCEMENT_ITEM_TYPES)[number];

export const ANNOUNCEMENT_CHANNELS = ["email", "push"] as const;
export type AnnouncementChannel = (typeof ANNOUNCEMENT_CHANNELS)[number];

export const ANNOUNCEMENT_MAX_CONTACTS = 500;
export const ANNOUNCEMENT_MAX_GROUPS = 100;

const ID_LIMITS: Record<AnnouncementAudience, { min: number; max: number }> = {
  everyone: { min: 0, max: 0 },
  contacts: { min: 1, max: ANNOUNCEMENT_MAX_CONTACTS },
  all_groups: { min: 0, max: 0 },
  groups: { min: 1, max: ANNOUNCEMENT_MAX_GROUPS },
};

const audienceIds = z.array(uuid).max(ANNOUNCEMENT_MAX_CONTACTS).optional();

function idsFitAudience(
  body: { audience?: AnnouncementAudience | undefined; ids?: string[] | undefined },
  ctx: z.RefinementCtx,
): void {
  const refuse = (message: string) => ctx.addIssue({ code: "custom", path: ["ids"], message });
  if (body.audience === undefined) {
    if (body.ids !== undefined) {
      refuse("needs_audience");
    }
    return;
  }
  const ids = body.ids ?? [];
  const limit = ID_LIMITS[body.audience];
  if (ids.length < limit.min) {
    refuse("required");
  } else if (ids.length > limit.max) {
    refuse("too_many");
  } else if (new Set(ids.map((id) => id.toLowerCase())).size !== ids.length) {
    refuse("repeated");
  }
}

function withIds<
  T extends { audience?: AnnouncementAudience | undefined; ids?: string[] | undefined },
>(setting: T): T {
  return setting.audience === undefined ? setting : { ...setting, ids: setting.ids ?? [] };
}

/** The push switch and its own audience, under the same rules as email's. */
export const announcementPushSetting = z
  .object({
    on: z.boolean(),
    audience: z.enum(ANNOUNCEMENT_AUDIENCES).optional(),
    ids: audienceIds,
  })
  .strict()
  .superRefine(idsFitAudience)
  .transform(withIds);
export type AnnouncementPushSetting = z.infer<typeof announcementPushSetting>;

/**
 * What a save asks for. Leave `audience` out to keep the stored one, and `push` out to leave
 * everything about push as it is. With an audience, `ids` is always there after parsing: empty for
 * "everyone" and "all_groups".
 */
export const announcementSetting = z
  .object({
    email: z.boolean(),
    audience: z.enum(ANNOUNCEMENT_AUDIENCES).optional(),
    ids: audienceIds,
    push: announcementPushSetting.optional(),
  })
  .strict()
  .superRefine(idsFitAudience)
  .transform(withIds);
export type AnnouncementSetting = z.infer<typeof announcementSetting>;

/** The optional keys of every write that can queue or move an item's email or notification. */
export const announcementWriteFields = {
  announcement: announcementSetting.optional(),
  /** Staff were asked. Without it a write that would queue or move an email answers 409. */
  emailConfirmed: z.boolean().optional(),
  /** The same for a notification. Neither confirmation stands for the other. */
  pushConfirmed: z.boolean().optional(),
};

// ---- What a read says --------------------------------------------------------------------------

/** A contact or group someone chose. `label` is null when it can no longer be named. */
export const announcementChoice = z.object({ id: uuid, label: z.string().nullable() }).strict();
export type AnnouncementChoice = z.infer<typeof announcementChoice>;

/**
 * Who the email or notification is for. "hidden": people or groups were chosen, and the caller (no `people.view`,
 * or a support session) may not know who or how many.
 */
export const announcementAudienceState = z.discriminatedUnion("audience", [
  z.object({ audience: z.literal("everyone") }).strict(),
  z.object({ audience: z.literal("all_groups") }).strict(),
  z.object({ audience: z.literal("contacts"), contacts: z.array(announcementChoice) }).strict(),
  z.object({ audience: z.literal("groups"), groups: z.array(announcementChoice) }).strict(),
  z.object({ audience: z.literal("hidden") }).strict(),
]);
export type AnnouncementAudienceState = z.infer<typeof announcementAudienceState>;

/** Why an item's email or notification stopped. "withdrawn": the item stopped being live. */
export const ANNOUNCEMENT_STOP_REASONS = [
  "withdrawn",
  "suspended",
  "read_only",
  "no_plan",
  "expired",
] as const;
export type AnnouncementStopReason = (typeof ANNOUNCEMENT_STOP_REASONS)[number];

/**
 * Where the item's email, or its notification, has got to. A notification's counts are of phones.
 * - off: the switch is off and the item has not been live.
 * - on: the switch is on and the item is not live yet, with no time to name.
 * - waiting: it goes at `at`, to be shown in `timeZone`.
 * - sending, finished, stopped: what the sender did.
 * - never: the item went live without an email, and can't be emailed now.
 */
const progressStates = [
  z.object({ state: z.literal("off") }).strict(),
  z.object({ state: z.literal("on") }).strict(),
  z
    .object({
      state: z.literal("waiting"),
      at: z.string().datetime({ offset: true }),
      timeZone: z.string().min(1),
    })
    .strict(),
  z.object({ state: z.literal("sending"), sent: count, people: count }).strict(),
  z
    .object({
      state: z.literal("finished"),
      sent: count,
      failed: count,
      unsure: count,
      notSent: count,
    })
    .strict(),
  z
    .object({
      state: z.literal("stopped"),
      reason: z.enum(ANNOUNCEMENT_STOP_REASONS),
      sent: count,
      people: count,
    })
    .strict(),
  z.object({ state: z.literal("never") }).strict(),
] as const;
export const announcementProgress = z.discriminatedUnion("state", progressStates);
export type AnnouncementProgress = z.infer<typeof announcementProgress>;

/**
 * A notification's progress. When people or groups were chosen it has no number for any caller: a
 * count for one contact would tell staff whether that person uses the app. So "sending", "finished"
 * and "stopped" are answered only for everyone, and the `_uncounted` states stand for them.
 */
export const announcementPushProgress = z.discriminatedUnion("state", [
  ...progressStates,
  z.object({ state: z.literal("sending_uncounted") }).strict(),
  z.object({ state: z.literal("finished_uncounted") }).strict(),
  z
    .object({
      state: z.literal("stopped_uncounted"),
      reason: z.enum(ANNOUNCEMENT_STOP_REASONS),
    })
    .strict(),
]);
export type AnnouncementPushProgress = z.infer<typeof announcementPushProgress>;

const sectionFields = {
  /** False once the item has been live, and always for a support session. */
  canChange: z.boolean(),
  /** False while the service can't send on this channel. */
  sendingEnabled: z.boolean(),
  audience: announcementAudienceState,
  progress: announcementProgress,
};

/** The notification section of one item. */
export const announcementPushState = z
  .object({
    /** Whether the switch is on. */
    on: z.boolean(),
    ...sectionFields,
    progress: announcementPushProgress,
  })
  .strict();
export type AnnouncementPushState = z.infer<typeof announcementPushState>;

/** The email section of one item, with the notification section beside it. */
export const announcementState = z
  .object({
    /** Whether the email switch is on. */
    email: z.boolean(),
    ...sectionFields,
    push: announcementPushState,
  })
  .strict();
export type AnnouncementState = z.infer<typeof announcementState>;

/** A list row: enough for the list's own switch or Approve button to know whether to ask. */
export const announcementListSwitch = z
  .object({
    /** Whether the switch is on. */
    on: z.boolean(),
    /** True once the item has been live: going live again emails nobody. */
    settled: z.boolean(),
  })
  .strict();
export type AnnouncementListSwitch = z.infer<typeof announcementListSwitch>;

// ---- Refusals ----------------------------------------------------------------------------------

export const ANNOUNCEMENT_REFUSALS = [
  "announcement_needs_staff",
  "email_confirm_required",
  "push_confirm_required",
] as const;
export type AnnouncementRefusalError = (typeof ANNOUNCEMENT_REFUSALS)[number];

/** 409: nothing was saved. */
export const announcementRefusedBody = z.object({ error: z.enum(ANNOUNCEMENT_REFUSALS) }).strict();
export type AnnouncementRefusedBody = z.infer<typeof announcementRefusedBody>;

/** 409: a chosen contact, group or event can't be used. It does not say which. */
export const announcementAudienceUnknownBody = z
  .object({ error: z.literal("audience_unknown") })
  .strict();
export type AnnouncementAudienceUnknownBody = z.infer<typeof announcementAudienceUnknownBody>;

/** 409 on a count: a chosen audience of a notification has no count. */
export const announcementAudienceNotCountedBody = z
  .object({ error: z.literal("audience_not_counted") })
  .strict();
export type AnnouncementAudienceNotCountedBody = z.infer<typeof announcementAudienceNotCountedBody>;

// ---- POST /v1/announcements/audience-count -----------------------------------------------------

const chosenAudienceCountBody = z
  .object({
    communitySlug: z.string().min(1),
    channel: z.enum(ANNOUNCEMENT_CHANNELS).optional(),
    audience: z.enum(ANNOUNCEMENT_AUDIENCES),
    ids: audienceIds,
  })
  .strict()
  .superRefine(idsFitAudience)
  .transform((body) => ({ ...body, ids: body.ids ?? [] }));

const itemAudienceCountBody = z
  .object({
    communitySlug: z.string().min(1),
    channel: z.enum(ANNOUNCEMENT_CHANNELS).optional(),
    itemType: z.enum(ANNOUNCEMENT_ITEM_TYPES),
    itemId: uuid,
  })
  .strict();

/**
 * Either an audience being chosen, or an item's stored one, which the caller may not be able to
 * see: the answer is counts only. An item with no setting counts everyone. `channel` is "email"
 * when left out.
 */
export const announcementsAudienceCountBody = z.union([
  chosenAudienceCountBody,
  itemAudienceCountBody,
]);
export type AnnouncementsAudienceCountBody = z.input<typeof announcementsAudienceCountBody>;

export const announcementsAudienceCountResponse = z
  .object({
    /** How many would be emailed now. */
    recipients: count,
    /** How many are left out only because they unsubscribed. */
    unsubscribed: count,
    /** False while the service has sending switched off: a new item's form has no other way. */
    sendingEnabled: z.boolean(),
  })
  .strict();
export type AnnouncementsAudienceCountResponse = z.infer<typeof announcementsAudienceCountResponse>;

/** The answer for `channel: "push"`, which counts everyone who turned notifications on. */
export const announcementsPushCountResponse = z
  .object({
    phones: count,
    /** False while notifications can't be sent for this community. */
    sendingEnabled: z.boolean(),
  })
  .strict();
export type AnnouncementsPushCountResponse = z.infer<typeof announcementsPushCountResponse>;
