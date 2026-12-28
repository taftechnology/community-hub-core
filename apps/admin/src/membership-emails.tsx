import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  EmptyState,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import {
  EMAIL_STATUS_LABELS,
  EMAIL_STATUS_TONES,
  type EmailLine,
  type EmailLog,
  KIND_LABELS,
  listEmails,
  listMembers,
  MESSAGES,
  REASON_WORDS,
  removeEmails,
} from "./membership-api";
import { useMembershipWrites } from "./membership-writes";
import { focusSoon, wrap } from "./record-documents";
import { formatAdded } from "./records-api";
import { ZoneNote } from "./zone-note";

// The Emails tab: the log of the emails to members, and removing lines from it.

const TEXT = {
  listFailed: "Couldn't load the email log. Try again.",
  empty: "No emails yet",
  removeFailed: "The lines could not be removed. Try again.",
  alreadyRemoved: "Those lines had already been removed.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: EmailLog; readonly timeZone: string };

/** What the confirm step is about: the lines, and how many of them are still waiting. */
interface Doomed {
  readonly ids: readonly string[];
  readonly waiting: number;
}

const lines = (count: number) =>
  count === 1 ? "1 line" : `${count.toLocaleString("en-AU")} lines`;

function confirmWords({ ids, waiting }: Doomed): string {
  const again =
    ids.length === 1
      ? "Removing a line does not send the email again."
      : "Removing lines does not send the emails again.";
  if (waiting === 0) {
    return `This takes ${ids.length === 1 ? "it" : "them"} off the log. ${again}`;
  }
  const stops =
    waiting === 1
      ? "1 email is still waiting. Removing it also stops it from being sent."
      : `${waiting.toLocaleString("en-AU")} emails are still waiting. Removing them also stops them from being sent.`;
  return `This takes ${ids.length === 1 ? "it" : "them"} off the log. ${again} ${stops}`;
}

interface EmailsTabProps {
  readonly slug: string;
  /** Null until the Members list has said the community's time zone. */
  readonly zone: string | null;
  readonly onZone: (timeZone: string) => void;
}

export function EmailsTab({ slug, zone, onZone }: EmailsTabProps) {
  const writes = useMembershipWrites();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  /** The cursor of each page passed: the last one is the page shown. */
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [doomed, setDoomed] = useState<Doomed | null>(null);
  const lastDoomed = useRef<Doomed | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const knownZone = useRef(zone);
  const cursor = cursors.at(-1);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    const current = () => generation.current === mine;
    const fail = (kind: "unavailable" | "failed") => {
      setLoad({
        kind: "error",
        message: kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
      });
    };
    // A choice never carries to what is loaded next.
    setChosen(new Set());
    void (async () => {
      // The log's answer has no time zone: it is the one the Members list says.
      if (knownZone.current === null) {
        const members = await listMembers({ communitySlug: slug }, current);
        if (members.kind === "stale") {
          return;
        }
        if (members.kind !== "ok") {
          fail(members.kind);
          return;
        }
        knownZone.current = members.data.timeZone;
        onZone(members.data.timeZone);
      }
      const outcome = await listEmails(slug, cursor, current);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        fail(outcome.kind);
        return;
      }
      if (outcome.data.emails.length === 0 && cursor !== undefined) {
        setCursors((pages) => pages.slice(0, -1));
        return;
      }
      setLoad({ kind: "ready", data: outcome.data, timeZone: knownZone.current });
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, cursor, reloadKey, onZone]);

  function turnPage(next: readonly string[]) {
    setMessage("");
    setLoad({ kind: "loading" });
    setChosen(new Set());
    setCursors(next);
    focusSoon(heading);
  }

  async function confirmRemove(target: Doomed) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setRemoving(true);
    setRemoveError(undefined);
    const outcome = await removeEmails(slug, target.ids, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setRemoving(false);
    if (outcome.kind !== "ok") {
      setRemoveError(writes.explain(outcome, TEXT.removeFailed, { gone: TEXT.removeFailed }));
      return;
    }
    const { removed } = outcome.data;
    setDoomed(null);
    setChosen(new Set());
    setMessage(removed === 0 ? TEXT.alreadyRemoved : `Removed ${lines(removed)}.`);
    reload();
    focusSoon(heading);
  }

  const data = load.kind === "ready" ? load.data : null;
  const rows = data?.emails ?? [];
  const off = writes.writesOff || removing;
  const picked = rows.filter((row) => chosen.has(row.id));
  const shown = doomed ?? lastDoomed.current;

  const columns: DataTableColumn<EmailLine>[] = [
    {
      key: "select",
      header: "Select",
      srHeader: true,
      render: (row) => (
        <Checkbox
          hideLabel
          // The line number keeps two emails of one kind to one person apart.
          label={`Select line ${String(rows.indexOf(row) + 1)}, ${KIND_LABELS[row.kind]} email to ${row.name}`}
          checked={chosen.has(row.id)}
          disabled={off}
          onChange={(event) => {
            const next = new Set(chosen);
            if (event.target.checked) {
              next.add(row.id);
            } else {
              next.delete(row.id);
            }
            setChosen(next);
          }}
        />
      ),
    },
    {
      key: "recipient",
      header: "Recipient",
      primary: true,
      render: (row) => (
        <span className={`grid ${wrap}`}>
          <span>{row.name}</span>
          {row.email === null ? null : (
            <span className="text-sm font-normal text-muted-foreground">{row.email}</span>
          )}
        </span>
      ),
    },
    { key: "kind", header: "Email", render: (row) => KIND_LABELS[row.kind] },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={EMAIL_STATUS_TONES[row.status]}>
          {EMAIL_STATUS_LABELS[row.status]}
        </StatusBadge>
      ),
    },
    {
      key: "reason",
      header: "Reason",
      render: (row) =>
        row.status === "not_sent" && row.reason !== null ? (
          <span className={wrap}>{REASON_WORDS[row.reason]}</span>
        ) : null,
    },
    {
      key: "date",
      header: "Date",
      render: (row) => (
        <span className="whitespace-nowrap">
          {load.kind === "ready" ? formatAdded(row.date, load.timeZone) : ""}
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      <ZoneNote zone={load.kind === "ready" ? load.timeZone : null} />
      <Panel title="Email log" headingRef={heading} headingTabIndex={-1}>
        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading the email log</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{load.message}</Alert>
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
          </div>
        ) : null}
        {data !== null && rows.length === 0 ? <EmptyState message={TEXT.empty} /> : null}
        {data !== null && rows.length > 0 ? (
          <>
            <p className="m-0 text-sm text-muted-foreground">
              {data.sent === 1
                ? "1 email sent."
                : `${data.sent.toLocaleString("en-AU")} emails sent.`}
            </p>
            <div className="flex flex-wrap items-center gap-4">
              <Checkbox
                label="Select all on this page"
                checked={picked.length === rows.length}
                disabled={off}
                onChange={(event) => {
                  setChosen(new Set(event.target.checked ? rows.map((row) => row.id) : []));
                }}
              />
              <Button
                type="button"
                variant="outline"
                disabled={off || picked.length === 0}
                focusableWhenDisabled
                onClick={() => {
                  setMessage("");
                  setRemoveError(undefined);
                  const next = {
                    ids: picked.map((row) => row.id),
                    waiting: picked.filter((row) => row.status === "waiting").length,
                  };
                  lastDoomed.current = next;
                  setDoomed(next);
                }}
              >
                Remove
              </Button>
              {picked.length > 0 ? (
                <span className="text-sm text-foreground">{`${lines(picked.length)} chosen`}</span>
              ) : null}
            </div>
            <DataTable
              aria-label="Email log"
              columns={columns}
              rows={[...rows]}
              rowKey={(row) => row.id}
            />
          </>
        ) : null}
        {data !== null && (cursors.length > 0 || data.nextCursor !== null) ? (
          <div className="flex flex-wrap justify-end gap-2">
            {cursors.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  turnPage(cursors.slice(0, -1));
                }}
              >
                Previous page
              </Button>
            ) : null}
            {data.nextCursor !== null ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  turnPage([...cursors, data.nextCursor as string]);
                }}
              >
                Next page
              </Button>
            ) : null}
          </div>
        ) : null}
      </Panel>
      <ConfirmDialog
        open={doomed !== null}
        onOpenChange={(open) => {
          if (!open && !removing) {
            setDoomed(null);
          }
        }}
        title={shown === null ? "" : `Remove ${lines(shown.ids.length)}?`}
        description={shown === null ? "" : confirmWords(shown)}
        confirmLabel="Remove"
        cancelLabel="Cancel"
        tone="danger"
        pending={removing}
        {...(removeError !== undefined ? { error: removeError } : {})}
        onConfirm={() => {
          if (doomed !== null) {
            void confirmRemove(doomed);
          }
        }}
      />
    </div>
  );
}
