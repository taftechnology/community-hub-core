// The rules of a parish record (spec 2026-12-27-records). Dates are calendar days written
// `YYYY-MM-DD`; which day it is depends on the community's time zone.

export const RECORD_LIMIT = 500;
export const MAX_TITLE = 255;
export const DEFAULT_NOTIFY_DAYS = 5;
export const MAX_NOTIFY_DAYS = 365;

/** What staff set. Upcoming, due and overdue are worked out from the date and never stored. */
export const RECORD_STATES = ["open", "completed", "renewed"] as const;
export type RecordState = (typeof RECORD_STATES)[number];

export const RECORD_STATUSES = ["upcoming", "due", "overdue", "completed", "renewed"] as const;
export type RecordStatus = (typeof RECORD_STATUSES)[number];

export interface RecordInput {
  readonly title: string;
  readonly dueDate: string;
  readonly notifyBeforeDays: number;
  readonly autoRenewal: boolean;
  readonly state: RecordState;
}

const DATE_RE = /^(19|[2-9]\d)\d\d-\d\d-\d\d$/;

export function isDateOnly(value: unknown): value is string {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    return false;
  }
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

export function addDays(date: string, days: number): string {
  const time = new Date(`${date}T00:00:00Z`);
  time.setUTCDate(time.getUTCDate() + days);
  return time.toISOString().slice(0, 10);
}

function partsIn(now: Date, timeZone: string): Record<string, string> {
  const format = new Intl.DateTimeFormat("en-AU", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  return Object.fromEntries(format.formatToParts(now).map((part) => [part.type, part.value]));
}

export function todayIn(now: Date, timeZone: string): string {
  const parts = partsIn(now, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function hourIn(now: Date, timeZone: string): number {
  return Number(partsIn(now, timeZone).hour);
}

/** The reminder day is the due date less the notify days. */
export function statusOn(
  record: {
    readonly state: RecordState;
    readonly dueDate: string;
    readonly notifyBeforeDays: number;
  },
  today: string,
): RecordStatus {
  if (record.state !== "open") {
    return record.state;
  }
  if (today > record.dueDate) {
    return "overdue";
  }
  return today >= addDays(record.dueDate, -record.notifyBeforeDays) ? "due" : "upcoming";
}

/** A title goes into an email subject, so a control character never stays in it. */
export function cleanText(value: string): string {
  return value.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

/** The fields as they are stored, or null when one of them breaks its rule. */
export function parseRecord(input: {
  readonly title: string;
  readonly dueDate: string;
  readonly notifyBeforeDays?: number | undefined;
  readonly autoRenewal: boolean;
  readonly state?: string | undefined;
}): RecordInput | null {
  const title = cleanText(input.title);
  const length = [...title].length;
  const notifyBeforeDays = input.notifyBeforeDays ?? DEFAULT_NOTIFY_DAYS;
  const state = input.state ?? "open";
  if (
    length < 1 ||
    length > MAX_TITLE ||
    !isDateOnly(input.dueDate) ||
    !Number.isInteger(notifyBeforeDays) ||
    notifyBeforeDays < 0 ||
    notifyBeforeDays > MAX_NOTIFY_DAYS ||
    !(RECORD_STATES as readonly string[]).includes(state)
  ) {
    return null;
  }
  return {
    title,
    dueDate: input.dueDate,
    notifyBeforeDays,
    autoRenewal: input.autoRenewal,
    state: state as RecordState,
  };
}

export const MAX_DOCUMENTS_AT_ONCE = 10;
export const MAX_DOCUMENTS = 20;
export const DOCUMENTS_PAGE = 50;
export const MAX_FILE_NAME = 255;

export const DOCUMENT_PERIODS = ["today", "week", "month", "year"] as const;
export type DocumentPeriod = (typeof DOCUMENT_PERIODS)[number];

/** The first and last day of a period that ends today. A week starts on Monday. */
export function periodRange(period: DocumentPeriod, today: string): { from: string; to: string } {
  const sinceMonday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const from = {
    today,
    week: addDays(today, -sinceMonday),
    month: `${today.slice(0, 7)}-01`,
    year: `${today.slice(0, 4)}-01-01`,
  }[period];
  return { from, to: today };
}

/** The uploader's file name as it is stored, or null when nothing or too much is left of it. */
export function cleanFileName(value: string): string | null {
  const name = value.replace(/\p{Cc}/gu, "").trim();
  const length = [...name].length;
  return length < 1 || length > MAX_FILE_NAME ? null : name;
}
