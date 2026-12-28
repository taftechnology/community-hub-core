import { Alert, Button, Checkbox, Dialog, Field, Input, Select, Textarea } from "@community-hub/ui";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";

import {
  AREA_LABELS,
  CHILD_AREAS,
  createVolunteer,
  MESSAGES,
  type MinistryArea,
  readVolunteer,
  updateVolunteer,
  type VolunteerDetail,
} from "./volunteers-api";
import { useVolunteerWrites } from "./volunteers-writes";

// Add and Edit a volunteer. Edit reads the volunteer itself, so it starts from the newest version.
// What is typed stays when a save is refused. Name, email, phone and address are the contact's: they
// are typed only when adding.

const TEXT = {
  notesHelp: "Don't write health details or anything about a child.",
  worksHelp: "It is about whom they help.",
  contact: "Name, email and phone come from the contact and are changed in All Contacts.",
  loadFailed: "Couldn't load the volunteer. Try again.",
  failed: "The volunteer could not be saved. Try again.",
  loaded: "The newer version is loaded.",
  replaces: "Loading it replaces what you typed.",
} as const;

const AREAS = Object.keys(AREA_LABELS) as MinistryArea[];

interface Draft {
  readonly fullName: string;
  readonly email: string;
  readonly phone: string;
  readonly address: string;
  readonly birthDate: string;
  readonly previousNames: string;
  readonly areas: readonly MinistryArea[];
  readonly role: string;
  /** Null until staff choose, or for the value a volunteer already has: the areas then decide. */
  readonly works: boolean | null;
  readonly emergencyName: string;
  readonly emergencyPhone: string;
  readonly relationship: string;
  readonly notes: string;
}

type Errors = Partial<Record<"fullName" | "email" | "birthDate" | "areas" | "role", string>>;

const draftOf = (detail: VolunteerDetail | null): Draft => ({
  fullName: "",
  email: "",
  phone: "",
  address: "",
  birthDate: detail?.birthDate ?? "",
  previousNames: detail?.previousNames ?? "",
  areas: detail?.ministryAreas ?? [],
  role: detail?.roleTitle ?? "",
  works: detail === null ? null : detail.worksWithChildren,
  emergencyName: detail?.emergencyContact?.name ?? "",
  emergencyPhone: detail?.emergencyContact?.phone ?? "",
  relationship: detail?.emergencyContact?.relationship ?? "",
  notes: detail?.notes ?? "",
});

const worksOf = (draft: Draft) =>
  draft.works ?? draft.areas.some((area) => CHILD_AREAS.includes(area));

function errorsOf(draft: Draft, adding: boolean): Errors {
  const errors: Errors = {};
  if (adding && draft.fullName.trim() === "") {
    errors.fullName = "Enter the full name.";
  }
  if (adding && draft.email.trim() === "") {
    errors.email = "Enter an email address.";
  }
  if (draft.birthDate === "") {
    errors.birthDate = "Enter a birth date.";
  }
  if (draft.areas.length === 0) {
    errors.areas = "Choose at least one ministry area.";
  }
  if (draft.role.trim() === "") {
    errors.role = "Enter the role.";
  }
  return errors;
}

interface VolunteerFormProps {
  readonly slug: string;
  /** Null to add a volunteer. */
  readonly id: string | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  /** The volunteer changed or went while the form was open: what is behind it is out of date. */
  readonly onStale: () => void;
}

export function VolunteerFormDialog({ slug, id, onClose, onSaved, onStale }: VolunteerFormProps) {
  const writes = useVolunteerWrites();
  const formId = useId();
  const adding = id === null;
  const [draft, setDraft] = useState<Draft | null>(() => (adding ? draftOf(null) : null));
  const [version, setVersion] = useState(0);
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const nameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);
  const birthInput = useRef<HTMLInputElement>(null);
  const roleInput = useRef<HTMLInputElement>(null);
  const areasGroup = useRef<HTMLFieldSetElement>(null);
  const isCurrent = () => alive.current;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Reads the volunteer; true when the form now holds what is saved. */
  async function fill(): Promise<boolean> {
    if (id === null) {
      return false;
    }
    const outcome = await readVolunteer(slug, id, isCurrent);
    if (outcome.kind === "stale") {
      return false;
    }
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.loadFailed));
      return false;
    }
    setDraft(draftOf(outcome.data.volunteer));
    setVersion(outcome.data.volunteer.version);
    return true;
  }

  useEffect(() => {
    void fill();
    // Once, for the volunteer the dialog was opened on.
  }, []);

  const change = (part: Partial<Draft>) => {
    setDraft((current) => (current === null ? current : { ...current, ...part }));
  };

  function focusFirst(found: Errors) {
    const order: [keyof Errors, RefObject<HTMLElement | null>][] = [
      ["fullName", nameInput],
      ["email", emailInput],
      ["birthDate", birthInput],
      ["areas", areasGroup],
      ["role", roleInput],
    ];
    order.find(([key]) => found[key] !== undefined)?.[1].current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft === null || inFlight.current || writes.writesOff) {
      return;
    }
    const found = errorsOf(draft, adding);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      focusFirst(found);
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    setNotice("");
    const orNull = (value: string) => (value.trim() === "" ? null : value);
    const emergency = {
      name: orNull(draft.emergencyName),
      phone: orNull(draft.emergencyPhone),
      relationship: orNull(draft.relationship),
    };
    const fields = {
      communitySlug: slug,
      birthDate: draft.birthDate,
      previousNames: orNull(draft.previousNames),
      ministryAreas: [...draft.areas],
      roleTitle: draft.role,
      worksWithChildren: worksOf(draft),
      emergencyContact: Object.values(emergency).every((value) => value === null)
        ? null
        : emergency,
      notes: orNull(draft.notes),
    };
    const outcome =
      id === null
        ? await createVolunteer(
            {
              ...fields,
              fullName: draft.fullName,
              email: draft.email,
              phone: orNull(draft.phone),
              address: orNull(draft.address),
            },
            isCurrent,
          )
        : await updateVolunteer({ ...fields, id, version }, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "under_age") {
      setErrors({ birthDate: MESSAGES.underAge });
      birthInput.current?.focus();
      return;
    }
    setProblem(writes.explain(outcome, TEXT.failed));
    if (
      outcome.kind === "failed" &&
      (outcome.status === 404 || outcome.error === "conflict" || outcome.error === "contact_gone")
    ) {
      onStale();
    }
  }

  async function loadNewer() {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    const done = await fill();
    inFlight.current = false;
    if (done) {
      setErrors({});
      setProblem(null);
      setNotice(TEXT.loaded);
      birthInput.current?.focus();
    }
  }

  const error = (key: keyof Errors) =>
    errors[key] === undefined ? {} : { error: errors[key] as string };
  const text = (label: string, key: keyof Draft, max: number, extra: object = {}) =>
    draft === null ? null : (
      <Field label={label}>
        <Input
          value={draft[key] as string}
          maxLength={max}
          autoComplete="off"
          onChange={(event) => {
            change({ [key]: event.target.value });
          }}
          {...extra}
        />
      </Field>
    );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        // A save that lands after the form has gone would not be shown, and could be repeated.
        if (!open && !saving) {
          onClose();
        }
      }}
      title={adding ? "Add volunteer" : "Edit volunteer"}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || writes.writesOff || draft === null}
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
      {draft === null ? (
        problem === null ? (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Loading the volunteer
          </p>
        ) : null
      ) : (
        <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
          {adding ? (
            <>
              <Field label="Full name" {...error("fullName")}>
                <Input
                  ref={nameInput}
                  value={draft.fullName}
                  maxLength={200}
                  autoComplete="off"
                  onChange={(event) => {
                    change({ fullName: event.target.value });
                  }}
                />
              </Field>
              <Field label="Email" {...error("email")}>
                <Input
                  ref={emailInput}
                  type="email"
                  value={draft.email}
                  maxLength={320}
                  autoComplete="off"
                  onChange={(event) => {
                    change({ email: event.target.value });
                  }}
                />
              </Field>
              {text("Phone (optional)", "phone", 40, { type: "tel" })}
              {text("Address (optional)", "address", 500)}
            </>
          ) : (
            <p className="m-0 text-sm text-muted-foreground">{TEXT.contact}</p>
          )}
          <Field label="Birth date" {...error("birthDate")}>
            <Input
              ref={birthInput}
              type="date"
              value={draft.birthDate}
              onChange={(event) => {
                change({ birthDate: event.target.value });
              }}
            />
          </Field>
          {text("Previous names (optional)", "previousNames", 200)}
          <fieldset
            ref={areasGroup}
            tabIndex={-1}
            aria-describedby={errors.areas === undefined ? undefined : `${formId}-areas`}
            className="m-0 grid gap-1 border-0 p-0"
          >
            <legend className="p-0 text-[15px] leading-[22px] font-semibold text-foreground">
              Ministry areas
            </legend>
            {AREAS.map((area) => (
              <Checkbox
                key={area}
                label={AREA_LABELS[area]}
                checked={draft.areas.includes(area)}
                onChange={(event) => {
                  change({
                    areas: event.target.checked
                      ? AREAS.filter((each) => each === area || draft.areas.includes(each))
                      : draft.areas.filter((each) => each !== area),
                  });
                }}
              />
            ))}
            {errors.areas !== undefined ? (
              <p
                id={`${formId}-areas`}
                role="alert"
                className="m-0 text-sm leading-5 text-destructive-ink"
              >
                {errors.areas}
              </p>
            ) : null}
          </fieldset>
          <Field label="Role" {...error("role")}>
            <Input
              ref={roleInput}
              value={draft.role}
              maxLength={120}
              autoComplete="off"
              onChange={(event) => {
                change({ role: event.target.value });
              }}
            />
          </Field>
          <Field label="Works with children" help={TEXT.worksHelp}>
            <Select
              value={worksOf(draft) ? "yes" : "no"}
              onChange={(event) => {
                change({ works: event.target.value === "yes" });
              }}
            >
              <option value="no">No</option>
              <option value="yes">Yes</option>
            </Select>
          </Field>
          {text("Emergency contact name (optional)", "emergencyName", 120)}
          {text("Emergency contact phone (optional)", "emergencyPhone", 40, { type: "tel" })}
          {text("Emergency contact relationship (optional)", "relationship", 60)}
          <Field label="Notes" help={TEXT.notesHelp}>
            <Textarea
              value={draft.notes}
              maxLength={2000}
              onChange={(event) => {
                change({ notes: event.target.value });
              }}
            />
          </Field>
        </form>
      )}
    </Dialog>
  );
}
