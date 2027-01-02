import { z } from "zod";

// The three routes every Deleted list has (ADR 0056): …/deleted/list, …/restore and …/delete-now.
// Restore and Delete now answer 204 with nothing in it. A refusal is 409 `{ error }`:
// `not_restorable` for any of them, and for Restore also `contact_deleted`, `already_volunteer`
// (volunteers), `slug_taken` (forms) and `limit_reached` (records, volunteers and forms).

const slug = z.string().min(1);
const uuid = z.string().uuid();

export const deletedItemsListBody = z
  .object({
    communitySlug: slug,
    /** The nextCursor of the page before. */
    cursor: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type DeletedItemsListBody = z.infer<typeof deletedItemsListBody>;

export const deletedItemBody = z.object({ communitySlug: slug, id: uuid }).strict();
export type DeletedItemBody = z.infer<typeof deletedItemBody>;

export const deletedItemRow = z
  .object({
    id: uuid,
    title: z.string(),
    /** The name the Users & Roles list shows, or "Unknown". */
    deletedBy: z.string(),
    deletedAt: z.string().datetime(),
    /** From this moment it can't be restored, and it is deleted for good. */
    purgeAfter: z.string().datetime(),
  })
  .strict();
export type DeletedItemRow = z.infer<typeof deletedItemRow>;

export const deletedItemsListResponse = z
  .object({ items: z.array(deletedItemRow), nextCursor: z.string().nullable() })
  .strict();
export type DeletedItemsListResponse = z.infer<typeof deletedItemsListResponse>;
