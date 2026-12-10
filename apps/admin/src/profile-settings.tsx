import { Alert, Button, ConfirmDialog, Field, Input, Panel, Skeleton } from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { postNoStore } from "./api";
import { directoryOrigins, readAccessToken } from "./directory";
import { FreshCheck, useFreshCheckCalls, useHeadingFocus } from "./fresh-check";
import { ScreenTitle } from "./screen-title";
import { useAccountProfile } from "./shell-layout";
import { signOutEverywhere } from "./sign-out";

const TEXT = {
  title: "Profile Settings",
  loadError: "Could not load. Try again.",
  nameHelp: "Your name is the same in every organisation you belong to.",
  nameEmpty: "Enter your name",
  nameTooLong: "Name must be 255 characters or fewer",
  nameInvalid: "Enter a valid name",
  nameSaved: "Saved.",
  saveFailed: "Something went wrong. Try again.",
  endAllBody: "Ends your sessions on every phone, tablet and computer, including this one.",
  endAllButton: "Sign out of all devices",
  endAllDialogTitle: "Sign out of all devices?",
  endAllDialogDescription: "You'll need to sign in again here too.",
  endAllConfirm: "Sign out everywhere",
  endAllCancel: "Cancel",
  endAllFailed: "We couldn't sign you out everywhere. Try again.",
  securityLink: "Manage your second factors on the Security screen",
} as const;

const EMAIL_TEXT = {
  current: "Current email: ",
  change: "Change email",
  newLabel: "New email",
  invalid: "Enter a valid email address",
  send: "Send code",
  sending: "Sending…",
  sent: "We've sent a code to the new address. It expires in 10 minutes.",
  codeLabel: "Code",
  codeMissing: "Enter the 8-digit code",
  codeWrong: "That code didn't work. Check it, or send a new one.",
  confirm: "Confirm email",
  confirming: "Confirming…",
  cancel: "Cancel",
  unavailable: "That address can't be used for your account.",
  freshAgain: "We couldn't confirm it's you. Try again.",
  freshReason: "Do this before you change your sign-in email.",
  recovery:
    "Set up your authenticator app or passkey on the Security screen before changing your email.",
  operator: "Your email is also your ops console sign-in, so it can't be changed here.",
  failed: "Something went wrong. Try again.",
  done: (address: string) =>
    `Your sign-in email is now ${address}. We're telling your old address, and we've signed you out on your other devices.`,
} as const;

const CODE_DIGITS = 8;

type Phase = "unavailable" | "signed_out" | "loading" | "error" | "ready";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readProfile(body: unknown): { name: string | null; email: string } | undefined {
  if (!isRecord(body) || typeof body.email !== "string") {
    return undefined;
  }
  if (body.name !== null && typeof body.name !== "string") {
    return undefined;
  }
  return { name: body.name, email: body.email };
}

function readUpdatedName(body: unknown): string | undefined {
  if (!isRecord(body) || typeof body.name !== "string") {
    return undefined;
  }
  return body.name;
}

function readErrorCode(body: unknown): string | undefined {
  if (!isRecord(body) || typeof body.error !== "string") {
    return undefined;
  }
  return body.error;
}

function validateName(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const codePointCount = [...trimmed].length;
  if (codePointCount === 0) {
    return { ok: false, error: TEXT.nameEmpty };
  }
  if (codePointCount > 255) {
    return { ok: false, error: TEXT.nameTooLong };
  }
  if (/\p{Cc}/u.test(trimmed)) {
    return { ok: false, error: TEXT.nameInvalid };
  }
  return { ok: true, value: trimmed };
}

function readConfirmedEmail(body: unknown): string | undefined {
  if (!isRecord(body) || typeof body.email !== "string" || body.email.length === 0) {
    return undefined;
  }
  return body.email;
}

async function readCode(response: Response): Promise<string | undefined> {
  try {
    return readErrorCode(await response.json());
  } catch {
    return undefined;
  }
}

// A quick check so a typo never spends the fresh second factor; the service checks it again.
function looksLikeEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function digitsOf(value: string): string {
  return value.replace(/\D/g, "").slice(0, CODE_DIGITS);
}

type EmailStep = "idle" | "new" | "fresh" | "code";

function EmailFreshCheck({ onPassed, onCancel }: { onPassed: () => void; onCancel: () => void }) {
  const calls = useFreshCheckCalls();
  return (
    <FreshCheck
      level={3}
      reason={EMAIL_TEXT.freshReason}
      loading={calls.loading}
      hasApp={calls.hasApp}
      passkeyUsable={calls.passkeyUsable}
      onCode={async (code) => {
        const outcome = await calls.onCode(code);
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onPasskey={async () => {
        const outcome = await calls.onPasskey();
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onCancel={onCancel}
    />
  );
}

// The sign-in email panel: the current address and the two steps that change it. Step 1 sends a code
// to the new address (after a fresh second factor); step 2 confirms the code. Nothing typed here is
// kept anywhere but in this component's state.
function EmailPanel({
  email,
  onChanged,
  onSignedOut,
}: {
  email: string;
  onChanged: (address: string) => void;
  onSignedOut: () => void;
}) {
  const [step, setStep] = useState<EmailStep>("idle");
  const [newEmail, setNewEmail] = useState("");
  const [code, setCode] = useState("");
  const [emailError, setEmailError] = useState<string | undefined>(undefined);
  const [codeError, setCodeError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<string | undefined>(undefined);
  const [done, setDone] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const returnFocus = useRef<"button" | "status" | null>(null);
  const changeRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLDivElement>(null);
  const newEmailRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (step === "idle") {
      const target = returnFocus.current;
      returnFocus.current = null;
      if (target === "button") {
        changeRef.current?.focus();
      } else if (target === "status") {
        statusRef.current?.focus();
      }
    } else if (step === "new") {
      newEmailRef.current?.focus();
    } else if (step === "code") {
      codeRef.current?.focus();
    }
  }, [step]);

  function clearMessages(): void {
    setEmailError(undefined);
    setCodeError(undefined);
    setMessage(undefined);
  }

  function begin(): void {
    clearMessages();
    setDone(undefined);
    setNewEmail("");
    setCode("");
    setStep("new");
  }

  function leaveSignedOut(): void {
    onSignedOut();
  }

  async function start(address: string, retried: boolean): Promise<void> {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    clearMessages();
    try {
      const response = await postNoStore("/v1/account/email/start", { newEmail: address });
      if (!mountedRef.current) {
        return;
      }
      if (response === "unavailable") {
        setMessage(EMAIL_TEXT.failed);
        setStep("new");
        return;
      }
      if (response.status === 202) {
        setCode("");
        setStep("code");
        return;
      }
      if (response.status === 401) {
        leaveSignedOut();
        return;
      }
      const errorCode = await readCode(response);
      if (!mountedRef.current) {
        return;
      }
      if (response.status === 400 && errorCode === "email_invalid") {
        setEmailError(EMAIL_TEXT.invalid);
        setStep("new");
      } else if (response.status === 403 && errorCode === "fresh_required") {
        if (retried) {
          setMessage(EMAIL_TEXT.freshAgain);
          setStep("new");
        } else {
          setStep("fresh");
        }
      } else if (response.status === 403 && errorCode === "recovery_session") {
        setMessage(EMAIL_TEXT.recovery);
        setStep("new");
      } else if (response.status === 409 && errorCode === "operator_account") {
        setMessage(EMAIL_TEXT.operator);
        setStep("new");
      } else {
        setMessage(EMAIL_TEXT.failed);
        setStep("new");
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  function submitNew(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (busyRef.current) {
      return;
    }
    clearMessages();
    const address = newEmail.trim();
    if (!looksLikeEmail(address)) {
      setEmailError(EMAIL_TEXT.invalid);
      return;
    }
    setNewEmail(address);
    void start(address, false);
  }

  async function confirm(): Promise<void> {
    if (busyRef.current) {
      return;
    }
    clearMessages();
    if (code.length !== CODE_DIGITS) {
      setCodeError(EMAIL_TEXT.codeMissing);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const response = await postNoStore("/v1/account/email/confirm", { code });
      if (!mountedRef.current) {
        return;
      }
      if (response === "unavailable") {
        setMessage(EMAIL_TEXT.failed);
        return;
      }
      if (response.status === 401) {
        leaveSignedOut();
        return;
      }
      if (response.status === 200) {
        let confirmed: string | undefined;
        try {
          confirmed = readConfirmedEmail(await response.json());
        } catch {
          confirmed = undefined;
        }
        if (!mountedRef.current) {
          return;
        }
        if (confirmed === undefined) {
          setMessage(EMAIL_TEXT.failed);
          return;
        }
        returnFocus.current = "status";
        setDone(EMAIL_TEXT.done(confirmed));
        setNewEmail("");
        setCode("");
        setStep("idle");
        onChanged(confirmed);
        return;
      }
      const errorCode = await readCode(response);
      if (!mountedRef.current) {
        return;
      }
      if (response.status === 400 && errorCode === "code_invalid") {
        setCodeError(EMAIL_TEXT.codeWrong);
      } else if (response.status === 409 && errorCode === "email_unavailable") {
        // The code is spent: the person picks another address and starts again.
        setCode("");
        setMessage(EMAIL_TEXT.unavailable);
        setStep("new");
      } else {
        setMessage(EMAIL_TEXT.failed);
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }

  function submitCode(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void confirm();
  }

  async function cancel(): Promise<void> {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const response = await postNoStore("/v1/account/email/cancel", {});
      if (!mountedRef.current) {
        return;
      }
      if (response !== "unavailable" && response.status === 401) {
        leaveSignedOut();
        return;
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
    clearMessages();
    setNewEmail("");
    setCode("");
    returnFocus.current = "button";
    setStep("idle");
  }

  function cancelFresh(): void {
    clearMessages();
    setStep("new");
  }

  const failure =
    message !== undefined ? (
      <Alert variant="destructive" live="assertive">
        {message}
      </Alert>
    ) : null;

  return (
    <Panel title="Sign-in email" level={2}>
      {done !== undefined ? (
        <Alert ref={statusRef} tabIndex={-1} live="polite">
          {done}
        </Alert>
      ) : null}
      <p className="text-sm text-foreground">
        <span className="text-muted-foreground">{EMAIL_TEXT.current}</span>
        {email}
      </p>

      {step === "idle" ? (
        <div>
          <Button ref={changeRef} type="button" variant="outline" onClick={begin}>
            {EMAIL_TEXT.change}
          </Button>
        </div>
      ) : null}

      {step === "new" ? (
        <>
          {failure}
          <form className="grid gap-4" onSubmit={submitNew} noValidate>
            <Field
              label={EMAIL_TEXT.newLabel}
              {...(emailError !== undefined ? { error: emailError } : {})}
            >
              <Input
                ref={newEmailRef}
                type="email"
                autoComplete="email"
                value={newEmail}
                onChange={(event) => {
                  setNewEmail(event.target.value);
                  if (emailError !== undefined) {
                    setEmailError(undefined);
                  }
                }}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy} focusableWhenDisabled>
                {busy ? EMAIL_TEXT.sending : EMAIL_TEXT.send}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                focusableWhenDisabled
                onClick={() => {
                  void cancel();
                }}
              >
                {EMAIL_TEXT.cancel}
              </Button>
            </div>
          </form>
        </>
      ) : null}

      {step === "fresh" ? (
        <EmailFreshCheck
          onPassed={() => {
            void start(newEmail.trim(), true);
          }}
          onCancel={cancelFresh}
        />
      ) : null}

      {step === "code" ? (
        <>
          {failure}
          <form className="grid gap-4" onSubmit={submitCode} noValidate>
            <Field
              label={EMAIL_TEXT.codeLabel}
              help={EMAIL_TEXT.sent}
              {...(codeError !== undefined ? { error: codeError } : {})}
            >
              <Input
                ref={codeRef}
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(event) => {
                  setCode(digitsOf(event.target.value));
                  if (codeError !== undefined) {
                    setCodeError(undefined);
                  }
                }}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button type="submit" disabled={busy} focusableWhenDisabled>
                {busy ? EMAIL_TEXT.confirming : EMAIL_TEXT.confirm}
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                focusableWhenDisabled
                onClick={() => {
                  void cancel();
                }}
              >
                {EMAIL_TEXT.cancel}
              </Button>
            </div>
          </form>
        </>
      ) : null}
    </Panel>
  );
}

export function ProfileSettingsPage() {
  const headingRef = useHeadingFocus();
  const { refresh: refreshHeader } = useAccountProfile();

  const [phase, setPhase] = useState<Phase>(() => {
    if (directoryOrigins() === undefined) {
      return "unavailable";
    }
    if (readAccessToken() === null) {
      return "signed_out";
    }
    return "loading";
  });
  const [email, setEmail] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [nameFieldError, setNameFieldError] = useState<string | undefined>(undefined);
  const [nameSubmitError, setNameSubmitError] = useState<string | undefined>(undefined);
  const [savingName, setSavingName] = useState(false);
  const [savedCount, setSavedCount] = useState(0);

  const [endAllOpen, setEndAllOpen] = useState(false);
  const [endAllPending, setEndAllPending] = useState(false);
  const [endAllError, setEndAllError] = useState<string | undefined>(undefined);

  const loadGeneration = useRef(0);
  const savingRef = useRef(false);
  const endAllPendingRef = useRef(false);
  const mountedRef = useRef(true);
  const savedStatusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadProfile = useCallback(async () => {
    if (directoryOrigins() === undefined) {
      setPhase("unavailable");
      return;
    }
    if (readAccessToken() === null) {
      setPhase("signed_out");
      return;
    }
    const mine = ++loadGeneration.current;
    setPhase("loading");
    const response = await postNoStore("/v1/account/profile/read", {});
    if (!mountedRef.current || loadGeneration.current !== mine) {
      return;
    }
    if (response === "unavailable") {
      setPhase("error");
      return;
    }
    if (response.status === 401) {
      setPhase("signed_out");
      return;
    }
    if (response.status !== 200) {
      setPhase("error");
      return;
    }
    try {
      const parsed = readProfile(await response.json());
      if (!mountedRef.current || loadGeneration.current !== mine) {
        return;
      }
      if (parsed === undefined) {
        setPhase("error");
        return;
      }
      setEmail(parsed.email);
      setNameInput(parsed.name ?? "");
      setNameFieldError(undefined);
      setNameSubmitError(undefined);
      setSavedCount(0);
      setPhase("ready");
    } catch {
      if (mountedRef.current && loadGeneration.current === mine) {
        setPhase("error");
      }
    }
  }, []);

  useEffect(() => {
    void loadProfile();
    return () => {
      loadGeneration.current += 1;
    };
  }, [loadProfile]);

  useEffect(() => {
    if (savedCount > 0) {
      savedStatusRef.current?.focus();
    }
  }, [savedCount]);

  async function handleSaveName(): Promise<void> {
    if (savingRef.current) {
      return;
    }
    setNameFieldError(undefined);
    setNameSubmitError(undefined);
    setSavedCount(0);

    const validated = validateName(nameInput);
    if (!validated.ok) {
      setNameFieldError(validated.error);
      return;
    }

    savingRef.current = true;
    setSavingName(true);
    try {
      const response = await postNoStore("/v1/account/profile/update", { name: validated.value });
      if (!mountedRef.current) {
        return;
      }
      if (response === "unavailable") {
        setNameSubmitError(TEXT.saveFailed);
        return;
      }
      if (response.status === 401) {
        setPhase("signed_out");
        return;
      }
      if (response.status === 400) {
        let code: string | undefined;
        try {
          code = readErrorCode(await response.json());
        } catch {
          code = undefined;
        }
        if (!mountedRef.current) {
          return;
        }
        if (code === "name_invalid") {
          setNameFieldError(TEXT.nameInvalid);
          return;
        }
        setNameSubmitError(TEXT.saveFailed);
        return;
      }
      if (response.status !== 200) {
        setNameSubmitError(TEXT.saveFailed);
        return;
      }
      try {
        const updated = readUpdatedName(await response.json());
        if (!mountedRef.current) {
          return;
        }
        if (updated === undefined) {
          setNameSubmitError(TEXT.saveFailed);
          return;
        }
        setNameInput(updated);
        setSavedCount((count) => count + 1);
        refreshHeader();
      } catch {
        if (mountedRef.current) {
          setNameSubmitError(TEXT.saveFailed);
        }
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) {
        setSavingName(false);
      }
    }
  }

  async function handleEndAll(): Promise<void> {
    if (endAllPendingRef.current) {
      return;
    }
    endAllPendingRef.current = true;
    setEndAllPending(true);
    setEndAllError(undefined);
    try {
      const outcome = await signOutEverywhere();
      if (!mountedRef.current) {
        return;
      }
      if (!outcome.ok && outcome.reason !== "expired") {
        // An expired session is already on its way to the sign-in notice.
        setEndAllError(TEXT.endAllFailed);
      }
    } finally {
      endAllPendingRef.current = false;
      if (mountedRef.current) {
        setEndAllPending(false);
      }
    }
  }

  function submitName(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void handleSaveName();
  }

  const heading = <ScreenTitle ref={headingRef}>{TEXT.title}</ScreenTitle>;

  if (phase === "unavailable") {
    return (
      <div className="flex flex-col gap-6 max-w-2xl">
        {heading}
        <p>Directory unavailable</p>
      </div>
    );
  }

  if (phase === "signed_out") {
    return (
      <div className="flex flex-col gap-6 max-w-2xl">
        {heading}
        <p>Sign in required</p>
        <Link to="/sign-in" className="text-primary-ink underline underline-offset-4">
          Sign in
        </Link>
      </div>
    );
  }

  if (phase === "loading") {
    return (
      <div className="flex flex-col gap-6 max-w-2xl">
        {heading}
        <Panel>
          <Skeleton />
          <span className="sr-only">Loading profile…</span>
        </Panel>
      </div>
    );
  }

  if (phase === "error") {
    return (
      <div className="flex flex-col gap-6 max-w-2xl">
        {heading}
        <Panel>
          <Alert variant="destructive" live="assertive">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{TEXT.loadError}</span>
              <Button
                type="button"
                onClick={() => {
                  void loadProfile();
                }}
              >
                Retry
              </Button>
            </div>
          </Alert>
        </Panel>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6 max-w-2xl">
      {heading}

      <Panel title="Your name" level={2}>
        {savedCount > 0 ? (
          <Alert ref={savedStatusRef} tabIndex={-1} live="polite">
            {TEXT.nameSaved}
          </Alert>
        ) : null}
        {nameSubmitError !== undefined ? (
          <Alert variant="destructive" live="assertive">
            {nameSubmitError}
          </Alert>
        ) : null}
        <form className="grid gap-4" onSubmit={submitName}>
          <Field
            label="Name"
            help={TEXT.nameHelp}
            {...(nameFieldError !== undefined ? { error: nameFieldError } : {})}
          >
            <Input
              value={nameInput}
              onChange={(event) => {
                setNameInput(event.target.value);
                if (nameFieldError !== undefined) {
                  setNameFieldError(undefined);
                }
              }}
            />
          </Field>
          <div>
            <Button type="submit" disabled={savingName} focusableWhenDisabled>
              {savingName ? "Saving…" : "Save"}
            </Button>
          </div>
        </form>
      </Panel>

      <EmailPanel
        email={email}
        onChanged={(address) => {
          setEmail(address);
          refreshHeader();
        }}
        onSignedOut={() => {
          setPhase("signed_out");
        }}
      />

      <Panel title="Sign out of all devices" level={2}>
        <p className="text-sm text-foreground">{TEXT.endAllBody}</p>
        <div>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setEndAllError(undefined);
              setEndAllOpen(true);
            }}
          >
            {TEXT.endAllButton}
          </Button>
        </div>
      </Panel>

      <p className="text-sm">
        <Link to="/settings/security" className="text-primary-ink underline underline-offset-4">
          {TEXT.securityLink}
        </Link>
      </p>

      <ConfirmDialog
        open={endAllOpen}
        onOpenChange={(next) => {
          if (!next && !endAllPending) {
            setEndAllOpen(false);
            setEndAllError(undefined);
          }
        }}
        title={TEXT.endAllDialogTitle}
        description={TEXT.endAllDialogDescription}
        confirmLabel={TEXT.endAllConfirm}
        cancelLabel={TEXT.endAllCancel}
        tone="danger"
        pending={endAllPending}
        {...(endAllError !== undefined ? { error: endAllError } : {})}
        onConfirm={() => {
          void handleEndAll();
        }}
      />
    </div>
  );
}
