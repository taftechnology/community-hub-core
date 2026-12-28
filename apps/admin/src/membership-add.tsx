import { Alert, Button, Checkbox, Dialog, Field, Input, Select, Textarea } from "@community-hub/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import {
  createMember,
  listPlans,
  MAX_NOTES,
  MESSAGES,
  type Plan,
  priceText,
} from "./membership-api";
import { type ChosenContact, ContactChooser, NewContactForm } from "./membership-contact";
import { errorOf, QuoteSummary, useQuote } from "./membership-quote";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";
import { dayIn } from "./records-api";

// Add a member: a contact, a plan, a start date, and whether they are Active or Pending. The price
// and last day are the server's, shown before saving.

const TEXT = {
  contact: "Choose a contact.",
  plan: "Choose a plan.",
  startsOn: "Enter a start date.",
  noPlans: "No plan is published yet. Publish a plan first.",
  plansFailed: "Couldn't load the plans. Try again.",
  failed: "The member could not be added. Try again.",
  welcome: "Send the welcome email",
} as const;

export function PlanOptions({ plans }: { readonly plans: readonly Plan[] }) {
  return (
    <>
      <option value="">Choose a plan</option>
      {plans.map((plan) => (
        <option key={plan.id} value={plan.id}>
          {`${plan.name}, ${priceText(plan.priceCents, plan.type)}`}
        </option>
      ))}
    </>
  );
}

export function AddMemberDialog({
  slug,
  timeZone,
  onClose,
  onSaved,
}: {
  readonly slug: string;
  readonly timeZone: string;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const writes = useMembershipWrites();
  const canCreate = usePeopleAccess().access.permissions["people.manage"] === true;
  const formId = useId();
  const contactFormId = useId();
  const errorId = useId();
  const [plans, setPlans] = useState<readonly Plan[] | null>(null);
  const [plansFailed, setPlansFailed] = useState<string | null>(null);
  const [plansKey, setPlansKey] = useState(0);
  const [newContact, setNewContact] = useState(false);
  const [contact, setContact] = useState<ChosenContact | null>(null);
  const [planId, setPlanId] = useState("");
  const [startsOn, setStartsOn] = useState(() => dayIn(new Date(), timeZone));
  const [status, setStatus] = useState<"active" | "pending">("active");
  const [notes, setNotes] = useState("");
  const [welcome, setWelcome] = useState(true);
  const [errors, setErrors] = useState<{
    contact?: string | undefined;
    plan?: string | undefined;
    startsOn?: string | undefined;
  }>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const contactGroup = useRef<HTMLFieldSetElement>(null);
  const planInput = useRef<HTMLSelectElement>(null);
  const startInput = useRef<HTMLInputElement>(null);
  const priced = useQuote(
    planId === "" || startsOn === ""
      ? null
      : { communitySlug: slug, kind: "join", planId, startsOn },
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    void (async () => {
      const outcome = await listPlans(slug, () => current);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setPlans(outcome.data.plans.filter((plan) => plan.status === "published"));
        setPlansFailed(null);
        return;
      }
      setPlansFailed(outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.plansFailed);
    })();
    return () => {
      current = false;
    };
  }, [slug, plansKey]);

  // Back from a new contact, focus goes to the list that now holds them.
  const returned = useRef(false);
  useEffect(() => {
    if (newContact) {
      returned.current = true;
    } else if (returned.current) {
      returned.current = false;
      contactGroup.current?.focus();
    }
  }, [newContact]);

  const planError = errors.plan ?? errorOf(priced.state, "plan");
  const startError = errors.startsOn ?? errorOf(priced.state, "startsOn");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    const found = {
      ...(contact === null ? { contact: TEXT.contact } : {}),
      ...(planId === "" ? { plan: TEXT.plan } : {}),
      ...(startsOn === "" ? { startsOn: TEXT.startsOn } : {}),
    };
    setErrors(found);
    if (found.contact !== undefined) {
      contactGroup.current?.focus();
      return;
    }
    if (found.plan !== undefined) {
      planInput.current?.focus();
      return;
    }
    if (found.startsOn !== undefined) {
      startInput.current?.focus();
      return;
    }
    // Save waits for the price; a refusal is already beside its field.
    if (priced.state.kind !== "ready") {
      if (priced.state.kind === "refused") {
        (priced.state.field === "plan" ? planInput : startInput).current?.focus();
      }
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    const outcome = await createMember(
      {
        communitySlug: slug,
        personId: (contact as ChosenContact).id,
        planId,
        startsOn,
        status,
        notes: notes.trim() === "" ? null : notes,
        ...(status === "active" ? { sendWelcome: welcome } : {}),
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
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title="Add member"
      footer={
        newContact ? (
          <>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => {
                setNewContact(false);
              }}
            >
              Back
            </Button>
            <Button
              type="submit"
              form={contactFormId}
              disabled={saving || writes.writesOff}
              focusableWhenDisabled
            >
              Save contact
            </Button>
          </>
        ) : (
          <>
            <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              form={formId}
              disabled={saving || writes.writesOff || priced.state.kind === "loading"}
              focusableWhenDisabled
            >
              Save
            </Button>
          </>
        )
      }
    >
      {newContact ? (
        <NewContactForm
          slug={slug}
          formId={contactFormId}
          onSaving={setSaving}
          onSaved={(made) => {
            setContact(made);
            setErrors({});
            setNewContact(false);
          }}
        />
      ) : null}
      {/* Kept while a new contact is typed, so nothing already chosen is lost. */}
      <div className={newContact ? "hidden" : "grid gap-3"}>
        {problem !== null ? (
          <Alert variant="destructive" role="alert">
            {problem}
          </Alert>
        ) : null}
        {plansFailed !== null ? (
          <Alert variant="warning">
            <div className="grid justify-items-start gap-2">
              <span>{plansFailed}</span>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setPlansKey((key) => key + 1);
                }}
              >
                Retry
              </Button>
            </div>
          </Alert>
        ) : null}
        <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
          <fieldset
            ref={contactGroup}
            tabIndex={-1}
            aria-describedby={errors.contact === undefined ? undefined : errorId}
            className="m-0 grid min-w-0 gap-2 border-0 p-0"
          >
            <legend className="sr-only">Member</legend>
            <ContactChooser
              slug={slug}
              chosen={contact}
              onChoose={(next) => {
                setContact(next);
                setErrors((current) => ({ ...current, contact: undefined }));
              }}
              {...(canCreate
                ? {
                    onNewContact: () => {
                      setNewContact(true);
                    },
                  }
                : {})}
            />
            {errors.contact !== undefined ? (
              <p id={errorId} role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
                {errors.contact}
              </p>
            ) : null}
          </fieldset>
          <Field
            label="Plan"
            {...(plans !== null && plans.length === 0 ? { help: TEXT.noPlans } : {})}
            {...(planError !== undefined ? { error: planError } : {})}
          >
            <Select
              ref={planInput}
              value={planId}
              onChange={(event) => {
                setPlanId(event.target.value);
                setErrors((current) => ({ ...current, plan: undefined }));
              }}
            >
              <PlanOptions plans={plans ?? []} />
            </Select>
          </Field>
          <Field label="Start date" {...(startError !== undefined ? { error: startError } : {})}>
            <Input
              ref={startInput}
              type="date"
              value={startsOn}
              onChange={(event) => {
                setStartsOn(event.target.value);
                setErrors((current) => ({ ...current, startsOn: undefined }));
              }}
            />
          </Field>
          <QuoteSummary state={priced.state} onRetry={priced.retry} />
          <Field label="Status">
            <Select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value === "pending" ? "pending" : "active");
              }}
            >
              <option value="active">Active</option>
              <option value="pending">Pending</option>
            </Select>
          </Field>
          {status === "active" ? (
            <Checkbox
              label={TEXT.welcome}
              checked={welcome}
              onChange={(event) => {
                setWelcome(event.target.checked);
              }}
            />
          ) : null}
          <Field label="Notes (optional)">
            <Textarea
              value={notes}
              maxLength={MAX_NOTES}
              onChange={(event) => {
                setNotes(event.target.value);
              }}
            />
          </Field>
        </form>
      </div>
    </Dialog>
  );
}
