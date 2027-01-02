import type { DeletedItemsListResponse } from "@community-hub/contracts/deleted-items";
import { DeletedItemsError, withAppTransaction, type DeletedItemsPage } from "@community-hub/db";
import type { readSession } from "@community-hub/identity";

import { authorNames, UNKNOWN_AUTHOR, type AuthorNameDeps } from "./author-names.js";
import { empty } from "./people-routes.js";

// What the Deleted list routes of every kind answer alike (ADR 0056).

/** One page as the route answers it, with the name of who deleted each item. */
export async function deletedListAnswer(
  deps: AuthorNameDeps,
  sql: Parameters<typeof readSession>[0],
  scope: { orgId: string; communityId: string },
  actorUserId: string,
  page: DeletedItemsPage,
): Promise<Response> {
  const names = await withAppTransaction(sql, scope, (tx) =>
    authorNames(
      tx,
      deps,
      actorUserId,
      page.items.map((item) => item.deletedByUserId),
    ),
  );
  const body: DeletedItemsListResponse = {
    items: page.items.map((item) => ({
      id: item.id,
      title: item.title,
      deletedBy: names.get(item.deletedByUserId) ?? UNKNOWN_AUTHOR,
      deletedAt: item.deletedAt.toISOString(),
      purgeAfter: item.purgeAfter.toISOString(),
    })),
    nextCursor: page.nextCursor,
  };
  return Response.json(body, { headers: { "cache-control": "private, no-store" } });
}

/** The answer to a refusal of a Deleted list, Restore or Delete now, or null for another error. */
export function deletedItemsRefusal(error: unknown): Response | null {
  if (!(error instanceof DeletedItemsError)) {
    return null;
  }
  return error.code === "invalid_cursor"
    ? empty(400)
    : Response.json({ error: error.code }, { status: 409 });
}
