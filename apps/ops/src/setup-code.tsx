import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Alert, Button, ConfirmDialog, Field, Input, Panel } from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { errorCode, issuedCode, looksLikeAddress, TICKET_PATTERN } from "./operator-form.js";
import {
  BEFORE_YOU_START_HEADING,
  BEFORE_YOU_START_STEPS,
  GENERIC_ERROR_MESSAGE,
  SETUP_BEFORE_EXTRA_STEP,
  SETUP_PANEL_TITLE,
  RESET_EMAIL_INVALID_MESSAGE,
  RESET_LOST_MESSAGE,
  RESET_NOT_FOUND_MESSAGE,
  RESET_OPERATOR_TARGET_MESSAGE,
  RESET_PASSKEY_FAILED_MESSAGE,
  RESET_TICKET_INVALID_MESSAGE,
  SETUP_BAD_REQUEST_MESSAGE,
  SETUP_BUTTON_LABEL,
  SETUP_CODE_HIDE_LABEL,
  SETUP_CODE_INSTRUCTION,
  SETUP_CODE_LABEL,
  SETUP_DIALOG_CANCEL_LABEL,
  SETUP_DIALOG_CONFIRM_LABEL,
  SETUP_DIALOG_DESCRIPTION,
  SETUP_DIALOG_TITLE,
  SETUP_EMAIL_LABEL,
  SETUP_FORBIDDEN_MESSAGE,
  SETUP_HEADING,
  SETUP_INTRO_MESSAGE,
  SETUP_NOT_REQUIRED_MESSAGE,
  SETUP_SELF_MESSAGE,
  SETUP_TICKET_HINT,
  SETUP_TICKET_LABEL,
} from "./messages.js";
import { assertionBody, isAuthenticateOptions, toRequestOptions } from "./webauthn.js";

const OPTIONS_PATH = "/v1/ops/second-factor/setup-code/options";
const ISSUE_PATH = "/v1/ops/second-factor/setup-code";

type Notice = {
  id: number;
  text: string;
  tone: "success" | "error";
  // The field the message is about, so it can be marked invalid and point at the message.
  field?: "email" | "ticket";
};

export type SetupCodeProps = {
  deps: OpsDeps;
};

// The issue screen for a set-up code. The code lives in this component's state and nowhere else:
// not in storage, the URL, the title, a log or a module variable. Leaving the screen unmounts the
// component, which is what removes it (pin 46).
export function SetupCode({ deps }: SetupCodeProps) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  useFocusHeading();

  const [email, setEmail] = useState("");
  const [ticket, setTicket] = useState("");
  const [code, setCode] = useState<string | undefined>(undefined);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);

  const noticeId = useId();
  const noticeRef = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const ticketRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const counter = useRef(0);
  const running = useRef(false);

  const say = (text: string, tone: Notice["tone"], field?: Notice["field"]) => {
    counter.current += 1;
    setNotice(
      field ? { id: counter.current, text, tone, field } : { id: counter.current, text, tone },
    );
  };

  // Focus moves to the message after an answer, or to the field it is about.
  useEffect(() => {
    if (!notice) {
      return;
    }
    if (notice.field === "email") {
      emailRef.current?.focus();
    } else if (notice.field === "ticket") {
      ticketRef.current?.focus();
    } else {
      noticeRef.current?.focus();
    }
  }, [notice]);

  // Focus moves to the code when it appears, so a screen reader reads it where it is.
  useEffect(() => {
    if (code !== undefined) {
      codeRef.current?.focus();
    }
  }, [code]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (isPending) {
      return;
    }
    const address = email.trim();
    if (!TICKET_PATTERN.test(ticket.trim())) {
      say(RESET_TICKET_INVALID_MESSAGE, "error", "ticket");
      return;
    }
    if (!looksLikeAddress(address)) {
      say(RESET_EMAIL_INVALID_MESSAGE, "error", "email");
      return;
    }
    setNotice(undefined);
    setDialogOpen(true);
  };

  const endSession = () => {
    setEmail("");
    setTicket("");
    setCode(undefined);
    ended();
    void navigate("/sign-in");
  };

  const hideCode = () => {
    setCode(undefined);
    headingRef.current?.focus();
  };

  const runIssue = async () => {
    if (running.current || !sessionClient) {
      return;
    }
    running.current = true;
    // Set once the issue request has been sent: from then on a lost answer is not "nothing changed".
    let sent = false;
    setIsPending(true);
    setNotice(undefined);
    // A new attempt removes the code of the last one.
    setCode(undefined);
    const address = email.trim();
    const ticketReference = ticket.trim();

    try {
      // 1. A challenge made for this operator.
      const optionsRes = await sessionClient.authedPost(OPTIONS_PATH, {});
      if (optionsRes.kind === "ended") {
        endSession();
        return;
      }
      if (optionsRes.kind === "response" && optionsRes.status === 403) {
        setDialogOpen(false);
        say(SETUP_FORBIDDEN_MESSAGE, "error");
        return;
      }
      if (
        optionsRes.kind !== "response" ||
        optionsRes.status !== 200 ||
        !isAuthenticateOptions(optionsRes.body)
      ) {
        setDialogOpen(false);
        say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }

      // 2. The operator's own passkey.
      let credential: PublicKeyCredential | null = null;
      try {
        if (!deps.credentials) {
          throw new Error("no credentials");
        }
        credential = (await deps.credentials.get({
          publicKey: toRequestOptions(optionsRes.body),
        })) as PublicKeyCredential | null;
        if (!credential) {
          throw new Error("no credential");
        }
      } catch {
        setDialogOpen(false);
        say(RESET_PASSKEY_FAILED_MESSAGE, "error");
        return;
      }

      // 3. The issue. The address leaves the form in the `finally` below, after every outcome.
      sent = true;
      const issueRes = await sessionClient.authedPost(ISSUE_PATH, {
        email: address,
        ticketReference,
        assertion: assertionBody(credential),
      });
      setDialogOpen(false);

      if (issueRes.kind === "ended") {
        endSession();
        return;
      }
      if (issueRes.kind !== "response") {
        // A lost response: the server may have issued the code.
        say(RESET_LOST_MESSAGE, "error");
        return;
      }

      const errorKey = errorCode(issueRes.body);
      switch (issueRes.status) {
        case 200: {
          const issued = issuedCode(issueRes.body);
          if (issued === undefined) {
            say(RESET_LOST_MESSAGE, "error");
            return;
          }
          setTicket("");
          setCode(issued);
          return;
        }
        case 400:
          // The screen checked the ticket first, so a 400 now is most likely the address. It may
          // also be the request body, so the message names both.
          if (TICKET_PATTERN.test(ticketReference)) {
            say(SETUP_BAD_REQUEST_MESSAGE, "error", "email");
          } else {
            say(RESET_TICKET_INVALID_MESSAGE, "error", "ticket");
          }
          return;
        case 403:
          say(
            errorKey === "fresh_required" ? RESET_PASSKEY_FAILED_MESSAGE : SETUP_FORBIDDEN_MESSAGE,
            "error",
          );
          return;
        case 404:
          say(RESET_NOT_FOUND_MESSAGE, "error");
          return;
        case 409:
          say(
            errorKey === "setup_code_not_required"
              ? SETUP_NOT_REQUIRED_MESSAGE
              : RESET_LOST_MESSAGE,
            "error",
          );
          return;
        case 422:
          if (errorKey === "operator_target") {
            say(RESET_OPERATOR_TARGET_MESSAGE, "error");
          } else if (errorKey === "self_issue") {
            say(SETUP_SELF_MESSAGE, "error");
          } else {
            say(RESET_LOST_MESSAGE, "error");
          }
          return;
        default:
          // 500 and anything else: the server may or may not have issued a code.
          say(RESET_LOST_MESSAGE, "error");
      }
    } catch {
      setDialogOpen(false);
      say(sent ? RESET_LOST_MESSAGE : GENERIC_ERROR_MESSAGE, "error");
    } finally {
      // The address is cleared after every outcome: an answer, a failed options request, a
      // cancelled or failed passkey prompt, a lost response. The ticket stays until a success.
      setEmail("");
      running.current = false;
      setIsPending(false);
    }
  };

  const describedBy = (field: "email" | "ticket") =>
    notice?.field === field ? noticeId : undefined;

  return (
    <div className="flex flex-col gap-4">
      <h1
        ref={headingRef}
        tabIndex={-1}
        className="text-2xl font-bold tracking-tight text-foreground outline-none"
      >
        {SETUP_HEADING}
      </h1>
      <p className="text-sm text-muted-foreground">{SETUP_INTRO_MESSAGE}</p>
      {notice && (
        <Alert
          key={notice.id}
          id={noticeId}
          ref={noticeRef}
          tabIndex={-1}
          role={notice.tone === "success" ? "status" : "alert"}
          variant={notice.tone === "success" ? "default" : "destructive"}
          className="outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {notice.text}
        </Alert>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,560px)_minmax(0,320px)]">
        <div className="flex min-w-0 flex-col gap-4">
          {code !== undefined && (
            <div className="flex flex-col gap-2">
              <Alert
                ref={codeRef}
                tabIndex={-1}
                role="status"
                className="outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                <p className="m-0">{SETUP_CODE_INSTRUCTION}</p>
                <p className="m-0 mt-2 text-sm font-semibold">{SETUP_CODE_LABEL}</p>
                <p className="m-0 font-mono text-xl font-bold tracking-widest select-all">{code}</p>
              </Alert>
              <div>
                <Button type="button" variant="outline" onClick={hideCode}>
                  {SETUP_CODE_HIDE_LABEL}
                </Button>
              </div>
            </div>
          )}
          <Panel title={SETUP_PANEL_TITLE} level={2}>
            <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
              <Field label={SETUP_EMAIL_LABEL}>
                <Input
                  ref={emailRef}
                  type="email"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={email}
                  disabled={isPending}
                  aria-invalid={notice?.field === "email" ? true : undefined}
                  aria-describedby={describedBy("email")}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </Field>
              <Field label={SETUP_TICKET_LABEL} help={SETUP_TICKET_HINT}>
                <Input
                  ref={ticketRef}
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={ticket}
                  disabled={isPending}
                  aria-invalid={notice?.field === "ticket" ? true : undefined}
                  aria-describedby={describedBy("ticket")}
                  onChange={(e) => setTicket(e.target.value)}
                />
              </Field>
              <div>
                <Button type="submit" disabled={isPending}>
                  {SETUP_BUTTON_LABEL}
                </Button>
              </div>
            </form>
          </Panel>
        </div>
        <Panel title={BEFORE_YOU_START_HEADING} level={2}>
          <ol className="m-0 flex list-decimal flex-col gap-2 pl-5 text-sm text-muted-foreground">
            {[...BEFORE_YOU_START_STEPS, SETUP_BEFORE_EXTRA_STEP].map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </Panel>
      </div>
      <ConfirmDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open && !isPending) {
            setDialogOpen(false);
          }
        }}
        title={SETUP_DIALOG_TITLE}
        description={SETUP_DIALOG_DESCRIPTION}
        confirmLabel={SETUP_DIALOG_CONFIRM_LABEL}
        cancelLabel={SETUP_DIALOG_CANCEL_LABEL}
        pending={isPending}
        onConfirm={() => void runIssue()}
      />
    </div>
  );
}
