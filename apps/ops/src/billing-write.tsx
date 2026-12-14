import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Alert, Button, Dialog, Field, Input } from "@community-hub/ui";

import type { OpsDeps } from "./deps.js";
import {
  BAD_REQUEST_MESSAGE,
  BILLING_DIALOG_BACK_LABEL,
  BILLING_DIALOG_CANCEL_LABEL,
  BILLING_DIALOG_PASSKEY_LABEL,
  BILLING_DIALOG_REVIEW_LABEL,
  BILLING_ERROR_MESSAGES,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  GIVING_NO_ACCOUNT_MESSAGE,
  GIVING_WORDING_INVALID_MESSAGE,
  LOST_ANSWER_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { errorProp } from "./notice.js";
import { errorCode, TICKET_PATTERN } from "./operator-form.js";
import { runPasskeyStep } from "./passkey-step.js";
import type { SessionClient } from "./session.js";

export const BILLING_OPTIONS_PATH = "/v1/ops/billing/options";

export type BillingWriteResult =
  { kind: "ok"; body: unknown } | { kind: "ended" } | { kind: "error"; message: string };

// The words for an answer that is not a success. The answer word wins; the status is only the
// fallback for an answer that has none.
export function billingErrorMessage(status: number, body: unknown): string {
  const code = errorCode(body);
  if (code === "wording_invalid") {
    return GIVING_WORDING_INVALID_MESSAGE;
  }
  if (code === "no_account") {
    return GIVING_NO_ACCOUNT_MESSAGE;
  }
  if (code !== undefined && Object.hasOwn(BILLING_ERROR_MESSAGES, code)) {
    return BILLING_ERROR_MESSAGES[code]!;
  }
  if (status === 403) {
    return code === "fresh_required" ? PASSKEY_FAILED_MESSAGE : FORBIDDEN_MESSAGE;
  }
  if (status === 400) {
    return BAD_REQUEST_MESSAGE;
  }
  if (status === 503) {
    return UNAVAILABLE_MESSAGE;
  }
  return GENERIC_ERROR_MESSAGE;
}

// One ops write: a challenge made for this operator, the operator's own passkey, then the write
// with the assertion in its body. The ticket is in `fields`.
export async function runBillingWrite(
  sessionClient: SessionClient,
  deps: Pick<OpsDeps, "credentials">,
  path: string,
  fields: Record<string, unknown>,
  optionsPath: string = BILLING_OPTIONS_PATH,
): Promise<BillingWriteResult> {
  const step = await runPasskeyStep(sessionClient, deps, optionsPath);
  if (step.kind === "ended") {
    return { kind: "ended" };
  }
  if (step.kind === "forbidden") {
    return { kind: "error", message: FORBIDDEN_MESSAGE };
  }
  if (step.kind === "passkey") {
    return { kind: "error", message: PASSKEY_FAILED_MESSAGE };
  }
  if (step.kind !== "ok") {
    return { kind: "error", message: GENERIC_ERROR_MESSAGE };
  }
  const res = await sessionClient.authedPost(path, { ...fields, assertion: step.assertion });
  if (res.kind === "ended") {
    return { kind: "ended" };
  }
  if (res.kind !== "response") {
    // The write may have happened.
    return { kind: "error", message: LOST_ANSWER_MESSAGE };
  }
  if (res.status === 200) {
    return { kind: "ok", body: res.body };
  }
  return { kind: "error", message: billingErrorMessage(res.status, res.body) };
}

type Writer = {
  pending: boolean;
  // Runs one write at a time; a second call while one runs does nothing.
  write: (
    path: string,
    fields: Record<string, unknown>,
    optionsPath?: string,
  ) => Promise<BillingWriteResult | undefined>;
};

export function useBillingWriter(sessionClient: SessionClient | undefined, deps: OpsDeps): Writer {
  const [pending, setPending] = useState(false);
  const running = useRef(false);

  const write: Writer["write"] = async (path, fields, optionsPath) => {
    if (running.current || !sessionClient) {
      return undefined;
    }
    running.current = true;
    setPending(true);
    try {
      return await runBillingWrite(sessionClient, deps, path, fields, optionsPath);
    } catch {
      return { kind: "error", message: GENERIC_ERROR_MESSAGE };
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  return { pending, write };
}

// Puts focus back where it was, once the dialog has gone.
export function restoreFocus(element: Element | null): void {
  setTimeout(() => {
    if (element instanceof HTMLElement && element.isConnected) {
      element.focus();
    }
  }, 0);
}

export type BillingDialogProps = {
  title: string;
  description: string;
  // The title of the second step, when there is one.
  reviewTitle?: string;
  pending: boolean;
  // The fields of the first step, above the ticket. The caller holds their state.
  children?: ReactNode;
  // Returns the words for a refused value, or nothing when the fields are fine.
  validate?: () => string | undefined;
  // When given, the dialog has a second step that shows this before the passkey step.
  review?: () => ReactNode;
  onConfirm: (ticketReference: string) => void;
  onCancel: () => void;
};

// The dialog every billing write goes through: its fields, a ticket, then (for an amount) a second
// step that repeats the amount in words, then the passkey step. Mount it only while it is open, so
// every opening starts empty.
export function BillingDialog({
  title,
  description,
  reviewTitle,
  pending,
  children,
  validate,
  review,
  onConfirm,
  onCancel,
}: BillingDialogProps) {
  const formId = useId();
  const [ticket, setTicket] = useState("");
  const [stage, setStage] = useState<"form" | "review">("form");
  const [ticketError, setTicketError] = useState<string | undefined>(undefined);
  const [fieldsError, setFieldsError] = useState<string | undefined>(undefined);
  const ticketRef = useRef<HTMLInputElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const [errorCount, setErrorCount] = useState(0);

  // Focus goes to the message about a refused value, or to the ticket field.
  useEffect(() => {
    if (errorCount === 0) {
      return;
    }
    if (fieldsError !== undefined) {
      errorRef.current?.focus();
    } else if (ticketError !== undefined) {
      ticketRef.current?.focus();
    }
  }, [errorCount, fieldsError, ticketError]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (pending) {
      return;
    }
    if (stage === "review") {
      onConfirm(ticket.trim());
      return;
    }
    const refused = validate?.();
    const badTicket = !TICKET_PATTERN.test(ticket.trim());
    setFieldsError(refused);
    setTicketError(badTicket ? TICKET_INVALID_MESSAGE : undefined);
    if (refused !== undefined || badTicket) {
      setErrorCount((count) => count + 1);
      return;
    }
    if (review) {
      setStage("review");
      return;
    }
    onConfirm(ticket.trim());
  };

  const reviewing = stage === "review" && review !== undefined;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) {
          onCancel();
        }
      }}
      title={reviewing && reviewTitle !== undefined ? reviewTitle : title}
      description={description}
      finalFocus={false}
      footer={
        <>
          {reviewing ? (
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => setStage("form")}
            >
              {BILLING_DIALOG_BACK_LABEL}
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={pending} onClick={onCancel}>
              {BILLING_DIALOG_CANCEL_LABEL}
            </Button>
          )}
          <Button type="submit" form={formId} disabled={pending}>
            {review !== undefined && !reviewing
              ? BILLING_DIALOG_REVIEW_LABEL
              : BILLING_DIALOG_PASSKEY_LABEL}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={submit} className="grid gap-4">
        {reviewing ? (
          review()
        ) : (
          <>
            {fieldsError !== undefined && (
              <Alert
                key={errorCount}
                ref={errorRef}
                tabIndex={-1}
                role="alert"
                variant="destructive"
                className="outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                {fieldsError}
              </Alert>
            )}
            {children}
            <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(ticketError)}>
              <Input
                ref={ticketRef}
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={ticket}
                disabled={pending}
                onChange={(e) => setTicket(e.target.value)}
              />
            </Field>
          </>
        )}
      </form>
    </Dialog>
  );
}
