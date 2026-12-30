import { Alert, Button, ConfirmDialog, Panel, StatusBadge } from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { post } from "./api";
import { FreshCheck, useFreshCheckCalls } from "./fresh-check";
import { useWritesOff } from "./writes-off";

// Contact Details: the "Parish Hub app" line for a contact whose account signed in to the app. The
// service answers only for an organisation owner or admin, and only for an account with a
// `mobile_app` membership and no role, so the line and its buttons are simply absent for anyone the
// routes would refuse. The page decides nothing about who may block or reset.

export const APP_LINE_TEXT = {
  title: "Parish Hub app",
  signedIn: "Signed in to the app",
  blocked: "Blocked from the app",
  block: "Block from the app",
  unblock: "Unblock",
  cancel: "Cancel",
  blockTitle: "Block this person from the app?",
  blockBody:
    "They will be signed out of the Parish Hub app and cannot sign in again until you unblock them.",
  blockBodyOrg: " The block covers every community in this organisation.",
  unblockTitle: "Unblock this person?",
  unblockBody: "They can sign in to the Parish Hub app again.",
  blocked_done: "Blocked from the app.",
  unblocked_done: "Unblocked. They can sign in to the app again.",
  cannot: "You can't change this person's access to the app.",
  network: "Couldn't save. Check your connection and try again.",
  server: "Something went wrong. Try again in a minute.",
  passkeySetUp: "App passkey: set up",
  passkeyNotSetUp: "App passkey: not set up",
  reset: "Reset app passkey",
  resetReason: "Do this before you reset this person's app passkey.",
  resetTitle: "Reset this person's app passkey?",
  resetBody:
    "They will be signed out of the Parish Hub app. They sign in again with an email code and set up a new passkey. Only do this after you have made sure who is asking.",
  reset_done: "App passkey reset. They have been signed out of the app.",
  recovery:
    "You signed in with a backup code. Sign in again with your app or passkey to reset an app passkey.",
} as const;

// `passkey` is absent from an older service's answer, and the panel then says nothing about it.
type AppState = { userId: string; state: "signed_in" | "blocked"; passkey?: boolean };

function parseApp(value: unknown): AppState | null {
  if (typeof value !== "object" || value === null || !("app" in value)) {
    return null;
  }
  const app = (value as { app: unknown }).app;
  if (typeof app !== "object" || app === null) {
    return null;
  }
  const { userId, state, passkey } = app as {
    userId?: unknown;
    state?: unknown;
    passkey?: unknown;
  };
  if (typeof userId !== "string" || (state !== "signed_in" && state !== "blocked")) {
    return null;
  }
  return { userId, state, ...(typeof passkey === "boolean" ? { passkey } : {}) };
}

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    const code = (body as { error?: unknown } | null)?.error;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
}

function ResetCheck({ onPassed, onCancel }: { onPassed: () => void; onCancel: () => void }) {
  const calls = useFreshCheckCalls();
  return (
    <FreshCheck
      level={3}
      reason={APP_LINE_TEXT.resetReason}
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

export function ParishHubAppLine({
  slug,
  personId,
  allowed,
  canWrite,
  communityCount,
}: {
  slug: string;
  personId: string;
  // The caller is an organisation owner or admin. Anyone else sends no request at all.
  allowed: boolean;
  // False while a write would be refused (suspended, read-only or billing still loading). Blocking
  // is let through then, so Block stays; Unblock and the passkey reset do not.
  canWrite: boolean;
  communityCount: number;
}) {
  const { refused } = useWritesOff();
  const [app, setApp] = useState<AppState | null>(null);
  const [asking, setAsking] = useState<"block" | "unblock" | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<{ kind: "done" | "error"; text: string } | null>(null);
  const generation = useRef(0);
  // "Reset app passkey": the fresh check, then the question.
  const [resetStage, setResetStage] = useState<"check" | "confirm" | null>(null);
  const resetButton = useRef<HTMLButtonElement>(null);
  const passkeyLine = useRef<HTMLParagraphElement>(null);
  // Where the focus goes once the check or the question has gone: the check is removed from the
  // page, so the dialog has nothing to give the focus back to.
  const [focusNext, setFocusNext] = useState<"button" | "line" | null>(null);

  useEffect(() => {
    if (focusNext === null) {
      return undefined;
    }
    // After the dialog has done its own focus handling.
    const timer = setTimeout(() => {
      (focusNext === "button" ? resetButton : passkeyLine).current?.focus();
      setFocusNext(null);
    }, 0);
    return () => clearTimeout(timer);
  }, [focusNext]);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    const response = await post("/v1/access/members/app-status", {
      communitySlug: slug,
      personId,
    });
    if (mine !== generation.current) {
      return;
    }
    if (response === "unavailable" || response.status !== 200) {
      setApp(null);
      return;
    }
    try {
      const parsed = parseApp(await response.json());
      if (mine === generation.current) {
        setApp(parsed);
      }
    } catch {
      if (mine === generation.current) {
        setApp(null);
      }
    }
  }, [slug, personId]);

  useEffect(() => {
    setApp(null);
    setMessage(null);
    setResetStage(null);
    if (!allowed) {
      return undefined;
    }
    void load();
    return () => {
      generation.current += 1;
    };
  }, [allowed, load]);

  async function send(kind: "block" | "unblock", userId: string): Promise<void> {
    setPending(true);
    setError(undefined);
    const response = await post(
      `/v1/access/members/${kind === "block" ? "deactivate" : "reactivate"}`,
      { communitySlug: slug, userId, fromApp: true },
    );
    setPending(false);
    if (response === "unavailable") {
      setError(APP_LINE_TEXT.network);
      return;
    }
    if (response.status === 200) {
      setAsking(null);
      setMessage({
        kind: "done",
        text: kind === "block" ? APP_LINE_TEXT.blocked_done : APP_LINE_TEXT.unblocked_done,
      });
      await load();
      return;
    }
    const words = refused(response);
    if (words !== null) {
      setAsking(null);
      setMessage({ kind: "error", text: words });
      return;
    }
    if (response.status === 403 || response.status === 404 || response.status === 422) {
      setAsking(null);
      setMessage({ kind: "error", text: APP_LINE_TEXT.cannot });
      await load();
      return;
    }
    setError(APP_LINE_TEXT.server);
  }

  function closeReset(focus: "button" | "line"): void {
    setResetStage(null);
    setFocusNext(focus);
  }

  async function reset(userId: string): Promise<void> {
    setPending(true);
    setError(undefined);
    const response = await post("/v1/access/members/app-passkey/reset", {
      communitySlug: slug,
      userId,
    });
    if (response === "unavailable") {
      setPending(false);
      setError(APP_LINE_TEXT.network);
      return;
    }
    if (response.status === 204) {
      setMessage({ kind: "done", text: APP_LINE_TEXT.reset_done });
      await load();
      setPending(false);
      closeReset("line");
      return;
    }
    const code = response.status === 403 ? await errorCode(response) : undefined;
    setPending(false);
    if (code === "fresh_required") {
      // The check ran out, or was spent by an attempt that failed: confirm again.
      setResetStage("check");
      return;
    }
    const words = refused(response);
    if (words !== null) {
      setMessage({ kind: "error", text: words });
      closeReset("button");
      return;
    }
    // 200 is the answer for a person who is no app member any more.
    if ([200, 403, 404, 422].includes(response.status)) {
      setMessage({
        kind: "error",
        text: code === "recovery_session" ? APP_LINE_TEXT.recovery : APP_LINE_TEXT.cannot,
      });
      await load();
      closeReset("button");
      return;
    }
    setError(APP_LINE_TEXT.server);
  }

  if (!allowed || app === null) {
    return null;
  }

  const blocked = app.state === "blocked";
  return (
    <Panel title={APP_LINE_TEXT.title} level={2}>
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge tone={blocked ? "neutral" : "success"}>
          {blocked ? APP_LINE_TEXT.blocked : APP_LINE_TEXT.signedIn}
        </StatusBadge>
        {canWrite || !blocked ? (
          <Button
            type="button"
            variant={blocked ? "outline" : "destructive"}
            onClick={() => {
              setError(undefined);
              setMessage(null);
              setAsking(blocked ? "unblock" : "block");
            }}
          >
            {blocked ? APP_LINE_TEXT.unblock : APP_LINE_TEXT.block}
          </Button>
        ) : null}
      </div>
      {app.passkey === undefined ? null : (
        <div className="flex flex-wrap items-center gap-3">
          <p ref={passkeyLine} tabIndex={-1} className="m-0 text-sm text-foreground">
            {app.passkey ? APP_LINE_TEXT.passkeySetUp : APP_LINE_TEXT.passkeyNotSetUp}
          </p>
          {app.passkey && canWrite ? (
            <Button
              ref={resetButton}
              type="button"
              variant="outline"
              disabled={resetStage === "check"}
              onClick={() => {
                setError(undefined);
                setMessage(null);
                setResetStage("check");
              }}
            >
              {APP_LINE_TEXT.reset}
            </Button>
          ) : null}
        </div>
      )}
      {resetStage === "check" && canWrite ? (
        <ResetCheck
          onPassed={() => {
            setError(undefined);
            setResetStage("confirm");
          }}
          onCancel={() => closeReset("button")}
        />
      ) : null}
      {message?.kind === "error" ? (
        <Alert variant="destructive" live="polite">
          <span>{message.text}</span>
        </Alert>
      ) : null}
      {/* The new state shows in the badge; this says it aloud for a screen reader. */}
      <p className="sr-only" role="status">
        {message?.kind === "done" ? message.text : ""}
      </p>
      <ConfirmDialog
        open={asking !== null}
        onOpenChange={(next) => {
          if (!next && !pending) {
            setAsking(null);
          }
        }}
        title={asking === "unblock" ? APP_LINE_TEXT.unblockTitle : APP_LINE_TEXT.blockTitle}
        description={
          asking === "unblock"
            ? APP_LINE_TEXT.unblockBody
            : `${APP_LINE_TEXT.blockBody}${communityCount > 1 ? APP_LINE_TEXT.blockBodyOrg : ""}`
        }
        confirmLabel={asking === "unblock" ? APP_LINE_TEXT.unblock : APP_LINE_TEXT.block}
        cancelLabel={APP_LINE_TEXT.cancel}
        tone={asking === "unblock" ? "default" : "danger"}
        pending={pending}
        {...(error === undefined ? {} : { error })}
        onConfirm={() => {
          if (asking !== null) {
            void send(asking, app.userId);
          }
        }}
      />
      <ConfirmDialog
        open={resetStage === "confirm"}
        onOpenChange={(next) => {
          if (!next && !pending) {
            closeReset("button");
          }
        }}
        title={APP_LINE_TEXT.resetTitle}
        description={APP_LINE_TEXT.resetBody}
        confirmLabel={APP_LINE_TEXT.reset}
        cancelLabel={APP_LINE_TEXT.cancel}
        tone="danger"
        pending={pending}
        {...(error === undefined ? {} : { error })}
        onConfirm={() => void reset(app.userId)}
      />
    </Panel>
  );
}
