import { FormsError } from "./error.js";
import { isRealDate, type FormDefinition, type FormField } from "./field-types.js";
import { ADULT_AGE } from "./limits.js";

function parts(day: string): [number, number, number] {
  if (!isRealDate(day)) {
    throw new FormsError("invalid_input");
  }
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return [y, m, d];
}

/**
 * Whole years completed on `today` by someone born on `dateOfBirth`. Both are `YYYY-MM-DD` days;
 * `today` is handed in (the community's day), never read from a clock. A 29 February birthday is
 * reached on 1 March in a common year.
 */
export function ageOn(dateOfBirth: string, today: string): number {
  const [by, bm, bd] = parts(dateOfBirth);
  const [ty, tm, td] = parts(today);
  let years = ty - by;
  if (tm < bm || (tm === bm && td < bd)) {
    years -= 1;
  }
  return years;
}

export interface DateOfBirthValue {
  /** The field key; for a repeater cell, the repeater's key. */
  readonly key: string;
  readonly value: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function topLevelAnswerable(definition: FormDefinition): FormField[] {
  const out: FormField[] = [];
  for (const item of definition.fields) {
    if (item.type === "section") {
      out.push(...(item.fields ?? []));
    } else {
      out.push(item);
    }
  }
  return out;
}

/**
 * Every `date_of_birth` value in an answer set: each date field of that kind, and the cell of every
 * `date_of_birth` column in every row of every repeater. An `other` date is never listed.
 */
export function dateOfBirthValues(
  definition: FormDefinition,
  answers: Record<string, unknown>,
): DateOfBirthValue[] {
  const out: DateOfBirthValue[] = [];
  for (const field of topLevelAnswerable(definition)) {
    if (
      field.type === "date" &&
      field.dateKind === "date_of_birth" &&
      answers[field.key] !== undefined
    ) {
      out.push({ key: field.key, value: answers[field.key] });
    }
    if (field.type === "repeater" && Array.isArray(answers[field.key])) {
      for (const row of answers[field.key] as unknown[]) {
        if (!isRecord(row)) {
          continue;
        }
        for (const column of field.columns ?? []) {
          if (
            column.type === "date" &&
            column.dateKind === "date_of_birth" &&
            row[column.key] !== undefined
          ) {
            out.push({ key: field.key, value: row[column.key] });
          }
        }
      }
    }
  }
  return out;
}

/**
 * Decides whether a submission is a child's: the visitor said so, or any `date_of_birth` value shows
 * someone under 18 on `today`. The flag only moves toward child. A `date_of_birth` that is not a real
 * day, or that falls after `today`, is refused as `invalid_answers` naming its field key. `today` is
 * the community's day, handed in.
 */
export function isChildSubmission(input: {
  readonly definition: FormDefinition;
  readonly under18: boolean;
  readonly answers: Record<string, unknown>;
  readonly today: string;
}): boolean {
  const failed: string[] = [];
  let child = input.under18;
  for (const { key, value } of dateOfBirthValues(input.definition, input.answers)) {
    if (typeof value !== "string" || !isRealDate(value) || value > input.today) {
      failed.push(key);
      continue;
    }
    if (ageOn(value, input.today) < ADULT_AGE) {
      child = true;
    }
  }
  if (failed.length > 0) {
    throw new FormsError("invalid_answers", failed);
  }
  return child;
}
