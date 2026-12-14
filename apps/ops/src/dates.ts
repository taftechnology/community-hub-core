// How the ops console prints a date: Australian English in Sydney time, so every operator sees the
// same text for the same instant, whatever their browser's language or time zone.

const ZONE = "Australia/Sydney";

const DATE = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: ZONE,
});

const DATE_TIME = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
  timeZone: ZONE,
});

const DATE_TIME_SECONDS = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
  timeZone: ZONE,
});

// Some browsers put U+202F before "am"; one plain space everywhere.
export function plain(text: string): string {
  return text.replace(/\s/g, " ");
}

function print(format: Intl.DateTimeFormat, iso: string, fallback: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? fallback : plain(format.format(date));
}

/** "13 Dec 2026". An unreadable value gives `fallback`. */
export function formatDate(iso: string, fallback = ""): string {
  return print(DATE, iso, fallback);
}

/** "13 Dec 2026, 11:41 am". An unreadable value gives `fallback`. */
export function formatDateTime(iso: string, fallback = ""): string {
  return print(DATE_TIME, iso, fallback);
}

/** "13 Dec 2026, 11:41:01 am". An unreadable value gives `fallback`. */
export function formatDateTimeSeconds(iso: string, fallback = ""): string {
  return print(DATE_TIME_SECONDS, iso, fallback);
}
