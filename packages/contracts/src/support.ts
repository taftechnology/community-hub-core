import { z } from "zod";

const slug = z.string().min(1);
const uuid = z.string().uuid();

// Help & Support (spec 2026-12-10-help-support). Every route is a POST with a strict JSON body that
// names the community by slug. The sender, the status and the author kind are never in a body: they
// come from the session and the route.

export const SUPPORT_CATEGORIES = ["question", "problem", "access", "billing", "other"] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

export const SUPPORT_SUBJECT_MAX = 150;
export const SUPPORT_MESSAGE_MAX = 5000;
export const SUPPORT_CURSOR_MAX = 1024;

export const SUPPORT_STATUSES = ["open", "answered", "closed"] as const;
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];

// The length is counted in Unicode code points of the trimmed text, as the server stores it, so an
// emoji is one character and a line break typed as "\r\n" is one. Control characters are left to the
// server's own check.
function codePoints(value: string): number {
  return Array.from(value).length;
}

const subject = z.string().refine((value) => {
  const length = codePoints(value.trim());
  return length >= 1 && length <= SUPPORT_SUBJECT_MAX;
});

export const supportMessageText = z.string().refine((value) => {
  const length = codePoints(value.replace(/\r\n/g, "\n").trim());
  return length >= 1 && length <= SUPPORT_MESSAGE_MAX;
});

// SR- and 12 characters from the reference alphabet (no I, L, O or U), in groups of four.
export const SUPPORT_REFERENCE_PATTERN = /^SR-[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){2}$/;
const reference = z.string().regex(SUPPORT_REFERENCE_PATTERN);

const isoInstant = z.string().datetime({ offset: true });

export const supportCreateBody = z
  .object({
    communitySlug: slug,
    category: z.enum(SUPPORT_CATEGORIES),
    subject,
    message: supportMessageText,
    // The pre-submit confirmation: a literal true, so a missing, false or string value is refused.
    confirmedNoPersonalDetails: z.literal(true),
  })
  .strict();
export type SupportCreateBody = z.infer<typeof supportCreateBody>;

export const supportListBody = z
  .object({
    communitySlug: slug,
    cursor: z.string().min(1).max(SUPPORT_CURSOR_MAX).optional(),
  })
  .strict();
export type SupportListBody = z.infer<typeof supportListBody>;

export const supportGetBody = z.object({ communitySlug: slug, requestId: uuid }).strict();
export type SupportGetBody = z.infer<typeof supportGetBody>;

export const supportReplyBody = z
  .object({
    communitySlug: slug,
    requestId: uuid,
    message: supportMessageText,
    confirmedNoPersonalDetails: z.literal(true),
  })
  .strict();
export type SupportReplyBody = z.infer<typeof supportReplyBody>;

export const supportCloseBody = z.object({ communitySlug: slug, requestId: uuid }).strict();
export type SupportCloseBody = z.infer<typeof supportCloseBody>;

// What a removal names: the subject, or one message of the same request. Exactly these two shapes.
export const supportRemoveTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("subject") }).strict(),
  z.object({ kind: z.literal("message"), messageId: uuid }).strict(),
]);
export type SupportRemoveTarget = z.infer<typeof supportRemoveTarget>;

export const supportRemoveTextBody = z
  .object({ communitySlug: slug, requestId: uuid, target: supportRemoveTarget })
  .strict();
export type SupportRemoveTextBody = z.infer<typeof supportRemoveTextBody>;

export const supportCreateResponse = z
  .object({
    id: uuid,
    reference,
    status: z.enum(SUPPORT_STATUSES),
    createdAt: isoInstant,
  })
  .strict();
export type SupportCreateResponse = z.infer<typeof supportCreateResponse>;

// Who removed a piece of text, as the staff member sees it.
const removedMarker = z.object({ by: z.enum(["you", "support"]), at: isoInstant }).strict();

const requestSummary = z
  .object({
    id: uuid,
    reference,
    category: z.enum(SUPPORT_CATEGORIES),
    // Null once the subject is removed.
    subject: z.string().nullable(),
    status: z.enum(SUPPORT_STATUSES),
    createdAt: isoInstant,
    updatedAt: isoInstant,
  })
  .strict();

export const supportListResponse = z
  .object({
    requests: z.array(requestSummary),
    nextCursor: z.string().max(SUPPORT_CURSOR_MAX).nullable(),
  })
  .strict();
export type SupportListResponse = z.infer<typeof supportListResponse>;

export const supportGetResponse = z
  .object({
    request: requestSummary
      .extend({ closedAt: isoInstant.nullable(), subjectRemoved: removedMarker.nullable() })
      .strict(),
    // No user id in a message: the author is "you" or "support", never a person.
    messages: z.array(
      z
        .object({
          id: uuid,
          author: z.enum(["you", "support"]),
          body: z.string().nullable(),
          removed: removedMarker.nullable(),
          createdAt: isoInstant,
        })
        .strict(),
    ),
  })
  .strict();
export type SupportGetResponse = z.infer<typeof supportGetResponse>;

export const supportReplyResponse = z.object({ id: uuid, createdAt: isoInstant }).strict();
export type SupportReplyResponse = z.infer<typeof supportReplyResponse>;
