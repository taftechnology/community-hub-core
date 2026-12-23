import {
  DATE_YEAR_MAX,
  DATE_YEAR_MIN,
  EMAIL_MAX,
  NAME_PART_MAX,
  PHONE_MAX,
  REPEATER_MAX_ROWS,
  TEXTAREA_MAX,
  TEXT_MAX,
} from "./limits.js";

export const FIELD_TYPES = [
  "title",
  "section",
  "name",
  "text",
  "email",
  "phone",
  "textarea",
  "date",
  "dropdown",
  "radio",
  "checkbox",
  "consent",
  "repeater",
  "file",
] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const ANSWERABLE_TYPES = FIELD_TYPES.filter(
  (type) => type !== "title" && type !== "section",
) as readonly Exclude<FieldType, "title" | "section">[];
export type AnswerableType = (typeof ANSWERABLE_TYPES)[number];

export const COLUMN_TYPES = ["text", "number", "dropdown", "date"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];

export const CLASSIFICATIONS = ["confidential", "restricted"] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];

export const DATE_KINDS = ["date_of_birth", "other"] as const;
export type DateKind = (typeof DATE_KINDS)[number];

export const CONTACT_MAPPINGS = ["full_name", "address", "email", "phone"] as const;
export type ContactMapping = (typeof CONTACT_MAPPINGS)[number];

/** The explicit contact mappings each type may carry. A name field carries its own implicitly. */
export const MAPPINGS_BY_TYPE: Readonly<Record<FieldType, readonly ContactMapping[]>> = {
  title: [],
  section: [],
  name: [],
  text: ["full_name", "address"],
  email: ["email"],
  phone: ["phone"],
  textarea: [],
  date: [],
  dropdown: [],
  radio: [],
  checkbox: [],
  consent: [],
  repeater: [],
  file: [],
};

/** The classes the builder may set on each type. */
export const CLASSES_BY_TYPE: Readonly<Record<FieldType, readonly Classification[]>> = {
  title: [],
  section: [],
  name: ["confidential", "restricted"],
  text: ["confidential", "restricted"],
  email: ["confidential", "restricted"],
  phone: ["confidential", "restricted"],
  textarea: ["confidential", "restricted"],
  date: ["confidential", "restricted"],
  dropdown: ["confidential", "restricted"],
  radio: ["confidential", "restricted"],
  checkbox: ["confidential", "restricted"],
  consent: ["confidential"],
  repeater: ["confidential", "restricted"],
  file: ["confidential", "restricted"],
};

export interface FieldOption {
  readonly value: string;
  readonly label: string;
}

export interface FieldLayout {
  /** Title heading size, 1 to 6. */
  readonly size?: number;
  readonly align?: "left" | "center" | "right";
  /** Section columns, 1 to 4, with tablet and mobile counts. */
  readonly columns?: number;
  readonly tabletColumns?: number;
  readonly mobileColumns?: number;
  readonly direction?: "row" | "column";
}

export interface RepeaterColumn {
  readonly key: string;
  readonly type: ColumnType;
  readonly label: string;
  readonly required?: boolean;
  readonly options?: readonly FieldOption[];
  readonly maxLength?: number;
  readonly dateKind?: DateKind;
}

/** The operators a rule may use. The operator follows the source type (spec B). */
export const RULE_OPERATORS = ["equals", "includes"] as const;
export type RuleOperator = (typeof RULE_OPERATORS)[number];

/** "Show this only when": the element is shown when its source answer matches. */
export interface VisibleWhen {
  readonly field: string;
  readonly operator: RuleOperator;
  readonly values: readonly string[];
}

export interface FormField {
  readonly key: string;
  readonly type: FieldType;
  readonly label: string;
  readonly help?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly width?: "full" | "half";
  readonly classification?: Classification;
  readonly mapping?: ContactMapping;
  readonly options?: readonly FieldOption[];
  readonly maxLength?: number;
  readonly dateKind?: DateKind;
  readonly columns?: readonly RepeaterColumn[];
  readonly layout?: FieldLayout;
  readonly visibleWhen?: VisibleWhen;
  /** The fields a section holds. A section never holds a section. */
  readonly fields?: readonly FormField[];
}

export interface FormDefinition {
  readonly fields: readonly FormField[];
  readonly confirmationMessage: string;
}

export interface FormSettings {
  readonly saveContacts: boolean;
  readonly confirmationFieldKey: string | null;
}

/** Every answerable field of a definition in order, descending into sections, leaving titles and sections out. */
export function answerableFields(definition: {
  readonly fields: readonly FormField[];
}): FormField[] {
  const out: FormField[] = [];
  for (const item of definition.fields) {
    if (item.type === "section") {
      for (const inner of item.fields ?? []) {
        if (inner.type !== "title" && inner.type !== "section") {
          out.push(inner);
        }
      }
    } else if (item.type !== "title") {
      out.push(item);
    }
  }
  return out;
}

/** The class a field's answer is sealed under. A consent is always confidential. */
export function classOf(field: Pick<FormField, "type" | "classification">): Classification {
  return field.type === "consent" ? "confidential" : (field.classification ?? "confidential");
}

// ---- Answers --------------------------------------------------------------------------------

export type AnswerResult =
  | { readonly kind: "answered"; readonly value: unknown }
  | { readonly kind: "empty" }
  | { readonly kind: "invalid" };

const INVALID: AnswerResult = { kind: "invalid" };
const EMPTY: AnswerResult = { kind: "empty" };

/** What a question asks, whether it is a top-level field or a repeater column. */
export interface Question {
  readonly type: FieldType | ColumnType;
  readonly required?: boolean;
  readonly options?: readonly FieldOption[];
  readonly maxLength?: number;
  readonly columns?: readonly RepeaterColumn[];
}

function hasControl(value: string, allowWhitespace: boolean): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (allowWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d)) {
      continue;
    }
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function answered(value: unknown): AnswerResult {
  return { kind: "answered", value };
}

function missing(question: Question): AnswerResult {
  return question.required === true ? INVALID : EMPTY;
}

function limitOf(question: Question, ceiling: number): number {
  const own = question.maxLength;
  return own !== undefined && own > 0 && own < ceiling ? own : ceiling;
}

function validString(
  raw: unknown,
  question: Question,
  ceiling: number,
  whitespace: boolean,
): AnswerResult {
  if (raw === undefined || raw === null) {
    return missing(question);
  }
  if (typeof raw !== "string") {
    return INVALID;
  }
  const value = raw.trim();
  if (value.length === 0) {
    return missing(question);
  }
  if (Array.from(value).length > limitOf(question, ceiling) || hasControl(value, whitespace)) {
    return INVALID;
  }
  return answered(value);
}

const EMAIL_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function validEmail(value: string): boolean {
  const at = value.indexOf("@");
  if (at <= 0 || value.indexOf("@", at + 1) !== -1) {
    return false;
  }
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (
    local.length > 64 ||
    !EMAIL_LOCAL.test(local) ||
    local.startsWith(".") ||
    local.endsWith(".")
  ) {
    return false;
  }
  const labels = domain.split(".");
  return (
    labels.length >= 2 && labels.every((label) => label.length <= 63 && EMAIL_LABEL.test(label))
  );
}

/** Removes `(`, `)` and `-` from a typed phone. Spaces and a leading `+` stay for the people normaliser. */
export function strippedPhone(value: string): string {
  return value.replace(/[()-]/g, "");
}

/**
 * The digits `normalisePhone` accepts, after the brackets and hyphens are stripped once: spaces and
 * one leading `+` removed, 8 to 15 digits. Null when the people rule would refuse the value.
 */
export function phoneIndexDigits(value: string): string | null {
  const stripped = strippedPhone(value).replaceAll(" ", "");
  const digits = stripped.startsWith("+") ? stripped.slice(1) : stripped;
  return /^[0-9]{8,15}$/.test(digits) ? digits : null;
}

/** A real calendar day in `YYYY-MM-DD` form, years 1900 to 2100. */
export function isRealDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < DATE_YEAR_MIN || year > DATE_YEAR_MAX) {
    return false;
  }
  const built = new Date(Date.UTC(year, month - 1, day));
  return (
    built.getUTCFullYear() === year &&
    built.getUTCMonth() === month - 1 &&
    built.getUTCDate() === day
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validName(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null) {
    return missing(question);
  }
  if (!isRecord(raw)) {
    return INVALID;
  }
  const keys = Object.keys(raw);
  if (keys.some((k) => k !== "first" && k !== "last")) {
    return INVALID;
  }
  const parts: Record<"first" | "last", string> = { first: "", last: "" };
  for (const part of ["first", "last"] as const) {
    const value = raw[part];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== "string") {
      return INVALID;
    }
    const text = value.normalize("NFKC").trim();
    if (Array.from(text).length > NAME_PART_MAX || hasControl(text, false)) {
      return INVALID;
    }
    parts[part] = text;
  }
  if (parts.first.length === 0 && parts.last.length === 0) {
    return missing(question);
  }
  if (parts.first.length === 0 || parts.last.length === 0) {
    return INVALID;
  }
  return answered(parts);
}

function validPhone(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null) {
    return missing(question);
  }
  if (typeof raw !== "string") {
    return INVALID;
  }
  const value = raw.trim();
  if (value.length === 0) {
    return missing(question);
  }
  if (
    value.length > PHONE_MAX ||
    !/^[0-9 +()-]+$/.test(value) ||
    phoneIndexDigits(value) === null
  ) {
    return INVALID;
  }
  return answered(value);
}

function validDate(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null || raw === "") {
    return missing(question);
  }
  return typeof raw === "string" && isRealDate(raw) ? answered(raw) : INVALID;
}

function optionValues(question: Question): Set<string> {
  return new Set((question.options ?? []).map((option) => option.value));
}

function validChoice(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null || raw === "") {
    return missing(question);
  }
  return typeof raw === "string" && optionValues(question).has(raw) ? answered(raw) : INVALID;
}

function validCheckbox(raw: unknown, question: Question): AnswerResult {
  if ((question.options?.length ?? 0) === 0) {
    if (raw === undefined || raw === null) {
      return missing(question);
    }
    if (typeof raw !== "boolean") {
      return INVALID;
    }
    return question.required === true && !raw ? INVALID : answered(raw);
  }
  if (raw === undefined || raw === null) {
    return missing(question);
  }
  if (!Array.isArray(raw)) {
    return INVALID;
  }
  if (raw.length === 0) {
    return missing(question);
  }
  const allowed = optionValues(question);
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !allowed.has(item) || seen.has(item)) {
      return INVALID;
    }
    seen.add(item);
  }
  return answered([...raw]);
}

function validConsent(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null) {
    return missing(question);
  }
  if (typeof raw !== "boolean") {
    return INVALID;
  }
  return question.required === true && !raw ? INVALID : answered(raw);
}

function validNumber(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null || raw === "") {
    return missing(question);
  }
  return typeof raw === "number" && Number.isFinite(raw) && Math.abs(raw) <= 1e12
    ? answered(raw)
    : INVALID;
}

function validRepeater(raw: unknown, question: Question): AnswerResult {
  if (raw === undefined || raw === null) {
    return missing(question);
  }
  if (!Array.isArray(raw) || raw.length > REPEATER_MAX_ROWS) {
    return INVALID;
  }
  if (raw.length === 0) {
    return missing(question);
  }
  const columns = question.columns ?? [];
  const known = new Set(columns.map((column) => column.key));
  const rows: Record<string, unknown>[] = [];
  for (const row of raw) {
    if (!isRecord(row) || Object.keys(row).some((k) => !known.has(k))) {
      return INVALID;
    }
    const out: Record<string, unknown> = {};
    for (const column of columns) {
      const cell = validateAnswer(column, row[column.key]);
      if (cell.kind === "invalid") {
        return INVALID;
      }
      if (cell.kind === "answered") {
        out[column.key] = cell.value;
      }
    }
    rows.push(out);
  }
  return answered(rows);
}

/**
 * Checks one answer against one question and returns the cleaned value. The result carries no
 * message and no echo of the input: the caller names the field key and nothing else.
 */
export function validateAnswer(question: Question, raw: unknown): AnswerResult {
  switch (question.type) {
    case "name":
      return validName(raw, question);
    case "text":
      return validString(raw, question, TEXT_MAX, false);
    case "email": {
      const result = validString(raw, question, EMAIL_MAX, false);
      return result.kind === "answered" && !validEmail(result.value as string) ? INVALID : result;
    }
    case "phone":
      return validPhone(raw, question);
    case "textarea":
      return validString(raw, question, TEXTAREA_MAX, true);
    case "date":
      return validDate(raw, question);
    case "dropdown":
    case "radio":
      return validChoice(raw, question);
    case "checkbox":
      return validCheckbox(raw, question);
    case "consent":
      return validConsent(raw, question);
    case "number":
      return validNumber(raw, question);
    case "repeater":
      return validRepeater(raw, question);
    default:
      return INVALID;
  }
}
