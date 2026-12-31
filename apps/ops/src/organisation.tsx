import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router";
import { CircleAlert, CircleCheck, Copy } from "lucide-react";
import {
  Alert,
  Button,
  ConfirmDialog,
  DescriptionList,
  Field,
  Input,
  Panel,
  Select,
  StatusBadge,
} from "@community-hub/ui";
import type {
  OpsCommunitySuspendBody,
  OpsCommunityUnsuspendBody,
  OpsOrganisationBillingReconcileBody,
  OpsOrganisationDetailResponse,
} from "@community-hub/contracts/ops";

import { AdminSessions, OpenAdmin } from "./admin-sessions.js";
import { useAuthState, NO_COMMUNITY_CAPS } from "./auth-state.js";
import {
  isCommunityTypeList,
  isOrganisationDetail,
  kindLabel,
  packOptions,
  type CommunityType,
} from "./community-data.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import {
  DIRECTORY_NOT_RECORDED,
  ALREADY_SUSPENDED_MESSAGE,
  AUDIT_FAILED_NOTE,
  BAD_REQUEST_MESSAGE,
  BILLING_ACTUAL_LABEL,
  BILLING_BILLED_LABEL,
  BILLING_COMMUNITIES_LABEL,
  BILLING_EXPECTED_LABEL,
  BILLING_FAILED_NOTE,
  BILLING_HEADING,
  BILLING_MISMATCH_MESSAGE,
  BILLING_QUANTITY_MISMATCH_MESSAGE,
  BILLING_STATE_LABELS,
  COMMUNITY_NAME_LABEL,
  COMMUNITY_PACK_LABEL,
  COMMUNITY_SAVE_LABEL,
  COMMUNITY_SLUG_NOTE,
  COMMUNITY_TYPE_LABEL,
  COMMUNITY_TYPE_PACK_NOTE,
  DIALOG_CANCEL_LABEL,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  LIFECYCLE_CANCEL_LABEL,
  LIFECYCLE_NOT_FOUND_MESSAGE,
  LOADING_MESSAGE,
  LOST_ANSWER_MESSAGE,
  NAME_INVALID_MESSAGE,
  NO_NAME_YET_HINT,
  NOT_SUSPENDED_MESSAGE,
  NOTHING_TO_SAVE_MESSAGE,
  OPERATORS_COPIED_MESSAGE,
  OPERATORS_COPY_LABEL,
  ORGANISATION_BACK_LINK,
  ORGANISATION_HEADING,
  organisationCommunitiesHeading,
  ORGANISATION_COPY_SLUG_LABEL,
  ORGANISATION_SLUG_COPIED_MESSAGE,
  ORGANISATION_DETAILS_HEADING,
  ORGANISATION_EDIT_HEADING,
  ORGANISATION_LOAD_ERROR_MESSAGE,
  ORGANISATION_NAME_LABEL,
  ORGANISATION_NOT_FOUND_MESSAGE,
  ORGANISATION_SAVE_LABEL,
  ORGANISATION_TERM_ID,
  ORGANISATION_TERM_KIND,
  ORGANISATION_TERM_CREATED,
  ORGANISATION_TERM_REGION,
  ORGANISATION_TERM_SLUG,
  PACK_UNKNOWN_MESSAGE,
  PASSKEY_FAILED_MESSAGE,
  RECONCILE_ALSO_UPDATED_NOTE,
  RECONCILE_BUTTON_LABEL,
  RECONCILE_DIALOG_CONFIRM_LABEL,
  RECONCILE_DIALOG_DESCRIPTION,
  RECONCILE_DIALOG_TITLE,
  RECONCILE_FAILED_MESSAGE,
  RECONCILE_PAUSED_MESSAGE,
  RECONCILE_RESUMED_MESSAGE,
  RECONCILE_UNCHANGED_MESSAGE,
  RECONCILE_UPDATED_MESSAGE,
  SAVE_NOT_FOUND_MESSAGE,
  SAVED_MESSAGE,
  SUSPEND_BUTTON_LABEL,
  SUSPEND_DIALOG_CONFIRM_LABEL,
  SUSPEND_DIALOG_TITLE,
  SUSPEND_REASON_LABEL,
  SUSPEND_REVIEW_LABEL,
  SUSPENDED_DONE_MESSAGE,
  SUSPENDED_PAUSED_MESSAGE,
  SUSPENDED_SINCE_LABEL,
  SUSPENSION_REASON_LABELS,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  TYPE_UNKNOWN_MESSAGE,
  UNAVAILABLE_MESSAGE,
  UNSUSPEND_BUTTON_LABEL,
  UNSUSPEND_DIALOG_CONFIRM_LABEL,
  UNSUSPEND_DIALOG_TITLE,
  UNSUSPEND_REVIEW_LABEL,
  UNSUSPENDED_DONE_MESSAGE,
  UNSUSPENDED_RESUMED_MESSAGE,
  DIRECTORY_ACTIVE_LABEL,
  DIRECTORY_NO_NAME_MESSAGE,
  DIRECTORY_SUSPENDED_LABEL,
  suspendDialogDescription,
  unsuspendDialogDescription,
} from "./messages.js";
import { errorProp, NoticeAlert, useNotice } from "./notice.js";
import { OrganisationAudit } from "./organisation-audit.js";
import { OrganisationBilling } from "./organisation-billing.js";
import { OrganisationModules } from "./organisation-modules.js";
import {
  CommunityWebsite,
  useWebsites,
  type WebsitesOfOrganisation,
} from "./organisation-website.js";
import { errorCode, TICKET_PATTERN } from "./operator-form.js";
import { GivingStripeEmails } from "./giving-stripe-emails.js";
import { runPasskeyStep } from "./passkey-step.js";
import type { SessionClient } from "./session.js";
import { shortId } from "./short-id.js";

const GET_PATH = "/v1/ops/organisations/get";
const TYPES_PATH = "/v1/ops/community-types/list";
const LIFECYCLE_OPTIONS_PATH = "/v1/ops/communities/lifecycle/options";
const SUSPEND_PATH = "/v1/ops/communities/suspend";
const UNSUSPEND_PATH = "/v1/ops/communities/unsuspend";
const RECONCILE_PATH = "/v1/ops/organisations/billing/reconcile";
const ORGANISATION_UPDATE_PATH = "/v1/ops/organisations/update";
const COMMUNITY_UPDATE_PATH = "/v1/ops/communities/update";

type Detail = OpsOrganisationDetailResponse;
type DetailCommunity = Detail["communities"][number];

type State =
  | { status: "loading" }
  | { status: "loaded"; detail: Detail }
  | { status: "not_found" }
  | { status: "failed" };

// What every part of the page needs to talk to the API and to say what happened.
type Shared = {
  sessionClient: SessionClient;
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  reload: () => Promise<void>;
  endSession: () => void;
  // Bumped when an admin session starts, so the list of open sessions reads again.
  adminSessionsKey: number;
  adminSessionsChanged: () => void;
  // Bumped when how the client pays changes, so the Modules panel reads again.
  modulesKey: number;
  modulesChanged: () => void;
};

function nameOf(name: string | null, slug: string): string {
  return name ?? slug;
}

export type OrganisationProps = {
  deps: OpsDeps;
};

export function Organisation({ deps }: OrganisationProps) {
  const { organisationId = "" } = useParams();
  const { sessionClient, ended, communityCaps, canViewBilling, canViewModules } = useAuthState();
  const caps = communityCaps ?? NO_COMMUNITY_CAPS;
  const navigate = useNavigate();
  usePageTitle(ORGANISATION_HEADING);
  useFocusHeading(organisationId);
  const { notice, say, noticeId, noticeRef } = useNotice();

  const [state, setState] = useState<State>({ status: "loading" });
  const [types, setTypes] = useState<CommunityType[]>([]);

  const endSession = useCallback(() => {
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

  // `silent` keeps the page and its forms in place while the answer is read again.
  const load = useCallback(
    async (silent: boolean) => {
      if (!sessionClient) {
        setState({ status: "failed" });
        return;
      }
      if (!silent) {
        setState({ status: "loading" });
      }
      const res = await sessionClient.authedPost(GET_PATH, { organisationId });
      if (res.kind === "ended") {
        endSession();
        return;
      }
      if (res.kind === "response") {
        if (res.status === 200 && isOrganisationDetail(res.body)) {
          setState({ status: "loaded", detail: res.body });
          return;
        }
        if (res.status === 404 || res.status === 400) {
          setState({ status: "not_found" });
          return;
        }
      }
      setState({ status: "failed" });
    },
    [sessionClient, organisationId, endSession],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // The type and pack pickers of the edit form.
  useEffect(() => {
    if (!sessionClient || !caps.edit) {
      return;
    }
    let current = true;
    void sessionClient.authedPost(TYPES_PATH, {}).then((res) => {
      if (
        current &&
        res.kind === "response" &&
        res.status === 200 &&
        isCommunityTypeList(res.body)
      ) {
        setTypes(res.body);
      }
    });
    return () => {
      current = false;
    };
  }, [sessionClient, caps.edit]);

  const reload = useCallback(() => load(true), [load]);
  const [adminSessionsKey, setAdminSessionsKey] = useState(0);
  const adminSessionsChanged = useCallback(() => setAdminSessionsKey((key) => key + 1), []);
  const [modulesKey, setModulesKey] = useState(0);
  const modulesChanged = useCallback(() => setModulesKey((key) => key + 1), []);

  const title = state.status === "loaded" ? nameOf(state.detail.name, state.detail.slug) : "";

  const shared: Shared | undefined = sessionClient
    ? {
        sessionClient,
        deps,
        say,
        reload,
        endSession,
        adminSessionsKey,
        adminSessionsChanged,
        modulesKey,
        modulesChanged,
      }
    : undefined;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-3">
        <a href="#/" className="text-sm text-primary-ink underline">
          {ORGANISATION_BACK_LINK}
        </a>
        {state.status === "loaded" && <NameRow detail={state.detail} title={title} />}
      </div>
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      {state.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {LOADING_MESSAGE}
        </p>
      )}
      {state.status === "not_found" && (
        <Alert role="alert" variant="destructive">
          {ORGANISATION_NOT_FOUND_MESSAGE}
        </Alert>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {ORGANISATION_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void load(false)}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {state.status === "loaded" && shared && (
        <Loaded
          detail={state.detail}
          shared={shared}
          caps={caps}
          types={types}
          showBilling={canViewBilling === true}
          showModules={canViewModules === true}
        />
      )}
    </div>
  );
}

function StatusIcon({ suspended }: { suspended: boolean }) {
  return suspended ? (
    <CircleAlert aria-hidden="true" className="size-3.5" />
  ) : (
    <CircleCheck aria-hidden="true" className="size-3.5" />
  );
}

function CommunityStatusBadge({ suspended }: { suspended: boolean }) {
  return (
    <StatusBadge tone={suspended ? "danger" : "success"}>
      <StatusIcon suspended={suspended} />
      {suspended ? DIRECTORY_SUSPENDED_LABEL : DIRECTORY_ACTIVE_LABEL}
    </StatusBadge>
  );
}

// The organisation has no status of its own, so the name row shows none.
function NameRow({ detail, title }: { detail: Detail; title: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(detail.slug);
      setCopied(true);
    } catch {
      // No clipboard: the slug stays on the screen to read.
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="m-0 text-xl font-semibold tracking-tight text-foreground">{title}</h2>
      <span className="font-mono text-sm text-muted-foreground">{detail.slug}</span>
      <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
        <Copy aria-hidden="true" />
        {copied ? ORGANISATION_SLUG_COPIED_MESSAGE : ORGANISATION_COPY_SLUG_LABEL}
      </Button>
    </div>
  );
}

function Loaded({
  detail,
  shared,
  caps,
  types,
  showBilling,
  showModules,
}: {
  detail: Detail;
  shared: Shared;
  caps: typeof NO_COMMUNITY_CAPS;
  types: CommunityType[];
  showBilling: boolean;
  showModules: boolean;
}) {
  const activeCount = detail.communities.filter((c) => c.suspendedAt === null).length;
  const everyCommunitySuspended =
    detail.communities.length > 0 && detail.communities.every((c) => c.suspendedAt !== null);
  const { canOpenAdmin, operatorCaps } = useAuthState();
  const websites = useWebsites(detail.id, shared.sessionClient, shared.endSession);

  const hasBilling = detail.billingCollection !== null || showBilling;
  return (
    <>
      <div className={hasBilling ? "grid items-start gap-4 lg:grid-cols-2" : "grid gap-4"}>
        <Panel title={ORGANISATION_DETAILS_HEADING}>
          <DescriptionList
            items={[
              { term: ORGANISATION_TERM_ID, value: <OrganisationId id={detail.id} /> },
              {
                term: ORGANISATION_TERM_SLUG,
                value: <span className="font-mono">{detail.slug}</span>,
              },
              { term: ORGANISATION_TERM_KIND, value: kindLabel(detail.kind) },
              { term: ORGANISATION_TERM_REGION, value: detail.region },
              {
                term: ORGANISATION_TERM_CREATED,
                value:
                  detail.createdAt === undefined || detail.createdAt === null
                    ? DIRECTORY_NOT_RECORDED
                    : formatDate(detail.createdAt, DIRECTORY_NOT_RECORDED),
              },
            ]}
          />
        </Panel>
        {hasBilling && (
          <div className="flex min-w-0 flex-col gap-4">
            {detail.billingCollection !== null && (
              <BillingSection
                organisationId={detail.id}
                billing={detail.billingCollection}
                canReconcile={caps.lifecycle}
                shared={shared}
              />
            )}
            {showBilling && (
              <OrganisationBilling
                organisationId={detail.id}
                deps={shared.deps}
                say={shared.say}
                endSession={shared.endSession}
                onModeChanged={shared.modulesChanged}
              />
            )}
          </div>
        )}
      </div>

      {showModules && (
        <OrganisationModules
          refreshKey={shared.modulesKey}
          organisationId={detail.id}
          deps={shared.deps}
          say={shared.say}
          endSession={shared.endSession}
        />
      )}

      {caps.edit && (
        <OrganisationEditForm
          key={`${detail.id}:${detail.name ?? ""}`}
          detail={detail}
          shared={shared}
        />
      )}

      {operatorCaps?.audit === true && (
        <OrganisationAudit organisationId={detail.id} endSession={shared.endSession} />
      )}

      {canOpenAdmin && (
        <AdminSessions
          sessionClient={shared.sessionClient}
          say={shared.say}
          endSession={shared.endSession}
          refreshKey={shared.adminSessionsKey}
        />
      )}

      <Panel title={organisationCommunitiesHeading(detail.communities.length)}>
        <ul className="m-0 flex list-none flex-col gap-4 p-0">
          {detail.communities.map((community) => (
            <li
              key={community.id}
              className="flex flex-col gap-3 rounded-lg border border-border p-4"
            >
              <CommunityCard
                community={community}
                shared={shared}
                caps={caps}
                types={types}
                lastActive={community.suspendedAt === null && activeCount === 1}
                payingThroughStripe={detail.billingCollection !== null}
                everyCommunitySuspended={everyCommunitySuspended}
                organisationId={detail.id}
                websites={websites}
              />
            </li>
          ))}
        </ul>
      </Panel>
    </>
  );
}

function OrganisationId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(id);
      setCopied(true);
    } catch {
      // No clipboard: the ID stays on the screen to read.
    }
  };
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span title={id} className="font-mono">
        {shortId(id)}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`${OPERATORS_COPY_LABEL} of ${shortId(id)}`}
        onClick={() => void copy()}
      >
        {copied ? OPERATORS_COPIED_MESSAGE : OPERATORS_COPY_LABEL}
      </Button>
    </span>
  );
}

function BillingSection({
  organisationId,
  billing,
  canReconcile,
  shared,
}: {
  organisationId: string;
  billing: NonNullable<Detail["billingCollection"]>;
  canReconcile: boolean;
  shared: Shared;
}) {
  const stateMismatch = billing.expected !== billing.actual;
  const { quantityMismatch } = billing;
  const mismatch = stateMismatch || quantityMismatch !== undefined;
  const [ticket, setTicket] = useState("");
  const [ticketError, setTicketError] = useState<string | undefined>(undefined);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const running = useRef(false);
  const ticketRef = useRef<HTMLInputElement>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!TICKET_PATTERN.test(ticket.trim())) {
      setTicketError(TICKET_INVALID_MESSAGE);
      ticketRef.current?.focus();
      return;
    }
    setTicketError(undefined);
    setDialogOpen(true);
  };

  const run = async () => {
    if (running.current) {
      return;
    }
    running.current = true;
    setIsPending(true);
    try {
      const step = await runPasskeyStep(shared.sessionClient, shared.deps, LIFECYCLE_OPTIONS_PATH);
      if (step.kind !== "ok") {
        setDialogOpen(false);
        if (step.kind === "ended") shared.endSession();
        else if (step.kind === "forbidden") shared.say(FORBIDDEN_MESSAGE, "error");
        else if (step.kind === "passkey") shared.say(PASSKEY_FAILED_MESSAGE, "error");
        else shared.say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }
      const body: OpsOrganisationBillingReconcileBody = {
        organisationId,
        ticketReference: ticket.trim(),
        assertion: step.assertion,
      };
      const res = await shared.sessionClient.authedPost(RECONCILE_PATH, body);
      setDialogOpen(false);
      if (res.kind === "ended") {
        shared.endSession();
        return;
      }
      if (res.kind !== "response") {
        shared.say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      const code = errorCode(res.body);
      if (res.status === 200) {
        const outcome = (res.body as { billing?: unknown } | undefined)?.billing;
        setTicket("");
        if (outcome === "failed") {
          shared.say(RECONCILE_FAILED_MESSAGE, "error");
        } else if (outcome === "paused" || outcome === "resumed") {
          // The answer names only collection. A number that was wrong on this page was set too:
          // had that failed, the answer would be `failed`.
          shared.say(
            outcome === "paused" ? RECONCILE_PAUSED_MESSAGE : RECONCILE_RESUMED_MESSAGE,
            "success",
            quantityMismatch === undefined ? undefined : { detail: [RECONCILE_ALSO_UPDATED_NOTE] },
          );
        } else if (outcome === "updated") {
          shared.say(RECONCILE_UPDATED_MESSAGE, "success");
        } else {
          shared.say(RECONCILE_UNCHANGED_MESSAGE, "success");
        }
        await shared.reload();
        return;
      }
      if (res.status === 403) {
        shared.say(code === "fresh_required" ? PASSKEY_FAILED_MESSAGE : FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 400) {
        shared.say(BAD_REQUEST_MESSAGE, "error");
      } else if (res.status === 404) {
        shared.say(ORGANISATION_NOT_FOUND_MESSAGE, "error");
      } else if (res.status === 503) {
        shared.say(UNAVAILABLE_MESSAGE, "error");
      } else {
        shared.say(GENERIC_ERROR_MESSAGE, "error");
      }
    } catch {
      setDialogOpen(false);
      shared.say(GENERIC_ERROR_MESSAGE, "error");
    } finally {
      running.current = false;
      setIsPending(false);
    }
  };

  return (
    <Panel title={BILLING_HEADING}>
      <DescriptionList
        items={[
          { term: BILLING_EXPECTED_LABEL, value: BILLING_STATE_LABELS[billing.expected] },
          { term: BILLING_ACTUAL_LABEL, value: BILLING_STATE_LABELS[billing.actual] },
          ...(quantityMismatch === undefined
            ? []
            : [
                { term: BILLING_COMMUNITIES_LABEL, value: quantityMismatch.communities },
                { term: BILLING_BILLED_LABEL, value: quantityMismatch.billed },
              ]),
        ]}
      />
      {stateMismatch && (
        <Alert role="alert" variant="warning">
          {BILLING_MISMATCH_MESSAGE}
        </Alert>
      )}
      {quantityMismatch !== undefined && (
        <Alert role="alert" variant="warning">
          {BILLING_QUANTITY_MISMATCH_MESSAGE}
        </Alert>
      )}
      {mismatch && canReconcile && (
        <form noValidate onSubmit={handleSubmit} className="flex flex-col gap-3">
          <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(ticketError)}>
            <Input
              ref={ticketRef}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={ticket}
              disabled={isPending}
              onChange={(e) => setTicket(e.target.value)}
            />
          </Field>
          <div>
            <Button type="submit" disabled={isPending}>
              {RECONCILE_BUTTON_LABEL}
            </Button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open && !isPending) setDialogOpen(false);
        }}
        title={RECONCILE_DIALOG_TITLE}
        description={RECONCILE_DIALOG_DESCRIPTION}
        confirmLabel={RECONCILE_DIALOG_CONFIRM_LABEL}
        cancelLabel={DIALOG_CANCEL_LABEL}
        pending={isPending}
        onConfirm={() => void run()}
      />
    </Panel>
  );
}

function OrganisationEditForm({ detail, shared }: { detail: Detail; shared: Shared }) {
  const [name, setName] = useState(detail.name ?? "");
  const [error, setError] = useState<{ id: number; text: string } | undefined>(undefined);
  const [isPending, setIsPending] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const counter = useRef(0);
  const fail = (text: string) => {
    counter.current += 1;
    setError({ id: counter.current, text });
  };

  // Focus goes to the field once the form is enabled again.
  useEffect(() => {
    if (error) {
      nameRef.current?.focus();
    }
  }, [error]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    const next = name.trim();
    if (next === "") {
      fail(NAME_INVALID_MESSAGE);
      return;
    }
    if (next === (detail.name ?? "")) {
      setError(undefined);
      shared.say(NOTHING_TO_SAVE_MESSAGE, "success");
      return;
    }
    setError(undefined);
    setIsPending(true);
    try {
      const res = await shared.sessionClient.authedPost(ORGANISATION_UPDATE_PATH, {
        organisationId: detail.id,
        name: next,
      });
      if (res.kind === "ended") {
        shared.endSession();
        return;
      }
      if (res.kind !== "response") {
        shared.say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 204) {
        shared.say(SAVED_MESSAGE, "success");
        await shared.reload();
        return;
      }
      const code = errorCode(res.body);
      if (res.status === 400 && code === "name_invalid") {
        fail(NAME_INVALID_MESSAGE);
      } else if (res.status === 404) {
        shared.say(SAVE_NOT_FOUND_MESSAGE, "error");
      } else if (res.status === 403) {
        shared.say(FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 503) {
        shared.say(UNAVAILABLE_MESSAGE, "error");
      } else {
        shared.say(GENERIC_ERROR_MESSAGE, "error");
      }
    } finally {
      setIsPending(false);
    }
  };

  return (
    <Panel title={ORGANISATION_EDIT_HEADING}>
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
        <Field label={ORGANISATION_NAME_LABEL} {...errorProp(error?.text)}>
          <Input
            ref={nameRef}
            type="text"
            autoComplete="off"
            value={name}
            disabled={isPending}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <div>
          <Button type="submit" disabled={isPending}>
            {ORGANISATION_SAVE_LABEL}
          </Button>
        </div>
      </form>
    </Panel>
  );
}

type CardProps = {
  community: DetailCommunity;
  shared: Shared;
  caps: typeof NO_COMMUNITY_CAPS;
  types: CommunityType[];
  // The only community of the organisation that is not suspended.
  lastActive: boolean;
  payingThroughStripe: boolean;
  everyCommunitySuspended: boolean;
  organisationId: string;
  websites: WebsitesOfOrganisation;
};

function CommunityCard({
  community,
  shared,
  caps,
  types,
  lastActive,
  payingThroughStripe,
  everyCommunitySuspended,
  organisationId,
  websites,
}: CardProps) {
  const label = nameOf(community.name, community.slug);
  const suspended = community.suspendedAt !== null;
  const { canConfirmStripeEmailsOff, canOpenAdmin } = useAuthState();
  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <h3 className="m-0 text-base font-semibold text-foreground">{label}</h3>
        <CommunityStatusBadge suspended={suspended} />
      </div>
      <DescriptionList
        items={[
          {
            term: ORGANISATION_TERM_SLUG,
            value: (
              <>
                {community.slug}
                {community.name === null && (
                  <span className="ml-2 text-muted-foreground">{DIRECTORY_NO_NAME_MESSAGE}</span>
                )}
              </>
            ),
          },
          { term: COMMUNITY_TYPE_LABEL, value: community.typeLabel },
          { term: COMMUNITY_PACK_LABEL, value: community.verticalPack },
          ...(community.suspendedAt !== null && community.suspendedReason !== null
            ? [
                {
                  term: SUSPENDED_SINCE_LABEL,
                  value: `${formatDate(community.suspendedAt, community.suspendedAt.slice(0, 10))} (${SUSPENSION_REASON_LABELS[community.suspendedReason]})`,
                },
              ]
            : []),
        ]}
      />
      {canOpenAdmin === true && !suspended && (
        <OpenAdmin
          organisationId={organisationId}
          communityId={community.id}
          label={label}
          sessionClient={shared.sessionClient}
          deps={shared.deps}
          say={shared.say}
          endSession={shared.endSession}
          onChanged={shared.adminSessionsChanged}
        />
      )}
      <CommunityWebsite
        organisationId={organisationId}
        communityId={community.id}
        label={label}
        websites={websites}
        canEdit={caps.edit}
        sessionClient={shared.sessionClient}
        say={shared.say}
        endSession={shared.endSession}
      />
      {caps.edit && (
        <CommunityEditForm
          key={`${community.id}:${community.name ?? ""}:${community.typeKey}:${community.verticalPack}`}
          community={community}
          shared={shared}
          types={types}
        />
      )}
      {canConfirmStripeEmailsOff === true && (
        <GivingStripeEmails
          communityId={community.id}
          sessionClient={shared.sessionClient}
          deps={shared.deps}
          say={shared.say}
          endSession={shared.endSession}
        />
      )}
      {caps.lifecycle && (
        <LifecyclePanel
          community={community}
          label={label}
          shared={shared}
          withStripeOnSuspend={lastActive && payingThroughStripe}
          withStripeOnUnsuspend={everyCommunitySuspended && payingThroughStripe}
        />
      )}
    </>
  );
}

function CommunityEditForm({
  community,
  shared,
  types,
}: {
  community: DetailCommunity;
  shared: Shared;
  types: CommunityType[];
}) {
  const [name, setName] = useState(community.name ?? "");
  const [typeKey, setTypeKey] = useState(community.typeKey);
  const [pack, setPack] = useState(community.verticalPack);
  const [errors, setErrors] = useState<{ name?: string; type?: string; pack?: string }>({});
  const [isPending, setIsPending] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const typeRef = useRef<HTMLSelectElement>(null);
  const packRef = useRef<HTMLSelectElement>(null);

  // Focus goes to the first field with a message once the form is enabled again.
  useEffect(() => {
    if (errors.name) nameRef.current?.focus();
    else if (errors.type) typeRef.current?.focus();
    else if (errors.pack) packRef.current?.focus();
  }, [errors]);

  // The community's own type stays on the list even if the list could not be read.
  const typeOptions = types.some((t) => t.key === community.typeKey)
    ? types
    : [
        {
          key: community.typeKey,
          label: community.typeLabel,
          defaultVerticalPack: community.verticalPack,
          communityCount: 0,
        },
        ...types,
      ];
  const packs = packOptions(types, community.verticalPack);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending) return;
    const next = name.trim();
    const changes: { name?: string; typeKey?: string; verticalPack?: string } = {};
    if (next !== (community.name ?? "")) {
      if (next === "") {
        setErrors({ name: NAME_INVALID_MESSAGE });
        return;
      }
      changes.name = next;
    }
    if (typeKey !== community.typeKey) changes.typeKey = typeKey;
    if (pack !== community.verticalPack) changes.verticalPack = pack;
    setErrors({});
    if (Object.keys(changes).length === 0) {
      shared.say(NOTHING_TO_SAVE_MESSAGE, "success");
      return;
    }
    setIsPending(true);
    try {
      const res = await shared.sessionClient.authedPost(COMMUNITY_UPDATE_PATH, {
        communityId: community.id,
        ...changes,
      });
      if (res.kind === "ended") {
        shared.endSession();
        return;
      }
      if (res.kind !== "response") {
        shared.say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 204) {
        shared.say(SAVED_MESSAGE, "success");
        await shared.reload();
        return;
      }
      const code = errorCode(res.body);
      if (res.status === 400 && code === "name_invalid") {
        setErrors({ name: NAME_INVALID_MESSAGE });
      } else if (res.status === 400 && code === "type_unknown") {
        setErrors({ type: TYPE_UNKNOWN_MESSAGE });
      } else if (res.status === 400 && code === "pack_unknown") {
        setErrors({ pack: PACK_UNKNOWN_MESSAGE });
      } else if (res.status === 404) {
        shared.say(SAVE_NOT_FOUND_MESSAGE, "error");
      } else if (res.status === 403) {
        shared.say(FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 503) {
        shared.say(UNAVAILABLE_MESSAGE, "error");
      } else {
        shared.say(GENERIC_ERROR_MESSAGE, "error");
      }
    } finally {
      setIsPending(false);
    }
  };

  return (
    <form
      noValidate
      aria-label={`Edit ${nameOf(community.name, community.slug)}`}
      onSubmit={(e) => void handleSubmit(e)}
      className="flex flex-col gap-3"
    >
      <Field label={COMMUNITY_NAME_LABEL} help={COMMUNITY_SLUG_NOTE} {...errorProp(errors.name)}>
        <Input
          ref={nameRef}
          type="text"
          autoComplete="off"
          placeholder={community.name === null ? NO_NAME_YET_HINT : undefined}
          value={name}
          disabled={isPending}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field
        label={COMMUNITY_TYPE_LABEL}
        help={COMMUNITY_TYPE_PACK_NOTE}
        {...errorProp(errors.type)}
      >
        <Select
          ref={typeRef}
          value={typeKey}
          disabled={isPending}
          onChange={(e) => setTypeKey(e.target.value)}
        >
          {typeOptions.map((type) => (
            <option key={type.key} value={type.key}>
              {type.label}
            </option>
          ))}
        </Select>
      </Field>
      <Field label={COMMUNITY_PACK_LABEL} {...errorProp(errors.pack)}>
        <Select
          ref={packRef}
          value={pack}
          disabled={isPending}
          onChange={(e) => setPack(e.target.value)}
        >
          {packs.map((key) => (
            <option key={key} value={key}>
              {key}
            </option>
          ))}
        </Select>
      </Field>
      <div>
        <Button type="submit" variant="outline" disabled={isPending}>
          {COMMUNITY_SAVE_LABEL}
        </Button>
      </div>
    </form>
  );
}

function LifecyclePanel({
  community,
  label,
  shared,
  withStripeOnSuspend,
  withStripeOnUnsuspend,
}: {
  community: DetailCommunity;
  label: string;
  shared: Shared;
  withStripeOnSuspend: boolean;
  withStripeOnUnsuspend: boolean;
}) {
  const suspended = community.suspendedAt !== null;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string>("non_payment");
  const [ticket, setTicket] = useState("");
  const [ticketError, setTicketError] = useState<string | undefined>(undefined);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const running = useRef(false);
  const ticketRef = useRef<HTMLInputElement>(null);
  const openRef = useRef<HTMLButtonElement>(null);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!TICKET_PATTERN.test(ticket.trim())) {
      setTicketError(TICKET_INVALID_MESSAGE);
      ticketRef.current?.focus();
      return;
    }
    setTicketError(undefined);
    setDialogOpen(true);
  };

  const close = () => {
    setOpen(false);
    setDialogOpen(false);
    setTicket("");
    setTicketError(undefined);
  };

  const run = async () => {
    if (running.current) {
      return;
    }
    running.current = true;
    setIsPending(true);
    try {
      const step = await runPasskeyStep(shared.sessionClient, shared.deps, LIFECYCLE_OPTIONS_PATH);
      if (step.kind !== "ok") {
        setDialogOpen(false);
        if (step.kind === "ended") shared.endSession();
        else if (step.kind === "forbidden") shared.say(FORBIDDEN_MESSAGE, "error");
        else if (step.kind === "passkey") shared.say(PASSKEY_FAILED_MESSAGE, "error");
        else shared.say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }
      let res;
      if (suspended) {
        const body: OpsCommunityUnsuspendBody = {
          communityId: community.id,
          ticketReference: ticket.trim(),
          assertion: step.assertion,
        };
        res = await shared.sessionClient.authedPost(UNSUSPEND_PATH, body);
      } else {
        const body: OpsCommunitySuspendBody = {
          communityId: community.id,
          reason: reason as OpsCommunitySuspendBody["reason"],
          ticketReference: ticket.trim(),
          assertion: step.assertion,
        };
        res = await shared.sessionClient.authedPost(SUSPEND_PATH, body);
      }
      close();
      if (res.kind === "ended") {
        shared.endSession();
        return;
      }
      if (res.kind !== "response") {
        shared.say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      const code = errorCode(res.body);
      if (res.status === 200) {
        const answer = (res.body ?? {}) as { billing?: string; audit?: string };
        const detail: string[] = [];
        if (answer.billing === "failed") detail.push(BILLING_FAILED_NOTE);
        if (answer.audit === "failed") detail.push(AUDIT_FAILED_NOTE);
        let text: string;
        if (suspended) {
          text =
            answer.billing === "resumed" ? UNSUSPENDED_RESUMED_MESSAGE : UNSUSPENDED_DONE_MESSAGE;
        } else {
          text = answer.billing === "paused" ? SUSPENDED_PAUSED_MESSAGE : SUSPENDED_DONE_MESSAGE;
        }
        shared.say(
          text,
          detail.length > 0 ? "error" : "success",
          detail.length > 0 ? { detail } : undefined,
        );
        await shared.reload();
        return;
      }
      if (res.status === 409) {
        shared.say(
          code === "not_suspended" ? NOT_SUSPENDED_MESSAGE : ALREADY_SUSPENDED_MESSAGE,
          "error",
        );
        await shared.reload();
      } else if (res.status === 404) {
        shared.say(LIFECYCLE_NOT_FOUND_MESSAGE, "error");
        await shared.reload();
      } else if (res.status === 403) {
        shared.say(code === "fresh_required" ? PASSKEY_FAILED_MESSAGE : FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 400) {
        shared.say(BAD_REQUEST_MESSAGE, "error");
      } else if (res.status === 503) {
        shared.say(UNAVAILABLE_MESSAGE, "error");
        await shared.reload();
      } else {
        shared.say(GENERIC_ERROR_MESSAGE, "error");
      }
    } catch {
      setDialogOpen(false);
      shared.say(GENERIC_ERROR_MESSAGE, "error");
    } finally {
      running.current = false;
      setIsPending(false);
    }
  };

  const openLabel = suspended ? UNSUSPEND_BUTTON_LABEL : SUSPEND_BUTTON_LABEL;

  return (
    <div className="flex flex-col gap-3">
      {!open && (
        <div>
          <Button
            ref={openRef}
            type="button"
            variant={suspended ? "outline" : "destructive"}
            aria-label={`${openLabel} ${label}`}
            onClick={() => setOpen(true)}
          >
            {openLabel}
          </Button>
        </div>
      )}
      {open && (
        <form
          noValidate
          aria-label={`${openLabel} ${label}`}
          onSubmit={handleSubmit}
          className="flex flex-col gap-3"
        >
          {!suspended && (
            <Field label={SUSPEND_REASON_LABEL}>
              <Select
                value={reason}
                disabled={isPending}
                onChange={(e) => setReason(e.target.value)}
              >
                {Object.entries(SUSPENSION_REASON_LABELS).map(([key, text]) => (
                  <option key={key} value={key}>
                    {text}
                  </option>
                ))}
              </Select>
            </Field>
          )}
          <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(ticketError)}>
            <Input
              ref={ticketRef}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={ticket}
              disabled={isPending}
              onChange={(e) => setTicket(e.target.value)}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={isPending}>
              {suspended ? UNSUSPEND_REVIEW_LABEL : SUSPEND_REVIEW_LABEL}
            </Button>
            <Button type="button" variant="outline" disabled={isPending} onClick={close}>
              {LIFECYCLE_CANCEL_LABEL}
            </Button>
          </div>
        </form>
      )}
      <ConfirmDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (!next && !isPending) setDialogOpen(false);
        }}
        title={suspended ? UNSUSPEND_DIALOG_TITLE : SUSPEND_DIALOG_TITLE}
        description={
          suspended
            ? unsuspendDialogDescription(label, withStripeOnUnsuspend)
            : suspendDialogDescription(label, withStripeOnSuspend)
        }
        confirmLabel={suspended ? UNSUSPEND_DIALOG_CONFIRM_LABEL : SUSPEND_DIALOG_CONFIRM_LABEL}
        cancelLabel={DIALOG_CANCEL_LABEL}
        tone={suspended ? "default" : "danger"}
        pending={isPending}
        onConfirm={() => void run()}
      />
    </div>
  );
}
