import { z } from "zod";

import { PUBLIC_RSVP_TURNSTILE_TOKEN_MAX, publicEmail } from "./events-public.js";

const uuid = z.string().uuid();

/** A contact's name part holds at most 80 characters. */
export const NEWSLETTER_NAME_MAX = 80;

// eslint-disable-next-line no-control-regex -- the point is to refuse control characters
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// What draws nothing: a name made only of these is no name.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;

const name = z
  .string()
  .trim()
  .refine(
    (value) =>
      Array.from(value).length <= NEWSLETTER_NAME_MAX &&
      !CONTROL.test(value) &&
      value.replace(UNSEEN, "").length > 0,
  );

// ---- POST /v1/public/newsletter/sign-ups -----------------------------------------------------

/** Every key is required. `under_18` has no default. The path and query carry nothing. */
export const newsletterSignUpRequest = z
  .object({
    community: uuid,
    first_name: name,
    last_name: name,
    email: publicEmail,
    under_18: z.boolean(),
    turnstile_token: z.string().min(1).max(PUBLIC_RSVP_TURNSTILE_TOKEN_MAX),
  })
  .strict();
export type NewsletterSignUpRequest = z.infer<typeof newsletterSignUpRequest>;

/** The field names a 400 may name. Anything else a caller sends is never echoed. */
export const NEWSLETTER_SIGN_UP_FIELD_NAMES = [
  "community",
  "first_name",
  "last_name",
  "email",
  "under_18",
  "turnstile_token",
] as const;
export type NewsletterSignUpFieldName = (typeof NEWSLETTER_SIGN_UP_FIELD_NAMES)[number];

/** 200, the same whoever the address belongs to: show "Check your email to confirm". */
export const newsletterSignUpResponse = z.object({ ok: z.literal(true) }).strict();
export type NewsletterSignUpResponse = z.infer<typeof newsletterSignUpResponse>;

/** 400: field names only, never values. */
export const newsletterSignUpInvalid = z
  .object({
    error: z.literal("invalid"),
    fields: z.array(z.enum(NEWSLETTER_SIGN_UP_FIELD_NAMES)),
  })
  .strict();

/** 422: the newsletter is for adults. Nothing was stored or sent. */
export const newsletterSignUpAdultsOnly = z.object({ error: z.literal("adults_only") }).strict();

/** 403 `turnstile_failed`, 429 `rate_limited` and 503 `unavailable`, as the other public routes. */
export const newsletterSignUpRefused = z
  .object({ error: z.enum(["turnstile_failed", "rate_limited", "unavailable"]) })
  .strict();

// ---- POST /v1/newsletter/contact-status (staff, people.view, adults only) ---------------------

export const contactNewsletterBody = z
  .object({ communitySlug: z.string().min(1), personId: uuid })
  .strict();

export const contactNewsletterResponse = z
  .object({
    /** ISO time, or null: "Newsletter: confirmed <date>". */
    newsletterConfirmedAt: z.string().nullable(),
    /** True: "Unsubscribed from emails". */
    unsubscribed: z.boolean(),
  })
  .strict();
export type ContactNewsletterResponse = z.infer<typeof contactNewsletterResponse>;
