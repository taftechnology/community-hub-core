import {
  BROADCAST_STATUSES,
  type BroadcastDetail,
  type BroadcastRow,
  type BroadcastsListResponse,
} from "@community-hub/contracts/broadcasts";
import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DropdownMenu,
  EmptyState,
  Field,
  Pagination,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
} from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import {
  deleteBroadcast,
  failureText,
  formatMoment,
  listBroadcasts,
  MESSAGES,
  people,
  readBroadcast,
  audienceText,
  STATUS_LABELS,
  STATUS_TONES,
  STOP_REASONS,
  zoneName,
} from "./broadcasts-api";
import { BroadcastCompose } from "./broadcasts-compose";
import { BroadcastView } from "./broadcasts-view";
import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { useWritesOff } from "./writes-off";

// Communication -> Broadcast Messages: the history. Which screen is showing, and which message it
// is about, lives in state and nowhere else: nothing about a message is written to the address.

const TITLE = "Broadcast Messages";
const REFRESH_MS = 10_000;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "offline" }
  | { readonly kind: "ready"; readonly data: BroadcastsListResponse };

type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "compose" }
  | { readonly kind: "view"; readonly message: BroadcastDetail };

// Sending now, or due and about to be: what the list shows of it will change on its own. A due
// message stays where it is while sending is switched off.
function moving(row: BroadcastRow, sendingEnabled: boolean): boolean {
  return (
    row.status === "sending" ||
    (sendingEnabled && row.status === "scheduled" && Date.parse(row.scheduledAt) <= Date.now())
  );
}

export function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.visibilityState === "hidden");
  useEffect(() => {
    const change = () => {
      setHidden(document.visibilityState === "hidden");
    };
    document.addEventListener("visibilitychange", change);
    return () => {
      document.removeEventListener("visibilitychange", change);
    };
  }, []);
  return hidden;
}

function timeOf(row: BroadcastRow, timeZone: string): string {
  const at = (value: string) => formatMoment(value, timeZone);
  switch (row.status) {
    case "scheduled":
      return `Due ${at(row.scheduledAt)}`;
    case "sending":
      return `Started ${at(row.startedAt ?? row.scheduledAt)}`;
    default:
      return at(row.finishedAt ?? row.startedAt ?? row.scheduledAt);
  }
}

function countsOf(row: BroadcastRow): string {
  if (row.status === "scheduled") {
    return "Counted when sending starts";
  }
  const { counts } = row;
  return [
    people(counts.people),
    `${String(counts.sent)} sent`,
    `${String(counts.failed)} failed`,
    `${String(counts.unsure)} unsure`,
    `${String(counts.notSent)} not sent${row.status === "sending" ? " yet" : ""}`,
  ].join(", ");
}

function deleteWords(message: BroadcastDetail): { title: string; description: string } {
  const mayHaveIt =
    message.mayHaveIt > 0 ? ` ${people(message.mayHaveIt)} may already have it.` : "";
  switch (message.status) {
    case "scheduled":
      return {
        title: "Delete and cancel this message?",
        description:
          "It hasn't been sent. Deleting it cancels it and removes it from the history. This can't be undone.",
      };
    case "sending":
      return {
        title: "Delete and stop this message?",
        description: `It is being sent now. Deleting it stops it.${mayHaveIt} It also removes it from the history, and this can't be undone.`,
      };
    default:
      return {
        title: "Delete this message?",
        description: `This removes it from the history and can't be undone.${mayHaveIt}`,
      };
  }
}

export function BroadcastsPage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const permitted = access.permissions["broadcasts.send"] === true;
  const entitled = access.entitlements["communications.email"] === true;

  if (!permitted) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <p>You do not have access to this page.</p>
      </div>
    );
  }
  if (!entitled) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <Alert variant="warning">
          Broadcast Messages is not included in your plan. Upgrade your plan to email your
          community.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <p>Choose a community to see its messages.</p>
      </div>
    );
  }
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return <History key={`${slug}|${String(version)}`} communitySlug={slug} />;
}

/** The event the RSVP report asked to write to, or null. */
function rsvpEventOf(state: unknown): { id: string; title: string } | null {
  const event = (state as { rsvpEvent?: { id?: unknown; title?: unknown } } | null)?.rsvpEvent;
  return typeof event?.id === "string" && typeof event.title === "string"
    ? { id: event.id, title: event.title }
    : null;
}

/** True when Membership asked to write to the active members. */
function membersAsked(state: unknown): boolean {
  return (state as { audience?: unknown } | null)?.audience === "members";
}

function History({ communitySlug }: { communitySlug: string }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { writesOff, refused } = useWritesOff();
  const [rsvpEvent, setRsvpEvent] = useState(() => rsvpEventOf(location.state));
  const [members, setMembers] = useState(() => membersAsked(location.state));
  const [mode, setMode] = useState<Mode>(() => ({
    kind: rsvpEvent === null && !members ? "list" : "compose",
  }));
  // Read once: a reload, Back or Forward never repeats it.
  useEffect(() => {
    if (rsvpEventOf(location.state) !== null || membersAsked(location.state)) {
      void navigate(location.pathname, { replace: true, state: null });
    }
  }, [location.state, location.pathname, navigate]);
  const [status, setStatus] = useState("");
  // The cursor of each page after the first, so Previous page can go back.
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const cursor = cursors.at(-1) ?? null;
  const [reloadKey, setReloadKey] = useState(0);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [retryTick, setRetryTick] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [doomed, setDoomed] = useState<BroadcastDetail | null>(null);
  const lastDoomed = useRef<BroadcastDetail | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const generation = useRef(0);
  // Opening a message has its own count: a refresh of the list must not drop it.
  const opening = useRef(0);
  const hidden = usePageHidden();

  const fetchList = useCallback(
    async (quiet: boolean) => {
      const mine = ++generation.current;
      if (!quiet) {
        setLoad({ kind: "loading" });
      }
      const outcome = await listBroadcasts(communitySlug, status, cursor);
      if (generation.current !== mine) {
        return;
      }
      if (outcome.kind === "ok") {
        if (outcome.data.broadcasts.length === 0 && cursor !== null) {
          setCursors((current) => current.slice(0, -1));
          return;
        }
        setLoad({ kind: "ready", data: outcome.data });
        return;
      }
      // A quiet refresh that fails keeps what is shown and tries again, unless it is now refused.
      const refused =
        outcome.kind === "failed" && (outcome.status === 403 || outcome.status === 404);
      if (quiet && !refused) {
        setRetryTick((tick) => tick + 1);
        return;
      }
      setLoad({ kind: outcome.kind === "unavailable" ? "offline" : "error" });
    },
    [communitySlug, status, cursor],
  );

  useEffect(() => {
    void fetchList(false);
  }, [fetchList, reloadKey]);

  useEffect(
    () => () => {
      generation.current += 1;
      opening.current += 1;
    },
    [],
  );

  const data = load.kind === "ready" ? load.data : null;
  const rows = data?.broadcasts ?? [];
  const refresh =
    mode.kind === "list" &&
    !hidden &&
    rows.some((row) => moving(row, data?.sendingEnabled === true));

  useEffect(() => {
    if (!refresh) {
      return;
    }
    const timer = setTimeout(() => void fetchList(true), REFRESH_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [refresh, data, retryTick, fetchList]);

  const reload = () => {
    setReloadKey((key) => key + 1);
  };

  function backToList() {
    setRsvpEvent(null);
    setMembers(false);
    setMode({ kind: "list" });
    reload();
  }

  // Every read is fresh: the delete step says how many may have it as of now.
  async function open(id: string, then: (message: BroadcastDetail) => void) {
    setNotice(null);
    setProblem(null);
    const mine = ++opening.current;
    const outcome = await readBroadcast(communitySlug, id);
    if (opening.current !== mine) {
      return;
    }
    if (outcome.kind === "ok") {
      then(outcome.data);
      return;
    }
    setProblem(failureText(outcome, "The message could not be opened. Try again."));
    if (outcome.kind === "failed" && outcome.status === 404) {
      backToList();
    }
  }

  function askDelete(message: BroadcastDetail) {
    lastDoomed.current = message;
    setDialogError(undefined);
    setDoomed(message);
  }

  async function confirmDelete() {
    if (doomed === null) {
      return;
    }
    setDeleting(true);
    setDialogError(undefined);
    const outcome = await deleteBroadcast(communitySlug, doomed.id);
    setDeleting(false);
    if (outcome.kind !== "ok") {
      const refusal = refused(outcome);
      if (refusal !== null) {
        setDoomed(null);
        setProblem(refusal);
        return;
      }
      setDialogError(failureText(outcome, "The message could not be deleted. Try again."));
      if (outcome.kind === "failed" && outcome.status === 404) {
        reload();
      }
      return;
    }
    setDoomed(null);
    setNotice("Message deleted");
    backToList();
    titleRef.current?.focus();
  }

  const shownDoomed = doomed ?? lastDoomed.current;
  const words = shownDoomed === null ? null : deleteWords(shownDoomed);
  const confirmDialog = (
    <ConfirmDialog
      open={doomed !== null}
      onOpenChange={(next) => {
        if (!next) {
          setDoomed(null);
        }
      }}
      title={words?.title ?? ""}
      description={words?.description ?? ""}
      confirmLabel="Delete"
      cancelLabel="Cancel"
      tone="danger"
      pending={deleting}
      {...(dialogError !== undefined ? { error: dialogError } : {})}
      onConfirm={() => void confirmDelete()}
    />
  );

  // The last list answer's zone and switch, which the other two screens read too.
  const lastData = useRef<BroadcastsListResponse | null>(null);
  if (data !== null) {
    lastData.current = data;
  }
  const timeZone = lastData.current?.timeZone ?? "";
  const sendingEnabled = lastData.current?.sendingEnabled ?? true;

  if (mode.kind === "compose") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        <BroadcastCompose
          communitySlug={communitySlug}
          rsvpEvent={rsvpEvent ?? undefined}
          members={members}
          timeZone={timeZone}
          sendingEnabled={sendingEnabled}
          onSendingOff={() => {
            if (lastData.current !== null) {
              lastData.current = { ...lastData.current, sendingEnabled: false };
              setLoad({ kind: "ready", data: lastData.current });
            }
          }}
          onQueued={(scheduled) => {
            setProblem(null);
            setNotice(scheduled ? "Your message is scheduled" : "Your message is queued to send");
            setStatus("");
            setCursors([]);
            backToList();
          }}
          onCancel={backToList}
        />
      </div>
    );
  }

  if (mode.kind === "view") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TITLE}</ScreenTitle>
        {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
        <BroadcastView
          message={mode.message}
          timeZone={timeZone}
          onBack={backToList}
          {...(writesOff ? {} : { onDelete: () => void open(mode.message.id, askDelete) })}
        />
        {confirmDialog}
      </div>
    );
  }

  const columns: DataTableColumn<BroadcastRow>[] = [
    { key: "subject", header: "Subject", primary: true, render: (row) => row.subject },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <span className="grid justify-items-start gap-1">
          <StatusBadge tone={STATUS_TONES[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
          {row.stopReason !== null ? (
            <span className="text-sm text-muted-foreground">{STOP_REASONS[row.stopReason]}</span>
          ) : null}
        </span>
      ),
    },
    { key: "audience", header: "For", render: (row) => audienceText(row.audience) },
    { key: "time", header: "Time", render: (row) => timeOf(row, timeZone) },
    { key: "sender", header: "Sent by", render: (row) => row.sender },
    { key: "counts", header: "Counts", stacked: true, render: countsOf },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <DropdownMenu
          triggerLabel={`Actions for ${row.subject}`}
          trigger={<span aria-hidden="true">&#8943;</span>}
          items={[
            {
              label: "View",
              onSelect: () =>
                void open(row.id, (message) => {
                  setMode({ kind: "view", message });
                }),
            },
            ...(writesOff
              ? []
              : [
                  { separator: true as const },
                  {
                    label: "Delete",
                    destructive: true,
                    onSelect: () => void open(row.id, askDelete),
                  },
                ]),
          ]}
        />
      ),
    },
  ];

  const unfiltered = status === "" && cursor === null;
  const pristineEmpty = data !== null && rows.length === 0 && unfiltered;
  // With sending switched off there is nothing to write for: the notice says why.
  const write =
    writesOff || data?.sendingEnabled === false ? null : (
      <Button
        type="button"
        onClick={() => {
          setNotice(null);
          setProblem(null);
          setMode({ kind: "compose" });
        }}
      >
        Write a message
      </Button>
    );

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={titleRef}>{TITLE}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">
        {`Email your community. ${MESSAGES.sentMeans}`}
      </p>
      {data !== null ? (
        <p className="m-0 text-sm text-muted-foreground">
          {`Times are in ${zoneName(data.timeZone)}`}
        </p>
      ) : null}
      {data !== null && !data.sendingEnabled ? (
        <Alert variant="warning">{MESSAGES.sendingOff}</Alert>
      ) : null}
      {data !== null && !pristineEmpty && write !== null ? (
        <div className="flex flex-wrap gap-2">{write}</div>
      ) : null}

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {notice}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}

      {load.kind === "loading" || load.kind === "ready" ? (
        <div className="grid grid-cols-3 gap-4">
          <StatCard label="Total" value={data?.totals.total ?? 0} loading={data === null} />
          <StatCard label="Sent" value={data?.totals.sent ?? 0} loading={data === null} />
          <StatCard label="Scheduled" value={data?.totals.scheduled ?? 0} loading={data === null} />
        </div>
      ) : null}

      <Panel
        footer={
          data !== null && (cursor !== null || data.nextCursor !== null) ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {cursor !== null ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setCursors(cursors.slice(0, -1));
                  }}
                >
                  Previous page
                </Button>
              ) : null}
              <Pagination
                cursor={data.nextCursor}
                onNext={(next) => {
                  setCursors([...cursors, next]);
                }}
              />
            </div>
          ) : undefined
        }
      >
        <Field label="Status" className="max-w-xs">
          <Select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              setCursors([]);
            }}
          >
            <option value="">All</option>
            {BROADCAST_STATUSES.map((value) => (
              <option key={value} value={value}>
                {STATUS_LABELS[value]}
              </option>
            ))}
          </Select>
        </Field>

        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading messages</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" || load.kind === "offline" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">
              {load.kind === "offline" ? MESSAGES.offline : "Messages could not be loaded"}
            </Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {pristineEmpty ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No messages yet" />
            {write}
          </div>
        ) : null}
        {data !== null && rows.length === 0 && !unfiltered ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message="No messages match this filter" />
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setStatus("");
                setCursors([]);
              }}
            >
              Clear filter
            </Button>
          </div>
        ) : null}
        {rows.length > 0 ? (
          <DataTable
            aria-label="Messages"
            rows={[...rows]}
            rowKey={(row) => row.id}
            columns={columns}
          />
        ) : null}
      </Panel>
      {confirmDialog}
    </div>
  );
}
