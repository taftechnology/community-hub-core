import { Alert, Button, Checkbox, ConfirmDialog, Dialog, Panel } from "@community-hub/ui";
import { type RefObject, useEffect, useRef, useState } from "react";

import { type ChosenContact, ContactChooser } from "../membership-contact";
import { useWritesOff } from "../writes-off";
import { call, type DonationDetail, failureText, isLinked } from "./api";

// Who a gift is linked to. Shown only to staff who may see contacts: the server leaves the fields
// out for everyone else, and nothing here is asked without them.

const ALSO = "Also the other gifts from this email address that aren't linked";
const GONE = "That contact can't be chosen. They may have been deleted. Choose another.";

function otherGifts(same: NonNullable<DonationDetail["sameEmail"]>): string {
  const gifts = same.count === 1 ? "1 gift" : `${String(same.count)} gifts`;
  return same.names.length === 0
    ? `${gifts}.`
    : `${gifts}. Names on them: ${same.names.join(", ")}.`;
}

export function GiftContact({
  slug,
  detail,
  canChange,
  focusTarget,
  onChanged,
}: {
  slug: string;
  detail: DonationDetail;
  canChange: boolean;
  /** Where focus goes once the link has changed: the line that says so. */
  focusTarget: RefObject<HTMLDivElement | null>;
  onChanged: (message: string) => void;
}) {
  const { refused } = useWritesOff();
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [chosen, setChosen] = useState<ChosenContact | null>(null);
  const [also, setAlso] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const [pending, setPending] = useState(false);
  const [done, setDone] = useState(false);
  const alive = useRef(true);
  const contact = detail.contact ?? null;
  const same = detail.sameEmail;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function open(): void {
    setChosen(
      contact !== null && contact.name !== null
        ? { id: contact.personId, label: contact.name }
        : null,
    );
    setAlso(false);
    setProblem(null);
    setMissing(false);
    setDone(false);
    setEditing(true);
  }

  async function send(personId: string | null, includeSameEmail: boolean): Promise<void> {
    setPending(true);
    setProblem(null);
    const outcome = await call(
      "/v1/giving/donations/link",
      { communitySlug: slug, id: detail.id, personId, includeSameEmail },
      isLinked,
    );
    if (!alive.current) {
      return;
    }
    setPending(false);
    if (outcome.kind !== "ok") {
      const words =
        (outcome.kind === "failed" ? refused(outcome) : null) ??
        (outcome.kind === "failed" && outcome.error === "contact_gone"
          ? GONE
          : failureText(outcome, "The contact could not be changed. Try again."));
      if (personId === null) {
        setRemoving(false);
        onChanged(words);
      } else {
        setProblem(words);
      }
      return;
    }
    setDone(true);
    setEditing(false);
    setRemoving(false);
    const { linked, more } = outcome.data;
    const first =
      personId === null
        ? "The contact has been removed."
        : linked === 1
          ? "The gift is linked."
          : `${String(linked)} gifts are linked.`;
    onChanged(
      more
        ? `${first} Some gifts from this address are still not linked. Choose Change, tick the box and press Save to link them.`
        : first,
    );
  }

  return (
    <Panel title="Contact" level={2}>
      <p className="m-0 text-sm text-foreground [overflow-wrap:anywhere]">
        {contact === null ? "Not linked to a contact." : (contact.name ?? "Deleted contact")}
      </p>
      {canChange ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={open}>
            {contact === null ? "Link contact" : "Change contact"}
          </Button>
          {contact !== null ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setDone(false);
                setRemoving(true);
              }}
            >
              Remove contact
            </Button>
          ) : null}
        </div>
      ) : null}
      <Dialog
        open={editing}
        onOpenChange={setEditing}
        title={contact === null ? "Link contact" : "Change contact"}
        finalFocus={done ? focusTarget : true}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setEditing(false);
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={pending}
              focusableWhenDisabled
              onClick={() => {
                if (pending || !canChange) {
                  return;
                }
                if (chosen === null) {
                  setMissing(true);
                  return;
                }
                void send(chosen.id, also && (same?.count ?? 0) > 0);
              }}
            >
              Save
            </Button>
          </>
        }
      >
        {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
        <ContactChooser
          slug={slug}
          chosen={chosen}
          onChoose={(next) => {
            setChosen(next);
            setMissing(false);
          }}
        />
        {missing ? <Alert variant="destructive">Choose a contact.</Alert> : null}
        {same !== undefined && same.count > 0 ? (
          <div className="grid gap-1">
            <div>
              <Checkbox
                label={ALSO}
                checked={also}
                onChange={(event) => {
                  setAlso(event.target.checked);
                }}
              />
            </div>
            <p className="m-0 text-sm text-muted-foreground [overflow-wrap:anywhere]">
              {otherGifts(same)}
            </p>
          </div>
        ) : null}
      </Dialog>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title="Remove the contact from this gift?"
        description="The gift stays, with the name and email on it."
        confirmLabel="Remove"
        cancelLabel="Cancel"
        tone="danger"
        pending={pending}
        onConfirm={() => {
          if (canChange) {
            void send(null, false);
          }
        }}
      />
    </Panel>
  );
}
