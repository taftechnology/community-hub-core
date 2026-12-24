import type { KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import { type ChildView, isChildView } from "../domain/child-view.js";
import { PeopleError } from "../domain/error.js";
import { recordPersonActivity } from "./activity.js";
import {
  findFamilyEvent,
  findPersonEvent,
  openItem,
  setting,
  type LifeEventItem,
  type StoredLifeEvent,
} from "./life-event.js";
import { communityFieldKeys, householdFieldKeys, type PersonFieldKeys } from "./person-keys.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIFE_EVENT_DELETED = "people.life_event.deleted";
const LIFE_EVENT_RESTORED = "people.life_event.restored";
const LIFE_EVENT_LISTED = "people.life_event.listed";

const DELETED_LIST_LIMIT = 200;
const VISIBLE_CAP = 50;

// None of these services checks a permission: the routes do. childView says whether the caller is
// a Community Admin; to anyone else a child's event does not exist.
export type HideLifeEventInput = {
  eventId: string;
  version: number;
  actorUserId: string;
  childView: ChildView;
  // When the activity entry happened. The hide itself is stamped by the database.
  now: Date;
};

export type HideLifeEventResult = {
  eventId: string;
  version: number;
};

export type RestoreLifeEventInput = HideLifeEventInput;
export type RestoreLifeEventResult = HideLifeEventResult;

export type ListDeletedLifeEventsInput = (
  { personId: string; householdId?: undefined } | { householdId: string; personId?: undefined }
) & {
  actorUserId: string | null;
  childView: ChildView;
};

// An adult's or a family's hidden event. subject is named in a family's list only.
export type DeletedLifeEventItem = LifeEventItem & {
  subject?: string;
  deletedAt: string;
};

// A child's hidden event: nothing of it is shown.
export type DeletedMinorLifeEventItem = {
  eventId: string;
  version: number;
  deletedAt: string;
};

export type ListDeletedLifeEventsResult = {
  items: (DeletedLifeEventItem | DeletedMinorLifeEventItem)[];
  // True when events hidden longer ago were left out.
  truncated: boolean;
};

function checkWrite(input: HideLifeEventInput): void {
  if (
    typeof input.eventId !== "string" ||
    !UUID_RE.test(input.eventId) ||
    typeof input.version !== "number" ||
    !Number.isInteger(input.version) ||
    input.version < 1 ||
    typeof input.actorUserId !== "string" ||
    !UUID_RE.test(input.actorUserId) ||
    !isChildView(input.childView)
  ) {
    throw new PeopleError("invalid_input");
  }
}

// The activity entry (for a person's event) and the audit row of one delete or restore. Ids only.
async function record(
  tx: AppTransaction,
  input: HideLifeEventInput,
  personId: string | null,
  kind: "life_event_deleted" | "life_event_restored",
  action: string,
): Promise<void> {
  // A family event has no person, and recordPersonActivity writes nothing for a child.
  if (personId !== null) {
    await recordPersonActivity(tx, {
      personId,
      kind,
      actorUserId: input.actorUserId,
      now: input.now,
      detail: { lifeEventId: input.eventId },
    });
  }
  await appendAuditEvent(tx, {
    actorKind: "user",
    actorId: input.actorUserId,
    action,
    purpose: action,
    targetIds: [input.eventId],
  });
}

// Hides an event. It can be restored for 720 hours and is then purged.
export async function hideLifeEvent(
  tx: AppTransaction,
  input: HideLifeEventInput,
): Promise<HideLifeEventResult> {
  checkWrite(input);
  const event =
    (await findPersonEvent(tx, input.eventId)) ?? (await findFamilyEvent(tx, input.eventId));
  if (
    event === undefined ||
    (event.personId !== null && event.isMinor && input.childView !== "admin")
  ) {
    throw new PeopleError("life_event_not_found");
  }
  if (event.version !== input.version) {
    throw new PeopleError("conflict");
  }

  const updated = await tx<{ version: number }[]>`
    update app.life_events
    set
      deleted_at = now(),
      deleted_by = ${input.actorUserId}::uuid,
      version = version + 1
    where id = ${input.eventId}::uuid
      and version = ${input.version}
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    returning version
  `;
  const row = updated[0];
  if (row === undefined) {
    throw new PeopleError("conflict");
  }

  await record(tx, input, event.personId, "life_event_deleted", LIFE_EVENT_DELETED);
  return { eventId: input.eventId, version: row.version };
}

// The person or family of a hidden event, locked as a create locks it, so a create and a restore
// cannot both pass the cap.
async function lockSubject(
  tx: AppTransaction,
  event: { person_id: string | null; household_id: string | null },
): Promise<{ isMinor: boolean; hidden: boolean } | undefined> {
  const rows =
    event.person_id !== null
      ? await tx<{ is_minor: boolean; hidden: boolean }[]>`
          select is_minor, deleted_at is not null as hidden
          from app.persons
          where id = ${event.person_id}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
          for update
        `
      : await tx<{ is_minor: boolean; hidden: boolean }[]>`
          select false as is_minor, deleted_at is not null as hidden
          from app.households
          where id = ${event.household_id}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
          for update
        `;
  const row = rows[0];
  return row === undefined ? undefined : { isMinor: row.is_minor, hidden: row.hidden };
}

export async function restoreLifeEvent(
  tx: AppTransaction,
  input: RestoreLifeEventInput,
): Promise<RestoreLifeEventResult> {
  checkWrite(input);
  // Hidden for less than 720 hours: after that it is as good as purged.
  const events = await tx<
    { version: number; person_id: string | null; household_id: string | null }[]
  >`
    select version, person_id::text as person_id, household_id::text as household_id
    from app.life_events
    where id = ${input.eventId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is not null
      and deleted_at > now() - interval '720 hours'
  `;
  const event = events[0];
  if (event === undefined) {
    throw new PeopleError("life_event_not_found");
  }
  const subject = await lockSubject(tx, event);
  // Before any 409: a non-admin learns nothing about a child's event.
  if (subject === undefined || (subject.isMinor && input.childView !== "admin")) {
    throw new PeopleError("life_event_not_found");
  }
  if (event.version !== input.version) {
    throw new PeopleError("conflict");
  }
  if (subject.hidden) {
    throw new PeopleError("subject_hidden");
  }

  const counted = await tx<{ count: string }[]>`
    select count(*)::text as count
    from app.life_events
    where (person_id = ${event.person_id}::uuid or household_id = ${event.household_id}::uuid)
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  if (Number(counted[0]?.count ?? 0) >= VISIBLE_CAP) {
    throw new PeopleError("too_many");
  }

  const updated = await tx<{ version: number }[]>`
    update app.life_events
    set
      deleted_at = null,
      deleted_by = null,
      version = version + 1
    where id = ${input.eventId}::uuid
      and version = ${input.version}
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is not null
    returning version
  `;
  const row = updated[0];
  if (row === undefined) {
    throw new PeopleError("conflict");
  }

  await record(tx, input, event.person_id, "life_event_restored", LIFE_EVENT_RESTORED);
  return { eventId: input.eventId, version: row.version };
}

type HiddenRow = StoredLifeEvent & { person_id: string | null; deleted_at: Date };

async function recordListed(
  tx: AppTransaction,
  actorUserId: string | null,
  subjectId: string,
  items: { eventId: string }[],
): Promise<void> {
  await appendAuditEvent(tx, {
    actorKind: actorUserId === null ? "system" : "user",
    actorId: actorUserId,
    action: LIFE_EVENT_LISTED,
    purpose: LIFE_EVENT_LISTED,
    targetIds: items.length === 0 ? [subjectId] : items.map((item) => item.eventId),
  });
}

// The events of one person, or of a family and its adults, hidden for less than 720 hours, newest
// hidden first. By family a child's event is never here, whatever the child view.
export async function listDeletedLifeEvents(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListDeletedLifeEventsInput,
): Promise<ListDeletedLifeEventsResult> {
  if (
    !isChildView(input.childView) ||
    (input.personId === undefined) === (input.householdId === undefined)
  ) {
    throw new PeopleError("invalid_input");
  }

  let subjectId: string;
  let isMinor = false;
  if (input.householdId === undefined) {
    const persons = await tx<{ id: string; is_minor: boolean }[]>`
      select id::text as id, is_minor
      from app.persons
      where id = ${input.personId}::uuid
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and deleted_at is null
    `;
    const person = persons[0];
    if (person === undefined || (person.is_minor && input.childView !== "admin")) {
      throw new PeopleError("life_event_not_found");
    }
    subjectId = person.id;
    isMinor = person.is_minor;
  } else {
    const households = await tx<{ id: string }[]>`
      select id::text as id
      from app.households
      where id = ${input.householdId}::uuid
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and deleted_at is null
    `;
    const household = households[0];
    if (household === undefined) {
      throw new PeopleError("life_event_not_found");
    }
    subjectId = household.id;
  }

  const byFamily = input.householdId !== undefined;
  const rows = await tx<HiddenRow[]>`
    select
      e.id::text as id,
      e.version,
      e.title,
      e.event_type,
      e.event_date,
      e.place,
      e.notes,
      e.person_id::text as person_id,
      e.deleted_at
    from app.life_events e
    left join app.persons p
      on p.id = e.person_id
      and p.org_id = current_setting('app.org_id')::uuid
      and p.community_id = current_setting('app.community_id')::uuid
      and p.deleted_at is null
    where e.org_id = current_setting('app.org_id')::uuid
      and e.community_id = current_setting('app.community_id')::uuid
      and e.deleted_at is not null
      and e.deleted_at > now() - interval '720 hours'
      and ${
        byFamily
          ? tx`(e.household_id = ${subjectId}::uuid
                or (p.household_id = ${subjectId}::uuid and p.is_minor = false))`
          : tx`p.id = ${subjectId}::uuid`
      }
    order by e.deleted_at desc, e.id desc
  `;
  const kept = rows.slice(0, DELETED_LIST_LIMIT);
  const truncated = rows.length > DELETED_LIST_LIMIT;

  if (isMinor) {
    const items = kept.map((row) => ({
      eventId: row.id,
      version: row.version,
      deletedAt: row.deleted_at.toISOString(),
    }));
    await recordListed(tx, input.actorUserId, subjectId, items);
    return { items, truncated };
  }

  const communityId = await setting(tx, "app.community_id");
  let familyKeys: PersonFieldKeys | undefined;
  let adultKeys: PersonFieldKeys | undefined;
  const items: DeletedLifeEventItem[] = [];
  for (const row of kept) {
    // A family's own event is sealed under its household key, an adult's under the community key.
    const keys =
      row.person_id === null
        ? (familyKeys ??= await householdFieldKeys(tx, kms, keyArn, subjectId))
        : (adultKeys ??= await communityFieldKeys(tx, kms, keyArn));
    const item = await openItem(row, keys.enc, communityId);
    items.push({
      ...item,
      ...(byFamily ? { subject: row.person_id ?? "family" } : {}),
      deletedAt: row.deleted_at.toISOString(),
    });
  }

  await recordListed(tx, input.actorUserId, subjectId, items);
  return { items, truncated };
}
