import { z } from "zod";

import { passkeyAuthenticateOptionsBody, passkeyAuthenticateVerifyBody } from "./ops.js";
import {
  SUPPORT_CATEGORIES,
  SUPPORT_CURSOR_MAX,
  SUPPORT_REFERENCE_PATTERN,
  SUPPORT_STATUSES,
  supportMessageText,
  supportRemoveTarget,
} from "./support.js";

// Support requests in the ops console (spec 2026-12-12-ops-support-requests). Every route is a POST
// on the ops hostname with a strict JSON body. The community, the status and the author kind are
// never in a body: the community comes from the server's own lookup, the status and the author
// from the route. The three that read or write text (open, answer, remove text) and close carry a
// fresh passkey assertion, as every ops write does.

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const isoInstant = z.string().datetime({ offset: true });

// SR-, then 12 characters from the reference alphabet (no I, L, O or U).
const REFERENCE_CHARACTERS = /^[0-9A-HJKMNP-TV-Z]{12}$/;

// What an operator types or pastes: spaces, dashes and case do not matter, and the "SR" is
// optional. Anything that is not 12 characters of the alphabet after that is refused. The result is
// the canonical SR-XXXX-XXXX-XXXX the database holds.
export function normaliseSupportReference(input: string): string | null {
  let compact = input.replace(/[\s-]/g, "").toUpperCase();
  if (compact.length === 14 && compact.startsWith("SR")) {
    compact = compact.slice(2);
  }
  if (!REFERENCE_CHARACTERS.test(compact)) {
    return null;
  }
  return `SR-${compact.slice(0, 4)}-${compact.slice(4, 8)}-${compact.slice(8)}`;
}

const referenceInput = z
  .string()
  .max(64)
  .transform((value, ctx) => {
    const reference = normaliseSupportReference(value);
    if (reference === null) {
      ctx.addIssue({ code: "custom", message: "not a support reference" });
      return z.NEVER;
    }
    return reference;
  });

const reference = z.string().regex(SUPPORT_REFERENCE_PATTERN);

const orgAndRequest = { orgId: uuid, requestId: uuid };

export const opsSupportListBody = z
  .object({
    status: z.enum(SUPPORT_STATUSES).optional(),
    cursor: z.string().min(1).max(SUPPORT_CURSOR_MAX).optional(),
  })
  .strict();
export type OpsSupportListBody = z.infer<typeof opsSupportListBody>;

// The counts of requests by status, for the inbox tabs. No body: it takes no filter.
export const opsSupportCountsBody = z.object({}).strict();
export type OpsSupportCountsBody = z.infer<typeof opsSupportCountsBody>;

export const opsSupportFindBody = z.object({ reference: referenceInput }).strict();
export type OpsSupportFindBody = z.infer<typeof opsSupportFindBody>;

// The passkey challenge for the four writes that follow. Empty, like every ops options body.
export const opsSupportOptionsBody = passkeyAuthenticateOptionsBody;
export type OpsSupportOptionsBody = z.infer<typeof opsSupportOptionsBody>;

export const opsSupportOpenBody = z
  .object({ ...orgAndRequest, assertion: passkeyAuthenticateVerifyBody })
  .strict();
export type OpsSupportOpenBody = z.infer<typeof opsSupportOpenBody>;

export const opsSupportAnswerBody = z
  .object({
    ...orgAndRequest,
    message: supportMessageText,
    assertion: passkeyAuthenticateVerifyBody,
  })
  .strict();
export type OpsSupportAnswerBody = z.infer<typeof opsSupportAnswerBody>;

export const opsSupportCloseBody = z
  .object({ ...orgAndRequest, assertion: passkeyAuthenticateVerifyBody })
  .strict();
export type OpsSupportCloseBody = z.infer<typeof opsSupportCloseBody>;

export const opsSupportRemoveTextBody = z
  .object({
    ...orgAndRequest,
    target: supportRemoveTarget,
    assertion: passkeyAuthenticateVerifyBody,
  })
  .strict();
export type OpsSupportRemoveTextBody = z.infer<typeof opsSupportRemoveTextBody>;

// One inbox row: metadata only, no subject and no text. The names are null when the platform row is
// gone; the console then falls back to the slug.
export const opsSupportRequestRow = z
  .object({
    orgId: uuid,
    communityId: uuid,
    id: uuid,
    reference,
    organisationName: z.string().nullable(),
    organisationSlug: z.string().nullable(),
    communityName: z.string().nullable(),
    communitySlug: z.string().nullable(),
    category: z.enum(SUPPORT_CATEGORIES),
    status: z.enum(SUPPORT_STATUSES),
    createdAt: isoInstant,
    updatedAt: isoInstant,
  })
  .strict();
export type OpsSupportRequestRow = z.infer<typeof opsSupportRequestRow>;

export const opsSupportListResponse = z
  .object({
    requests: z.array(opsSupportRequestRow),
    nextCursor: z.string().max(SUPPORT_CURSOR_MAX).nullable(),
  })
  .strict();
export type OpsSupportListResponse = z.infer<typeof opsSupportListResponse>;

// One whole number for each status, zero included. No row data: a status and its count.
export const opsSupportCountsResponse = z
  .object({
    counts: z
      .object({
        open: z.number().int().nonnegative(),
        answered: z.number().int().nonnegative(),
        closed: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();
export type OpsSupportCountsResponse = z.infer<typeof opsSupportCountsResponse>;

export const opsSupportFindResponse = z
  .object({ requests: z.array(opsSupportRequestRow) })
  .strict();
export type OpsSupportFindResponse = z.infer<typeof opsSupportFindResponse>;

// Who removed a piece of text, as an operator sees it.
const removedMarker = z.object({ by: z.enum(["staff", "support"]), at: isoInstant }).strict();

export const opsSupportOpenResponse = z
  .object({
    request: opsSupportRequestRow
      .extend({
        // Null once the subject is removed.
        subject: z.string().nullable(),
        subjectRemoved: removedMarker.nullable(),
        closedAt: isoInstant.nullable(),
      })
      .strict(),
    // No user id in a message: the author is "staff" or "support", never a person.
    messages: z.array(
      z
        .object({
          id: uuid,
          author: z.enum(["staff", "support"]),
          body: z.string().nullable(),
          removed: removedMarker.nullable(),
          createdAt: isoInstant,
        })
        .strict(),
    ),
  })
  .strict();
export type OpsSupportOpenResponse = z.infer<typeof opsSupportOpenResponse>;

export const opsSupportAnswerResponse = z.object({ id: uuid, createdAt: isoInstant }).strict();
export type OpsSupportAnswerResponse = z.infer<typeof opsSupportAnswerResponse>;
