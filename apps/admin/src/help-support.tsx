import {
  Alert,
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  StatusBadge,
  Textarea,
  type DataTableColumn,
} from "@community-hub/ui";
import { type FormEvent, type Ref, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { useBillingStatus } from "./billing-status";
import { useCommunity } from "./community";
import { useHeadingFocus } from "./fresh-check";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { SuspendedBanner } from "./suspended-banner";
import { useCommunitySuspendedHere } from "./suspended-communities";
import {
  createSupportRequest,
  formatShortDate,
  isRequestId,
  listSupportRequests,
  messageForSend,
  messageLength,
  readSupportCreated,
  readSupportPage,
  subjectLength,
  SUPPORT_CATEGORIES,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_MESSAGE_MAX,
  SUPPORT_SUBJECT_MAX,
  typedLength,
  type SupportCategory,
  type SupportRequestSummary,
} from "./support-api";

// The words of the Help & Support screens, as the spec gives them. Plain words, buttons that say
// what happens, no exclamation marks, errors that never blame the person.
export const SUPPORT_TEXT = {
  title: "Help & Support",
  warning:
    "Don't include children's details or any other personal data. Describe the problem in general terms, for example 'the Groups list won't load'. We never need a child's name, date of birth or health details to help you.",
  kept: "Your request is kept in Australia. Only you and Community Hub support staff can read it.",
  askTitle: "Ask for help",
  categoryLabel: "What is this about?",
  categoryChoose: "Choose…",
  categoryError: "Choose what this is about",
  subjectLabel: "Subject",
  subjectEmpty: "Enter a subject",
  subjectTooLong: "Subject must be 150 characters or fewer",
  messageLabel: "Message",
  messageEmpty: "Enter a message",
  messageTooLong: "Message must be 5,000 characters or fewer",
  confirmLabel: "I have not included any child's details or other people's personal details.",
  confirmError: "Tick the box to confirm no personal details are included",
  send: "Send request",
  sending: "Sending…",
  sent: (reference: string) => `Request sent. Your reference is ${reference}.`,
  sentNoReference: "Request sent.",
  rateLimited: "You've sent a lot of requests in the last hour. Try again later.",
  forbidden: "Your account can't send support requests.",
  failed: "Something went wrong. Try again.",
  readOnly: "Read-only until billing is settled",
  generalSettings: "General Settings",
  listTitle: "Your requests",
  listLabel: "Your support requests",
  empty: "You haven't sent a request yet.",
  loadError: "Could not load. Try again.",
  retry: "Retry",
  showMore: "Show more",
  loadingList: "Loading your requests…",
  columnReference: "Reference",
  columnSubject: "Subject",
  columnCategory: "Category",
  columnStatus: "Status",
  columnSent: "Sent",
  columnUpdate: "Last update",
  open: "Open",
  answered: "Answered",
  closed: "Closed",
  subjectRemoved: "Subject removed",
  deletedAfter: "Requests are deleted 24 months after they are closed.",
} as const;

export function categoryLabel(category: SupportCategory): string {
  return SUPPORT_CATEGORY_LABELS[category];
}

export function statusLabel(status: "open" | "answered" | "closed"): string {
  return SUPPORT_TEXT[status];
}

export function StatusLabel({ status }: { status: "open" | "answered" | "closed" }) {
  return (
    <StatusBadge tone={status === "open" ? "success" : "neutral"}>
      {statusLabel(status)}
    </StatusBadge>
  );
}

// Why a write is not offered: the community is read-only for billing (this includes a 402 that came
// back on a send) or suspended. Billing wins when both apply, as it does in the service. While the
// billing answer is still on its way nothing that writes is offered, as on All Contacts.
export type WriteBlock = "loading" | "billing" | "suspended" | null;

export function useWriteBlock(paymentRequired: boolean): WriteBlock {
  const { slug } = useCommunity();
  const { access } = usePeopleAccess();
  const { status, readiness } = useBillingStatus();
  const refused = useCommunitySuspendedHere(slug);
  if (status?.state === "none" || status?.state === "read_only" || paymentRequired) {
    return "billing";
  }
  if (access.suspended === true || refused) {
    return "suspended";
  }
  if (readiness === "loading") {
    return "loading";
  }
  return null;
}

// The existing notices, in place of anything that writes.
export function WriteNotice({ block }: { block: Exclude<WriteBlock, null> }) {
  if (block === "loading") {
    return (
      <div>
        <Skeleton lines={2} />
        <span className="sr-only">Loading…</span>
      </div>
    );
  }
  if (block === "billing") {
    return (
      <Alert live="polite">
        <span>{SUPPORT_TEXT.readOnly}</span>{" "}
        <Link to="/settings/general">{SUPPORT_TEXT.generalSettings}</Link>
      </Alert>
    );
  }
  return <SuspendedBanner />;
}

// The required confirmation that no child's or other person's details are in the text. Unchecked,
// the send is refused on the screen, and the service refuses it too.
export function ConfirmNoPersonalDetails({
  checked,
  error,
  onChange,
  inputRef,
  disabled,
}: {
  checked: boolean;
  error: boolean;
  onChange: (next: boolean) => void;
  inputRef?: Ref<HTMLInputElement>;
  disabled?: boolean;
}) {
  const errorId = "support-confirm-error";
  return (
    <div className="grid gap-1">
      <Checkbox
        ref={inputRef}
        label={SUPPORT_TEXT.confirmLabel}
        checked={checked}
        disabled={disabled === true}
        onChange={(event) => {
          onChange(event.target.checked);
        }}
        {...(error ? { "aria-invalid": true, "aria-describedby": errorId } : {})}
      />
      {error ? (
        <p id={errorId} className="m-0 text-sm leading-5 text-destructive-ink">
          {SUPPORT_TEXT.confirmError}
        </p>
      ) : null}
    </div>
  );
}

type FormErrors = {
  category?: string | undefined;
  subject?: string | undefined;
  message?: string | undefined;
  confirm?: boolean | undefined;
};

function validate(
  category: string,
  subject: string,
  message: string,
  confirmed: boolean,
): FormErrors {
  const errors: FormErrors = {};
  if (!SUPPORT_CATEGORIES.some((known) => known === category)) {
    errors.category = SUPPORT_TEXT.categoryError;
  }
  const subjectCount = subjectLength(subject);
  if (subjectCount === 0) {
    errors.subject = SUPPORT_TEXT.subjectEmpty;
  } else if (subjectCount > SUPPORT_SUBJECT_MAX) {
    errors.subject = SUPPORT_TEXT.subjectTooLong;
  }
  const messageCount = messageLength(message);
  if (messageCount === 0) {
    errors.message = SUPPORT_TEXT.messageEmpty;
  } else if (messageCount > SUPPORT_MESSAGE_MAX) {
    errors.message = SUPPORT_TEXT.messageTooLong;
  }
  if (!confirmed) {
    errors.confirm = true;
  }
  return errors;
}

function counter(count: number, max: number): string {
  return `${count.toLocaleString("en-AU")} of ${max.toLocaleString("en-AU")} characters`;
}

// Ask for help: the warning first, then the form, or the notice when nothing can be sent.
function AskPanel({ onSent }: { onSent: () => void }) {
  const { slug } = useCommunity();
  const [paymentRequired, setPaymentRequired] = useState(false);
  const block = useWriteBlock(paymentRequired);

  const [category, setCategory] = useState("");
  const [subject, setSubject] = useState("");
  const [message, setMessage] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [errors, setErrors] = useState<FormErrors>({});
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [sentReference, setSentReference] = useState<string | undefined>(undefined);
  const [sentCount, setSentCount] = useState(0);
  const [busy, setBusy] = useState(false);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const slugRef = useRef(slug);
  const categoryRef = useRef<HTMLSelectElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);
  const sentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    slugRef.current = slug;
  }, [slug]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (sentCount > 0) {
      sentRef.current?.focus();
    }
  }, [sentCount]);

  async function send(): Promise<void> {
    if (busyRef.current) {
      return;
    }
    setFailure(undefined);
    setSentReference(undefined);
    setSentCount(0);
    const found = validate(category, subject, message, confirmed);
    setErrors(found);
    if (found.category !== undefined) {
      categoryRef.current?.focus();
      return;
    }
    if (found.subject !== undefined) {
      subjectRef.current?.focus();
      return;
    }
    if (found.message !== undefined) {
      messageRef.current?.focus();
      return;
    }
    if (found.confirm === true) {
      confirmRef.current?.focus();
      return;
    }

    busyRef.current = true;
    setBusy(true);
    const startedFor = slug;
    try {
      const response = await createSupportRequest({
        communitySlug: slug,
        category: category as SupportCategory,
        subject: subject.trim(),
        message: messageForSend(message),
      });
      if (!mountedRef.current || slugRef.current !== startedFor) {
        return;
      }
      if (response === "unavailable") {
        setFailure(SUPPORT_TEXT.failed);
        return;
      }
      if (response.status === 201) {
        let reference: string | undefined;
        try {
          reference = readSupportCreated(await response.json())?.reference;
        } catch {
          reference = undefined;
        }
        if (!mountedRef.current || slugRef.current !== startedFor) {
          return;
        }
        setCategory("");
        setSubject("");
        setMessage("");
        setConfirmed(false);
        setErrors({});
        setSentReference(reference);
        setSentCount((count) => count + 1);
        onSent();
        return;
      }
      if (response.status === 402) {
        setPaymentRequired(true);
        return;
      }
      if (response.status === 423) {
        // The suspended notice shows: the call that refused the write has marked the community.
        return;
      }
      if (response.status === 429) {
        setFailure(SUPPORT_TEXT.rateLimited);
        return;
      }
      if (response.status === 403) {
        setFailure(SUPPORT_TEXT.forbidden);
        return;
      }
      setFailure(SUPPORT_TEXT.failed);
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void send();
  }

  return (
    <Panel title={SUPPORT_TEXT.askTitle} level={2}>
      {sentCount > 0 ? (
        <Alert ref={sentRef} tabIndex={-1} live="polite">
          {sentReference !== undefined
            ? SUPPORT_TEXT.sent(sentReference)
            : SUPPORT_TEXT.sentNoReference}
        </Alert>
      ) : null}
      {block === "suspended" ? null : block !== null ? (
        <WriteNotice block={block} />
      ) : (
        <>
          <Alert live="polite">{SUPPORT_TEXT.warning}</Alert>
          <p className="m-0 text-sm text-muted-foreground">{SUPPORT_TEXT.kept}</p>
          {failure !== undefined ? (
            <Alert variant="destructive" live="assertive">
              {failure}
            </Alert>
          ) : null}
          <form className="grid gap-4" onSubmit={submit} noValidate>
            <Field
              label={SUPPORT_TEXT.categoryLabel}
              {...(errors.category !== undefined ? { error: errors.category } : {})}
            >
              <Select
                ref={categoryRef}
                value={category}
                onChange={(event) => {
                  setCategory(event.target.value);
                  if (errors.category !== undefined) {
                    setErrors((current) => ({ ...current, category: undefined }));
                  }
                }}
              >
                <option value="">{SUPPORT_TEXT.categoryChoose}</option>
                {SUPPORT_CATEGORIES.map((key) => (
                  <option key={key} value={key}>
                    {SUPPORT_CATEGORY_LABELS[key]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={SUPPORT_TEXT.subjectLabel}
              help={counter(typedLength(subject), SUPPORT_SUBJECT_MAX)}
              {...(errors.subject !== undefined ? { error: errors.subject } : {})}
            >
              <Input
                ref={subjectRef}
                value={subject}
                autoComplete="off"
                onChange={(event) => {
                  setSubject(event.target.value);
                  if (errors.subject !== undefined) {
                    setErrors((current) => ({ ...current, subject: undefined }));
                  }
                }}
              />
            </Field>
            <Field
              label={SUPPORT_TEXT.messageLabel}
              help={counter(typedLength(message), SUPPORT_MESSAGE_MAX)}
              {...(errors.message !== undefined ? { error: errors.message } : {})}
            >
              <Textarea
                ref={messageRef}
                rows={6}
                value={message}
                onChange={(event) => {
                  setMessage(event.target.value);
                  if (errors.message !== undefined) {
                    setErrors((current) => ({ ...current, message: undefined }));
                  }
                }}
              />
            </Field>
            <ConfirmNoPersonalDetails
              checked={confirmed}
              error={errors.confirm === true}
              inputRef={confirmRef}
              onChange={(next) => {
                setConfirmed(next);
                if (errors.confirm === true) {
                  setErrors((current) => ({ ...current, confirm: undefined }));
                }
              }}
            />
            <div>
              <Button type="submit" disabled={busy} focusableWhenDisabled>
                {busy ? SUPPORT_TEXT.sending : SUPPORT_TEXT.send}
              </Button>
            </div>
          </form>
        </>
      )}
    </Panel>
  );
}

type ListState =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; requests: SupportRequestSummary[]; nextCursor: string | null };

// Your requests: newest first, 25 to a page, Show more for the next page.
function RequestsPanel({ reloadKey }: { reloadKey: number }) {
  const { slug } = useCommunity();
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const generation = useRef(0);
  const moreBusyRef = useRef(false);

  const load = useCallback(async (): Promise<void> => {
    const mine = ++generation.current;
    setState({ kind: "loading" });
    setMoreError(false);
    const response = await listSupportRequests({ communitySlug: slug });
    if (generation.current !== mine) {
      return;
    }
    if (response === "unavailable" || response.status !== 200) {
      setState({ kind: "error" });
      return;
    }
    try {
      const page = readSupportPage(await response.json());
      if (generation.current !== mine) {
        return;
      }
      setState(
        page === undefined
          ? { kind: "error" }
          : { kind: "ready", requests: page.requests, nextCursor: page.nextCursor },
      );
    } catch {
      if (generation.current === mine) {
        setState({ kind: "error" });
      }
    }
  }, [slug]);

  useEffect(() => {
    void load();
    return () => {
      generation.current += 1;
    };
  }, [load, reloadKey]);

  async function showMore(cursor: string): Promise<void> {
    if (moreBusyRef.current) {
      return;
    }
    moreBusyRef.current = true;
    setMoreBusy(true);
    setMoreError(false);
    const mine = generation.current;
    try {
      const response = await listSupportRequests({ communitySlug: slug, cursor });
      if (generation.current !== mine) {
        return;
      }
      if (response === "unavailable" || response.status !== 200) {
        setMoreError(true);
        return;
      }
      const page = readSupportPage(await response.json().catch(() => undefined));
      if (generation.current !== mine) {
        return;
      }
      if (page === undefined) {
        setMoreError(true);
        return;
      }
      setState((current) =>
        current.kind === "ready"
          ? {
              kind: "ready",
              requests: [
                ...current.requests,
                ...page.requests.filter(
                  (next) => !current.requests.some((known) => known.id === next.id),
                ),
              ],
              nextCursor: page.nextCursor,
            }
          : current,
      );
    } finally {
      moreBusyRef.current = false;
      if (generation.current === mine) {
        setMoreBusy(false);
      }
    }
  }

  const columns: DataTableColumn<SupportRequestSummary>[] = [
    {
      key: "reference",
      header: SUPPORT_TEXT.columnReference,
      primary: true,
      render: (row) =>
        isRequestId(row.id) ? (
          <Link
            to={`/help/${row.id}`}
            className="text-primary-ink underline underline-offset-4 whitespace-nowrap"
          >
            {row.reference}
          </Link>
        ) : (
          row.reference
        ),
    },
    {
      key: "subject",
      header: SUPPORT_TEXT.columnSubject,
      render: (row) => row.subject ?? SUPPORT_TEXT.subjectRemoved,
    },
    {
      key: "category",
      header: SUPPORT_TEXT.columnCategory,
      render: (row) => categoryLabel(row.category),
    },
    {
      key: "status",
      header: SUPPORT_TEXT.columnStatus,
      render: (row) => <StatusLabel status={row.status} />,
    },
    {
      key: "sent",
      header: SUPPORT_TEXT.columnSent,
      render: (row) => formatShortDate(row.createdAt),
    },
    {
      key: "updated",
      header: SUPPORT_TEXT.columnUpdate,
      render: (row) => formatShortDate(row.updatedAt),
    },
  ];

  return (
    <Panel title={SUPPORT_TEXT.listTitle} level={2}>
      <p className="m-0 text-sm text-muted-foreground">{SUPPORT_TEXT.deletedAfter}</p>
      {state.kind === "loading" ? (
        <div>
          <Skeleton />
          <span className="sr-only">{SUPPORT_TEXT.loadingList}</span>
        </div>
      ) : null}
      {state.kind === "error" ? (
        <Alert variant="destructive" live="assertive">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{SUPPORT_TEXT.loadError}</span>
            <Button
              type="button"
              onClick={() => {
                void load();
              }}
            >
              {SUPPORT_TEXT.retry}
            </Button>
          </div>
        </Alert>
      ) : null}
      {state.kind === "ready" && state.requests.length === 0 ? (
        <EmptyState message={SUPPORT_TEXT.empty} />
      ) : null}
      {state.kind === "ready" && state.requests.length > 0 ? (
        <>
          <DataTable
            aria-label={SUPPORT_TEXT.listLabel}
            columns={columns}
            rows={state.requests}
            rowKey={(row) => row.id}
          />
          {moreError ? (
            <Alert variant="destructive" live="assertive">
              {SUPPORT_TEXT.failed}
            </Alert>
          ) : null}
          {state.nextCursor !== null ? (
            <div>
              <Button
                type="button"
                variant="outline"
                disabled={moreBusy}
                focusableWhenDisabled
                onClick={() => {
                  void showMore(state.nextCursor as string);
                }}
              >
                {SUPPORT_TEXT.showMore}
              </Button>
            </div>
          ) : null}
        </>
      ) : null}
    </Panel>
  );
}

export function HelpSupportPage() {
  const headingRef = useHeadingFocus();
  const [reloadKey, setReloadKey] = useState(0);

  return (
    <div className="flex flex-col gap-6 max-w-4xl">
      <ScreenTitle ref={headingRef}>{SUPPORT_TEXT.title}</ScreenTitle>
      <AskPanel
        onSent={() => {
          setReloadKey((key) => key + 1);
        }}
      />
      <RequestsPanel reloadKey={reloadKey} />
    </div>
  );
}
