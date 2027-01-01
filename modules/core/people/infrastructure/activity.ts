import { newId, type AppTransaction } from "@community-hub/db";
import type { TransactionSql } from "postgres";

import { PeopleError } from "../domain/error.js";
import { personIsMinor } from "./access-facts.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The most entries the reader returns.
export const ACTIVITY_LIMIT = 100;

// The kinds `app.person_activity.kind` accepts (migration 0077).
export const PERSON_ACTIVITY_KINDS = [
  "created",
  "tagged",
  "untagged",
  "guardian_linked",
  "guardian_unlinked",
  "updated",
  "group_added",
  "group_removed",
  "group_role_changed",
  "household_joined",
  "household_left",
  "life_event_added",
  "life_event_updated",
  "status_changed",
  "event_rsvp",
  "life_event_deleted",
  "life_event_restored",
  "form_submission",
  "newsletter_signed_up",
  "volunteer_added",
  "volunteer_approved",
  "volunteer_rejected",
  "volunteer_archived",
  "membership_added",
  "membership_renewed",
  "membership_expired",
  "membership_status_changed",
  "order_placed",
  "giving_statement_sent",
] as const;

export type PersonActivityKind = (typeof PERSON_ACTIVITY_KINDS)[number];

// Kinds that were written before `detail` existed. They carry no detail and keep writing exactly
// as before, including on a child's row (the guardian kinds).
const LEGACY_KINDS: readonly PersonActivityKind[] = [
  "created",
  "tagged",
  "untagged",
  "guardian_linked",
  "guardian_unlinked",
];

// Field names an `updated` entry may name: the keys of an update's changes. Never a value.
export const PERSON_ACTIVITY_FIELDS = [
  "givenName",
  "familyName",
  "email",
  "phone",
  "dateOfBirth",
  "gender",
  "address",
  "source",
] as const;

export type PersonActivityField = (typeof PERSON_ACTIVITY_FIELDS)[number];

export type PersonActivityDetail =
  | { fields: PersonActivityField[] }
  | { groupId: string }
  | { groupId: string; role: "leader" | "member" }
  | { householdId: string }
  | { lifeEventId: string }
  | { status: "active" | "inactive" }
  | { submissionId: string }
  | { signUpId: string }
  | { volunteerId: string }
  // The plan's name as the term was made with. Never an amount.
  | { membershipId: string; planName: string }
  | { membershipId: string; planName: string; status: "active" | "inactive" }
  // The year the statement's financial year ends in. Never an amount or an address.
  | { financialYear: number }
  // Never an amount or a product.
  | { orderId: string; number: number }
  | {
      eventId: string;
      action: "added" | "removed" | "changed";
      source: "staff" | "public" | "member" | "app_guest";
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

// A membership plan's name: the only words a detail may carry.
function isPlanName(value: unknown): value is string {
  return typeof value === "string" && value !== "" && [...value].length <= 120;
}

function isOrderNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

function isField(value: unknown): value is PersonActivityField {
  return typeof value === "string" && (PERSON_ACTIVITY_FIELDS as readonly string[]).includes(value);
}

// The year a statement's financial year ends in.
function isFinancialYear(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 2000 && value <= 9999;
}

// The detail a kind may carry, or null when the input is not exactly that shape: only the keys
// the spec allows for the kind, each from a fixed list or an id. A value, a person's name or free
// text is never accepted; a membership line keeps its plan's name, an
// order line its number.
function detailFor(kind: PersonActivityKind, input: unknown): PersonActivityDetail | null | "bad" {
  if (LEGACY_KINDS.includes(kind)) {
    return input === undefined || input === null ? null : "bad";
  }
  if (!isRecord(input)) {
    return "bad";
  }
  switch (kind) {
    case "updated": {
      const fields = input.fields;
      if (
        !onlyKeys(input, ["fields"]) ||
        !Array.isArray(fields) ||
        fields.length === 0 ||
        !fields.every(isField) ||
        new Set(fields).size !== fields.length
      ) {
        return "bad";
      }
      return { fields: [...fields] };
    }
    case "group_added":
    case "group_removed":
      return onlyKeys(input, ["groupId"]) && isUuid(input.groupId)
        ? { groupId: input.groupId }
        : "bad";
    case "group_role_changed":
      return onlyKeys(input, ["groupId", "role"]) &&
        isUuid(input.groupId) &&
        (input.role === "leader" || input.role === "member")
        ? { groupId: input.groupId, role: input.role }
        : "bad";
    case "household_joined":
    case "household_left":
      return onlyKeys(input, ["householdId"]) && isUuid(input.householdId)
        ? { householdId: input.householdId }
        : "bad";
    case "life_event_added":
    case "life_event_updated":
    case "life_event_deleted":
    case "life_event_restored":
      return onlyKeys(input, ["lifeEventId"]) && isUuid(input.lifeEventId)
        ? { lifeEventId: input.lifeEventId }
        : "bad";
    case "form_submission":
      return onlyKeys(input, ["submissionId"]) && isUuid(input.submissionId)
        ? { submissionId: input.submissionId }
        : "bad";
    case "newsletter_signed_up":
      return onlyKeys(input, ["signUpId"]) && isUuid(input.signUpId)
        ? { signUpId: input.signUpId }
        : "bad";
    case "volunteer_added":
    case "volunteer_approved":
    case "volunteer_rejected":
    case "volunteer_archived":
      return onlyKeys(input, ["volunteerId"]) && isUuid(input.volunteerId)
        ? { volunteerId: input.volunteerId }
        : "bad";
    case "membership_added":
    case "membership_renewed":
    case "membership_expired":
      return onlyKeys(input, ["membershipId", "planName"]) &&
        isUuid(input.membershipId) &&
        isPlanName(input.planName)
        ? { membershipId: input.membershipId, planName: input.planName }
        : "bad";
    case "membership_status_changed":
      return onlyKeys(input, ["membershipId", "planName", "status"]) &&
        isUuid(input.membershipId) &&
        isPlanName(input.planName) &&
        (input.status === "active" || input.status === "inactive")
        ? { membershipId: input.membershipId, planName: input.planName, status: input.status }
        : "bad";
    case "giving_statement_sent":
      return onlyKeys(input, ["financialYear"]) && isFinancialYear(input.financialYear)
        ? { financialYear: input.financialYear }
        : "bad";
    case "order_placed":
      return onlyKeys(input, ["orderId", "number"]) &&
        isUuid(input.orderId) &&
        isOrderNumber(input.number)
        ? { orderId: input.orderId, number: input.number }
        : "bad";
    case "status_changed":
      return onlyKeys(input, ["status"]) &&
        (input.status === "active" || input.status === "inactive")
        ? { status: input.status }
        : "bad";
    case "event_rsvp":
      return onlyKeys(input, ["eventId", "action", "source"]) &&
        isUuid(input.eventId) &&
        (input.action === "added" || input.action === "removed" || input.action === "changed") &&
        (input.source === "staff" ||
          input.source === "public" ||
          input.source === "member" ||
          input.source === "app_guest")
        ? { eventId: input.eventId, action: input.action, source: input.source }
        : "bad";
    default:
      return "bad";
  }
}

export type RecordPersonActivityInput = {
  personId: string;
  kind: PersonActivityKind;
  actorUserId: string | null;
  now: Date;
  detail?: PersonActivityDetail | null;
};

async function visiblePersonIsMinor(tx: TransactionSql, personId: string): Promise<boolean | null> {
  const rows = await tx<{ is_minor: boolean }[]>`
    select is_minor
    from app.persons
    where id = ${personId}::uuid
      and org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and deleted_at is null
  `;
  const row = rows[0];
  return row === undefined ? null : row.is_minor;
}

// The one writer of `app.person_activity`. It takes the open transaction (or a savepoint of it),
// so the row commits or rolls back with the change it records. The detail is checked against the
// keys the spec allows for the kind and anything else is refused with `invalid_input`. A kind that
// existed before `detail` keeps writing as it always did (the guardian kinds on the child's row).
// Every other kind writes for an adult only: a minor, or a person that is not visible, gets no row
// and the answer is false.
export async function recordPersonActivity(
  tx: TransactionSql,
  input: RecordPersonActivityInput,
): Promise<boolean> {
  if (
    !(PERSON_ACTIVITY_KINDS as readonly string[]).includes(input.kind) ||
    !isUuid(input.personId) ||
    (input.actorUserId !== null && !isUuid(input.actorUserId)) ||
    !(input.now instanceof Date)
  ) {
    throw new PeopleError("invalid_input");
  }
  const detail = detailFor(input.kind, input.detail);
  if (detail === "bad") {
    throw new PeopleError("invalid_input");
  }
  if (
    !LEGACY_KINDS.includes(input.kind) &&
    (await visiblePersonIsMinor(tx, input.personId)) !== false
  ) {
    return false;
  }
  const detailJson = detail === null ? null : JSON.stringify(detail);
  await tx`
    insert into app.person_activity (
      id, org_id, community_id, person_id, actor_user_id, kind, occurred_at, detail
    ) values (
      ${newId()}::uuid,
      current_setting('app.org_id')::uuid,
      current_setting('app.community_id')::uuid,
      ${input.personId}::uuid,
      ${input.actorUserId}::uuid,
      ${input.kind},
      ${input.now},
      ${detailJson}::text::jsonb
    )
  `;
  return true;
}

export type ActivityView = {
  id: string;
  kind: PersonActivityKind;
  actorUserId: string | null;
  occurredAt: Date;
  detail: PersonActivityDetail | null;
};

type StoredActivity = {
  id: string;
  kind: string;
  actor_user_id: string | null;
  occurred_at: Date;
  detail: unknown;
};

function storedDetail(kind: PersonActivityKind, stored: unknown): PersonActivityDetail | null {
  let value = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (value === null || value === undefined) {
    return null;
  }
  // A row whose detail is not what the writer allows for its kind reads as having none.
  const checked = detailFor(kind, value);
  return checked === "bad" ? null : checked;
}

// A child's activity is not listed: the answer for a minor is the null given for a person that
// does not exist. Newest first, at most ACTIVITY_LIMIT entries.
export async function listPersonActivity(
  tx: AppTransaction,
  personId: string,
): Promise<ActivityView[] | null> {
  if ((await personIsMinor(tx, personId)) !== false) {
    return null;
  }
  const rows = await tx<StoredActivity[]>`
    select
      id::text as id,
      kind,
      actor_user_id::text as actor_user_id,
      occurred_at,
      detail
    from app.person_activity
    where person_id = ${personId}::uuid
    order by occurred_at desc, id desc
    limit ${ACTIVITY_LIMIT}
  `;
  return rows.map((row) => {
    const kind = row.kind as PersonActivityKind;
    return {
      id: row.id,
      kind,
      actorUserId: row.actor_user_id,
      occurredAt: row.occurred_at,
      detail: storedDetail(kind, row.detail),
    };
  });
}
