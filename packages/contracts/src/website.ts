import { z } from "zod";

/** What the screen shows. `not_set_up` is an environment that isn't connected to Jellycube. */
export const WEBSITE_VIEW_STATES = ["not_set_up", "none", "ready", "suspended"] as const;
export type WebsiteViewState = (typeof WEBSITE_VIEW_STATES)[number];

export const websiteGetBody = z.object({ communitySlug: z.string().min(1) }).strict();

export const websiteResponse = z
  .object({
    state: z.enum(WEBSITE_VIEW_STATES),
    address: z.string().nullable(),
    /** The last publish, or null while the website isn't public. */
    publishedAt: z.string().nullable(),
  })
  .strict();
export type WebsiteResponse = z.infer<typeof websiteResponse>;

// The ops console (spec 2026-12-31-jellycube-host-adapter, part 1): which website a community has,
// and which ones it can be given.

const community = { organisationId: z.uuid(), communityId: z.uuid() };
const siteId = z.string().min(1).max(100);

export const opsWebsitesListBody = z.object({ organisationId: z.uuid() }).strict();
export const opsWebsitesAvailableBody = z.object(community).strict();
export const opsWebsiteAssignBody = z.object({ ...community, siteId }).strict();
/** Names the website too, so that a page that is out of date never removes another one. */
export const opsWebsiteUnassignBody = opsWebsiteAssignBody;

export const opsWebsite = z
  .object({
    siteId,
    state: z.enum(["ready", "suspended"]),
    address: z.string(),
    publishedAt: z.string().nullable(),
  })
  .strict();
export type OpsWebsite = z.infer<typeof opsWebsite>;

export const opsWebsitesListResponse = z
  .object({
    /** False in an environment that isn't connected to Jellycube. */
    setUp: z.boolean(),
    /** Only the communities that have one. */
    websites: z.array(z.object({ communityId: z.uuid(), website: opsWebsite }).strict()),
  })
  .strict();
export type OpsWebsitesListResponse = z.infer<typeof opsWebsitesListResponse>;

export const opsWebsitesAvailableResponse = z
  .object({
    /** The community's own website, when it turns out to have one already. */
    website: opsWebsite.nullable(),
    sites: z.array(
      z
        .object({ siteId, name: z.string(), createdAt: z.string(), published: z.boolean() })
        .strict(),
    ),
  })
  .strict();
export type OpsWebsitesAvailableResponse = z.infer<typeof opsWebsitesAvailableResponse>;

/** Why nothing was changed. `unavailable`: no answer to rely on, so it may have been. */
export const OPS_WEBSITE_ERRORS = [
  "not_found",
  "not_set_up",
  "has_website",
  "changed",
  "site_gone",
  "site_held",
  "address_taken",
  "address_not_allowed",
  "busy",
  "own_domain",
  "suspended",
  "messages",
  "hidden_pages",
  "unavailable",
] as const;
export type OpsWebsiteError = (typeof OPS_WEBSITE_ERRORS)[number];
