import {
  certificationsAttachResponse,
  certificationsDeleteResponse,
  certificationsListResponse,
  certificationsReadResponse,
  certificationsStatusResponse,
  type CertificationChildField,
  type CertificationStatus,
  type CertificationsListResponse,
  type CertificationsReadResponse,
} from "@community-hub/contracts/certifications";

import { post, postNoStore } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";

export type { Failure, IsCurrent, Outcome };

export type CertificationRow = CertificationsListResponse["rows"][number];
export type CertificationsList = CertificationsListResponse;
export type CertificationDetails = CertificationsReadResponse;
export type { CertificationChildField, CertificationStatus };

export const CERTIFICATE_PDF_PURPOSE = "certificate_pdf";
export const CERTIFICATE_PDF_MAX_BYTES = 10_485_760;
export const LIST_LIMIT = 500;

export const STATUS_LABELS: Readonly<Record<CertificationStatus, string>> = {
  PENDING: "Pending",
  PROCESSING: "In Progress",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  REJECTED: "Rejected",
};

export const CERTIFICATION_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  forbidden: "You do not have permission to do that.",
  gone: "This request no longer exists.",
  needsPdf: "Upload the certificate before marking the request Completed.",
  fileInUse:
    "This PDF is already attached to another request. Upload the file again for this request.",
} as const;

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return CERTIFICATION_MESSAGES.offline;
  }
  if (outcome.status === 403) {
    return CERTIFICATION_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return CERTIFICATION_MESSAGES.gone;
  }
  if (outcome.status === 409 && outcome.error === "needs_pdf") {
    return CERTIFICATION_MESSAGES.needsPdf;
  }
  if (outcome.status === 409 && outcome.error === "file_in_use") {
    return CERTIFICATION_MESSAGES.fileInUse;
  }
  return fallback;
}

type Accept<T> = (value: unknown) => T | null;

function accepting<T>(schema: {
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
async function call<T>(
  path: string,
  body: object,
  accept: Accept<T>,
  isCurrent: IsCurrent,
): Promise<Outcome<T>> {
  const response = await post(`/v1/certifications/${path}`, body);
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

export const listCertifications = (
  communitySlug: string,
  status: CertificationStatus | "",
  isCurrent: IsCurrent,
) =>
  call(
    "list",
    { communitySlug, ...(status !== "" ? { status } : {}) },
    accepting(certificationsListResponse),
    isCurrent,
  );

export const readCertification = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("read", { communitySlug, id }, accepting(certificationsReadResponse), isCurrent);

export const setCertificationStatus = (
  communitySlug: string,
  id: string,
  status: CertificationStatus,
  estimatedDays: number,
  isCurrent: IsCurrent,
) =>
  call(
    "status",
    { communitySlug, id, status, estimatedDays },
    accepting(certificationsStatusResponse),
    isCurrent,
  );

export const attachCertificate = (
  communitySlug: string,
  id: string,
  fileId: string,
  isCurrent: IsCurrent,
) =>
  call("attach", { communitySlug, id, fileId }, accepting(certificationsAttachResponse), isCurrent);

export const deleteCertification = (communitySlug: string, id: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, id }, accepting(certificationsDeleteResponse), isCurrent);

/** The certificate's link. A POST nothing may store; the caller opens it once and drops it. */
export function openCertificate(
  communitySlug: string,
  id: string,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/certifications/open", { communitySlug, id });
}

/** One field of a child's request. The answer lives in component state only. */
export function viewCertificationField(
  communitySlug: string,
  id: string,
  field: CertificationChildField,
): Promise<Response | "unavailable"> {
  return postNoStore("/v1/certifications/child-field/view", { communitySlug, id, field });
}

/** "8 Mar 2026, 11:30 am" in the community's zone (the browser's when none is saved). */
export function formatRequested(value: string, zone: string | null): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const timeZone = zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const day = new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone,
  }).format(date);
  const time = new Intl.DateTimeFormat("en-AU", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone,
  }).format(date);
  return `${day}, ${time.replace(/[\u00a0\u202f]/g, " ").toLowerCase()}`;
}

/** The browser-side search: reference, requester name, requester email and an adult's type. */
export function matchesSearch(row: CertificationRow, term: string): boolean {
  const needle = term.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  const hay = [
    row.referenceNo,
    row.requester.name ?? "",
    row.requester.email ?? "",
    // A child's document type is never loaded, so it can never match.
    row.isChild ? "" : (row.documentType ?? ""),
  ];
  return hay.some((text) => text.toLowerCase().includes(needle));
}
