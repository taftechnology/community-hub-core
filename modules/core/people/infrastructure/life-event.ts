import type { webcrypto } from "node:crypto";

import { decrypt, encrypt, type Ciphertext, type KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import { recordSuccess } from "@community-hub/usage";

import { type ChildView, isChildView } from "../domain/child-view.js";
import { PeopleError } from "../domain/error.js";
import { validateLifeEventInput, type LifeEventType } from "../domain/life-event.js";
import { recordPersonActivity } from "./activity.js";
import { derivePersonFieldKeys, householdFieldKeys, type PersonFieldKeys } from "./person-keys.js";

const LIFE_EVENT_LISTED = "people.life_event.listed";
const LIFE_EVENT_CREATED = "people.life_event.created";
const LIFE_EVENT_UPDATED = "people.life_event.updated";

export type ListLifeEventsInput = {
  personId: string;
  actorUserId: string | null;
  childView: ChildView;
  now?: Date;
};

export type LifeEventItem = {
  eventId: string;
  version: number;
  // Null for an event saved before events had titles.
  title: string | null;
  type: LifeEventType;
  date: string;
  place: string | null;
  notes: string | null;
};

export type ListLifeEventsResult = {
  items: LifeEventItem[];
};

// A child's life event as the Community Admin's list shows it: the id, and the version a write
// needs. Title, type, date, place and notes are read one at a time through the View (ADR 0017).
export type MinorLifeEventItem = {
  eventId: string;
  version: number;
};

export type LifeEventListing = {
  items: (LifeEventItem | MinorLifeEventItem)[];
};

// An event is a person's or a whole family's: exactly one of the two ids.
export type CreateLifeEventInput = (
  { personId: string; householdId?: undefined } | { householdId: string; personId?: undefined }
) & {
  title: string;
  type: string;
  date: string;
  place?: string | null | undefined;
  notes?: string | null | undefined;
  actorUserId: string | null;
  now: Date;
};

export type CreateLifeEventResult = {
  eventId: string;
  version: number;
};

export type UpdateLifeEventInput = {
  eventId: string;
  version: number;
  title: string;
  type: string;
  date: string;
  place?: string | null | undefined;
  notes?: string | null | undefined;
  actorUserId: string | null;
  now: Date;
};

export type UpdateLifeEventResult = {
  version: number;
};

type StoredLifeEvent = {
  id: string;
  version: number;
  title: Uint8Array | null;
  event_type: Uint8Array;
  event_date: Uint8Array;
  place: Uint8Array | null;
  notes: Uint8Array | null;
};

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function asCiphertext(bytes: Uint8Array): Ciphertext {
  return bytes as never;
}

function actor(actorUserId: string | null): {
  actorKind: "system" | "user";
  actorId: string | null;
} {
  if (actorUserId === null) {
    return { actorKind: "system", actorId: null };
  }
  return { actorKind: "user", actorId: actorUserId };
}

async function setting(tx: AppTransaction, name: "app.community_id"): Promise<string> {
  const rows = await tx<{ value: string }[]>`
    select current_setting(${name}) as value
  `;
  const value = rows[0]?.value;
  if (value === undefined || value.length === 0) {
    throw new Error("tenant setting is missing");
  }
  return value;
}

async function seal(
  enc: webcrypto.CryptoKey,
  keyId: string,
  eventId: string,
  communityId: string,
  label: string,
  value: string | null,
): Promise<Uint8Array | null> {
  if (value === null) {
    return null;
  }
  const ciphertext = await encrypt(enc, new TextEncoder().encode(value), uuidToBytes(keyId), {
    tag: "chub/field/v1",
    label,
    rowId: uuidToBytes(eventId),
    communityId: uuidToBytes(communityId),
  });
  return ciphertext;
}

async function openField(
  bytes: Uint8Array | null,
  enc: webcrypto.CryptoKey,
  eventId: string,
  communityId: string,
  label: string,
): Promise<string | null> {
  if (bytes === null) {
    return null;
  }
  const plain = await decrypt(asCiphertext(bytes), async () => enc, {
    tag: "chub/field/v1",
    label,
    rowId: uuidToBytes(eventId),
    communityId: uuidToBytes(communityId),
  });
  return new TextDecoder().decode(plain);
}

// Under "presence" only an adult's events can be listed, so the rows are always LifeEventItem. A
// child's events are refused as for a person that does not exist. Under "admin" a child's events
// come back as ids and versions only.
export async function listLifeEvents(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListLifeEventsInput & { childView: "presence" },
): Promise<ListLifeEventsResult>;
export async function listLifeEvents(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListLifeEventsInput,
): Promise<LifeEventListing>;
export async function listLifeEvents(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListLifeEventsInput,
): Promise<LifeEventListing> {
  if (!isChildView(input.childView)) {
    throw new PeopleError("invalid_input");
  }
  const persons = await tx<
    {
      id: string;
      is_minor: boolean;
      household_id: string | null;
    }[]
  >`
    select id::text as id, is_minor, household_id::text as household_id
    from app.persons
    where id = ${input.personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  const person = persons[0];
  if (person === undefined) {
    throw new PeopleError("life_event_not_found");
  }

  if (person.is_minor) {
    if (input.childView !== "admin") {
      throw new PeopleError("life_event_not_found");
    }
    const ids = await tx<{ id: string; version: number }[]>`
      select id::text as id, version
      from app.life_events
      where person_id = ${person.id}::uuid
        and org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
      order by id asc
    `;
    if (ids.length > 50) {
      throw new PeopleError("too_many");
    }
    const childRecorded = actor(input.actorUserId);
    await appendAuditEvent(tx, {
      actorKind: childRecorded.actorKind,
      actorId: childRecorded.actorId,
      action: LIFE_EVENT_LISTED,
      purpose: LIFE_EVENT_LISTED,
      targetIds: ids.length === 0 ? [person.id] : ids.map((row) => row.id),
    });
    return { items: ids.map((row) => ({ eventId: row.id, version: row.version })) };
  }

  const rows = await tx<StoredLifeEvent[]>`
    select
      id::text as id,
      version,
      title,
      event_type,
      event_date,
      place,
      notes
    from app.life_events
    where person_id = ${person.id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  if (rows.length > 50) {
    throw new PeopleError("too_many");
  }

  const communityId = await setting(tx, "app.community_id");
  const keys = await derivePersonFieldKeys(tx, kms, keyArn, {
    isMinor: false,
    householdId: person.household_id,
  });

  const items: LifeEventItem[] = [];
  for (const row of rows) {
    const title = await openField(
      row.title,
      keys.enc,
      row.id,
      communityId,
      "people.life_event_title",
    );
    const typeStr = await openField(
      row.event_type,
      keys.enc,
      row.id,
      communityId,
      "people.life_event_type",
    );
    const dateStr = await openField(
      row.event_date,
      keys.enc,
      row.id,
      communityId,
      "people.life_event_date",
    );
    const place = await openField(
      row.place,
      keys.enc,
      row.id,
      communityId,
      "people.life_event_place",
    );
    const notes = await openField(
      row.notes,
      keys.enc,
      row.id,
      communityId,
      "people.life_event_notes",
    );
    if (typeStr === null || dateStr === null) {
      throw new Error("life event field is missing");
    }
    items.push({
      eventId: row.id,
      version: row.version,
      title,
      type: typeStr as LifeEventType,
      date: dateStr,
      place,
      notes,
    });
  }

  items.sort((a, b) => b.date.localeCompare(a.date));

  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: LIFE_EVENT_LISTED,
    purpose: LIFE_EVENT_LISTED,
    targetIds: items.length === 0 ? [person.id] : items.map((item) => item.eventId),
  });

  return { items };
}

// What a new event is about, locked until the transaction ends so the cap cannot be passed by two
// creates at once, with the keys that seal it.
type LockedSubject = {
  personId: string | null;
  familyId: string | null;
  keys: (kms: KmsPort, keyArn: string) => Promise<PersonFieldKeys>;
};

async function lockPersonSubject(tx: AppTransaction, personId: string): Promise<LockedSubject> {
  const persons = await tx<
    {
      id: string;
      is_minor: boolean;
      household_id: string | null;
    }[]
  >`
    select id::text as id, is_minor, household_id::text as household_id
    from app.persons
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for update
  `;
  const person = persons[0];
  if (person === undefined) {
    throw new PeopleError("life_event_not_found");
  }

  const countRows = await tx<{ count: string }[]>`
    select count(*)::text as count
    from app.life_events
    where person_id = ${person.id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  if (Number(countRows[0]?.count ?? 0) >= 50) {
    throw new PeopleError("too_many");
  }

  return {
    personId: person.id,
    familyId: null,
    keys: (kms, keyArn) =>
      derivePersonFieldKeys(tx, kms, keyArn, {
        isMinor: person.is_minor,
        householdId: person.household_id,
      }),
  };
}

// The family is looked up in the caller's community, never trusted from input. Its own events are
// sealed under its household key, whoever the members are.
async function lockFamilySubject(tx: AppTransaction, householdId: string): Promise<LockedSubject> {
  const households = await tx<{ id: string }[]>`
    select id::text as id
    from app.households
    where id = ${householdId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
    for update
  `;
  const household = households[0];
  if (household === undefined) {
    throw new PeopleError("life_event_not_found");
  }

  const countRows = await tx<{ count: string }[]>`
    select count(*)::text as count
    from app.life_events
    where household_id = ${household.id}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  if (Number(countRows[0]?.count ?? 0) >= 50) {
    throw new PeopleError("too_many");
  }

  return {
    personId: null,
    familyId: household.id,
    keys: (kms, keyArn) => householdFieldKeys(tx, kms, keyArn, household.id),
  };
}

export async function createLifeEvent(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: CreateLifeEventInput,
): Promise<CreateLifeEventResult> {
  const validated = validateLifeEventInput(
    {
      title: input.title,
      type: input.type,
      date: input.date,
      place: input.place,
      notes: input.notes,
    },
    input.now,
  );

  if ((input.personId === undefined) === (input.householdId === undefined)) {
    throw new PeopleError("invalid_input");
  }
  const subject =
    input.householdId === undefined
      ? await lockPersonSubject(tx, input.personId)
      : await lockFamilySubject(tx, input.householdId);

  const communityId = await setting(tx, "app.community_id");
  const keys = await subject.keys(kms, keyArn);

  const eventId = newId();
  const title = await seal(
    keys.enc,
    keys.keyId,
    eventId,
    communityId,
    "people.life_event_title",
    validated.title,
  );
  const eventType = await seal(
    keys.enc,
    keys.keyId,
    eventId,
    communityId,
    "people.life_event_type",
    validated.type,
  );
  const eventDate = await seal(
    keys.enc,
    keys.keyId,
    eventId,
    communityId,
    "people.life_event_date",
    validated.date,
  );
  const place = await seal(
    keys.enc,
    keys.keyId,
    eventId,
    communityId,
    "people.life_event_place",
    validated.place,
  );
  const notes = await seal(
    keys.enc,
    keys.keyId,
    eventId,
    communityId,
    "people.life_event_notes",
    validated.notes,
  );

  await tx`
    insert into app.life_events (
      id,
      org_id,
      community_id,
      person_id,
      household_id,
      version,
      title,
      event_type,
      event_date,
      place,
      notes
    ) values (
      ${eventId}::uuid,
      current_setting('app.org_id')::uuid,
      current_setting('app.community_id')::uuid,
      ${subject.personId}::uuid,
      ${subject.familyId}::uuid,
      1,
      ${title},
      ${eventType},
      ${eventDate},
      ${place},
      ${notes}
    )
  `;

  await recordSuccess(tx, "people.households", input.now);

  // An adult's event only: nothing is written for a child's, and a family event has no person.
  if (subject.personId !== null) {
    await recordPersonActivity(tx, {
      personId: subject.personId,
      kind: "life_event_added",
      actorUserId: input.actorUserId,
      now: input.now,
      detail: { lifeEventId: eventId },
    });
  }

  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: LIFE_EVENT_CREATED,
    purpose: LIFE_EVENT_CREATED,
    targetIds: [eventId],
  });

  return { eventId, version: 1 };
}

// An event an update may change, with what its key is derived from. A person's event names the
// person's family (null when they have none); a family event names its own family.
type EditableEvent = { version: number } & (
  | { personId: string; isMinor: boolean; householdId: string | null }
  | { personId: null; householdId: string }
);

async function findPersonEvent(
  tx: AppTransaction,
  eventId: string,
): Promise<EditableEvent | undefined> {
  const rows = await tx<
    {
      person_id: string;
      version: number;
      is_minor: boolean;
      household_id: string | null;
    }[]
  >`
    select
      e.person_id::text as person_id,
      e.version,
      p.is_minor,
      p.household_id::text as household_id
    from app.life_events e
    inner join app.persons p on p.id = e.person_id
    where e.id = ${eventId}::uuid
      and e.org_id = current_setting('app.org_id')::uuid
      and e.community_id = current_setting('app.community_id')::uuid
      and e.deleted_at is null
      and p.org_id = current_setting('app.org_id')::uuid
      and p.community_id = current_setting('app.community_id')::uuid
      and p.deleted_at is null
    for share of p
  `;
  const row = rows[0];
  return row === undefined
    ? undefined
    : {
        version: row.version,
        personId: row.person_id,
        isMinor: row.is_minor,
        householdId: row.household_id,
      };
}

async function findFamilyEvent(
  tx: AppTransaction,
  eventId: string,
): Promise<EditableEvent | undefined> {
  const rows = await tx<{ version: number; household_id: string }[]>`
    select e.version, h.id::text as household_id
    from app.life_events e
    inner join app.households h on h.id = e.household_id
    where e.id = ${eventId}::uuid
      and e.org_id = current_setting('app.org_id')::uuid
      and e.community_id = current_setting('app.community_id')::uuid
      and e.deleted_at is null
      and h.org_id = current_setting('app.org_id')::uuid
      and h.community_id = current_setting('app.community_id')::uuid
      and h.deleted_at is null
    for share of h
  `;
  const row = rows[0];
  return row === undefined
    ? undefined
    : { version: row.version, personId: null, householdId: row.household_id };
}

export async function updateLifeEvent(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: UpdateLifeEventInput,
): Promise<UpdateLifeEventResult> {
  const validated = validateLifeEventInput(
    {
      title: input.title,
      type: input.type,
      date: input.date,
      place: input.place,
      notes: input.notes,
    },
    input.now,
  );

  const existing =
    (await findPersonEvent(tx, input.eventId)) ?? (await findFamilyEvent(tx, input.eventId));
  if (existing === undefined) {
    throw new PeopleError("life_event_not_found");
  }
  if (existing.version !== input.version) {
    throw new PeopleError("conflict");
  }

  const communityId = await setting(tx, "app.community_id");
  const keys =
    existing.personId === null
      ? await householdFieldKeys(tx, kms, keyArn, existing.householdId)
      : await derivePersonFieldKeys(tx, kms, keyArn, {
          isMinor: existing.isMinor,
          householdId: existing.householdId,
        });

  const title = await seal(
    keys.enc,
    keys.keyId,
    input.eventId,
    communityId,
    "people.life_event_title",
    validated.title,
  );
  const eventType = await seal(
    keys.enc,
    keys.keyId,
    input.eventId,
    communityId,
    "people.life_event_type",
    validated.type,
  );
  const eventDate = await seal(
    keys.enc,
    keys.keyId,
    input.eventId,
    communityId,
    "people.life_event_date",
    validated.date,
  );
  const place = await seal(
    keys.enc,
    keys.keyId,
    input.eventId,
    communityId,
    "people.life_event_place",
    validated.place,
  );
  const notes = await seal(
    keys.enc,
    keys.keyId,
    input.eventId,
    communityId,
    "people.life_event_notes",
    validated.notes,
  );

  const nextVersion = input.version + 1;
  const updated = await tx<{ version: number }[]>`
    update app.life_events
    set
      version = ${nextVersion},
      title = ${title},
      event_type = ${eventType},
      event_date = ${eventDate},
      place = ${place},
      notes = ${notes}
    where id = ${input.eventId}::uuid
      and version = ${input.version}
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
    returning version
  `;
  if (updated[0] === undefined) {
    throw new PeopleError("conflict");
  }

  if (existing.personId !== null) {
    await recordPersonActivity(tx, {
      personId: existing.personId,
      kind: "life_event_updated",
      actorUserId: input.actorUserId,
      now: input.now,
      detail: { lifeEventId: input.eventId },
    });
  }

  const recorded = actor(input.actorUserId);
  await appendAuditEvent(tx, {
    actorKind: recorded.actorKind,
    actorId: recorded.actorId,
    action: LIFE_EVENT_UPDATED,
    purpose: LIFE_EVENT_UPDATED,
    targetIds: [input.eventId],
  });

  return { version: nextVersion };
}
