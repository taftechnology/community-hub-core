import type { FormDefinition, FormField, RepeaterColumn } from "./field-types.js";

/** An instant handed to the code under test. Nothing compares it with the real clock. */
export const NOW = new Date("2026-12-15T09:00:00Z");
/** The community's day for NOW in Australia/Sydney (20:00 local). */
export const TODAY = "2026-12-15";

export function key(n: number): string {
  return `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
}

export function field(
  type: FormField["type"],
  n: number,
  over: Partial<FormField> = {},
): FormField {
  return { key: key(n), type, label: `Question ${n}`, ...over } as FormField;
}

export function column(
  type: RepeaterColumn["type"],
  n: number,
  over: Partial<RepeaterColumn> = {},
): RepeaterColumn {
  return { key: key(n), type, label: `Column ${n}`, ...over } as RepeaterColumn;
}

export function definition(fields: FormField[], confirmationMessage?: string): FormDefinition {
  return {
    fields,
    confirmationMessage: confirmationMessage ?? "Thank you. We have received your message.",
  };
}

/** The sentinel set: one synthetic value of every personal kind. */
export const SENTINELS = {
  first: "SentinelAlpha",
  last: "SentinelBeta",
  email: "sentinel.one@example.org",
  phone: "0491 570 101",
  address: "1 Sentinel Gamma Street",
  text: "SentinelDelta free text line",
} as const;

/** Date helpers built from an injected day, never from the real clock. */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const next = new Date(Date.UTC(y, m - 1, d + days));
  return next.toISOString().slice(0, 10);
}

export function yearsBefore(day: string, years: number, extraDays = 0): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(y - years, m - 1, d));
  return addDays(shifted.toISOString().slice(0, 10), extraDays);
}
