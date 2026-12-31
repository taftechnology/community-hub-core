/**
 * Where a community's website is.
 * - `ready`: built. It is public once it has been published.
 * - `suspended`: Jellycube shows "unavailable" at its address.
 */
export const WEBSITE_STATES = ["ready", "suspended"] as const;
export type WebsiteState = (typeof WEBSITE_STATES)[number];
