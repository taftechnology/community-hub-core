import { z } from "zod";

// The App Registry (architecture §13, spec 2026-12-16-app-registry). The public directory
// responses carry no personal data. The ops bodies are POSTs on fixed paths with ids in the body.

const uuid = z.string().uuid();
const ticketReference = z.string().regex(/^[A-Za-z0-9-]{3,32}$/);

export const APP_KEY_PATTERN = /^[a-z0-9-]{3,40}$/;
export const APP_VERSION_PATTERN = /^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$/;
const TYPE_KEY_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const BUNDLE_ID_PATTERN = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/;

/** The eight Australian states and territories a listing may name. */
export const AU_STATES = ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"] as const;
export type AuState = (typeof AU_STATES)[number];

export const APP_LISTING_STATUSES = ["draft", "live", "hidden"] as const;
export type AppListingStatus = (typeof APP_LISTING_STATUSES)[number];

/** Every error code the ops routes answer with, beside the status. */
export const APP_REGISTRY_ERROR_CODES = [
  "community_not_eligible",
  "entitlement_missing",
  "community_suspended",
  "location_required",
  "unknown_community_type",
  "alias_taken",
  "version_conflict",
] as const;
export type AppRegistryErrorCode = (typeof APP_REGISTRY_ERROR_CODES)[number];

// ---------------------------------------------------------------------------------------------
// The public directory
// ---------------------------------------------------------------------------------------------

export const appDirectoryQuery = z.strictObject({
  app: z.string().regex(APP_KEY_PATTERN),
});

export const appInfoResponse = z.strictObject({
  key: z.string(),
  name: z.string(),
  mode: z.literal("directory"),
  region: z.literal("au"),
  communityTypes: z.array(z.string()),
  minSupportedVersion: z.string(),
});
export type AppInfoResponse = z.infer<typeof appInfoResponse>;

export const directoryCommunity = z.strictObject({
  id: uuid,
  slug: z.string(),
  name: z.string(),
  type: z.string(),
  region: z.literal("au"),
  logoUrl: z.string().nullable(),
  suburb: z.string(),
  state: z.enum(AU_STATES),
  postcode: z.string().nullable(),
  address: z.string().nullable(),
  latitude: z.number(),
  longitude: z.number(),
  verified: z.boolean(),
  siteUrl: z.string(),
  apiUrl: z.string(),
});
export type DirectoryCommunity = z.infer<typeof directoryCommunity>;

export const appCommunitiesResponse = z.strictObject({
  communities: z.array(directoryCommunity),
});
export type AppCommunitiesResponse = z.infer<typeof appCommunitiesResponse>;

/**
 * One row of the Website Control Panel's `GET /api/v1/communities`, which the installed Parish Hub
 * app reads. Field names and types come from a live response; the values here are the registry's.
 * `address` and `city` are never null (the app lower-cases them); coordinates are strings;
 * `is_verified` is 0 or 1.
 */
export const legacyCommunity = z.strictObject({
  id: z.string(),
  name: z.string(),
  slug: z.string(),
  type: z.string(),
  description: z.string(),
  site_url: z.string(),
  api_url: z.string(),
  address: z.string(),
  city: z.string(),
  state: z.enum(AU_STATES),
  country: z.literal("Australia"),
  latitude: z.string(),
  longitude: z.string(),
  is_verified: z.union([z.literal(0), z.literal(1)]),
  logo: z.null(),
  logo_url: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});
export type LegacyCommunity = z.infer<typeof legacyCommunity>;

export const legacyCommunitiesResponse = z.array(legacyCommunity);

// ---------------------------------------------------------------------------------------------
// The ops console: apps
// ---------------------------------------------------------------------------------------------

const appName = z.string().min(1).max(60);
const appKey = z.string().regex(APP_KEY_PATTERN);
const appAliases = z.array(appKey).max(10);
const appCommunityTypes = z.array(z.string().regex(TYPE_KEY_PATTERN)).min(1).max(10);
const appVertical = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/);
const appMinVersion = z.string().regex(APP_VERSION_PATTERN);
const bundleId = z.string().max(155).regex(BUNDLE_ID_PATTERN);
const appBundleIds = z.strictObject({
  ios: bundleId.optional(),
  android: bundleId.optional(),
});
const pushAppId = z.string().min(1).max(64).nullable();

// What an app form carries, except the key (which is set once, at creation).
const appFields = {
  name: appName,
  aliases: appAliases,
  region: z.literal("au"),
  communityTypes: appCommunityTypes,
  vertical: appVertical,
  bundleIds: appBundleIds,
  pushAppId,
  minSupportedVersion: appMinVersion,
};

export const opsAppsListBody = z.strictObject({});
export const opsAppGetBody = z.strictObject({ appId: uuid });
export const opsAppCreateBody = z.strictObject({
  ticketReference,
  key: appKey,
  ...appFields,
});
export const opsAppUpdateBody = z.strictObject({
  ticketReference,
  appId: uuid,
  version: z.number().int().min(1),
  ...appFields,
});

export const opsAppSummary = z.strictObject({
  id: uuid,
  key: z.string(),
  name: z.string(),
  mode: z.literal("directory"),
  region: z.literal("au"),
  communityTypes: z.array(z.string()),
  liveListings: z.number().int().nonnegative(),
});
export const opsAppsListResponse = z.strictObject({ apps: z.array(opsAppSummary) });

export const opsAppDetail = z.strictObject({
  id: uuid,
  key: z.string(),
  aliases: z.array(z.string()),
  name: z.string(),
  mode: z.literal("directory"),
  region: z.literal("au"),
  communityTypes: z.array(z.string()),
  vertical: z.string(),
  bundleIds: appBundleIds,
  pushAppId: z.string().nullable(),
  minSupportedVersion: z.string(),
  version: z.number().int().min(1),
});
export type OpsAppDetail = z.infer<typeof opsAppDetail>;

// ---------------------------------------------------------------------------------------------
// The ops console: listings
// ---------------------------------------------------------------------------------------------

export const opsAppListingsListBody = z.strictObject({
  appId: uuid,
  status: z.enum(APP_LISTING_STATUSES).optional(),
});

export const opsAppListingsEligibleBody = z.strictObject({
  appId: uuid,
  // A fragment of a community's name or slug. Nothing is returned for an empty search.
  search: z.string().max(80),
});

const suburb = z.string().min(1).max(80).nullable();
const postcode = z
  .string()
  .regex(/^[0-9]{4}$/)
  .nullable();
const streetAddress = z.string().min(1).max(200).nullable();
const latitude = z.number().min(-90).max(90).nullable();
const longitude = z.number().min(-180).max(180).nullable();

/**
 * Creates a listing (`version: null`; the form starts it as a draft) or saves one (`version` is the number the
 * form was loaded with). Going live needs a suburb, a state, coordinates, the module and a
 * community that is not suspended.
 */
export const opsAppListingSetBody = z.strictObject({
  ticketReference,
  appId: uuid,
  communityId: uuid,
  version: z.number().int().min(1).nullable(),
  status: z.enum(APP_LISTING_STATUSES),
  featured: z.boolean(),
  sortOrder: z.number().int().min(0).max(9999),
  suburb,
  state: z.enum(AU_STATES).nullable(),
  postcode,
  streetAddress,
  latitude,
  longitude,
  verified: z.boolean(),
});
export type OpsAppListingSetBody = z.infer<typeof opsAppListingSetBody>;

export const opsAppListing = z.strictObject({
  id: uuid,
  appId: uuid,
  communityId: uuid,
  communityName: z.string(),
  communitySlug: z.string(),
  typeKey: z.string(),
  typeLabel: z.string(),
  status: z.enum(APP_LISTING_STATUSES),
  featured: z.boolean(),
  sortOrder: z.number().int(),
  suburb: z.string().nullable(),
  state: z.enum(AU_STATES).nullable(),
  postcode: z.string().nullable(),
  streetAddress: z.string().nullable(),
  latitude: z.number().nullable(),
  longitude: z.number().nullable(),
  verified: z.boolean(),
  version: z.number().int().min(1),
  updatedAt: z.string(),
});
export type OpsAppListing = z.infer<typeof opsAppListing>;

export const opsAppListingsListResponse = z.strictObject({ listings: z.array(opsAppListing) });

export const opsAppEligibleCommunity = z.strictObject({
  id: uuid,
  name: z.string(),
  slug: z.string(),
  typeKey: z.string(),
  typeLabel: z.string(),
});
export const opsAppListingsEligibleResponse = z.strictObject({
  communities: z.array(opsAppEligibleCommunity),
});

export const opsAppErrorResponse = z.strictObject({
  error: z.enum(APP_REGISTRY_ERROR_CODES),
  // On alias_taken: which field holds the name that is already used.
  field: z.enum(["key", "aliases"]).optional(),
});

/** What a create or a save answers: the row's id and its new version. */
export const opsAppSavedResponse = z.strictObject({
  id: uuid,
  version: z.number().int().min(1),
});
export type OpsAppSavedResponse = z.infer<typeof opsAppSavedResponse>;
