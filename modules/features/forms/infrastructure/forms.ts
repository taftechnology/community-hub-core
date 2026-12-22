import type { Sql } from "postgres";

import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import { validateDefinition, validateSettings } from "../domain/definition.js";
import type { FormDefinition, FormField, FormSettings } from "../domain/field-types.js";
import { DESCRIPTION_MAX, MAX_FORMS_PER_COMMUNITY, TITLE_MAX } from "../domain/limits.js";
import type { FormClock } from "./ports.js";
import { readyMadeForms, type ReadyMadeForm } from "./ready-made.js";
import { requireScope, requireUuid, type FormScope } from "./scope.js";
import { slugCandidate, slugFromTitle } from "./slug.js";
import { recordFormUsage } from "./usage.js";

export const FORM_STATUSES = ["draft", "active", "inactive", "archived"] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];
export type VersionState = "draft" | "published" | "retired";
export type StatusAction = "activate" | "deactivate" | "archive" | "restore";

const SLUG_ATTEMPTS = 25;
const COPY_ATTEMPTS = 50;

/** Slugs that start with this belong to the hidden system forms. */
export const SYSTEM_SLUG_PREFIX = "system-";

/** A slug made from a title never starts with the system prefix. */
function withoutSystemPrefix(slug: string): string {
  let out = slug;
  while (out.startsWith(SYSTEM_SLUG_PREFIX)) {
    out = out.slice(SYSTEM_SLUG_PREFIX.length);
  }
  return out === "" ? "form" : out;
}

export interface FormVersionRecord {
  readonly id: string;
  readonly number: number;
  readonly state: VersionState;
  readonly definition: FormDefinition;
  readonly settings: FormSettings;
  readonly publishedAt: Date | null;
}

export interface FormDetail {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string | null;
  readonly status: FormStatus;
  readonly rowVersion: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly draft: FormVersionRecord | null;
  readonly published: FormVersionRecord | null;
  readonly submissionCount: number;
}

export interface FormListRow {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly status: FormStatus;
  readonly rowVersion: number;
  readonly updatedAt: Date;
  readonly submissionCount: number;
}

export interface FormListStats {
  readonly total: number;
  readonly active: number;
  readonly inactiveAndDraft: number;
  readonly totalSubmissions: number;
}

export interface FormListResult {
  readonly forms: FormListRow[];
  /** Over every form of the community, not the filtered page. */
  readonly stats: FormListStats;
}

export interface CreateFormInput {
  readonly actorUserId: string;
  readonly title: unknown;
  readonly description?: unknown;
  readonly definition: unknown;
  readonly settings?: unknown;
}

export interface SaveDraftInput {
  readonly formId: string;
  readonly expectedRowVersion: number;
  readonly title: unknown;
  readonly description?: unknown;
  readonly definition: unknown;
  readonly settings?: unknown;
}

/** The published form the public routes serve: only an `active` form with a published version. */
export interface ActiveForm {
  readonly formId: string;
  readonly slug: string;
  readonly title: string;
  readonly description: string | null;
  readonly version: {
    readonly id: string;
    readonly number: number;
    readonly definition: FormDefinition;
    readonly settings: FormSettings;
  };
}

interface FormDbRow {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  status: FormStatus;
  row_version: number;
  created_at: Date;
  updated_at: Date;
}

interface VersionDbRow {
  id: string;
  number: number;
  state: VersionState;
  definition: FormDefinition;
  settings: FormSettings;
  published_at: Date | null;
}

function isUnique(error: unknown, constraint: string): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const e = error as { code?: unknown; constraint_name?: unknown };
  return e.code === "23505" && e.constraint_name === constraint;
}

function cleanTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new FormsError("invalid_input");
  }
  const title = value.trim();
  if (title.length < 1 || title.length > TITLE_MAX) {
    throw new FormsError("invalid_input");
  }
  return title;
}

function cleanDescription(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new FormsError("invalid_input");
  }
  const description = value.trim();
  if (description.length > DESCRIPTION_MAX) {
    throw new FormsError("invalid_input");
  }
  return description.length === 0 ? null : description;
}

function toVersion(row: VersionDbRow): FormVersionRecord {
  return {
    id: row.id,
    number: row.number,
    state: row.state,
    definition: row.definition,
    settings: row.settings,
    publishedAt: row.published_at,
  };
}

/** New field keys for a copy: every field and repeater column gets a fresh key, the settings follow. */
export function remapKeys(
  definition: FormDefinition,
  settings: FormSettings,
  newKey: () => string,
): { definition: FormDefinition; settings: FormSettings } {
  const map = new Map<string, string>();
  const fresh = (old: string): string => {
    const next = newKey();
    map.set(old, next);
    return next;
  };
  const field = (item: FormField): FormField => ({
    ...item,
    key: fresh(item.key),
    ...(item.columns === undefined
      ? {}
      : { columns: item.columns.map((column) => ({ ...column, key: fresh(column.key) })) }),
    ...(item.fields === undefined ? {} : { fields: item.fields.map(field) }),
  });
  const fields = definition.fields.map(field);
  const chosen = settings.confirmationFieldKey;
  return {
    definition: { ...definition, fields },
    settings: {
      ...settings,
      confirmationFieldKey: chosen === null ? null : (map.get(chosen) ?? null),
    },
  };
}

/**
 * Runs inside the write's own transaction, after the write and before the commit. A hook that
 * throws rolls the whole write back, so an audit row and the change it records commit together.
 */
export interface FormWriteHooks {
  readonly onCommitting?: (tx: AppTransaction, detail: FormDetail) => Promise<void>;
}

export interface FormInstallHooks {
  readonly onCommitting?: (
    tx: AppTransaction,
    created: { slugs: readonly string[]; ids: readonly string[] },
  ) => Promise<void>;
}

export interface FormDeleteHooks {
  /**
   * Runs once the form row is locked FOR UPDATE and its submissions are counted, in the same
   * transaction as the delete. A public submission's insert needs a key-share lock on that row, so
   * none can land after the count. Return false to refuse: nothing is deleted.
   */
  readonly onLocked?: (tx: AppTransaction, info: { submissionCount: number }) => Promise<boolean>;
  /** Runs, in the same transaction, when onLocked refused. The transaction then commits with no delete. */
  readonly onRefused?: (tx: AppTransaction) => Promise<void>;
  /**
   * Runs after `onLocked` allowed the delete and before the first delete, with the claimed file ids of
   * every submission of the form (spec, Deleting). The route marks those files discarded here.
   */
  readonly onDeleting?: (tx: AppTransaction, fileIds: readonly string[]) => Promise<void>;
  readonly onCommitting?: (
    tx: AppTransaction,
    removed: { formId: string; submissionsDeleted: number },
  ) => Promise<void>;
}

export interface FormsRepository {
  createForm(scope: FormScope, input: CreateFormInput, hooks?: FormWriteHooks): Promise<FormDetail>;
  saveDraft(scope: FormScope, input: SaveDraftInput, hooks?: FormWriteHooks): Promise<FormDetail>;
  publish(
    scope: FormScope,
    input: { formId: string; expectedRowVersion: number },
    hooks?: FormWriteHooks,
  ): Promise<FormDetail>;
  setStatus(
    scope: FormScope,
    input: { formId: string; action: StatusAction; expectedRowVersion?: number },
    hooks?: FormWriteHooks,
  ): Promise<FormDetail>;
  duplicateForm(
    scope: FormScope,
    input: { formId: string; actorUserId: string },
    hooks?: FormWriteHooks,
  ): Promise<FormDetail>;
  /**
   * Deletes the form, its versions, recipients and submissions (and so every child's key), in one
   * transaction that first locks the form row. `refused` is true when `onLocked` said no.
   */
  deleteForm(
    scope: FormScope,
    formId: string,
    hooks?: FormDeleteHooks,
  ): Promise<{ submissionsDeleted: number; refused: boolean; fileIds: readonly string[] }>;
  /**
   * `includeSystem` adds the hidden system forms to the rows, the status counts and the submission
   * count. Only the Enquiries filter passes it; the Forms builder never does.
   */
  listForms(
    scope: FormScope,
    query?: { search?: string; status?: FormStatus; includeSystem?: boolean },
  ): Promise<FormListResult>;
  getForm(scope: FormScope, formId: string): Promise<FormDetail>;
  installReadyMade(
    scope: FormScope,
    input: { actorUserId: string },
    hooks?: FormInstallHooks,
  ): Promise<{ created: string[] }>;
}

/** An active form with a published version: what the app's screens may point at. */
export interface PublishedFormSummary {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
}

/**
 * The community's active, non-system forms that have a published version, by title. A form whose
 * published version has a file field, at any depth (inside a section too), is left out: the app
 * cannot upload a file, so no screen may link to it. Only a field's `type` counts, never a label or
 * help text. Runs in the caller's tenant transaction. Used to check and to resolve the form a Parish
 * Hub screen links to.
 */
export async function listPublishedFormsIn(tx: AppTransaction): Promise<PublishedFormSummary[]> {
  const rows = await tx<{ id: string; slug: string; title: string }[]>`
    select f.id::text as id, f.slug, f.title
    from app.forms f
    where f.org_id = current_setting('app.org_id')::uuid
      and f.community_id = current_setting('app.community_id')::uuid
      and f.status = 'active'
      and f.system_key is null
      and exists (
        select 1 from app.form_versions v
        where v.org_id = f.org_id and v.community_id = f.community_id
          and v.form_id = f.id and v.state = 'published'
      )
      and not exists (
        select 1 from app.form_versions v
        where v.org_id = f.org_id and v.community_id = f.community_id
          and v.form_id = f.id and v.state = 'published'
          and jsonb_path_exists(v.definition, 'strict $.**.type ? (@ == "file")')
      )
    order by lower(f.title), f.id
  `;
  return rows;
}

/** The form behind a public slug, or null. Runs in the caller's transaction. */
export async function findActiveFormIn(
  tx: AppTransaction,
  slug: string,
): Promise<ActiveForm | null> {
  const rows = await tx<
    {
      form_id: string;
      slug: string;
      title: string;
      description: string | null;
      version_id: string;
      number: number;
      definition: FormDefinition;
      settings: FormSettings;
    }[]
  >`
    select f.id::text as form_id, f.slug, f.title, f.description,
           v.id::text as version_id, v.number, v.definition, v.settings
    from app.forms f
    join app.form_versions v
      on v.org_id = f.org_id and v.community_id = f.community_id and v.form_id = f.id
     and v.state = 'published'
    where f.org_id = current_setting('app.org_id')::uuid
      and f.community_id = current_setting('app.community_id')::uuid
      and f.slug = ${slug}
      and f.status = 'active'
      and f.system_key is null
  `;
  const row = rows[0];
  if (row === undefined) {
    return null;
  }
  return {
    formId: row.form_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    version: {
      id: row.version_id,
      number: row.number,
      definition: row.definition,
      settings: row.settings,
    },
  };
}

const FORM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An active form by its slug or, when the key is a form id, by its id. The installed app passes
 * the id of a form its home screen named, and the slug on submit. Same rules as `findActiveFormIn`.
 */
export async function findActiveFormByKeyIn(
  tx: AppTransaction,
  key: string,
): Promise<ActiveForm | null> {
  const bySlug = await findActiveFormIn(tx, key);
  if (bySlug !== null || !FORM_ID.test(key)) {
    return bySlug;
  }
  const rows = await tx<{ slug: string }[]>`
    select slug from app.forms
    where org_id = current_setting('app.org_id')::uuid
      and community_id = current_setting('app.community_id')::uuid
      and id = ${key}::uuid
  `;
  const row = rows[0];
  return row === undefined ? null : findActiveFormIn(tx, row.slug);
}

export type SystemFormKey = "event_rsvp";

/** The field keys of the Event RSVP system form. Fixed, so the RSVP route can build its answers. */
export const EVENT_RSVP_FIELD_KEYS = {
  name: "7a3f0c10-5e11-4a01-8b01-0000000e0001",
  email: "7a3f0c10-5e11-4a01-8b01-0000000e0002",
  phone: "7a3f0c10-5e11-4a01-8b01-0000000e0003",
  status: "7a3f0c10-5e11-4a01-8b01-0000000e0004",
  eventId: "7a3f0c10-5e11-4a01-8b01-0000000e0005",
  eventTitle: "7a3f0c10-5e11-4a01-8b01-0000000e0006",
  eventDate: "7a3f0c10-5e11-4a01-8b01-0000000e0007",
} as const;

/**
 * The fixed definition of the Event RSVP system form. Every field is confidential, as the matching
 * contact fields are. The name is a text field mapped to `full_name`, so a one-word name passes
 * validation and reaches the contact decision. The under-18 answer is the request's own flag, as on
 * every form, not a field.
 */
export const EVENT_RSVP_DEFINITION: FormDefinition = {
  fields: [
    {
      key: EVENT_RSVP_FIELD_KEYS.name,
      type: "text",
      label: "Name",
      required: true,
      mapping: "full_name",
      classification: "confidential",
    },
    {
      key: EVENT_RSVP_FIELD_KEYS.email,
      type: "email",
      label: "Email",
      required: true,
      mapping: "email",
      classification: "confidential",
    },
    {
      key: EVENT_RSVP_FIELD_KEYS.phone,
      type: "phone",
      label: "Phone",
      mapping: "phone",
      classification: "confidential",
    },
    {
      key: EVENT_RSVP_FIELD_KEYS.status,
      type: "dropdown",
      label: "RSVP status",
      required: true,
      classification: "confidential",
      options: [
        { value: "attending", label: "Attending" },
        { value: "maybe", label: "Maybe" },
        { value: "pending", label: "Pending" },
        { value: "declined", label: "Declined" },
      ],
    },
    {
      key: EVENT_RSVP_FIELD_KEYS.eventId,
      type: "text",
      label: "Event id",
      required: true,
      classification: "confidential",
    },
    {
      key: EVENT_RSVP_FIELD_KEYS.eventTitle,
      type: "text",
      label: "Event title",
      required: true,
      classification: "confidential",
    },
    {
      key: EVENT_RSVP_FIELD_KEYS.eventDate,
      type: "date",
      label: "Event date",
      required: true,
      dateKind: "other",
      classification: "confidential",
    },
  ],
  confirmationMessage: "Thank you. We have received your RSVP.",
};

/** No confirmation, no contact saving: the RSVP route links the contact itself. */
export const EVENT_RSVP_SETTINGS: FormSettings = {
  saveContacts: false,
  confirmationFieldKey: null,
};

const SYSTEM_FORMS: Readonly<
  Record<
    SystemFormKey,
    {
      slug: string;
      title: string;
      definition: FormDefinition;
      settings: FormSettings;
    }
  >
> = {
  event_rsvp: {
    slug: `${SYSTEM_SLUG_PREFIX}event-rsvp`,
    title: "Event RSVP",
    definition: EVENT_RSVP_DEFINITION,
    settings: EVENT_RSVP_SETTINGS,
  },
};

export interface EnsureSystemFormOptions {
  /** The instant the form and its version are stamped with. */
  readonly now: Date;
  /** Runs before the insert attempt, in the caller's transaction. Tests use it to make a rival win. */
  readonly beforeInsert?: (tx: AppTransaction) => Promise<void>;
}

/**
 * The community's system form of this key and its published version, created on first use. Runs in
 * the caller's transaction (which may already be inside a savepoint) and wraps its own writes in a
 * savepoint. `org_id` and `community_id` are in every statement. Only the `system_key` unique index
 * turns the insert into a no-op. The form is then read again by organisation, community and key.
 *
 * Two first uses at once can meet on the slug index before the key index (the loser waits for the
 * winner, then gets `forms_slug_unique`). That one violation is answered by the re-read, which finds
 * the winner by key. If no system form exists, the violation is a real one (a staff form holds the
 * slug) and is thrown, as is every other error.
 */
export async function ensureSystemFormIn(
  tx: AppTransaction,
  scope: FormScope,
  key: SystemFormKey,
  options: EnsureSystemFormOptions,
): Promise<ActiveForm> {
  requireScope(scope);
  const fixed = SYSTEM_FORMS[key];
  // An ISO string with a cast, so the statement also runs on a connection that does not prepare.
  const stamp = options.now.toISOString();
  await options.beforeInsert?.(tx);
  let raced: unknown = null;
  try {
    await tx.savepoint("ensure_system_form", async (sp) => {
      const formId = newId();
      const inserted = await sp<{ id: string }[]>`
      insert into app.forms (
        org_id, community_id, id, slug, title, description, status,
        created_by, system_key, created_at, updated_at, row_version
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${formId}::uuid, ${fixed.slug},
        ${fixed.title}, null, 'inactive', null, ${key}, ${stamp}::timestamptz, ${stamp}::timestamptz, 1
      )
      on conflict (org_id, community_id, system_key) do nothing
      returning id::text as id
    `;
      if (inserted[0] === undefined) {
        return;
      }
      await sp`
      insert into app.form_versions (
        org_id, community_id, id, form_id, number, state, definition, settings,
        published_at, created_at
      ) values (
        ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${newId()}::uuid, ${inserted[0].id}::uuid,
        1, 'published', ${JSON.stringify(fixed.definition)}::text::jsonb,
        ${JSON.stringify(fixed.settings)}::text::jsonb, ${stamp}::timestamptz, ${stamp}::timestamptz
      )
    `;
    });
  } catch (error) {
    if (!isUnique(error, "forms_slug_unique")) {
      throw error;
    }
    raced = error;
  }
  const rows = await tx<
    {
      form_id: string;
      slug: string;
      title: string;
      description: string | null;
      version_id: string;
      number: number;
      definition: FormDefinition;
      settings: FormSettings;
    }[]
  >`
    select f.id::text as form_id, f.slug, f.title, f.description,
           v.id::text as version_id, v.number, v.definition, v.settings
    from app.forms f
    join app.form_versions v
      on v.org_id = f.org_id and v.community_id = f.community_id and v.form_id = f.id
     and v.state = 'published'
    where f.org_id = ${scope.orgId}::uuid
      and f.community_id = ${scope.communityId}::uuid
      and f.system_key = ${key}
  `;
  const row = rows[0];
  if (row === undefined) {
    throw raced ?? new FormsError("unavailable");
  }
  return {
    formId: row.form_id,
    slug: row.slug,
    title: row.title,
    description: row.description,
    version: {
      id: row.version_id,
      number: row.number,
      definition: row.definition,
      settings: row.settings,
    },
  };
}

/**
 * How many submissions the community's system form of this key has taken since `since`, whatever
 * their status and whether or not they are a child's. By organisation, community and system form
 * in the statement itself. The `forms_system_key_unique` index finds the form and
 * `form_submissions_form_idx` (org, community, form, submitted_at) the rows, so no new index.
 */
export async function countSystemSubmissionsIn(
  tx: AppTransaction,
  scope: FormScope,
  key: SystemFormKey,
  since: Date,
): Promise<number> {
  requireScope(scope);
  const rows = await tx<{ n: string }[]>`
    select count(*)::text as n
    from app.form_submissions s
    join app.forms f
      on f.org_id = s.org_id and f.community_id = s.community_id and f.id = s.form_id
    where s.org_id = ${scope.orgId}::uuid
      and s.community_id = ${scope.communityId}::uuid
      and f.system_key = ${key}
      and s.submitted_at >= ${since.toISOString()}::timestamptz
  `;
  return Number(rows[0]?.n ?? "0");
}

export function createFormsRepository(deps: {
  readonly sql: Sql;
  readonly clock: FormClock;
  readonly newId?: () => string;
  readonly maxForms?: number;
  /** The ready-made forms to install; a test passes its own. */
  readonly readyMade?: (newKey: () => string) => ReadyMadeForm[];
}): FormsRepository {
  const sql = deps.sql;
  const makeId = deps.newId ?? newId;
  const maxForms = deps.maxForms ?? MAX_FORMS_PER_COMMUNITY;

  async function loadDetail(tx: AppTransaction, formId: string): Promise<FormDetail> {
    const forms = await tx<FormDbRow[]>`
      select id::text as id, slug, title, description, status, row_version, created_at, updated_at
      from app.forms
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${formId}::uuid
        and system_key is null
    `;
    const form = forms[0];
    if (form === undefined) {
      throw new FormsError("not_found");
    }
    const versions = await tx<VersionDbRow[]>`
      select id::text as id, number, state, definition, settings, published_at
      from app.form_versions
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and form_id = ${formId}::uuid
        and state in ('draft', 'published')
    `;
    const counts = await tx<{ n: string }[]>`
      select count(*)::text as n from app.form_submissions
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and form_id = ${formId}::uuid
    `;
    const draft = versions.find((v) => v.state === "draft");
    const published = versions.find((v) => v.state === "published");
    return {
      id: form.id,
      slug: form.slug,
      title: form.title,
      description: form.description,
      status: form.status,
      rowVersion: form.row_version,
      createdAt: form.created_at,
      updatedAt: form.updated_at,
      draft: draft === undefined ? null : toVersion(draft),
      published: published === undefined ? null : toVersion(published),
      submissionCount: Number(counts[0]?.n ?? "0"),
    };
  }

  async function lockForm(tx: AppTransaction, formId: string): Promise<FormDbRow> {
    const rows = await tx<FormDbRow[]>`
      select id::text as id, slug, title, description, status, row_version, created_at, updated_at
      from app.forms
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${formId}::uuid
        and system_key is null
      for update
    `;
    const row = rows[0];
    if (row === undefined) {
      throw new FormsError("not_found");
    }
    return row;
  }

  function checkVersion(row: FormDbRow, expected: number | undefined): void {
    if (expected !== undefined && row.row_version !== expected) {
      throw new FormsError("stale");
    }
  }

  async function touch(tx: AppTransaction, formId: string, now: Date): Promise<void> {
    await tx`
      update app.forms
      set updated_at = ${now}, row_version = row_version + 1
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and id = ${formId}::uuid
    `;
  }

  async function assertRoom(tx: AppTransaction, adding: number): Promise<void> {
    const rows = await tx<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = current_setting('app.org_id')::uuid
        and community_id = current_setting('app.community_id')::uuid
        and system_key is null
    `;
    if (Number(rows[0]?.n ?? "0") + adding > maxForms) {
      throw new FormsError("form_limit");
    }
  }

  /** Inserts the form row under the first free slug. Each try runs in a savepoint: a unique violation aborts the transaction. */
  async function insertForm(
    tx: AppTransaction,
    input: {
      id: string;
      title: string;
      description: string | null;
      status: FormStatus;
      createdBy: string;
      now: Date;
      slug: string;
      exactSlug: boolean;
    },
  ): Promise<string> {
    // The `system-` prefix belongs to the hidden system forms: a typed slug may not use it, and a
    // slug made from a title never ends up with it, suffix included.
    if (input.exactSlug && input.slug.startsWith(SYSTEM_SLUG_PREFIX)) {
      throw new FormsError("invalid_input");
    }
    const base = input.exactSlug ? input.slug : withoutSystemPrefix(slugFromTitle(input.slug));
    const attempts = input.exactSlug ? 1 : SLUG_ATTEMPTS;
    for (let n = 1; n <= attempts; n += 1) {
      let slug = slugCandidate(base, n);
      if (!input.exactSlug && slug.startsWith(SYSTEM_SLUG_PREFIX)) {
        // A base of just "system" gets "system-2" from the suffix: use a plain base for that try.
        slug = slugCandidate("form", n);
      }
      try {
        await tx.savepoint("form_slug", async (sp) => {
          await sp`
            insert into app.forms (
              org_id, community_id, id, slug, title, description, status,
              created_by, created_at, updated_at, row_version
            ) values (
              current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
              ${input.id}::uuid, ${slug}, ${input.title}, ${input.description}, ${input.status},
              ${input.createdBy}::uuid, ${input.now}, ${input.now}, 1
            )
          `;
        });
        return slug;
      } catch (error) {
        if (!isUnique(error, "forms_slug_unique")) {
          throw error;
        }
      }
    }
    throw new FormsError("duplicate");
  }

  async function insertVersion(
    tx: AppTransaction,
    input: {
      formId: string;
      number: number;
      state: VersionState;
      definition: FormDefinition;
      settings: FormSettings;
      now: Date;
    },
  ): Promise<void> {
    await tx`
      insert into app.form_versions (
        org_id, community_id, id, form_id, number, state, definition, settings,
        published_at, created_at
      ) values (
        current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
        ${makeId()}::uuid, ${input.formId}::uuid, ${input.number}, ${input.state},
        ${JSON.stringify(input.definition)}::text::jsonb, ${JSON.stringify(input.settings)}::text::jsonb,
        ${input.state === "published" ? input.now : null}, ${input.now}
      )
    `;
  }

  return {
    async createForm(scope, input, hooks) {
      requireScope(scope);
      const title = cleanTitle(input.title);
      const description = cleanDescription(input.description);
      const definition = validateDefinition(input.definition);
      const settings = validateSettings(input.settings ?? {}, definition);
      const actor = requireUuid(input.actorUserId);
      const now = deps.clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        await assertRoom(tx, 1);
        const id = makeId();
        await insertForm(tx, {
          id,
          title,
          description,
          status: "draft",
          createdBy: actor,
          now,
          slug: title,
          exactSlug: false,
        });
        await insertVersion(tx, {
          formId: id,
          number: 1,
          state: "draft",
          definition,
          settings,
          now,
        });
        await recordFormUsage(tx, now);
        const detail = await loadDetail(tx, id);
        await hooks?.onCommitting?.(tx, detail);
        return detail;
      });
    },

    async saveDraft(scope, input, hooks) {
      requireScope(scope);
      const formId = requireUuid(input.formId);
      const title = cleanTitle(input.title);
      const description = cleanDescription(input.description);
      const definition = validateDefinition(input.definition);
      const settings = validateSettings(input.settings ?? {}, definition);
      const now = deps.clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        const form = await lockForm(tx, formId);
        checkVersion(form, input.expectedRowVersion);
        // Saving never touches the status: the Active switch is its own action.
        await tx`
          update app.forms
          set title = ${title}, description = ${description}, updated_at = ${now},
              row_version = row_version + 1
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${formId}::uuid
        `;
        const updated = await tx<{ id: string }[]>`
          update app.form_versions
          set definition = ${JSON.stringify(definition)}::text::jsonb, settings = ${JSON.stringify(settings)}::text::jsonb
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid and state = 'draft'
          returning id::text as id
        `;
        if (updated[0] === undefined) {
          const max = await tx<{ n: number | null }[]>`
            select max(number) as n from app.form_versions
            where org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
              and form_id = ${formId}::uuid
          `;
          await insertVersion(tx, {
            formId,
            number: (max[0]?.n ?? 0) + 1,
            state: "draft",
            definition,
            settings,
            now,
          });
        }
        const detail = await loadDetail(tx, formId);
        await hooks?.onCommitting?.(tx, detail);
        return detail;
      });
    },

    async publish(scope, input, hooks) {
      requireScope(scope);
      const formId = requireUuid(input.formId);
      const now = deps.clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        const form = await lockForm(tx, formId);
        checkVersion(form, input.expectedRowVersion);
        if (form.status === "archived") {
          throw new FormsError("invalid_input");
        }
        const drafts = await tx<VersionDbRow[]>`
          select id::text as id, number, state, definition, settings, published_at
          from app.form_versions
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid and state = 'draft'
        `;
        const draft = drafts[0];
        if (draft === undefined) {
          throw new FormsError("invalid_input");
        }
        const definition = validateDefinition(draft.definition, { forPublish: true });
        validateSettings(draft.settings, definition);
        // Retire first: at most one published version may exist at a time.
        await tx`
          update app.form_versions set state = 'retired'
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid and state = 'published'
        `;
        await tx`
          update app.form_versions set state = 'published', published_at = ${now}
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${draft.id}::uuid
        `;
        await tx`
          update app.forms
          set status = case when status = 'draft' then 'active' else status end,
              updated_at = ${now}, row_version = row_version + 1
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${formId}::uuid
        `;
        const detail = await loadDetail(tx, formId);
        await hooks?.onCommitting?.(tx, detail);
        return detail;
      });
    },

    async setStatus(scope, input, hooks) {
      requireScope(scope);
      const formId = requireUuid(input.formId);
      const now = deps.clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        const form = await lockForm(tx, formId);
        checkVersion(form, input.expectedRowVersion);
        let next: FormStatus;
        if (input.action === "activate" && form.status === "inactive") {
          next = "active";
        } else if (input.action === "deactivate" && form.status === "active") {
          next = "inactive";
        } else if (input.action === "archive" && form.status !== "archived") {
          next = "archived";
        } else if (input.action === "restore" && form.status === "archived") {
          next = "inactive";
        } else {
          throw new FormsError("invalid_input");
        }
        await tx`
          update app.forms set status = ${next}
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${formId}::uuid
        `;
        await touch(tx, formId, now);
        const detail = await loadDetail(tx, formId);
        await hooks?.onCommitting?.(tx, detail);
        return detail;
      });
    },

    async duplicateForm(scope, input, hooks) {
      requireScope(scope);
      const formId = requireUuid(input.formId);
      const actor = requireUuid(input.actorUserId);
      const now = deps.clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        await assertRoom(tx, 1);
        const source = await loadDetail(tx, formId);
        const from = source.draft ?? source.published;
        if (from === null) {
          throw new FormsError("not_found");
        }
        const copy = remapKeys(from.definition, from.settings, makeId);
        const titles = new Set(
          (
            await tx<{ title: string }[]>`
              select title from app.forms
              where org_id = current_setting('app.org_id')::uuid
                and community_id = current_setting('app.community_id')::uuid
            `
          ).map((row) => row.title),
        );
        let title = "";
        for (let n = 1; n <= COPY_ATTEMPTS; n += 1) {
          const suffix = n === 1 ? " (Copy)" : ` (Copy ${n})`;
          const candidate = `${source.title.slice(0, TITLE_MAX - suffix.length)}${suffix}`;
          if (!titles.has(candidate)) {
            title = candidate;
            break;
          }
        }
        if (title === "") {
          throw new FormsError("duplicate");
        }
        const id = makeId();
        // A duplicate is always a draft and never public.
        await insertForm(tx, {
          id,
          title,
          description: source.description,
          status: "draft",
          createdBy: actor,
          now,
          slug: title,
          exactSlug: false,
        });
        await insertVersion(tx, {
          formId: id,
          number: 1,
          state: "draft",
          definition: copy.definition,
          settings: copy.settings,
          now,
        });
        await recordFormUsage(tx, now);
        const detail = await loadDetail(tx, id);
        await hooks?.onCommitting?.(tx, detail);
        return detail;
      });
    },

    async deleteForm(scope, formId, hooks) {
      requireScope(scope);
      requireUuid(formId);
      return withAppTransaction(sql, scope, async (tx) => {
        await lockForm(tx, formId);
        if (hooks?.onLocked !== undefined) {
          const counted = await tx<{ n: string }[]>`
            select count(*)::text as n from app.form_submissions
            where org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
              and form_id = ${formId}::uuid
          `;
          const allowed = await hooks.onLocked(tx, {
            submissionCount: Number(counted[0]?.n ?? "0"),
          });
          if (!allowed) {
            await hooks.onRefused?.(tx);
            return { submissionsDeleted: 0, refused: true, fileIds: [] };
          }
        }
        // Every claimed file of the form, collected before any row goes (the link rows are cascaded or
        // nulled by the deletes below). A claimed row whose submission is already gone (a released row
        // not yet swept) counts too: its file is still live until its release runs. The rows are locked
        // FOR UPDATE, so a concurrent release (skip locked) cannot remove a files row between this
        // select and the discard.
        const linked = await tx<{ file_id: string }[]>`
          select file_id::text as file_id from app.form_submission_files
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid
            and claimed_at is not null
          order by file_id
          for update
        `;
        const fileIds = linked.map((row) => row.file_id);
        await hooks?.onDeleting?.(tx, fileIds);
        const removed = await tx<{ id: string }[]>`
          delete from app.form_submissions
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid
          returning id::text as id
        `;
        await tx`
          delete from app.form_recipients
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid
        `;
        await tx`
          delete from app.form_versions
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and form_id = ${formId}::uuid
        `;
        await tx`
          delete from app.forms
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            and id = ${formId}::uuid
        `;
        await hooks?.onCommitting?.(tx, { formId, submissionsDeleted: removed.length });
        return { submissionsDeleted: removed.length, refused: false, fileIds };
      });
    },

    async listForms(scope, query = {}) {
      requireScope(scope);
      const search = (query.search ?? "").trim().toLowerCase();
      const status = query.status;
      const includeSystem = query.includeSystem === true;
      if (status !== undefined && !FORM_STATUSES.includes(status)) {
        throw new FormsError("invalid_input");
      }
      return withAppTransaction(sql, scope, async (tx) => {
        const rows = await tx<(FormDbRow & { submission_count: string })[]>`
          select f.id::text as id, f.slug, f.title, f.description, f.status, f.row_version,
                 f.created_at, f.updated_at,
                 (select count(*)::text from app.form_submissions s
                   where s.org_id = f.org_id and s.community_id = f.community_id
                     and s.form_id = f.id) as submission_count
          from app.forms f
          where f.org_id = current_setting('app.org_id')::uuid
            and f.community_id = current_setting('app.community_id')::uuid
            ${includeSystem ? tx`` : tx`and f.system_key is null`}
            ${status === undefined ? tx`` : tx`and f.status = ${status}`}
            ${search === "" ? tx`` : tx`and position(${search} in lower(f.title)) > 0`}
          order by f.updated_at desc, f.id desc
        `;
        const all = await tx<{ status: FormStatus; n: string }[]>`
          select status, count(*)::text as n from app.forms
          where org_id = current_setting('app.org_id')::uuid
            and community_id = current_setting('app.community_id')::uuid
            ${includeSystem ? tx`` : tx`and system_key is null`}
          group by status
        `;
        const submissions = await tx<{ n: string }[]>`
          select count(*)::text as n from app.form_submissions s
          where s.org_id = current_setting('app.org_id')::uuid
            and s.community_id = current_setting('app.community_id')::uuid
            ${
              includeSystem
                ? tx``
                : tx`and not exists (
                    select 1 from app.forms f
                    where f.org_id = s.org_id and f.community_id = s.community_id
                      and f.id = s.form_id and f.system_key is not null
                  )`
            }
        `;
        const by = (s: FormStatus): number => Number(all.find((r) => r.status === s)?.n ?? "0");
        return {
          forms: rows.map((row) => ({
            id: row.id,
            slug: row.slug,
            title: row.title,
            status: row.status,
            rowVersion: row.row_version,
            updatedAt: row.updated_at,
            submissionCount: Number(row.submission_count),
          })),
          stats: {
            total: all.reduce((sum, r) => sum + Number(r.n), 0),
            active: by("active"),
            inactiveAndDraft: by("inactive") + by("draft"),
            totalSubmissions: Number(submissions[0]?.n ?? "0"),
          },
        };
      });
    },

    async getForm(scope, formId) {
      requireScope(scope);
      requireUuid(formId);
      return withAppTransaction(sql, scope, (tx) => loadDetail(tx, formId));
    },

    async installReadyMade(scope, input, hooks) {
      requireScope(scope);
      const actor = requireUuid(input.actorUserId);
      const now = deps.clock.now();
      return withAppTransaction(sql, scope, async (tx) => {
        const created: string[] = [];
        const ids: string[] = [];
        for (const item of (deps.readyMade ?? readyMadeForms)(makeId)) {
          const existing = await tx<{ id: string }[]>`
            select id::text as id from app.forms
            where org_id = current_setting('app.org_id')::uuid
              and community_id = current_setting('app.community_id')::uuid
              and slug = ${item.slug}
          `;
          if (existing[0] !== undefined) {
            continue;
          }
          await assertRoom(tx, 1);
          const definition = validateDefinition(item.definition, { forPublish: true });
          const settings = validateSettings(item.settings, definition);
          const id = makeId();
          await insertForm(tx, {
            id,
            title: item.title,
            description: item.description,
            status: "inactive",
            createdBy: actor,
            now,
            slug: item.slug,
            exactSlug: true,
          });
          await insertVersion(tx, {
            formId: id,
            number: 1,
            state: "published",
            definition,
            settings,
            now,
          });
          await recordFormUsage(tx, now);
          created.push(item.slug);
          ids.push(id);
        }
        if (created.length > 0) {
          await hooks?.onCommitting?.(tx, { slugs: created, ids });
        }
        return { created };
      });
    },
  };
}
