import {
  Alert,
  Button,
  DataTable,
  type DataTableColumn,
  DescriptionList,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import {
  formatMoney,
  type MemberDetail,
  MESSAGES,
  type MemberTerm,
  readMember,
  resendReceipt,
  STATE_LABELS,
  STATE_TONES,
  type TermPayment,
  TYPE_LABELS,
} from "./membership-api";
import { type MemberAction, useMemberActions } from "./membership-dialogs";
import {
  CancelMonthlyDialog,
  paymentItems,
  type PaymentResult,
  RefundDialog,
} from "./membership-payments";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";
import { focusSoon, wrap } from "./record-documents";
import { dayIn, formatAdded, formatDueDate } from "./records-api";

// One member: details, notes and every term. Which member it is lives in state only.

const TEXT = {
  failed: "Couldn't load the membership. Try again.",
  changed: "This has changed. The membership has been loaded again.",
  notFailed: "This receipt is no longer marked as failed.",
  resendFailed: "The receipt could not be sent again. Try again.",
} as const;

const RECEIPT_WORDS = {
  pending: "Receipt waiting",
  sent: "Receipt sent",
  failed: "Receipt failed",
} as const;

const REPEAT_LABELS = {
  pending: "Not started yet",
  active: "Active",
  past_due: "Payment overdue",
  cancelled: "Cancelled",
} as const;

const NONE = <span className="text-muted-foreground">None</span>;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string; readonly gone: boolean }
  | { readonly kind: "ready"; readonly member: MemberDetail; readonly timeZone: string };

interface MemberPageProps {
  readonly slug: string;
  readonly id: string;
  readonly onBack: () => void;
  readonly onDeleted: () => void;
}

export function MemberPage({ slug, id, onBack, onDeleted }: MemberPageProps) {
  const writes = useMembershipWrites();
  const canRefund = usePeopleAccess().access.permissions["giving.refund"] === true;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  /** The term whose refund is open, or the monthly payment's cancel. */
  const [refunding, setRefunding] = useState<{
    readonly payment: TermPayment;
    readonly invoiceNumber: string;
    readonly timeZone: string;
  } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const resending = useRef(false);
  const termsHeading = useRef<HTMLHeadingElement>(null);
  const monthlyHeading = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const actions = useMemberActions(slug, {
    onDone: (action, done) => {
      if (action === "delete") {
        onDeleted();
        return;
      }
      setMessage(done);
      reload();
      // The button for Activate or Make inactive is replaced by the other one.
      if (action === "activate" || action === "deactivate") {
        focusSoon(heading);
      }
    },
    onStale: reload,
  });

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await readMember(slug, id, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setLoad({
          kind: "ready",
          member: outcome.data.membership,
          timeZone: outcome.data.timeZone,
        });
        return;
      }
      const gone = outcome.kind === "failed" && outcome.status === 404;
      setLoad({
        kind: "error",
        gone,
        message: gone
          ? MESSAGES.gone
          : outcome.kind === "unavailable"
            ? MESSAGES.offline
            : TEXT.failed,
      });
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, id, reloadKey]);

  // The list's button that opened the member has gone: focus goes to the name, once.
  const focused = useRef(false);
  useEffect(() => {
    if (load.kind === "ready" && !focused.current) {
      focused.current = true;
      heading.current?.focus();
    }
  }, [load.kind]);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button type="button" variant="outline" onClick={onBack}>
          Back to members
        </Button>
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null && !(load.kind === "error" && load.message === problem) ? (
        <Alert variant="destructive">{problem}</Alert>
      ) : null}
      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading the membership</span>
          <Skeleton />
        </div>
      ) : null}
      {load.kind === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">{load.message}</Alert>
          {load.gone ? null : (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setLoad({ kind: "loading" });
                reload();
              }}
            >
              Retry
            </Button>
          )}
        </div>
      ) : null}
      {load.kind === "ready" ? (
        <>
          {details(load.member, load.timeZone)}
          {monthlyPayment(load.member, load.timeZone)}
          {terms(load.member, load.timeZone)}
        </>
      ) : null}
      {actions.dialog}
      {refunding !== null ? (
        <RefundDialog
          slug={slug}
          target={{
            requestId: refunding.payment.requestId,
            refundableCents: refunding.payment.refundableCents,
            paysMonthly:
              load.kind === "ready" &&
              load.member.repeat !== null &&
              load.member.repeat.status !== "cancelled" &&
              !load.member.repeat.cancelPending,
            about: [
              { term: "Invoice", value: refunding.invoiceNumber },
              ...paymentItems(
                refunding.payment.paidAt,
                refunding.payment.takenCents,
                refunding.timeZone,
              ),
            ],
          }}
          onClose={() => {
            setRefunding(null);
          }}
          onDone={(result) => {
            setRefunding(null);
            paymentDone(result);
            // A payment refunded in whole has no Refund button any more.
            if (result.whole) {
              focusSoon(termsHeading);
            }
          }}
        />
      ) : null}
      {cancelling ? (
        <CancelMonthlyDialog
          slug={slug}
          membershipId={id}
          onClose={() => {
            setCancelling(false);
          }}
          onDone={(result) => {
            setCancelling(false);
            paymentDone(result);
            focusSoon(monthlyHeading);
          }}
        />
      ) : null}
    </div>
  );

  function paymentDone(result: PaymentResult) {
    setMessage(result.ok ? result.message : "");
    setProblem(result.ok ? null : result.message);
    reload();
  }

  async function resend(requestId: string) {
    if (resending.current) {
      return;
    }
    resending.current = true;
    setMessage("");
    setProblem(null);
    const outcome = await resendReceipt(slug, requestId);
    resending.current = false;
    if (outcome.kind === "ok") {
      paymentDone({ ok: true, message: "The receipt will be sent again shortly." });
    } else if (outcome.kind === "failed" && outcome.status === 404) {
      paymentDone({ ok: false, message: TEXT.changed });
    } else if (outcome.kind === "failed" && outcome.error === "invalid_status") {
      paymentDone({ ok: false, message: TEXT.notFailed });
    } else {
      paymentDone({ ok: false, message: writes.explain(outcome, TEXT.resendFailed) });
    }
    focusSoon(termsHeading);
  }

  function monthlyPayment(member: MemberDetail, timeZone: string) {
    const repeat = member.repeat;
    if (repeat === null) {
      return null;
    }
    const cancelled = repeat.status === "cancelled";
    return (
      <Panel title="Monthly payment" headingRef={monthlyHeading} headingTabIndex={-1}>
        <DescriptionList
          items={[
            { term: "Amount", value: `${formatMoney(repeat.amountCents)} a month` },
            ...(repeat.nextPaymentAt === null || cancelled || repeat.cancelPending
              ? []
              : [
                  {
                    term: "Next payment",
                    value: formatAdded(repeat.nextPaymentAt, timeZone),
                  },
                ]),
            {
              term: "State",
              value: repeat.cancelPending ? "Being cancelled" : REPEAT_LABELS[repeat.status],
            },
          ]}
        />
        {repeat.cancelPending ? (
          <p role="status" className="m-0 text-sm text-foreground">
            Cancelling. We&apos;re waiting for confirmation.
          </p>
        ) : null}
        {cancelled || repeat.cancelPending ? null : (
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={writes.writesOff}
              focusableWhenDisabled
              onClick={() => {
                setMessage("");
                setProblem(null);
                setCancelling(true);
              }}
            >
              Cancel monthly payments
            </Button>
          </div>
        )}
      </Panel>
    );
  }

  function payment(term: MemberTerm, timeZone: string) {
    const paid = term.payment;
    if (paid === null) {
      return <span>Not paid online</span>;
    }
    const when = paid.paidAt === null ? "" : ` on ${formatAdded(paid.paidAt, timeZone)}`;
    const amount = paid.takenCents === null ? "amount not known" : formatMoney(paid.takenCents);
    return (
      <span className="grid min-w-0 justify-items-start gap-1">
        <span>{`Paid online${when}, ${amount}`}</span>
        {paid.refundedCents > 0 ? (
          <span>{`${formatMoney(paid.refundedCents)} refunded`}</span>
        ) : null}
        {paid.disputed ? <StatusBadge tone="danger">Disputed</StatusBadge> : null}
        {paid.receiptStatus === null ? null : <span>{RECEIPT_WORDS[paid.receiptStatus]}</span>}
        {paid.receiptStatus === "failed" ? (
          <Button
            type="button"
            variant="outline"
            aria-label={`Send receipt again for ${term.invoiceNumber}`}
            disabled={writes.writesOff}
            focusableWhenDisabled
            onClick={() => void resend(paid.requestId)}
          >
            Send receipt again
          </Button>
        ) : null}
        {canRefund && paid.refundableCents > 0 ? (
          <Button
            type="button"
            variant="outline"
            aria-label={`Refund ${term.invoiceNumber}`}
            disabled={writes.writesOff}
            focusableWhenDisabled
            onClick={() => {
              setMessage("");
              setProblem(null);
              setRefunding({ payment: paid, invoiceNumber: term.invoiceNumber, timeZone });
            }}
          >
            Refund
          </Button>
        ) : null}
      </span>
    );
  }

  function details(member: MemberDetail, timeZone: string) {
    const off = writes.writesOff || actions.busy;
    const today = dayIn(new Date(), timeZone);
    const button = (action: MemberAction, label: string) => (
      <Button
        type="button"
        variant="outline"
        disabled={off}
        focusableWhenDisabled
        onClick={() => {
          setMessage("");
          setProblem(null);
          const repeat = member.repeat;
          actions.start(action, {
            id: member.id,
            name: member.name,
            monthly:
              repeat === null || repeat.status === "cancelled"
                ? null
                : repeat.cancelPending
                  ? "cancelling"
                  : repeat.amountCents,
          });
        }}
      >
        {label}
      </Button>
    );
    return (
      <Panel
        title={member.name}
        headingRef={heading}
        headingTabIndex={-1}
        actions={
          <>
            {button("edit", "Edit")}
            {button("renew", "Renew")}
            {(member.status === "pending" || member.status === "inactive") && member.endsOn >= today
              ? button("activate", "Activate")
              : null}
            {member.status === "inactive" ? null : button("deactivate", "Make inactive")}
            {button("delete", "Delete")}
          </>
        }
      >
        <div>
          <StatusBadge tone={STATE_TONES[member.status]}>{STATE_LABELS[member.status]}</StatusBadge>
        </div>
        <DescriptionList
          items={[
            { term: "Membership number", value: member.number },
            { term: "Email", value: member.email || NONE },
            { term: "Phone", value: member.phone || NONE },
            { term: "Plan", value: `${member.planName}, ${TYPE_LABELS[member.planType]}` },
            { term: "Renewal date", value: formatDueDate(member.renewalDate) },
            { term: "Membership emails", value: member.emailsEnabled ? "On" : "Off" },
            {
              term: "Notes",
              value: member.notes ? (
                <span className="block whitespace-pre-line">{member.notes}</span>
              ) : (
                NONE
              ),
            },
            { term: "Added", value: formatAdded(member.createdAt, timeZone) },
          ]}
        />
      </Panel>
    );
  }

  function terms(member: MemberDetail, timeZone: string) {
    const day = (value: string) => (
      <span className="whitespace-nowrap">{formatDueDate(value)}</span>
    );
    const columns: DataTableColumn<MemberTerm>[] = [
      {
        key: "plan",
        header: "Plan",
        primary: true,
        render: (row) => <span className={wrap}>{row.planName}</span>,
      },
      { key: "starts", header: "Starts", render: (row) => day(row.startsOn) },
      { key: "ends", header: "Ends", render: (row) => day(row.endsOn) },
      {
        key: "amount",
        header: "Amount",
        render: (row) => <span className="whitespace-nowrap">{formatMoney(row.amountCents)}</span>,
      },
      {
        key: "invoice",
        header: "Invoice",
        render: (row) => <span className="whitespace-nowrap">{row.invoiceNumber}</span>,
      },
      ...(member.terms.some((term) => term.payment !== null)
        ? [
            {
              key: "payment",
              header: "Payment",
              render: (row: MemberTerm) => payment(row, timeZone),
            },
          ]
        : []),
    ];
    return (
      <Panel title="Terms" headingRef={termsHeading} headingTabIndex={-1}>
        <DataTable
          aria-label="Terms"
          columns={columns}
          rows={[...member.terms]}
          rowKey={(row) => row.id}
        />
      </Panel>
    );
  }
}
