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
  STATE_LABELS,
  STATE_TONES,
  TYPE_LABELS,
} from "./membership-api";
import { type MemberAction, useMemberActions } from "./membership-dialogs";
import { useMembershipWrites } from "./membership-writes";
import { focusSoon, wrap } from "./record-documents";
import { dayIn, formatAdded, formatDueDate } from "./records-api";

// One member: details, notes and every term. Which member it is lives in state only.

const TEXT = {
  failed: "Couldn't load the membership. Try again.",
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
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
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
    onProblem: setProblem,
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
          {terms(load.member)}
        </>
      ) : null}
      {actions.dialog}
    </div>
  );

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
          actions.start(action, { id: member.id, name: member.name });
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

  function terms(member: MemberDetail) {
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
    ];
    return (
      <Panel title="Terms">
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
