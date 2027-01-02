import type { AppTransaction } from "./tx.js";

/**
 * What the Deleted lists of ADR 0056 share: how long a deleted item can be restored, the page of a
 * list, and the refusals. Each table's repository keeps its own delete, restore and delete now.
 */

/** A deleted item can be restored for this long, and then it goes for good. */
export const DELETED_ITEMS_HOURS = 720;

export const DELETED_ITEMS_PAGE_SIZE = 50;
export const DELETED_ITEMS_PAGE_MAX = 100;

/**
 * `not_restorable`: gone, over its time, or somebody else restored or deleted it first. The next
 * four refuse a Restore: the contact is deleted, was made a volunteer again, another form uses the
 * address, or the list is full.
 */
export type DeletedItemsErrorCode =
  | "not_restorable"
  | "contact_deleted"
  | "already_volunteer"
  | "slug_taken"
  | "limit_reached"
  | "invalid_cursor";

export class DeletedItemsError extends Error {
  readonly code: DeletedItemsErrorCode;

  constructor(code: DeletedItemsErrorCode) {
    super(code);
    this.name = "DeletedItemsError";
    this.code = code;
  }
}

export interface DeletedItem {
  readonly id: string;
  readonly title: string;
  readonly deletedByUserId: string;
  readonly deletedAt: Date;
  /** From this moment it can't be restored, and the timer deletes it. */
  readonly purgeAfter: Date;
}

export interface DeletedItemsPage {
  readonly items: DeletedItem[];
  readonly nextCursor: string | null;
}

export interface DeletedItemsQuery {
  readonly cursor?: string | null | undefined;
  readonly limit?: number | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMPTZ_TEXT_RE =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/;

function parseCursor(cursor: string): { d: string; i: string } {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "d" in parsed &&
      "i" in parsed &&
      typeof parsed.d === "string" &&
      typeof parsed.i === "string" &&
      TIMESTAMPTZ_TEXT_RE.test(parsed.d) &&
      UUID_RE.test(parsed.i)
    ) {
      return { d: parsed.d, i: parsed.i };
    }
  } catch {
    // refused below
  }
  throw new DeletedItemsError("invalid_cursor");
}

/**
 * The condition for a deleted row that can still be listed, restored or deleted now. A row past its
 * time belongs to the timer only.
 */
export function stillRestorable(tx: AppTransaction) {
  return tx`deleted_at is not null and deleted_at > now() - make_interval(hours => ${DELETED_ITEMS_HOURS})`;
}

/**
 * The condition for a deleted row whose time is up, which the timer deletes. It is the exact
 * complement of `stillRestorable` among deleted rows: at every instant such a row is one of the two.
 * A live row is neither.
 */
export function pastRestoring(tx: AppTransaction) {
  return tx`deleted_at is not null and deleted_at <= now() - make_interval(hours => ${DELETED_ITEMS_HOURS})`;
}

/**
 * One page of a table's Deleted list, newest first and then by id. The transaction must be one that
 * sees deleted rows. The title is the table's clear `title` column. A volunteer has none: their
 * titles are empty, and the volunteers module fills them in from the ids. `only`, starting with
 * `and`, narrows the rows.
 */
export async function listDeletedItems(
  tx: AppTransaction,
  table:
    "app.notices" | "app.bulletins" | "app.events" | "app.records" | "app.volunteers" | "app.forms",
  scope: { orgId: string; communityId: string },
  query: DeletedItemsQuery,
  only?: ReturnType<typeof stillRestorable>,
): Promise<DeletedItemsPage> {
  const limit = Math.min(
    Math.max(Math.trunc(query.limit ?? DELETED_ITEMS_PAGE_SIZE), 1),
    DELETED_ITEMS_PAGE_MAX,
  );
  let after = tx``;
  if (query.cursor !== undefined && query.cursor !== null) {
    const c = parseCursor(query.cursor);
    after = tx`and (
      deleted_at < ${c.d}::text::timestamptz
      or (deleted_at = ${c.d}::text::timestamptz and id > ${c.i}::uuid)
    )`;
  }
  const rows = await tx<
    {
      id: string;
      title: string;
      deleted_by: string;
      deleted_at: Date;
      deleted_at_text: string;
      purge_after: Date;
    }[]
  >`
    select id, ${table === "app.volunteers" ? tx`''` : tx`title`} as title,
           deleted_by::text as deleted_by, deleted_at,
           deleted_at::text as deleted_at_text,
           deleted_at + make_interval(hours => ${DELETED_ITEMS_HOURS}) as purge_after
    from ${tx(table)}
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and ${stillRestorable(tx)}
      ${only ?? tx``}
      ${after}
    order by deleted_at desc, id asc
    limit ${limit + 1}
  `;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      title: row.title,
      deletedByUserId: row.deleted_by,
      deletedAt: row.deleted_at,
      purgeAfter: row.purge_after,
    })),
    nextCursor:
      rows.length > limit && last !== undefined
        ? Buffer.from(JSON.stringify({ d: last.deleted_at_text, i: last.id })).toString("base64url")
        : null,
  };
}
