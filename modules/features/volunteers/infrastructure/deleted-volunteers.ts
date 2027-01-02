import {
  appendAuditEvent,
  DeletedItemsError,
  DELETED_ITEMS_HOURS,
  listDeletedItems,
  pastRestoring,
  stillRestorable,
  withDeletedItemsTransaction,
  type AppTransaction,
  type DeletedItemsPage,
  type DeletedItemsQuery,
} from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { visiblePersonIds } from "@community-hub/people";
import type { Sql } from "postgres";

import { VOLUNTEER_LIMIT } from "../domain/volunteer.js";
import { VOLUNTEER_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import type { VolunteersScope, VolunteersSealer } from "./ports.js";
import { checkRows, lockVolunteer, openSession, shownName, type DbCheck } from "./volunteers.js";

// Delete, the Deleted list, Restore and Delete now of volunteers (ADR 0056). Each runs in the
// transaction that sees deleted rows, so each statement on the volunteers says which rows it means.

/** What the Deleted list shows where this person may not be told the name. */
export const DELETED_CONTACT_TITLE = "Deleted contact";

type Who = { readonly actorUserId: string; readonly id: string };

async function audit(
  tx: AppTransaction,
  actorUserId: string,
  action: string,
  targetIds: string[],
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: actorUserId,
    action,
    purpose: action,
    targetIds,
  });
}

/**
 * Hides a volunteer for 30 days. The checks, documents and files stay. False when there is no
 * volunteer to show. A write at the same moment waits on the row, and then finds none.
 */
export async function deleteVolunteer(
  sql: Sql,
  scope: VolunteersScope,
  input: Who,
): Promise<boolean> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    if ((await lockVolunteer(tx, input.id)) === null) {
      return false;
    }
    await tx`
      update app.volunteers
      set deleted_at = now(), deleted_by = ${input.actorUserId}::uuid
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${input.id}::uuid
        and deleted_at is null
    `;
    await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.deleted, [input.id]);
    return true;
  });
}

interface DbNamed {
  id: string;
  person_id: string | null;
  contact_visible: boolean;
  given_name: string | null;
  family_name: string | null;
  /** The contact's, while it is in the contacts' Deleted list. */
  deleted_name: string | null;
}

/**
 * The name of each volunteer of a page, as the volunteers list shows it: the contact's, otherwise
 * the one on the latest check. With neither, the contact's own name only for somebody who sees the
 * contacts' Deleted list (`mayNameDeletedContacts`), while the contact is in it.
 */
async function titlesOf(
  tx: AppTransaction,
  sealer: VolunteersSealer,
  ids: readonly string[],
  mayNameDeletedContacts: boolean,
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (ids.length === 0) {
    return titles;
  }
  const rows = await tx<DbNamed[]>`
    select v.id::text as id, v.person_id::text as person_id,
      p.id is not null and p.deleted_at is null as contact_visible, p.given_name, p.family_name,
      case when p.deleted_at > now() - make_interval(hours => ${DELETED_ITEMS_HOURS})
        then btrim(coalesce(p.given_name, '') || ' ' || coalesce(p.family_name, ''))
      end as deleted_name
    from app.volunteers v
    left join app.persons p
      on p.org_id = v.org_id and p.community_id = v.community_id and p.id = v.person_id
      and p.is_minor = false
    where v.org_id = current_setting('app.org_id')::uuid
      and v.community_id = current_setting('app.community_id')::uuid
      and v.id = any(${[...ids]}::uuid[])
      and v.deleted_at is not null
  `;
  // A check is only opened for a volunteer whose contact can't name them.
  const checks: DbCheck[] = [];
  for (const row of rows) {
    if (!row.contact_visible) {
      checks.push(...(await checkRows(tx, row.id)));
    }
  }
  const session = checks.length > 0 ? await openSession(tx, sealer) : null;
  for (const row of rows) {
    const own = checks.filter((check) => check.volunteer_id === row.id);
    const shown =
      row.contact_visible || own.length > 0 ? await shownName(session!, row, own) : null;
    const deleted = mayNameDeletedContacts ? row.deleted_name : null;
    titles.set(row.id, shown ?? deleted ?? DELETED_CONTACT_TITLE);
  }
  return titles;
}

/** One page of the Deleted list. Who was listed is audited, by ids only. */
export async function listDeletedVolunteers(
  sql: Sql,
  deps: { readonly sealer: VolunteersSealer },
  scope: VolunteersScope,
  input: DeletedItemsQuery & {
    readonly actorUserId: string;
    readonly mayNameDeletedContacts: boolean;
  },
): Promise<DeletedItemsPage> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const page = await listDeletedItems(tx, "app.volunteers", scope, input);
    const ids = page.items.map((item) => item.id);
    const titles = await titlesOf(tx, deps.sealer, ids, input.mayNameDeletedContacts);
    if (ids.length > 0) {
      await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.listedDeleted, ids);
    }
    return {
      items: page.items.map((item) => ({
        ...item,
        title: titles.get(item.id) ?? DELETED_CONTACT_TITLE,
      })),
      nextCursor: page.nextCursor,
    };
  });
}

/** The row of the Deleted list, locked, or `not_restorable`. */
async function lockDeleted(
  tx: AppTransaction,
  scope: VolunteersScope,
  id: string,
): Promise<{ personId: string | null }> {
  const [row] = await tx<{ person_id: string | null }[]>`
    select person_id::text as person_id
    from app.volunteers
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
      and ${stillRestorable(tx)}
    for update
  `;
  if (row === undefined) {
    throw new DeletedItemsError("not_restorable");
  }
  return { personId: row.person_id };
}

/**
 * Brings a volunteer back as they were. In this order: `not_restorable`; `contact_deleted` while the
 * contact is not a visible adult, the rule adding has; `already_volunteer` when the contact was
 * added again; `limit_reached` when the list is full. The contact is locked first, then the lock
 * adding takes, so a restore and an add, or two restores, count each other.
 */
export async function restoreVolunteer(
  sql: Sql,
  scope: VolunteersScope,
  input: Who,
): Promise<void> {
  if (!isUuid(input.id)) {
    throw new DeletedItemsError("not_restorable");
  }
  await withDeletedItemsTransaction(sql, scope, async (tx) => {
    const [found] = await tx<{ person_id: string | null }[]>`
      select person_id::text as person_id
      from app.volunteers
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${input.id}::uuid
        and ${stillRestorable(tx)}
    `;
    if (found === undefined) {
      throw new DeletedItemsError("not_restorable");
    }
    const visible =
      found.person_id !== null &&
      (await visiblePersonIds(tx, [found.person_id], { childView: "presence", lock: "share" }))
        .length > 0;
    await tx`
      select pg_advisory_xact_lock(
        hashtextextended('volunteers:' || current_setting('app.community_id'), 0)
      )
    `;
    // Read again under the lock. A contact erased in between leaves no person.
    const { personId } = await lockDeleted(tx, scope, input.id);
    if (personId !== null) {
      if (!visible) {
        throw new DeletedItemsError("contact_deleted");
      }
      const again = await tx`
        select 1 from app.volunteers
        where org_id = ${scope.orgId}::uuid
          and community_id = ${scope.communityId}::uuid
          and person_id = ${personId}::uuid
          and deleted_at is null
      `;
      if (again.length > 0) {
        throw new DeletedItemsError("already_volunteer");
      }
    }
    const [count] = await tx<{ n: number }[]>`
      select count(*)::int as n
      from app.volunteers
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and deleted_at is null
    `;
    if ((count?.n ?? 0) >= VOLUNTEER_LIMIT) {
      throw new DeletedItemsError("limit_reached");
    }
    await tx`
      update app.volunteers
      set deleted_at = null, deleted_by = null
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and id = ${input.id}::uuid
    `;
    await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.restored, [input.id]);
  });
}

/**
 * Removes a deleted volunteer for good, with their checks and documents, and discards the files.
 * The contact stays. Delete now and the timer both end here. The caller holds the volunteer's row.
 */
async function removeVolunteerIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard"> | undefined,
  scope: VolunteersScope,
  id: string,
): Promise<string[]> {
  const documents = await tx<{ file_id: string }[]>`
    delete from app.volunteer_documents
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and volunteer_id = ${id}::uuid
    returning file_id::text as file_id
  `;
  const fileIds = documents.map((document) => document.file_id);
  for (const fileId of fileIds) {
    if (files === undefined) {
      throw new Error("no files service");
    }
    await files.discard(tx, scope, fileId);
  }
  await tx`
    delete from app.volunteer_checks
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and volunteer_id = ${id}::uuid
  `;
  await tx`
    delete from app.volunteers
    where org_id = ${scope.orgId}::uuid
      and community_id = ${scope.communityId}::uuid
      and id = ${id}::uuid
  `;
  return fileIds;
}

/**
 * Removes a volunteer of the Deleted list, the checks and the documents and discards every file. The
 * contact stays. The caller purges the returned files after commit.
 */
export async function deleteVolunteerNow(
  sql: Sql,
  files: Pick<FilesService, "discard">,
  scope: VolunteersScope,
  input: Who,
): Promise<{ fileIds: string[] }> {
  if (!isUuid(input.id)) {
    throw new DeletedItemsError("not_restorable");
  }
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    await lockDeleted(tx, scope, input.id);
    const fileIds = await removeVolunteerIn(tx, files, scope, input.id);
    await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.deletedNow, [input.id]);
    return { fileIds };
  });
}

/**
 * The hourly timer's part (ADR 0056): removes at most `limit` volunteers that have been in the Deleted
 * list for 720 hours, oldest first, with their checks and documents, discards their files and audits their
 * ids. Rows another transaction holds are passed over. Without a files service one with a file
 * waits.
 */
export async function purgeDeletedVolunteers(
  sql: Sql,
  files: Pick<FilesService, "discard"> | undefined,
  scope: VolunteersScope,
  limit: number,
): Promise<{ ids: string[]; fileIds: string[] }> {
  return withDeletedItemsTransaction(sql, scope, async (tx) => {
    const due = await tx<{ id: string }[]>`
      select id::text as id from app.volunteers
      where org_id = ${scope.orgId}::uuid
        and community_id = ${scope.communityId}::uuid
        and ${pastRestoring(tx)}
        ${
          files === undefined
            ? tx`and not exists (
                select 1 from app.volunteer_documents d
                where d.org_id = volunteers.org_id and d.community_id = volunteers.community_id
                  and d.volunteer_id = volunteers.id
              )`
            : tx``
        }
      order by deleted_at, id
      limit ${limit}
      for update skip locked
    `;
    const ids = due.map((row) => row.id);
    const fileIds: string[] = [];
    for (const id of ids) {
      fileIds.push(...(await removeVolunteerIn(tx, files, scope, id)));
    }
    if (ids.length > 0) {
      await appendAuditEvent(tx, {
        actorKind: "system",
        actorId: null,
        action: VOLUNTEER_AUDIT.purged,
        purpose: VOLUNTEER_AUDIT.purged,
        targetIds: ids,
      });
    }
    return { ids, fileIds };
  });
}
