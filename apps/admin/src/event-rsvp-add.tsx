import { Alert, Button, Dialog, Field, SearchableList, Select } from "@community-hub/ui";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import {
  addRsvp,
  type AdultContact,
  type Failure,
  failureText,
  type IsCurrent,
  RSVP_STATUS_LABELS,
  type RsvpStatus,
  searchAdultContacts,
} from "./events-api";
import { useWritesOff } from "./writes-off";

// Add RSVP: staff register an adult who is already a contact. There is no guest entry: a
// newcomer is added in Contacts first. Contacts are searched on the server.
//
// The dialog is mounted afresh each time it is opened, so it starts with nothing chosen. It stays
// open while an add is being sent, so that its answer is never lost.

const TEXT = {
  chooseContact: "Choose a contact.",
  contactsFailed: "Could not load contacts. Try again.",
  addFailed: "The RSVP could not be added. Try again.",
  notFound: "That contact could not be found.",
} as const;

/** The words for each refusal the service gives an add. */
const REFUSALS: Readonly<Record<string, string>> = {
  full: "This event is full. Choose Declined, or raise the capacity.",
  duplicate: "This person already has an RSVP for this event.",
  not_open: "Publish the event before adding RSVPs.",
  limit: "This event has reached its limit of 5,000 RSVPs.",
};

/** In the order the dialog offers them, the default first. */
const CHOICES: readonly RsvpStatus[] = ["attending", "maybe", "pending", "declined"];

function addFailure(outcome: Failure): string {
  if (outcome.kind === "failed") {
    if (outcome.status === 404) {
      return TEXT.notFound;
    }
    const refusal = outcome.status === 409 ? REFUSALS[outcome.error ?? ""] : undefined;
    if (refusal !== undefined) {
      return refusal;
    }
  }
  return failureText(outcome, TEXT.addFailed);
}

export interface AddRsvpDialogProps {
  readonly open: boolean;
  readonly communitySlug: string;
  readonly eventId: string;
  /** Where focus goes when the dialog closes: the button that opens it. */
  readonly returnFocusTo: RefObject<HTMLButtonElement | null>;
  readonly onClose: () => void;
  readonly onAdded: () => void;
}

export function AddRsvpDialog({
  open,
  communitySlug,
  eventId,
  returnFocusTo,
  onClose,
  onAdded,
}: AddRsvpDialogProps) {
  const { writesOff, refused } = useWritesOff();
  const [found, setFound] = useState<readonly AdultContact[]>([]);
  const [searching, setSearching] = useState(true);
  const [searchFailed, setSearchFailed] = useState(false);
  const [picked, setPicked] = useState<AdultContact | null>(null);
  const [status, setStatus] = useState<RsvpStatus>("attending");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const gens = useRef({ search: 0, write: 0 });
  const mounted = useRef(false);
  // The last search asked for: the list reports its own empty box once more.
  const term = useRef<string | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function guard(kind: "search" | "write"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  async function search(next: string) {
    term.current = next;
    const isCurrent = guard("search");
    setSearching(true);
    setSearchFailed(false);
    const outcome = await searchAdultContacts(communitySlug, next, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setSearching(false);
    if (outcome.kind !== "ok") {
      setSearchFailed(true);
      return;
    }
    setFound(outcome.data);
  }

  useEffect(() => {
    // Once, also when React runs this effect twice in development.
    if (term.current === null) {
      void search("");
    }
  }, []);

  // The chosen contact stays listed when a later search does not return them.
  const listed =
    picked !== null && !found.some((entry) => entry.id === picked.id) ? [picked, ...found] : found;

  async function save() {
    if (picked === null) {
      setError(TEXT.chooseContact);
      return;
    }
    const isCurrent = guard("write");
    setSaving(true);
    setError(null);
    const outcome = await addRsvp(communitySlug, eventId, picked.id, status, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setSaving(false);
    if (outcome.kind === "ok") {
      // The service answers with its own date for the row, so the report is read again.
      onAdded();
      return;
    }
    setError(refused(outcome) ?? addFailure(outcome));
    if (outcome.kind === "failed" && outcome.status === 404) {
      setPicked(null);
      void search(term.current ?? "");
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) {
          onClose();
        }
      }}
      title="Add RSVP"
      finalFocus={returnFocusTo}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          {writesOff ? null : (
            <Button
              type="button"
              disabled={saving}
              focusableWhenDisabled
              onClick={() => void save()}
            >
              Add RSVP
            </Button>
          )}
        </>
      }
    >
      {error !== null ? (
        <Alert variant="destructive" live="assertive">
          {error}
        </Alert>
      ) : null}
      {searchFailed ? (
        <Alert variant="destructive" live="polite">
          {TEXT.contactsFailed}
        </Alert>
      ) : null}
      <SearchableList
        label="Contact"
        items={listed.map((entry) => ({
          id: entry.id,
          label: entry.name,
          ...(entry.email !== null ? { hint: entry.email } : {}),
        }))}
        selected={picked === null ? [] : [picked.id]}
        onChange={(ids) => {
          // One contact at a time: the newest choice replaces the last.
          const id = ids.find((value) => value !== picked?.id);
          setPicked(listed.find((entry) => entry.id === id) ?? null);
          setError(null);
        }}
        onSearch={(next) => {
          if (next !== term.current) {
            void search(next);
          }
        }}
        loading={searching}
        emptyText="No contacts found"
      />
      <p className="m-0 text-sm text-muted-foreground">
        Not in Contacts yet? Add them in{" "}
        <Link to="/contacts" className="text-primary-ink underline underline-offset-4">
          Contacts
        </Link>{" "}
        first.
      </p>
      <Field label="RSVP status">
        <Select
          value={status}
          onChange={(event) => {
            setStatus(CHOICES.find((value) => value === event.target.value) ?? "attending");
          }}
        >
          {CHOICES.map((value) => (
            <option key={value} value={value}>
              {RSVP_STATUS_LABELS[value]}
            </option>
          ))}
        </Select>
      </Field>
    </Dialog>
  );
}
