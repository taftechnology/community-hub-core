import type {
  FieldLayout,
  FieldOption,
  FormDefinition,
  FormField,
  RepeaterColumn,
  VisibleWhen,
} from "./field-types.js";
import { FILE_EXTENSIONS, FILE_MAX_BYTES } from "./limits.js";

export interface PublicColumn {
  key: string;
  type: RepeaterColumn["type"];
  label: string;
  required: boolean;
  options?: { value: string; label: string }[];
  max_length?: number;
}

export interface PublicField {
  key: string;
  type: FormField["type"];
  label: string;
  help?: string;
  placeholder?: string;
  required: boolean;
  width: "full" | "half";
  options?: { value: string; label: string }[];
  max_length?: number;
  columns?: PublicColumn[];
  layout?: FieldLayout;
  fields?: PublicField[];
  /** A file item only: the accepted extensions and the byte limit (fixed rules). */
  accept?: string[];
  max_bytes?: number;
  /** The rule that shows this element (snake_case, same shape as the stored rule). */
  visible_when?: { field: string; operator: "equals" | "includes"; values: string[] } | undefined;
}

export interface PublicSchema {
  form: { slug: string; title: string; description: string | null };
  version: number;
  /** 2 since the conditional logic and file fields: a lower version cannot hide what it does not know. */
  schema_version: 2;
  asks_under_18: true;
  confirmation_message: string;
  fields: PublicField[];
}

function options(
  list: readonly FieldOption[] | undefined,
): { value: string; label: string }[] | undefined {
  return list === undefined ? undefined : list.map((o) => ({ value: o.value, label: o.label }));
}

function layout(value: FieldLayout | undefined): FieldLayout | undefined {
  if (value === undefined) {
    return undefined;
  }
  const out: { -readonly [K in keyof FieldLayout]: FieldLayout[K] } = {};
  if (value.size !== undefined) out.size = value.size;
  if (value.align !== undefined) out.align = value.align;
  if (value.columns !== undefined) out.columns = value.columns;
  if (value.tabletColumns !== undefined) out.tabletColumns = value.tabletColumns;
  if (value.mobileColumns !== undefined) out.mobileColumns = value.mobileColumns;
  if (value.direction !== undefined) out.direction = value.direction;
  return out;
}

function projectColumn(column: RepeaterColumn): PublicColumn {
  const out: PublicColumn = {
    key: column.key,
    type: column.type,
    label: column.label,
    required: column.required === true,
  };
  const opts = options(column.options);
  if (opts !== undefined) out.options = opts;
  if (column.maxLength !== undefined) out.max_length = column.maxLength;
  return out;
}

function visibleWhen(rule: VisibleWhen): PublicField["visible_when"] {
  return { field: rule.field, operator: rule.operator, values: [...rule.values] };
}

/** A file item: exactly the public facts and the fixed rules, never a bucket, key or policy. */
function projectFile(field: FormField): PublicField {
  const out: PublicField = {
    key: field.key,
    type: "file",
    label: field.label,
    required: field.required === true,
    width: field.width ?? "full",
    accept: [...FILE_EXTENSIONS],
    max_bytes: FILE_MAX_BYTES,
  };
  if (field.help !== undefined) out.help = field.help;
  if (field.visibleWhen !== undefined) out.visible_when = visibleWhen(field.visibleWhen);
  return out;
}

function projectField(field: FormField): PublicField {
  if (field.type === "file") {
    return projectFile(field);
  }
  const out: PublicField = {
    key: field.key,
    type: field.type,
    label: field.label,
    required: field.required === true,
    width: field.width ?? "full",
  };
  if (field.help !== undefined) out.help = field.help;
  if (field.placeholder !== undefined) out.placeholder = field.placeholder;
  if (field.visibleWhen !== undefined) out.visible_when = visibleWhen(field.visibleWhen);
  const opts = options(field.options);
  if (opts !== undefined) out.options = opts;
  if (field.maxLength !== undefined) out.max_length = field.maxLength;
  if (field.columns !== undefined) out.columns = field.columns.map(projectColumn);
  const lay = layout(field.layout);
  if (lay !== undefined) out.layout = lay;
  if (field.fields !== undefined) out.fields = field.fields.map(projectField);
  return out;
}

/**
 * The public schema of a published version, built from an explicit allow-list. Each property is
 * copied by name, never spread, so a stored property that is not listed (classification, mapping,
 * date kind, recipients, settings, status, an id, the website addresses) cannot reach a visitor.
 */
export function projectPublicSchema(
  form: { readonly slug: string; readonly title: string; readonly description: string | null },
  version: { readonly number: number; readonly definition: FormDefinition },
): PublicSchema {
  return {
    form: { slug: form.slug, title: form.title, description: form.description },
    version: version.number,
    schema_version: 2,
    asks_under_18: true,
    confirmation_message: version.definition.confirmationMessage,
    fields: version.definition.fields.map(projectField),
  };
}
