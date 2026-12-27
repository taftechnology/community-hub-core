import { RECORD_STATES } from "@community-hub/contracts/records";
import { Alert, Button, Dialog, Field, Input, Select } from "@community-hub/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import {
  createRecord,
  MAX_TITLE,
  MESSAGES,
  type ParishRecord,
  readRecord,
  STATUS_LABELS,
  updateRecord,
} from "./records-api";
import { useRecordWrites } from "./records-writes";

// Add and Edit a record. What is typed stays when a save is refused; after "Someone else changed
// this record" it is replaced only when the person asks for the newer version.

const TEXT = {
  titleHelp: "Don't use a person's name.",
  notifyHelp: "0 to 365. Leave empty for 5.",
  renewalHelp: "A note for staff. It changes nothing by itself.",
  titleMissing: "Enter a title.",
  titleLong: "The title can be up to 255 characters.",
  dateMissing: "Enter a due date.",
  dateEarly: "Enter a due date from 1900 on.",
  notifyBad: "Enter a whole number from 0 to 365.",
  failed: "The record could not be saved. Try again.",
  loadFailed: "The newer version could not be loaded. Try again.",
  loaded: "The newer version is loaded.",
  replaces: "Loading it replaces what you typed.",
} as const;

interface Draft {
  readonly title: string;
  readonly dueDate: string;
  readonly notify: string;
  readonly renews: boolean;
  readonly state: (typeof RECORD_STATES)[number];
}

type Errors = Partial<Record<"title" | "dueDate" | "notify", string>>;

const draftOf = (record: ParishRecord | null): Draft => ({
  title: record?.title ?? "",
  dueDate: record?.dueDate ?? "",
  notify: record === null ? "" : String(record.notifyBeforeDays),
  renews: record?.autoRenewal ?? false,
  state: record?.state ?? "open",
});

function errorsOf(draft: Draft): Errors {
  const errors: Errors = {};
  const length = [...draft.title.trim()].length;
  if (length === 0) {
    errors.title = TEXT.titleMissing;
  } else if (length > MAX_TITLE) {
    errors.title = TEXT.titleLong;
  }
  if (draft.dueDate === "") {
    errors.dueDate = TEXT.dateMissing;
  } else if (draft.dueDate < "1900-01-01") {
    errors.dueDate = TEXT.dateEarly;
  }
  const notify = draft.notify.trim();
  if (notify !== "" && (!/^\d{1,3}$/.test(notify) || Number(notify) > 365)) {
    errors.notify = TEXT.notifyBad;
  }
  return errors;
}

interface RecordFormProps {
  readonly slug: string;
  /** Null to add a record. */
  readonly record: ParishRecord | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  /** The record changed or went while the form was open: what is behind it is out of date. */
  readonly onStale: () => void;
}

export function RecordFormDialog({ slug, record, onClose, onSaved, onStale }: RecordFormProps) {
  const writes = useRecordWrites();
  const formId = useId();
  const [draft, setDraft] = useState(() => draftOf(record));
  const [version, setVersion] = useState(record?.version ?? 0);
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const titleInput = useRef<HTMLInputElement>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  const notifyInput = useRef<HTMLInputElement>(null);
  const isCurrent = () => alive.current;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const change = (part: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...part }));
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    const found = errorsOf(draft);
    setErrors(found);
    if (found.title !== undefined) {
      titleInput.current?.focus();
    } else if (found.dueDate !== undefined) {
      dateInput.current?.focus();
    } else if (found.notify !== undefined) {
      notifyInput.current?.focus();
    }
    if (Object.keys(found).length > 0) {
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    setNotice("");
    const notify = draft.notify.trim();
    const fields = {
      communitySlug: slug,
      title: draft.title,
      dueDate: draft.dueDate,
      ...(notify === "" ? {} : { notifyBeforeDays: Number(notify) }),
      autoRenewal: draft.renews,
      state: draft.state,
    };
    const outcome =
      record === null
        ? await createRecord(fields, isCurrent)
        : await updateRecord({ ...fields, id: record.id, version }, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    setProblem(writes.explain(outcome, TEXT.failed, { limit: MESSAGES.recordLimit }));
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      onStale();
    }
  }

  async function loadNewer() {
    if (record === null || inFlight.current) {
      return;
    }
    inFlight.current = true;
    const outcome = await readRecord(slug, record.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.loadFailed));
      return;
    }
    setDraft(draftOf(outcome.data.record));
    setVersion(outcome.data.record.version);
    setErrors({});
    setProblem(null);
    setNotice(TEXT.loaded);
    titleInput.current?.focus();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // A save that lands after the form has gone would not be shown, and could be repeated.
        if (!open && !saving) {
          onClose();
        }
      }}
      title={record === null ? "Add record" : "Edit record"}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || writes.writesOff}
            focusableWhenDisabled
          >
            Save
          </Button>
        </>
      }
    >
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {notice}
      </div>
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          <div className="grid justify-items-start gap-2">
            <span>{problem}</span>
            {problem === MESSAGES.conflict ? (
              <>
                <span>{TEXT.replaces}</span>
                <Button type="button" variant="outline" onClick={() => void loadNewer()}>
                  Load the newer version
                </Button>
              </>
            ) : null}
          </div>
        </Alert>
      ) : null}
      <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
        <Field
          label="Title"
          help={TEXT.titleHelp}
          {...(errors.title !== undefined ? { error: errors.title } : {})}
        >
          <Input
            ref={titleInput}
            value={draft.title}
            autoComplete="off"
            onChange={(event) => {
              change({ title: event.target.value });
            }}
          />
        </Field>
        <Field
          label="Due date"
          {...(errors.dueDate !== undefined ? { error: errors.dueDate } : {})}
        >
          <Input
            ref={dateInput}
            type="date"
            value={draft.dueDate}
            onChange={(event) => {
              change({ dueDate: event.target.value });
            }}
          />
        </Field>
        <Field
          label="Notify before (days)"
          help={TEXT.notifyHelp}
          {...(errors.notify !== undefined ? { error: errors.notify } : {})}
        >
          <Input
            ref={notifyInput}
            inputMode="numeric"
            value={draft.notify}
            autoComplete="off"
            onChange={(event) => {
              change({ notify: event.target.value });
            }}
          />
        </Field>
        <Field label="Auto renewal" help={TEXT.renewalHelp}>
          <Select
            value={draft.renews ? "yes" : "no"}
            onChange={(event) => {
              change({ renews: event.target.value === "yes" });
            }}
          >
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </Select>
        </Field>
        <Field label="Status">
          <Select
            value={draft.state}
            onChange={(event) => {
              change({ state: event.target.value as Draft["state"] });
            }}
          >
            {RECORD_STATES.map((state) => (
              <option key={state} value={state}>
                {state === "open" ? "Open" : STATUS_LABELS[state]}
              </option>
            ))}
          </Select>
        </Field>
      </form>
    </Dialog>
  );
}
