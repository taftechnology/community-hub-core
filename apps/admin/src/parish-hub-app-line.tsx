import { Alert, Button, ConfirmDialog, Panel, StatusBadge } from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { post } from "./api";

// Contact Details: the "Parish Hub app" line for a contact whose account signed in to the app. The
// service answers only for an organisation owner or admin, and only for an account with a
// `mobile_app` membership and no role, so the line and its buttons are simply absent for anyone the
// routes would refuse. The page decides nothing about who may block.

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
} as const;

type AppState = { userId: string; state: "signed_in" | "blocked" };

function parseApp(value: unknown): AppState | null {
  if (typeof value !== "object" || value === null || !("app" in value)) {
    return null;
  }
  const app = (value as { app: unknown }).app;
  if (typeof app !== "object" || app === null) {
    return null;
  }
  const { userId, state } = app as { userId?: unknown; state?: unknown };
  if (typeof userId !== "string" || (state !== "signed_in" && state !== "blocked")) {
    return null;
  }
  return { userId, state };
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
  // False while billing is read-only: the state still shows, the buttons do not.
  canWrite: boolean;
  communityCount: number;
}) {
  const [app, setApp] = useState<AppState | null>(null);
  const [asking, setAsking] = useState<"block" | "unblock" | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<{ kind: "done" | "error"; text: string } | null>(null);
  const generation = useRef(0);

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
    if (response.status === 403 || response.status === 404 || response.status === 422) {
      setAsking(null);
      setMessage({ kind: "error", text: APP_LINE_TEXT.cannot });
      await load();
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
        {canWrite ? (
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
    </Panel>
  );
}
