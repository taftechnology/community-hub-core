import { postNoStore } from "./api";

// Help & Support calls (spec 2026-12-10-help-support). Every call is a POST with a JSON body that
// names the community by slug and carries any request id in the body, never in the address. No
// subject, message or id is ever put in a query string, and no answer is cached.

export const SUPPORT_CATEGORIES = ["question", "problem", "access", "billing", "other"] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

export const SUPPORT_CATEGORY_LABELS: Readonly<Record<SupportCategory, string>> = {
  question: "A question about using Community Hub",
  problem: "Something isn't working",
  access: "Sign-in, users and roles",
  billing: "Billing and plan",
  other: "Something else",
};

export const SUPPORT_SUBJECT_MAX = 150;
export const SUPPORT_MESSAGE_MAX = 5000;

export type SupportStatus = "open" | "answered" | "closed";

export type SupportRequestSummary = {
  id: string;
  reference: string;
  category: SupportCategory;
  // Null once the subject has been removed.
  subject: string | null;
  status: SupportStatus;
  createdAt: string;
  updatedAt: string;
};

// Who removed a piece of text, as the staff member sees it, and when.
export type SupportRemoved = { by: "you" | "support"; at: string };

export type SupportRequestDetail = SupportRequestSummary & {
  closedAt: string | null;
  subjectRemoved: SupportRemoved | null;
};

export type SupportMessage = {
  id: string;
  author: "you" | "support";
  // Null once the text has been removed.
  body: string | null;
  removed: SupportRemoved | null;
  createdAt: string;
};

export type SupportPage = { requests: SupportRequestSummary[]; nextCursor: string | null };

export type SupportThread = { request: SupportRequestDetail; messages: SupportMessage[] };

export type SupportCreated = { id: string; reference: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRequestId(value: string): boolean {
  return UUID.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCategory(value: unknown): value is SupportCategory {
  return SUPPORT_CATEGORIES.some((category) => category === value);
}

function readRemoved(value: unknown): SupportRemoved | null | undefined {
  if (value === null) {
    return null;
  }
  if (
    !isRecord(value) ||
    (value.by !== "you" && value.by !== "support") ||
    typeof value.at !== "string"
  ) {
    return undefined;
  }
  return { by: value.by, at: value.at };
}

function readSummary(value: unknown): SupportRequestSummary | undefined {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.reference !== "string" ||
    !isCategory(value.category) ||
    (typeof value.subject !== "string" && value.subject !== null) ||
    (value.status !== "open" && value.status !== "answered" && value.status !== "closed") ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string"
  ) {
    return undefined;
  }
  return {
    id: value.id,
    reference: value.reference,
    category: value.category,
    subject: value.subject,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export function readSupportPage(body: unknown): SupportPage | undefined {
  if (!isRecord(body) || !Array.isArray(body.requests)) {
    return undefined;
  }
  const requests: SupportRequestSummary[] = [];
  for (const entry of body.requests as unknown[]) {
    const summary = readSummary(entry);
    if (summary === undefined) {
      return undefined;
    }
    requests.push(summary);
  }
  const nextCursor = typeof body.nextCursor === "string" ? body.nextCursor : null;
  return { requests, nextCursor };
}

export function readSupportThread(body: unknown): SupportThread | undefined {
  if (!isRecord(body) || !isRecord(body.request) || !Array.isArray(body.messages)) {
    return undefined;
  }
  const summary = readSummary(body.request);
  if (summary === undefined) {
    return undefined;
  }
  const closedAt = body.request.closedAt;
  if (closedAt !== null && typeof closedAt !== "string") {
    return undefined;
  }
  const subjectRemoved = readRemoved(body.request.subjectRemoved);
  if (subjectRemoved === undefined) {
    return undefined;
  }
  const messages: SupportMessage[] = [];
  for (const entry of body.messages as unknown[]) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      (entry.author !== "you" && entry.author !== "support") ||
      (typeof entry.body !== "string" && entry.body !== null) ||
      typeof entry.createdAt !== "string"
    ) {
      return undefined;
    }
    const removed = readRemoved(entry.removed);
    if (removed === undefined) {
      return undefined;
    }
    messages.push({
      id: entry.id,
      author: entry.author,
      body: entry.body,
      removed,
      createdAt: entry.createdAt,
    });
  }
  return { request: { ...summary, closedAt, subjectRemoved }, messages };
}

export function readSupportCreated(body: unknown): SupportCreated | undefined {
  if (!isRecord(body) || typeof body.id !== "string" || typeof body.reference !== "string") {
    return undefined;
  }
  return { id: body.id, reference: body.reference };
}

// True when a 409 answer carries the one code the service gives for a follow-up on a closed request.
export async function isRequestClosedAnswer(response: Response): Promise<boolean> {
  try {
    const body: unknown = await response.json();
    return isRecord(body) && body.code === "request_closed";
  } catch {
    return false;
  }
}

export async function createSupportRequest(input: {
  communitySlug: string;
  category: SupportCategory;
  subject: string;
  message: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/support/requests/create", {
    communitySlug: input.communitySlug,
    category: input.category,
    subject: input.subject,
    message: input.message,
    confirmedNoPersonalDetails: true,
  });
}

export async function listSupportRequests(input: {
  communitySlug: string;
  cursor?: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/support/requests/list", {
    communitySlug: input.communitySlug,
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
  });
}

export async function getSupportRequest(input: {
  communitySlug: string;
  requestId: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/support/requests/get", {
    communitySlug: input.communitySlug,
    requestId: input.requestId,
  });
}

export async function replySupportRequest(input: {
  communitySlug: string;
  requestId: string;
  message: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/support/requests/reply", {
    communitySlug: input.communitySlug,
    requestId: input.requestId,
    message: input.message,
    confirmedNoPersonalDetails: true,
  });
}

export async function closeSupportRequest(input: {
  communitySlug: string;
  requestId: string;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/support/requests/close", {
    communitySlug: input.communitySlug,
    requestId: input.requestId,
  });
}

// Removes the text of the sender's own subject or one of their own messages. The answer is 204.
export type RemoveTarget = { kind: "subject" } | { kind: "message"; messageId: string };

export async function removeSupportText(input: {
  communitySlug: string;
  requestId: string;
  target: RemoveTarget;
}): Promise<Response | "unavailable"> {
  return postNoStore("/v1/support/requests/remove-text", {
    communitySlug: input.communitySlug,
    requestId: input.requestId,
    target: input.target,
  });
}

// Whole-text checks the screens run before a send, as the service does. Lengths are counted in
// Unicode code points of the trimmed text, with "\r\n" as one character.
function codePoints(value: string): number {
  return Array.from(value).length;
}

export function subjectLength(value: string): number {
  return codePoints(value.trim());
}

export function messageLength(value: string): number {
  return codePoints(value.replace(/\r\n/g, "\n").trim());
}

// The service refuses control characters other than the line break, and a tab is one a person can
// paste in. It is sent as a space, so a paste never turns into a refusal the person cannot see.
export function messageForSend(value: string): string {
  return value.replace(/\t/g, " ");
}

// What a person has typed so far, counted the same way, so the counter and the check agree.
export function typedLength(value: string): number {
  return codePoints(value.replace(/\r\n/g, "\n"));
}

// A date for the list: 5 Jan 2026. A date and time for the thread: Monday 5 January 2026, 9:15 am.
// Both are shown in Sydney time, as the other screens show dates.
const SHORT_DATE = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "Australia/Sydney",
});

const LONG_DATE_TIME = new Intl.DateTimeFormat("en-AU", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: "Australia/Sydney",
});

export function formatShortDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : SHORT_DATE.format(date);
}

export function formatLongDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const parts: Record<string, string> = {};
  for (const part of LONG_DATE_TIME.formatToParts(date)) {
    parts[part.type] = part.value;
  }
  const time = `${parts.hour ?? ""}:${parts.minute ?? ""} ${(parts.dayPeriod ?? "").toLowerCase()}`;
  return `${parts.weekday ?? ""} ${parts.day ?? ""} ${parts.month ?? ""} ${parts.year ?? ""}, ${time}`;
}
