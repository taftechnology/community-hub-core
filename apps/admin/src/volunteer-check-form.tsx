import { VOLUNTEER_CHECK_STATE_CODES } from "@community-hub/contracts/volunteers";
import { Alert, Button, Checkbox, Dialog, Field, Input, Select } from "@community-hub/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import {
  addCheck,
  type CheckKind,
  type CheckResult,
  type CheckState,
  KIND_LABELS,
  KIND_STATES,
  POLICE_PAGE,
  RESULT_LABELS,
  STATE_PAGES,
} from "./volunteers-api";
import { useVolunteerWrites } from "./volunteers-writes";

// Records a look-up staff made on the state's own service. No expiry date is ever filled in, and no
// name, number or birth date goes into a link.

export const CHECK_HELP =
  "The state's service decides whether a person is cleared. Your parish must check whether a role needs a check.";

const TEXT = {
  lookedUp: "I looked this up on the state's official service today or on the date above.",
  seen: "I have seen the certificate.",
  failed: "The check could not be saved. Try again.",
} as const;

interface Draft {
  readonly kind: CheckKind;
  readonly state: CheckState | "";
  readonly number: string;
  readonly result: CheckResult | "";
  readonly checkedOn: string;
  readonly expiresOn: string;
  readonly confirmed: boolean;
  /** True while the state is the card's own, not one staff chose. */
  readonly paired: boolean;
}

type Errors = Partial<
  Record<"state" | "number" | "result" | "checkedOn" | "expiresOn" | "confirmed", string>
>;

const needsExpiry = (draft: Draft) =>
  draft.result === "cleared" && draft.kind !== "police" && draft.kind !== "other";

function errorsOf(draft: Draft, today: string): Errors {
  const errors: Errors = {};
  if (draft.kind !== "police" && draft.state === "") {
    errors.state = "Choose a state.";
  }
  if (draft.kind !== "police" && draft.kind !== "other" && draft.number.trim() === "") {
    errors.number = "Enter the number.";
  }
  if (draft.result === "") {
    errors.result = "Choose a result.";
  }
  if (draft.checkedOn === "") {
    errors.checkedOn = "Enter the date checked.";
  } else if (draft.checkedOn > today) {
    errors.checkedOn = "The date checked can't be after today.";
  }
  if (needsExpiry(draft) && draft.expiresOn === "") {
    errors.expiresOn = "Enter the expiry date.";
  } else if (
    draft.result === "cleared" &&
    draft.kind !== "police" &&
    draft.expiresOn !== "" &&
    draft.expiresOn < draft.checkedOn
  ) {
    errors.expiresOn = "The expiry date can't be before the date checked.";
  }
  if (!draft.confirmed) {
    errors.confirmed = "Tick the box to confirm.";
  }
  return errors;
}

export function CheckFormDialog(props: {
  slug: string;
  volunteerId: string;
  /** The community's day, for "today or earlier". */
  today: string;
  onClose: () => void;
  onSaved: () => void;
  onStale: () => void;
}) {
  const { slug, volunteerId, today, onClose, onSaved, onStale } = props;
  const writes = useVolunteerWrites();
  const formId = useId();
  const [draft, setDraft] = useState<Draft>({
    kind: "working_with_children",
    state: "",
    number: "",
    result: "",
    checkedOn: "",
    expiresOn: "",
    confirmed: false,
    paired: false,
  });
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const change = (part: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...part }));
  };

  function chooseKind(kind: CheckKind) {
    const own = KIND_STATES[kind];
    const free = draft.state === "" || draft.paired;
    change({
      kind,
      // The tick's words follow the kind, so it is asked again.
      confirmed: false,
      ...(free ? { state: own ?? "", paired: own !== undefined } : {}),
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    const found = errorsOf(draft, today);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      // The first control marked wrong, once the marks are drawn.
      setTimeout(() => {
        form.current?.querySelector<HTMLElement>("[aria-invalid='true']")?.focus();
      }, 0);
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    const police = draft.kind === "police";
    const outcome = await addCheck(
      {
        communitySlug: slug,
        volunteerId,
        kind: draft.kind,
        state: police || draft.state === "" ? null : draft.state,
        number: draft.number.trim() === "" ? null : draft.number,
        result: draft.result as CheckResult,
        checkedOn: draft.checkedOn,
        expiresOn: police || draft.expiresOn === "" ? null : draft.expiresOn,
        confirmed: true,
      },
      () => alive.current,
    );
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    setProblem(writes.explain(outcome, TEXT.failed));
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      onStale();
    }
  }

  const error = (key: keyof Errors) =>
    errors[key] === undefined ? {} : { error: errors[key] as string };
  const police = draft.kind === "police";
  const page = police
    ? POLICE_PAGE
    : draft.kind === "other" || draft.state === ""
      ? null
      : STATE_PAGES[draft.state];

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title="Add check"
      description={CHECK_HELP}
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
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          {problem}
        </Alert>
      ) : null}
      <form
        ref={form}
        id={formId}
        noValidate
        onSubmit={(event) => void save(event)}
        className="grid gap-3"
      >
        <Field label="Kind">
          <Select
            value={draft.kind}
            onChange={(event) => {
              chooseKind(event.target.value as CheckKind);
            }}
          >
            {(Object.keys(KIND_LABELS) as CheckKind[]).map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABELS[kind]}
              </option>
            ))}
          </Select>
        </Field>
        {police ? null : (
          <Field label="State" {...error("state")}>
            <Select
              value={draft.state}
              onChange={(event) => {
                change({ state: event.target.value as CheckState | "", paired: false });
              }}
            >
              <option value="">Choose a state</option>
              {VOLUNTEER_CHECK_STATE_CODES.map((code) => (
                <option key={code} value={code}>
                  {code}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {page !== null ? (
          <p className="m-0 text-sm">
            <a
              href={page}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary-ink underline"
            >
              Open the official page (opens in a new tab)
            </a>
          </p>
        ) : null}
        <Field
          label={police || draft.kind === "other" ? "Number (optional)" : "Number"}
          {...error("number")}
        >
          <Input
            value={draft.number}
            maxLength={50}
            autoComplete="off"
            onChange={(event) => {
              change({ number: event.target.value });
            }}
          />
        </Field>
        <Field label="Result" {...error("result")}>
          <Select
            value={draft.result}
            onChange={(event) => {
              change({ result: event.target.value as CheckResult | "" });
            }}
          >
            <option value="">Choose a result</option>
            {(Object.keys(RESULT_LABELS) as CheckResult[]).map((result) => (
              <option key={result} value={result}>
                {RESULT_LABELS[result]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Date checked" {...error("checkedOn")}>
          <Input
            type="date"
            max={today}
            value={draft.checkedOn}
            onChange={(event) => {
              change({ checkedOn: event.target.value });
            }}
          />
        </Field>
        {police ? null : (
          <Field label="Expiry date" {...error("expiresOn")}>
            <Input
              type="date"
              value={draft.expiresOn}
              onChange={(event) => {
                change({ expiresOn: event.target.value });
              }}
            />
          </Field>
        )}
        <div className="grid justify-items-start gap-1">
          <Checkbox
            label={police ? TEXT.seen : TEXT.lookedUp}
            checked={draft.confirmed}
            aria-invalid={errors.confirmed !== undefined}
            onChange={(event) => {
              change({ confirmed: event.target.checked });
            }}
          />
          {errors.confirmed !== undefined ? (
            <p role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
              {errors.confirmed}
            </p>
          ) : null}
        </div>
      </form>
    </Dialog>
  );
}
