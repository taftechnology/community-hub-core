import { FormsError, type FormsErrorCode } from "./error.js";
import {
  CLASSES_BY_TYPE,
  CLASSIFICATIONS,
  COLUMN_TYPES,
  CONTACT_MAPPINGS,
  DATE_KINDS,
  FIELD_TYPES,
  MAPPINGS_BY_TYPE,
  RULE_OPERATORS,
  answerableFields,
  type FieldLayout,
  type FieldOption,
  type FieldType,
  type FormDefinition,
  type FormField,
  type FormSettings,
  type RepeaterColumn,
  type VisibleWhen,
} from "./field-types.js";
import {
  CONFIRMATION_MESSAGE_MAX,
  DEFAULT_CONFIRMATION_MESSAGE,
  HELP_MAX,
  LABEL_MAX,
  MAX_ANSWERABLE_FIELDS,
  MAX_FILE_FIELDS,
  MAX_OPTIONS,
  OPTION_LABEL_MAX,
  OPTION_VALUE_MAX,
  PLACEHOLDER_MAX,
  REPEATER_MAX_COLUMNS,
  RULE_VALUES_MAX,
  TEXTAREA_MAX,
  TEXT_MAX,
} from "./limits.js";

const KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The order in which a save with several problems reports them: the first one listed is the one returned. */
const PRIORITY: readonly FormsErrorCode[] = [
  "invalid_definition",
  "form_limit",
  "date_kind_required",
  "mapping_restricted",
  "rule_invalid",
  "rule_unknown_field",
  "rule_self_reference",
  "rule_forward_reference",
  "rule_source_type",
  "rule_source_restricted",
  "rule_source_in_repeater",
  "rule_on_repeater_column",
  "rule_unknown_option",
  "rule_operator_mismatch",
  "file_field_invalid",
  "uploads_unavailable",
];

/** The field types a rule may read: a choice, a checkbox or a consent. */
const SOURCE_TYPES: readonly FieldType[] = ["dropdown", "radio", "checkbox", "consent"];

class Problems {
  private readonly byCode = new Map<FormsErrorCode, string[]>();

  add(code: FormsErrorCode, key?: string): void {
    const keys = this.byCode.get(code) ?? [];
    if (key !== undefined) {
      keys.push(key);
    }
    this.byCode.set(code, keys);
  }

  throwIfAny(): void {
    for (const code of PRIORITY) {
      const keys = this.byCode.get(code);
      if (keys !== undefined) {
        throw new FormsError(code, keys);
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function keyOf(raw: Record<string, unknown>): string | undefined {
  return typeof raw["key"] === "string" ? raw["key"] : undefined;
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (list as readonly string[]).includes(value);
}

function text(value: unknown, max: number, min = 0): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  const length = Array.from(trimmed).length;
  return length >= min && length <= max ? trimmed : null;
}

function hasOnly(raw: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(raw).every((k) => allowed.includes(k));
}

interface RuleEntry {
  readonly key: string;
  readonly rule: VisibleWhen;
}

interface Context {
  readonly problems: Problems;
  readonly seen: Set<string>;
  answerable: number;
  files: number;
  readonly rules: RuleEntry[];
}

/** A rule's shape: exactly field, operator and values, 1 to 20 distinct strings. Null when refused. */
function cleanRule(raw: unknown): VisibleWhen | null {
  if (
    !isRecord(raw) ||
    !hasOnly(raw, ["field", "operator", "values"]) ||
    typeof raw["field"] !== "string" ||
    !oneOf(RULE_OPERATORS, raw["operator"]) ||
    !Array.isArray(raw["values"])
  ) {
    return null;
  }
  const values: unknown[] = raw["values"];
  if (values.length === 0 || values.length > RULE_VALUES_MAX) {
    return null;
  }
  const strings = values.filter((value): value is string => typeof value === "string");
  if (strings.length !== values.length || new Set(strings).size !== strings.length) {
    return null;
  }
  return { field: raw["field"], operator: raw["operator"], values: strings };
}

function claimKey(raw: Record<string, unknown>, context: Context): string | null {
  const key = keyOf(raw);
  if (key === undefined || !KEY.test(key) || context.seen.has(key)) {
    context.problems.add("invalid_definition", key);
    return null;
  }
  context.seen.add(key);
  return key;
}

function cleanOptions(
  raw: unknown,
  key: string,
  context: Context,
  required: boolean,
): FieldOption[] | undefined {
  if (raw === undefined && !required) {
    return undefined;
  }
  if (!Array.isArray(raw) || (required && raw.length === 0)) {
    context.problems.add("invalid_definition", key);
    return undefined;
  }
  if (raw.length > MAX_OPTIONS) {
    context.problems.add("form_limit", key);
    return undefined;
  }
  if (raw.length === 0) {
    return undefined;
  }
  const out: FieldOption[] = [];
  const values = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item) || !hasOnly(item, ["value", "label"])) {
      context.problems.add("invalid_definition", key);
      return undefined;
    }
    const value = text(item["value"], OPTION_VALUE_MAX, 1);
    const label = text(item["label"], OPTION_LABEL_MAX, 1);
    if (value === null || label === null || values.has(value)) {
      context.problems.add("invalid_definition", key);
      return undefined;
    }
    values.add(value);
    out.push({ value, label });
  }
  return out;
}

function cleanLayout(
  type: FieldType,
  raw: unknown,
  key: string,
  context: Context,
): FieldLayout | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    context.problems.add("invalid_definition", key);
    return undefined;
  }
  const count = (value: unknown, fallback: number): number | null => {
    if (value === undefined) {
      return fallback;
    }
    return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 4
      ? (value as number)
      : null;
  };
  if (type === "title") {
    const size = raw["size"] === undefined ? 2 : raw["size"];
    const align = raw["align"] === undefined ? "left" : raw["align"];
    if (
      !hasOnly(raw, ["size", "align"]) ||
      !Number.isInteger(size) ||
      (size as number) < 1 ||
      (size as number) > 6 ||
      !oneOf(["left", "center", "right"] as const, align)
    ) {
      context.problems.add("invalid_definition", key);
      return undefined;
    }
    return { size: size as number, align };
  }
  const columns = count(raw["columns"], 1);
  const tablet = count(raw["tabletColumns"], 1);
  const mobile = count(raw["mobileColumns"], 1);
  const direction = raw["direction"] === undefined ? "row" : raw["direction"];
  if (
    !hasOnly(raw, ["columns", "tabletColumns", "mobileColumns", "direction"]) ||
    columns === null ||
    tablet === null ||
    mobile === null ||
    !oneOf(["row", "column"] as const, direction)
  ) {
    context.problems.add("invalid_definition", key);
    return undefined;
  }
  return { columns, tabletColumns: tablet, mobileColumns: mobile, direction };
}

function cleanColumns(raw: unknown, key: string, context: Context): RepeaterColumn[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    context.problems.add("invalid_definition", key);
    return undefined;
  }
  if (raw.length > REPEATER_MAX_COLUMNS) {
    context.problems.add("form_limit", key);
    return undefined;
  }
  const out: RepeaterColumn[] = [];
  for (const item of raw) {
    if (!isRecord(item)) {
      context.problems.add("invalid_definition", key);
      return undefined;
    }
    const columnKey = claimKey(item, context);
    if (item["type"] === "file") {
      context.problems.add("file_field_invalid", columnKey ?? key);
      continue;
    }
    if (item["visibleWhen"] !== undefined) {
      context.problems.add("rule_on_repeater_column", columnKey ?? key);
    }
    if (
      columnKey === null ||
      !hasOnly(item, [
        "key",
        "type",
        "label",
        "required",
        "options",
        "maxLength",
        "dateKind",
        "visibleWhen",
      ]) ||
      !oneOf(COLUMN_TYPES, item["type"])
    ) {
      context.problems.add("invalid_definition", columnKey ?? key);
      continue;
    }
    const type = item["type"];
    const label = text(item["label"], LABEL_MAX, 1);
    if (
      label === null ||
      (item["required"] !== undefined && typeof item["required"] !== "boolean")
    ) {
      context.problems.add("invalid_definition", columnKey);
      continue;
    }
    const column: {
      key: string;
      type: typeof type;
      label: string;
      required: boolean;
      options?: FieldOption[];
      maxLength?: number;
      dateKind?: (typeof DATE_KINDS)[number];
    } = { key: columnKey, type, label, required: item["required"] === true };
    if (type === "dropdown") {
      const options = cleanOptions(item["options"], columnKey, context, true);
      if (options !== undefined) {
        column.options = options;
      }
    } else if (item["options"] !== undefined) {
      context.problems.add("invalid_definition", columnKey);
    }
    if (type === "text" && item["maxLength"] !== undefined) {
      if (
        !Number.isInteger(item["maxLength"]) ||
        (item["maxLength"] as number) < 1 ||
        (item["maxLength"] as number) > TEXT_MAX
      ) {
        context.problems.add("invalid_definition", columnKey);
      } else {
        column.maxLength = item["maxLength"] as number;
      }
    } else if (item["maxLength"] !== undefined) {
      context.problems.add("invalid_definition", columnKey);
    }
    if (type === "date") {
      if (oneOf(DATE_KINDS, item["dateKind"])) {
        column.dateKind = item["dateKind"];
      } else {
        context.problems.add("date_kind_required", columnKey);
      }
    } else if (item["dateKind"] !== undefined) {
      context.problems.add("invalid_definition", columnKey);
    }
    out.push(column);
  }
  return out;
}

const COMMON = [
  "key",
  "type",
  "label",
  "help",
  "placeholder",
  "required",
  "width",
  "classification",
  "mapping",
  "visibleWhen",
];
/** A file field has no contact mapping and none of the answer-only properties. */
const FILE_KEYS = COMMON.filter((k) => k !== "mapping");
const EXTRA: Readonly<Partial<Record<FieldType, readonly string[]>>> = {
  title: ["key", "type", "label", "layout", "visibleWhen"],
  section: ["key", "type", "label", "layout", "fields", "visibleWhen"],
  text: ["maxLength"],
  textarea: ["maxLength"],
  date: ["dateKind"],
  dropdown: ["options"],
  radio: ["options"],
  checkbox: ["options"],
  repeater: ["columns"],
};

function cleanField(raw: unknown, context: Context, insideSection: boolean): FormField | null {
  if (!isRecord(raw)) {
    context.problems.add("invalid_definition");
    return null;
  }
  const key = claimKey(raw, context);
  if (key === null) {
    return null;
  }
  if (!oneOf(FIELD_TYPES, raw["type"])) {
    context.problems.add("invalid_definition", key);
    return null;
  }
  const type = raw["type"];
  const allowed =
    type === "title" || type === "section"
      ? EXTRA[type]!
      : type === "file"
        ? FILE_KEYS
        : [...COMMON, ...(EXTRA[type] ?? [])];
  if (!hasOnly(raw, allowed)) {
    context.problems.add(type === "file" ? "file_field_invalid" : "invalid_definition", key);
    return null;
  }
  const label = text(
    raw["label"],
    LABEL_MAX,
    type === "section" && raw["label"] === undefined ? 0 : 1,
  );
  if (label === null && !(type === "section" && raw["label"] === undefined)) {
    context.problems.add("invalid_definition", key);
    return null;
  }
  const field: { -readonly [K in keyof FormField]: FormField[K] } = {
    key,
    type,
    label: label ?? "",
  };
  if (raw["visibleWhen"] !== undefined) {
    const rule = cleanRule(raw["visibleWhen"]);
    if (rule === null) {
      context.problems.add("rule_invalid", key);
    } else {
      field.visibleWhen = rule;
      context.rules.push({ key, rule });
    }
  }

  if (type === "title") {
    const layout = cleanLayout(type, raw["layout"] ?? {}, key, context);
    if (layout !== undefined) {
      field.layout = layout;
    }
    return field;
  }

  if (type === "section") {
    if (insideSection) {
      context.problems.add("invalid_definition", key);
      return null;
    }
    const layout = cleanLayout(type, raw["layout"] ?? {}, key, context);
    if (layout !== undefined) {
      field.layout = layout;
    }
    const inner = raw["fields"] ?? [];
    if (!Array.isArray(inner)) {
      context.problems.add("invalid_definition", key);
      return field;
    }
    const children: FormField[] = [];
    for (const item of inner) {
      const child = cleanField(item, context, true);
      if (child !== null) {
        children.push(child);
      }
    }
    field.fields = children;
    return field;
  }

  context.answerable += 1;
  if (type === "file") {
    context.files += 1;
    if (context.files > MAX_FILE_FIELDS) {
      context.problems.add("form_limit", key);
    }
  }
  const help = raw["help"] === undefined ? undefined : text(raw["help"], HELP_MAX);
  const placeholder =
    raw["placeholder"] === undefined ? undefined : text(raw["placeholder"], PLACEHOLDER_MAX);
  if (help === null || placeholder === null) {
    context.problems.add("invalid_definition", key);
    return null;
  }
  if (help !== undefined && help.length > 0) {
    field.help = help;
  }
  if (placeholder !== undefined && placeholder.length > 0) {
    field.placeholder = placeholder;
  }
  if (raw["required"] !== undefined && typeof raw["required"] !== "boolean") {
    context.problems.add("invalid_definition", key);
  }
  field.required = raw["required"] === true;
  const width = raw["width"] === undefined ? "full" : raw["width"];
  if (!oneOf(["full", "half"] as const, width)) {
    context.problems.add("invalid_definition", key);
  } else {
    field.width = width;
  }

  const classification =
    raw["classification"] === undefined ? "confidential" : raw["classification"];
  if (!oneOf(CLASSIFICATIONS, classification) || !CLASSES_BY_TYPE[type].includes(classification)) {
    context.problems.add("invalid_definition", key);
  } else {
    field.classification = classification;
  }

  if (raw["mapping"] !== undefined) {
    const mapping = raw["mapping"];
    if (!oneOf(CONTACT_MAPPINGS, mapping) || !MAPPINGS_BY_TYPE[type].includes(mapping)) {
      context.problems.add("invalid_definition", key);
    } else if (classification === "restricted") {
      context.problems.add("mapping_restricted", key);
    } else {
      field.mapping = mapping;
    }
  }

  if (type === "text" || type === "textarea") {
    if (raw["maxLength"] !== undefined) {
      const ceiling = type === "text" ? TEXT_MAX : TEXTAREA_MAX;
      const max = raw["maxLength"];
      if (!Number.isInteger(max) || (max as number) < 1 || (max as number) > ceiling) {
        context.problems.add("invalid_definition", key);
      } else {
        field.maxLength = max as number;
      }
    }
  }
  if (type === "date") {
    if (oneOf(DATE_KINDS, raw["dateKind"])) {
      field.dateKind = raw["dateKind"];
    } else {
      context.problems.add("date_kind_required", key);
    }
  }
  if (type === "dropdown" || type === "radio") {
    const options = cleanOptions(raw["options"], key, context, true);
    if (options !== undefined) {
      field.options = options;
    }
  }
  if (type === "checkbox") {
    const options = cleanOptions(raw["options"], key, context, false);
    if (options !== undefined) {
      field.options = options;
    }
  }
  if (type === "repeater") {
    const columns = cleanColumns(raw["columns"], key, context);
    if (columns !== undefined) {
      field.columns = columns;
    }
  }
  return field;
}

/**
 * The rules that need the whole tree. A source must be an element of this version, come strictly
 * before the element that carries the rule, and be a choice, checkbox or consent that is not
 * restricted and not a repeater column. Each value and the operator must fit the source. The earlier
 * checks stop the rule at their first failure (`continue`). The value check and the operator check
 * both run, so one rule may record both `rule_unknown_option` and `rule_operator_mismatch`; PRIORITY
 * picks the one reported. Only the element key is reported, never a value.
 */
function checkRules(
  fields: readonly FormField[],
  rules: readonly RuleEntry[],
  problems: Problems,
): void {
  const flat: FormField[] = [];
  for (const item of fields) {
    flat.push(item, ...(item.fields ?? []));
  }
  const position = new Map<string, number>();
  const byKey = new Map<string, FormField>();
  const columnKeys = new Set<string>();
  flat.forEach((element, index) => {
    position.set(element.key, index);
    byKey.set(element.key, element);
    for (const column of element.columns ?? []) {
      columnKeys.add(column.key);
    }
  });

  for (const { key, rule } of rules) {
    const element = byKey.get(key);
    if (element === undefined) {
      continue;
    }
    if (columnKeys.has(rule.field)) {
      problems.add("rule_source_in_repeater", key);
      continue;
    }
    const source = byKey.get(rule.field);
    if (source === undefined) {
      problems.add("rule_unknown_field", key);
      continue;
    }
    const ownChild =
      element.type === "section" && (element.fields ?? []).some((c) => c.key === source.key);
    if (source.key === key || ownChild) {
      problems.add("rule_self_reference", key);
      continue;
    }
    if (position.get(source.key)! >= position.get(key)!) {
      problems.add("rule_forward_reference", key);
      continue;
    }
    if (!SOURCE_TYPES.includes(source.type)) {
      problems.add("rule_source_type", key);
      continue;
    }
    if (source.classification === "restricted") {
      problems.add("rule_source_restricted", key);
      continue;
    }
    const multi = source.type === "checkbox" && (source.options?.length ?? 0) > 0;
    const yesNo = source.type === "consent" || (source.type === "checkbox" && !multi);
    const allowed: readonly string[] = yesNo
      ? ["yes", "no"]
      : (source.options ?? []).map((option) => option.value);
    if (rule.values.some((value) => !allowed.includes(value))) {
      problems.add("rule_unknown_option", key);
    }
    if (rule.operator !== (multi ? "includes" : "equals")) {
      problems.add("rule_operator_mismatch", key);
    }
  }
}

/**
 * Checks a saved definition and returns the cleaned copy. Limits, unique server-made keys, no nested
 * section, the contact mapping rules, a required `dateKind` on every date field and repeater date
 * column, and options. A failure carries a code and field keys only, never a label or a value.
 */
export function validateDefinition(
  input: unknown,
  options: { readonly forPublish?: boolean } = {},
): FormDefinition {
  const problems = new Problems();
  if (
    !isRecord(input) ||
    !hasOnly(input, ["fields", "confirmationMessage"]) ||
    !Array.isArray(input["fields"])
  ) {
    throw new FormsError("invalid_definition");
  }
  const context: Context = { problems, seen: new Set(), answerable: 0, files: 0, rules: [] };
  const fields: FormField[] = [];
  for (const raw of input["fields"]) {
    const field = cleanField(raw, context, false);
    if (field !== null) {
      fields.push(field);
    }
  }

  const message =
    input["confirmationMessage"] === undefined
      ? DEFAULT_CONFIRMATION_MESSAGE
      : text(input["confirmationMessage"], CONFIRMATION_MESSAGE_MAX, 1);
  if (message === null) {
    problems.add("invalid_definition");
  }

  if (context.answerable > MAX_ANSWERABLE_FIELDS) {
    problems.add("form_limit");
  }

  const cleaned: FormDefinition = {
    fields,
    confirmationMessage: message ?? DEFAULT_CONFIRMATION_MESSAGE,
  };

  // A mapping is used at most once per form. A confidential name field carries the given and
  // family name mapping, so a second one is a second use. A restricted name carries none.
  const used = new Set<string>();
  for (const field of answerableFields(cleaned)) {
    const use =
      field.type === "name"
        ? field.classification === "restricted"
          ? undefined
          : "name"
        : field.mapping;
    if (use === undefined) {
      continue;
    }
    if (used.has(use)) {
      problems.add("invalid_definition", field.key);
    }
    used.add(use);
  }

  checkRules(fields, context.rules, problems);

  if (options.forPublish === true && answerableFields(cleaned).length === 0) {
    problems.add("invalid_definition");
  }

  problems.throwIfAny();
  return cleaned;
}

/** Checks the form's settings against its definition. The confirmation field is a confidential email field. */
export function validateSettings(input: unknown, definition: FormDefinition): FormSettings {
  if (!isRecord(input) || !hasOnly(input, ["saveContacts", "confirmationFieldKey"])) {
    throw new FormsError("invalid_definition");
  }
  const saveContacts = input["saveContacts"] === undefined ? true : input["saveContacts"];
  if (typeof saveContacts !== "boolean") {
    throw new FormsError("invalid_definition");
  }
  const chosen = input["confirmationFieldKey"] ?? null;
  if (chosen === null) {
    return { saveContacts, confirmationFieldKey: null };
  }
  const target =
    typeof chosen === "string"
      ? answerableFields(definition).find((f) => f.key === chosen)
      : undefined;
  if (target === undefined || target.type !== "email" || target.classification === "restricted") {
    throw new FormsError("invalid_definition", typeof chosen === "string" ? [chosen] : []);
  }
  return { saveContacts, confirmationFieldKey: chosen as string };
}
