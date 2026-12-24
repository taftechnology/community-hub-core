import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { CircleCheck, Clock, Send, Trash2 } from "lucide-react";
import {
  opsSupportAnswerResponse,
  opsSupportOpenResponse,
  opsSupportRequestRow,
  type OpsSupportOpenResponse,
  type OpsSupportRequestRow,
} from "@community-hub/contracts/ops-support";
import {
  Alert,
  Button,
  ConfirmDialog,
  DescriptionList,
  Field,
  Panel,
  Skeleton,
  StatusBadge,
  Textarea,
  type StatusBadgeTone,
} from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import {
  SUPPORT_ACTIVITY_ANSWER,
  SUPPORT_ACTIVITY_CLOSED,
  SUPPORT_ACTIVITY_HEADING,
  SUPPORT_ACTIVITY_REMOVED_BY_STAFF,
  SUPPORT_ACTIVITY_REMOVED_BY_SUPPORT,
  SUPPORT_ACTIVITY_REPLY,
  SUPPORT_ACTIVITY_SENT,
  SUPPORT_ANSWER_EMPTY_MESSAGE,
  SUPPORT_ANSWER_HEADING,
  SUPPORT_ANSWER_HELP,
  SUPPORT_ANSWER_LABEL,
  SUPPORT_ANSWER_SEND_LABEL,
  SUPPORT_ANSWER_TOO_LONG_MESSAGE,
  SUPPORT_AUTHOR_STAFF,
  SUPPORT_AUTHOR_SUPPORT,
  SUPPORT_BACK_LABEL,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_CLOSE_BUTTON_LABEL,
  SUPPORT_CLOSE_DIALOG_DESCRIPTION,
  SUPPORT_CLOSE_DIALOG_TITLE,
  SUPPORT_CLOSE_KEEP_LABEL,
  SUPPORT_CLOSED_NOTICE,
  SUPPORT_COLUMN_CATEGORY,
  SUPPORT_COLUMN_COMMUNITY,
  SUPPORT_COLUMN_ORGANISATION,
  SUPPORT_COLUMN_REFERENCE,
  SUPPORT_COLUMN_SENT,
  SUPPORT_COLUMN_STATUS,
  SUPPORT_COLUMN_UPDATE,
  SUPPORT_DETAILS_HEADING,
  SUPPORT_OPEN_NOTICE,
  SUPPORT_REMOVE_DIALOG_DESCRIPTION,
  SUPPORT_REMOVE_DIALOG_TITLE,
  SUPPORT_REMOVE_KEEP_LABEL,
  SUPPORT_REMOVE_SUBJECT_ARIA,
  SUPPORT_REMOVE_TEXT_LABEL,
  SUPPORT_REMOVED_BY_STAFF,
  SUPPORT_REMOVED_BY_SUPPORT,
  SUPPORT_REQUEST_HEADING,
  SUPPORT_SHOW_REQUEST_LABEL,
  SUPPORT_STATUS_LABELS,
  SUPPORT_SUBJECT_HEADING,
  SUPPORT_THREAD_HEADING,
  GENERIC_ERROR_MESSAGE,
} from "./messages.js";
import { NoticeAlert, errorProp, useNotice } from "./notice.js";
import { runPasskeyStep, type PasskeyAssertion } from "./passkey-step.js";
import { formatDate, formatDateTime } from "./dates.js";
import {
  messageLength,
  nameOrSlug,
  passkeyStepMessage,
  SUPPORT_PATHS,
  supportErrorMessage,
} from "./support-api.js";
import type { SessionResult } from "./session.js";

const MESSAGE_MAX = 5000;

type Opened = OpsSupportOpenResponse;
type Message = Opened["messages"][number];
type Removed = Message["removed"];

type Phase = { kind: "hidden" } | { kind: "opening" } | { kind: "shown"; data: Opened };

type RemoveTarget = { kind: "subject" } | { kind: "message"; messageId: string };

const STATUS_TONES: Record<OpsSupportRequestRow["status"], StatusBadgeTone> = {
  open: "warning",
  answered: "success",
  closed: "neutral",
};

// The inbox hands the row it showed to this page as router state. It holds metadata only, and it
// is how the details show before anything is opened. A page loaded without it shows them after
// Show request.
function rowFromState(state: unknown): OpsSupportRequestRow | undefined {
  if (typeof state !== "object" || state === null || !("row" in state)) {
    return undefined;
  }
  const parsed = opsSupportRequestRow.safeParse((state as { row: unknown }).row);
  return parsed.success ? parsed.data : undefined;
}

type ActivityEntry = { key: string; at: string; label: string };

// What happened to a request and when, oldest first. Words and times only: no text, no names. The
// first message by the community is the request itself, so it is the "sent" line and not a reply.
function activityOf(data: Opened): ActivityEntry[] {
  const entries: ActivityEntry[] = [
    { key: "sent", at: data.request.createdAt, label: SUPPORT_ACTIVITY_SENT },
  ];
  const removedWords = (removed: NonNullable<Removed>) =>
    removed.by === "staff"
      ? SUPPORT_ACTIVITY_REMOVED_BY_STAFF
      : SUPPORT_ACTIVITY_REMOVED_BY_SUPPORT;
  if (data.request.subjectRemoved) {
    entries.push({
      key: "subject-removed",
      at: data.request.subjectRemoved.at,
      label: removedWords(data.request.subjectRemoved),
    });
  }
  data.messages.forEach((message, index) => {
    if (!(index === 0 && message.author === "staff")) {
      entries.push({
        key: `message-${message.id}`,
        at: message.createdAt,
        label: message.author === "staff" ? SUPPORT_ACTIVITY_REPLY : SUPPORT_ACTIVITY_ANSWER,
      });
    }
    if (message.removed) {
      entries.push({
        key: `removed-${message.id}`,
        at: message.removed.at,
        label: removedWords(message.removed),
      });
    }
  });
  if (data.request.closedAt) {
    entries.push({ key: "closed", at: data.request.closedAt, label: SUPPORT_ACTIVITY_CLOSED });
  }
  // Array.prototype.sort is stable, so entries at the same time keep the order they were added.
  return entries.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

function removedLabel(removed: NonNullable<Removed>): string {
  return removed.by === "staff" ? SUPPORT_REMOVED_BY_STAFF : SUPPORT_REMOVED_BY_SUPPORT;
}

function RemovedLine({ removed }: { removed: NonNullable<Removed> }) {
  return (
    <p className="m-0 text-sm italic text-muted-foreground">
      <span>{removedLabel(removed)}</span>
      {", "}
      <time dateTime={removed.at}>{formatDate(removed.at)}</time>
    </p>
  );
}

const STATUS_ICONS: Record<OpsSupportRequestRow["status"], typeof Clock | undefined> = {
  open: Clock,
  answered: CircleCheck,
  closed: undefined,
};

function StatusCell({ status }: { status: OpsSupportRequestRow["status"] }) {
  const Icon = STATUS_ICONS[status];
  return (
    <StatusBadge tone={STATUS_TONES[status]}>
      {Icon && <Icon aria-hidden="true" className="size-3.5" />}
      {SUPPORT_STATUS_LABELS[status]}
    </StatusBadge>
  );
}

function Details({ row }: { row: OpsSupportRequestRow }) {
  return (
    <DescriptionList
      stackOnLarge
      items={[
        {
          term: SUPPORT_COLUMN_REFERENCE,
          value: <span className="font-mono text-[13px]">{row.reference}</span>,
        },
        {
          term: SUPPORT_COLUMN_ORGANISATION,
          value: nameOrSlug(row.organisationName, row.organisationSlug),
        },
        {
          term: SUPPORT_COLUMN_COMMUNITY,
          value: nameOrSlug(row.communityName, row.communitySlug),
        },
        { term: SUPPORT_COLUMN_CATEGORY, value: SUPPORT_CATEGORY_LABELS[row.category] },
        {
          term: SUPPORT_COLUMN_STATUS,
          value: <StatusCell status={row.status} />,
        },
        { term: SUPPORT_COLUMN_SENT, value: formatDate(row.createdAt) },
        { term: SUPPORT_COLUMN_UPDATE, value: formatDate(row.updatedAt) },
      ]}
    />
  );
}

// The text on this page lives in this component's state and nowhere else: not the URL, the title,
// storage or any cache. The route gives each request its own instance (a `key`), so leaving the
// page, or moving to another request, drops it.
export function SupportRequest({ deps }: { deps: OpsDeps }) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  const location = useLocation();
  const params = useParams();
  const orgId = params.orgId ?? "";
  const requestId = params.requestId ?? "";
  usePageTitle(SUPPORT_REQUEST_HEADING);
  useFocusHeading();

  const [phase, setPhase] = useState<Phase>({ kind: "hidden" });
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | undefined>(undefined);
  const [closeOpen, setCloseOpen] = useState(false);
  const [answer, setAnswer] = useState("");
  const [answerError, setAnswerError] = useState<string | undefined>(undefined);
  const [isPending, setIsPending] = useState(false);
  const running = useRef(false);
  const answerRef = useRef<HTMLTextAreaElement>(null);
  const { notice, say, noticeId, noticeRef } = useNotice();

  // Things that take the focus once the screen has changed: the new message, the removed line, the
  // closed notice. Registered by id.
  const focusables = useRef(new Map<string, HTMLElement>());
  const [focusRequest, setFocusRequest] = useState<{ id: string; n: number } | undefined>(
    undefined,
  );
  const register = (id: string) => (element: HTMLElement | null) => {
    if (element) {
      focusables.current.set(id, element);
    } else {
      focusables.current.delete(id);
    }
  };
  const focusOn = (id: string) => setFocusRequest((current) => ({ id, n: (current?.n ?? 0) + 1 }));
  useEffect(() => {
    if (focusRequest) {
      focusables.current.get(focusRequest.id)?.focus();
    }
  }, [focusRequest]);

  const endSession = useCallback(() => {
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

  // The passkey step, then the write. Returns the answer when it was a success, and says what went
  // wrong (and returns nothing) when it was not.
  const write = async (path: string, extra: Record<string, unknown>) => {
    if (!sessionClient || running.current) {
      return undefined;
    }
    running.current = true;
    setIsPending(true);
    try {
      const step = await runPasskeyStep(sessionClient, deps, SUPPORT_PATHS.options);
      if (step.kind === "ended") {
        endSession();
        return undefined;
      }
      if (step.kind !== "ok") {
        say(passkeyStepMessage(step), "error");
        return undefined;
      }
      const assertion: PasskeyAssertion = step.assertion;
      const res: SessionResult = await sessionClient.authedPost(path, {
        orgId,
        requestId,
        ...extra,
        assertion,
      });
      if (res.kind === "ended") {
        endSession();
        return undefined;
      }
      if (res.kind !== "response" || res.status < 200 || res.status > 299) {
        say(supportErrorMessage(res), "error");
        return undefined;
      }
      return res;
    } catch {
      say(GENERIC_ERROR_MESSAGE, "error");
      return undefined;
    } finally {
      running.current = false;
      setIsPending(false);
    }
  };

  const showRequest = async () => {
    setPhase({ kind: "opening" });
    const res = await write(SUPPORT_PATHS.open, {});
    const parsed = res ? opsSupportOpenResponse.safeParse(res.body) : undefined;
    if (!parsed?.success) {
      if (res) {
        say(GENERIC_ERROR_MESSAGE, "error");
      }
      setPhase({ kind: "hidden" });
      return;
    }
    setPhase({ kind: "shown", data: parsed.data });
    focusOn("subject");
  };

  const sendAnswer = async (event: FormEvent) => {
    event.preventDefault();
    if (phase.kind !== "shown") {
      return;
    }
    const length = messageLength(answer);
    if (length === 0) {
      setAnswerError(SUPPORT_ANSWER_EMPTY_MESSAGE);
      answerRef.current?.focus();
      return;
    }
    if (length > MESSAGE_MAX) {
      setAnswerError(SUPPORT_ANSWER_TOO_LONG_MESSAGE);
      answerRef.current?.focus();
      return;
    }
    setAnswerError(undefined);
    const text = answer.replace(/\r\n/g, "\n").trim();
    const res = await write(SUPPORT_PATHS.answer, { message: answer });
    if (!res) {
      // The typed answer stays where it is.
      return;
    }
    const parsed = opsSupportAnswerResponse.safeParse(res.body);
    if (!parsed.success) {
      say(GENERIC_ERROR_MESSAGE, "error");
      return;
    }
    const created = parsed.data;
    setPhase((current) =>
      current.kind === "shown"
        ? {
            kind: "shown",
            data: {
              request: {
                ...current.data.request,
                status: "answered",
                updatedAt: created.createdAt,
              },
              messages: [
                ...current.data.messages,
                {
                  id: created.id,
                  author: "support",
                  body: text,
                  removed: null,
                  createdAt: created.createdAt,
                },
              ],
            },
          }
        : current,
    );
    setAnswer("");
    focusOn(`message-${created.id}`);
  };

  const closeRequest = async () => {
    const res = await write(SUPPORT_PATHS.close, {});
    setCloseOpen(false);
    if (!res) {
      return;
    }
    setPhase((current) =>
      current.kind === "shown"
        ? {
            kind: "shown",
            data: {
              ...current.data,
              request: {
                ...current.data.request,
                status: "closed",
                closedAt: new Date().toISOString(),
              },
            },
          }
        : current,
    );
    focusOn("closed");
  };

  const removeText = async () => {
    const target = removeTarget;
    if (!target) {
      return;
    }
    const res = await write(SUPPORT_PATHS.removeText, { target });
    setRemoveTarget(undefined);
    if (!res) {
      return;
    }
    const marker = { by: "support" as const, at: new Date().toISOString() };
    setPhase((current) => {
      if (current.kind !== "shown") {
        return current;
      }
      if (target.kind === "subject") {
        return {
          kind: "shown",
          data: {
            ...current.data,
            request: { ...current.data.request, subject: null, subjectRemoved: marker },
          },
        };
      }
      return {
        kind: "shown",
        data: {
          ...current.data,
          messages: current.data.messages.map((message) =>
            message.id === target.messageId ? { ...message, body: null, removed: marker } : message,
          ),
        },
      };
    });
    focusOn(target.kind === "subject" ? "subject" : `message-${target.messageId}`);
  };

  const shown = phase.kind === "shown" ? phase.data : undefined;
  const row = shown?.request ?? rowFromState(location.state);
  const length = messageLength(answer);

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0">
        <Link to="/support" className="text-sm text-primary-ink underline underline-offset-4">
          {SUPPORT_BACK_LABEL}
        </Link>
      </p>

      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="flex min-w-0 flex-col gap-6">
          {phase.kind !== "shown" && (
            <div className="flex flex-col gap-3">
              <Alert live="polite">{SUPPORT_OPEN_NOTICE}</Alert>
              <div>
                <Button
                  type="button"
                  disabled={isPending || phase.kind === "opening"}
                  onClick={() => void showRequest()}
                >
                  {SUPPORT_SHOW_REQUEST_LABEL}
                </Button>
              </div>
              {phase.kind === "opening" && <Skeleton lines={3} />}
            </div>
          )}

          {shown && (
            <>
              <Panel
                title={SUPPORT_SUBJECT_HEADING}
                level={2}
                headingRef={register("subject")}
                headingTabIndex={-1}
              >
                {shown.request.subject === null ? (
                  shown.request.subjectRemoved && (
                    <RemovedLine removed={shown.request.subjectRemoved} />
                  )
                ) : (
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    {/* Plain text, line breaks kept. Never markup. */}
                    <p className="m-0 min-w-0 whitespace-pre-wrap break-words text-base text-foreground">
                      {shown.request.subject}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={SUPPORT_REMOVE_SUBJECT_ARIA}
                      disabled={isPending}
                      onClick={() => setRemoveTarget({ kind: "subject" })}
                    >
                      <Trash2 aria-hidden="true" />
                      {SUPPORT_REMOVE_TEXT_LABEL}
                    </Button>
                  </div>
                )}
              </Panel>

              <Panel title={SUPPORT_THREAD_HEADING} level={2}>
                <ol className="m-0 grid list-none gap-3 p-0">
                  {shown.messages.map((message) => (
                    <li
                      key={message.id}
                      ref={register(`message-${message.id}`)}
                      tabIndex={-1}
                      className="grid gap-1 border-b border-border pb-3 outline-none last:border-b-0 last:pb-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    >
                      <p className="m-0 text-sm text-muted-foreground">
                        <span className="font-semibold text-foreground">
                          {message.author === "staff"
                            ? SUPPORT_AUTHOR_STAFF
                            : SUPPORT_AUTHOR_SUPPORT}
                        </span>
                        {", "}
                        <time dateTime={message.createdAt}>
                          {formatDateTime(message.createdAt)}
                        </time>
                      </p>
                      {message.body === null ? (
                        message.removed && <RemovedLine removed={message.removed} />
                      ) : (
                        <>
                          {/* Plain text, line breaks kept. Never markup. */}
                          <p className="m-0 whitespace-pre-wrap break-words text-base text-foreground">
                            {message.body}
                          </p>
                          <div>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              aria-label={`${SUPPORT_REMOVE_TEXT_LABEL}: ${message.author === "staff" ? SUPPORT_AUTHOR_STAFF : SUPPORT_AUTHOR_SUPPORT}, ${formatDateTime(message.createdAt)}`}
                              disabled={isPending}
                              onClick={() =>
                                setRemoveTarget({ kind: "message", messageId: message.id })
                              }
                            >
                              <Trash2 aria-hidden="true" />
                              {SUPPORT_REMOVE_TEXT_LABEL}
                            </Button>
                          </div>
                        </>
                      )}
                    </li>
                  ))}
                </ol>
              </Panel>

              {shown.request.status === "closed" ? (
                <Alert
                  live="polite"
                  tabIndex={-1}
                  ref={register("closed")}
                  className="outline-none"
                >
                  {SUPPORT_CLOSED_NOTICE}
                </Alert>
              ) : (
                <>
                  <Panel title={SUPPORT_ANSWER_HEADING} level={2}>
                    <form
                      noValidate
                      onSubmit={(e) => void sendAnswer(e)}
                      className="flex flex-col gap-3"
                    >
                      <Field
                        label={SUPPORT_ANSWER_LABEL}
                        help={SUPPORT_ANSWER_HELP}
                        {...errorProp(answerError)}
                      >
                        <Textarea
                          ref={answerRef}
                          rows={6}
                          value={answer}
                          disabled={isPending}
                          onChange={(e) => setAnswer(e.target.value)}
                        />
                      </Field>
                      <p
                        className={`m-0 text-sm ${length > MESSAGE_MAX ? "text-destructive-ink" : "text-muted-foreground"}`}
                      >
                        {length.toLocaleString("en-AU")} / {MESSAGE_MAX.toLocaleString("en-AU")}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="submit" disabled={isPending}>
                          <Send aria-hidden="true" />
                          {SUPPORT_ANSWER_SEND_LABEL}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={isPending}
                          onClick={() => setCloseOpen(true)}
                        >
                          {SUPPORT_CLOSE_BUTTON_LABEL}
                        </Button>
                      </div>
                    </form>
                  </Panel>
                </>
              )}
            </>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-6">
          {row && (
            <Panel title={SUPPORT_DETAILS_HEADING} level={2}>
              <Details row={row} />
            </Panel>
          )}
          {shown && (
            <Panel title={SUPPORT_ACTIVITY_HEADING} level={2}>
              <dl className="m-0 grid gap-2 text-sm">
                {activityOf(shown).map((entry) => (
                  <div key={entry.key} className="flex flex-col">
                    <dt className="font-medium text-foreground">{entry.label}</dt>
                    <dd className="m-0 text-muted-foreground">
                      <time dateTime={entry.at}>{formatDateTime(entry.at)}</time>
                    </dd>
                  </div>
                ))}
              </dl>
            </Panel>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={removeTarget !== undefined}
        onOpenChange={(open) => {
          if (!open && !isPending) setRemoveTarget(undefined);
        }}
        title={SUPPORT_REMOVE_DIALOG_TITLE}
        description={SUPPORT_REMOVE_DIALOG_DESCRIPTION}
        confirmLabel={SUPPORT_REMOVE_TEXT_LABEL}
        cancelLabel={SUPPORT_REMOVE_KEEP_LABEL}
        tone="danger"
        pending={isPending}
        onConfirm={() => void removeText()}
      />
      <ConfirmDialog
        open={closeOpen}
        onOpenChange={(open) => {
          if (!open && !isPending) setCloseOpen(false);
        }}
        title={SUPPORT_CLOSE_DIALOG_TITLE}
        description={SUPPORT_CLOSE_DIALOG_DESCRIPTION}
        confirmLabel={SUPPORT_CLOSE_BUTTON_LABEL}
        cancelLabel={SUPPORT_CLOSE_KEEP_LABEL}
        pending={isPending}
        onConfirm={() => void closeRequest()}
      />
    </div>
  );
}
