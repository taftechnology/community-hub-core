import type { OpsSupportRequestRow } from "@community-hub/contracts/ops-support";

import { errorCode, issuedCode } from "./operator-form.js";
import {
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  SUPPORT_NOT_FOUND_MESSAGE,
  SUPPORT_NOT_OPENED_MESSAGE,
  SUPPORT_PASSKEY_FAILED_MESSAGE,
  SUPPORT_REQUEST_CLOSED_MESSAGE,
} from "./messages.js";
import type { PasskeyStep } from "./passkey-step.js";
import type { SessionResult } from "./session.js";

// The support request routes of the operations app. Every one is a POST with ids in the body: no id,
// reference or text is ever put in a path or a query string.
export const SUPPORT_PATHS = {
  list: "/v1/ops/support/requests/list",
  find: "/v1/ops/support/requests/find",
  options: "/v1/ops/support/requests/options",
  open: "/v1/ops/support/requests/open",
  answer: "/v1/ops/support/requests/answer",
  close: "/v1/ops/support/requests/close",
  removeText: "/v1/ops/support/requests/remove-text",
} as const;

export function supportRequestPath(row: Pick<OpsSupportRequestRow, "orgId" | "id">): string {
  return `/support/${row.orgId}/${row.id}`;
}

// What a request row says about where it is. The name is null where none is set; the slug then
// stands in for it, and a dash stands in when there is neither.
export function nameOrSlug(name: string | null, slug: string | null): string {
  return name ?? slug ?? "—";
}

const SHORT_DATE = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Australia/Sydney",
});

const DATE_TIME = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Australia/Sydney",
});

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : SHORT_DATE.format(date);
}

export function formatDateTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : DATE_TIME.format(date).replace(/\s/g, " ");
}

// The characters of a message as the server counts them: code points of the trimmed text, with
// "\r\n" as one.
export function messageLength(value: string): number {
  return Array.from(value.replace(/\r\n/g, "\n").trim()).length;
}

// The words for a passkey step that did not give an assertion. `ended` is handled by the caller.
export function passkeyStepMessage(step: Exclude<PasskeyStep, { kind: "ok" } | { kind: "ended" }>) {
  if (step.kind === "forbidden") {
    return FORBIDDEN_MESSAGE;
  }
  if (step.kind === "passkey") {
    return SUPPORT_PASSKEY_FAILED_MESSAGE;
  }
  return GENERIC_ERROR_MESSAGE;
}

// The words for an answer that was not a success. `ended` is handled by the caller.
export function supportErrorMessage(res: Exclude<SessionResult, { kind: "ended" }>): string {
  if (res.kind !== "response") {
    return GENERIC_ERROR_MESSAGE;
  }
  if (res.status === 403) {
    if (issuedCode(res.body) === "not_opened") {
      return SUPPORT_NOT_OPENED_MESSAGE;
    }
    return errorCode(res.body) === "fresh_required"
      ? SUPPORT_PASSKEY_FAILED_MESSAGE
      : FORBIDDEN_MESSAGE;
  }
  if (res.status === 404) {
    return SUPPORT_NOT_FOUND_MESSAGE;
  }
  if (res.status === 409 && issuedCode(res.body) === "request_closed") {
    return SUPPORT_REQUEST_CLOSED_MESSAGE;
  }
  return GENERIC_ERROR_MESSAGE;
}
