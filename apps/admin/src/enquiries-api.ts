import type {
  EnquiriesAttachmentOpenResponse,
  EnquiriesChildAttachmentOpenResponse,
  EnquiriesGetResponse,
  EnquiriesListResponse,
  EnquiriesSummaryResponse,
  EnquiryViewItemJson,
} from "@community-hub/contracts/forms";

import { post, postNoStore } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";

export type { Failure, IsCurrent, Outcome };

export type EnquiryRow = EnquiriesListResponse["rows"][number];
/** The list as the screen reads it: an answer without a time zone is read as none saved. */
export type EnquiriesList = Omit<EnquiriesListResponse, "timeZone"> & {
  readonly timeZone?: string | null;
};
export type EnquiriesSummary = EnquiriesSummaryResponse;
export type EnquiryDetail = EnquiriesGetResponse;
export type EnquiryViewItem = EnquiryViewItemJson;

export const ENQUIRY_SEARCH_MAX = 100;
export const ENQUIRY_EXPORT_LIMIT = 5_000;

/** Words every Enquiries screen shows for the answers every call can come back with. */
export const ENQUIRY_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  forbidden: "You do not have permission to do that.",
  gone: "This enquiry no longer exists.",
} as const;

/** The filters the list and the export take. An empty string means "no filter". */
export interface EnquiryFilters {
  readonly formId: string;
  readonly from: string;
  readonly to: string;
  readonly search: string;
}

export const NO_FILTERS: EnquiryFilters = { formId: "", from: "", to: "", search: "" };

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return ENQUIRY_MESSAGES.offline;
  }
  if (outcome.status === 403) {
    return ENQUIRY_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return ENQUIRY_MESSAGES.gone;
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isRow(value: unknown): value is EnquiryRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.reference === "string" &&
    typeof value.formId === "string" &&
    typeof value.formTitle === "string" &&
    typeof value.submittedAt === "string" &&
    typeof value.isMinor === "boolean" &&
    isNullableString(value.name) &&
    isNullableString(value.email) &&
    isNullableString(value.phone)
  );
}

function isList(value: unknown): value is EnquiriesList {
  return (
    isRecord(value) &&
    Array.isArray(value.rows) &&
    value.rows.every(isRow) &&
    isCount(value.total) &&
    isNullableString(value.nextCursor) &&
    (value.timeZone === undefined || isNullableString(value.timeZone))
  );
}

function isSummary(value: unknown): value is EnquiriesSummary {
  return isRecord(value) && isCount(value.total) && isCount(value.thisWeek) && isCount(value.today);
}

function isItem(value: unknown): value is EnquiryViewItem {
  if (!isRecord(value) || typeof value.key !== "string") {
    return false;
  }
  if (value.kind === "heading") {
    return typeof value.text === "string";
  }
  if (value.kind === "group") {
    return (
      typeof value.label === "string" && Array.isArray(value.items) && value.items.every(isItem)
    );
  }
  return (
    value.kind === "answer" &&
    typeof value.type === "string" &&
    typeof value.label === "string" &&
    (value.state === "answered" ||
      value.state === "empty" ||
      value.state === "restricted" ||
      value.state === "not_asked") &&
    (value.text === undefined || typeof value.text === "string")
  );
}

function isDetail(value: unknown): value is EnquiryDetail {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.reference !== "string" ||
    typeof value.formTitle !== "string" ||
    typeof value.versionNumber !== "number" ||
    typeof value.submittedAt !== "string" ||
    typeof value.isMinor !== "boolean" ||
    !isNullableString(value.personId) ||
    !isRecord(value.view)
  ) {
    return false;
  }
  const view = value.view;
  if (view.kind === "adult") {
    return Array.isArray(view.items) && view.items.every(isItem);
  }
  return (
    view.kind === "child" &&
    Array.isArray(view.fields) &&
    view.fields.every(
      (field) =>
        isRecord(field) && typeof field.key === "string" && typeof field.label === "string",
    )
  );
}

function isDeleted(value: unknown): value is { deleted: true } {
  return isRecord(value) && value.deleted === true;
}

function errorCode(parsed: unknown): string | null {
  return isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
}

/**
 * One call. The generation is asked twice, after the request and again after the body is read, so
 * a response that was overtaken is dropped before and after `response.json()`. A non-200 answer is
 * always a failure, whatever its body says.
 */
async function call<T>(
  path: string,
  body: object,
  accept: (value: unknown) => value is T,
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  const response = await post(`/v1/enquiries/${path}`, body);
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
  if (!accept(parsed)) {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  return { kind: "ok", data: parsed };
}

/** The filters as the service takes them: only what is set, in the body and never the address. */
function filterBody(filters: EnquiryFilters) {
  return {
    ...(filters.formId !== "" ? { formId: filters.formId } : {}),
    ...(filters.from !== "" ? { from: filters.from } : {}),
    ...(filters.to !== "" ? { to: filters.to } : {}),
    ...(filters.search !== "" ? { search: filters.search.slice(0, ENQUIRY_SEARCH_MAX) } : {}),
  };
}

export const listEnquiries = (
  communitySlug: string,
  filters: EnquiryFilters,
  cursor: string | null,
  isCurrent: IsCurrent,
) =>
  call(
    "list",
    { communitySlug, ...filterBody(filters), ...(cursor !== null ? { cursor } : {}) },
    isList,
    isCurrent,
  );

export const summariseEnquiries = (communitySlug: string, isCurrent: IsCurrent) =>
  call("summary", { communitySlug }, isSummary, isCurrent);

export const getEnquiry = (communitySlug: string, submissionId: string, isCurrent: IsCurrent) =>
  call("get", { communitySlug, submissionId }, isDetail, isCurrent);

export const deleteEnquiry = (communitySlug: string, submissionId: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, submissionId }, isDeleted, isCurrent);

export interface ExportedFile {
  readonly csv: string;
  /** How many child submissions the file leaves out. */
  readonly leftOut: number;
  /** True when the file stops at the row limit. */
  readonly truncated: boolean;
}

export async function exportEnquiries(
  communitySlug: string,
  filters: EnquiryFilters,
  isCurrent: IsCurrent,
): Promise<Outcome<ExportedFile>> {
  const response = await post("/v1/enquiries/export", { communitySlug, ...filterBody(filters) });
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  if (response.status !== 200) {
    return { kind: "failed", status: response.status, error: null };
  }
  let csv: string;
  try {
    csv = await response.text();
  } catch {
    return { kind: "failed", status: 200, error: "unexpected_response" };
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  const leftOut = Number(response.headers.get("x-enquiries-left-out") ?? "0");
  return {
    kind: "ok",
    data: {
      csv,
      leftOut: Number.isInteger(leftOut) && leftOut > 0 ? leftOut : 0,
      truncated: response.headers.get("x-enquiries-truncated") === "1",
    },
  };
}

/**
 * One field of a child's submission. The answer is a POST that nothing may store: the caller keeps
 * it in component state for as long as the person looks at it, and nowhere else.
 */
export function viewEnquiryChildField(
  communitySlug: string,
  submissionId: string,
  fieldKey: string,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/enquiries/child-field/view", { communitySlug, submissionId, fieldKey });
}

/**
 * A child's file: one short link (60 seconds, always an attachment). It is a POST nothing may store;
 * the caller opens the link in a new tab and keeps nothing of it.
 */
export function openChildAttachment(
  communitySlug: string,
  submissionId: string,
  fieldKey: string,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/enquiries/child-attachment/open", {
    communitySlug,
    submissionId,
    fieldKey,
  });
}

/** An adult's file: one short link (300 seconds). It is a POST nothing may store. */
export function openAttachment(
  communitySlug: string,
  submissionId: string,
  fieldKey: string,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/enquiries/attachment/open", {
    communitySlug,
    submissionId,
    fieldKey,
  });
}

export function isAttachmentLink(value: unknown): value is EnquiriesAttachmentOpenResponse {
  return (
    isRecord(value) &&
    typeof value.url === "string" &&
    value.url !== "" &&
    (value.disposition === "inline" || value.disposition === "attachment") &&
    value.expires_in === 300
  );
}

export function isChildAttachmentLink(
  value: unknown,
): value is EnquiriesChildAttachmentOpenResponse {
  return (
    isRecord(value) &&
    typeof value.url === "string" &&
    value.url !== "" &&
    value.disposition === "attachment" &&
    value.expires_in === 60
  );
}
