import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { KeyRound } from "lucide-react";
import { Alert, Button, Checkbox, ConfirmDialog, Field, Input, Panel } from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import { errorCode, looksLikeAddress, TICKET_PATTERN } from "./operator-form.js";
import {
  BEFORE_YOU_START_HEADING,
  BEFORE_YOU_START_STEPS,
  RESET_BEFORE_EXTRA_STEP,
  RESET_PANEL_TITLE,
  RESET_BUTTON_LABEL,
  RESET_DIALOG_CANCEL_LABEL,
  RESET_DIALOG_CONFIRM_LABEL,
  RESET_DIALOG_DESCRIPTION,
  RESET_DIALOG_MARK_NOTE,
  RESET_DIALOG_TITLE,
  RESET_BAD_REQUEST_MESSAGE,
  RESET_DONE_MESSAGE,
  RESET_EMAIL_INVALID_MESSAGE,
  RESET_EMAIL_LABEL,
  RESET_FORBIDDEN_MESSAGE,
  RESET_HEADING,
  RESET_INTRO_MESSAGE,
  RESET_LOST_MESSAGE,
  RESET_MARK_HELP,
  RESET_MARK_LABEL,
  RESET_NOT_FOUND_MESSAGE,
  RESET_OPERATOR_TARGET_MESSAGE,
  RESET_PASSKEY_FAILED_MESSAGE,
  RESET_SELF_MESSAGE,
  RESET_SERVER_ERROR_MESSAGE,
  RESET_TICKET_HINT,
  RESET_TICKET_INVALID_MESSAGE,
  RESET_TICKET_LABEL,
  GENERIC_ERROR_MESSAGE,
} from "./messages.js";
import { assertionBody, isAuthenticateOptions, toRequestOptions } from "./webauthn.js";

const OPTIONS_PATH = "/v1/ops/second-factor/reset/options";
const RESET_PATH = "/v1/ops/second-factor/reset";

type Notice = {
  id: number;
  text: string;
  tone: "success" | "error";
  // The field the message is about, so it can be marked invalid and point at the message.
  field?: "email" | "ticket";
};

export type SecondFactorResetProps = {
  deps: OpsDeps;
};

export function SecondFactorReset({ deps }: SecondFactorResetProps) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(RESET_HEADING);
  useFocusHeading();

  const [email, setEmail] = useState("");
  const [ticket, setTicket] = useState("");
  const [markForSetupCode, setMarkForSetupCode] = useState(false);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);

  const noticeId = useId();
  const markHelpId = useId();
  const noticeRef = useRef<HTMLDivElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const ticketRef = useRef<HTMLInputElement>(null);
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
    ended();
    void navigate("/sign-in");
  };

  const runReset = async () => {
    if (running.current || !sessionClient) {
      return;
    }
    running.current = true;
    // Set once the reset itself has been sent: from then on a lost answer is not "nothing changed".
    let sent = false;
    setIsPending(true);
    setNotice(undefined);
    const address = email.trim();
    const ticketReference = ticket.trim();
    const mark = markForSetupCode;

    try {
      // 1. A challenge made for this operator.
      const optionsRes = await sessionClient.authedPost(OPTIONS_PATH, {});
      if (optionsRes.kind === "ended") {
        endSession();
        return;
      }
      if (optionsRes.kind === "response" && optionsRes.status === 403) {
        setDialogOpen(false);
        say(RESET_FORBIDDEN_MESSAGE, "error");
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

      // 3. The reset. The address leaves the form in the `finally` below, after every outcome.
      sent = true;
      const resetRes = await sessionClient.authedPost(RESET_PATH, {
        email: address,
        ticketReference,
        assertion: assertionBody(credential),
        // Present only when the box is ticked: the server treats an absent field as no mark.
        ...(mark ? { markForSetupCode: true } : {}),
      });
      setDialogOpen(false);

      if (resetRes.kind === "ended") {
        endSession();
        return;
      }
      if (resetRes.kind !== "response") {
        // A lost response: the server may have applied the reset.
        say(RESET_LOST_MESSAGE, "error");
        return;
      }

      const code = errorCode(resetRes.body);
      switch (resetRes.status) {
        case 204:
          setTicket("");
          say(RESET_DONE_MESSAGE, "success");
          return;
        case 404:
          say(RESET_NOT_FOUND_MESSAGE, "error");
          return;
        case 422:
          if (code === "operator_target") {
            say(RESET_OPERATOR_TARGET_MESSAGE, "error");
          } else if (code === "self_reset") {
            say(RESET_SELF_MESSAGE, "error");
          } else {
            say(RESET_SERVER_ERROR_MESSAGE, "error");
          }
          return;
        case 400:
          // The screen checked the ticket first, so a 400 now is most likely the address. It may
          // also be the request body, so the message does not claim the address is empty.
          if (TICKET_PATTERN.test(ticketReference)) {
            say(RESET_BAD_REQUEST_MESSAGE, "error", "email");
          } else {
            say(RESET_TICKET_INVALID_MESSAGE, "error", "ticket");
          }
          return;
        case 403:
          say(
            code === "fresh_required" ? RESET_PASSKEY_FAILED_MESSAGE : RESET_FORBIDDEN_MESSAGE,
            "error",
          );
          return;
        default:
          say(RESET_SERVER_ERROR_MESSAGE, "error");
      }
    } catch {
      setDialogOpen(false);
      say(sent ? RESET_LOST_MESSAGE : RESET_SERVER_ERROR_MESSAGE, "error");
    } finally {
      // The address is cleared after every outcome: an answer, a failed options request, a
      // cancelled or failed passkey prompt, a lost response. The mark option is cleared with it, so it
      // never carries over to the next person. The ticket stays until a success.
      setEmail("");
      setMarkForSetupCode(false);
      running.current = false;
      setIsPending(false);
    }
  };

  const describedBy = (field: "email" | "ticket") =>
    notice?.field === field ? noticeId : undefined;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-muted-foreground">{RESET_INTRO_MESSAGE}</p>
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
        <Panel title={RESET_PANEL_TITLE} level={2}>
          <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-4">
            <Field label={RESET_EMAIL_LABEL}>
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
            <Field label={RESET_TICKET_LABEL} help={RESET_TICKET_HINT}>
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
            <div className="flex flex-col gap-1">
              <Checkbox
                label={RESET_MARK_LABEL}
                checked={markForSetupCode}
                disabled={isPending}
                aria-describedby={markHelpId}
                onChange={(e) => setMarkForSetupCode(e.target.checked)}
              />
              <p id={markHelpId} className="m-0 text-[13px] leading-[18px] text-muted-foreground">
                {RESET_MARK_HELP}
              </p>
            </div>
            <div>
              <Button type="submit" variant="destructive" disabled={isPending}>
                <KeyRound aria-hidden="true" />
                {RESET_BUTTON_LABEL}
              </Button>
            </div>
          </form>
        </Panel>
        <Panel title={BEFORE_YOU_START_HEADING} level={2}>
          <ol className="m-0 flex list-decimal flex-col gap-2 pl-5 text-sm text-muted-foreground">
            {[...BEFORE_YOU_START_STEPS, RESET_BEFORE_EXTRA_STEP].map((step) => (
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
        title={RESET_DIALOG_TITLE}
        description={
          markForSetupCode
            ? `${RESET_DIALOG_DESCRIPTION} ${RESET_DIALOG_MARK_NOTE}`
            : RESET_DIALOG_DESCRIPTION
        }
        confirmLabel={RESET_DIALOG_CONFIRM_LABEL}
        cancelLabel={RESET_DIALOG_CANCEL_LABEL}
        tone="danger"
        pending={isPending}
        onConfirm={() => void runReset()}
      />
    </div>
  );
}
