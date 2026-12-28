import {
  Alert,
  Button,
  ConfirmDialog,
  DescriptionList,
  type DescriptionListItem,
  Dialog,
  Panel,
} from "@community-hub/ui";
import { type RefObject, useEffect, useId, useRef, useState } from "react";

import {
  type AttentionRequest,
  formatMoney,
  listAttention,
  MESSAGES,
  removeRequest,
  resolveRequest,
  TYPE_LABELS,
} from "./membership-api";
import { type ChosenContact, ContactChooser, NewContactForm } from "./membership-contact";
import { paymentItems, RefundDialog } from "./membership-payments";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";
import { focusSoon, wrap } from "./record-documents";
import { formatAdded, formatDueDate } from "./records-api";

// "Needs attention": the payments and requests core couldn't finish. It is shown only when there
// are some. The reason shown never says why a contact couldn't be matched.

const TEXT = {
  listFailed: "Couldn't load the requests that need attention. Try again.",
  intro: "Online payments and requests that couldn't be finished. Choose what to do with each one.",
  noName: "Name not kept",
  noNameWhy: "The payment came more than 7 days after the form was sent. Find the payer in Stripe.",
  amountUnknown: "The amount isn't known here. Check it in Stripe.",
  needPeople: "Someone who can see People can choose the contact.",
  needRefund: "Someone who can refund gifts can refund this.",
  finishPaid: "The person you choose becomes an active member, or gets the term added.",
  finishUnpaid:
    "The person you choose is saved as a Pending member. Activate them once they have paid.",
  contact: "Choose a contact.",
  findPayer: "Find the payer in Stripe.",
  finishFailed: "The request couldn't be finished. Try again.",
  removeFailed: "The request couldn't be removed. Try again.",
} as const;

const REASONS: Readonly<Record<AttentionRequest["reason"], string>> = {
  no_single_contact: "We couldn't match this to one contact.",
  already_has_plan: "This person already has this plan, so it needs your decision.",
  amount_differs: "The amount taken is different from the price.",
  second_repeat:
    "A membership already pays every month, so these new monthly payments are being cancelled.",
  membership_gone: "The membership this payment was for can't be found.",
};

/** Each refusal of finishing a request, in words. A request with no payment is removed instead. */
function finishWords(code: string | null, paid: boolean): string | undefined {
  const instead = paid ? "refund the payment" : "remove the request";
  const words: Readonly<Record<string, string>> = {
    contact_gone: MESSAGES.contactGone,
    already_member: `This person already has this membership. Choose another contact, or ${instead}.`,
    invalid_status: `This person's membership of this plan is Pending. Delete that membership first, or ${instead}.`,
    term_not_started:
      "This person's membership already has a term that hasn't started. Refund the payment instead.",
    overlaps_term:
      "The dates paid for overlap this person's membership, and part of a year can't be moved. Refund the payment instead.",
  };
  return code === null ? undefined : words[code];
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly requests: readonly AttentionRequest[];
      readonly total: number;
      readonly nextCursor: string | null;
    };

/** Where focus goes once the list has been read again, when what was used has gone. */
interface After {
  /** Set when the row may still be there, and its button then keeps the focus. */
  readonly keep?: string;
}

interface Open {
  readonly action: "finish" | "refund" | "remove";
  readonly request: AttentionRequest;
}

export function AttentionSection({
  slug,
  timeZone,
  title,
  onMessage,
  onProblem,
  onChanged,
}: {
  readonly slug: string;
  readonly timeZone: string;
  /** The screen's title: where focus goes when the section has emptied. */
  readonly title: RefObject<HTMLHeadingElement | null>;
  readonly onMessage: (message: string) => void;
  readonly onProblem: (message: string | null) => void;
  /** A request changed, so the members may have too. */
  readonly onChanged: () => void;
}) {
  const writes = useMembershipWrites();
  const { access } = usePeopleAccess();
  const canChoose = access.permissions["people.view"] === true;
  const canRefund = access.permissions["giving.refund"] === true;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [open, setOpen] = useState<Open | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | undefined>(undefined);
  const [moreFailed, setMoreFailed] = useState<string | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);
  /** How many pages are shown, so that a reload keeps them. */
  const pages = useRef(1);
  const after = useRef<After | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const addedHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    const current = () => generation.current === mine;
    void (async () => {
      const requests: AttentionRequest[] = [];
      let cursor: string | undefined;
      let total = 0;
      let nextCursor: string | null = null;
      for (let page = 0; page < pages.current; page += 1) {
        const outcome = await listAttention(slug, cursor, current);
        if (outcome.kind === "stale") {
          return;
        }
        if (outcome.kind !== "ok") {
          setLoad({
            kind: "error",
            message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
          });
          return;
        }
        requests.push(...outcome.data.requests);
        total = outcome.data.total;
        nextCursor = outcome.data.nextCursor;
        if (nextCursor === null) {
          break;
        }
        cursor = nextCursor;
      }
      setLoad({ kind: "ready", requests, total, nextCursor });
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, reloadKey]);

  useEffect(() => {
    const want = after.current;
    if (want === null || load.kind !== "ready") {
      return;
    }
    after.current = null;
    if (load.requests.length === 0) {
      focusSoon(title);
    } else if (!load.requests.some((request) => request.id === want.keep)) {
      focusSoon(heading);
    }
  }, [load, title]);

  useEffect(() => {
    if (added !== null) {
      addedHeading.current?.focus();
    }
  }, [added]);

  /** Closes what is open and reads the list again. */
  function changed(result: { readonly ok: boolean; readonly message: string }, keep?: string) {
    setOpen(null);
    onMessage(result.ok ? result.message : "");
    onProblem(result.ok ? null : result.message);
    after.current = keep === undefined ? {} : { keep };
    setReloadKey((key) => key + 1);
    onChanged();
  }

  async function more(cursor: string) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setMoreFailed(null);
    const mine = generation.current;
    const outcome = await listAttention(slug, cursor, () => generation.current === mine);
    inFlight.current = false;
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind !== "ok") {
      setMoreFailed(outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed);
      return;
    }
    pages.current += 1;
    setAdded(outcome.data.requests[0]?.id ?? null);
    setLoad((now) =>
      now.kind === "ready"
        ? {
            kind: "ready",
            requests: [...now.requests, ...outcome.data.requests],
            total: outcome.data.total,
            nextCursor: outcome.data.nextCursor,
          }
        : now,
    );
  }

  async function remove(request: AttentionRequest) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setRemoving(true);
    setRemoveError(undefined);
    const outcome = await removeRequest(slug, request.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setRemoving(false);
    if (outcome.kind === "ok") {
      changed({ ok: true, message: "Request removed." });
    } else if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      changed({ ok: false, message: MESSAGES.requestChanged });
    } else {
      setRemoveError(writes.explain(outcome, TEXT.removeFailed));
    }
  }

  if (load.kind === "loading" || (load.kind === "ready" && load.requests.length === 0)) {
    return null;
  }
  if (load.kind === "error") {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="warning">{load.message}</Alert>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setLoad({ kind: "loading" });
            setReloadKey((key) => key + 1);
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  const off = writes.writesOff;
  const removal = open?.action === "remove" ? open.request : null;

  function details(request: AttentionRequest): DescriptionListItem[] {
    const day = (value: string) => formatDueDate(value);
    const items: DescriptionListItem[] = [
      { term: "Email", value: request.email ?? "Not kept" },
      // With no name, nothing of the form was kept, so a phone may have been given.
      { term: "Phone", value: request.phone ?? (request.name === null ? "Not kept" : "None") },
      { term: "Plan", value: `${request.planName}, ${TYPE_LABELS[request.planType]}` },
      { term: "Dates", value: `${day(request.startsOn)} to ${day(request.endsOn)}` },
      { term: "Amount asked", value: formatMoney(request.amountCents) },
    ];
    if (request.takenCents === 0) {
      items.push({ term: "Paid", value: "Not paid" });
    } else {
      if (request.takenCents !== null && request.takenCents !== request.amountCents) {
        items.push({ term: "Amount taken", value: formatMoney(request.takenCents) });
      }
      if (request.paidAt !== null) {
        items.push({ term: "Paid", value: formatAdded(request.paidAt, timeZone) });
      }
    }
    if (request.refundedCents > 0) {
      items.push({ term: "Refunded so far", value: formatMoney(request.refundedCents) });
    }
    return items;
  }

  return (
    <Panel
      title={`Needs attention (${String(load.total)})`}
      headingRef={heading}
      headingTabIndex={-1}
    >
      <p className="m-0 text-sm text-muted-foreground">{TEXT.intro}</p>
      <ul className="m-0 grid list-none gap-4 p-0">
        {load.requests.map((request, index) => {
          const who = request.name ?? TEXT.noName;
          const name = (words: string) => `${words} for ${who}, request ${String(index + 1)}`;
          const button = (action: Open["action"], words: string) => (
            <Button
              type="button"
              variant="outline"
              aria-label={name(words)}
              disabled={off}
              focusableWhenDisabled
              onClick={() => {
                onMessage("");
                onProblem(null);
                setRemoveError(undefined);
                setOpen({ action, request });
              }}
            >
              {words}
            </Button>
          );
          return (
            <li key={request.id} className="grid min-w-0 gap-2 rounded-lg border border-border p-4">
              <h3
                ref={request.id === added ? addedHeading : undefined}
                tabIndex={-1}
                className={`m-0 text-base font-semibold text-foreground ${wrap}`}
              >
                {who}
              </h3>
              {request.name === null ? (
                <p className="m-0 text-sm text-foreground">{TEXT.noNameWhy}</p>
              ) : null}
              {/* With no name, the line above is why it couldn't be matched. */}
              {request.name === null && request.reason === "no_single_contact" ? null : (
                <p className="m-0 text-sm font-medium text-foreground">{REASONS[request.reason]}</p>
              )}
              {request.takenCents === null ? (
                <p className="m-0 text-sm text-foreground">{TEXT.amountUnknown}</p>
              ) : null}
              <DescriptionList items={details(request)} />
              {request.repeats ? (
                <p className="m-0 text-sm text-foreground">Pays every month</p>
              ) : null}
              {request.canFinish && !canChoose ? (
                <p className="m-0 text-sm text-muted-foreground">{TEXT.needPeople}</p>
              ) : null}
              {request.canRefund && !canRefund ? (
                <p className="m-0 text-sm text-muted-foreground">{TEXT.needRefund}</p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {request.canFinish && canChoose ? button("finish", "Choose contact") : null}
                {request.canRefund && canRefund ? button("refund", "Refund") : null}
                {request.canRemove ? button("remove", "Remove") : null}
              </div>
            </li>
          );
        })}
      </ul>
      {moreFailed !== null ? <Alert variant="destructive">{moreFailed}</Alert> : null}
      {load.nextCursor !== null ? (
        <div>
          <Button type="button" variant="outline" onClick={() => void more(load.nextCursor!)}>
            Show more
          </Button>
        </div>
      ) : null}
      {open?.action === "finish" ? (
        <ChooseContactDialog
          slug={slug}
          request={open.request}
          timeZone={timeZone}
          onClose={() => {
            setOpen(null);
          }}
          onDone={changed}
        />
      ) : null}
      {open?.action === "refund" ? (
        <RefundDialog
          slug={slug}
          target={{
            requestId: open.request.id,
            // What is left is what was taken, less what has gone back.
            refundableCents: (open.request.takenCents ?? 0) - open.request.refundedCents,
            request: { repeats: open.request.repeats },
            about: [
              { term: "Name", value: open.request.name ?? TEXT.noName },
              ...paymentItems(open.request.paidAt, open.request.takenCents, timeZone),
            ],
          }}
          onClose={() => {
            setOpen(null);
          }}
          onDone={(result) => {
            changed(result, result.whole ? undefined : open.request.id);
          }}
        />
      ) : null}
      <ConfirmDialog
        open={removal !== null}
        onOpenChange={(next) => {
          if (!next && !removing) {
            setOpen(null);
          }
        }}
        title="Remove request?"
        description={removal === null ? "" : removalText(removal)}
        confirmLabel="Remove"
        cancelLabel="Keep it"
        tone="danger"
        pending={removing}
        {...(removeError !== undefined ? { error: removeError } : {})}
        onConfirm={() => {
          if (removal !== null) {
            void remove(removal);
          }
        }}
      />
    </Panel>
  );
}

function removalText(request: AttentionRequest): string {
  return [
    `Remove ${request.name === null ? "this request" : `the request from ${request.name}`}? It leaves this list.`,
    ...(request.takenCents === 0 ? [] : ["The record of the payment is kept."]),
    ...(request.repeats ? ["Any monthly payments for it are stopped if no member has them."] : []),
    "This cannot be undone.",
  ].join(" ");
}

/** What a request is about, for the dialog that covers the list. */
function aboutItems(request: AttentionRequest, timeZone: string): DescriptionListItem[] {
  const amount =
    request.takenCents === null || request.takenCents === 0
      ? { term: "Amount asked", value: formatMoney(request.amountCents) }
      : { term: "Amount taken", value: formatMoney(request.takenCents) };
  const plan = { term: "Plan", value: `${request.planName}, ${TYPE_LABELS[request.planType]}` };
  if (request.name === null) {
    return [
      plan,
      amount,
      ...(request.paidAt === null
        ? []
        : [{ term: "Paid", value: formatAdded(request.paidAt, timeZone) }]),
    ];
  }
  return [
    { term: "Name", value: request.name },
    { term: "Email", value: request.email ?? "Not kept" },
    { term: "Phone", value: request.phone ?? "None" },
    plan,
    amount,
  ];
}

/** Says whose payment it is, or whose request: an adult contact, as for Add member. */
function ChooseContactDialog({
  slug,
  request,
  timeZone,
  onClose,
  onDone,
}: {
  readonly slug: string;
  readonly request: AttentionRequest;
  readonly timeZone: string;
  readonly onClose: () => void;
  readonly onDone: (result: { readonly ok: boolean; readonly message: string }) => void;
}) {
  const writes = useMembershipWrites();
  const canCreate = usePeopleAccess().access.permissions["people.manage"] === true;
  const contactFormId = useId();
  const errorId = useId();
  const [newContact, setNewContact] = useState(false);
  const [contact, setContact] = useState<ChosenContact | null>(null);
  const [missing, setMissing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const contactGroup = useRef<HTMLFieldSetElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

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

  const paid = request.takenCents !== 0;

  async function finish() {
    if (inFlight.current || writes.writesOff) {
      return;
    }
    if (contact === null) {
      setMissing(true);
      contactGroup.current?.focus();
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    const outcome = await resolveRequest(slug, request.id, contact.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      onDone({ ok: true, message: "Request finished." });
      return;
    }
    if (
      outcome.kind === "failed" &&
      (outcome.status === 404 || (outcome.status === 409 && outcome.error === "conflict"))
    ) {
      onDone({ ok: false, message: MESSAGES.requestChanged });
      return;
    }
    setProblem(
      (outcome.kind === "failed" && outcome.status === 409
        ? finishWords(outcome.error, paid)
        : undefined) ?? writes.explain(outcome, TEXT.finishFailed),
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title="Choose contact"
      description={paid ? TEXT.finishPaid : TEXT.finishUnpaid}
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
              type="button"
              disabled={saving || writes.writesOff}
              focusableWhenDisabled
              onClick={() => void finish()}
            >
              Use this contact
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
            setMissing(false);
            setNewContact(false);
          }}
        />
      ) : null}
      <div className={newContact ? "hidden" : "grid gap-3"}>
        <DescriptionList items={aboutItems(request, timeZone)} />
        {request.name === null ? (
          <p className="m-0 text-sm text-foreground">{TEXT.findPayer}</p>
        ) : null}
        {problem !== null ? (
          <Alert variant="destructive" role="alert">
            {problem}
          </Alert>
        ) : null}
        <fieldset
          ref={contactGroup}
          tabIndex={-1}
          aria-describedby={missing ? errorId : undefined}
          className="m-0 grid min-w-0 gap-2 border-0 p-0"
        >
          <legend className="sr-only">Contact</legend>
          <ContactChooser
            slug={slug}
            chosen={contact}
            onChoose={(next) => {
              setContact(next);
              setMissing(false);
              setProblem(null);
            }}
            {...(canCreate
              ? {
                  onNewContact: () => {
                    setNewContact(true);
                  },
                }
              : {})}
          />
          {missing ? (
            <p id={errorId} role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
              {TEXT.contact}
            </p>
          ) : null}
        </fieldset>
      </div>
    </Dialog>
  );
}
