import { post } from "./api";
import type { Failure, IsCurrent, Outcome } from "./events-api";

export type { Failure, IsCurrent, Outcome };

/** An answer that was not a success; a 422 from a save also names the keys of the fields that failed. */
export type FormOutcome<T> =
  | Exclude<Outcome<T>, { kind: "failed" }>
  | {
      readonly kind: "failed";
      readonly status: number;
      readonly error: string | null;
      readonly fields: readonly string[];
    };

export const FORM_STATUSES = ["draft", "active", "inactive", "archived"] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];

export const FORM_STATUS_LABELS: Readonly<Record<FormStatus, string>> = {
  draft: "Draft",
  active: "Active",
  inactive: "Inactive",
  archived: "Archived",
};

export const FORM_SEARCH_MAX = 100;

/** Words every Forms screen shows for the answers every call can come back with. */
export const FORM_MESSAGES = {
  offline: "You seem to be offline. Check your connection and try again.",
  stale: "This form was changed by someone else. Reload to see the latest.",
  forbidden: "You do not have permission to do that.",
  gone: "This form no longer exists.",
} as const;

export interface FormRow {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly status: FormStatus;
  readonly rowVersion: number;
  readonly updatedAt: string;
  readonly submissionCount: number;
}

export interface FormsStats {
  readonly total: number;
  readonly active: number;
  readonly inactiveAndDraft: number;
  readonly totalSubmissions: number;
}

export interface FormsList {
  readonly forms: readonly FormRow[];
  readonly stats: FormsStats;
}

export type StatusAction = "activate" | "deactivate" | "archive" | "restore";

/** The filters the list takes. An empty string means "no filter". */
export interface FormFilters {
  readonly search: string;
  readonly status: string;
}

/** The words for an answer that was not a success; `fallback` is for any other failure. */
export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return FORM_MESSAGES.offline;
  }
  if (outcome.status === 409 && outcome.error === "stale") {
    return FORM_MESSAGES.stale;
  }
  if (outcome.status === 403) {
    return FORM_MESSAGES.forbidden;
  }
  if (outcome.status === 404) {
    return FORM_MESSAGES.gone;
  }
  return fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isRow(value: unknown): value is FormRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.slug === "string" &&
    typeof value.title === "string" &&
    typeof value.status === "string" &&
    (FORM_STATUSES as readonly string[]).includes(value.status) &&
    typeof value.rowVersion === "number" &&
    typeof value.updatedAt === "string" &&
    isCount(value.submissionCount)
  );
}

function isList(value: unknown): value is FormsList {
  if (!isRecord(value) || !Array.isArray(value.forms) || !value.forms.every(isRow)) {
    return false;
  }
  const stats = value.stats;
  return (
    isRecord(stats) &&
    isCount(stats.total) &&
    isCount(stats.active) &&
    isCount(stats.inactiveAndDraft) &&
    isCount(stats.totalSubmissions)
  );
}

function isForm(value: unknown): value is { id: string } {
  return isRecord(value) && typeof value.id === "string";
}

function isDeleted(value: unknown): value is { submissionsDeleted: number } {
  return isRecord(value) && isCount(value.submissionsDeleted);
}

function isInstalled(value: unknown): value is { created: string[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.created) &&
    value.created.every((item) => typeof item === "string")
  );
}

function errorCode(parsed: unknown): string | null {
  return isRecord(parsed) && typeof parsed.error === "string" ? parsed.error : null;
}

function errorFields(parsed: unknown): string[] {
  return isRecord(parsed) && Array.isArray(parsed.fields)
    ? parsed.fields.filter((item): item is string => typeof item === "string")
    : [];
}

/**
 * One call. The generation is asked twice, after the request and again after the body is read, so
 * a response that was overtaken is dropped before and after `response.json()`. A non-200 answer is
 * always a failure, whatever its body says.
 */
async function call<T>(
  path: string,
  body: object,
  accept: (value: unknown) => value is T,
  isCurrent: IsCurrent,
): Promise<FormOutcome<T>> {
  const response = await post(`/v1/forms/${path}`, body);
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response === "unavailable") {
    return { kind: "unavailable" };
  }
  let parsed: unknown = null;
  try {
    parsed = await response.json();
  } catch {
    parsed = null;
  }
  if (!isCurrent()) {
    return { kind: "stale" };
  }
  if (response.status !== 200) {
    return {
      kind: "failed",
      status: response.status,
      error: errorCode(parsed),
      fields: errorFields(parsed),
    };
  }
  if (!accept(parsed)) {
    return { kind: "failed", status: 200, error: "unexpected_response", fields: [] };
  }
  return { kind: "ok", data: parsed };
}

export const listForms = (
  communitySlug: string,
  filters: FormFilters,
  isCurrent: IsCurrent,
  options: { readonly includeSystem?: boolean } = {},
) =>
  call(
    "list",
    {
      communitySlug,
      ...(options.includeSystem === true ? { includeSystem: true } : {}),
      ...(filters.search !== "" ? { search: filters.search.slice(0, FORM_SEARCH_MAX) } : {}),
      ...(filters.status !== "" ? { status: filters.status } : {}),
    },
    isList,
    isCurrent,
  );

export const setFormStatus = (
  communitySlug: string,
  row: FormRow,
  action: StatusAction,
  isCurrent: IsCurrent,
) =>
  call(
    "set-status",
    { communitySlug, formId: row.id, action, expectedRowVersion: row.rowVersion },
    isForm,
    isCurrent,
  );

export const duplicateForm = (communitySlug: string, formId: string, isCurrent: IsCurrent) =>
  call("duplicate", { communitySlug, formId }, isForm, isCurrent);

export const deleteForm = (communitySlug: string, formId: string, isCurrent: IsCurrent) =>
  call("delete", { communitySlug, formId }, isDeleted, isCurrent);

export const installReadyMade = (communitySlug: string, isCurrent: IsCurrent) =>
  call("install-ready-made", { communitySlug }, isInstalled, isCurrent);

// ---- The builder -------------------------------------------------------------------------------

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
] as const;

/**
 * The file type. It is not in FIELD_TYPES: the palette adds it only under module.forms while the
 * server takes uploads. A saved file field is still read and shown.
 */
export const FILE_FIELD_TYPE = "file" as const;

export type FieldType = (typeof FIELD_TYPES)[number] | typeof FILE_FIELD_TYPE;

/** Every type a stored definition may carry. */
export const KNOWN_FIELD_TYPES: readonly FieldType[] = [...FIELD_TYPES, FILE_FIELD_TYPE];

export const FIELD_TYPE_LABELS: Readonly<Record<FieldType, string>> = {
  title: "Heading",
  section: "Section",
  name: "Name",
  text: "Short text",
  email: "Email",
  phone: "Phone",
  textarea: "Long text",
  date: "Date",
  dropdown: "Dropdown",
  radio: "Radio buttons",
  checkbox: "Checkboxes",
  consent: "Consent",
  repeater: "Repeating group",
  file: "File",
};

export const COLUMN_TYPES = ["text", "number", "dropdown", "date"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export const COLUMN_TYPE_LABELS: Readonly<Record<ColumnType, string>> = {
  text: "Short text",
  number: "Number",
  dropdown: "Dropdown",
  date: "Date",
};

export type Classification = "confidential" | "restricted";
export type DateKind = "date_of_birth" | "other";
export type ContactMapping = "full_name" | "address" | "email" | "phone";

export const DATE_KIND_LABELS: Readonly<Record<DateKind, string>> = {
  date_of_birth: "Date of birth",
  other: "Another date",
};
export const MAPPING_LABELS: Readonly<Record<ContactMapping, string>> = {
  full_name: "Full name",
  address: "Address",
  email: "Email",
  phone: "Phone",
};

/** The explicit contact mappings each type may carry (the service enforces the same table). */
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

/** The classifications the builder may set on each type. */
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

export const FORM_LIMITS = {
  title: 120,
  description: 1_000,
  label: 200,
  help: 300,
  placeholder: 100,
  option: 100,
  confirmation: 500,
  textMax: 500,
  textareaMax: 5_000,
  columns: 8,
  options: 100,
  answerable: 60,
} as const;

/** An option. `id` is the editor's own handle and is never sent. */
export interface BuilderOption {
  readonly id: string;
  readonly value: string;
  readonly label: string;
}

export interface BuilderColumn {
  readonly key: string;
  readonly type: ColumnType;
  readonly label: string;
  readonly required: boolean;
  readonly options: readonly BuilderOption[];
  readonly maxLength?: number;
  readonly dateKind?: DateKind;
}

export interface BuilderLayout {
  readonly size?: number;
  readonly align?: "left" | "center" | "right";
  readonly columns?: number;
  readonly tabletColumns?: number;
  readonly mobileColumns?: number;
  readonly direction?: "row" | "column";
}

/**
 * The operator of a show-when rule. It follows the source type: a checklist with options is
 * `includes`, every other source is `equals`. The service stores the operator with the rule.
 */
export const RULE_OPERATORS = { choice: "equals", multi: "includes" } as const;
export type RuleOperator = (typeof RULE_OPERATORS)[keyof typeof RULE_OPERATORS];

/** "Show this only when": the element is shown when its source answer matches one of the values. */
export interface BuilderRule {
  readonly field: string;
  readonly operator: RuleOperator;
  readonly values: readonly string[];
}

export interface BuilderField {
  readonly key: string;
  readonly type: FieldType;
  readonly label: string;
  readonly help: string;
  readonly placeholder: string;
  readonly required: boolean;
  readonly width: "full" | "half";
  readonly classification: Classification;
  readonly mapping?: ContactMapping;
  readonly options: readonly BuilderOption[];
  readonly maxLength?: number;
  readonly dateKind?: DateKind;
  readonly columns: readonly BuilderColumn[];
  readonly layout: BuilderLayout;
  readonly visibleWhen?: BuilderRule;
  readonly fields: readonly BuilderField[];
}

export interface BuilderDefinition {
  readonly fields: readonly BuilderField[];
  readonly confirmationMessage: string;
}

export const DEFAULT_CONFIRMATION = "Thank you. We have received your message.";

/** A fresh key: the service accepts any version 4 uuid. */
export function newKey(): string {
  return crypto.randomUUID();
}

export function newOption(label: string): BuilderOption {
  return { id: newKey(), value: label, label };
}

/** A new field of a type with the defaults the form service would give it, and no date kind. */
export function newField(type: FieldType, label = ""): BuilderField {
  const base: BuilderField = {
    key: newKey(),
    type,
    label: label === "" ? FIELD_TYPE_LABELS[type] : label,
    help: "",
    placeholder: "",
    required: false,
    width: "full",
    classification: "confidential",
    options: [],
    columns: [],
    layout: {},
    fields: [],
  };
  switch (type) {
    case "title":
      return { ...base, layout: { size: 2, align: "left" } };
    case "section":
      return {
        ...base,
        layout: { columns: 1, tabletColumns: 1, mobileColumns: 1, direction: "row" },
      };
    case "dropdown":
    case "radio":
      return { ...base, options: [newOption("Option 1")] };
    case "repeater":
      return { ...base, columns: [newColumn("text", "Column 1")] };
    default:
      return base;
  }
}

export function newColumn(type: ColumnType, label = "Column"): BuilderColumn {
  return {
    key: newKey(),
    type,
    label,
    required: false,
    options: type === "dropdown" ? [newOption("Option 1")] : [],
  };
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toOptions(value: unknown): BuilderOption[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isRecord).map((item) => ({
    id: newKey(),
    value: text(item.value),
    label: text(item.label),
  }));
}

function oneOf<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return typeof value === "string" && (list as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

function toColumn(raw: Record<string, unknown>): BuilderColumn {
  const type = oneOf(COLUMN_TYPES, raw.type) ?? "text";
  const dateKind = oneOf(["date_of_birth", "other"] as const, raw.dateKind);
  return {
    key: text(raw.key),
    type,
    label: text(raw.label),
    required: raw.required === true,
    options: toOptions(raw.options),
    ...(typeof raw.maxLength === "number" ? { maxLength: raw.maxLength } : {}),
    ...(dateKind !== undefined ? { dateKind } : {}),
  };
}

function toLayout(raw: unknown): BuilderLayout {
  if (!isRecord(raw)) {
    return {};
  }
  const out: { -readonly [K in keyof BuilderLayout]: BuilderLayout[K] } = {};
  for (const name of ["size", "columns", "tabletColumns", "mobileColumns"] as const) {
    if (typeof raw[name] === "number") {
      out[name] = raw[name];
    }
  }
  const align = oneOf(["left", "center", "right"] as const, raw.align);
  if (align !== undefined) {
    out.align = align;
  }
  const direction = oneOf(["row", "column"] as const, raw.direction);
  if (direction !== undefined) {
    out.direction = direction;
  }
  return out;
}

/** A stored rule. A rule that is not understood is left out, so the element shows as it always did. */
function toRule(raw: unknown): BuilderRule | undefined {
  if (!isRecord(raw) || typeof raw.field !== "string") {
    return undefined;
  }
  const operator = oneOf(Object.values(RULE_OPERATORS), raw.operator);
  if (operator === undefined || !Array.isArray(raw.values)) {
    return undefined;
  }
  return {
    field: raw.field,
    operator,
    values: raw.values.filter((value): value is string => typeof value === "string"),
  };
}

function toField(raw: Record<string, unknown>): BuilderField {
  const type = oneOf(KNOWN_FIELD_TYPES, raw.type) ?? "text";
  const mapping = oneOf(["full_name", "address", "email", "phone"] as const, raw.mapping);
  const dateKind = oneOf(["date_of_birth", "other"] as const, raw.dateKind);
  const visibleWhen = toRule(raw.visibleWhen);
  return {
    key: text(raw.key),
    type,
    label: text(raw.label),
    help: text(raw.help),
    placeholder: text(raw.placeholder),
    required: raw.required === true,
    width: raw.width === "half" ? "half" : "full",
    classification: raw.classification === "restricted" ? "restricted" : "confidential",
    ...(mapping !== undefined ? { mapping } : {}),
    options: toOptions(raw.options),
    ...(typeof raw.maxLength === "number" ? { maxLength: raw.maxLength } : {}),
    ...(dateKind !== undefined ? { dateKind } : {}),
    columns: Array.isArray(raw.columns) ? raw.columns.filter(isRecord).map(toColumn) : [],
    layout: toLayout(raw.layout),
    ...(visibleWhen !== undefined ? { visibleWhen } : {}),
    fields: Array.isArray(raw.fields) ? raw.fields.filter(isRecord).map(toField) : [],
  };
}

/** Reads a stored definition into editor state. Anything that is not understood is left out. */
export function toBuilderDefinition(raw: unknown): BuilderDefinition {
  if (!isRecord(raw)) {
    return { fields: [], confirmationMessage: DEFAULT_CONFIRMATION };
  }
  return {
    fields: Array.isArray(raw.fields) ? raw.fields.filter(isRecord).map(toField) : [],
    confirmationMessage:
      typeof raw.confirmationMessage === "string" && raw.confirmationMessage !== ""
        ? raw.confirmationMessage
        : DEFAULT_CONFIRMATION,
  };
}

function wireOptions(options: readonly BuilderOption[]) {
  return options.map((option) => ({ value: option.value, label: option.label }));
}

function wireColumn(column: BuilderColumn) {
  return {
    key: column.key,
    type: column.type,
    label: column.label,
    required: column.required,
    ...(column.type === "dropdown" ? { options: wireOptions(column.options) } : {}),
    ...(column.type === "text" && column.maxLength !== undefined
      ? { maxLength: column.maxLength }
      : {}),
    ...(column.type === "date" && column.dateKind !== undefined
      ? { dateKind: column.dateKind }
      : {}),
  };
}

function wireRule(field: BuilderField): Record<string, unknown> {
  const rule = field.visibleWhen;
  return rule === undefined
    ? {}
    : {
        visibleWhen: {
          field: rule.field,
          operator: rule.operator,
          values: [...rule.values],
        },
      };
}

function wireField(field: BuilderField): Record<string, unknown> {
  const { key, type, label } = field;
  if (type === "title") {
    return { key, type, label, layout: field.layout, ...wireRule(field) };
  }
  if (type === "section") {
    return {
      key,
      type,
      label,
      layout: field.layout,
      ...wireRule(field),
      fields: field.fields.map(wireField),
    };
  }
  const wire: Record<string, unknown> = {
    key,
    type,
    label,
    required: field.required,
    width: field.width,
    classification: CLASSES_BY_TYPE[type].includes(field.classification)
      ? field.classification
      : "confidential",
  };
  if (field.help !== "") {
    wire.help = field.help;
  }
  if (field.placeholder !== "") {
    wire.placeholder = field.placeholder;
  }
  if (field.mapping !== undefined && MAPPINGS_BY_TYPE[type].includes(field.mapping)) {
    wire.mapping = field.mapping;
  }
  if ((type === "text" || type === "textarea") && field.maxLength !== undefined) {
    wire.maxLength = field.maxLength;
  }
  if (type === "date" && field.dateKind !== undefined) {
    wire.dateKind = field.dateKind;
  }
  if (type === "dropdown" || type === "radio") {
    wire.options = wireOptions(field.options);
  }
  if (type === "checkbox" && field.options.length > 0) {
    wire.options = wireOptions(field.options);
  }
  if (type === "repeater") {
    wire.columns = field.columns.map(wireColumn);
  }
  return { ...wire, ...wireRule(field) };
}

/** The definition as the save routes take it: only the properties each type allows. */
export function toWireDefinition(definition: BuilderDefinition): Record<string, unknown> {
  return {
    fields: definition.fields.map(wireField),
    confirmationMessage: definition.confirmationMessage,
  };
}

export interface FormVersionView {
  readonly definition: unknown;
  readonly settings: unknown;
}

/** What a form does with an answer: whether it adds a contact, and which email field gets a receipt. */
export interface FormSettingsValue {
  readonly saveContacts: boolean;
  readonly confirmationFieldKey: string | null;
}

export const DEFAULT_SETTINGS: FormSettingsValue = {
  saveContacts: true,
  confirmationFieldKey: null,
};

/** Reads stored settings into editor state; anything not understood falls back to the default. */
export function toSettingsValue(raw: unknown): FormSettingsValue {
  if (!isRecord(raw)) {
    return DEFAULT_SETTINGS;
  }
  return {
    saveContacts: raw.saveContacts === false ? false : true,
    confirmationFieldKey:
      typeof raw.confirmationFieldKey === "string" ? raw.confirmationFieldKey : null,
  };
}

export interface FormDetail {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly status: FormStatus;
  readonly rowVersion: number;
  readonly draft: FormVersionView | null;
  readonly published: FormVersionView | null;
  /** The staff who are emailed about a new enquiry: user ids only. */
  readonly recipientUserIds?: readonly string[];
  /**
   * The server takes uploads (the wire name). Absent or false: the builder does not offer the file
   * type, and a file field already in the draft is shown with a note.
   */
  readonly uploads_available?: boolean;
}

function isVersion(value: unknown): value is FormVersionView {
  return isRecord(value) && isRecord(value.definition);
}

function isDetail(value: unknown): value is FormDetail {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.title === "string" &&
    (value.description === null || typeof value.description === "string") &&
    typeof value.status === "string" &&
    (FORM_STATUSES as readonly string[]).includes(value.status) &&
    typeof value.rowVersion === "number" &&
    (value.draft === null || isVersion(value.draft)) &&
    (value.published === null || isVersion(value.published))
  );
}

export interface FormDraftInput {
  readonly title: string;
  readonly description: string;
  readonly definition: BuilderDefinition;
  readonly settings: FormSettingsValue;
  readonly recipientUserIds: readonly string[];
}

function toWireSettings(settings: FormSettingsValue): Record<string, unknown> {
  return {
    saveContacts: settings.saveContacts,
    confirmationFieldKey: settings.confirmationFieldKey,
  };
}

export const getForm = (communitySlug: string, formId: string, isCurrent: IsCurrent) =>
  call("get", { communitySlug, formId }, isDetail, isCurrent);

export const createFormDraft = (
  communitySlug: string,
  input: FormDraftInput,
  isCurrent: IsCurrent,
) =>
  call(
    "create",
    {
      communitySlug,
      title: input.title,
      description: input.description === "" ? null : input.description,
      definition: toWireDefinition(input.definition),
      settings: toWireSettings(input.settings),
      recipientUserIds: input.recipientUserIds,
    },
    isDetail,
    isCurrent,
  );

export const saveFormDraft = (
  communitySlug: string,
  formId: string,
  expectedRowVersion: number,
  input: FormDraftInput,
  isCurrent: IsCurrent,
) =>
  call(
    "save-draft",
    {
      communitySlug,
      formId,
      expectedRowVersion,
      title: input.title,
      description: input.description === "" ? null : input.description,
      definition: toWireDefinition(input.definition),
      settings: toWireSettings(input.settings),
      recipientUserIds: input.recipientUserIds,
    },
    isDetail,
    isCurrent,
  );

export const publishForm = (
  communitySlug: string,
  formId: string,
  expectedRowVersion: number,
  isCurrent: IsCurrent,
) => call("publish", { communitySlug, formId, expectedRowVersion }, isDetail, isCurrent);

// ---- Settings: recipients and website addresses ------------------------------------------------

export interface RecipientCandidate {
  readonly userId: string;
  readonly name: string;
}

function isCandidates(value: unknown): value is { candidates: RecipientCandidate[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.candidates) &&
    value.candidates.every(
      (item) => isRecord(item) && typeof item.userId === "string" && typeof item.name === "string",
    )
  );
}

function isOrigins(value: unknown): value is { origins: string[] } {
  return (
    isRecord(value) &&
    Array.isArray(value.origins) &&
    value.origins.every((item) => typeof item === "string")
  );
}

/** The staff who may be picked to be emailed: only what the route returns is ever offered. */
export const getRecipientCandidates = (communitySlug: string, isCurrent: IsCurrent) =>
  call("recipient-candidates", { communitySlug }, isCandidates, isCurrent);

export const getOrigins = (communitySlug: string, isCurrent: IsCurrent) =>
  call("origins/get", { communitySlug }, isOrigins, isCurrent);

export const saveOrigins = (
  communitySlug: string,
  origins: readonly string[],
  isCurrent: IsCurrent,
) => call("origins/save", { communitySlug, origins }, isOrigins, isCurrent);

export const ORIGIN_MAX = 200;

/**
 * An address a website may send this community's forms from: an https origin and nothing else, so
 * no path, query, fragment or sign-in part. Returns the normalised origin, or null when refused.
 */
export function normaliseOrigin(input: string): string | null {
  const text = input.trim();
  if (text === "" || text.length > ORIGIN_MAX) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.origin === "null") {
    return null;
  }
  return text.toLowerCase() === url.origin ? url.origin : null;
}
