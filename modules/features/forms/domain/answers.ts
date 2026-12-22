import { isChildSubmission } from "./age.js";
import { FormsError } from "./error.js";
import {
  answerableFields,
  classOf,
  validateAnswer,
  type FormDefinition,
  type FormField,
} from "./field-types.js";
import { ANSWERS_MAX_BYTES, DEFAULT_TIME_ZONE } from "./limits.js";
import { civilDateIn } from "./periods.js";
import { visibleKeys } from "./visibility.js";

/** A visitor's file, checked for shape only: the bytes are checked at the submit's files step. */
export interface ValidatedUpload {
  /** The file field's key. */
  readonly fieldKey: string;
  /** The single-use upload token. It never enters a sealed answer. */
  readonly token: string;
  /** The name the visitor typed, after the name rules. Shown to staff and used for nothing else. */
  readonly name: string;
}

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
  /** The visible file answers, one per file field. Kept apart so the tokens never reach a sealed answer. */
  readonly uploads: readonly ValidatedUpload[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The longest file name a visitor may send, in characters after trimming. */
const FILE_NAME_MAX = 100;
const UPLOAD_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The name rules (spec C, step 2): NFKC, no control or format characters (Unicode Cc and Cf, so
 * U+202E is refused), the part after the last `/` or `\` only, then 1 to 100 characters after
 * trimming. Null when the name is refused. The name is never used for type, extension or path.
 */
function cleanFileName(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normal = raw.normalize("NFKC");
  if (/[\p{Cc}\p{Cf}]/u.test(normal)) {
    return null;
  }
  const cut = Math.max(normal.lastIndexOf("/"), normal.lastIndexOf("\\"));
  const base = normal.slice(cut + 1).trim();
  const length = Array.from(base).length;
  return length >= 1 && length <= FILE_NAME_MAX ? base : null;
}

/**
 * One file field's answer: `{ upload, name }` with a token-shaped upload and a name that passes the
 * name rules. An array (a second file) and every other shape are refused. Returns the upload, or
 * null when the field is empty and not required; throws nothing and echoes nothing.
 */
function fileAnswer(
  field: FormField,
  raw: unknown,
): { readonly token: string; readonly name: string } | null | "invalid" {
  if (raw === undefined || raw === null) {
    return field.required === true ? "invalid" : null;
  }
  if (!isRecord(raw) || Object.keys(raw).some((k) => k !== "upload" && k !== "name")) {
    return "invalid";
  }
  const token = raw["upload"];
  const name = cleanFileName(raw["name"]);
  if (typeof token !== "string" || !UPLOAD_TOKEN.test(token) || name === null) {
    return "invalid";
  }
  return { token, name };
}

function byteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** A file answer as it is sealed: the visitor's name, and the type and size of the verified object. */
export interface SealedFile {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

/** One checked file of a submission, with the facts step 10a verified for it (never the request's). */
export interface CheckedFile {
  readonly fieldKey: string;
  readonly name: string;
  readonly contentType: string;
  readonly sizeBytes: number;
}

/**
 * Puts each checked file's sealed entry into the sealed object of its field's class (spec step 11):
 * a child's entry into the one `childAnswers` blob only, a restricted field's into `restricted`, and
 * any other into `confidential`. Nothing else changes, and nothing is sealed for a file not checked.
 */
export function sealFileEntries(
  checked: ValidatedSubmission,
  definition: FormDefinition,
  files: readonly CheckedFile[],
): ValidatedSubmission {
  if (files.length === 0) {
    return checked;
  }
  const classes = new Map(answerableFields(definition).map((field) => [field.key, classOf(field)]));
  const confidential: Record<string, unknown> = { ...checked.confidential };
  const restricted: Record<string, unknown> = { ...checked.restricted };
  const childAnswers: Record<string, unknown> | null =
    checked.childAnswers === null ? null : { ...checked.childAnswers };
  for (const file of files) {
    const entry: SealedFile = { name: file.name, type: file.contentType, size: file.sizeBytes };
    if (checked.isChild) {
      if (childAnswers === null) {
        throw new FormsError("invalid_input");
      }
      childAnswers[file.fieldKey] = entry;
    } else if (classes.get(file.fieldKey) === "restricted") {
      restricted[file.fieldKey] = entry;
    } else {
      confidential[file.fieldKey] = entry;
    }
  }
  return { ...checked, confidential, restricted, childAnswers };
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
  // A key that is not in the definition at all is refused. A hidden element's key is not refused:
  // its answer is dropped below, so a stale answer cannot cause a failure.
  const stray = Object.keys(answers).filter((k) => !known.has(k));
  const visible = visibleKeys(definition, answers);

  const cleaned: Record<string, unknown> = {};
  const uploads: ValidatedUpload[] = [];
  for (const field of fields) {
    if (!visible.has(field.key)) {
      continue;
    }
    if (field.type === "file") {
      const upload = fileAnswer(field, answers[field.key]);
      if (upload === "invalid") {
        failed.push(field.key);
      } else if (upload !== null) {
        uploads.push({ fieldKey: field.key, token: upload.token, name: upload.name });
      }
      continue;
    }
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
    return {
      isChild: true,
      confidential: {},
      restricted: {},
      childAnswers: cleaned,
      mapped: {},
      uploads,
    };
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
  return { isChild: false, confidential, restricted, childAnswers: null, mapped, uploads };
}
