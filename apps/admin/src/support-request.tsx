import {
  Alert,
  Button,
  ConfirmDialog,
  DescriptionList,
  Field,
  Panel,
  Skeleton,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link, useParams } from "react-router";

import { useCommunity } from "./community";
import { useHeadingFocus } from "./fresh-check";
import {
  categoryLabel,
  ConfirmNoPersonalDetails,
  StatusLabel,
  SUPPORT_TEXT,
  useWriteBlock,
  WriteNotice,
} from "./help-support";
import { ScreenTitle } from "./screen-title";
import {
  closeSupportRequest,
  formatLongDateTime,
  formatShortDate,
  getSupportRequest,
  isRequestClosedAnswer,
  isRequestId,
  messageForSend,
  messageLength,
  readSupportThread,
  replySupportRequest,
  SUPPORT_MESSAGE_MAX,
  typedLength,
  type SupportThread,
} from "./support-api";

const TEXT = {
  title: "Support request",
  back: "Back to Help & Support",
  notFound: "We couldn't find that request.",
  loading: "Loading the request…",
  detailsTitle: "Request",
  messagesTitle: "Your messages",
  noMessages: "There are no messages.",
  author: "You",
  replyTitle: "Add a message",
  messageLabel: "Message",
  messageEmpty: "Enter a message",
  messageTooLong: "Message must be 5,000 characters or fewer",
  sendMessage: "Send message",
  sendingMessage: "Sending…",
  messageSent: "Message sent.",
  rateLimited: "You've sent a lot of messages in the last hour. Try again later.",
  closeRequest: "Close request",
  closeTitle: "Close this request?",
  closeDescription: "If you need help again, send a new request.",
  keepOpen: "Keep open",
  closedBefore: "This request is closed. If you still need help, ",
  closedLink: "send a new request",
  closedAfter: ".",
} as const;

type Phase =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error" }
  | { kind: "ready"; thread: SupportThread };

function counter(count: number, max: number): string {
  return `${count.toLocaleString("en-AU")} of ${max.toLocaleString("en-AU")} characters`;
}

// Where a person who is not allowed to write sees why, and where a closed request says so.
function SupportRequestView({ requestId }: { requestId: string }) {
  const headingRef = useHeadingFocus();
  const { slug } = useCommunity();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [paymentRequired, setPaymentRequired] = useState(false);
  const block = useWriteBlock(paymentRequired);

  const [message, setMessage] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [messageError, setMessageError] = useState<string | undefined>(undefined);
  const [confirmError, setConfirmError] = useState(false);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [sentCount, setSentCount] = useState(0);

  const [closeOpen, setCloseOpen] = useState(false);
  const [closePending, setClosePending] = useState(false);
  const [closeError, setCloseError] = useState<string | undefined>(undefined);

  const generation = useRef(0);
  const mountedRef = useRef(true);
  const sendingRef = useRef(false);
  const closingRef = useRef(false);
  const messageRef = useRef<HTMLTextAreaElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    async (keepShown: boolean): Promise<void> => {
      const mine = ++generation.current;
      if (!keepShown) {
        setPhase({ kind: "loading" });
      }
      const response = await getSupportRequest({ communitySlug: slug, requestId });
      if (!mountedRef.current || generation.current !== mine) {
        return;
      }
      if (response === "unavailable") {
        setPhase({ kind: "error" });
        return;
      }
      if (response.status === 404) {
        setPhase({ kind: "missing" });
        return;
      }
      if (response.status !== 200) {
        setPhase({ kind: "error" });
        return;
      }
      try {
        const thread = readSupportThread(await response.json());
        if (!mountedRef.current || generation.current !== mine) {
          return;
        }
        setPhase(thread === undefined ? { kind: "error" } : { kind: "ready", thread });
      } catch {
        if (mountedRef.current && generation.current === mine) {
          setPhase({ kind: "error" });
        }
      }
    },
    [slug, requestId],
  );

  useEffect(() => {
    void load(false);
    return () => {
      generation.current += 1;
    };
  }, [load]);

  // After a follow-up the focus returns to the message field.
  useEffect(() => {
    if (sentCount > 0) {
      messageRef.current?.focus();
    }
  }, [sentCount]);

  async function sendMessage(): Promise<void> {
    if (sendingRef.current) {
      return;
    }
    setFailure(undefined);
    const count = messageLength(message);
    const tooShort = count === 0;
    const tooLong = count > SUPPORT_MESSAGE_MAX;
    setMessageError(tooShort ? TEXT.messageEmpty : tooLong ? TEXT.messageTooLong : undefined);
    setConfirmError(!confirmed);
    if (tooShort || tooLong) {
      messageRef.current?.focus();
      return;
    }
    if (!confirmed) {
      confirmRef.current?.focus();
      return;
    }

    sendingRef.current = true;
    setSending(true);
    try {
      const response = await replySupportRequest({
        communitySlug: slug,
        requestId,
        message: messageForSend(message),
      });
      if (!mountedRef.current) {
        return;
      }
      if (response === "unavailable") {
        setFailure(SUPPORT_TEXT.failed);
        return;
      }
      if (response.status === 201) {
        setMessage("");
        setConfirmed(false);
        setMessageError(undefined);
        setConfirmError(false);
        setSentCount((value) => value + 1);
        await load(true);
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
      if (response.status === 404) {
        setPhase({ kind: "missing" });
        return;
      }
      if (response.status === 409) {
        if (await isRequestClosedAnswer(response)) {
          await load(true);
          return;
        }
        setFailure(SUPPORT_TEXT.failed);
        return;
      }
      if (response.status === 429) {
        setFailure(TEXT.rateLimited);
        return;
      }
      if (response.status === 403) {
        setFailure(SUPPORT_TEXT.forbidden);
        return;
      }
      setFailure(SUPPORT_TEXT.failed);
    } finally {
      sendingRef.current = false;
      if (mountedRef.current) {
        setSending(false);
      }
    }
  }

  async function closeIt(): Promise<void> {
    if (closingRef.current) {
      return;
    }
    closingRef.current = true;
    setClosePending(true);
    setCloseError(undefined);
    try {
      const response = await closeSupportRequest({ communitySlug: slug, requestId });
      if (!mountedRef.current) {
        return;
      }
      if (response === "unavailable") {
        setCloseError(SUPPORT_TEXT.failed);
        return;
      }
      if (response.status === 204) {
        setCloseOpen(false);
        await load(true);
        return;
      }
      if (response.status === 402) {
        setCloseOpen(false);
        setPaymentRequired(true);
        return;
      }
      if (response.status === 423) {
        setCloseOpen(false);
        return;
      }
      if (response.status === 404) {
        setCloseOpen(false);
        setPhase({ kind: "missing" });
        return;
      }
      setCloseError(SUPPORT_TEXT.failed);
    } finally {
      closingRef.current = false;
      if (mountedRef.current) {
        setClosePending(false);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void sendMessage();
  }

  const heading = <ScreenTitle ref={headingRef}>{TEXT.title}</ScreenTitle>;
  const back = (
    <p className="m-0 text-sm">
      <Link to="/help" className="text-primary-ink underline underline-offset-4">
        {TEXT.back}
      </Link>
    </p>
  );

  if (phase.kind === "loading") {
    return (
      <div className="flex flex-col gap-6 max-w-3xl">
        {heading}
        {back}
        <Panel>
          <Skeleton />
          <span className="sr-only">{TEXT.loading}</span>
        </Panel>
      </div>
    );
  }

  if (phase.kind === "missing") {
    return (
      <div className="flex flex-col gap-6 max-w-3xl">
        {heading}
        {back}
        <Panel>
          <p className="m-0 text-foreground">{TEXT.notFound}</p>
        </Panel>
      </div>
    );
  }

  if (phase.kind === "error") {
    return (
      <div className="flex flex-col gap-6 max-w-3xl">
        {heading}
        {back}
        <Panel>
          <Alert variant="destructive" live="assertive">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{SUPPORT_TEXT.loadError}</span>
              <Button
                type="button"
                onClick={() => {
                  void load(false);
                }}
              >
                {SUPPORT_TEXT.retry}
              </Button>
            </div>
          </Alert>
        </Panel>
      </div>
    );
  }

  const { request, messages } = phase.thread;
  const isOpen = request.status === "open";

  return (
    <div className="flex flex-col gap-6 max-w-3xl">
      {heading}
      {back}

      <Panel title={TEXT.detailsTitle} level={2}>
        <DescriptionList
          items={[
            { term: "Subject", value: request.subject },
            { term: "Reference", value: request.reference },
            { term: "Category", value: categoryLabel(request.category) },
            { term: "Status", value: <StatusLabel status={request.status} /> },
            { term: "Sent", value: formatShortDate(request.createdAt) },
            { term: "Last update", value: formatShortDate(request.updatedAt) },
          ]}
        />
      </Panel>

      <Panel title={TEXT.messagesTitle} level={2}>
        {messages.length === 0 ? (
          <p className="m-0 text-sm text-muted-foreground">{TEXT.noMessages}</p>
        ) : (
          <ol className="m-0 grid list-none gap-3 p-0">
            {messages.map((entry) => (
              <li
                key={entry.id}
                className="grid gap-1 border-b border-border pb-3 last:border-b-0 last:pb-0"
              >
                <p className="m-0 text-sm text-muted-foreground">
                  <span className="font-semibold text-foreground">{TEXT.author}</span>
                  {", "}
                  <time dateTime={entry.createdAt}>{formatLongDateTime(entry.createdAt)}</time>
                </p>
                {/* Plain text, line breaks kept. Never markup. */}
                <p className="m-0 whitespace-pre-wrap break-words text-base text-foreground">
                  {entry.body}
                </p>
              </li>
            ))}
          </ol>
        )}
      </Panel>

      {isOpen ? null : (
        <Alert live="polite">
          {TEXT.closedBefore}
          <Link to="/help" className="text-primary-ink underline underline-offset-4">
            {TEXT.closedLink}
          </Link>
          {TEXT.closedAfter}
        </Alert>
      )}

      {isOpen ? (
        <Panel title={TEXT.replyTitle} level={2}>
          {sentCount > 0 ? (
            <p role="status" className="sr-only">
              {TEXT.messageSent}
            </p>
          ) : null}
          {block !== null ? (
            <WriteNotice block={block} />
          ) : (
            <>
              {failure !== undefined ? (
                <Alert variant="destructive" live="assertive">
                  {failure}
                </Alert>
              ) : null}
              <form className="grid gap-4" onSubmit={submit} noValidate>
                <Field
                  label={TEXT.messageLabel}
                  help={counter(typedLength(message), SUPPORT_MESSAGE_MAX)}
                  {...(messageError !== undefined ? { error: messageError } : {})}
                >
                  <Textarea
                    ref={messageRef}
                    rows={6}
                    value={message}
                    onChange={(event) => {
                      setMessage(event.target.value);
                      if (messageError !== undefined) {
                        setMessageError(undefined);
                      }
                    }}
                  />
                </Field>
                <ConfirmNoPersonalDetails
                  checked={confirmed}
                  error={confirmError}
                  inputRef={confirmRef}
                  onChange={(next) => {
                    setConfirmed(next);
                    if (confirmError) {
                      setConfirmError(false);
                    }
                  }}
                />
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" disabled={sending} focusableWhenDisabled>
                    {sending ? TEXT.sendingMessage : TEXT.sendMessage}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setCloseError(undefined);
                      setCloseOpen(true);
                    }}
                  >
                    {TEXT.closeRequest}
                  </Button>
                </div>
              </form>
            </>
          )}
        </Panel>
      ) : null}

      <ConfirmDialog
        open={closeOpen}
        onOpenChange={(next) => {
          if (!next && !closePending) {
            setCloseOpen(false);
            setCloseError(undefined);
          }
        }}
        title={TEXT.closeTitle}
        description={TEXT.closeDescription}
        confirmLabel={TEXT.closeRequest}
        cancelLabel={TEXT.keepOpen}
        pending={closePending}
        {...(closeError !== undefined ? { error: closeError } : {})}
        onConfirm={() => {
          void closeIt();
        }}
      />
    </div>
  );
}

export function SupportRequestPage() {
  const { id } = useParams();
  // An address that is not a request id names nothing: the same screen as a request that is not there.
  if (id === undefined || !isRequestId(id)) {
    return <MissingRequest />;
  }
  return <SupportRequestView key={id} requestId={id.toLowerCase()} />;
}

function MissingRequest() {
  const headingRef = useHeadingFocus();
  return (
    <div className="flex flex-col gap-6 max-w-3xl">
      <ScreenTitle ref={headingRef}>{TEXT.title}</ScreenTitle>
      <p className="m-0 text-sm">
        <Link to="/help" className="text-primary-ink underline underline-offset-4">
          {TEXT.back}
        </Link>
      </p>
      <Panel>
        <p className="m-0 text-foreground">{TEXT.notFound}</p>
      </Panel>
    </div>
  );
}
