import {
  Alert,
  Button,
  ConfirmDialog,
  Field,
  Input,
  Panel,
  RadioCards,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import {
  audienceText,
  BODY_MAX,
  countAudience,
  createBroadcast,
  createFailureText,
  formatMoment,
  instantInZone,
  MESSAGES,
  people,
  PRIVATE_HINT,
  SUBJECT_MAX,
  zoneName,
} from "./broadcasts-api";
import { codePoints } from "./notices-api";
import { useWritesOff } from "./writes-off";

// Communication -> Broadcast Messages: the compose form. The subject and message live in state and
// nowhere else: not in the address, in storage or in the console.

type Schedule = { readonly date: string; readonly time: string };

/** What the confirm step shows, and what is sent: taken when the button is pressed. */
interface Draft {
  readonly subject: string;
  readonly body: string;
  readonly schedule: Schedule | null;
  readonly at: Date | null;
}

type Audience =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "ready"; readonly recipients: number; readonly unsubscribed: number };

// The text as the service reads it: a tab is a space, and the ends are trimmed.
const oneLine = (value: string) => value.replace(/\t/g, " ").trim();
const manyLines = (value: string) => value.replace(/\t/g, " ").replace(/\r\n/g, "\n").trim();
const contentKey = (
  draft: Omit<Draft, "at">,
  eventId: string | undefined,
  audience: "members" | undefined,
) => JSON.stringify([draft.subject, draft.body, draft.schedule, eventId ?? null, audience ?? null]);

function lengthError(value: string, max: number, what: string): string | undefined {
  if (value === "") {
    return `Enter a ${what}`;
  }
  return codePoints(value) > max
    ? `The ${what} must be ${max.toLocaleString("en-AU")} characters or fewer`
    : undefined;
}

function scheduleError(schedule: Schedule, at: Date | null): string | undefined {
  if (at === null) {
    return "Enter a date and time";
  }
  const now = new Date();
  const latest = new Date(now);
  latest.setUTCFullYear(latest.getUTCFullYear() + 1);
  if (at.getTime() < now.getTime() + 5 * 60_000) {
    return "Choose a time at least 5 minutes from now";
  }
  return at.getTime() > latest.getTime() ? "Choose a time no more than 1 year from now" : undefined;
}

export interface BroadcastComposeProps {
  readonly communitySlug: string;
  readonly timeZone: string;
  readonly sendingEnabled: boolean;
  readonly onSendingOff: () => void;
  readonly onQueued: (scheduled: boolean) => void;
  readonly onCancel: () => void;
  /** Set when the message is for the people who RSVP'd to one event. */
  readonly rsvpEvent?: { readonly id: string; readonly title: string } | undefined;
  /** Set when the message is for the contacts with an active membership. Never with an event. */
  readonly members?: boolean | undefined;
}

export function BroadcastCompose({
  communitySlug,
  timeZone,
  sendingEnabled,
  onSendingOff,
  onQueued,
  onCancel,
  rsvpEvent,
  members = false,
}: BroadcastComposeProps) {
  const { writesOff, refused } = useWritesOff();
  const eventId = rsvpEvent?.id;
  const audienceName = members && eventId === undefined ? ("members" as const) : undefined;
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [when, setWhen] = useState("now");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [audience, setAudience] = useState<Audience>({ kind: "loading" });
  const [draft, setDraft] = useState<Draft | null>(null);
  const lastDraft = useRef<Draft | null>(null);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const problemRef = useRef<HTMLDivElement>(null);

  // One key for each content tried. The first is made when the page opens, so a double click or a
  // retry of the same content queues it once, and a changed message is a new one.
  const [firstKey] = useState(() => crypto.randomUUID());
  const keys = useRef(new Map<string, string>());
  const inFlight = useRef(false);
  const counting = useRef(0);

  const count = useCallback(async () => {
    const mine = ++counting.current;
    setAudience({ kind: "loading" });
    const outcome = await countAudience(communitySlug, eventId, audienceName);
    if (counting.current === mine) {
      setAudience(outcome.kind === "ok" ? { kind: "ready", ...outcome.data } : { kind: "error" });
    }
  }, [communitySlug, eventId, audienceName]);

  useEffect(() => {
    headingRef.current?.focus();
    void count();
  }, [count]);

  // The person is at the buttons, so a failure is brought into view beside them. It waits for the
  // closing dialog, which puts the scroll position back as it unlocks the page.
  useEffect(() => {
    if (problem === null) {
      return;
    }
    const timer = setTimeout(() => {
      problemRef.current?.scrollIntoView?.({ block: "nearest" });
    }, 100);
    return () => {
      clearTimeout(timer);
    };
  }, [problem]);

  const schedule = when === "schedule" ? { date, time } : null;
  const at =
    schedule !== null && date !== "" && time !== "" ? instantInZone(date, time, timeZone) : null;
  const current = { subject: oneLine(subject), body: manyLines(body), schedule };
  const errors = submitted
    ? {
        subject: lengthError(current.subject, SUBJECT_MAX, "subject"),
        body: lengthError(current.body, BODY_MAX, "message"),
      }
    : {
        subject:
          codePoints(current.subject) > SUBJECT_MAX
            ? lengthError(current.subject, SUBJECT_MAX, "subject")
            : undefined,
        body:
          codePoints(current.body) > BODY_MAX
            ? lengthError(current.body, BODY_MAX, "message")
            : undefined,
      };
  // A retry of content already tried is not checked again: the service answers it by its key, even
  // when the time has since come close.
  const timeError =
    submitted && schedule !== null && !keys.current.has(contentKey(current, eventId, audienceName))
      ? scheduleError(schedule, at)
      : undefined;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitted(true);
    if (
      writesOff ||
      !sendingEnabled ||
      audience.kind !== "ready" ||
      audience.recipients === 0 ||
      lengthError(current.subject, SUBJECT_MAX, "subject") !== undefined ||
      lengthError(current.body, BODY_MAX, "message") !== undefined ||
      (schedule !== null &&
        !keys.current.has(contentKey(current, eventId, audienceName)) &&
        scheduleError(schedule, at) !== undefined)
    ) {
      return;
    }
    const next = { ...current, at };
    lastDraft.current = next;
    setDraft(next);
  }

  async function confirm() {
    if (draft === null || inFlight.current) {
      return;
    }
    inFlight.current = true;
    setSending(true);
    setProblem(null);
    const content = contentKey(draft, eventId, audienceName);
    const clientKey =
      keys.current.get(content) ?? (keys.current.size === 0 ? firstKey : crypto.randomUUID());
    keys.current.set(content, clientKey);
    const outcome = await createBroadcast({
      communitySlug,
      clientKey,
      subject: draft.subject,
      body: draft.body,
      schedule: draft.schedule,
      ...(eventId === undefined ? {} : { eventId }),
      ...(audienceName === undefined ? {} : { audience: audienceName }),
    });
    inFlight.current = false;
    setSending(false);
    setDraft(null);
    if (outcome.kind === "ok") {
      onQueued(draft.schedule !== null);
      return;
    }
    setProblem(refused(outcome) ?? createFailureText(outcome));
    if (outcome.kind === "failed" && outcome.error === "sending_off") {
      onSendingOff();
    }
  }

  const recipients = audience.kind === "ready" ? audience.recipients : 0;
  const nobody = audience.kind === "ready" && audience.recipients === 0;
  const scheduled = when === "schedule";
  // The dialog keeps its words while it closes.
  const shown = draft ?? lastDraft.current;

  return (
    <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
      {sendingEnabled ? null : <Alert variant="warning">{MESSAGES.sendingOff}</Alert>}
      <Panel title="Write a message" headingRef={headingRef} headingTabIndex={-1}>
        {rsvpEvent === undefined ? null : (
          <p className="m-0 text-sm text-foreground">
            {`To: ${audienceText({ audience: "event_rsvps", eventTitle: rsvpEvent.title })}`}
          </p>
        )}
        {audienceName === undefined ? null : (
          <p className="m-0 text-sm text-foreground">
            {`To: ${audienceText({ audience: audienceName })}`}
          </p>
        )}
        <Field
          label="Subject"
          help={`${String(codePoints(current.subject))} of ${String(SUBJECT_MAX)}`}
          {...(errors.subject !== undefined ? { error: errors.subject } : {})}
        >
          <Input
            autoComplete="off"
            value={subject}
            onChange={(event) => {
              setSubject(event.target.value);
            }}
          />
        </Field>
        <Field
          label="Message"
          help={`${codePoints(current.body).toLocaleString("en-AU")} of ${BODY_MAX.toLocaleString("en-AU")}`}
          {...(errors.body !== undefined ? { error: errors.body } : {})}
        >
          <Textarea
            rows={10}
            value={body}
            onChange={(event) => {
              setBody(event.target.value);
            }}
          />
        </Field>
        <p className="m-0 text-sm text-muted-foreground">{PRIVATE_HINT}</p>

        <RadioCards
          legend="When to send"
          name="broadcast-when"
          value={when}
          onChange={setWhen}
          options={[
            { value: "now", label: "Send now" },
            { value: "schedule", label: "Schedule" },
          ]}
        />
        {scheduled ? (
          <div className="grid gap-2">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Date" {...(timeError !== undefined ? { error: timeError } : {})}>
                <Input
                  type="date"
                  value={date}
                  onChange={(event) => {
                    setDate(event.target.value);
                  }}
                />
              </Field>
              <Field label="Time">
                <Input
                  type="time"
                  value={time}
                  onChange={(event) => {
                    setTime(event.target.value);
                  }}
                />
              </Field>
            </div>
            <p className="m-0 text-sm text-muted-foreground">
              {`Times are in ${zoneName(timeZone)}`}
            </p>
          </div>
        ) : null}

        <div role="status" aria-live="polite" className="text-sm text-foreground">
          {audience.kind === "loading" ? "Counting who will get it" : null}
          {audience.kind === "ready" && !nobody ? (
            <>
              {`${people(recipients)} will get this.`}
              {audience.unsubscribed > 0
                ? ` ${people(audience.unsubscribed)} ${audience.unsubscribed === 1 ? "is" : "are"} left out because they unsubscribed.`
                : ""}
            </>
          ) : null}
          {nobody
            ? audience.unsubscribed > 0
              ? "Nobody can get this message: everyone who could get it has unsubscribed."
              : audienceName !== undefined
                ? "Nobody can get this message: no adult with an active membership has an email address."
                : rsvpEvent === undefined
                  ? "Nobody can get this message: no active adult contact has an email address."
                  : "Nobody can get this message: no adult who RSVP'd has an email address."
            : null}
        </div>
        {audience.kind === "error" ? (
          <div className="flex flex-col items-start gap-2">
            <Alert variant="warning">We couldn&apos;t count who will get it.</Alert>
            <Button type="button" variant="outline" onClick={() => void count()}>
              Count again
            </Button>
          </div>
        ) : null}

        {problem !== null ? (
          <div ref={problemRef}>
            <Alert variant="destructive">{problem}</Alert>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {sendingEnabled && !nobody && !writesOff ? (
            <Button type="submit" disabled={audience.kind !== "ready" || sending}>
              {scheduled ? "Schedule message" : "Send message"}
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </Panel>

      <ConfirmDialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDraft(null);
          }
        }}
        title={`Send to ${people(recipients)}?`}
        description={
          shown !== null && shown.schedule !== null && shown.at !== null
            ? `It will be sent on ${formatMoment(shown.at, timeZone, "long")} (${zoneName(timeZone)}). The list is made when sending starts.`
            : "The list is made when sending starts."
        }
        confirmLabel={shown?.schedule ? "Schedule" : "Send"}
        cancelLabel="Cancel"
        pending={sending}
        onConfirm={() => void confirm()}
      />
    </form>
  );
}
