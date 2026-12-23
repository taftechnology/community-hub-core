import { Checkbox, Field, Input, Select, Textarea } from "@community-hub/ui";
import { visibleKeys } from "@community-hub/forms/visibility";
import { useMemo } from "react";

import { labelOf } from "./form-rules";
import type { BuilderField } from "./forms-api";

// The preview draws the draft from state and makes no request. Which elements show is decided by the
// one evaluator the forms module ships (visibleKeys), the same one the server runs at submit. The
// editor changes the answers to the sources (choices, checklists and consents) to see fields appear.

// The evaluator's own types, read from the same entry, so the admin imports nothing else from forms.
type FormDefinition = Parameters<typeof visibleKeys>[0];
type FormField = FormDefinition["fields"][number];

/** The answers the preview holds, by field key: a string, a list of strings, or a boolean. */
export type PreviewAnswers = Readonly<Record<string, unknown>>;

function toFormField(field: BuilderField): FormField {
  return {
    key: field.key,
    type: field.type,
    label: labelOf(field),
    ...(field.visibleWhen !== undefined ? { visibleWhen: field.visibleWhen } : {}),
    ...(field.options.length > 0
      ? { options: field.options.map((option) => ({ value: option.value, label: option.label })) }
      : {}),
    ...(field.type === "section" ? { fields: field.fields.map(toFormField) } : {}),
  };
}

function previewId(key: string): string {
  return `pv-${key}`;
}

interface PreviewFieldProps {
  readonly field: BuilderField;
  readonly visible: ReadonlySet<string>;
  readonly answers: PreviewAnswers;
  readonly onAnswer: (key: string, value: unknown) => void;
}

/** A consent, or a checkbox with no options: one yes or no. Carries the required mark and the help line. */
function YesNo({ field, answers, onAnswer }: Omit<PreviewFieldProps, "visible">) {
  const helpId = `${previewId(field.key)}-help`;
  return (
    <div className="grid gap-1">
      <Checkbox
        label={
          <>
            {labelOf(field)}
            {field.required ? <span aria-hidden="true"> *</span> : null}
          </>
        }
        aria-describedby={field.help === "" ? undefined : helpId}
        checked={answers[field.key] === true}
        onChange={(event) => {
          onAnswer(field.key, event.target.checked);
        }}
      />
      {field.help === "" ? null : (
        <p id={helpId} className="m-0 text-sm text-muted-foreground">
          {field.help}
        </p>
      )}
    </div>
  );
}

function PreviewField({ field, visible, answers, onAnswer }: PreviewFieldProps) {
  if (!visible.has(field.key)) {
    return null;
  }
  const id = previewId(field.key);
  const help = field.help === "" ? {} : { help: field.help };
  const label = (
    <>
      {labelOf(field)}
      {field.required ? <span aria-hidden="true"> *</span> : null}
    </>
  );
  const helpLine =
    field.help === "" ? null : <p className="m-0 text-sm text-muted-foreground">{field.help}</p>;
  const answer = answers[field.key];
  switch (field.type) {
    case "title": {
      const Tag = `h${String(Math.min(6, (field.layout.size ?? 2) + 1))}` as "h2";
      return (
        <Tag className="m-0 font-semibold" style={{ textAlign: field.layout.align ?? "left" }}>
          {labelOf(field)}
        </Tag>
      );
    }
    case "section":
      return (
        <fieldset className="grid gap-3 rounded-lg border border-border p-3">
          <legend className="px-1 font-semibold">{labelOf(field)}</legend>
          <div
            className="grid gap-3"
            style={{
              gridTemplateColumns: `repeat(${String(field.layout.columns ?? 1)}, minmax(0, 1fr))`,
            }}
          >
            {field.fields.map((inner) => (
              <PreviewField
                key={inner.key}
                field={inner}
                visible={visible}
                answers={answers}
                onAnswer={onAnswer}
              />
            ))}
          </div>
        </fieldset>
      );
    case "name":
      return (
        <fieldset className="grid gap-2">
          <legend className="font-semibold">{label}</legend>
          {helpLine}
          <Input aria-label={`${labelOf(field)}, first name`} disabled placeholder="First name" />
          <Input aria-label={`${labelOf(field)}, last name`} disabled placeholder="Last name" />
        </fieldset>
      );
    case "textarea":
      return (
        <Field label={labelOf(field)} {...help}>
          <Textarea id={id} disabled placeholder={field.placeholder} />
        </Field>
      );
    case "dropdown":
      return (
        <Field label={labelOf(field)} {...help}>
          <Select
            id={id}
            value={typeof answer === "string" ? answer : ""}
            onChange={(event) => {
              onAnswer(field.key, event.target.value === "" ? undefined : event.target.value);
            }}
          >
            <option value="">Choose…</option>
            {field.options.map((option) => (
              <option key={option.id} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
      );
    case "radio":
      return (
        <fieldset className="grid gap-2">
          <legend className="font-semibold">{label}</legend>
          {helpLine}
          {field.options.map((option) => (
            <label
              key={option.id}
              className="flex items-center gap-2 text-sm touch:min-h-(--ch-size-touch)"
            >
              <input
                type="radio"
                name={id}
                value={option.value}
                checked={answer === option.value}
                onChange={() => {
                  onAnswer(field.key, option.value);
                }}
              />
              <span>{option.label}</span>
            </label>
          ))}
        </fieldset>
      );
    case "checkbox":
      if (field.options.length === 0) {
        return <YesNo field={field} answers={answers} onAnswer={onAnswer} />;
      }
      return (
        <fieldset className="grid gap-2">
          <legend className="font-semibold">{label}</legend>
          {helpLine}
          {field.options.map((option) => (
            <Checkbox
              key={option.id}
              label={option.label}
              value={option.value}
              checked={Array.isArray(answer) && answer.includes(option.value)}
              onChange={(event) => {
                const current = Array.isArray(answer)
                  ? answer.filter((item): item is string => typeof item === "string")
                  : [];
                const next = event.target.checked
                  ? [...current, option.value]
                  : current.filter((item) => item !== option.value);
                onAnswer(field.key, next);
              }}
            />
          ))}
        </fieldset>
      );
    case "consent":
      return <YesNo field={field} answers={answers} onAnswer={onAnswer} />;
    case "repeater":
      return (
        <fieldset className="grid gap-2">
          <legend className="font-semibold">{label}</legend>
          {helpLine}
          <div className="grid gap-2 sm:grid-cols-2">
            {field.columns.map((column) => (
              <Field key={column.key} label={column.label}>
                {column.type === "dropdown" ? (
                  <Select id={previewId(column.key)} disabled>
                    <option>Choose…</option>
                    {column.options.map((option) => (
                      <option key={option.id}>{option.label}</option>
                    ))}
                  </Select>
                ) : (
                  <Input
                    id={previewId(column.key)}
                    disabled
                    type={
                      column.type === "date" ? "date" : column.type === "number" ? "number" : "text"
                    }
                  />
                )}
              </Field>
            ))}
          </div>
        </fieldset>
      );
    case "date":
      return (
        <Field label={labelOf(field)} {...help}>
          <Input id={id} type="date" disabled />
        </Field>
      );
    case "file":
      return (
        <Field label={labelOf(field)} {...help}>
          <Input id={id} type="file" disabled />
        </Field>
      );
    default:
      return (
        <Field label={labelOf(field)} {...help}>
          <Input
            id={id}
            disabled
            type={field.type === "email" ? "email" : field.type === "phone" ? "tel" : "text"}
            placeholder={field.placeholder}
          />
        </Field>
      );
  }
}

export interface FormPreviewProps {
  readonly title: string;
  readonly description: string;
  readonly fields: readonly BuilderField[];
  readonly answers: PreviewAnswers;
  readonly onAnswer: (key: string, value: unknown) => void;
}

export function FormPreview({ title, description, fields, answers, onAnswer }: FormPreviewProps) {
  const visible = useMemo(
    () => visibleKeys({ fields: fields.map(toFormField), confirmationMessage: "" }, answers),
    [fields, answers],
  );
  return (
    <section
      aria-label="Preview"
      className="grid gap-4 rounded-lg border border-border bg-card p-4"
    >
      <h2 className="m-0 text-xl font-semibold">{title === "" ? "Untitled form" : title}</h2>
      {description === "" ? null : <p className="m-0">{description}</p>}
      {fields.map((field) => (
        <PreviewField
          key={field.key}
          field={field}
          visible={visible}
          answers={answers}
          onAnswer={onAnswer}
        />
      ))}
    </section>
  );
}
