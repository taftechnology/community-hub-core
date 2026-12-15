import {
  Alert,
  Button,
  ConfirmDialog,
  Field,
  Input,
  Panel,
  Select,
  SortableList,
  Textarea,
} from "@community-hub/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useBlocker } from "react-router";

import { useCommunity } from "./community";
import { controlId, FormFieldPanel, type UsedMappings } from "./form-field-panel";
import { FormSettings } from "./form-settings";
import {
  createFormDraft,
  DEFAULT_CONFIRMATION,
  DEFAULT_SETTINGS,
  FIELD_TYPE_LABELS,
  FIELD_TYPES,
  FORM_LIMITS,
  failureText,
  getForm,
  newField,
  newKey,
  publishForm,
  saveFormDraft,
  toBuilderDefinition,
  toSettingsValue,
  type BuilderColumn,
  type BuilderDefinition,
  type BuilderField,
  type FieldType,
  type FormDetail,
  type FormSettingsValue,
  type IsCurrent,
} from "./forms-api";
import { ScreenTitle } from "./screen-title";

// Forms: the form builder. A palette adds fields, the canvas lists them in order with Move up and
// Move down (no drag), and a panel edits the selected one. Everything is state in this screen, never
// the address bar. Preview draws the draft from this state and makes no request. The service decides
// what is valid: a refusal names the fields that failed, and they are listed in a summary whose
// links move focus to the control to fix.

const TEXT = {
  newTitle: "New form",
  editTitle: "Edit form",
  loading: "Loading form",
  loadFailed: "The form could not be loaded.",
  saveFailed: "The form could not be saved. Try again.",
  publishFailed: "The form could not be published. Try again.",
  saved: "Draft saved.",
  published: "Published.",
  titleRequired: "Enter a form title.",
  duplicateTitle: "Another form already uses that title. Change the title and try again.",
  checkForm: "The form could not be saved. Check it and try again.",
  tooMany: "The form has too many fields. Remove some and try again.",
  empty: "Add a field from the list to start your form.",
  nothingSelected: "Choose a field to change its settings.",
  leaveTitle: "Leave without saving?",
  leaveBody: "Your changes to this form have not been saved.",
} as const;

const FIELD_ERRORS: Readonly<Record<string, string>> = {
  date_kind_required: "Choose what kind of date this is.",
  mapping_restricted: "A restricted field cannot be mapped to a contact.",
  invalid_definition:
    "This field needs attention. Check its label, its options and its contact mapping.",
  form_limit: "This field has too many options or columns.",
};

export interface FormBuilderProps {
  /** The form to edit, or null for a new one. */
  readonly editingId: string | null;
  /** Called when the person goes back to the list. */
  readonly onLeave: () => void;
}

// ---- Pure helpers over the field tree -------------------------------------------------------

type Fields = readonly BuilderField[];

function everyField(fields: Fields): BuilderField[] {
  return fields.flatMap((field) => [field, ...everyField(field.fields)]);
}

function mapField(
  fields: Fields,
  key: string,
  change: (field: BuilderField) => BuilderField | null,
): BuilderField[] {
  const out: BuilderField[] = [];
  for (const field of fields) {
    if (field.key === key) {
      const next = change(field);
      if (next !== null) {
        out.push(next);
      }
      continue;
    }
    out.push(
      field.fields.length > 0 ? { ...field, fields: mapField(field.fields, key, change) } : field,
    );
  }
  return out;
}

/** A copy of a field, and of everything inside it, with new keys. */
function cloneField(field: BuilderField, top: boolean): BuilderField {
  const label = top ? `${field.label} copy`.slice(0, FORM_LIMITS.label) : field.label;
  return {
    ...field,
    key: newKey(),
    label,
    options: field.options.map((option) => ({ ...option, id: newKey() })),
    columns: field.columns.map((column): BuilderColumn => ({
      ...column,
      key: newKey(),
      options: column.options.map((option) => ({ ...option, id: newKey() })),
    })),
    fields: field.fields.map((inner) => cloneField(inner, false)),
  };
}

function insertAfter(fields: Fields, key: string, copy: BuilderField): BuilderField[] {
  const out: BuilderField[] = [];
  for (const field of fields) {
    if (field.key === key) {
      out.push(field, copy);
    } else {
      out.push(
        field.fields.length > 0
          ? { ...field, fields: insertAfter(field.fields, key, copy) }
          : field,
      );
    }
  }
  return out;
}

function reorder(fields: Fields, ids: readonly string[]): BuilderField[] {
  return ids.flatMap((id) => fields.filter((field) => field.key === id));
}

/** The key of the field a key belongs to: itself, or the repeater that holds it as a column. */
function ownerOf(fields: Fields, key: string): string | null {
  for (const field of everyField(fields)) {
    if (field.key === key || field.columns.some((column) => column.key === key)) {
      return field.key;
    }
  }
  return null;
}

function labelOf(field: BuilderField): string {
  return field.label === "" ? FIELD_TYPE_LABELS[field.type] : field.label;
}

function nameOf(fields: Fields, key: string): string {
  for (const field of everyField(fields)) {
    if (field.key === key) {
      return labelOf(field);
    }
    const index = field.columns.findIndex((column) => column.key === key);
    if (index >= 0) {
      return `${labelOf(field)} column ${String(index + 1)}`;
    }
  }
  return "A field";
}

function usedBy(fields: Fields, except: string): UsedMappings {
  const used = new Set<"name" | NonNullable<BuilderField["mapping"]>>();
  for (const field of everyField(fields)) {
    if (field.key === except) {
      continue;
    }
    if (field.type === "name" && field.classification !== "restricted") {
      used.add("name");
    }
    if (field.mapping !== undefined) {
      used.add(field.mapping);
    }
  }
  return used;
}

// ---- Preview, drawn from state ---------------------------------------------------------------

function previewId(key: string): string {
  return `pv-${key}`;
}

function PreviewField({ field }: { field: BuilderField }) {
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
              <PreviewField key={inner.key} field={inner} />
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
          <Select id={id} disabled>
            <option>Choose…</option>
            {field.options.map((option) => (
              <option key={option.id}>{option.label}</option>
            ))}
          </Select>
        </Field>
      );
    case "radio":
    case "checkbox":
      return (
        <fieldset className="grid gap-2">
          <legend className="font-semibold">{label}</legend>
          {helpLine}
          {(field.options.length > 0
            ? field.options
            : [{ id: "single", label: labelOf(field) }]
          ).map((option) => (
            <label key={option.id} className="flex items-center gap-2 text-sm">
              <input type={field.type} name={id} disabled />
              <span>{option.label}</span>
            </label>
          ))}
        </fieldset>
      );
    case "consent":
      return (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" disabled />
          <span>{label}</span>
        </label>
      );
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

function Preview(props: { title: string; description: string; fields: Fields }) {
  return (
    <section
      aria-label="Preview"
      className="grid gap-4 rounded-lg border border-border bg-card p-4"
    >
      <h2 className="m-0 text-xl font-semibold">
        {props.title === "" ? "Untitled form" : props.title}
      </h2>
      {props.description === "" ? null : <p className="m-0">{props.description}</p>}
      {props.fields.map((field) => (
        <PreviewField key={field.key} field={field} />
      ))}
    </section>
  );
}

// ---- The screen ----------------------------------------------------------------------------

type Load = { kind: "loading" } | { kind: "error"; text: string } | { kind: "ready" };
type FieldError = { code: string; message: string };

export function FormBuilder({ editingId, onLeave }: FormBuilderProps) {
  const { slug } = useCommunity();

  const [load, setLoad] = useState<Load>(
    editingId === null ? { kind: "ready" } : { kind: "loading" },
  );
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [definition, setDefinition] = useState<BuilderDefinition>({
    fields: [],
    confirmationMessage: DEFAULT_CONFIRMATION,
  });
  const [settings, setSettings] = useState<FormSettingsValue>(DEFAULT_SETTINGS);
  const [recipientUserIds, setRecipientUserIds] = useState<readonly string[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [addTo, setAddTo] = useState("");
  const [previewing, setPreviewing] = useState(false);
  const [deleteKey, setDeleteKey] = useState<string | null>(null);
  const [leaveAsk, setLeaveAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, FieldError>>>({});
  const [errorStamp, setErrorStamp] = useState(0);
  const [focusId, setFocusId] = useState<string | null>(null);
  // What was last saved (or read). A new form starts from the empty one, so it is not changed yet.
  const [baseline, setBaseline] = useState(() =>
    editingId === null
      ? JSON.stringify({
          title: "",
          description: "",
          definition: { fields: [], confirmationMessage: DEFAULT_CONFIRMATION },
          settings: DEFAULT_SETTINGS,
          recipientUserIds: [],
        })
      : "",
  );

  const saved = useRef<{ id: string; rowVersion: number } | null>(null);
  const gen = useRef(0);
  const mounted = useRef(false);
  const summaryRef = useRef<HTMLDivElement>(null);
  const startSlug = useRef(slug);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const snapshotOf = (): string =>
    JSON.stringify({ title, description, definition, settings, recipientUserIds });
  const dirty = load.kind === "ready" && snapshotOf() !== baseline;

  const guard = useCallback((): IsCurrent => {
    gen.current += 1;
    const mine = gen.current;
    return () => mounted.current && gen.current === mine;
  }, []);

  // Reading a form to edit.
  useEffect(() => {
    if (editingId === null || slug === "") {
      return;
    }
    const isCurrent = guard();
    void (async () => {
      const outcome = await getForm(slug, editingId, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({ kind: "error", text: failureText(outcome, TEXT.loadFailed) });
        return;
      }
      applyDetail(outcome.data);
      setLoad({ kind: "ready" });
    })();
    // The form to read is named by the id and the community only.
  }, [editingId, slug, guard]);

  function applyDetail(detail: FormDetail) {
    const version = detail.draft ?? detail.published;
    const loaded = toBuilderDefinition(version?.definition);
    const loadedDescription = detail.description ?? "";
    const loadedSettings = toSettingsValue(version?.settings);
    const loadedRecipients = detail.recipientUserIds ?? [];
    saved.current = { id: detail.id, rowVersion: detail.rowVersion };
    setTitle(detail.title);
    setDescription(loadedDescription);
    setDefinition(loaded);
    setSettings(loadedSettings);
    setRecipientUserIds(loadedRecipients);
    // A form with only a published version has no draft yet, so the first save must create one.
    setBaseline(
      detail.draft === null
        ? ""
        : JSON.stringify({
            title: detail.title,
            description: loadedDescription,
            definition: loaded,
            settings: loadedSettings,
            recipientUserIds: loadedRecipients,
          }),
    );
  }

  // A different community closes the builder: the form belongs to the one it was opened in.
  useEffect(() => {
    if (slug !== startSlug.current && startSlug.current !== "") {
      onLeave();
    }
    startSlug.current = slug;
  }, [slug, onLeave]);

  // Moving focus after a change: to a new field's label, or to the control a summary link names.
  useEffect(() => {
    if (focusId === null) {
      return;
    }
    const target = document.getElementById(focusId);
    if (target !== null) {
      target.focus();
      setFocusId(null);
    }
  }, [focusId, definition, selectedKey, previewing]);

  useEffect(() => {
    if (errorStamp > 0) {
      summaryRef.current?.focus();
    }
  }, [errorStamp]);

  // Leaving the screen or closing the tab with changes asks first.
  const blocker = useBlocker(dirty);
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty]);

  const fields = definition.fields;
  const selected = useMemo(
    () => everyField(fields).find((field) => field.key === selectedKey) ?? null,
    [fields, selectedKey],
  );
  const sections = fields.filter((field) => field.type === "section");
  const target = sections.some((section) => section.key === addTo) ? addTo : "";

  function changeDefinition(next: readonly BuilderField[]) {
    setDefinition({ ...definition, fields: next });
    setMessage("");
  }

  function changeField(next: BuilderField) {
    changeDefinition(mapField(fields, next.key, () => next));
    // A field that was changed is no longer the one the service refused.
    const keys = new Set([next.key, ...next.columns.map((column) => column.key)]);
    if (Object.keys(fieldErrors).some((key) => keys.has(key))) {
      setFieldErrors(
        Object.fromEntries(Object.entries(fieldErrors).filter(([key]) => !keys.has(key))),
      );
    }
  }

  function addField(type: FieldType) {
    const made = newField(type);
    if (target === "") {
      changeDefinition([...fields, made]);
    } else {
      changeDefinition(
        mapField(fields, target, (section) => ({ ...section, fields: [...section.fields, made] })),
      );
    }
    setSelectedKey(made.key);
    setFocusId(controlId(made.key, "label"));
  }

  function duplicateSelected() {
    if (selected === null) {
      return;
    }
    const copy = cloneField(selected, true);
    changeDefinition(insertAfter(fields, selected.key, copy));
    setSelectedKey(copy.key);
  }

  function confirmDelete() {
    if (deleteKey === null) {
      return;
    }
    changeDefinition(mapField(fields, deleteKey, () => null));
    if (selectedKey === deleteKey) {
      setSelectedKey(null);
    }
    setDeleteKey(null);
  }

  function showFieldErrors(code: string, keys: readonly string[]) {
    const next: Record<string, FieldError> = {};
    for (const key of keys) {
      next[key] = { code, message: FIELD_ERRORS[code] ?? FIELD_ERRORS.invalid_definition! };
    }
    setFieldErrors(next);
    setErrorStamp((stamp) => stamp + 1);
  }

  function showRefusal(error: string | null, keys: readonly string[]) {
    const code = error ?? "invalid_definition";
    if (keys.length > 0) {
      showFieldErrors(code, keys);
    } else {
      setProblem(code === "form_limit" ? TEXT.tooMany : TEXT.checkForm);
    }
  }

  /** Saves the draft: creates the form the first time. Returns where it is saved, or null. */
  async function persist(isCurrent: IsCurrent): Promise<{ id: string; rowVersion: number } | null> {
    if (title.trim() === "") {
      setTitleError(TEXT.titleRequired);
      setErrorStamp((stamp) => stamp + 1);
      return null;
    }
    const sent = snapshotOf();
    const input = {
      title: title.trim(),
      description: description.trim(),
      definition,
      settings,
      recipientUserIds,
    };
    const outcome =
      saved.current === null
        ? await createFormDraft(slug, input, isCurrent)
        : await saveFormDraft(slug, saved.current.id, saved.current.rowVersion, input, isCurrent);
    if (outcome.kind === "stale") {
      return null;
    }
    if (outcome.kind === "ok") {
      saved.current = { id: outcome.data.id, rowVersion: outcome.data.rowVersion };
      setBaseline(sent);
      return saved.current;
    }
    if (outcome.kind === "failed" && outcome.status === 422) {
      showRefusal(outcome.error, outcome.fields);
      return null;
    }
    if (outcome.kind === "failed" && outcome.status === 409 && outcome.error === "duplicate") {
      setProblem(TEXT.duplicateTitle);
      return null;
    }
    setProblem(failureText(outcome, TEXT.saveFailed));
    return null;
  }

  function begin(): IsCurrent | null {
    if (busy) {
      return null;
    }
    setBusy(true);
    setMessage("");
    setProblem(null);
    setTitleError(null);
    setFieldErrors({});
    return guard();
  }

  async function saveDraft() {
    const isCurrent = begin();
    if (isCurrent === null) {
      return;
    }
    const result = await persist(isCurrent);
    if (!mounted.current) {
      return;
    }
    setBusy(false);
    if (result !== null && isCurrent()) {
      setMessage(TEXT.saved);
    }
  }

  async function publish() {
    const isCurrent = begin();
    if (isCurrent === null) {
      return;
    }
    let where = saved.current;
    if (where === null || snapshotOf() !== baseline) {
      where = await persist(isCurrent);
    }
    if (where === null) {
      if (mounted.current) {
        setBusy(false);
      }
      return;
    }
    const outcome = await publishForm(slug, where.id, where.rowVersion, isCurrent);
    if (!mounted.current || outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      saved.current = { id: outcome.data.id, rowVersion: outcome.data.rowVersion };
      setMessage(TEXT.published);
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 422) {
      showRefusal(outcome.error, outcome.fields);
      return;
    }
    setProblem(failureText(outcome, TEXT.publishFailed));
  }

  function goToError(key: string, code: string) {
    const owner = ownerOf(fields, key);
    if (owner === null) {
      return;
    }
    setPreviewing(false);
    setSelectedKey(owner);
    setFocusId(controlId(key, code === "date_kind_required" ? "dateKind" : "label"));
  }

  function back() {
    if (dirty) {
      setLeaveAsk(true);
      return;
    }
    onLeave();
  }

  const errorList = Object.entries(fieldErrors);
  const errorsByKey = Object.fromEntries(
    errorList.map(([key, error]) => [key, error.message]),
  ) as Record<string, string>;
  const leaveOpen = leaveAsk || blocker.state === "blocked";

  if (load.kind === "loading") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{editingId === null ? TEXT.newTitle : TEXT.editTitle}</ScreenTitle>
        <p role="status">{TEXT.loading}</p>
      </div>
    );
  }
  if (load.kind === "error") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.editTitle}</ScreenTitle>
        <Alert variant="destructive">{load.text}</Alert>
        <div>
          <Button type="button" variant="outline" onClick={onLeave}>
            Back to Forms
          </Button>
        </div>
      </div>
    );
  }

  const canvasItems = (list: Fields) =>
    list.map((field) => {
      const name = labelOf(field);
      const content: ReactNode = (
        <span className="inline-flex items-center gap-2">
          <span>{FIELD_TYPE_LABELS[field.type]}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Edit ${name}`}
            aria-current={selectedKey === field.key ? "true" : undefined}
            onClick={() => {
              setSelectedKey(field.key);
              setPreviewing(false);
            }}
          >
            Edit
          </Button>
        </span>
      );
      return { id: field.key, label: name, content };
    });

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{editingId === null ? TEXT.newTitle : TEXT.editTitle}</ScreenTitle>
      <div>
        <Button type="button" variant="outline" onClick={back}>
          Back to Forms
        </Button>
      </div>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>

      {titleError !== null || errorList.length > 0 ? (
        <div ref={summaryRef} tabIndex={-1}>
          <Alert variant="destructive">
            <h2 className="m-0 mb-1 text-base font-semibold">There is a problem</h2>
            <ul className="m-0 grid gap-1 pl-5">
              {titleError !== null ? (
                <li>
                  <a
                    href="#form-title"
                    onClick={(event) => {
                      event.preventDefault();
                      setPreviewing(false);
                      setFocusId("form-title");
                    }}
                  >
                    {`Form title: ${titleError}`}
                  </a>
                </li>
              ) : null}
              {errorList.map(([key, error]) => (
                <li key={key}>
                  <a
                    href={`#${controlId(key, error.code === "date_kind_required" ? "dateKind" : "label")}`}
                    onClick={(event) => {
                      event.preventDefault();
                      goToError(key, error.code);
                    }}
                  >
                    {`${nameOf(fields, key)}: ${error.message}`}
                  </a>
                </li>
              ))}
            </ul>
          </Alert>
        </div>
      ) : problem !== null ? (
        <Alert variant="destructive">{problem}</Alert>
      ) : null}

      <Panel title="Form details" level={2}>
        <div className="grid gap-3">
          <Field label="Form title" {...(titleError === null ? {} : { error: titleError })}>
            <Input
              id="form-title"
              value={title}
              maxLength={FORM_LIMITS.title}
              onChange={(event) => {
                setTitle(event.target.value);
                setTitleError(null);
                setMessage("");
              }}
            />
          </Field>
          <Field label="Description">
            <Textarea
              id="form-description"
              value={description}
              maxLength={FORM_LIMITS.description}
              onChange={(event) => {
                setDescription(event.target.value);
                setMessage("");
              }}
            />
          </Field>
        </div>
      </Panel>

      <FormSettings
        slug={slug}
        settings={settings}
        emailFields={everyField(fields)}
        confirmationMessage={definition.confirmationMessage}
        recipientUserIds={recipientUserIds}
        onSettings={(next) => {
          setSettings(next);
          setMessage("");
        }}
        onConfirmationMessage={(next) => {
          setDefinition({ ...definition, confirmationMessage: next });
          setMessage("");
        }}
        onRecipients={(next) => {
          setRecipientUserIds(next);
          setMessage("");
        }}
      />

      <div>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setPreviewing(!previewing);
          }}
        >
          {previewing ? "Back to editing" : "Preview"}
        </Button>
      </div>

      {previewing ? (
        <Preview title={title} description={description} fields={fields} />
      ) : (
        <div className="grid items-start gap-4 lg:grid-cols-[14rem_minmax(0,1fr)_minmax(0,22rem)]">
          <Panel title="Add a field" level={2}>
            <div className="grid gap-3">
              {sections.length > 0 ? (
                <Field label="Add to">
                  <Select
                    id="add-to"
                    value={target}
                    onChange={(event) => {
                      setAddTo(event.target.value);
                    }}
                  >
                    <option value="">Form</option>
                    {sections.map((section) => (
                      <option key={section.key} value={section.key}>
                        {`Section: ${labelOf(section)}`}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}
              <div role="group" aria-label="Field types" className="grid gap-2">
                {FIELD_TYPES.filter((type) => !(type === "section" && target !== "")).map(
                  (type) => (
                    <Button
                      key={type}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        addField(type);
                      }}
                    >
                      {`Add ${FIELD_TYPE_LABELS[type]}`}
                    </Button>
                  ),
                )}
              </div>
            </div>
          </Panel>

          <Panel title="Fields" level={2}>
            <div className="grid gap-4">
              {fields.length === 0 ? (
                <p className="m-0 text-muted-foreground">{TEXT.empty}</p>
              ) : (
                <SortableList
                  label="Form fields"
                  items={canvasItems(fields)}
                  onReorder={(ids) => {
                    changeDefinition(reorder(fields, ids));
                  }}
                />
              )}
              {sections
                .filter((section) => section.fields.length > 0)
                .map((section) => (
                  <SortableList
                    key={section.key}
                    label={`Fields in ${labelOf(section)}`}
                    items={canvasItems(section.fields)}
                    onReorder={(ids) => {
                      changeDefinition(
                        mapField(fields, section.key, (current) => ({
                          ...current,
                          fields: reorder(current.fields, ids),
                        })),
                      );
                    }}
                  />
                ))}
            </div>
          </Panel>

          {selected === null ? (
            <Panel title="Field settings" level={2}>
              <p className="m-0 text-muted-foreground">{TEXT.nothingSelected}</p>
            </Panel>
          ) : (
            <FormFieldPanel
              key={selected.key}
              field={selected}
              usedMappings={usedBy(fields, selected.key)}
              errors={errorsByKey}
              onChange={changeField}
              onDuplicate={duplicateSelected}
              onDelete={() => {
                setDeleteKey(selected.key);
              }}
            />
          )}
        </div>
      )}

      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-card p-3">
        <Button type="button" variant="outline" disabled={busy} onClick={() => void saveDraft()}>
          Save draft
        </Button>
        <Button type="button" disabled={busy} onClick={() => void publish()}>
          Publish
        </Button>
      </div>

      <ConfirmDialog
        open={deleteKey !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteKey(null);
          }
        }}
        title="Delete this field?"
        description={`"${deleteKey === null ? "" : nameOf(fields, deleteKey)}" will be removed from the draft. Nothing changes on your website until you publish.`}
        confirmLabel="Delete field"
        cancelLabel="Cancel"
        tone="danger"
        onConfirm={confirmDelete}
      />
      <ConfirmDialog
        open={leaveOpen}
        onOpenChange={(open) => {
          if (!open) {
            setLeaveAsk(false);
            if (blocker.state === "blocked") {
              blocker.reset();
            }
          }
        }}
        title={TEXT.leaveTitle}
        description={TEXT.leaveBody}
        confirmLabel="Leave"
        cancelLabel="Stay"
        onConfirm={() => {
          setLeaveAsk(false);
          if (blocker.state === "blocked") {
            blocker.proceed();
          } else {
            onLeave();
          }
        }}
      />
    </div>
  );
}
