import { isChildSubmission } from "./age.js";
import { FormsError } from "./error.js";
import { answerableFields, classOf, validateAnswer, type FormDefinition } from "./field-types.js";
import { ANSWERS_MAX_BYTES, DEFAULT_TIME_ZONE } from "./limits.js";
import { civilDateIn } from "./periods.js";

/** The typed values a form maps to a contact. Empty for a child's submission. */
export interface MappedValues {
  givenName?: string;
  familyName?: string;
  fullName?: string;
  email?: string;
  phone?: string;
  address?: string;
}

export interface ValidatedSubmission {
  readonly isChild: boolean;
  /** An adult's confidential answers by field key. Empty for a child. */
  readonly confidential: Record<string, unknown>;
  /** An adult's restricted answers by field key. Empty when none was answered, and for a child. */
  readonly restricted: Record<string, unknown>;
  /** Every answer of a child's submission, to be sealed as one object. Null for an adult. */
  readonly childAnswers: Record<string, unknown> | null;
  readonly mapped: MappedValues;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Splits a full name at the first space. Null unless both parts exist. */
export function splitFullName(fullName: string): { first: string; last: string } | null {
  const trimmed = fullName.trim();
  const at = trimmed.indexOf(" ");
  if (at <= 0) {
    return null;
  }
  const last = trimmed.slice(at + 1).trim();
  return last.length === 0 ? null : { first: trimmed.slice(0, at), last };
}

/**
 * Validates `under_18` and `answers` against a published version and decides whether this is a
 * child's submission. Unknown keys, missing required answers, wrong types and values outside the
 * options all fail with `invalid_answers` naming field keys only. The community's day for the age
 * rule is taken from the injected `now`.
 */
export function validateSubmission(
  definition: FormDefinition,
  input: { readonly under18: unknown; readonly answers: unknown },
  now: Date,
  zone: string = DEFAULT_TIME_ZONE,
): ValidatedSubmission {
  const failed: string[] = [];
  if (typeof input.under18 !== "boolean") {
    failed.push("under_18");
  }
  if (!isRecord(input.answers) || byteLength(input.answers) > ANSWERS_MAX_BYTES) {
    throw new FormsError("invalid_answers", failed);
  }
  const answers = input.answers;

  const fields = answerableFields(definition);
  const known = new Set(fields.map((field) => field.key));
  const stray = Object.keys(answers).filter((k) => !known.has(k));

  const cleaned: Record<string, unknown> = {};
  for (const field of fields) {
    const result = validateAnswer(field, answers[field.key]);
    if (result.kind === "invalid") {
      failed.push(field.key);
    } else if (result.kind === "answered") {
      cleaned[field.key] = result.value;
    }
  }
  if (stray.length > 0 || failed.length > 0) {
    throw new FormsError("invalid_answers", [...failed, ...stray]);
  }

  const isChild = isChildSubmission({
    definition,
    under18: input.under18 as boolean,
    answers: cleaned,
    today: civilDateIn(now, zone),
  });

  if (isChild) {
    return { isChild: true, confidential: {}, restricted: {}, childAnswers: cleaned, mapped: {} };
  }

  const confidential: Record<string, unknown> = {};
  const restricted: Record<string, unknown> = {};
  const mapped: MappedValues = {};
  for (const field of fields) {
    if (!(field.key in cleaned)) {
      continue;
    }
    const value = cleaned[field.key];
    if (classOf(field) === "restricted") {
      restricted[field.key] = value;
      continue;
    }
    confidential[field.key] = value;
    if (field.type === "name") {
      const name = value as { first: string; last: string };
      mapped.givenName = name.first;
      mapped.familyName = name.last;
    } else if (field.mapping === "full_name") {
      mapped.fullName = value as string;
    } else if (field.mapping === "email") {
      mapped.email = value as string;
    } else if (field.mapping === "phone") {
      mapped.phone = value as string;
    } else if (field.mapping === "address") {
      mapped.address = value as string;
    }
  }
  return { isChild: false, confidential, restricted, childAnswers: null, mapped };
}
