import { toCsv } from "@community-hub/kernel/csv";

import { answerText } from "./enquiry-view.js";
import { answerableFields, classOf, type FormDefinition, type FormField } from "./field-types.js";
import { DEFAULT_TIME_ZONE, EXPORT_MAX_ROWS } from "./limits.js";

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `YYYY-MM-DD HH:mm` in the zone. */
function formatSubmitted(instant: Date, zone: string): string {
  let f = formatters.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(zone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(instant)) {
    p[part.type] = part.value;
  }
  return `${p["year"]}-${p["month"]}-${p["day"]} ${p["hour"]}:${p["minute"]}`;
}

export interface CsvResult {
  readonly csv: string;
  /** Rows written. */
  readonly exported: number;
  /** A child's rows left out. */
  readonly leftOut: number;
  /** True when more than the cap would have matched. */
  readonly truncated: boolean;
}

export interface FormCsvRow {
  readonly reference: string;
  readonly submittedAt: Date;
  readonly isMinor: boolean;
  /** The confidential answers only. A restricted answer is never passed in and never read. */
  readonly confidential: Record<string, unknown>;
}

interface Column {
  readonly key: string;
  readonly type: FormField["type"];
  label: string;
  /** For a name field: which half this column holds. */
  readonly part?: "first" | "last";
  field: FormField;
}

/**
 * The columns of a one-form export. Fields are matched across versions by key; the label is the
 * latest version's. A field restricted in any version is left out. Restricted fields are never exported.
 */
function columnsFor(versions: readonly FormDefinition[]): Column[] {
  const order: string[] = [];
  const latest = new Map<string, FormField>();
  const withheld = new Set<string>();
  for (const version of versions) {
    for (const field of answerableFields(version)) {
      if (classOf(field) === "restricted") {
        withheld.add(field.key);
      }
      if (!latest.has(field.key)) {
        order.push(field.key);
      }
      latest.set(field.key, field);
    }
  }
  const columns: Column[] = [];
  for (const key of order) {
    const field = latest.get(key)!;
    if (withheld.has(key)) {
      continue;
    }
    if (field.type === "name") {
      columns.push({ key, type: "name", label: `${field.label} (First)`, part: "first", field });
      columns.push({ key, type: "name", label: `${field.label} (Last)`, part: "last", field });
    } else {
      columns.push({ key, type: field.type, label: field.label, field });
    }
  }
  return columns;
}

export function formCsvHeader(versions: readonly FormDefinition[]): string[] {
  return ["Reference", "Submitted", ...columnsFor(versions).map((c) => c.label)];
}

/**
 * The CSV of one form's enquiries, oldest version first in `versions`. Every cell goes through
 * `toCsv` (quoted, formulas neutralised). A child's rows are dropped and counted; a restricted field
 * has no column; at most 5,000 rows are written.
 */
export function formCsv(
  versions: readonly FormDefinition[],
  rows: readonly FormCsvRow[],
  zone: string = DEFAULT_TIME_ZONE,
): CsvResult {
  const columns = columnsFor(versions);
  const adults = rows.filter((row) => !row.isMinor);
  const leftOut = rows.length - adults.length;
  const kept = adults.slice(0, EXPORT_MAX_ROWS);
  const body = kept.map((row) => [
    row.reference,
    formatSubmitted(row.submittedAt, zone),
    ...columns.map((column) => {
      const value = row.confidential[column.key];
      if (value === undefined) {
        return "";
      }
      if (column.part !== undefined) {
        return (value as { first: string; last: string })[column.part];
      }
      return answerText(column.field, value);
    }),
  ]);
  return {
    csv: toCsv([["Reference", "Submitted", ...columns.map((c) => c.label)], ...body]),
    exported: kept.length,
    leftOut,
    truncated: adults.length > EXPORT_MAX_ROWS,
  };
}

export interface AllFormsCsvRow {
  readonly reference: string;
  readonly formTitle: string;
  readonly submittedAt: Date;
  readonly isMinor: boolean;
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

export const ALL_FORMS_CSV_HEADER = [
  "Reference",
  "Form",
  "Submitted",
  "Name",
  "Email",
  "Phone",
] as const;

/** The CSV of every form: Reference, Form, Submitted, Name, Email, Phone. A child's rows are left out. */
export function allFormsCsv(
  rows: readonly AllFormsCsvRow[],
  zone: string = DEFAULT_TIME_ZONE,
): CsvResult {
  const adults = rows.filter((row) => !row.isMinor);
  const kept = adults.slice(0, EXPORT_MAX_ROWS);
  const body = kept.map((row) => [
    row.reference,
    row.formTitle,
    formatSubmitted(row.submittedAt, zone),
    row.name ?? "",
    row.email ?? "",
    row.phone ?? "",
  ]);
  return {
    csv: toCsv([[...ALL_FORMS_CSV_HEADER], ...body]),
    exported: kept.length,
    leftOut: rows.length - adults.length,
    truncated: adults.length > EXPORT_MAX_ROWS,
  };
}
