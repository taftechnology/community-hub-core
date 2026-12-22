import {
  answerableFields,
  classOf,
  type FormDefinition,
  type FormField,
  type RepeaterColumn,
} from "./field-types.js";
import { visibleKeys } from "./visibility.js";

/** What a viewer reads in place of a file answer. Never the name, the size, a key or a link. */
export const ATTACHMENT_PLACEHOLDER = "Attachment (open in Community Hub)";

export interface Viewer {
  /** Holds `people.restricted.read`. */
  readonly canReadRestricted: boolean;
  /** Holds the `community_admin` role in this community. */
  readonly isCommunityAdmin: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function labelOf(
  field: { readonly options?: readonly { value: string; label: string }[] },
  value: string,
): string {
  return field.options?.find((option) => option.value === value)?.label ?? value;
}

function cellText(column: RepeaterColumn, value: unknown): string {
  if (typeof value === "string") {
    return column.type === "dropdown" ? labelOf(column, value) : value;
  }
  return value === undefined || value === null ? "" : String(value);
}

/** The text a viewer reads for one answer. Choice values become their option labels. */
export function answerText(
  field: Pick<FormField, "type" | "options" | "columns">,
  value: unknown,
): string {
  switch (field.type) {
    case "name": {
      const name = value as { first: string; last: string };
      return `${name.first} ${name.last}`;
    }
    case "dropdown":
    case "radio":
      return labelOf(field, String(value));
    case "checkbox":
      if (Array.isArray(value)) {
        return value.map((v) => labelOf(field, String(v))).join("; ");
      }
      return value === true ? "Yes" : "No";
    case "consent":
      return value === true ? "Yes" : "No";
    case "file":
      return ATTACHMENT_PLACEHOLDER;
    case "repeater": {
      const rows = Array.isArray(value) ? value : [];
      return rows
        .map((row) =>
          (field.columns ?? [])
            .filter((column) => isRecord(row) && row[column.key] !== undefined)
            .map((column) => cellText(column, (row as Record<string, unknown>)[column.key]))
            .join(", "),
        )
        .join("; ");
    }
    default:
      return typeof value === "string" ? value : String(value ?? "");
  }
}

export type ViewItem =
  | { readonly kind: "heading"; readonly key: string; readonly text: string }
  | {
      readonly kind: "group";
      readonly key: string;
      readonly label: string;
      readonly items: readonly ViewItem[];
    }
  | {
      readonly kind: "answer";
      readonly key: string;
      readonly type: FormField["type"];
      readonly label: string;
      /** `not_asked`: hidden under the answers by a rule (spec B, "What staff see"). */
      readonly state: "answered" | "empty" | "restricted" | "not_asked";
      readonly text?: string;
      /** The raw cleaned value, for a repeater table or a checkbox list. Absent unless answered. */
      readonly value?: unknown;
      /**
       * A file answer's name, type and size, from the sealed entry (A25). Only for an adult the
       * shaping lets read the field; never the object's key, a link or a value.
       */
      readonly file?: FileDetails;
    };

export interface FileDetails {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

/** The sealed file entry's details, when its shape is right; anything else gives none. */
function fileDetails(value: unknown): FileDetails | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  return typeof entry["name"] === "string" &&
    typeof entry["type"] === "string" &&
    typeof entry["size"] === "number"
    ? { name: entry["name"], type: entry["type"], size: entry["size"] }
    : undefined;
}

export type EnquiryView =
  | { readonly kind: "adult"; readonly items: readonly ViewItem[] }
  | {
      readonly kind: "child";
      /** Labels only, and only for a Community Admin; every other viewer gets an empty list. */
      readonly fields: readonly {
        readonly key: string;
        readonly type: FormField["type"];
        readonly label: string;
      }[];
    };

function shapeField(
  field: FormField,
  confidential: Record<string, unknown>,
  restricted: Record<string, unknown>,
  viewer: Viewer,
  shown: ReadonlySet<string>,
): ViewItem {
  const base = { kind: "answer" as const, key: field.key, type: field.type, label: field.label };
  if (!shown.has(field.key)) {
    return { ...base, state: "not_asked" };
  }
  if (classOf(field) === "restricted") {
    if (!viewer.canReadRestricted) {
      return { ...base, state: "restricted" };
    }
    return answerItem(base, field, restricted[field.key]);
  }
  return answerItem(base, field, confidential[field.key]);
}

function answerItem(
  base: { kind: "answer"; key: string; type: FormField["type"]; label: string },
  field: FormField,
  value: unknown,
): ViewItem {
  if (value === undefined) {
    return { ...base, state: "empty" };
  }
  if (field.type === "file") {
    // A file answer holds no value for the view: the placeholder text, and the name, type and size
    // from the sealed entry when they are well formed (A25). Never the object's key or a link.
    const file = fileDetails(value);
    return {
      ...base,
      state: "answered",
      text: answerText(field, value),
      ...(file !== undefined ? { file } : {}),
    };
  }
  return { ...base, state: "answered", text: answerText(field, value), value };
}

/**
 * Shapes a stored submission for one viewer, in the order of the version it answered. A restricted
 * answer is returned only to a holder of `people.restricted.read`; to anyone else the item says
 * `restricted` and holds no value. A child's submission never reads its answers here: a non-admin
 * gets no fields, a Community Admin gets the question labels to open one at a time.
 */
export function shapeEnquiry(input: {
  readonly definition: FormDefinition;
  readonly isMinor: boolean;
  readonly confidential: Record<string, unknown>;
  readonly restricted: Record<string, unknown>;
  readonly viewer: Viewer;
}): EnquiryView {
  if (input.isMinor) {
    return {
      kind: "child",
      fields: input.viewer.isCommunityAdmin
        ? answerableFields(input.definition).map((f) => ({
            key: f.key,
            type: f.type,
            label: f.label,
          }))
        : [],
    };
  }
  // The rules are evaluated over the adult's confidential answers only: a rule's source is never
  // restricted (spec B), so no answer the viewer may not read is needed.
  const shown = visibleKeys(input.definition, input.confidential);
  const items: ViewItem[] = [];
  for (const field of input.definition.fields) {
    if (field.type === "title") {
      items.push({ kind: "heading", key: field.key, text: field.label });
    } else if (field.type === "section") {
      items.push({
        kind: "group",
        key: field.key,
        label: field.label,
        items: (field.fields ?? []).map((inner) =>
          inner.type === "title"
            ? { kind: "heading" as const, key: inner.key, text: inner.label }
            : shapeField(inner, input.confidential, input.restricted, input.viewer, shown),
        ),
      });
    } else {
      items.push(shapeField(field, input.confidential, input.restricted, input.viewer, shown));
    }
  }
  return { kind: "adult", items };
}

export interface ListCells {
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

/** The Name, Email and Phone cells of a list row, from the mapped confidential fields only. */
export function listCells(
  definition: FormDefinition,
  confidential: Record<string, unknown>,
): ListCells {
  let name: string | null = null;
  let fullName: string | null = null;
  let email: string | null = null;
  let phone: string | null = null;
  for (const field of answerableFields(definition)) {
    if (classOf(field) === "restricted") {
      continue;
    }
    const value = confidential[field.key];
    if (value === undefined) {
      continue;
    }
    if (field.type === "name" && name === null) {
      name = answerText(field, value);
    } else if (field.mapping === "full_name" && fullName === null) {
      fullName = String(value);
    } else if (field.mapping === "email" && email === null) {
      email = String(value);
    } else if (field.mapping === "phone" && phone === null) {
      phone = String(value);
    }
  }
  return { name: name ?? fullName, email, phone };
}

/**
 * The confidential answers whose field is visible under them. A hidden field's answer is dropped,
 * so it reaches no export cell and no contact cell.
 */
export function shownAnswers(
  definition: FormDefinition,
  confidential: Record<string, unknown>,
): Record<string, unknown> {
  const shown = visibleKeys(definition, confidential);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(confidential)) {
    if (shown.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The first `count` answers by label, for the Dashboard's recent card. A restricted answer, a file
 * (its name is never on the card) and a field hidden under the answers are left out.
 */
export function previewAnswers(
  definition: FormDefinition,
  confidential: Record<string, unknown>,
  count: number,
): { label: string; text: string }[] {
  const shown = visibleKeys(definition, confidential);
  const out: { label: string; text: string }[] = [];
  for (const field of answerableFields(definition)) {
    if (out.length >= count) {
      break;
    }
    if (
      field.type === "file" ||
      classOf(field) === "restricted" ||
      !shown.has(field.key) ||
      confidential[field.key] === undefined
    ) {
      continue;
    }
    out.push({ label: field.label, text: answerText(field, confidential[field.key]) });
  }
  return out;
}
