import { Alert, Button, ConfirmDialog, Field, Input, Panel, Skeleton } from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { postNoStore } from "./api";
import { directoryOrigins, readAccessToken } from "./directory";
import { useHeadingFocus } from "./fresh-check";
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
      if (!outcome.ok) {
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

      <Panel title="Sign-in email" level={2}>
        <p className="text-sm text-foreground">
          <span className="text-muted-foreground">Current email: </span>
          {email}
        </p>
      </Panel>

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
