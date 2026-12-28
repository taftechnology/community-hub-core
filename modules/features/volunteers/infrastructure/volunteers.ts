import { appendAuditEvent, newId, type AppTransaction } from "@community-hub/db";
import type { FilesService } from "@community-hub/files";
import { recordPersonActivity, visiblePersonIds } from "@community-hub/people";

import { VolunteersError } from "../domain/error.js";
import type { CheckKind, CheckResult, CheckStateCode, MinistryArea } from "../domain/values.js";
import type { VolunteerStatus } from "../domain/values.js";
import {
  VOLUNTEER_LIMIT,
  canMove,
  checkState,
  mayApprove,
  type CheckEntry,
  type CheckInput,
  type CheckStatus,
  type EmergencyContact,
  type VolunteerInput,
} from "../domain/volunteer.js";
import { VOLUNTEER_AUDIT } from "./audit.js";
import { isUuid } from "./ids.js";
import { SEAL_LABELS } from "./labels.js";
import type { VolunteersScope, VolunteersSealSession, VolunteersSealer } from "./ports.js";

// A community's volunteers and their checks. Every query names the organisation and community as
// well as relying on RLS. A contact that is hidden or gone takes no write but Delete, and a hidden
// one without a check is not shown at all.

export interface VolunteerRow {
  readonly id: string;
  readonly version: number;
  /** The contact's while it is visible, otherwise the one on the latest check. */
  readonly name: string;
  /** Null once the contact is hidden or gone. */
  readonly email: string | null;
  readonly phone: string | null;
  readonly contactDeleted: boolean;
  readonly roleTitle: string;
  readonly ministryAreas: readonly MinistryArea[];
  readonly worksWithChildren: boolean;
  readonly status: VolunteerStatus;
  /** Null for a volunteer who does not work with children. */
  readonly check: { readonly status: CheckStatus; readonly expiresOn: string | null } | null;
  readonly createdAt: Date;
}

export interface CheckRow {
  readonly id: string;
  readonly kind: CheckKind;
  readonly state: CheckStateCode | null;
  /** Whether there is a number to view. The number itself is only ever read one at a time. */
  readonly hasNumber: boolean;
  readonly result: CheckResult;
  readonly checkedOn: string;
  readonly expiresOn: string | null;
  /** The name and birth date the check was made with. */
  readonly checkedName: string;
  readonly checkedBirthDate: string;
  readonly recordedBy: string;
  readonly createdAt: Date;
}

export interface VolunteerDetail extends VolunteerRow {
  /** Null once the contact is erased, with `previousNames`, the emergency contact and notes. */
  readonly birthDate: string | null;
  readonly previousNames: string | null;
  readonly emergencyContact: EmergencyContact | null;
  readonly notes: string | null;
  readonly statusChangedAt: Date | null;
  readonly statusChangedBy: string | null;
  readonly identityCheckedAt: Date | null;
  readonly identityCheckedBy: string | null;
  /** Newest look-up first. */
  readonly checks: readonly CheckRow[];
}

interface DbVolunteer {
  id: string;
  version: number;
  person_id: string | null;
  birth_date: Uint8Array | null;
  details: Uint8Array | null;
  role_title: Uint8Array;
  ministry_areas: MinistryArea[];
  works_with_children: boolean;
  status: VolunteerStatus;
  status_changed_at: Date | null;
  status_changed_by: string | null;
  identity_checked_at: Date | null;
  identity_checked_by: string | null;
  created_at: Date;
  contact_visible: boolean;
  given_name: string | null;
  family_name: string | null;
  email: Uint8Array | null;
  phone: Uint8Array | null;
}

interface DbCheck {
  id: string;
  volunteer_id: string;
  kind: CheckKind;
  state: CheckStateCode | null;
  number: Uint8Array | null;
  checked_person: Uint8Array;
  result: CheckResult;
  checked_on: string;
  expires_on: string | null;
  recorded_by: string;
  created_at: Date;
}

/** Every volunteer of the community with its contact, or one of them. */
async function volunteerRows(tx: AppTransaction, id: string | null): Promise<DbVolunteer[]> {
  return tx<DbVolunteer[]>`
    select v.id::text as id, v.version, v.person_id::text as person_id, v.birth_date, v.details,
      v.role_title, v.ministry_areas, v.works_with_children, v.status, v.status_changed_at,
      v.status_changed_by::text as status_changed_by, v.identity_checked_at,
      v.identity_checked_by::text as identity_checked_by, v.created_at,
      p.id is not null as contact_visible, p.given_name, p.family_name, p.email, p.phone
    from app.volunteers v
    left join app.persons p
      on p.org_id = v.org_id and p.community_id = v.community_id and p.id = v.person_id
      and p.deleted_at is null and p.is_minor = false
    where v.org_id = current_setting('app.org_id')::uuid
      and v.community_id = current_setting('app.community_id')::uuid
      and (${id}::uuid is null or v.id = ${id}::uuid)
    order by v.created_at desc, v.id desc
  `;
}

/** The checks of the community, or of one volunteer, newest look-up first. */
async function checkRows(tx: AppTransaction, volunteerId: string | null): Promise<DbCheck[]> {
  return tx<DbCheck[]>`
    select id::text as id, volunteer_id::text as volunteer_id, kind, state, number,
      checked_person, result, checked_on::text as checked_on, expires_on::text as expires_on,
      recorded_by::text as recorded_by, created_at
    from app.volunteer_checks
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and (${volunteerId}::uuid is null or volunteer_id = ${volunteerId}::uuid)
    order by checked_on desc, created_at desc, id desc
  `;
}

function toEntry(check: DbCheck): CheckEntry {
  return {
    id: check.id,
    kind: check.kind,
    result: check.result,
    checkedOn: check.checked_on,
    expiresOn: check.expires_on,
    createdAt: new Date(check.created_at),
  };
}

async function openSession(
  tx: AppTransaction,
  sealer: VolunteersSealer,
): Promise<VolunteersSealSession> {
  const session = await sealer.openExisting(tx);
  if (session === null) {
    throw new VolunteersError("unavailable");
  }
  return session;
}

async function open(
  session: VolunteersSealSession,
  label: string,
  rowId: string,
  bytes: Uint8Array,
): Promise<string> {
  return session.open({ label, rowId, bytes: new Uint8Array(bytes) });
}

interface CheckedPerson {
  readonly name: string;
  readonly birthDate: string;
}

async function checkedPersonOf(
  session: VolunteersSealSession,
  check: DbCheck,
): Promise<CheckedPerson> {
  return JSON.parse(
    await open(session, SEAL_LABELS.checkedPerson, check.id, check.checked_person),
  ) as CheckedPerson;
}

/**
 * The name a volunteer is shown under, or null when the volunteer is not shown: the contact is
 * hidden and there is no check to name them by. `checks` is newest first.
 */
async function shownName(
  session: VolunteersSealSession,
  row: Pick<DbVolunteer, "contact_visible" | "given_name" | "family_name" | "person_id">,
  checks: readonly DbCheck[],
): Promise<string | null> {
  if (row.contact_visible) {
    return `${row.given_name ?? ""} ${row.family_name ?? ""}`.trim();
  }
  const latest = checks[0];
  if (latest !== undefined) {
    return (await checkedPersonOf(session, latest)).name;
  }
  return null;
}

async function toRow(
  session: VolunteersSealSession,
  row: DbVolunteer,
  checks: readonly DbCheck[],
  today: string,
): Promise<VolunteerRow | null> {
  const name = await shownName(session, row, checks);
  if (name === null) {
    return null;
  }
  const contact = async (label: string, bytes: Uint8Array | null) =>
    !row.contact_visible || bytes === null || row.person_id === null
      ? null
      : open(session, label, row.person_id, bytes);
  const standing = row.works_with_children ? checkState(checks.map(toEntry), today) : null;
  return {
    id: row.id,
    version: row.version,
    name,
    email: await contact(SEAL_LABELS.contactEmail, row.email),
    phone: await contact(SEAL_LABELS.contactPhone, row.phone),
    contactDeleted: !row.contact_visible,
    roleTitle: await open(session, SEAL_LABELS.roleTitle, row.id, row.role_title),
    ministryAreas: row.ministry_areas,
    worksWithChildren: row.works_with_children,
    status: row.status,
    check: standing === null ? null : { status: standing.status, expiresOn: standing.expiresOn },
    createdAt: new Date(row.created_at),
  };
}

/** The whole list, newest first: at most 1,000, which the screen searches and filters. */
export async function listVolunteersIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: { readonly today: string },
): Promise<VolunteerRow[]> {
  const rows = await volunteerRows(tx, null);
  if (rows.length === 0) {
    return [];
  }
  const session = await openSession(tx, deps.sealer);
  const byVolunteer = new Map<string, DbCheck[]>();
  for (const check of await checkRows(tx, null)) {
    const list = byVolunteer.get(check.volunteer_id);
    if (list === undefined) {
      byVolunteer.set(check.volunteer_id, [check]);
    } else {
      list.push(check);
    }
  }
  const out: VolunteerRow[] = [];
  for (const row of rows) {
    const shown = await toRow(session, row, byVolunteer.get(row.id) ?? [], input.today);
    if (shown !== null) {
      out.push(shown);
    }
  }
  return out;
}

/**
 * The name of every volunteer that is shown, by id, for the documents. Only a volunteer whose
 * contact is hidden or gone costs an open.
 */
export async function shownNamesIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
): Promise<Map<string, string>> {
  const rows = await volunteerRows(tx, null);
  const names = new Map<string, string>();
  if (rows.length === 0) {
    return names;
  }
  const session = await openSession(tx, deps.sealer);
  const checks = rows.some((row) => !row.contact_visible) ? await checkRows(tx, null) : [];
  for (const row of rows) {
    const name = await shownName(
      session,
      row,
      row.contact_visible ? [] : checks.filter((check) => check.volunteer_id === row.id),
    );
    if (name !== null) {
      names.set(row.id, name);
    }
  }
  return names;
}

/** One volunteer with their checks, or null when there is none to show. */
export async function readVolunteerIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: { readonly id: string; readonly today: string },
): Promise<VolunteerDetail | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const row = (await volunteerRows(tx, input.id))[0];
  if (row === undefined) {
    return null;
  }
  const session = await openSession(tx, deps.sealer);
  const checks = await checkRows(tx, row.id);
  const shown = await toRow(session, row, checks, input.today);
  if (shown === null) {
    return null;
  }
  const details =
    row.details === null
      ? null
      : (JSON.parse(await open(session, SEAL_LABELS.details, row.id, row.details)) as Pick<
          VolunteerInput,
          "previousNames" | "emergencyContact" | "notes"
        >);
  const listed: CheckRow[] = [];
  for (const check of checks) {
    const person = await checkedPersonOf(session, check);
    listed.push({
      id: check.id,
      kind: check.kind,
      state: check.state,
      hasNumber: check.number !== null,
      result: check.result,
      checkedOn: check.checked_on,
      expiresOn: check.expires_on,
      checkedName: person.name,
      checkedBirthDate: person.birthDate,
      recordedBy: check.recorded_by,
      createdAt: new Date(check.created_at),
    });
  }
  return {
    ...shown,
    birthDate:
      row.birth_date === null
        ? null
        : await open(session, SEAL_LABELS.birthDate, row.id, row.birth_date),
    previousNames: details?.previousNames ?? null,
    emergencyContact: details?.emergencyContact ?? null,
    notes: details?.notes ?? null,
    statusChangedAt: row.status_changed_at === null ? null : new Date(row.status_changed_at),
    statusChangedBy: row.status_changed_by,
    identityCheckedAt: row.identity_checked_at === null ? null : new Date(row.identity_checked_at),
    identityCheckedBy: row.identity_checked_by,
    checks: listed,
  };
}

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

const ACTIVITY = {
  approved: "volunteer_approved",
  rejected: "volunteer_rejected",
  archived: "volunteer_archived",
} as const;

async function activity(
  tx: AppTransaction,
  input: {
    readonly personId: string;
    readonly volunteerId: string;
    readonly kind: "volunteer_added" | (typeof ACTIVITY)[keyof typeof ACTIVITY];
    readonly actorUserId: string;
    readonly now: Date;
  },
): Promise<void> {
  await recordPersonActivity(tx, {
    personId: input.personId,
    kind: input.kind,
    actorUserId: input.actorUserId,
    now: input.now,
    detail: { volunteerId: input.volunteerId },
  });
}

async function sealFields(
  session: VolunteersSealSession,
  id: string,
  fields: VolunteerInput,
): Promise<{ birthDate: Buffer; details: Buffer; roleTitle: Buffer }> {
  const seal = async (label: string, value: string) =>
    Buffer.from(await session.seal({ label, rowId: id, value }));
  return {
    birthDate: await seal(SEAL_LABELS.birthDate, fields.birthDate),
    details: await seal(
      SEAL_LABELS.details,
      JSON.stringify({
        previousNames: fields.previousNames,
        emergencyContact: fields.emergencyContact,
        notes: fields.notes,
      }),
    ),
    roleTitle: await seal(SEAL_LABELS.roleTitle, fields.roleTitle),
  };
}

/**
 * Makes a contact a volunteer, Pending review. The contact must be a visible adult of the community:
 * the route has found or made it. The 1,001st volunteer is `limit_reached`. The lock makes two adds
 * at once count each other.
 */
export async function createVolunteerIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: {
    readonly actorUserId: string;
    readonly now: Date;
    readonly personId: string;
    readonly fields: VolunteerInput;
  },
): Promise<{ id: string }> {
  if (
    !isUuid(input.personId) ||
    (await visiblePersonIds(tx, [input.personId], { childView: "presence", lock: "share" }))
      .length === 0
  ) {
    throw new VolunteersError("contact_gone");
  }
  await tx`
    select pg_advisory_xact_lock(
      hashtextextended('volunteers:' || current_setting('app.community_id'), 0)
    )
  `;
  const already = await tx`
    select 1 from app.volunteers
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and person_id = ${input.personId}::uuid
  `;
  if (already.length > 0) {
    throw new VolunteersError("already_volunteer");
  }
  const [count] = await tx<{ n: number }[]>`
    select count(*)::int as n
    from app.volunteers
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
  `;
  if ((count?.n ?? 0) >= VOLUNTEER_LIMIT) {
    throw new VolunteersError("limit_reached");
  }
  const id = newId();
  const { fields } = input;
  const sealed = await sealFields(await deps.sealer.openOrCreate(tx), id, fields);
  await tx`
    insert into app.volunteers
      (org_id, community_id, id, version, person_id, birth_date, details, role_title,
       ministry_areas, works_with_children, status, created_by, created_at, updated_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, 1, ${input.personId}::uuid, ${sealed.birthDate}, ${sealed.details},
      ${sealed.roleTitle}, ${[...fields.ministryAreas]}, ${fields.worksWithChildren},
      'pending_review', ${input.actorUserId}::uuid, ${input.now}, ${input.now})
  `;
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.created, [id]);
  await activity(tx, {
    personId: input.personId,
    volunteerId: id,
    kind: "volunteer_added",
    actorUserId: input.actorUserId,
    now: input.now,
  });
  return { id };
}

interface Locked {
  readonly id: string;
  readonly version: number;
  /** Null when the contact is hidden or gone. */
  readonly personId: string | null;
  readonly hidden: boolean;
  readonly worksWithChildren: boolean;
  readonly status: VolunteerStatus;
}

/**
 * Locks a volunteer for a write. The contact is locked first, the order a deletion takes them in,
 * so neither waits on the other for ever. Null when there is no volunteer to show.
 */
async function lockVolunteer(tx: AppTransaction, id: string): Promise<Locked | null> {
  if (!isUuid(id)) {
    return null;
  }
  const [found] = await tx<{ person_id: string | null }[]>`
    select person_id::text as person_id
    from app.volunteers
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${id}::uuid
  `;
  if (found === undefined) {
    return null;
  }
  const visible =
    found.person_id !== null &&
    (await visiblePersonIds(tx, [found.person_id], { childView: "presence", lock: "share" }))
      .length > 0;
  const [row] = await tx<
    {
      version: number;
      works_with_children: boolean;
      status: VolunteerStatus;
      has_check: boolean;
    }[]
  >`
    select v.version, v.works_with_children, v.status,
      exists (
        select 1 from app.volunteer_checks c
        where c.org_id = v.org_id and c.community_id = v.community_id and c.volunteer_id = v.id
      ) as has_check
    from app.volunteers v
    where v.org_id = current_setting('app.org_id')::uuid
      and v.community_id = current_setting('app.community_id')::uuid
      and v.id = ${id}::uuid
    for update of v
  `;
  if (row === undefined || (!visible && !row.has_check)) {
    return null;
  }
  return {
    id,
    version: row.version,
    personId: visible ? found.person_id : null,
    hidden: !visible,
    worksWithChildren: row.works_with_children,
    status: row.status,
  };
}

/** The volunteer of a write other than Delete: the contact must be there. */
export async function lockWritableVolunteer(
  tx: AppTransaction,
  id: string,
): Promise<Locked & { readonly personId: string }> {
  const row = await lockVolunteer(tx, id);
  if (row === null) {
    throw new VolunteersError("not_found");
  }
  if (row.personId === null) {
    throw new VolunteersError("contact_gone");
  }
  return { ...row, personId: row.personId };
}

async function entriesOf(tx: AppTransaction, volunteerId: string): Promise<CheckEntry[]> {
  return (await checkRows(tx, volunteerId)).map(toEntry);
}

/**
 * Saves over the version the caller read; a stale one is `conflict`. An approved volunteer is
 * changed to work with children only with a current check.
 */
export async function updateVolunteerIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: {
    readonly actorUserId: string;
    readonly id: string;
    readonly version: number;
    readonly fields: VolunteerInput;
    readonly today: string;
    readonly now: Date;
  },
): Promise<void> {
  const row = await lockWritableVolunteer(tx, input.id);
  if (row.version !== input.version) {
    throw new VolunteersError("conflict");
  }
  const { fields } = input;
  if (
    row.status === "approved" &&
    !row.worksWithChildren &&
    !mayApprove(fields.worksWithChildren, await entriesOf(tx, row.id), input.today)
  ) {
    throw new VolunteersError("needs_check");
  }
  const sealed = await sealFields(await deps.sealer.openOrCreate(tx), row.id, fields);
  await tx`
    update app.volunteers
    set version = version + 1, birth_date = ${sealed.birthDate}, details = ${sealed.details},
      role_title = ${sealed.roleTitle}, ministry_areas = ${[...fields.ministryAreas]},
      works_with_children = ${fields.worksWithChildren}, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${row.id}::uuid
  `;
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.updated, [row.id]);
}

export async function setVolunteerStatusIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly id: string;
    readonly status: VolunteerStatus;
    readonly today: string;
    readonly now: Date;
  },
): Promise<void> {
  const row = await lockWritableVolunteer(tx, input.id);
  if (!canMove(row.status, input.status)) {
    throw new VolunteersError("invalid_status");
  }
  if (
    input.status === "approved" &&
    !mayApprove(row.worksWithChildren, await entriesOf(tx, row.id), input.today)
  ) {
    throw new VolunteersError("needs_check");
  }
  await tx`
    update app.volunteers
    set version = version + 1, status = ${input.status}, status_changed_at = ${input.now},
      status_changed_by = ${input.actorUserId}::uuid, updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${row.id}::uuid
  `;
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.statusChanged, [row.id]);
  if (input.status !== "pending_review") {
    await activity(tx, {
      personId: row.personId,
      volunteerId: row.id,
      kind: ACTIVITY[input.status],
      actorUserId: input.actorUserId,
      now: input.now,
    });
  }
}

/** Ticks or unticks "Identity checked", which keeps the date and who ticked it. */
export async function setIdentityCheckedIn(
  tx: AppTransaction,
  input: {
    readonly actorUserId: string;
    readonly id: string;
    readonly checked: boolean;
    readonly now: Date;
  },
): Promise<void> {
  const row = await lockWritableVolunteer(tx, input.id);
  await tx`
    update app.volunteers
    set version = version + 1,
      identity_checked_at = ${input.checked ? input.now : null},
      identity_checked_by = ${input.checked ? input.actorUserId : null}::uuid,
      updated_at = ${input.now}
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${row.id}::uuid
  `;
  await audit(
    tx,
    input.actorUserId,
    input.checked ? VOLUNTEER_AUDIT.identityChecked : VOLUNTEER_AUDIT.identityUnchecked,
    [row.id],
  );
}

/**
 * Removes the volunteer, the checks and the documents and discards every file. The contact stays.
 * Null when there is no such volunteer. The caller purges the returned files after commit.
 */
export async function deleteVolunteerIn(
  tx: AppTransaction,
  files: Pick<FilesService, "discard">,
  scope: VolunteersScope,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ fileIds: string[] } | null> {
  if ((await lockVolunteer(tx, input.id)) === null) {
    return null;
  }
  const documents = await tx<{ file_id: string }[]>`
    delete from app.volunteer_documents
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and volunteer_id = ${input.id}::uuid
    returning file_id::text as file_id
  `;
  const fileIds = documents.map((document) => document.file_id);
  for (const fileId of fileIds) {
    await files.discard(tx, scope, fileId);
  }
  await tx`
    delete from app.volunteer_checks
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and volunteer_id = ${input.id}::uuid
  `;
  await tx`
    delete from app.volunteers
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.deleted, [input.id]);
  return { fileIds };
}

/**
 * Records a look-up staff made on the state's own service. It keeps the contact's present name and
 * the volunteer's birth date, and is never edited.
 */
export async function addCheckIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: {
    readonly actorUserId: string;
    readonly volunteerId: string;
    readonly check: CheckInput;
    readonly now: Date;
  },
): Promise<{ id: string }> {
  const row = await lockWritableVolunteer(tx, input.volunteerId);
  const [person] = await tx<
    { given_name: string | null; family_name: string | null; birth_date: Uint8Array | null }[]
  >`
    select p.given_name, p.family_name, v.birth_date
    from app.volunteers v
    join app.persons p
      on p.org_id = v.org_id and p.community_id = v.community_id and p.id = v.person_id
    where v.org_id = current_setting('app.org_id')::uuid
      and v.community_id = current_setting('app.community_id')::uuid
      and v.id = ${row.id}::uuid
      and p.is_minor = false and p.deleted_at is null
  `;
  if (person === undefined || person.birth_date === null) {
    throw new VolunteersError("contact_gone");
  }
  const session = await deps.sealer.openOrCreate(tx);
  const id = newId();
  const { check } = input;
  const checkedPerson: CheckedPerson = {
    name: `${person.given_name ?? ""} ${person.family_name ?? ""}`.trim(),
    birthDate: await open(session, SEAL_LABELS.birthDate, row.id, person.birth_date),
  };
  const seal = async (label: string, value: string) =>
    Buffer.from(await session.seal({ label, rowId: id, value }));
  const number = check.number === null ? null : await seal(SEAL_LABELS.number, check.number);
  await tx`
    insert into app.volunteer_checks
      (org_id, community_id, id, volunteer_id, kind, state, number, checked_person, result,
       checked_on, expires_on, recorded_by, created_at)
    values (current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
      ${id}::uuid, ${row.id}::uuid, ${check.kind}, ${check.state}, ${number},
      ${await seal(SEAL_LABELS.checkedPerson, JSON.stringify(checkedPerson))}, ${check.result},
      ${check.checkedOn}::date, ${check.expiresOn}::date, ${input.actorUserId}::uuid, ${input.now})
  `;
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.checkAdded, [row.id, id]);
  return { id };
}

async function volunteerOfCheck(tx: AppTransaction, checkId: string): Promise<string | null> {
  if (!isUuid(checkId)) {
    return null;
  }
  const [found] = await tx<{ volunteer_id: string }[]>`
    select volunteer_id::text as volunteer_id
    from app.volunteer_checks
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${checkId}::uuid
  `;
  return found?.volunteer_id ?? null;
}

/** Removes a wrong entry. The volunteer's status stays as it is. */
export async function removeCheckIn(
  tx: AppTransaction,
  input: { readonly actorUserId: string; readonly id: string },
): Promise<void> {
  const volunteerId = await volunteerOfCheck(tx, input.id);
  if (volunteerId === null) {
    throw new VolunteersError("not_found");
  }
  await lockWritableVolunteer(tx, volunteerId);
  const removed = await tx`
    delete from app.volunteer_checks
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
    returning id
  `;
  if (removed.length === 0) {
    throw new VolunteersError("not_found");
  }
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.checkRemoved, [volunteerId, input.id]);
}

/** One check's number, audited. Null when there is no such check or it has no number. */
export async function openCheckNumberIn(
  tx: AppTransaction,
  deps: { readonly sealer: VolunteersSealer },
  input: { readonly actorUserId: string; readonly id: string },
): Promise<{ number: string } | null> {
  if (!isUuid(input.id)) {
    return null;
  }
  const [row] = await tx<{ volunteer_id: string; number: Uint8Array | null }[]>`
    select volunteer_id::text as volunteer_id, number
    from app.volunteer_checks
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${input.id}::uuid
  `;
  if (row === undefined || row.number === null) {
    return null;
  }
  const session = await openSession(tx, deps.sealer);
  const number = await open(session, SEAL_LABELS.number, input.id, row.number);
  await audit(tx, input.actorUserId, VOLUNTEER_AUDIT.numberViewed, [row.volunteer_id, input.id]);
  return { number };
}
