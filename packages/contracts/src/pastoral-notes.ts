import { z } from "zod";

// The staff routes of pastoral notes (spec 2026-12-30-pastoral-notes, ADR 0053). Every id travels
// in a body.

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);
/** The server trims and measures the text; this only bounds the request. */
const noteText = z.string().max(20_000);

/** A family's notes or an adult's: exactly one of the two. */
const owner = { householdId: uuid.optional(), personId: uuid.optional() };
function oneOwner(body: { householdId?: unknown; personId?: unknown }): boolean {
  return (body.householdId === undefined) !== (body.personId === undefined);
}

export const pastoralNotesListBody = z
  .object({ communitySlug, ...owner, cursor: z.string().min(1).max(256).optional() })
  .strict()
  .refine(oneOwner);
export const pastoralNotesCreateBody = z
  .object({
    communitySlug,
    ...owner,
    body: noteText,
    /** "This note holds no child's details." */
    noChildDetails: z.literal(true),
  })
  .strict()
  .refine(oneOwner);
export const pastoralNotesUpdateBody = z
  .object({
    communitySlug,
    ...owner,
    noteId: uuid,
    version: z.number().int().min(1),
    body: noteText,
    noChildDetails: z.literal(true),
  })
  .strict()
  .refine(oneOwner);
export const pastoralNotesDeleteBody = z
  .object({ communitySlug, ...owner, noteId: uuid })
  .strict()
  .refine(oneOwner);

export type PastoralNotesListBody = z.infer<typeof pastoralNotesListBody>;
export type PastoralNotesCreateBody = z.infer<typeof pastoralNotesCreateBody>;
export type PastoralNotesUpdateBody = z.infer<typeof pastoralNotesUpdateBody>;
export type PastoralNotesDeleteBody = z.infer<typeof pastoralNotesDeleteBody>;

// `member` still belongs to the community, `former` no longer does, and `imported` has no writer:
// it was brought over from the old site. A name is sent for a member only, and may be null.
const writer = z
  .object({ kind: z.enum(["member", "former", "imported"]), name: z.string().nullable() })
  .strict();

const note = z
  .object({
    noteId: uuid,
    version: z.number().int(),
    body: z.string(),
    writer,
    createdAt: z.string().datetime(),
    editedAt: z.string().datetime().nullable(),
    mine: z.boolean(),
  })
  .strict();

export const pastoralNotesListResponse = z
  .object({ notes: z.array(note), nextCursor: z.string().nullable(), timeZone: z.string() })
  .strict();
export const pastoralNotesCreateResponse = z
  .object({ noteId: uuid, version: z.number().int() })
  .strict();
export const pastoralNotesUpdateResponse = z
  .object({ noteId: uuid, version: z.number().int(), editedAt: z.string().datetime() })
  .strict();
export const pastoralNotesDeleteResponse = z.object({ deleted: z.literal(true) }).strict();

export type PastoralNoteView = z.infer<typeof note>;
export type PastoralNotesListResponse = z.infer<typeof pastoralNotesListResponse>;
export type PastoralNotesCreateResponse = z.infer<typeof pastoralNotesCreateResponse>;
export type PastoralNotesUpdateResponse = z.infer<typeof pastoralNotesUpdateResponse>;
export type PastoralNotesDeleteResponse = z.infer<typeof pastoralNotesDeleteResponse>;
