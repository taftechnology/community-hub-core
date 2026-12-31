import type { webcrypto } from "node:crypto";

import { decrypt, encrypt, type Ciphertext, type KmsPort } from "@community-hub/crypto";
import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";

import { PeopleError } from "../domain/error.js";
import {
  cleanPastoralNote,
  PASTORAL_NOTE_LIMIT,
  PASTORAL_NOTE_PAGE_SIZE,
} from "../domain/pastoral-note.js";
import { communityFieldKeys, householdFieldKeys, type PersonFieldKeys } from "./person-keys.js";

const LISTED = "people.pastoral_note.listed";
const CREATED = "people.pastoral_note.created";
const UPDATED = "people.pastoral_note.updated";
const DELETED = "people.pastoral_note.deleted";
const LABEL = "people.pastoral_note";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURSOR_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,256}$/;

/** Whose note it is: a family's, or an adult contact's. */
export type PastoralNoteOwner =
  { householdId: string; personId?: undefined } | { personId: string; householdId?: undefined };

export type PastoralNote = {
  noteId: string;
  version: number;
  body: string;
  // Null for a note brought from the old site.
  authorUserId: string | null;
  createdAt: Date;
  // Later than createdAt once the note has been edited.
  updatedAt: Date;
};

export type ListPastoralNotesInput = PastoralNoteOwner & {
  cursor?: string | undefined;
  actorUserId: string;
};

export type ListPastoralNotesResult = {
  // Newest first.
  items: PastoralNote[];
  nextCursor: string | null;
};

export type CreatePastoralNoteInput = PastoralNoteOwner & {
  body: string;
  actorUserId: string;
  now: Date;
};

export type UpdatePastoralNoteInput = PastoralNoteOwner & {
  noteId: string;
  version: number;
  body: string;
  actorUserId: string;
  now: Date;
};

export type DeletePastoralNoteInput = PastoralNoteOwner & {
  noteId: string;
  actorUserId: string;
};

type Owner = { id: string; householdId: string | null; personId: string | null };

type Cursor = { createdAt: string; id: string };

function asCiphertext(bytes: Uint8Array): Ciphertext {
  return bytes as never;
}

function uuidToBytes(uuid: string): Uint8Array {
  const hex = uuid.replaceAll("-", "");
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new PeopleError("invalid_input");
  }
  return value.toLowerCase();
}

function parseOwner(input: PastoralNoteOwner): Owner {
  if ((input.householdId === undefined) === (input.personId === undefined)) {
    throw new PeopleError("invalid_input");
  }
  if (input.householdId !== undefined) {
    const id = uuid(input.householdId);
    return { id, householdId: id, personId: null };
  }
  const id = uuid(input.personId);
  return { id, householdId: null, personId: id };
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), "utf8").toString(
    "base64url",
  );
}

// A cursor that is not one this module made is refused before it reaches SQL.
function decodeCursor(value: unknown): Cursor {
  if (typeof value !== "string" || !CURSOR_RE.test(value)) {
    throw new PeopleError("invalid_input");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new PeopleError("invalid_input");
  }
  const { c, i } = (parsed ?? {}) as { c?: unknown; i?: unknown };
  if (
    typeof c !== "string" ||
    !CURSOR_TIME_RE.test(c) ||
    Number.isNaN(Date.parse(c)) ||
    typeof i !== "string" ||
    !UUID_RE.test(i)
  ) {
    throw new PeopleError("invalid_input");
  }
  return { createdAt: c, id: i };
}

// A hidden, erased or child's id, and one of another community, answer as an unknown one. A write
// takes the row lock, so two writes cannot pass the limit and nothing lands on a row being erased.
async function findOwner(tx: AppTransaction, owner: Owner, lock: boolean): Promise<void> {
  const locking = lock ? tx`for update` : tx``;
  const rows =
    owner.householdId !== null
      ? await tx`
          select 1 from app.households
          where id = ${owner.householdId}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and deleted_at is null
          ${locking}
        `
      : await tx`
          select 1 from app.persons
          where id = ${owner.personId}::uuid
            and org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and is_minor = false
            and deleted_at is null
          ${locking}
        `;
  if (rows.length === 0) {
    throw new PeopleError("not_found");
  }
}

function ownedBy(tx: AppTransaction, owner: Owner) {
  return owner.householdId !== null
    ? tx`household_id = ${owner.householdId}::uuid`
    : tx`person_id = ${owner.personId}::uuid`;
}

// A family's note is under its household key, an adult's under the community key.
async function ownerKeys(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  owner: Owner,
): Promise<PersonFieldKeys> {
  return owner.householdId !== null
    ? householdFieldKeys(tx, kms, keyArn, owner.householdId)
    : communityFieldKeys(tx, kms, keyArn);
}

async function communityId(tx: AppTransaction): Promise<string> {
  const rows = await tx<{ value: string }[]>`
    select current_setting('app.community_id') as value
  `;
  const value = rows[0]?.value;
  if (value === undefined || value === "") {
    throw new Error("tenant setting is missing");
  }
  return value;
}

async function seal(
  keys: PersonFieldKeys,
  noteId: string,
  community: string,
  body: string,
): Promise<Uint8Array> {
  return encrypt(keys.enc, new TextEncoder().encode(body), uuidToBytes(keys.keyId), {
    tag: "chub/field/v1",
    label: LABEL,
    rowId: uuidToBytes(noteId),
    communityId: uuidToBytes(community),
  });
}

async function open(
  bytes: Uint8Array,
  enc: webcrypto.CryptoKey,
  noteId: string,
  community: string,
): Promise<string> {
  const plain = await decrypt(asCiphertext(bytes), async () => enc, {
    tag: "chub/field/v1",
    label: LABEL,
    rowId: uuidToBytes(noteId),
    communityId: uuidToBytes(community),
  });
  return new TextDecoder().decode(plain);
}

// Ids only: never the text.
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

// Each page that is read is recorded, also an empty one.
export async function listPastoralNotes(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: ListPastoralNotesInput,
): Promise<ListPastoralNotesResult> {
  const owner = parseOwner(input);
  const actorUserId = uuid(input.actorUserId);
  const cursor = input.cursor === undefined ? null : decodeCursor(input.cursor);
  await findOwner(tx, owner, false);

  const after =
    cursor === null
      ? tx``
      : tx`and (created_at, id) < (${cursor.createdAt}::text::timestamptz, ${cursor.id}::uuid)`;
  const rows = await tx<
    {
      id: string;
      version: number;
      body: Uint8Array;
      author_user_id: string | null;
      created_at: Date;
      updated_at: Date;
      position: string;
    }[]
  >`
    select
      id::text as id,
      version,
      body,
      author_user_id::text as author_user_id,
      created_at,
      updated_at,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as position
    from app.pastoral_notes
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and ${ownedBy(tx, owner)}
      ${after}
    order by created_at desc, id desc
    limit ${PASTORAL_NOTE_PAGE_SIZE + 1}
  `;
  const page = rows.slice(0, PASTORAL_NOTE_PAGE_SIZE);
  const items: PastoralNote[] = [];
  if (page.length > 0) {
    const community = await communityId(tx);
    const keys = await ownerKeys(tx, kms, keyArn, owner);
    for (const row of page) {
      items.push({
        noteId: row.id,
        version: row.version,
        body: await open(row.body, keys.enc, row.id, community),
        authorUserId: row.author_user_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }
  }
  await audit(tx, actorUserId, LISTED, [owner.id]);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > page.length && last !== undefined
      ? encodeCursor({ createdAt: last.position, id: last.id })
      : null;
  return { items, nextCursor };
}

export async function createPastoralNote(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: CreatePastoralNoteInput,
): Promise<{ noteId: string; version: number }> {
  const owner = parseOwner(input);
  const actorUserId = uuid(input.actorUserId);
  const body = cleanPastoralNote(input.body);
  await findOwner(tx, owner, true);

  const counted = await tx<{ count: number }[]>`
    select count(*)::int as count
    from app.pastoral_notes
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and ${ownedBy(tx, owner)}
  `;
  if ((counted[0]?.count ?? 0) >= PASTORAL_NOTE_LIMIT) {
    throw new PeopleError("too_many");
  }

  const noteId = newId();
  const sealed = await seal(
    await ownerKeys(tx, kms, keyArn, owner),
    noteId,
    await communityId(tx),
    body,
  );
  await tx`
    insert into app.pastoral_notes (
      id, org_id, community_id, household_id, person_id, version, author_user_id, body,
      created_at, updated_at
    ) values (
      ${noteId}::uuid,
      current_setting('app.org_id')::uuid,
      current_setting('app.community_id')::uuid,
      ${owner.householdId}::uuid,
      ${owner.personId}::uuid,
      1,
      ${actorUserId}::uuid,
      ${sealed},
      ${input.now},
      ${input.now}
    )
  `;
  await audit(tx, actorUserId, CREATED, [noteId, owner.id]);
  return { noteId, version: 1 };
}

// Only the writer changes the words (ADR 0053): not another holder of the permission, and nobody
// for a note with no writer.
export async function updatePastoralNote(
  tx: AppTransaction,
  kms: KmsPort,
  keyArn: string,
  input: UpdatePastoralNoteInput,
): Promise<{ noteId: string; version: number }> {
  const owner = parseOwner(input);
  const actorUserId = uuid(input.actorUserId);
  const noteId = uuid(input.noteId);
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new PeopleError("invalid_input");
  }
  const body = cleanPastoralNote(input.body);
  await findOwner(tx, owner, true);

  const notes = await tx<{ author_user_id: string | null }[]>`
    select author_user_id::text as author_user_id
    from app.pastoral_notes
    where id = ${noteId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and ${ownedBy(tx, owner)}
  `;
  const note = notes[0];
  if (note === undefined) {
    throw new PeopleError("not_found");
  }
  if (note.author_user_id !== actorUserId) {
    throw new PeopleError("not_note_writer");
  }

  const sealed = await seal(
    await ownerKeys(tx, kms, keyArn, owner),
    noteId,
    await communityId(tx),
    body,
  );
  const updated = await tx<{ version: number }[]>`
    update app.pastoral_notes
    set body = ${sealed},
        version = version + 1,
        updated_at = ${input.now}
    where id = ${noteId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and version = ${input.version}
    returning version
  `;
  const version = updated[0]?.version;
  if (version === undefined) {
    throw new PeopleError("conflict");
  }
  await audit(tx, actorUserId, UPDATED, [noteId, owner.id]);
  return { noteId, version };
}

// Anyone with the permission deletes a note, and it is gone for good.
export async function deletePastoralNote(
  tx: AppTransaction,
  input: DeletePastoralNoteInput,
): Promise<{ noteId: string }> {
  const owner = parseOwner(input);
  const actorUserId = uuid(input.actorUserId);
  const noteId = uuid(input.noteId);
  await findOwner(tx, owner, true);

  const deleted = await tx`
    delete from app.pastoral_notes
    where id = ${noteId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and ${ownedBy(tx, owner)}
    returning 1
  `;
  if (deleted.length === 0) {
    throw new PeopleError("not_found");
  }
  await audit(tx, actorUserId, DELETED, [noteId, owner.id]);
  return { noteId };
}
