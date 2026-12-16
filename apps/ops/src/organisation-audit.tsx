import { useCallback, useEffect, useState } from "react";
import {
  operatorActionLabel,
  opsAuditEventsResponse,
  type OpsAuditEvent,
} from "@community-hub/contracts/ops";
import { Alert, Button, Panel } from "@community-hub/ui";

import { AUDIT_PATH } from "./api.js";
import { GRANT_ACTIONS } from "./audit.js";
import { useAuthState } from "./auth-state.js";
import { formatDateTime } from "./dates.js";
import {
  GENERIC_ERROR_MESSAGE,
  LOADING_MESSAGE,
  ORGANISATION_AUDIT_EMPTY_MESSAGE,
  ORGANISATION_AUDIT_HEADING,
  ORGANISATION_AUDIT_VIEW_ALL_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import { shortId } from "./short-id.js";

const ROWS = 10;

type State =
  { status: "loading" } | { status: "loaded"; events: OpsAuditEvent[] } | { status: "failed" };

export type OrganisationAuditProps = {
  organisationId: string;
  endSession: () => void;
};

// Who did it: for a grant action the actor, for every other action the user the event belongs to.
function operatorOf(event: OpsAuditEvent): string | null {
  return GRANT_ACTIONS.has(event.action) ? event.actorUserId : event.userId;
}

// The newest operator actions on one organisation, for an operator who may view the audit. The
// organisation is sent in the body only; "View all in Audit" opens the Audit page filtered to it.
export function OrganisationAudit({ organisationId, endSession }: OrganisationAuditProps) {
  const { sessionClient } = useAuthState();
  const [state, setState] = useState<State>({ status: "loading" });

  const load = useCallback(async () => {
    if (!sessionClient) {
      setState({ status: "failed" });
      return;
    }
    setState({ status: "loading" });
    const res = await sessionClient.authedPost(AUDIT_PATH, { organisationId, limit: ROWS });
    if (res.kind === "ended") {
      endSession();
      return;
    }
    const parsed =
      res.kind === "response" && res.status === 200
        ? opsAuditEventsResponse.safeParse(res.body)
        : undefined;
    setState(
      parsed?.success
        ? { status: "loaded", events: parsed.data.events.slice(0, ROWS) }
        : { status: "failed" },
    );
  }, [sessionClient, organisationId, endSession]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <Panel title={ORGANISATION_AUDIT_HEADING}>
      {state.status === "loading" && (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col items-start gap-3">
          <Alert role="alert" variant="destructive">
            {GENERIC_ERROR_MESSAGE}
          </Alert>
          <Button type="button" variant="outline" onClick={() => void load()}>
            {TRY_AGAIN_BUTTON_LABEL}
          </Button>
        </div>
      )}
      {state.status === "loaded" && state.events.length === 0 && (
        <p className="m-0 text-sm text-foreground">{ORGANISATION_AUDIT_EMPTY_MESSAGE}</p>
      )}
      {state.status === "loaded" && state.events.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {state.events.map((event) => (
            <li
              key={event.id}
              className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm"
            >
              <span className="font-medium text-foreground">
                {operatorActionLabel(event.action)}
              </span>
              <span className="flex flex-wrap items-baseline gap-x-3 text-muted-foreground">
                {operatorOf(event) !== null && (
                  <span className="whitespace-nowrap font-mono" title={operatorOf(event)!}>
                    {shortId(operatorOf(event)!)}
                  </span>
                )}
                {event.ticketReference !== null && (
                  <span className="whitespace-nowrap">{event.ticketReference}</span>
                )}
                <time dateTime={event.occurredAt}>
                  {formatDateTime(event.occurredAt, event.occurredAt)}
                </time>
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="m-0 mt-3 text-sm">
        <a href={`#/audit?organisationId=${organisationId}`} className="text-primary-ink underline">
          {ORGANISATION_AUDIT_VIEW_ALL_LABEL}
        </a>
      </p>
    </Panel>
  );
}
