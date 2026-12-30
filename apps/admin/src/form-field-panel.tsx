import {
  Button,
  Checkbox,
  Field,
  Input,
  Panel,
  Select,
  SortableList,
  Switch,
} from "@community-hub/ui";
import type { ReactNode } from "react";

import {
  CLASSES_BY_TYPE,
  COLUMN_TYPES,
  COLUMN_TYPE_LABELS,
  DATE_KIND_LABELS,
  FIELD_TYPE_LABELS,
  FORM_LIMITS,
  MAPPINGS_BY_TYPE,
  MAPPING_LABELS,
  newColumn,
  newOption,
  type BuilderColumn,
  type BuilderField,
  type BuilderLayout,
  type BuilderOption,
  type BuilderRule,
  type ColumnType,
  type ContactMapping,
  type DateKind,
} from "./forms-api";
import { labelOf, ruleOperatorFor, ruleValuesFor } from "./form-rules";
import { OPERATOR_WORDS } from "./rule-labels";

// The properties of one field of a form, for the builder. Everything is controlled: the panel holds
// no state of its own and hands each change up as a whole new field. A date field and a repeating
// group's date column start with no kind chosen, and nothing here fills one in.

const TEXT = {
  dateKindHelp: "Choose Date of birth for any person's birthday.",
  dateKindChoose: "Choose…",
  mappedNotRestricted: "Remove the contact mapping to make this field restricted.",
  restrictedNotMapped: "A restricted field cannot be mapped to a contact.",
  nameMapping: "A name field fills the contact's given and family name when you save to contacts.",
  fileHelp: "Large Word and Excel files with many parts may be refused; save as PDF.",
  uploadsOff:
    "Uploads are switched off on this server, so visitors cannot send this file and publishing is refused.",
  unavailableSource: "Unavailable question (choose another or Always shown)",
} as const;

/** The id of a control in the panel; the builder uses it to move focus to a field in error. */
export function controlId(key: string, property: string): string {
  return `ff-${key}-${property}`;
}

/** The mappings other fields of the same form already use, with `name` for a confidential name field. */
export type UsedMappings = ReadonlySet<ContactMapping | "name">;

export interface FormFieldPanelProps {
  readonly field: BuilderField;
  readonly usedMappings: UsedMappings;
  /** Messages by field or column key. */
  readonly errors: Readonly<Record<string, string>>;
  /** The earlier fields this one may name in its show-when rule (the builder decides which). */
  readonly sources?: readonly BuilderField[];
  /** True when the server is known to take no uploads: a file field then shows a note. */
  readonly uploadsOff?: boolean;
  readonly onChange: (next: BuilderField) => void;
  readonly onDuplicate: () => void;
  readonly onDelete: () => void;
}

type Writable<T> = { -readonly [K in keyof T]: T[K] };

/** A copy of the field without one optional property. */
function without<K extends keyof BuilderField>(field: BuilderField, name: K): BuilderField {
  const copy: Writable<BuilderField> = { ...field };
  delete copy[name];
  return copy;
}

function withoutColumn<K extends keyof BuilderColumn>(
  column: BuilderColumn,
  name: K,
): BuilderColumn {
  const copy: Writable<BuilderColumn> = { ...column };
  delete copy[name];
  return copy;
}

function counts(max: number): ReactNode[] {
  return Array.from({ length: max }, (_, index) => (
    <option key={index + 1} value={String(index + 1)}>
      {String(index + 1)}
    </option>
  ));
}

interface OptionsEditorProps {
  /** Names the list and its buttons, for example " of column 2". */
  readonly suffix: string;
  readonly options: readonly BuilderOption[];
  readonly onChange: (next: readonly BuilderOption[]) => void;
}

function OptionsEditor({ suffix, options, onChange }: OptionsEditorProps) {
  return (
    <div className="grid gap-2">
      <SortableList
        label={`Options${suffix}`}
        items={options.map((option, index) => ({
          id: option.id,
          label: `Option ${String(index + 1)}`,
          content: (
            <span className="inline-flex items-center gap-2">
              <Input
                aria-label={`Option ${String(index + 1)} label${suffix}`}
                value={option.label}
                maxLength={FORM_LIMITS.option}
                onChange={(event) => {
                  const label = event.target.value;
                  onChange(
                    options.map((item) =>
                      item.id === option.id ? { ...item, label, value: label } : item,
                    ),
                  );
                }}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                aria-label={`Remove option ${String(index + 1)}${suffix}`}
                onClick={() => {
                  onChange(options.filter((item) => item.id !== option.id));
                }}
              >
                Remove
              </Button>
            </span>
          ),
        }))}
        onReorder={(ids) => {
          onChange(ids.flatMap((id) => options.filter((option) => option.id === id)));
        }}
      />
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={options.length >= FORM_LIMITS.options}
          aria-label={suffix === "" ? "Add option" : `Add option${suffix}`}
          onClick={() => {
            onChange([...options, newOption(`Option ${String(options.length + 1)}`)]);
          }}
        >
          Add option
        </Button>
      </div>
    </div>
  );
}

function DateKindSelect(props: {
  readonly id: string;
  readonly label: string;
  readonly value: DateKind | undefined;
  readonly error: string | undefined;
  readonly onChange: (next: DateKind | undefined) => void;
}) {
  return (
    <Field
      label={props.label}
      help={TEXT.dateKindHelp}
      {...(props.error ? { error: props.error } : {})}
      // The builder's error summary announces this one.
      announceError={false}
    >
      <Select
        id={props.id}
        value={props.value ?? ""}
        onChange={(event) => {
          const value = event.target.value;
          props.onChange(value === "" ? undefined : (value as DateKind));
        }}
      >
        <option value="">{TEXT.dateKindChoose}</option>
        {(Object.keys(DATE_KIND_LABELS) as DateKind[]).map((kind) => (
          <option key={kind} value={kind}>
            {DATE_KIND_LABELS[kind]}
          </option>
        ))}
      </Select>
    </Field>
  );
}

function maxLengthOf(value: string, ceiling: number): number | undefined {
  if (value === "") {
    return undefined;
  }
  const number = Math.trunc(Number(value));
  return Number.isFinite(number) && number >= 1 ? Math.min(number, ceiling) : undefined;
}

function ColumnEditor(props: {
  readonly column: BuilderColumn;
  readonly number: number;
  readonly canRemove: boolean;
  readonly error: string | undefined;
  readonly onChange: (next: BuilderColumn) => void;
  readonly onRemove: () => void;
}) {
  const { column, number, canRemove, error, onChange, onRemove } = props;
  const at = ` of column ${String(number)}`;
  return (
    <fieldset className="grid gap-3 rounded-lg border border-border p-3">
      <legend className="px-1 text-sm font-semibold">{`Column ${String(number)}`}</legend>
      <Field label={`Label${at}`}>
        <Input
          id={controlId(column.key, "label")}
          value={column.label}
          maxLength={FORM_LIMITS.label}
          onChange={(event) => {
            onChange({ ...column, label: event.target.value });
          }}
        />
      </Field>
      <Field label={`Type${at}`}>
        <Select
          id={controlId(column.key, "type")}
          value={column.type}
          onChange={(event) => {
            const type = event.target.value as ColumnType;
            let next: BuilderColumn = { ...column, type };
            if (type !== "dropdown") {
              next = { ...next, options: [] };
            } else if (column.options.length === 0) {
              next = { ...next, options: [newOption("Option 1")] };
            }
            if (type !== "text") {
              next = withoutColumn(next, "maxLength");
            }
            if (type !== "date") {
              next = withoutColumn(next, "dateKind");
            }
            onChange(next);
          }}
        >
          {COLUMN_TYPES.map((type) => (
            <option key={type} value={type}>
              {COLUMN_TYPE_LABELS[type]}
            </option>
          ))}
        </Select>
      </Field>
      <Switch
        label={`Required${at}`}
        checked={column.required}
        onChange={(event) => {
          onChange({ ...column, required: event.target.checked });
        }}
      />
      {column.type === "text" ? (
        <Field label={`Longest answer${at}`}>
          <Input
            type="number"
            min={1}
            max={FORM_LIMITS.textMax}
            value={column.maxLength === undefined ? "" : String(column.maxLength)}
            onChange={(event) => {
              const maxLength = maxLengthOf(event.target.value, FORM_LIMITS.textMax);
              onChange(
                maxLength === undefined
                  ? withoutColumn(column, "maxLength")
                  : { ...column, maxLength },
              );
            }}
          />
        </Field>
      ) : null}
      {column.type === "date" ? (
        <DateKindSelect
          id={controlId(column.key, "dateKind")}
          label={`Kind of date for column ${String(number)}`}
          value={column.dateKind}
          error={error}
          onChange={(dateKind) => {
            onChange(
              dateKind === undefined ? withoutColumn(column, "dateKind") : { ...column, dateKind },
            );
          }}
        />
      ) : null}
      {column.type === "dropdown" ? (
        <OptionsEditor
          suffix={at}
          options={column.options}
          onChange={(options) => {
            onChange({ ...column, options });
          }}
        />
      ) : null}
      {error !== undefined && column.type !== "date" ? (
        <p className="m-0 text-sm text-destructive-ink">{error}</p>
      ) : null}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!canRemove}
          aria-label={`Remove column ${String(number)}`}
          onClick={onRemove}
        >
          Remove column
        </Button>
      </div>
    </fieldset>
  );
}

function LayoutSelect(props: {
  readonly label: string;
  readonly id: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly children: ReactNode;
}) {
  return (
    <Field label={props.label}>
      <Select
        id={props.id}
        value={props.value}
        onChange={(event) => {
          props.onChange(event.target.value);
        }}
      >
        {props.children}
      </Select>
    </Field>
  );
}

/** "Show this only when": one earlier source, and the answers that show the field. */
function RuleEditor(props: {
  readonly field: BuilderField;
  readonly sources: readonly BuilderField[];
  readonly onChange: (rule: BuilderRule | undefined) => void;
}) {
  const { field, sources, onChange } = props;
  const rule = field.visibleWhen;
  const source = rule === undefined ? undefined : sources.find((item) => item.key === rule.field);
  return (
    <div className="grid gap-3 border-t border-border pt-3">
      <Field label="Show this only when">
        <Select
          id={controlId(field.key, "ruleSource")}
          value={rule?.field ?? ""}
          onChange={(event) => {
            const next = sources.find((item) => item.key === event.target.value);
            onChange(
              next === undefined
                ? undefined
                : { field: next.key, operator: ruleOperatorFor(next), values: [] },
            );
          }}
        >
          <option value="">Always shown</option>
          {rule !== undefined && source === undefined ? (
            <option value={rule.field} disabled>
              {TEXT.unavailableSource}
            </option>
          ) : null}
          {sources.map((item) => (
            <option key={item.key} value={item.key}>
              {labelOf(item)}
            </option>
          ))}
        </Select>
      </Field>
      {rule !== undefined && source !== undefined ? (
        <fieldset className="grid gap-2">
          <legend className="text-sm font-semibold">
            {`Answer ${OPERATOR_WORDS[ruleOperatorFor(source)]} one of these`}
          </legend>
          {ruleValuesFor(source).map((option) => (
            <Checkbox
              key={option.value}
              label={option.label}
              checked={rule.values.includes(option.value)}
              onChange={(event) => {
                const values = ruleValuesFor(source)
                  .map((item) => item.value)
                  .filter((value) =>
                    value === option.value ? event.target.checked : rule.values.includes(value),
                  );
                onChange({ field: source.key, operator: ruleOperatorFor(source), values });
              }}
            />
          ))}
          {rule.values.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">
              Choose at least one answer, or choose Always shown.
            </p>
          ) : null}
        </fieldset>
      ) : null}
    </div>
  );
}

export function FormFieldPanel({
  field,
  usedMappings,
  errors,
  sources = [],
  uploadsOff = false,
  onChange,
  onDuplicate,
  onDelete,
}: FormFieldPanelProps) {
  const { type } = field;
  const answerable = type !== "title" && type !== "section";
  const mappings = MAPPINGS_BY_TYPE[type];
  const classes = CLASSES_BY_TYPE[type];
  const set = (patch: Partial<Writable<BuilderField>>) => {
    onChange({ ...field, ...patch });
  };
  const layout = field.layout;
  const setLayout = (patch: BuilderLayout) => {
    set({ layout: { ...layout, ...patch } });
  };
  const restricted = field.classification === "restricted";
  const mapped = field.mapping !== undefined;
  const hasText = type === "text" || type === "textarea";
  const placeholderTypes = ["text", "email", "phone", "textarea"];
  const hasOptions = type === "dropdown" || type === "radio" || type === "checkbox";

  return (
    <Panel title="Field settings" level={3}>
      <div className="grid gap-3" data-field-type={type}>
        <p className="m-0 text-sm text-muted-foreground">{FIELD_TYPE_LABELS[type]}</p>
        {type === "file" ? (
          <>
            <p className="m-0 text-sm text-muted-foreground">{TEXT.fileHelp}</p>
            {uploadsOff ? <p className="m-0 text-sm font-medium">{TEXT.uploadsOff}</p> : null}
          </>
        ) : null}
        <Field
          label="Label"
          {...(errors[field.key] !== undefined && type !== "date"
            ? { error: errors[field.key]! }
            : {})}
          // The builder's error summary announces this one.
          announceError={false}
        >
          <Input
            id={controlId(field.key, "label")}
            value={field.label}
            maxLength={FORM_LIMITS.label}
            onChange={(event) => {
              set({ label: event.target.value });
            }}
          />
        </Field>

        {type === "title" ? (
          <>
            <LayoutSelect
              label="Heading size"
              id={controlId(field.key, "size")}
              value={String(layout.size ?? 2)}
              onChange={(value) => {
                setLayout({ size: Number(value) });
              }}
            >
              {counts(6)}
            </LayoutSelect>
            <LayoutSelect
              label="Alignment"
              id={controlId(field.key, "align")}
              value={layout.align ?? "left"}
              onChange={(value) => {
                setLayout({ align: value as "left" | "center" | "right" });
              }}
            >
              <option value="left">Left</option>
              <option value="center">Centre</option>
              <option value="right">Right</option>
            </LayoutSelect>
          </>
        ) : null}

        {type === "section" ? (
          <>
            <LayoutSelect
              label="Columns on desktop"
              id={controlId(field.key, "columns")}
              value={String(layout.columns ?? 1)}
              onChange={(value) => {
                setLayout({ columns: Number(value) });
              }}
            >
              {counts(4)}
            </LayoutSelect>
            <LayoutSelect
              label="Columns on tablet"
              id={controlId(field.key, "tabletColumns")}
              value={String(layout.tabletColumns ?? 1)}
              onChange={(value) => {
                setLayout({ tabletColumns: Number(value) });
              }}
            >
              {counts(4)}
            </LayoutSelect>
            <LayoutSelect
              label="Columns on mobile"
              id={controlId(field.key, "mobileColumns")}
              value={String(layout.mobileColumns ?? 1)}
              onChange={(value) => {
                setLayout({ mobileColumns: Number(value) });
              }}
            >
              {counts(4)}
            </LayoutSelect>
            <LayoutSelect
              label="Direction"
              id={controlId(field.key, "direction")}
              value={layout.direction ?? "row"}
              onChange={(value) => {
                setLayout({ direction: value as "row" | "column" });
              }}
            >
              <option value="row">Across, then down</option>
              <option value="column">Down, then across</option>
            </LayoutSelect>
          </>
        ) : null}

        {answerable ? (
          <>
            <Field label="Help text">
              <Input
                id={controlId(field.key, "help")}
                value={field.help}
                maxLength={FORM_LIMITS.help}
                onChange={(event) => {
                  set({ help: event.target.value });
                }}
              />
            </Field>
            {placeholderTypes.includes(type) ? (
              <Field label="Placeholder">
                <Input
                  id={controlId(field.key, "placeholder")}
                  value={field.placeholder}
                  maxLength={FORM_LIMITS.placeholder}
                  onChange={(event) => {
                    set({ placeholder: event.target.value });
                  }}
                />
              </Field>
            ) : null}
            <Switch
              label="Required"
              checked={field.required}
              onChange={(event) => {
                set({ required: event.target.checked });
              }}
            />
            <Field label="Width">
              <Select
                id={controlId(field.key, "width")}
                value={field.width}
                onChange={(event) => {
                  set({ width: event.target.value === "half" ? "half" : "full" });
                }}
              >
                <option value="full">Full width</option>
                <option value="half">Half width</option>
              </Select>
            </Field>
            <Field
              label="Who can read the answer"
              {...(mapped && classes.includes("restricted")
                ? { help: TEXT.mappedNotRestricted }
                : {})}
            >
              <Select
                id={controlId(field.key, "classification")}
                value={
                  classes.includes(field.classification) ? field.classification : "confidential"
                }
                onChange={(event) => {
                  set({
                    classification:
                      event.target.value === "restricted" ? "restricted" : "confidential",
                  });
                }}
              >
                <option value="confidential">Confidential</option>
                {classes.includes("restricted") ? (
                  <option value="restricted" disabled={mapped}>
                    Restricted (only people allowed to read restricted details)
                  </option>
                ) : null}
              </Select>
            </Field>
            {mappings.length > 0 ? (
              <Field
                label="Contact mapping"
                {...(restricted ? { help: TEXT.restrictedNotMapped } : {})}
              >
                <Select
                  id={controlId(field.key, "mapping")}
                  value={restricted ? "" : (field.mapping ?? "")}
                  disabled={restricted}
                  onChange={(event) => {
                    const value = event.target.value;
                    onChange(
                      value === ""
                        ? without(field, "mapping")
                        : { ...field, mapping: value as ContactMapping },
                    );
                  }}
                >
                  <option value="">None</option>
                  {mappings.map((mapping) => {
                    const taken = usedMappings.has(mapping) && field.mapping !== mapping;
                    return (
                      <option key={mapping} value={mapping} disabled={taken}>
                        {taken
                          ? `${MAPPING_LABELS[mapping]} (used by another field)`
                          : MAPPING_LABELS[mapping]}
                      </option>
                    );
                  })}
                </Select>
              </Field>
            ) : null}
            {type === "name" ? (
              <p className="m-0 text-sm text-muted-foreground">{TEXT.nameMapping}</p>
            ) : null}
          </>
        ) : null}

        {hasText ? (
          <Field label="Longest answer">
            <Input
              id={controlId(field.key, "maxLength")}
              type="number"
              min={1}
              max={type === "text" ? FORM_LIMITS.textMax : FORM_LIMITS.textareaMax}
              value={field.maxLength === undefined ? "" : String(field.maxLength)}
              onChange={(event) => {
                const maxLength = maxLengthOf(
                  event.target.value,
                  type === "text" ? FORM_LIMITS.textMax : FORM_LIMITS.textareaMax,
                );
                onChange(
                  maxLength === undefined ? without(field, "maxLength") : { ...field, maxLength },
                );
              }}
            />
          </Field>
        ) : null}

        {type === "date" ? (
          <DateKindSelect
            id={controlId(field.key, "dateKind")}
            label="Kind of date"
            value={field.dateKind}
            error={errors[field.key]}
            onChange={(dateKind) => {
              onChange(
                dateKind === undefined ? without(field, "dateKind") : { ...field, dateKind },
              );
            }}
          />
        ) : null}

        {hasOptions ? (
          <OptionsEditor
            suffix=""
            options={field.options}
            onChange={(options) => {
              set({ options });
            }}
          />
        ) : null}

        {type === "repeater" ? (
          <div className="grid gap-3">
            <SortableList
              label="Columns"
              items={field.columns.map((column, index) => ({
                id: column.key,
                label: column.label === "" ? `Column ${String(index + 1)}` : column.label,
              }))}
              onReorder={(ids) => {
                set({ columns: ids.flatMap((id) => field.columns.filter((c) => c.key === id)) });
              }}
            />
            {field.columns.map((column, index) => (
              <ColumnEditor
                key={column.key}
                column={column}
                number={index + 1}
                canRemove={field.columns.length > 1}
                error={errors[column.key]}
                onChange={(next) => {
                  set({ columns: field.columns.map((c) => (c.key === column.key ? next : c)) });
                }}
                onRemove={() => {
                  set({ columns: field.columns.filter((c) => c.key !== column.key) });
                }}
              />
            ))}
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={field.columns.length >= FORM_LIMITS.columns}
                onClick={() => {
                  set({
                    columns: [
                      ...field.columns,
                      newColumn("text", `Column ${String(field.columns.length + 1)}`),
                    ],
                  });
                }}
              >
                Add column
              </Button>
            </div>
          </div>
        ) : null}

        <RuleEditor
          field={field}
          sources={sources}
          onChange={(rule) => {
            onChange(
              rule === undefined ? without(field, "visibleWhen") : { ...field, visibleWhen: rule },
            );
          }}
        />

        <div className="flex flex-wrap gap-2 border-t border-border pt-3">
          <Button type="button" variant="outline" onClick={onDuplicate}>
            Duplicate field
          </Button>
          <Button type="button" variant="destructive" onClick={onDelete}>
            Delete field
          </Button>
        </div>
      </div>
    </Panel>
  );
}
