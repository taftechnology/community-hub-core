import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { ChevronDown } from "lucide-react";
import {
  operatorActionLabel,
  opsAuditEventsResponse,
  type OpsAuditEvent,
} from "@community-hub/contracts/ops";
import {
  Alert,
  Button,
  Checkbox,
  DataTable,
  Field,
  Panel,
  type DataTableColumn,
} from "@community-hub/ui";

import { AUDIT_PATH } from "./api.js";
import { useAuthState } from "./auth-state.js";
import { formatDateTimeSeconds } from "./dates.js";
import { shortId } from "./short-id.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import { SearchInput } from "./search-input.js";
import {
  AUDIT_APPLY_LABEL,
  AUDIT_COLUMN_ACTION,
  AUDIT_COLUMN_ACTOR,
  AUDIT_COLUMN_REQUEST,
  AUDIT_COLUMN_ROLE,
  AUDIT_COLUMN_SUBJECT,
  AUDIT_COLUMN_TICKET,
  AUDIT_COLUMN_WHEN,
  AUDIT_EMPTY_MESSAGE,
  AUDIT_FILTER_FORM_LABEL,
  AUDIT_FILTER_ID_HINT,
  AUDIT_FILTER_ID_INVALID_MESSAGE,
  AUDIT_FILTER_ID_LABEL,
  AUDIT_HEADING,
  AUDIT_INTRO_MESSAGE,
  AUDIT_LOAD_MORE_LABEL,
  AUDIT_LOADING_MESSAGE,
  AUDIT_NONE,
  AUDIT_NOT_FROM_CONSOLE,
  AUDIT_ROUTINE_LABEL,
  AUDIT_TABLE_LABEL,
  GENERIC_ERROR_MESSAGE,
  OPERATORS_ROLE_NAMES,
  auditEventsHeading,
} from "./messages.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// For these three, `userId` is the person the grant belongs to and `actorUserId` is who did it from
// the console; an empty actor was not done from the operator page. For every other action `userId` is the
// actor (spec "ops-operators", Audit page).
const GRANT_ACTIONS: ReadonlySet<string> = new Set(["granted", "revoked", "recovery_regrant"]);

type Filters = { subjectId?: string; includeRoutine: boolean };

function utc(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : `${date.toISOString()} (UTC)`;
}

function Id({ id }: { id: string | null }) {
  if (id === null) {
    return <>{AUDIT_NONE}</>;
  }
  return (
    <span title={id} className="font-mono">
      {shortId(id)}
    </span>
  );
}

function actorOf(event: OpsAuditEvent) {
  if (GRANT_ACTIONS.has(event.action)) {
    return event.actorUserId === null ? AUDIT_NOT_FROM_CONSOLE : <Id id={event.actorUserId} />;
  }
  return <Id id={event.userId} />;
}

function subjectOf(event: OpsAuditEvent): string | null {
  if (GRANT_ACTIONS.has(event.action)) {
    return event.userId;
  }
  return event.targetUserId ?? event.targetOrganisationId ?? event.targetCommunityId;
}

const columns: DataTableColumn<OpsAuditEvent>[] = [
  {
    key: "when",
    header: AUDIT_COLUMN_WHEN,
    primary: true,
    render: (event) => {
      // A line break may fall after the comma, never between the time and its am or pm.
      const text = formatDateTimeSeconds(event.occurredAt, event.occurredAt);
      const at = text.indexOf(", ");
      return (
        <time dateTime={event.occurredAt} title={utc(event.occurredAt)}>
          {at === -1 ? (
            text
          ) : (
            <>
              {text.slice(0, at + 2)}
              <span className="whitespace-nowrap">{text.slice(at + 2)}</span>
            </>
          )}
        </time>
      );
    },
  },
  {
    key: "action",
    header: AUDIT_COLUMN_ACTION,
    render: (event) => operatorActionLabel(event.action),
  },
  { key: "actor", header: AUDIT_COLUMN_ACTOR, render: actorOf },
  {
    key: "subject",
    header: AUDIT_COLUMN_SUBJECT,
    render: (event) => <Id id={subjectOf(event)} />,
  },
  {
    key: "role",
    header: AUDIT_COLUMN_ROLE,
    render: (event) =>
      event.roleKey === null ? AUDIT_NONE : (OPERATORS_ROLE_NAMES[event.roleKey] ?? event.roleKey),
  },
  {
    key: "ticket",
    header: AUDIT_COLUMN_TICKET,
    render: (event) =>
      event.ticketReference === null ? (
        AUDIT_NONE
      ) : (
        <span className="whitespace-nowrap">{event.ticketReference}</span>
      ),
  },
  {
    key: "request",
    header: AUDIT_COLUMN_REQUEST,
    render: (event) =>
      event.requestId === null ? (
        AUDIT_NONE
      ) : (
        <span className="font-mono break-all">{event.requestId}</span>
      ),
  },
];

export function Audit() {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(AUDIT_HEADING);
  useFocusHeading();

  const [events, setEvents] = useState<OpsAuditEvent[] | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [idDraft, setIdDraft] = useState("");
  const [routineDraft, setRoutineDraft] = useState(false);
  const [idInvalid, setIdInvalid] = useState(false);
  const [filters, setFilters] = useState<Filters>({ includeRoutine: false });

  // An answer to an older request is dropped: only the latest read may change the table.
  const token = useRef(0);

  const read = useCallback(
    async (active: Filters, cursor: string | undefined) => {
      if (!sessionClient) {
        return;
      }
      token.current += 1;
      const mine = token.current;
      const body: Record<string, unknown> = {};
      if (active.subjectId !== undefined) {
        body.subjectId = active.subjectId;
      }
      if (active.includeRoutine) {
        body.includeRoutine = true;
      }
      if (cursor !== undefined) {
        body.cursor = cursor;
      }
      const res = await sessionClient.authedPost(AUDIT_PATH, body);
      if (mine !== token.current) {
        return;
      }
      if (res.kind === "ended") {
        setIdDraft("");
        ended();
        void navigate("/sign-in");
        return;
      }
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsAuditEventsResponse.safeParse(res.body)
          : undefined;
      if (!parsed?.success) {
        setFailed(true);
        setLoadingMore(false);
        return;
      }
      setFailed(false);
      setNextCursor(parsed.data.nextCursor);
      setEvents((current) =>
        cursor === undefined ? parsed.data.events : [...(current ?? []), ...parsed.data.events],
      );
      setLoadingMore(false);
    },
    [sessionClient, ended, navigate],
  );

  useEffect(() => {
    void read({ includeRoutine: false }, undefined);
  }, [read]);

  const apply = (event: FormEvent) => {
    event.preventDefault();
    const id = idDraft.trim();
    if (id !== "" && !UUID.test(id)) {
      setIdInvalid(true);
      return;
    }
    setIdInvalid(false);
    const next: Filters = { includeRoutine: routineDraft };
    if (id !== "") {
      next.subjectId = id;
    }
    setFilters(next);
    setEvents(undefined);
    setNextCursor(null);
    setFailed(false);
    void read(next, undefined);
  };

  const loadMore = () => {
    if (nextCursor === null || loadingMore) {
      return;
    }
    setLoadingMore(true);
    void read(filters, nextCursor);
  };

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{AUDIT_INTRO_MESSAGE}</p>

      <Panel flush title={auditEventsHeading(events?.length)} level={2}>
        <form
          noValidate
          aria-label={AUDIT_FILTER_FORM_LABEL}
          onSubmit={apply}
          className="flex flex-wrap items-end gap-x-4 gap-y-3 border-b border-border px-4 py-3"
        >
          <div className="min-w-64 max-w-md flex-1">
            <Field
              label={AUDIT_FILTER_ID_LABEL}
              help={AUDIT_FILTER_ID_HINT}
              {...(idInvalid ? { error: AUDIT_FILTER_ID_INVALID_MESSAGE } : {})}
            >
              <SearchInput
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={idDraft}
                onChange={(e) => setIdDraft(e.target.value)}
              />
            </Field>
          </div>
          <div className="flex min-h-(--ch-size-control) items-center">
            <Checkbox
              label={AUDIT_ROUTINE_LABEL}
              checked={routineDraft}
              onChange={(e) => setRoutineDraft(e.target.checked)}
            />
          </div>
          <div>
            <Button type="submit" variant="outline">
              {AUDIT_APPLY_LABEL}
            </Button>
          </div>
        </form>

        {(events === undefined && !failed) ||
        failed ||
        (events !== undefined && events.length === 0) ? (
          <div className="flex flex-col gap-3 p-4">
            {events === undefined && !failed && (
              <p role="status" className="text-sm text-muted-foreground">
                {AUDIT_LOADING_MESSAGE}
              </p>
            )}
            {failed && (
              <Alert role="alert" variant="destructive">
                {GENERIC_ERROR_MESSAGE}
              </Alert>
            )}
            {events !== undefined && events.length === 0 && (
              <p role="status" className="m-0 text-sm text-foreground">
                {AUDIT_EMPTY_MESSAGE}
              </p>
            )}
          </div>
        ) : null}
        {events !== undefined && events.length > 0 && (
          <DataTable
            aria-label={AUDIT_TABLE_LABEL}
            columns={columns}
            rows={events}
            rowKey={(event) => event.id}
          />
        )}
        {nextCursor !== null && events !== undefined && (
          <div className="flex justify-center border-t border-border p-3">
            <Button type="button" variant="outline" disabled={loadingMore} onClick={loadMore}>
              <ChevronDown aria-hidden="true" />
              {AUDIT_LOAD_MORE_LABEL}
            </Button>
          </div>
        )}
      </Panel>
    </div>
  );
}
