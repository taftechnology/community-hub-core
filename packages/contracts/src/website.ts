import { z } from "zod";

const slug = z.string().min(1);
/** What a person typed. Its shape is judged by the service, so the screen can say what is wrong. */
const label = z.string().min(1).max(100);

/** What the screen shows. `not_set_up` is an environment that isn't connected to Jellycube. */
export const WEBSITE_VIEW_STATES = [
  "not_set_up",
  "none",
  "building",
  "failed",
  "ready",
  "suspended",
  "removing",
] as const;
export type WebsiteViewState = (typeof WEBSITE_VIEW_STATES)[number];

export const WEBSITE_PROBLEM_CODES = [
  "build_failed",
  "address_taken",
  "address_invalid",
  "limit_reached",
  "refused",
] as const;

export const websiteGetBody = z.object({ communitySlug: slug }).strict();
export const websiteAddressCheckBody = z.object({ communitySlug: slug, label }).strict();
export const websiteCreateBody = z.object({ communitySlug: slug, label }).strict();
export const websiteRemoveBody = z.object({ communitySlug: slug }).strict();

export const websiteResponse = z
  .object({
    state: z.enum(WEBSITE_VIEW_STATES),
    label: z.string().nullable(),
    address: z.string().nullable(),
    problem: z.enum(WEBSITE_PROBLEM_CODES).nullable(),
    /** 0 to 100 while it is being built, once that is known. */
    percent: z.number().int().min(0).max(100).nullable(),
    stage: z.string().nullable(),
    /** The last publish, or null while the website isn't public. */
    publishedAt: z.string().nullable(),
    /** False when Jellycube didn't answer just now, and this is the last known state. */
    reachable: z.boolean(),
    /** The community's own slug where it can be an address, or empty. */
    suggestedLabel: z.string(),
  })
  .strict();
export type WebsiteResponse = z.infer<typeof websiteResponse>;

export const websiteAddressCheckResponse = z
  .object({
    available: z.boolean(),
    reason: z.enum(["taken", "invalid"]).nullable(),
    suggestions: z.array(z.string()),
  })
  .strict();
export type WebsiteAddressCheckResponse = z.infer<typeof websiteAddressCheckResponse>;

export const WEBSITE_ERRORS = [
  "not_set_up",
  "already_exists",
  "published",
  "busy",
  "address_taken",
  "address_invalid",
  "limit_reached",
  "refused",
  "unreachable",
] as const;
export type WebsiteErrorName = (typeof WEBSITE_ERRORS)[number];

export const websiteErrorResponse = z
  .object({ code: z.enum(WEBSITE_ERRORS), suggestions: z.array(z.string()) })
  .strict();
export type WebsiteErrorResponse = z.infer<typeof websiteErrorResponse>;
