import { z } from "zod";

const uuid = z.string().uuid();
const slug = z.string().min(1);

/** Laravel's nine denominations. A profile field only: the community type still drives the pack. */
export const COMMUNITY_DENOMINATIONS = [
  "Catholic",
  "Protestant",
  "Orthodox",
  "Baptist",
  "Methodist",
  "Lutheran",
  "Presbyterian",
  "Episcopal",
  "Other",
] as const;
export type CommunityDenomination = (typeof COMMUNITY_DENOMINATIONS)[number];

/** The field limits of the spec's panel table, in characters. */
export const COMMUNITY_INFO_LIMITS = {
  siteTitle: 120,
  siteDescription: 500,
  missionStatement: 1000,
  description: 5000,
  physicalAddress: 300,
  mailingAddress: 300,
  phone: 40,
  emergencyPhone: 40,
  fax: 40,
  generalEmail: 254,
  website: 300,
} as const;

/** The most characters the strict body parser accepts in a text field, whatever its own limit. */
const RAW_MAX = 20_000;

/** The fields of the form, in the order the panel shows them. */
export const COMMUNITY_INFO_FIELDS = [
  "siteTitle",
  "siteDescription",
  "denomination",
  "missionStatement",
  "description",
  "physicalAddress",
  "mailingAddress",
  "phone",
  "emergencyPhone",
  "fax",
  "generalEmail",
  "website",
  "timeZone",
  "logo",
] as const;
export type CommunityInfoField = (typeof COMMUNITY_INFO_FIELDS)[number];

export const COMMUNITY_INFO_LOGO_MAX_BYTES = 2 * 1024 * 1024;
export const COMMUNITY_INFO_LOGO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

const text = z.string().max(RAW_MAX);
const optionalText = text.nullable();

// ---- POST /v1/community-info/get -------------------------------------------------------------

export const communityInfoGetBody = z.object({ communitySlug: slug }).strict();
export type CommunityInfoGetBody = z.infer<typeof communityInfoGetBody>;

export const communityInfoProfile = z
  .object({
    siteTitle: z.string(),
    siteDescription: z.string().nullable(),
    denomination: z.enum(COMMUNITY_DENOMINATIONS).nullable(),
    missionStatement: z.string().nullable(),
    description: z.string().nullable(),
    physicalAddress: z.string().nullable(),
    mailingAddress: z.string().nullable(),
    phone: z.string().nullable(),
    emergencyPhone: z.string().nullable(),
    fax: z.string().nullable(),
    generalEmail: z.string().nullable(),
    website: z.string().nullable(),
    timeZone: z.string(),
    /** The logo's file id, or null. The file is public once the profile is saved. */
    logoFileId: uuid.nullable(),
    /** The public address of the logo's published copy, or null. */
    logoUrl: z.string().url().nullable(),
    version: z.number().int().min(1),
    updatedAt: z.string(),
  })
  .strict();
export type CommunityInfoProfile = z.infer<typeof communityInfoProfile>;

/** `profile` is null before the first save. `opsName` starts the form's Site Title. */
export const communityInfoGetResponse = z
  .object({
    profile: communityInfoProfile.nullable(),
    opsName: z.string().nullable(),
  })
  .strict();
export type CommunityInfoGetResponse = z.infer<typeof communityInfoGetResponse>;

// ---- POST /v1/community-info/save ------------------------------------------------------------

// Every field is in the body, a missing one is a refusal, and an unknown key is a refusal. The body
// parser checks types and a generous size; the limits, the formats and their messages belong to the
// domain, so each invalid field is named beside its own message.
export const communityInfoSaveBody = z
  .object({
    communitySlug: slug,
    /** The version the editor loaded, or null for the first save. */
    version: z.number().int().min(1).nullable(),
    siteTitle: text,
    siteDescription: optionalText,
    denomination: optionalText,
    missionStatement: optionalText,
    description: optionalText,
    physicalAddress: optionalText,
    mailingAddress: optionalText,
    phone: optionalText,
    emergencyPhone: optionalText,
    fax: optionalText,
    generalEmail: optionalText,
    website: optionalText,
    timeZone: text,
    logoFileId: uuid.nullable(),
  })
  .strict();
export type CommunityInfoSaveBody = z.infer<typeof communityInfoSaveBody>;

export const communityInfoSaveResponse = communityInfoProfile;
export type CommunityInfoSaveResponse = z.infer<typeof communityInfoSaveResponse>;

/** 400: each invalid field, with a fixed message that holds no value. */
export const communityInfoFieldErrors = z
  .object({
    error: z.literal("invalid"),
    fields: z.partialRecord(z.enum(COMMUNITY_INFO_FIELDS), z.string()),
  })
  .strict();
export type CommunityInfoFieldErrors = z.infer<typeof communityInfoFieldErrors>;

/** 409: someone else saved first, or two first saves crossed. */
export const communityInfoConflict = z.object({ error: z.literal("version_conflict") }).strict();
export type CommunityInfoConflict = z.infer<typeof communityInfoConflict>;
