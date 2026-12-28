import {
  Alert,
  Button,
  DescriptionList,
  Field,
  Input,
  Panel,
  Skeleton,
  Switch,
  Textarea,
} from "@community-hub/ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { PRIVATE_HINT } from "./broadcasts-api";
import {
  type EmailKind,
  listTemplates,
  MAX_SUBJECT,
  MAX_TEXT,
  MESSAGES,
  saveTemplate,
  sendTestEmail,
  type Template,
  templateSubject,
  templateText,
} from "./membership-api";
import { useMembershipWrites } from "./membership-writes";
import { codePoints } from "./notices-api";

// The Email templates tab: the three emails to members, each saved on its own.

const TEXT = {
  listFailed: "Couldn't load the email templates. Try again.",
  saveFailed: "The email could not be saved. Try again.",
  testFailed: "The test email could not be sent. Try again.",
  testUnavailable:
    "The test email can't be sent now. Email may be switched off here, or the service is busy.",
  testLimit: "You can send at most 10 test emails an hour. Try again later.",
  testSent: "Test email sent to your own email address.",
  saveFirst: "Save first. A test sends the saved text.",
  testHelp: "A test sends the saved text, with made-up details, to your own email address.",
} as const;

const FILL_INS = [
  { term: "{{member_name}}", value: "The member's full name" },
  { term: "{{membership_number}}", value: "The membership number" },
  { term: "{{start_date}}", value: "The day the latest term starts" },
  { term: "{{renewal_date}}", value: "The day after the latest term ends" },
  { term: "{{expiration_date}}", value: "The last day of the latest term" },
];

const EMAILS: Readonly<
  Record<EmailKind, { readonly title: string; readonly label: string; readonly when: string }>
> = {
  welcome: {
    title: "Welcome email",
    label: "Welcome",
    when: "Goes when a membership is added as Active or activated, if the welcome box is ticked, and when somebody joins online.",
  },
  renewal: {
    title: "Renewal email",
    label: "Renewal",
    when: "Goes 30 days before the end, or 5 days before for a term of 60 days or less. A member who pays every month doesn't get it.",
  },
  expired: {
    title: "Expired email",
    label: "Expired",
    when: "Goes the day after a membership ends. For a member who pays every month, it goes on the 4th day.",
  },
};

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly templates: readonly Template[] };

interface TemplatesTabProps {
  readonly slug: string;
  /** Says whether any of the three has changes that are not saved. */
  readonly onUnsavedChange: (unsaved: boolean) => void;
}

export function TemplatesTab({ slug, onUnsavedChange }: TemplatesTabProps) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const generation = useRef(0);
  const unsaved = useRef(new Set<EmailKind>());

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listTemplates(slug, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", templates: outcome.data.templates }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, reloadKey]);

  const report = useCallback(
    (kind: EmailKind, changed: boolean) => {
      if (changed) {
        unsaved.current.add(kind);
      } else {
        unsaved.current.delete(kind);
      }
      onUnsavedChange(unsaved.current.size > 0);
    },
    [onUnsavedChange],
  );

  if (load.kind === "loading") {
    return (
      <div role="status" aria-live="polite">
        <span className="sr-only">Loading the email templates</span>
        <Skeleton />
      </div>
    );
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
  return (
    <div className="flex flex-col gap-4">
      <Panel title="Words you can fill in">
        <p className="m-0 text-sm text-foreground">
          Put these in a subject or text. Each is replaced when the email goes, and dates read like
          30 June 2027. Any other word in double braces is refused.
        </p>
        <DescriptionList items={FILL_INS} />
        <p className="m-0 text-sm text-muted-foreground">{PRIVATE_HINT}</p>
      </Panel>
      {load.templates.map((template) => (
        <TemplateCard key={template.kind} slug={slug} template={template} onUnsaved={report} />
      ))}
    </div>
  );
}

interface Refused {
  readonly subject?: string | undefined;
  readonly body?: string | undefined;
}

/** Each unknown fill-in is named under the field that holds it. */
function refusedWords(fillIns: readonly string[], subject: string, body: string): Refused {
  const words = (names: readonly string[]) =>
    names.length === 0 ? undefined : names.map((name) => `${name} isn't a fill-in.`).join(" ");
  return {
    subject: words(fillIns.filter((name) => subject.includes(name))),
    body: words(fillIns.filter((name) => body.includes(name) || !subject.includes(name))),
  };
}

function lengthError(value: string, max: number, what: "subject" | "text"): string | undefined {
  return codePoints(value) > max
    ? `The ${what} must be ${max.toLocaleString("en-AU")} characters or fewer`
    : undefined;
}

const counter = (value: string, max: number) =>
  `${codePoints(value).toLocaleString("en-AU")} of ${max.toLocaleString("en-AU")}`;

function TemplateCard({
  slug,
  template,
  onUnsaved,
}: {
  readonly slug: string;
  readonly template: Template;
  readonly onUnsaved: (kind: EmailKind, changed: boolean) => void;
}) {
  const { kind } = template;
  const { title, label, when } = EMAILS[kind];
  const writes = useMembershipWrites();
  const [saved, setSaved] = useState(template);
  const [draft, setDraft] = useState(template);
  const [submitted, setSubmitted] = useState(false);
  const [refused, setRefused] = useState<Refused>({});
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const noteId = useId();
  const changed =
    draft.enabled !== saved.enabled || draft.subject !== saved.subject || draft.body !== saved.body;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    onUnsaved(kind, changed);
  }, [kind, changed, onUnsaved]);

  const subject = templateSubject(draft.subject);
  const body = templateText(draft.body);
  const subjectError =
    (submitted && subject === "" ? "Enter a subject" : undefined) ??
    lengthError(subject, MAX_SUBJECT, "subject") ??
    refused.subject;
  const bodyError =
    (submitted && body === "" ? "Enter the text" : undefined) ??
    lengthError(body, MAX_TEXT, "text") ??
    refused.body;

  function edit(change: Partial<Template>) {
    setDraft({ ...draft, ...change });
    setMessage("");
    setProblem(null);
  }

  function quiet() {
    setMessage("");
    setProblem(null);
  }

  async function save() {
    if (inFlight.current) {
      return;
    }
    quiet();
    setSubmitted(true);
    const badSubject = subject === "" || codePoints(subject) > MAX_SUBJECT;
    if (badSubject || body === "" || codePoints(body) > MAX_TEXT) {
      (badSubject ? subjectRef : textRef).current?.focus();
      return;
    }
    inFlight.current = true;
    setBusy("save");
    const { outcome, fillIns } = await saveTemplate(
      { communitySlug: slug, kind, enabled: draft.enabled, subject, body },
      () => alive.current,
    );
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(null);
    if (outcome.kind === "ok") {
      const next = { kind, enabled: draft.enabled, subject, body };
      setSaved(next);
      setDraft(next);
      setSubmitted(false);
      setRefused({});
      setMessage(`${title} saved.`);
      return;
    }
    if (fillIns.length > 0) {
      const next = refusedWords(fillIns, subject, body);
      setRefused(next);
      (next.subject === undefined ? textRef : subjectRef).current?.focus();
      return;
    }
    setProblem(writes.explain(outcome, TEXT.saveFailed, { gone: TEXT.saveFailed }));
  }

  async function test() {
    if (inFlight.current) {
      return;
    }
    quiet();
    inFlight.current = true;
    setBusy("test");
    const outcome = await sendTestEmail(slug, kind, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(null);
    if (outcome.kind === "ok") {
      setMessage(TEXT.testSent);
      return;
    }
    const status = outcome.kind === "failed" ? outcome.status : null;
    setProblem(
      status === 503
        ? TEXT.testUnavailable
        : status === 429
          ? TEXT.testLimit
          : writes.explain(outcome, TEXT.testFailed, { gone: TEXT.testFailed }),
    );
  }

  const readOnly = writes.writesOff || busy !== null;
  const name = label.toLowerCase();
  return (
    <Panel title={title} description={when}>
      <Switch
        label={`Send the ${name} email`}
        checked={draft.enabled}
        disabled={readOnly}
        onChange={(event) => {
          edit({ enabled: event.target.checked });
        }}
      />
      <Field
        label={`${label} subject`}
        help={counter(subject, MAX_SUBJECT)}
        {...(subjectError !== undefined ? { error: subjectError } : {})}
      >
        <Input
          ref={subjectRef}
          autoComplete="off"
          value={draft.subject}
          readOnly={readOnly}
          onChange={(event) => {
            setRefused({ ...refused, subject: undefined });
            edit({ subject: event.target.value });
          }}
        />
      </Field>
      <Field
        label={`${label} text`}
        help={counter(body, MAX_TEXT)}
        {...(bodyError !== undefined ? { error: bodyError } : {})}
      >
        <Textarea
          ref={textRef}
          rows={10}
          value={draft.body}
          readOnly={readOnly}
          onChange={(event) => {
            setRefused({ ...refused, body: undefined });
            edit({ body: event.target.value });
          }}
        />
      </Field>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          aria-label={`Save the ${name} email`}
          disabled={writes.writesOff || busy !== null}
          focusableWhenDisabled
          onClick={() => void save()}
        >
          Save
        </Button>
        <Button
          type="button"
          variant="outline"
          aria-label={`Send me a test of the ${name} email`}
          aria-describedby={noteId}
          disabled={writes.writesOff || busy !== null || changed}
          focusableWhenDisabled
          onClick={() => void test()}
        >
          Send me a test
        </Button>
      </div>
      <p id={noteId} className="m-0 text-sm text-muted-foreground">
        {changed ? TEXT.saveFirst : TEXT.testHelp}
      </p>
    </Panel>
  );
}
