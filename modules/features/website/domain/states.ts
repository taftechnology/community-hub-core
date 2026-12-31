/**
 * Where a community's website is.
 * - `requested`: saved here, and Jellycube's answer isn't known yet.
 * - `building`: Jellycube has accepted it.
 * - `ready`: built. It is public once it has been published.
 * - `failed`: it couldn't be built, or it was refused after the request.
 * - `suspended`: Jellycube shows "unavailable" at its address.
 * - `removing`: staff removed it, and Jellycube hasn't confirmed it yet.
 */
export const WEBSITE_STATES = [
  "requested",
  "building",
  "ready",
  "failed",
  "suspended",
  "removing",
] as const;
export type WebsiteState = (typeof WEBSITE_STATES)[number];

/** Why a website is `failed`. */
export const WEBSITE_PROBLEMS = [
  "build_failed",
  "address_taken",
  "address_invalid",
  "limit_reached",
  "refused",
] as const;
export type WebsiteProblem = (typeof WEBSITE_PROBLEMS)[number];
