import { Alert, Checkbox, Field, Panel, Select, Switch, Textarea } from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import { usePeopleAccess } from "./people-access";
import {
  failureText,
  FORM_LIMITS,
  getRecipientCandidates,
  type BuilderField,
  type FormSettingsValue,
  type RecipientCandidate,
} from "./forms-api";

// Forms: what a form does with an answer. Whether it adds a contact, the thank-you words, which
// email field gets a receipt, and which staff are emailed. The staff come only from the route that
// names the people who may be picked, and only their user ids are kept. Nothing here is sent until
// the builder's Save draft, so the controls are plain state that the builder owns.

const TEXT = {
  heading: "Form settings",
  saveContacts: "Add each person who fills in this form to your contacts",
  confirmationMessage: "Message shown after the form is sent",
  confirmationHelp: "Up to 500 characters.",
  confirmationField: "Send a confirmation email to",
  confirmationNone: "Nobody (no confirmation email)",
  confirmationFieldHelp: "Only email fields can be chosen.",
  recipients: "Staff to email about each new enquiry",
  loading: "Loading staff",
  candidatesFailed: "The list of staff could not be loaded.",
  noCandidates: "No one in your community can be chosen yet.",
  noRecipients: "No staff email will be sent when someone fills in this form.",
} as const;

export interface FormSettingsProps {
  readonly slug: string;
  readonly settings: FormSettingsValue;
  /** The editor's own definition: the email fields the confirmation can go to. */
  readonly emailFields: readonly BuilderField[];
  readonly confirmationMessage: string;
  readonly recipientUserIds: readonly string[];
  readonly onSettings: (next: FormSettingsValue) => void;
  readonly onConfirmationMessage: (next: string) => void;
  readonly onRecipients: (next: readonly string[]) => void;
}

type Candidates =
  | { kind: "loading" }
  | { kind: "error"; text: string }
  | { kind: "ready"; people: readonly RecipientCandidate[] };

export function FormSettings(props: FormSettingsProps) {
  const { access } = usePeopleAccess();
  const permitted = access.permissions["forms.manage"] === true;
  const [candidates, setCandidates] = useState<Candidates>({ kind: "loading" });
  const generation = useRef(0);

  useEffect(() => {
    if (!permitted || props.slug === "") {
      return;
    }
    generation.current += 1;
    const mine = generation.current;
    const isCurrent = () => generation.current === mine;
    setCandidates({ kind: "loading" });
    void (async () => {
      const outcome = await getRecipientCandidates(props.slug, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        setCandidates({ kind: "error", text: failureText(outcome, TEXT.candidatesFailed) });
        return;
      }
      setCandidates({ kind: "ready", people: outcome.data.candidates });
    })();
    return () => {
      generation.current += 1;
    };
  }, [permitted, props.slug]);

  if (!permitted) {
    return null;
  }

  const emailChoices = props.emailFields.filter(
    (field) => field.type === "email" && field.classification !== "restricted",
  );
  // A chosen field that was deleted or changed since is shown as "nobody" rather than a blank.
  const chosen = emailChoices.some((field) => field.key === props.settings.confirmationFieldKey)
    ? (props.settings.confirmationFieldKey ?? "")
    : "";
  const picked = new Set(props.recipientUserIds);

  function toggle(userId: string, on: boolean) {
    const next = on
      ? [...props.recipientUserIds, userId]
      : props.recipientUserIds.filter((id) => id !== userId);
    props.onRecipients(next);
  }

  return (
    <Panel title={TEXT.heading} level={2}>
      <div className="grid gap-4">
        <Switch
          label={TEXT.saveContacts}
          checked={props.settings.saveContacts}
          onChange={(event) => {
            props.onSettings({ ...props.settings, saveContacts: event.target.checked });
          }}
        />

        <Field label={TEXT.confirmationMessage} help={TEXT.confirmationHelp}>
          <Textarea
            id="form-confirmation-message"
            value={props.confirmationMessage}
            maxLength={FORM_LIMITS.confirmation}
            onChange={(event) => {
              props.onConfirmationMessage(event.target.value);
            }}
          />
        </Field>

        <Field label={TEXT.confirmationField} help={TEXT.confirmationFieldHelp}>
          <Select
            id="form-confirmation-field"
            value={chosen}
            onChange={(event) => {
              props.onSettings({
                ...props.settings,
                confirmationFieldKey: event.target.value === "" ? null : event.target.value,
              });
            }}
          >
            <option value="">{TEXT.confirmationNone}</option>
            {emailChoices.map((field) => (
              <option key={field.key} value={field.key}>
                {field.label === "" ? "Email" : field.label}
              </option>
            ))}
          </Select>
        </Field>

        <fieldset className="m-0 grid gap-2 border-0 p-0">
          <legend className="mb-1 p-0 text-sm font-medium">{TEXT.recipients}</legend>
          {candidates.kind === "loading" ? <p role="status">{TEXT.loading}</p> : null}
          {candidates.kind === "error" ? (
            <Alert variant="destructive">{candidates.text}</Alert>
          ) : null}
          {candidates.kind === "ready" && candidates.people.length === 0 ? (
            <p className="m-0 text-sm text-muted-foreground">{TEXT.noCandidates}</p>
          ) : null}
          {candidates.kind === "ready"
            ? candidates.people.map((person) => (
                <Checkbox
                  key={person.userId}
                  label={person.name}
                  checked={picked.has(person.userId)}
                  onChange={(event) => {
                    toggle(person.userId, event.target.checked);
                  }}
                />
              ))
            : null}
          {candidates.kind === "ready" && props.recipientUserIds.length === 0 ? (
            <Alert variant="warning" live="polite">
              {TEXT.noRecipients}
            </Alert>
          ) : null}
        </fieldset>
      </div>
    </Panel>
  );
}
