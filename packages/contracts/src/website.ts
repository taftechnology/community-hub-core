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
