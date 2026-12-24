import { z } from "zod";

const uuid = z.string().uuid();

/** The RSVP statuses a visitor may choose; the same four as the staff RSVP list. */
export const PUBLIC_RSVP_STATUSES = ["attending", "maybe", "pending", "declined"] as const;
export type PublicRsvpStatus = (typeof PUBLIC_RSVP_STATUSES)[number];

export const PUBLIC_RSVP_NAME_MAX = 255;
export const PUBLIC_RSVP_EMAIL_MAX = 254;
export const PUBLIC_RSVP_PHONE_MAX = 32;
export const PUBLIC_RSVP_TURNSTILE_TOKEN_MAX = 2_048;

/** The full-capacity message, Laravel's own words. */
export const EVENT_FULL_MESSAGE = "Sorry, this event has reached full capacity.";

// The shapes below are at least as strict as the forms answer validators (email and phone formats,
// lengths), so the server's own answer check is a backstop and not the first line.
const EMAIL_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
// eslint-disable-next-line no-control-regex -- the point is to refuse control characters
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function validEmail(value: string): boolean {
  const at = value.indexOf("@");
  if (at <= 0 || value.indexOf("@", at + 1) !== -1) {
    return false;
  }
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (
    local.length > 64 ||
    !EMAIL_LOCAL.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".")
  ) {
    return false;
  }
  const labels = domain.split(".");
  return (
    labels.length >= 2 && labels.every((label) => label.length <= 63 && EMAIL_LABEL.test(label))
  );
}

/** Spaces and brackets and hyphens removed, one leading `+` allowed, 8 to 15 digits. */
function validPhone(value: string): boolean {
  if (!/^[0-9 +()-]+$/.test(value)) {
    return false;
  }
  const stripped = value.replace(/[()-]/g, "").replaceAll(" ", "");
  const digits = stripped.startsWith("+") ? stripped.slice(1) : stripped;
  return /^[0-9]{8,15}$/.test(digits);
}

const name = z
  .string()
  .trim()
  .min(1)
  .refine((value) => Array.from(value).length <= PUBLIC_RSVP_NAME_MAX && !CONTROL.test(value));
const email = z
  .string()
  .trim()
  .max(PUBLIC_RSVP_EMAIL_MAX)
  .refine((value) => validEmail(value));
/** The one rule for an address typed into a public form. */
export const publicEmail = email;
const phone = z
  .string()
  .trim()
  .max(PUBLIC_RSVP_PHONE_MAX)
  .refine((value) => validPhone(value));

// ---- POST /v1/public/events/rsvps ------------------------------------------------------------

/**
 * The request, snake_case like the forms route. Every key is required except `phone`. `under_18` has
 * no default: a missing answer is a 400 that names it (ADR 0035 item 1). The path and query carry
 * nothing.
 */
export const publicEventRsvpRequest = z
  .object({
    community: uuid,
    event: uuid,
    name,
    email,
    phone: phone.optional(),
    status: z.enum(PUBLIC_RSVP_STATUSES),
    under_18: z.boolean(),
    turnstile_token: z.string().min(1).max(PUBLIC_RSVP_TURNSTILE_TOKEN_MAX),
  })
  .strict();
export type PublicEventRsvpRequest = z.infer<typeof publicEventRsvpRequest>;

/** The field names a 400 may name. Anything else a caller sends is never echoed. */
export const PUBLIC_RSVP_FIELD_NAMES = [
  "community",
  "event",
  "name",
  "email",
  "phone",
  "status",
  "under_18",
  "turnstile_token",
] as const;
export type PublicRsvpFieldName = (typeof PUBLIC_RSVP_FIELD_NAMES)[number];

/** 200: the same body for a new RSVP, a repeat, a child's enquiry and a visitor with no link. */
export const publicEventRsvpResponse = z.object({ ok: z.literal(true) }).strict();
export type PublicEventRsvpResponse = z.infer<typeof publicEventRsvpResponse>;

/** 400: field names only, never values. */
export const publicEventRsvpInvalid = z
  .object({ error: z.literal("invalid"), fields: z.array(z.enum(PUBLIC_RSVP_FIELD_NAMES)) })
  .strict();
export type PublicEventRsvpInvalid = z.infer<typeof publicEventRsvpInvalid>;

/** 409: the event is full or has reached its RSVP limit. */
export const publicEventRsvpFull = z
  .object({ error: z.literal("event_full"), message: z.literal(EVENT_FULL_MESSAGE) })
  .strict();
export type PublicEventRsvpFull = z.infer<typeof publicEventRsvpFull>;

/** 503: a secret, the client address or Turnstile is unavailable, or the daily ceiling was reached. */
export const publicEventRsvpUnavailable = z.object({ error: z.literal("unavailable") }).strict();
export type PublicEventRsvpUnavailable = z.infer<typeof publicEventRsvpUnavailable>;

/** 429: the keyed-hash rate limit. */
export const publicEventRsvpRateLimited = z.object({ error: z.literal("rate_limited") }).strict();
export type PublicEventRsvpRateLimited = z.infer<typeof publicEventRsvpRateLimited>;

/** 403: Turnstile refused the token. */
export const publicEventRsvpTurnstileFailed = z
  .object({ error: z.literal("turnstile_failed") })
  .strict();
export type PublicEventRsvpTurnstileFailed = z.infer<typeof publicEventRsvpTurnstileFailed>;

// ---- POST /mobile-app/events/{id}/guest-rsvp (the app, community hosts) ----------------------------

/**
 * The app's four status labels (A10d3a), the only words the guest RSVP accepts. The route maps each
 * to the lower-case status the RSVP rows hold.
 */
export const APP_GUEST_RSVP_STATUSES = ["Attending", "Maybe", "Pending", "Declined"] as const;
export type AppGuestRsvpStatus = (typeof APP_GUEST_RSVP_STATUSES)[number];

/**
 * A guest RSVP from the app. The event is the path's id and the community is the host, so neither is
 * in the body (a body that carries one is refused). Name, email and phone follow the website's
 * rules. `under_18` has no default. The Turnstile token comes from the check page.
 */
export const appGuestRsvpRequest = z
  .object({
    name,
    email,
    phone: phone.optional(),
    status: z.enum(APP_GUEST_RSVP_STATUSES),
    under_18: z.boolean(),
    turnstile_token: z.string().min(1).max(PUBLIC_RSVP_TURNSTILE_TOKEN_MAX),
  })
  .strict();
export type AppGuestRsvpRequest = z.infer<typeof appGuestRsvpRequest>;

/** The field names a 422 may name, in this order. Anything else a caller sends is never echoed. */
export const APP_GUEST_RSVP_FIELD_NAMES = [
  "name",
  "email",
  "phone",
  "status",
  "under_18",
  "turnstile_token",
] as const;
export type AppGuestRsvpFieldName = (typeof APP_GUEST_RSVP_FIELD_NAMES)[number];
