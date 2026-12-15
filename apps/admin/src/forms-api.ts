import { post } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";

export type { Failure, IsCurrent, Outcome };

export const FORM_STATUSES = ["draft", "active", "inactive", "archived"] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];

export const FORM_STATUS_LABELS: Readonly<Record<FormStatus, string>> = {
  draft: "Draft",
  active: "Active",
  inactive: "Inactive",
  archived: "Archived",
};

export const FORM_SEARCH_MAX = 100;

/** Words every Forms screen shows for the answers every call can come back with. */
export const FORM_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  stale: "This form was changed by someone else. Reload to see the latest.",
  forbidden: "You do not have permission to do that.",
  gone: "This form no longer exists.",
} as const;

export interface FormRow {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly status: FormStatus;
  readonly rowVersion: number;
  readonly updatedAt: string;
  readonly submissionCount: number;
}

export interface FormsStats {
  readonly total: number;
  readonly active: number;
  readonly inactiveAndDraft: number;
  readonly totalSubmissions: number;
}

export interface FormsList {
  readonly forms: readonly FormRow[];
  readonly stats: FormsStats;
}

export type StatusAction = "activate" | "deactivate" | "archive" | "restore";

/** The filters the list takes. An empty string means "no filter". */
export interface FormFilters {
  readonly search: string;
  readonly status: string;
}

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return FORM_MESSAGES.offline;
  }
  if (outcome.status === 409 && outcome.error === "stale") {
    return FORM_MESSAGES.stale;
  }
  if (outcome.status === 403) {
    return FORM_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return FORM_MESSAGES.gone;
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isRow(value: unknown): value is FormRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.slug === "string" &&
    typeof value.title === "string" &&
    typeof value.status === "string" &&
    (FORM_STATUSES as readonly string[]).includes(value.status) &&
    typeof value.rowVersion === "number" &&
    typeof value.updatedAt === "string" &&
    isCount(value.submissionCount)
  );
}

function isList(value: unknown): value is FormsList {
  if (!isRecord(value) || !Array.isArray(value.forms) || !value.forms.every(isRow)) {
    return false;
  }
  const stats = value.stats;
  return (
    isRecord(stats) &&
    isCount(stats.total) &&
    isCount(stats.active) &&
    isCount(stats.inactiveAndDraft) &&
    isCount(stats.totalSubmissions)
  );
}

function isForm(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string";
}

function isDeleted(value: unknown): value is { submissionsDeleted: number } {
  return isRecord(value) && isCount(value.submissionsDeleted);
}

function isInstalled(value: unknown): value is { created: string[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.created) &&
    value.created.every((item) => typeof item === "string")
  );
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
  const response = await post(`/v1/forms/${path}`, body);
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

export const listForms = (communitySlug: string, filters: FormFilters, isCurrent: IsCurrent) =>
  call(
    "list",
    {
      communitySlug,
      ...(filters.search !== "" ? { search: filters.search.slice(0, FORM_SEARCH_MAX) } : {}),
      ...(filters.status !== "" ? { status: filters.status } : {}),
    },
    isList,
    isCurrent,
  );

export const setFormStatus = (
  communitySlug: string,
  row: FormRow,
  action: StatusAction,
  isCurrent: IsCurrent,
) =>
  call(
    "set-status",
    { communitySlug, formId: row.id, action, expectedRowVersion: row.rowVersion },
    isForm,
    isCurrent,
  );

export const duplicateForm = (communitySlug: string, formId: string, isCurrent: IsCurrent) =>
  call("duplicate", { communitySlug, formId }, isForm, isCurrent);

export const deleteForm = (communitySlug: string, formId: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, formId }, isDeleted, isCurrent);

export const installReadyMade = (communitySlug: string, isCurrent: IsCurrent) =>
  call("install-ready-made", { communitySlug }, isInstalled, isCurrent);
