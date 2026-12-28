import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  Select,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import {
  deleteMember,
  formatMoney,
  listPlans,
  MAX_NOTES,
  type MemberDetail,
  MESSAGES,
  type Plan,
  readMember,
  renewMember,
  setMemberStatus,
  updateMember,
} from "./membership-api";
import { PlanOptions } from "./membership-add";
import { errorOf, QuoteSummary, useQuote } from "./membership-quote";
import { useMembershipWrites } from "./membership-writes";

// What can be done to one member, from the list's menu or from their page: edit, renew, activate,
// make inactive and delete.

const TEXT = {
  loadFailed: "Couldn't load the membership. Try again.",
  editFailed: "The membership could not be saved. Try again.",
  renewFailed: "The membership could not be renewed. Try again.",
  statusFailed: "That could not be saved. Try again.",
  anyStopped: "Any monthly payments are stopped too.",
  deleteFailed: "The membership could not be deleted. Try again.",
  loaded: "The newer version is loaded. What you changed is still here. Check it, then save.",
  plan: "Choose a plan.",
  startsOn: "Enter a start date.",
  emails: "Send membership emails",
  welcome: "Send the welcome email",
} as const;

export interface MemberTarget {
  readonly id: string;
  readonly name: string;
  /**
   * The monthly payment that making inactive or deleting stops: its amount, or null when there is
   * none. "cancelling" is one already asked to stop, which neither asks the provider about again.
   * Absent where it isn't known, as in the list.
   */
  readonly monthly?: number | "cancelling" | null;
}

function inactiveText(target: MemberTarget): string {
  const ask = `Make the membership of ${target.name} inactive?`;
  if (target.monthly === undefined) {
    return `${ask} Any monthly payments are stopped too, and Activate doesn't start them again.`;
  }
  if (target.monthly === null) {
    return `${ask} You can activate it again while its term hasn't ended.`;
  }
  return target.monthly === "cancelling"
    ? `${ask} Their monthly payment is already being cancelled, and Activate doesn't start it again.`
    : `${ask} Their monthly payment of ${formatMoney(target.monthly)} stops too, and Activate doesn't start it again.`;
}

function deleteText(target: MemberTarget): string {
  const stops =
    target.monthly === undefined
      ? ` ${TEXT.anyStopped}`
      : target.monthly === null
        ? ""
        : target.monthly === "cancelling"
          ? " Their monthly payment is already being cancelled."
          : ` Their monthly payment of ${formatMoney(target.monthly)} stops too.`;
  return `Delete the membership of ${target.name}? The membership, all its terms and its lines in the email log are removed for good. The contact stays in All Contacts, and so does the record of any payment made online.${stops} This cannot be undone.`;
}
export type MemberAction = "edit" | "renew" | "activate" | "deactivate" | "delete";

/** The newest version of a membership and the plans, for a form. */
function useMemberForm(slug: string, id: string) {
  const writes = useMembershipWrites();
  const [detail, setDetail] = useState<MemberDetail | null>(null);
  const [plans, setPlans] = useState<readonly Plan[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  /** Reads both; the membership when they could be read, else null. */
  async function load(): Promise<MemberDetail | null> {
    const [member, listed] = await Promise.all([
      readMember(slug, id, () => alive.current),
      listPlans(slug, () => alive.current),
    ]);
    if (member.kind === "stale" || listed.kind === "stale") {
      return null;
    }
    if (member.kind !== "ok") {
      setProblem(writes.explain(member, TEXT.loadFailed));
      return null;
    }
    if (listed.kind !== "ok") {
      setProblem(writes.explain(listed, TEXT.loadFailed));
      return null;
    }
    setPlans(listed.data.plans);
    setDetail(member.data.membership);
    return member.data.membership;
  }

  return { writes, detail, plans, problem, setProblem, alive, load };
}

/** Only a published plan can be given to a member. */
function choices(plans: readonly Plan[]): Plan[] {
  return plans.filter((plan) => plan.status === "published");
}

interface FormProps {
  readonly slug: string;
  readonly target: MemberTarget;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  /** The membership changed or went: what is behind the dialog is out of date. */
  readonly onStale: () => void;
}

interface Draft {
  readonly planId: string;
  readonly startsOn: string;
  readonly notes: string;
  readonly emails: boolean;
}

const draftOf = (detail: MemberDetail): Draft => ({
  planId: detail.planId,
  startsOn: detail.startsOn,
  notes: detail.notes ?? "",
  emails: detail.emailsEnabled,
});

/** The newer values, but for each field the person changed, what they typed. */
function merge(typed: Draft, old: Draft, newer: Draft): Draft {
  return {
    planId: typed.planId === old.planId ? newer.planId : typed.planId,
    startsOn: typed.startsOn === old.startsOn ? newer.startsOn : typed.startsOn,
    notes: typed.notes === old.notes ? newer.notes : typed.notes,
    emails: typed.emails === old.emails ? newer.emails : typed.emails,
  };
}

export function EditMemberDialog({ slug, target, onClose, onSaved, onStale }: FormProps) {
  const form = useMemberForm(slug, target.id);
  const { writes, detail } = form;
  const formId = useId();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [errors, setErrors] = useState<{ startsOn?: string | undefined }>({});
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  const planInput = useRef<HTMLSelectElement>(null);
  const startInput = useRef<HTMLInputElement>(null);
  const priced = useQuote(
    draft === null || draft.startsOn === ""
      ? null
      : {
          communitySlug: slug,
          kind: "edit",
          membershipId: target.id,
          planId: draft.planId,
          startsOn: draft.startsOn,
        },
  );

  useEffect(() => {
    void (async () => {
      const read = await form.load();
      if (read !== null) {
        setDraft(draftOf(read));
      }
    })();
    // Once, for the membership the dialog was opened on.
  }, []);

  const planError = errorOf(priced.state, "plan");
  const startError = errors.startsOn ?? errorOf(priced.state, "startsOn");
  const change = (part: Partial<Draft>) => {
    setDraft((current) => (current === null ? current : { ...current, ...part }));
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft === null || detail === null || inFlight.current || writes.writesOff) {
      return;
    }
    if (draft.startsOn === "") {
      setErrors({ startsOn: TEXT.startsOn });
      startInput.current?.focus();
      return;
    }
    if (priced.state.kind !== "ready") {
      if (priced.state.kind === "refused") {
        (priced.state.field === "plan" ? planInput : startInput).current?.focus();
      }
      return;
    }
    inFlight.current = true;
    setSaving(true);
    form.setProblem(null);
    setConflict(false);
    setNotice("");
    const outcome = await updateMember(
      {
        communitySlug: slug,
        id: target.id,
        version: detail.version,
        planId: draft.planId,
        startsOn: draft.startsOn,
        notes: draft.notes.trim() === "" ? null : draft.notes,
        emailsEnabled: draft.emails,
      },
      () => form.alive.current,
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
    form.setProblem(writes.explain(outcome, TEXT.editFailed));
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      setConflict(outcome.error === "conflict");
      onStale();
    }
  }

  async function loadNewer() {
    if (inFlight.current || detail === null) {
      return;
    }
    inFlight.current = true;
    const old = draftOf(detail);
    const newer = await form.load();
    inFlight.current = false;
    if (newer !== null) {
      setDraft((typed) => (typed === null ? typed : merge(typed, old, draftOf(newer))));
      form.setProblem(null);
      setConflict(false);
      setNotice(TEXT.loaded);
      planInput.current?.focus();
    }
  }

  const offered = choices(form.plans);
  const current = detail?.terms[0];
  const missing = current !== undefined && !offered.some((plan) => plan.id === current.planId);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title={`Edit ${target.name}`}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={
              saving || writes.writesOff || draft === null || priced.state.kind === "loading"
            }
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
      {form.problem !== null ? (
        <Alert variant="destructive" role="alert">
          <div className="grid justify-items-start gap-2">
            <span>{form.problem}</span>
            {conflict ? (
              <Button type="button" variant="outline" onClick={() => void loadNewer()}>
                Load the newer version
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}
      {draft === null ? (
        form.problem === null ? (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Loading the membership
          </p>
        ) : null
      ) : (
        <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
          <Field label="Plan" {...(planError !== undefined ? { error: planError } : {})}>
            <Select
              ref={planInput}
              value={draft.planId}
              onChange={(event) => {
                // An empty choice is not offered on an edit: a term always has a plan.
                if (event.target.value !== "") {
                  change({ planId: event.target.value });
                }
              }}
            >
              {missing ? <option value={current.planId}>{current.planName}</option> : null}
              <PlanOptions plans={offered} />
            </Select>
          </Field>
          <Field label="Start date" {...(startError !== undefined ? { error: startError } : {})}>
            <Input
              ref={startInput}
              type="date"
              value={draft.startsOn}
              onChange={(event) => {
                change({ startsOn: event.target.value });
                setErrors({});
              }}
            />
          </Field>
          <QuoteSummary state={priced.state} onRetry={priced.retry} />
          <Field label="Notes (optional)">
            <Textarea
              value={draft.notes}
              maxLength={MAX_NOTES}
              onChange={(event) => {
                change({ notes: event.target.value });
              }}
            />
          </Field>
          <Checkbox
            label={TEXT.emails}
            checked={draft.emails}
            onChange={(event) => {
              change({ emails: event.target.checked });
            }}
          />
        </form>
      )}
    </Dialog>
  );
}

export function RenewMemberDialog({ slug, target, onClose, onSaved, onStale }: FormProps) {
  const form = useMemberForm(slug, target.id);
  const { writes, detail } = form;
  const formId = useId();
  const [planId, setPlanId] = useState("");
  /** Null until it is changed: the quote then says when the new term starts. */
  const [typed, setTyped] = useState<string | null>(null);
  const [errors, setErrors] = useState<{
    plan?: string | undefined;
    startsOn?: string | undefined;
  }>({});
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  const planInput = useRef<HTMLSelectElement>(null);
  const startInput = useRef<HTMLInputElement>(null);
  const suggested = useRef("");
  const priced = useQuote(
    detail === null || planId === "" || typed === ""
      ? null
      : {
          communitySlug: slug,
          kind: "renew",
          membershipId: target.id,
          planId,
          ...(typed === null ? {} : { startsOn: typed }),
        },
  );
  if (priced.state.kind === "ready") {
    suggested.current = priced.state.quote.startsOn;
  }

  useEffect(() => {
    void (async () => {
      const member = await form.load();
      if (member !== null) {
        setPlanId(member.planId);
      }
    })();
    // Once, for the membership the dialog was opened on.
  }, []);

  const offered = choices(form.plans);
  // The same plan at first, if it still is offered.
  useEffect(() => {
    if (planId !== "" && form.plans.length > 0 && !offered.some((plan) => plan.id === planId)) {
      setPlanId("");
    }
  }, [planId, form.plans]);

  const planError = errors.plan ?? errorOf(priced.state, "plan");
  const startError = errors.startsOn ?? errorOf(priced.state, "startsOn");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (detail === null || inFlight.current || writes.writesOff) {
      return;
    }
    if (planId === "") {
      setErrors({ plan: TEXT.plan });
      planInput.current?.focus();
      return;
    }
    if (typed === "") {
      setErrors({ startsOn: TEXT.startsOn });
      startInput.current?.focus();
      return;
    }
    if (priced.state.kind !== "ready") {
      if (priced.state.kind === "refused") {
        (priced.state.field === "plan" ? planInput : startInput).current?.focus();
      }
      return;
    }
    inFlight.current = true;
    setSaving(true);
    form.setProblem(null);
    setConflict(false);
    setNotice("");
    const outcome = await renewMember(
      {
        communitySlug: slug,
        id: target.id,
        version: detail.version,
        planId,
        startsOn: priced.state.quote.startsOn,
      },
      () => form.alive.current,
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
    form.setProblem(writes.explain(outcome, TEXT.renewFailed));
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      setConflict(outcome.error === "conflict");
      onStale();
    }
  }

  async function loadNewer() {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    const newer = await form.load();
    inFlight.current = false;
    if (newer !== null) {
      form.setProblem(null);
      setConflict(false);
      setNotice(TEXT.loaded);
      priced.retry();
      planInput.current?.focus();
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title={`Renew ${target.name}`}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={
              saving || writes.writesOff || detail === null || priced.state.kind === "loading"
            }
            focusableWhenDisabled
          >
            Renew
          </Button>
        </>
      }
    >
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {notice}
      </div>
      {form.problem !== null ? (
        <Alert variant="destructive" role="alert">
          <div className="grid justify-items-start gap-2">
            <span>{form.problem}</span>
            {conflict ? (
              <Button type="button" variant="outline" onClick={() => void loadNewer()}>
                Load the newer version
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}
      {detail === null ? (
        form.problem === null ? (
          <p role="status" className="m-0 text-sm text-muted-foreground">
            Loading the membership
          </p>
        ) : null
      ) : (
        <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
          <Field label="Plan" {...(planError !== undefined ? { error: planError } : {})}>
            <Select
              ref={planInput}
              value={planId}
              onChange={(event) => {
                setPlanId(event.target.value);
                setErrors({});
              }}
            >
              <PlanOptions plans={offered} />
            </Select>
          </Field>
          <Field label="Start date" {...(startError !== undefined ? { error: startError } : {})}>
            <Input
              ref={startInput}
              type="date"
              value={typed ?? suggested.current}
              onChange={(event) => {
                setTyped(event.target.value);
                setErrors({});
              }}
            />
          </Field>
          <QuoteSummary state={priced.state} onRetry={priced.retry} />
        </form>
      )}
    </Dialog>
  );
}

function ActivateDialog({ slug, target, onClose, onSaved, onStale }: FormProps) {
  const writes = useMembershipWrites();
  const [welcome, setWelcome] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function activate() {
    if (inFlight.current || writes.writesOff) {
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    const outcome = await setMemberStatus(
      { communitySlug: slug, id: target.id, status: "active", sendWelcome: welcome },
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
    setProblem(writes.explain(outcome, TEXT.statusFailed));
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      onStale();
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title={`Activate ${target.name}`}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={saving || writes.writesOff}
            focusableWhenDisabled
            onClick={() => void activate()}
          >
            Activate
          </Button>
        </>
      }
    >
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          {problem}
        </Alert>
      ) : null}
      <p className="m-0 text-sm text-foreground">The membership becomes Active.</p>
      <Checkbox
        label={TEXT.welcome}
        checked={welcome}
        onChange={(event) => {
          setWelcome(event.target.checked);
        }}
      />
    </Dialog>
  );
}

interface Actions {
  /** A change was saved; the words say what. */
  readonly onDone: (action: MemberAction, message: string) => void;
  /** The membership changed or went while something was open. */
  readonly onStale: () => void;
}

const DONE: Readonly<Record<MemberAction, string>> = {
  edit: "Membership saved.",
  renew: "Membership renewed.",
  activate: "Membership activated.",
  deactivate: "Membership made inactive.",
  delete: "Membership deleted.",
};

export function useMemberActions(slug: string, actions: Actions) {
  const writes = useMembershipWrites();
  const [open, setOpen] = useState<{ action: MemberAction; target: MemberTarget } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [stopError, setStopError] = useState<string | undefined>(undefined);
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const finish = (action: MemberAction) => {
    setOpen(null);
    actions.onDone(action, DONE[action]);
  };

  async function deactivate(target: MemberTarget) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setStopError(undefined);
    const outcome = await setMemberStatus(
      { communitySlug: slug, id: target.id, status: "inactive" },
      () => alive.current,
    );
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(false);
    if (outcome.kind === "ok") {
      finish("deactivate");
      return;
    }
    setStopError(stopWords(outcome, TEXT.statusFailed));
    actions.onStale();
  }

  /** A 502 means the provider didn't confirm that the payments stopped. */
  function stopWords(outcome: Parameters<typeof writes.explain>[0], fallback: string): string {
    return outcome.kind === "failed" && outcome.status === 502
      ? MESSAGES.stopUnconfirmed
      : writes.explain(outcome, fallback);
  }

  async function remove(target: MemberTarget) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeleting(true);
    setDeleteError(undefined);
    const outcome = await deleteMember(slug, target.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setDeleting(false);
    if (outcome.kind !== "ok" && !(outcome.kind === "failed" && outcome.status === 404)) {
      setDeleteError(stopWords(outcome, TEXT.deleteFailed));
      return;
    }
    finish("delete");
  }

  function start(action: MemberAction, target: MemberTarget) {
    setDeleteError(undefined);
    setStopError(undefined);
    setOpen({ action, target });
  }

  const close = () => {
    setOpen(null);
  };
  const shared =
    open === null ? null : { slug, target: open.target, onClose: close, onStale: actions.onStale };

  const dialog = (
    <>
      {open !== null && shared !== null && open.action === "edit" ? (
        <EditMemberDialog
          {...shared}
          onSaved={() => {
            finish("edit");
          }}
        />
      ) : null}
      {open !== null && shared !== null && open.action === "renew" ? (
        <RenewMemberDialog
          {...shared}
          onSaved={() => {
            finish("renew");
          }}
        />
      ) : null}
      {open !== null && shared !== null && open.action === "activate" ? (
        <ActivateDialog
          {...shared}
          onSaved={() => {
            finish("activate");
          }}
        />
      ) : null}
      <ConfirmDialog
        open={open?.action === "deactivate"}
        onOpenChange={(next) => {
          if (!next && !busy) {
            close();
          }
        }}
        title="Make membership inactive?"
        description={open === null ? "" : inactiveText(open.target)}
        confirmLabel="Make inactive"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(stopError !== undefined ? { error: stopError } : {})}
        onConfirm={() => {
          if (open !== null) {
            void deactivate(open.target);
          }
        }}
      />
      <ConfirmDialog
        open={open?.action === "delete"}
        onOpenChange={(next) => {
          if (!next && !deleting) {
            close();
          }
        }}
        title="Delete membership?"
        description={open === null ? "" : deleteText(open.target)}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={deleting}
        {...(deleteError !== undefined ? { error: deleteError } : {})}
        onConfirm={() => {
          if (open !== null) {
            void remove(open.target);
          }
        }}
      />
    </>
  );

  return { start, dialog, busy };
}
