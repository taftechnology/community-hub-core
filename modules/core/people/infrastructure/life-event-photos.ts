import type { Sql } from "postgres";

import {
  appendAuditEvent,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";

import { type ChildView, isChildView } from "../domain/child-view.js";
import { PeopleError } from "../domain/error.js";
import { findFamilyEvent, findPersonEvent } from "./life-event.js";

// Photos on an adult's or a family's life event (spec 2026-12-26-life-event-photos). A child's
// event holds none. Nothing here checks a permission: the routes do.

export const LIFE_EVENT_PHOTO_LIMIT = 12;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHOTOS_CONFIRMED = "people.life_event.photos_confirmed";

type Scope = { orgId: string; communityId: string };

// What core/people needs from the file store. It never imports core/files.
export interface LifeEventPhotoFiles {
  // Outside any transaction: checks an uploaded file and puts it where it is served from. A file
  // that cannot be used throws PeopleError("photo_unusable"), here and in claim.
  prepare(scope: Scope, fileId: string): Promise<void>;
  // Inside the save.
  claim(tx: AppTransaction, scope: Scope, fileId: string): Promise<void>;
  // After the commit that took the photos off.
  purge(scope: Scope, fileIds: readonly string[]): Promise<void>;
  link(scope: Scope, fileId: string): Promise<string>;
}

export type LifeEventPhotos = {
  // The event's photos after the save, in order.
  fileIds: readonly string[];
  // The promise that no child can be seen. Asked for when a photo is new to the event.
  noChildrenConfirmed?: boolean | undefined;
  childView: ChildView;
  files: LifeEventPhotoFiles;
};

export type LifeEventPhotoLog = (message: string, fields: { errorClass: string }) => void;

type Stored = { id: string; file_id: string; position: number };

type Plan = { fileIds: string[]; stored: Stored[]; added: string[] };

function errorClass(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

// The checks of a save, in the spec's order, once the event or person is known: a child's event,
// then the box, then the files. Null when there is nothing to do.
async function plan(
  tx: AppTransaction,
  subject: { eventId: string | null; isMinor: boolean },
  photos: LifeEventPhotos,
): Promise<Plan | null> {
  if (!isChildView(photos.childView)) {
    throw new PeopleError("invalid_input");
  }
  if (subject.isMinor) {
    if (photos.childView !== "admin") {
      throw new PeopleError("life_event_not_found");
    }
    if (photos.fileIds.length > 0) {
      throw new PeopleError("photo_not_allowed");
    }
    return null;
  }
  if (photos.fileIds.length > LIFE_EVENT_PHOTO_LIMIT) {
    throw new PeopleError("invalid_input");
  }

  const fileIds = photos.fileIds.map((id) => id.toLowerCase());
  const stored =
    subject.eventId === null
      ? []
      : await tx<Stored[]>`
          select id::text as id, file_id::text as file_id, position
          from app.life_event_photos
          where event_id = ${subject.eventId}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
        `;
  const kept = new Set(stored.map((photo) => photo.file_id));
  const added = [...new Set(fileIds.filter((id) => !kept.has(id)))];
  if (added.length > 0 && photos.noChildrenConfirmed !== true) {
    throw new PeopleError("no_children_confirmation");
  }

  if (new Set(fileIds).size !== fileIds.length || fileIds.some((id) => !UUID_RE.test(id))) {
    throw new PeopleError("photo_unusable");
  }
  if (added.length > 0) {
    const held = await tx`
      select 1
      from app.life_event_photos
      where file_id = any(${added}::uuid[])
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
      limit 1
    `;
    if (held.length > 0) {
      throw new PeopleError("photo_unusable");
    }
  }
  return { fileIds, stored: [...stored], added };
}

export type PrepareLifeEventPhotosInput = (
  | { eventId: string; personId?: undefined; householdId?: undefined }
  | { personId: string; eventId?: undefined; householdId?: undefined }
  | { householdId: string; eventId?: undefined; personId?: undefined }
) & { photos: LifeEventPhotos };

async function findSubject(
  tx: AppTransaction,
  input: PrepareLifeEventPhotosInput,
): Promise<{ eventId: string | null; isMinor: boolean }> {
  if (input.eventId !== undefined) {
    const event =
      (await findPersonEvent(tx, input.eventId)) ?? (await findFamilyEvent(tx, input.eventId));
    if (event === undefined) {
      throw new PeopleError("life_event_not_found");
    }
    return { eventId: input.eventId, isMinor: event.personId !== null && event.isMinor };
  }
  const found =
    input.personId !== undefined
      ? await tx<{ is_minor: boolean }[]>`
          select is_minor
          from app.persons
          where id = ${input.personId}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and deleted_at is null
        `
      : await tx<{ is_minor: boolean }[]>`
          select false as is_minor
          from app.households
          where id = ${input.householdId}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and deleted_at is null
        `;
  const row = found[0];
  if (row === undefined) {
    throw new PeopleError("life_event_not_found");
  }
  return { eventId: null, isMinor: row.is_minor };
}

// Before the save, outside its transaction: the same checks in a short transaction of their own,
// then the new files are made ready. The save checks again under its locks.
export async function prepareLifeEventPhotos(
  sql: Sql,
  scope: Scope,
  input: PrepareLifeEventPhotosInput,
): Promise<void> {
  const planned = await withAppTransaction(sql, scope, async (tx) =>
    plan(tx, await findSubject(tx, input), input.photos),
  );
  for (const fileId of planned?.added ?? []) {
    await input.photos.files.prepare(scope, fileId);
  }
}

// The database's own refusals get the codes of the checks above.
export function databaseRefusal(error: unknown): unknown {
  const { code, constraint_name: constraint } = error as {
    code?: unknown;
    constraint_name?: unknown;
  };
  if (code === "23514" && constraint === "life_event_photos_adult_only") {
    return new PeopleError("photo_not_allowed");
  }
  if (
    (code === "23505" && constraint === "life_event_photos_file_id_unique") ||
    (code === "23503" && constraint === "life_event_photos_file_fk")
  ) {
    return new PeopleError("photo_unusable");
  }
  return error;
}

// Inside the save, after the event row is written and so locked. Returns the files taken off.
export async function writeLifeEventPhotos(
  tx: AppTransaction,
  input: {
    eventId: string;
    isMinor: boolean;
    actorUserId: string | null;
    now: Date;
    photos: LifeEventPhotos;
  },
): Promise<string[]> {
  const planned = await plan(tx, input, input.photos);
  if (planned === null) {
    return [];
  }
  const settings = await tx<{ org_id: string; community_id: string }[]>`
    select current_setting('app.org_id') as org_id,
      current_setting('app.community_id') as community_id
  `;
  const scope = { orgId: settings[0]!.org_id, communityId: settings[0]!.community_id };

  const removed = planned.stored.filter((photo) => !planned.fileIds.includes(photo.file_id));
  if (removed.length > 0) {
    await tx`
      delete from app.life_event_photos
      where id = any(${removed.map((photo) => photo.id)}::uuid[])
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
    `;
  }

  for (const [position, fileId] of planned.fileIds.entries()) {
    const kept = planned.stored.find((photo) => photo.file_id === fileId);
    if (kept !== undefined) {
      if (kept.position !== position) {
        await tx`
          update app.life_event_photos
          set position = ${position}
          where id = ${kept.id}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
        `;
      }
      continue;
    }
    if (input.actorUserId === null) {
      throw new PeopleError("invalid_input");
    }
    await input.photos.files.claim(tx, scope, fileId);
    try {
      await tx`
        insert into app.life_event_photos (
          org_id,
          community_id,
          id,
          event_id,
          position,
          file_id,
          no_children_confirmed_at,
          no_children_confirmed_by_user_id,
          created_at
        ) values (
          current_setting('app.org_id')::uuid,
          current_setting('app.community_id')::uuid,
          ${newId()}::uuid,
          ${input.eventId}::uuid,
          ${position},
          ${fileId}::uuid,
          ${input.now},
          ${input.actorUserId}::uuid,
          ${input.now}
        )
      `;
    } catch (error) {
      throw databaseRefusal(error);
    }
  }

  if (planned.added.length > 0) {
    await appendAuditEvent(tx, {
      actorKind: "user",
      actorId: input.actorUserId,
      action: PHOTOS_CONFIRMED,
      purpose: PHOTOS_CONFIRMED,
      targetIds: [input.eventId],
    });
  }
  return removed.map((photo) => photo.file_id);
}

// Removes the objects of photos a committed save took off. Best effort: the files are already
// marked, so the next sweep in the community removes what this could not.
export async function purgeRemovedLifeEventPhotos(
  files: LifeEventPhotoFiles,
  scope: Scope,
  fileIds: readonly string[],
  log: LifeEventPhotoLog,
): Promise<void> {
  if (fileIds.length === 0) {
    return;
  }
  try {
    await files.purge(scope, fileIds);
  } catch (error) {
    log("life_event_photo_purge_failed", { errorClass: errorClass(error) });
  }
}

// The files of one event's photos, in order. A child's, hidden or unknown event does not exist.
export async function readLifeEventPhotoFiles(
  tx: AppTransaction,
  input: { eventId: string },
): Promise<string[]> {
  const event =
    (await findPersonEvent(tx, input.eventId)) ?? (await findFamilyEvent(tx, input.eventId));
  if (event === undefined || (event.personId !== null && event.isMinor)) {
    throw new PeopleError("life_event_not_found");
  }
  const rows = await tx<{ file_id: string }[]>`
    select file_id::text as file_id
    from app.life_event_photos
    where event_id = ${input.eventId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    order by position, id
  `;
  return rows.map((row) => row.file_id);
}

// A link for each file, in order; null where none can be made. Never inside a transaction: the file
// store reads the file's row on a connection of its own. One log line, by error class only.
export async function linkLifeEventPhotos(
  files: LifeEventPhotoFiles | undefined,
  scope: Scope,
  fileIds: readonly string[],
  log: LifeEventPhotoLog,
): Promise<(string | null)[]> {
  const links: (string | null)[] = [];
  let failed: string | undefined;
  for (const fileId of fileIds) {
    try {
      links.push(files === undefined ? null : await files.link(scope, fileId));
    } catch (error) {
      failed ??= errorClass(error);
      links.push(null);
    }
  }
  if (failed !== undefined) {
    log("life_event_photo_link_failed", { errorClass: failed });
  }
  return links;
}

export type LifeEventCover = {
  photoCount?: number;
  firstPhotoUrl?: string | null;
};

// Adds the card's photo to a list's items, after the list's own transaction. A child's item has no
// date and is left as it is; a deleted event gets its count alone.
export async function addLifeEventPhotos<T extends { eventId: string }>(
  sql: Sql,
  scope: Scope,
  items: readonly T[],
  links: { files: LifeEventPhotoFiles | undefined; log: LifeEventPhotoLog },
): Promise<(T & LifeEventCover)[]> {
  const eventIds = items.filter((item) => "date" in item).map((item) => item.eventId);
  const found = await withAppTransaction(
    sql,
    scope,
    (tx) => tx<{ event_id: string; photos: number; cover: string }[]>`
      select event_id::text as event_id,
        count(*)::int as photos,
        (array_agg(file_id::text order by position, id))[1] as cover
      from app.life_event_photos
      where event_id = any(${eventIds}::uuid[])
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
      group by event_id
    `,
  );
  const byEvent = new Map(found.map((row) => [row.event_id, row]));
  const shown = items.filter((item) => "date" in item && !("deletedAt" in item));
  const covers = shown.flatMap((item) => byEvent.get(item.eventId)?.cover ?? []);
  const urls = await linkLifeEventPhotos(links.files, scope, covers, links.log);
  const urlOf = new Map(covers.map((fileId, index) => [fileId, urls[index] ?? null]));

  return items.map((item) => {
    if (!("date" in item)) {
      return { ...item };
    }
    const photos = byEvent.get(item.eventId);
    return {
      ...item,
      photoCount: photos?.photos ?? 0,
      ...("deletedAt" in item
        ? {}
        : { firstPhotoUrl: photos === undefined ? null : (urlOf.get(photos.cover) ?? null) }),
    };
  });
}
