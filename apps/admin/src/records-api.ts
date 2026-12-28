import {
  MAX_RECORD_DOCUMENTS_AT_ONCE,
  recordsCreateResponse,
  recordsDeleteResponse,
  recordsDocumentsAddResponse,
  recordsDocumentsListResponse,
  recordsDocumentsRemoveResponse,
  recordsListResponse,
  recordsReadResponse,
  recordsUpdateResponse,
  type RecordsDocumentsAddBody,
  type RecordsDocumentsListBody,
  type RecordsDocumentsListResponse,
  type RecordsListResponse,
  type RecordsReadResponse,
  type RecordStatusValue,
  type RecordsCreateBody,
  type RecordsUpdateBody,
} from "@community-hub/contracts/records";

import { post, postNoStore } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";

export { MAX_RECORD_DOCUMENTS_AT_ONCE };
export type { Failure, IsCurrent, Outcome, RecordStatusValue };

export type ParishRecord = RecordsListResponse["records"][number];
export type RecordsList = RecordsListResponse;
export type RecordDocument = RecordsReadResponse["documents"][number];
export type ListedDocument = RecordsDocumentsListResponse["documents"][number];
export type DocumentFilters = Pick<
  RecordsDocumentsListBody,
  "search" | "period" | "day" | "cursor"
>;

export const DOCUMENT_PURPOSE = "record_document";
export const DOCUMENT_MAX_BYTES = 10_485_760;
export const MAX_DOCUMENTS = 20;
export const MAX_TITLE = 255;
export const MAX_FILE_NAME = 255;

export const STATUS_LABELS: Readonly<Record<RecordStatusValue, string>> = {
  upcoming: "Upcoming",
  due: "Due",
  overdue: "Overdue",
  completed: "Completed",
  renewed: "Renewed",
};

export const STATUS_TONES = {
  upcoming: "info",
  due: "warning",
  overdue: "danger",
  completed: "success",
  renewed: "neutral",
} as const;

export const MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  invalid: "Check what you entered and try again.",
  readOnly: "Read-only until billing is settled.",
  forbidden: "You do not have permission to do that.",
  gone: "This record no longer exists.",
  documentGone: "This document no longer exists.",
  conflict: "Someone else changed this record.",
  recordLimit:
    "Your community has 500 records, which is the most it can hold. Delete one you no longer need.",
  documentLimit: "A record holds up to 20 documents. Remove one to add another.",
  fileInUse: "One of these files is already on a record. Choose the files again.",
  notReady: "The upload did not finish. Choose the files again.",
  suspended: "This community is suspended, so nothing was changed.",
} as const;

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(
  outcome: Failure,
  fallback: string,
  words: { readonly gone?: string; readonly limit?: string } = {},
): string {
  if (outcome.kind === "unavailable") {
    return MESSAGES.offline;
  }
  switch (outcome.status) {
    case 400:
      return MESSAGES.invalid;
    case 402:
      return MESSAGES.readOnly;
    case 403:
      return MESSAGES.forbidden;
    case 404:
      return words.gone ?? MESSAGES.gone;
    case 409:
      if (outcome.error === "conflict") {
        return MESSAGES.conflict;
      }
      if (outcome.error === "limit_reached") {
        return words.limit ?? fallback;
      }
      return outcome.error === "file_in_use" ? MESSAGES.fileInUse : MESSAGES.notReady;
    case 423:
      return MESSAGES.suspended;
    default:
      return fallback;
  }
}

type Accept<T> = (value: unknown) => T | null;

export function accepting<T>(schema: {
  safeParse(data: unknown): { success: true; data: T } | { success: false };
}): Accept<T> {
  return (value) => {
    const parsed = schema.safeParse(value);
    return parsed.success ? parsed.data : null;
  };
}

function errorCode(parsed: unknown): string | null {
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const code = (parsed as Record<string, unknown>).code;
  return typeof code === "string" ? code : null;
}

/** One call. A response that was overtaken is dropped before and after the body is read. */
export async function send<T>(
  path: string,
  body: object,
  accept: Accept<T>,
  isCurrent: IsCurrent,
  by: typeof post = post,
): Promise<Outcome<T>> {
  const response = await by(path, body as Record<string, unknown>);
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response.status !== 200) {
    return { kind: "failed", status: response.status, error: errorCode(parsed) };
  }
  const data = accept(parsed);
  if (data === null) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data };
}

const call = <T>(
  path: string,
  body: object,
  accept: Accept<T>,
  isCurrent: IsCurrent,
  by?: typeof post,
) => send(`/v1/records/${path}`, body, accept, isCurrent, by);

export const listRecords = (communitySlug: string, isCurrent: IsCurrent) =>
  call("list", { communitySlug }, accepting(recordsListResponse), isCurrent);

export const readRecord = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("read", { communitySlug, id }, accepting(recordsReadResponse), isCurrent);

export const createRecord = (body: RecordsCreateBody, isCurrent: IsCurrent) =>
  call("create", body, accepting(recordsCreateResponse), isCurrent);

export const updateRecord = (body: RecordsUpdateBody, isCurrent: IsCurrent) =>
  call("update", body, accepting(recordsUpdateResponse), isCurrent);

export const deleteRecord = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, id }, accepting(recordsDeleteResponse), isCurrent);

export const listDocuments = (
  communitySlug: string,
  filters: DocumentFilters,
  isCurrent: IsCurrent,
) =>
  call(
    "documents/list",
    { communitySlug, ...filters },
    accepting(recordsDocumentsListResponse),
    isCurrent,
  );

export const addDocuments = (body: RecordsDocumentsAddBody, isCurrent: IsCurrent) =>
  call("documents/add", body, accepting(recordsDocumentsAddResponse), isCurrent);

export const removeDocument = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call(
    "documents/remove",
    { communitySlug, id },
    accepting(recordsDocumentsRemoveResponse),
    isCurrent,
  );

/** A document's link. A POST nothing may store; the caller opens it once and drops it. */
export const openDocument = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call(
    "documents/open",
    { communitySlug, id },
    (value) => {
      const url = (value as { url?: unknown } | null)?.url;
      return typeof url === "string" ? { url } : null;
    },
    isCurrent,
    postNoStore,
  );

/** Calendar day `YYYY-MM-DD` of an instant in a zone: the community's day, not the browser's. */
export function dayIn(instant: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-AU", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function addDays(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export const DATE_FILTERS = [
  { value: "past30", label: "Past 30 Days", from: -30, to: 0 },
  { value: "next30", label: "Next 30 Days", from: 0, to: 30 },
  { value: "past90", label: "Past 90 Days", from: -90, to: 0 },
  { value: "next90", label: "Next 90 Days", from: 0, to: 90 },
] as const;
export type DateFilter = (typeof DATE_FILTERS)[number]["value"] | "";

export function matchesDateFilter(dueDate: string, filter: DateFilter, today: string): boolean {
  const range = DATE_FILTERS.find((entry) => entry.value === filter);
  return (
    range === undefined ||
    (dueDate >= addDays(today, range.from) && dueDate <= addDays(today, range.to))
  );
}

const DAY_FORMAT = { day: "numeric", month: "short", year: "numeric" } as const;

/** "4 Mar 2027" from a calendar date, which has no zone of its own. */
export function formatDueDate(day: string): string {
  return new Intl.DateTimeFormat("en-AU", { ...DAY_FORMAT, timeZone: "UTC" }).format(
    new Date(`${day}T00:00:00Z`),
  );
}

export function formatAdded(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-AU", { ...DAY_FORMAT, timeZone }).format(new Date(instant));
}

export const daysText = (days: number) => (days === 1 ? "1 day" : `${String(days)} days`);

const TYPE_LABELS: Readonly<Record<string, string>> = {
  "application/pdf": "PDF",
  "application/msword": "Word",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word",
  "application/vnd.ms-excel": "Excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "Excel",
  "text/plain": "Plain text",
  "image/jpeg": "JPEG image",
  "image/png": "PNG image",
};

export const typeText = (contentType: string) => TYPE_LABELS[contentType] ?? "File";

export function sizeText(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  return bytes < 1_048_576
    ? `${String(Math.round(bytes / 1024))} KB`
    : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export const FILE_REASONS = {
  type: "Only PDF, Word, Excel, plain text, JPEG and PNG files can be added.",
  size: "The file is larger than 10 MB.",
  empty: "The file is empty.",
  name: "The file name is longer than 255 characters.",
} as const;

/** Checked in the browser first, so a wrong file never reaches the API. The server checks again. */
export function refusalOf(file: File): string | null {
  if (!(file.type in TYPE_LABELS)) {
    return FILE_REASONS.type;
  }
  if (file.size <= 0) {
    return FILE_REASONS.empty;
  }
  if (file.size > DOCUMENT_MAX_BYTES) {
    return FILE_REASONS.size;
  }
  return [...file.name.replace(/\p{Cc}/gu, "").trim()].length > MAX_FILE_NAME
    ? FILE_REASONS.name
    : null;
}
