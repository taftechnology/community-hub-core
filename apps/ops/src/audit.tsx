import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ChevronDown, X } from "lucide-react";
import {
  OPERATOR_ACTION_LABELS,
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
  Select,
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
  AUDIT_ACTION_FILTER_ALL,
  AUDIT_ACTION_FILTER_LABEL,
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
  AUDIT_ORGANISATION_CHIP_LABEL,
  AUDIT_ORGANISATION_CHIP_REMOVE_LABEL,
  AUDIT_ROUTINE_LABEL,
  AUDIT_TABLE_LABEL,
  GENERIC_ERROR_MESSAGE,
  OPERATORS_ROLE_NAMES,
  auditEventsHeading,
} from "./messages.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// For these, `userId` is the person it was done to (a grant's holder, or who an enrolment link was
// sent to) and `actorUserId` is who did it from the console; an empty actor was not done from the
// operator page. For every other action `userId` is the actor (spec "ops-operators", Audit page).
export const GRANT_ACTIONS: ReadonlySet<string> = new Set([
  "granted",
  "revoked",
  "recovery_regrant",
  "enrolment_link_sent",
]);

type Filters = {
  subjectId?: string;
  organisationId?: string;
  action?: string;
  includeRoutine: boolean;
};

const ACTION_OPTIONS = Object.entries(OPERATOR_ACTION_LABELS).sort((a, b) =>
  a[1].localeCompare(b[1]),
);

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
  const [searchParams, setSearchParams] = useSearchParams();
  // The organisation page's "View all" arrives with the organisation in the console's own hash
  // route; it is sent to the API in the body only.
  const rawOrganisation = searchParams.get("organisationId");
  const organisationFromUrl =
    rawOrganisation !== null && UUID.test(rawOrganisation) ? rawOrganisation : undefined;
  usePageTitle(AUDIT_HEADING);
  useFocusHeading();

  const [events, setEvents] = useState<OpsAuditEvent[] | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  const [idDraft, setIdDraft] = useState("");
  const [routineDraft, setRoutineDraft] = useState(false);
  const [actionDraft, setActionDraft] = useState("");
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
      if (active.organisationId !== undefined) {
        body.organisationId = active.organisationId;
      }
      if (active.action !== undefined) {
        body.action = active.action;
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

  // The filters last applied, so a change of organisation in the URL keeps the others.
  const applied = useRef<Filters>(filters);
  applied.current = filters;

  useEffect(() => {
    const next: Filters = { ...applied.current };
    if (organisationFromUrl === undefined) {
      delete next.organisationId;
    } else {
      next.organisationId = organisationFromUrl;
    }
    setFilters(next);
    setEvents(undefined);
    setNextCursor(null);
    setFailed(false);
    void read(next, undefined);
  }, [read, organisationFromUrl]);

  const removeOrganisation = () => {
    // The URL is the source of the organisation: clearing it re-reads the list.
    setSearchParams({}, { replace: true });
  };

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
    if (organisationFromUrl !== undefined) {
      next.organisationId = organisationFromUrl;
    }
    if (actionDraft !== "") {
      next.action = actionDraft;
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
          <div className="w-full sm:w-56">
            <Field label={AUDIT_ACTION_FILTER_LABEL}>
              <Select value={actionDraft} onChange={(e) => setActionDraft(e.target.value)}>
                <option value="">{AUDIT_ACTION_FILTER_ALL}</option>
                {ACTION_OPTIONS.map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {organisationFromUrl !== undefined && (
            <div className="flex min-h-(--ch-size-control) items-center">
              <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-3 py-1 text-sm">
                {AUDIT_ORGANISATION_CHIP_LABEL}{" "}
                <span title={organisationFromUrl} className="font-mono">
                  {shortId(organisationFromUrl)}
                </span>
                <button
                  type="button"
                  aria-label={AUDIT_ORGANISATION_CHIP_REMOVE_LABEL}
                  className="ml-1 inline-flex size-5 items-center justify-center rounded-full hover:bg-accent"
                  onClick={removeOrganisation}
                >
                  <X aria-hidden="true" className="size-3.5" />
                </button>
              </span>
            </div>
          )}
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
