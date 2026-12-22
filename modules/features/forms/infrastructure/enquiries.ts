import type { Sql } from "postgres";

import { withAppTransaction, type AppTransaction } from "@community-hub/db";

import { FormsError } from "../domain/error.js";
import { listCells, previewAnswers, shownAnswers } from "../domain/enquiry-view.js";
import {
  answerableFields,
  classOf,
  phoneIndexDigits,
  type FormDefinition,
} from "../domain/field-types.js";
import { DEFAULT_TIME_ZONE, EXPORT_MAX_ROWS } from "../domain/limits.js";
import { periodBounds } from "../domain/periods.js";
import type { FormClock, FormSealer, FormSealSession } from "./ports.js";
import { requireScope, requireUuid, type FormScope } from "./scope.js";
import { INDEX_PURPOSES, SEAL_LABELS } from "./submissions.js";

export const ENQUIRY_PAGE_SIZE = 25;
const PAGE_SIZE_MAX = 100;
const RECENT_MAX = 10;

export interface EnquiryCursor {
  readonly submittedAt: Date;
  readonly id: string;
}

export interface EnquiryFilters {
  readonly formId?: string;
  /** Inclusive start of the range. */
  readonly from?: Date;
  /** Exclusive end of the range (the start of the day after the chosen last day). */
  readonly before?: Date;
  /** What the person typed: a reference prefix, one exact email address or one exact phone number. */
  readonly search?: string;
}

export interface EnquiryListRow {
  readonly id: string;
  readonly reference: string;
  readonly formId: string;
  readonly formTitle: string;
  readonly submittedAt: Date;
  readonly isMinor: boolean;
  /** Null for a child's row: nothing about a child is read for the list. */
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

export interface EnquiryList {
  readonly rows: EnquiryListRow[];
  /** The real number of rows the filters match, over every page. */
  readonly total: number;
  readonly nextCursor: EnquiryCursor | null;
}

export interface EnquirySummary {
  readonly total: number;
  readonly thisWeek: number;
  readonly today: number;
}

export interface RecentEnquiry {
  readonly id: string;
  readonly reference: string;
  readonly formTitle: string;
  readonly submittedAt: Date;
  readonly isMinor: boolean;
  /** Empty for a child's row. */
  readonly preview: { label: string; text: string }[];
}

export interface EnquiryRecord {
  readonly id: string;
  readonly reference: string;
  readonly formId: string;
  readonly formTitle: string;
  readonly versionId: string;
  readonly versionNumber: number;
  readonly definition: FormDefinition;
  readonly submittedAt: Date;
  readonly isMinor: boolean;
  readonly personId: string | null;
  /** Empty for a child's row. */
  readonly confidential: Record<string, unknown>;
  /** Empty unless `includeRestricted` was asked for and the adult answered a restricted field. */
  readonly restricted: Record<string, unknown>;
}

export interface ExportRow {
  readonly id: string;
  readonly reference: string;
  readonly formTitle: string;
  readonly submittedAt: Date;
  readonly definition: FormDefinition;
  readonly confidential: Record<string, unknown>;
}

export interface EnquiryExport {
  /** Adult rows only, newest first, at most 5,000. */
  readonly rows: ExportRow[];
  readonly truncated: boolean;
  /** Child rows that match the filters and were left out. */
  readonly leftOut: number;
  /** For one chosen form: its published and retired versions, oldest first. */
  readonly versions: FormDefinition[];
}

export interface ParsedSearch {
  readonly reference: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

const REFERENCE_SHAPE = /^[A-Za-z0-9-]{1,16}$/;

/** The readings a typed search allows. Each one that applies is tried; names cannot be searched. */
export function parseSearch(text: string): ParsedSearch {
  const typed = text.trim();
  if (typed === "") {
    return { reference: null, email: null, phone: null };
  }
  return {
    reference: REFERENCE_SHAPE.test(typed) ? typed.toUpperCase() : null,
    email: typed.includes("@") ? typed.toLowerCase() : null,
    phone: phoneIndexDigits(typed),
  };
}

/** A blank search is no search. */
function searchOf(filters: EnquiryFilters): ParsedSearch | null {
  return filters.search === undefined || filters.search.trim() === ""
    ? null
    : parseSearch(filters.search);
}

interface ListDbRow {
  id: string;
  reference: string;
  form_id: string;
  form_title: string;
  submitted_at: Date;
  is_minor: boolean;
  answers: Uint8Array | null;
  definition: FormDefinition;
}

/** One adult's file field, as the open route reads it. Ids and facts only, never the name. */
export type EnquiryAttachment =
  | { readonly kind: "none" }
  | { readonly kind: "child" }
  /** A file field of an adult's submission with no live link. Its restricted flag still counts. */
  | { readonly kind: "unlinked"; readonly restricted: boolean }
  | {
      readonly kind: "found";
      readonly reference: string;
      /** The field's place among the answerable questions, from 1: it numbers the download name. */
      readonly fieldNumber: number;
      readonly fileId: string;
      readonly contentType: string;
      /** The file's status. Only `ready` is opened. */
      readonly status: string;
      readonly restricted: boolean;
    };

/**
 * The attachment open's lookup. The community predicate is written in the statement (pin 68 reads
 * it), and a link counts only while it is live: a released link has no submission id, so the join
 * finds nothing. Parameters: $1 the submission id, $2 the field key.
 */
export const ATTACHMENT_LOOKUP_SQL = `
  select s.reference, s.is_minor, v.definition,
         l.file_id::text as file_id, f.content_type, f.status as file_status
  from app.form_submissions s
  join app.form_versions v
    on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
  left join app.form_submission_files l
    on l.org_id = s.org_id and l.community_id = s.community_id
   and l.submission_id = s.id and l.field_key = $2::uuid
  left join app.files f
    on f.org_id = l.org_id and f.community_id = l.community_id and f.id = l.file_id
  where s.org_id = current_setting('app.org_id')::uuid
    and s.community_id = current_setting('app.community_id')::uuid
    and s.id = $1::uuid`;

export interface EnquiriesRepository {
  /** The open route's lookup for one file field of one submission. Reads nothing else. */
  attachment(scope: FormScope, submissionId: string, fieldKey: string): Promise<EnquiryAttachment>;
  list(
    scope: FormScope,
    query: { filters?: EnquiryFilters; cursor?: EnquiryCursor | null; pageSize?: number },
  ): Promise<EnquiryList>;
  summary(scope: FormScope, zone?: string): Promise<EnquirySummary>;
  recent(scope: FormScope, limit: number): Promise<RecentEnquiry[]>;
  get(scope: FormScope, submissionId: string, options?: EnquiryGetOptions): Promise<EnquiryRecord>;
  export(
    scope: FormScope,
    filters?: EnquiryFilters,
    hooks?: EnquiryExportHooks,
  ): Promise<EnquiryExport>;
}

export interface EnquiryGetOptions {
  readonly includeRestricted?: boolean;
  /** Runs in the read's own transaction after the row is shaped, so an audit row commits with it. */
  readonly onCommitting?: (tx: AppTransaction, record: EnquiryRecord) => Promise<void>;
}

export interface EnquiryExportHooks {
  /** Runs in the export's own transaction, before any row leaves it. */
  readonly onCommitting?: (tx: AppTransaction, result: EnquiryExport) => Promise<void>;
}

export function createEnquiriesRepository(deps: {
  readonly sql: Sql;
  readonly clock: FormClock;
  readonly sealer: FormSealer;
}): EnquiriesRepository {
  /** One key session per request: the first caller opens it, later callers share it. */
  function lazySession(tx: AppTransaction): () => Promise<FormSealSession | null> {
    let opened: Promise<FormSealSession | null> | null = null;
    return () => {
      opened ??= deps.sealer.openExisting(tx);
      return opened;
    };
  }

  async function openAnswers(
    session: FormSealSession,
    id: string,
    label: string,
    bytes: Uint8Array,
  ): Promise<Record<string, unknown>> {
    const text = await session.open({ label, rowId: id, bytes: new Uint8Array(bytes) });
    return JSON.parse(text) as Record<string, unknown>;
  }

  function filterFragment(
    tx: AppTransaction,
    filters: EnquiryFilters,
    indexes: { email: Uint8Array | null; phone: Uint8Array | null },
    parsed: ParsedSearch | null,
  ) {
    const formId = filters.formId === undefined ? null : requireUuid(filters.formId);
    const search =
      parsed === null
        ? tx``
        : tx`and (
            false
            ${parsed.reference === null ? tx`` : tx`or s.reference like ${`${parsed.reference}%`}`}
            ${indexes.email === null ? tx`` : tx`or s.submitter_email_bidx = ${Buffer.from(indexes.email)}`}
            ${indexes.phone === null ? tx`` : tx`or s.submitter_phone_bidx = ${Buffer.from(indexes.phone)}`}
          )`;
    return tx`
      s.org_id = current_setting('app.org_id')::uuid
      and s.community_id = current_setting('app.community_id')::uuid
      ${formId === null ? tx`` : tx`and s.form_id = ${formId}::uuid`}
      ${filters.from === undefined ? tx`` : tx`and s.submitted_at >= ${filters.from}`}
      ${filters.before === undefined ? tx`` : tx`and s.submitted_at < ${filters.before}`}
      ${search}
    `;
  }

  /** The email and phone index bytes for a typed search. One key session, opened only for these. */
  async function searchIndexes(
    session: () => Promise<FormSealSession | null>,
    parsed: ParsedSearch | null,
  ): Promise<{ email: Uint8Array | null; phone: Uint8Array | null }> {
    if (parsed === null || (parsed.email === null && parsed.phone === null)) {
      return { email: null, phone: null };
    }
    const key = await session();
    if (key === null) {
      return { email: null, phone: null };
    }
    return {
      email:
        parsed.email === null
          ? null
          : await key.blind({ purpose: INDEX_PURPOSES.email, value: parsed.email }),
      phone:
        parsed.phone === null
          ? null
          : await key.blind({ purpose: INDEX_PURPOSES.phone, value: parsed.phone }),
    };
  }

  return {
    async list(scope, query) {
      requireScope(scope);
      const filters = query.filters ?? {};
      const size = Math.min(Math.max(query.pageSize ?? ENQUIRY_PAGE_SIZE, 1), PAGE_SIZE_MAX);
      const parsed = searchOf(filters);
      const typed =
        parsed !== null &&
        (parsed.reference !== null || parsed.email !== null || parsed.phone !== null);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const session = lazySession(tx);
        const indexes = await searchIndexes(session, parsed);
        // A search the text cannot be read as (a name, say) matches nothing: it is never run on answers.
        const where =
          parsed !== null && !typed
            ? tx`s.org_id = current_setting('app.org_id')::uuid and false`
            : filterFragment(tx, filters, indexes, parsed);
        const totals = await tx<{ n: string }[]>`
          select count(*)::text as n from app.form_submissions s where ${where}
        `;
        const cursor = query.cursor ?? null;
        const rows = await tx<ListDbRow[]>`
          select s.id::text as id, s.reference, s.form_id::text as form_id, f.title as form_title,
                 s.submitted_at, s.is_minor, s.answers, v.definition
          from app.form_submissions s
          join app.forms f
            on f.org_id = s.org_id and f.community_id = s.community_id and f.id = s.form_id
          join app.form_versions v
            on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
          where ${where}
            ${cursor === null ? tx`` : tx`and (s.submitted_at, s.id) < (${cursor.submittedAt}, ${requireUuid(cursor.id)}::uuid)`}
          order by s.submitted_at desc, s.id desc
          limit ${size + 1}
        `;
        const page = rows.slice(0, size);
        const key = page.some((row) => !row.is_minor) ? await session() : null;
        const out: EnquiryListRow[] = [];
        for (const row of page) {
          if (row.is_minor || row.answers === null || key === null) {
            out.push({
              id: row.id,
              reference: row.reference,
              formId: row.form_id,
              formTitle: row.form_title,
              submittedAt: row.submitted_at,
              isMinor: row.is_minor,
              name: null,
              email: null,
              phone: null,
            });
            continue;
          }
          const confidential = await openAnswers(key, row.id, SEAL_LABELS.answers, row.answers);
          const cells = listCells(row.definition, confidential);
          out.push({
            id: row.id,
            reference: row.reference,
            formId: row.form_id,
            formTitle: row.form_title,
            submittedAt: row.submitted_at,
            isMinor: false,
            ...cells,
          });
        }
        const last = page[page.length - 1];
        return {
          rows: out,
          total: Number(totals[0]?.n ?? "0"),
          nextCursor:
            rows.length > size && last !== undefined
              ? { submittedAt: last.submitted_at, id: last.id }
              : null,
        };
      });
    },

    async summary(scope, zone = DEFAULT_TIME_ZONE) {
      requireScope(scope);
      const bounds = periodBounds(deps.clock.now(), zone);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx<{ total: string; week: string; day: string }[]>`
          select count(*)::text as total,
                 count(*) filter (
                   where s.submitted_at >= ${bounds.weekStart} and s.submitted_at < ${bounds.weekEnd}
                 )::text as week,
                 count(*) filter (
                   where s.submitted_at >= ${bounds.dayStart} and s.submitted_at < ${bounds.dayEnd}
                 )::text as day
          from app.form_submissions s
          where s.org_id = current_setting('app.org_id')::uuid
            and s.community_id = current_setting('app.community_id')::uuid
        `;
        return {
          total: Number(rows[0]?.total ?? "0"),
          thisWeek: Number(rows[0]?.week ?? "0"),
          today: Number(rows[0]?.day ?? "0"),
        };
      });
    },

    async recent(scope, limit) {
      requireScope(scope);
      const size = Math.min(Math.max(Math.trunc(limit), 1), RECENT_MAX);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx<ListDbRow[]>`
          select s.id::text as id, s.reference, s.form_id::text as form_id, f.title as form_title,
                 s.submitted_at, s.is_minor, s.answers, v.definition
          from app.form_submissions s
          join app.forms f
            on f.org_id = s.org_id and f.community_id = s.community_id and f.id = s.form_id
          join app.form_versions v
            on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
          where s.org_id = current_setting('app.org_id')::uuid
            and s.community_id = current_setting('app.community_id')::uuid
          order by s.submitted_at desc, s.id desc
          limit ${size}
        `;
        const session = lazySession(tx);
        const key = rows.some((row) => !row.is_minor) ? await session() : null;
        const out: RecentEnquiry[] = [];
        for (const row of rows) {
          let preview: { label: string; text: string }[] = [];
          if (!row.is_minor && row.answers !== null && key !== null) {
            const confidential = await openAnswers(key, row.id, SEAL_LABELS.answers, row.answers);
            preview = previewAnswers(row.definition, confidential, 2);
          }
          out.push({
            id: row.id,
            reference: row.reference,
            formTitle: row.form_title,
            submittedAt: row.submitted_at,
            isMinor: row.is_minor,
            preview,
          });
        }
        return out;
      });
    },

    async attachment(scope, submissionId, fieldKey) {
      requireScope(scope);
      requireUuid(submissionId);
      requireUuid(fieldKey);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx.unsafe<
          {
            reference: string;
            is_minor: boolean;
            definition: FormDefinition;
            file_id: string | null;
            content_type: string | null;
            file_status: string | null;
          }[]
        >(ATTACHMENT_LOOKUP_SQL, [submissionId, fieldKey]);
        const row = rows[0];
        if (row === undefined) {
          return { kind: "none" };
        }
        // A child's submission is named as such whatever the field, so the route can refuse it apart
        // from an unknown id (only a child's refusal is audited).
        if (row.is_minor) {
          return { kind: "child" };
        }
        const fields = answerableFields(row.definition);
        const index = fields.findIndex((field) => field.key === fieldKey);
        const field = fields[index];
        if (field === undefined || field.type !== "file") {
          return { kind: "none" };
        }
        // The restricted flag comes from the form definition, so it is known with or without a file.
        const restricted = classOf(field) === "restricted";
        if (row.file_id === null || row.content_type === null || row.file_status === null) {
          return { kind: "unlinked", restricted };
        }
        return {
          kind: "found",
          reference: row.reference,
          fieldNumber: index + 1,
          fileId: row.file_id,
          contentType: row.content_type,
          status: row.file_status,
          restricted,
        };
      });
    },

    async get(scope, submissionId, options = {}) {
      requireScope(scope);
      requireUuid(submissionId);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const rows = await tx<
          {
            id: string;
            reference: string;
            form_id: string;
            form_title: string;
            version_id: string;
            version_number: number;
            definition: FormDefinition;
            submitted_at: Date;
            is_minor: boolean;
            person_id: string | null;
            answers: Uint8Array | null;
            answers_restricted: Uint8Array | null;
          }[]
        >`
          select s.id::text as id, s.reference, s.form_id::text as form_id, f.title as form_title,
                 s.version_id::text as version_id, v.number as version_number, v.definition,
                 s.submitted_at, s.is_minor, s.person_id::text as person_id,
                 s.answers, s.answers_restricted
          from app.form_submissions s
          join app.forms f
            on f.org_id = s.org_id and f.community_id = s.community_id and f.id = s.form_id
          join app.form_versions v
            on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
          where s.org_id = current_setting('app.org_id')::uuid
            and s.community_id = current_setting('app.community_id')::uuid
            and s.id = ${submissionId}::uuid
        `;
        const row = rows[0];
        if (row === undefined) {
          throw new FormsError("not_found");
        }
        const base = {
          id: row.id,
          reference: row.reference,
          formId: row.form_id,
          formTitle: row.form_title,
          versionId: row.version_id,
          versionNumber: row.version_number,
          definition: row.definition,
          submittedAt: row.submitted_at,
          isMinor: row.is_minor,
          personId: row.person_id,
        };
        if (row.is_minor || row.answers === null) {
          const withheld: EnquiryRecord = { ...base, confidential: {}, restricted: {} };
          await options.onCommitting?.(tx, withheld);
          return withheld;
        }
        const key = await deps.sealer.openExisting(tx);
        if (key === null) {
          throw new FormsError("unavailable");
        }
        const confidential = await openAnswers(key, row.id, SEAL_LABELS.answers, row.answers);
        const restricted =
          options.includeRestricted === true && row.answers_restricted !== null
            ? await openAnswers(key, row.id, SEAL_LABELS.restricted, row.answers_restricted)
            : {};
        const record: EnquiryRecord = { ...base, confidential, restricted };
        await options.onCommitting?.(tx, record);
        return record;
      });
    },

    async export(scope, filters = {}, hooks = {}) {
      requireScope(scope);
      const parsed = searchOf(filters);
      return withAppTransaction(deps.sql, scope, async (tx) => {
        const session = lazySession(tx);
        const indexes = await searchIndexes(session, parsed);
        const where = filterFragment(tx, filters, indexes, parsed);
        const left = await tx<{ n: string }[]>`
          select count(*)::text as n from app.form_submissions s where ${where} and s.is_minor = true
        `;
        const rows = await tx<ListDbRow[]>`
          select s.id::text as id, s.reference, s.form_id::text as form_id, f.title as form_title,
                 s.submitted_at, s.is_minor, s.answers, v.definition
          from app.form_submissions s
          join app.forms f
            on f.org_id = s.org_id and f.community_id = s.community_id and f.id = s.form_id
          join app.form_versions v
            on v.org_id = s.org_id and v.community_id = s.community_id and v.id = s.version_id
          where ${where} and s.is_minor = false
          order by s.submitted_at desc, s.id desc
          limit ${EXPORT_MAX_ROWS + 1}
        `;
        const kept = rows.slice(0, EXPORT_MAX_ROWS);
        const key = kept.length > 0 ? await session() : null;
        const out: ExportRow[] = [];
        for (const row of kept) {
          if (row.answers === null || key === null) {
            continue;
          }
          out.push({
            id: row.id,
            reference: row.reference,
            formTitle: row.form_title,
            submittedAt: row.submitted_at,
            definition: row.definition,
            // A hidden field's answer is left out of the export (CSV cell and contact cells alike).
            confidential: shownAnswers(
              row.definition,
              await openAnswers(key, row.id, SEAL_LABELS.answers, row.answers),
            ),
          });
        }
        let versions: FormDefinition[] = [];
        if (filters.formId !== undefined) {
          const found = await tx<{ definition: FormDefinition }[]>`
            select v.definition from app.form_versions v
            where v.org_id = current_setting('app.org_id')::uuid
              and v.community_id = current_setting('app.community_id')::uuid
              and v.form_id = ${requireUuid(filters.formId)}::uuid
              and v.state in ('published', 'retired')
            order by v.number asc
          `;
          versions = found.map((row) => row.definition);
        }
        const result: EnquiryExport = {
          rows: out,
          truncated: rows.length > EXPORT_MAX_ROWS,
          leftOut: Number(left[0]?.n ?? "0"),
          versions,
        };
        await hooks.onCommitting?.(tx, result);
        return result;
      });
    },
  };
}
