import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Dialog, Field, Input, Panel } from "@community-hub/ui";
import type {
  OpsAdminSessionListResponse,
  OpsAdminSessionStartResponse,
} from "@community-hub/contracts/ops";

import type { OpsDeps } from "./deps.js";
import {
  ADMIN_SESSION_END_INCOMPLETE_MESSAGE,
  ADMIN_SESSION_END_LABEL,
  ADMIN_SESSION_ENDED_MESSAGE,
  ADMIN_SESSION_GONE_MESSAGE,
  ADMIN_SESSIONS_HEADING,
  BAD_REQUEST_MESSAGE,
  DIALOG_CANCEL_LABEL,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  LOST_ANSWER_MESSAGE,
  OPEN_ADMIN_BLOCKED_MESSAGE,
  OPEN_ADMIN_BUTTON_LABEL,
  OPEN_ADMIN_CLOSED_MESSAGE,
  OPEN_ADMIN_CONFIRM_LABEL,
  OPEN_ADMIN_DIALOG_TITLE,
  OPEN_ADMIN_DONE_MESSAGE,
  OPEN_ADMIN_FAILED_MESSAGE,
  OPEN_ADMIN_NO_ORIGIN_MESSAGE,
  openAdminDialogDescription,
  ORGANISATION_NOT_FOUND_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
} from "./messages.js";
import { errorProp, type useNotice } from "./notice.js";
import { errorCode, TICKET_PATTERN } from "./operator-form.js";
import { runPasskeyStep } from "./passkey-step.js";
import type { SessionClient } from "./session.js";
import { shortId } from "./short-id.js";

const OPTIONS_PATH = "/v1/ops/admin-sessions/options";
const START_PATH = "/v1/ops/admin-sessions/start";
const LIST_PATH = "/v1/ops/admin-sessions/list";
const END_PATH = "/v1/ops/admin-sessions/end";

type Say = ReturnType<typeof useNotice>["say"];

export type AdminSessionProps = {
  sessionClient: SessionClient;
  deps: OpsDeps;
  say: Say;
  endSession: () => void;
  // Asks the sessions list to read again after a session starts.
  onChanged: () => void;
};

function isStartAnswer(body: unknown): body is OpsAdminSessionStartResponse {
  return (
    typeof body === "object" &&
    body !== null &&
    typeof (body as { handoffCode?: unknown }).handoffCode === "string" &&
    (body as { handoffCode: string }).handoffCode !== ""
  );
}

function isSessionList(body: unknown): body is OpsAdminSessionListResponse {
  if (typeof body !== "object" || body === null) {
    return false;
  }
  const { sessions } = body as { sessions?: unknown };
  return (
    Array.isArray(sessions) &&
    sessions.every(
      (row) =>
        typeof row === "object" &&
        row !== null &&
        typeof (row as { sessionId?: unknown }).sessionId === "string" &&
        typeof (row as { communityId?: unknown }).communityId === "string",
    )
  );
}

// Open admin, for one community: a ticket reference and the operator's passkey, then the admin in a
// new tab. The one-time code goes to the admin in the address fragment, never in a path or query.
export function OpenAdmin({
  organisationId,
  communityId,
  label,
  sessionClient,
  deps,
  say,
  endSession,
  onChanged,
}: AdminSessionProps & { organisationId: string; communityId: string; label: string }) {
  const [open, setOpen] = useState(false);
  const [ticket, setTicket] = useState("");
  const [ticketError, setTicketError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const ticketRef = useRef<HTMLInputElement>(null);

  const close = () => {
    setOpen(false);
    setTicket("");
    setTicketError(undefined);
  };

  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (running.current) {
      return;
    }
    const reference = ticket.trim();
    if (!TICKET_PATTERN.test(reference)) {
      setTicketError(TICKET_INVALID_MESSAGE);
      ticketRef.current?.focus();
      return;
    }
    setTicketError(undefined);
    if (deps.adminOrigin === undefined || deps.openTab === undefined) {
      close();
      say(OPEN_ADMIN_NO_ORIGIN_MESSAGE, "error");
      return;
    }
    // The tab is opened now, while the click still counts, and pointed at the admin once the
    // session exists. A blocked tab stops here, before a passkey check or a session is spent.
    const tab = deps.openTab();
    if (tab === null) {
      close();
      say(OPEN_ADMIN_BLOCKED_MESSAGE, "error");
      return;
    }
    running.current = true;
    setPending(true);
    try {
      const binding = { organisationId, communityId, ticketReference: reference };
      const step = await runPasskeyStep(sessionClient, deps, OPTIONS_PATH, binding);
      if (step.kind !== "ok") {
        tab.close();
        close();
        if (step.kind === "ended") endSession();
        else if (step.kind === "forbidden") say(FORBIDDEN_MESSAGE, "error");
        else if (step.kind === "passkey") say(PASSKEY_FAILED_MESSAGE, "error");
        else say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }
      const res = await sessionClient.authedPost(START_PATH, {
        ...binding,
        assertion: step.assertion,
      });
      if (res.kind === "ended") {
        tab.close();
        close();
        endSession();
        return;
      }
      if (res.kind !== "response") {
        tab.close();
        close();
        say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 200 && isStartAnswer(res.body)) {
        // The code is in the fragment only: no server sees it in a request line or a log.
        tab.navigate(`${deps.adminOrigin}/#support=${res.body.handoffCode}`);
        close();
        say(OPEN_ADMIN_DONE_MESSAGE, "success");
        onChanged();
        return;
      }
      tab.close();
      close();
      const code = errorCode(res.body);
      if (res.status === 403) {
        say(code === "fresh_required" ? PASSKEY_FAILED_MESSAGE : FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 400) {
        say(BAD_REQUEST_MESSAGE, "error");
      } else if (res.status === 404) {
        say(ORGANISATION_NOT_FOUND_MESSAGE, "error");
      } else if (res.status === 409) {
        say(OPEN_ADMIN_CLOSED_MESSAGE, "error");
      } else if (res.status === 500 || res.status === 503) {
        say(OPEN_ADMIN_FAILED_MESSAGE, "error");
      } else {
        say(GENERIC_ERROR_MESSAGE, "error");
      }
    } catch {
      tab.close();
      close();
      say(GENERIC_ERROR_MESSAGE, "error");
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  return (
    <div>
      <Button
        type="button"
        variant="outline"
        aria-label={`${OPEN_ADMIN_BUTTON_LABEL} for ${label}`}
        onClick={() => setOpen(true)}
      >
        {OPEN_ADMIN_BUTTON_LABEL}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !pending) close();
        }}
        title={OPEN_ADMIN_DIALOG_TITLE}
        description={openAdminDialogDescription(label)}
      >
        <form
          noValidate
          aria-label={`${OPEN_ADMIN_BUTTON_LABEL} for ${label}`}
          onSubmit={(event) => void run(event)}
          className="flex flex-col gap-3"
        >
          <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(ticketError)}>
            <Input
              ref={ticketRef}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={ticket}
              disabled={pending}
              onChange={(event) => setTicket(event.target.value)}
            />
          </Field>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" disabled={pending} onClick={close}>
              {DIALOG_CANCEL_LABEL}
            </Button>
            <Button type="submit" disabled={pending}>
              {OPEN_ADMIN_CONFIRM_LABEL}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

// The operator's own open admin sessions, each with End. Nothing shows while there are none.
export function AdminSessions({
  sessionClient,
  say,
  endSession,
  refreshKey,
}: Omit<AdminSessionProps, "deps" | "onChanged"> & { refreshKey: number }) {
  const [sessions, setSessions] = useState<OpsAdminSessionListResponse["sessions"]>([]);
  const [pendingId, setPendingId] = useState<string | undefined>(undefined);

  const load = useCallback(async () => {
    const res = await sessionClient.authedPost(LIST_PATH, {});
    if (res.kind === "ended") {
      endSession();
      return;
    }
    if (res.kind === "response" && res.status === 200 && isSessionList(res.body)) {
      setSessions(res.body.sessions);
    }
  }, [sessionClient, endSession]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const end = async (sessionId: string) => {
    if (pendingId !== undefined) {
      return;
    }
    setPendingId(sessionId);
    try {
      const res = await sessionClient.authedPost(END_PATH, { sessionId });
      if (res.kind === "ended") {
        endSession();
        return;
      }
      if (res.kind !== "response") {
        say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 204) {
        say(ADMIN_SESSION_ENDED_MESSAGE, "success");
      } else if (res.status === 404) {
        say(ADMIN_SESSION_GONE_MESSAGE, "success");
      } else if (res.status === 500) {
        say(ADMIN_SESSION_END_INCOMPLETE_MESSAGE, "error");
      } else if (res.status === 403) {
        say(FORBIDDEN_MESSAGE, "error");
      } else {
        say(GENERIC_ERROR_MESSAGE, "error");
      }
      await load();
    } finally {
      setPendingId(undefined);
    }
  };

  if (sessions.length === 0) {
    return null;
  }
  return (
    <Panel title={ADMIN_SESSIONS_HEADING}>
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {sessions.map((session) => {
          const name = session.communityName ?? shortId(session.communityId);
          return (
            <li key={session.sessionId} className="flex flex-wrap items-center gap-3">
              <span className="min-w-0 flex-1 text-sm text-foreground">{name}</span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pendingId !== undefined}
                aria-label={`${ADMIN_SESSION_END_LABEL} the admin session for ${name}`}
                onClick={() => void end(session.sessionId)}
              >
                {ADMIN_SESSION_END_LABEL}
              </Button>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
