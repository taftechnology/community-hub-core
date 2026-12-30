import { useCallback, useEffect, useRef, useState } from "react";
import { catalogueEntry, ENTITLEMENT_CATALOGUE } from "@community-hub/contracts/entitlements";
import {
  opsEntitlementsGetResponse,
  type OpsEntitlementsGetResponse,
} from "@community-hub/contracts/ops";
import { Alert, Button, Checkbox, DataTable, Field, Input, Panel, Select } from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import { BillingDialog, restoreFocus, useBillingWriter } from "./billing-write.js";
import { formatDate } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import {
  MODULES_ADD_ONS_HEADING,
  MODULES_ALL_DESCRIPTION,
  MODULES_ALL_LABEL,
  MODULES_ALL_TITLE,
  MODULES_ALLOCATE_BUTTON,
  MODULES_ALLOCATE_DESCRIPTION,
  MODULES_ALLOCATION_HEADING,
  MODULES_COMMUNITY_COLUMN,
  MODULES_EMPTY_COMMUNITY_WARNING,
  MODULES_EXCEPTIONS_HEADING,
  MODULES_GRANT_DATE_HELP,
  MODULES_GRANT_DATE_LABEL,
  MODULES_GRANT_DESCRIPTION,
  MODULES_GRANT_INVALID_MESSAGE,
  MODULES_GRANT_KEY_LABEL,
  MODULES_GRANT_KEY_PLACEHOLDER,
  MODULES_GRANT_LABEL,
  MODULES_GRANT_NOTE_HELP,
  MODULES_GRANT_NOTE_LABEL,
  MODULES_GRANT_TITLE,
  MODULES_HEADING,
  MODULES_LOAD_ERROR_MESSAGE,
  MODULES_LOADING_MESSAGE,
  MODULES_NO_ADD_ONS,
  MODULES_NO_COMMUNITIES,
  MODULES_NO_EXCEPTIONS,
  MODULES_NO_PLAN,
  MODULES_NONE_ON,
  MODULES_NOTHING_TO_ALLOCATE,
  MODULES_PLAN_HEADING,
  MODULES_PLAN_LABEL,
  MODULES_REMOVE_BUTTON,
  MODULES_REMOVE_DESCRIPTION,
  MODULES_REVOKE_DESCRIPTION,
  MODULES_REVOKE_LABEL,
  MODULES_REVOKE_TITLE,
  MODULES_SAVE_ADD_ONS_DESCRIPTION,
  MODULES_SAVE_ADD_ONS_LABEL,
  MODULES_SAVE_ADD_ONS_TITLE,
  MODULES_SAVED_MESSAGE,
  MODULES_SET_BY_BILLING,
  MODULES_SET_PLAN_DESCRIPTION,
  MODULES_SET_PLAN_LABEL,
  MODULES_SET_PLAN_TITLE,
  MODULES_STATE_NOT_ALLOCATED,
  MODULES_STATE_ON,
  MODULES_STATE_SWITCHED_OFF,
  MODULES_SCROLL_LABEL,
  MODULES_TABLE_LABEL,
  modulesAllocateTitle,
  modulesCellLabel,
  modulesExceptionUntil,
  modulesRemoveTitle,
  PRICE_PLAN_NAMES,
  TRY_AGAIN_BUTTON_LABEL,
  BILLING_ERROR_MESSAGES,
} from "./messages.js";
import type { useNotice } from "./notice.js";

const P = "/v1/ops/entitlements";
const GET_PATH = `${P}/organisations/get`;
// More module columns than this and the table scrolls sideways inside its card.
const WIDE_TABLE_KEYS = 8;

type Modules = OpsEntitlementsGetResponse;

type State = { status: "loading" } | { status: "loaded"; modules: Modules } | { status: "failed" };

type Action =
  | { kind: "plan"; planKey: string }
  | { kind: "add_ons"; addOnKeys: string[] }
  | { kind: "grant" }
  | { kind: "revoke"; key: string }
  | {
      kind: "allocation";
      communityId: string;
      communityName: string;
      key: string;
      allocated: boolean;
    }
  | { kind: "all" };

export type OrganisationModulesProps = {
  organisationId: string;
  deps: OpsDeps;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
  // Bumped when something else on the page changes what this panel shows.
  refreshKey: number;
};

function moduleName(key: string): string {
  return catalogueEntry(key)?.name ?? key;
}

function planName(key: string): string {
  return PRICE_PLAN_NAMES[key] ?? key;
}

// The last day an exception holds. The API stores the instant the day after ends.
function lastDay(expiresAt: string): string {
  return formatDate(new Date(new Date(expiresAt).getTime() - 1).toISOString(), expiresAt);
}

function titleOf(action: Action): string {
  switch (action.kind) {
    case "plan":
      return MODULES_SET_PLAN_TITLE;
    case "add_ons":
      return MODULES_SAVE_ADD_ONS_TITLE;
    case "grant":
      return MODULES_GRANT_TITLE;
    case "revoke":
      return MODULES_REVOKE_TITLE;
    case "all":
      return MODULES_ALL_TITLE;
    case "allocation":
      return action.allocated
        ? modulesAllocateTitle(moduleName(action.key), action.communityName)
        : modulesRemoveTitle(moduleName(action.key), action.communityName);
  }
}

function descriptionOf(action: Action): string {
  switch (action.kind) {
    case "plan":
      return MODULES_SET_PLAN_DESCRIPTION;
    case "add_ons":
      return MODULES_SAVE_ADD_ONS_DESCRIPTION;
    case "grant":
      return MODULES_GRANT_DESCRIPTION;
    case "revoke":
      return MODULES_REVOKE_DESCRIPTION;
    case "all":
      return MODULES_ALL_DESCRIPTION;
    case "allocation":
      return action.allocated ? MODULES_ALLOCATE_DESCRIPTION : MODULES_REMOVE_DESCRIPTION;
  }
}

// The Modules panel on an organisation's page (spec 2026-12-14-ops-modules). The operator with
// the view permission reads it; the operator with the manage permission also writes. Every write
// asks for a ticket and the operator's own passkey, as the billing writes do.
export function OrganisationModules({
  organisationId,
  deps,
  say,
  endSession,
  refreshKey,
}: OrganisationModulesProps) {
  const { sessionClient, canEditModules } = useAuthState();
  const canEdit = canEditModules === true;
  const { pending, write } = useBillingWriter(sessionClient, deps);

  const [state, setState] = useState<State>({ status: "loading" });
  const [action, setAction] = useState<Action | undefined>(undefined);
  const [failure, setFailure] = useState<{ message: string; action: Action } | undefined>(
    undefined,
  );
  const trigger = useRef<Element | null>(null);

  // The fields of the plan, add-on and exception forms.
  const [planChoice, setPlanChoice] = useState("");
  const [addOnChoice, setAddOnChoice] = useState<string[] | undefined>(undefined);
  const [grantKey, setGrantKey] = useState("");
  const [grantDate, setGrantDate] = useState("");
  const [grantNote, setGrantNote] = useState("");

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
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsEntitlementsGetResponse.safeParse(res.body)
          : undefined;
      if (parsed?.success) {
        setState({ status: "loaded", modules: parsed.data });
        setPlanChoice("");
        setAddOnChoice(undefined);
        return;
      }
      setState({ status: "failed" });
    },
    [sessionClient, organisationId, endSession],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  // Read in place: the message saying what changed keeps the focus.
  useEffect(() => {
    if (refreshKey > 0) {
      void load(true);
    }
  }, [refreshKey, load]);

  const start = (next: Action, from: Element | null) => {
    trigger.current = from;
    setFailure(undefined);
    setAction(next);
  };

  const cancel = () => {
    setAction(undefined);
    restoreFocus(trigger.current);
  };

  const confirm = async (ticketReference: string) => {
    if (action === undefined) {
      return;
    }
    const current = action;
    let path: string;
    let fields: Record<string, unknown>;
    let optionsPath: string;
    switch (current.kind) {
      case "plan":
        path = `${P}/plan/set`;
        optionsPath = `${P}/plan/options`;
        fields = { planKey: current.planKey };
        break;
      case "add_ons":
        path = `${P}/add-ons/set`;
        optionsPath = `${P}/add-ons/options`;
        fields = { addOnKeys: current.addOnKeys };
        break;
      case "grant":
        path = `${P}/exceptions/grant`;
        optionsPath = `${P}/exceptions/options`;
        // The note is for the operator's own eyes and is not sent.
        fields = { entitlementKey: grantKey, expiresOn: grantDate };
        break;
      case "revoke":
        path = `${P}/exceptions/revoke`;
        optionsPath = `${P}/exceptions/options`;
        fields = { entitlementKey: current.key };
        break;
      case "allocation":
        path = `${P}/allocations/set`;
        optionsPath = `${P}/allocations/options`;
        fields = {
          communityId: current.communityId,
          entitlementKey: current.key,
          allocated: current.allocated,
        };
        break;
      case "all":
        path = `${P}/allocations/all`;
        optionsPath = `${P}/allocations/options`;
        fields = {};
        break;
    }
    const result = await write(path, { organisationId, ...fields, ticketReference }, optionsPath);
    if (result === undefined) {
      return;
    }
    setAction(undefined);
    if (result.kind === "ended") {
      endSession();
    } else if (result.kind === "error") {
      setFailure({ message: result.message, action: current });
      restoreFocus(trigger.current);
    } else {
      setFailure(undefined);
      setGrantKey("");
      setGrantDate("");
      setGrantNote("");
      say(MODULES_SAVED_MESSAGE, "success");
      await load(true);
    }
  };

  const modules = state.status === "loaded" ? state.modules : undefined;
  const hasEntitlements = modules !== undefined && modules.entitledKeys.length > 0;

  return (
    <Panel
      title={MODULES_HEADING}
      actions={
        modules !== undefined && canEdit && hasEntitlements && modules.communities.length > 0 ? (
          <Button
            type="button"
            variant="outline"
            onClick={(event) => start({ kind: "all" }, event.currentTarget)}
          >
            {MODULES_ALL_LABEL}
          </Button>
        ) : undefined
      }
    >
      {state.status === "loading" && (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          {MODULES_LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {MODULES_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void load(false)}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {failure !== undefined && (
        <div className="mb-4 flex flex-col gap-3">
          <Alert role="alert" variant="destructive">
            {failure.message}
          </Alert>
          {(failure.message === BILLING_ERROR_MESSAGES.unavailable ||
            failure.message === BILLING_ERROR_MESSAGES.incomplete) && (
            <div>
              <Button
                type="button"
                onClick={() => {
                  const again = failure.action;
                  setFailure(undefined);
                  setAction(again);
                }}
              >
                {TRY_AGAIN_BUTTON_LABEL}
              </Button>
            </div>
          )}
        </div>
      )}
      {modules !== undefined && (
        <div className="flex flex-col gap-6">
          <PlanSection
            modules={modules}
            canEdit={canEdit}
            choice={planChoice}
            onChoice={setPlanChoice}
            onSave={(planKey, from) => start({ kind: "plan", planKey }, from)}
          />
          <AddOnsSection
            modules={modules}
            canEdit={canEdit}
            choice={addOnChoice}
            onChoice={setAddOnChoice}
            onSave={(addOnKeys, from) => start({ kind: "add_ons", addOnKeys }, from)}
          />
          <ExceptionsSection
            modules={modules}
            canEdit={canEdit}
            onGrant={(from) => start({ kind: "grant" }, from)}
            onRevoke={(key, from) => start({ kind: "revoke", key }, from)}
          />
          <AllocationSection
            modules={modules}
            canEdit={canEdit}
            onChange={(next, from) => start(next, from)}
          />
        </div>
      )}
      {action !== undefined && modules !== undefined && (
        <BillingDialog
          title={titleOf(action)}
          description={descriptionOf(action)}
          pending={pending}
          {...(action.kind === "grant"
            ? {
                validate: () =>
                  grantKey === "" || grantDate === "" ? MODULES_GRANT_INVALID_MESSAGE : undefined,
              }
            : {})}
          onConfirm={(ticket) => void confirm(ticket)}
          onCancel={cancel}
        >
          {action.kind === "grant" && (
            <>
              <Field label={MODULES_GRANT_KEY_LABEL}>
                <Select value={grantKey} onChange={(e) => setGrantKey(e.target.value)}>
                  <option value="">{MODULES_GRANT_KEY_PLACEHOLDER}</option>
                  {ENTITLEMENT_CATALOGUE.map((entry) => (
                    <option key={entry.key} value={entry.key}>
                      {entry.name} ({entry.key})
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label={MODULES_GRANT_DATE_LABEL} help={MODULES_GRANT_DATE_HELP}>
                <Input
                  type="date"
                  value={grantDate}
                  onChange={(e) => setGrantDate(e.target.value)}
                />
              </Field>
              <Field label={MODULES_GRANT_NOTE_LABEL} help={MODULES_GRANT_NOTE_HELP}>
                <Input
                  type="text"
                  autoComplete="off"
                  value={grantNote}
                  onChange={(e) => setGrantNote(e.target.value)}
                />
              </Field>
            </>
          )}
        </BillingDialog>
      )}
    </Panel>
  );
}

function PlanSection({
  modules,
  canEdit,
  choice,
  onChoice,
  onSave,
}: {
  modules: Modules;
  canEdit: boolean;
  choice: string;
  onChoice: (value: string) => void;
  onSave: (planKey: string, from: Element) => void;
}) {
  const current = modules.planKey;
  const selected = choice === "" ? (current ?? "") : choice;
  return (
    <section className="flex flex-col gap-2" aria-labelledby="modules-plan-heading">
      <h3 id="modules-plan-heading" className="m-0 text-base font-semibold text-foreground">
        {MODULES_PLAN_HEADING}
      </h3>
      {modules.billingSetsPlan || !canEdit ? (
        <p className="m-0 text-sm text-foreground">
          {current === null ? MODULES_NO_PLAN : planName(current)}
          {modules.billingSetsPlan && (
            <span className="ml-2 text-muted-foreground">{MODULES_SET_BY_BILLING}</span>
          )}
        </p>
      ) : (
        <div className="flex flex-wrap items-end gap-3">
          <div className="w-56">
            <Select
              aria-label={MODULES_PLAN_LABEL}
              value={selected}
              onChange={(e) => onChoice(e.target.value)}
            >
              {current === null && <option value="">{MODULES_NO_PLAN}</option>}
              {modules.plans.map((plan) => (
                <option key={plan.key} value={plan.key}>
                  {planName(plan.key)}
                </option>
              ))}
            </Select>
          </div>
          <Button
            type="button"
            disabled={selected === "" || selected === current}
            onClick={(event) => onSave(selected, event.currentTarget)}
          >
            {MODULES_SET_PLAN_LABEL}
          </Button>
        </div>
      )}
    </section>
  );
}

function AddOnsSection({
  modules,
  canEdit,
  choice,
  onChoice,
  onSave,
}: {
  modules: Modules;
  canEdit: boolean;
  choice: string[] | undefined;
  onChoice: (keys: string[]) => void;
  onSave: (keys: string[], from: Element) => void;
}) {
  const held = modules.addOns.filter((a) => a.on).map((a) => a.key);
  const wanted = choice ?? held;
  const changed = wanted.length !== held.length || wanted.some((key) => !held.includes(key));
  return (
    <section className="flex flex-col gap-2" aria-labelledby="modules-add-ons-heading">
      <h3 id="modules-add-ons-heading" className="m-0 text-base font-semibold text-foreground">
        {MODULES_ADD_ONS_HEADING}
      </h3>
      {modules.addOns.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{MODULES_NO_ADD_ONS}</p>
      ) : !canEdit ? (
        <p className="m-0 text-sm text-foreground">
          {held.length === 0 ? MODULES_NONE_ON : held.join(", ")}
        </p>
      ) : (
        <div className="flex flex-col items-start gap-3">
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            {modules.addOns.map((addOn) => (
              <Checkbox
                key={addOn.key}
                label={addOn.key}
                checked={wanted.includes(addOn.key)}
                onChange={(e) =>
                  onChoice(
                    e.target.checked
                      ? [...wanted, addOn.key]
                      : wanted.filter((key) => key !== addOn.key),
                  )
                }
              />
            ))}
          </div>
          <Button
            type="button"
            disabled={!changed}
            onClick={(event) => onSave(wanted, event.currentTarget)}
          >
            {MODULES_SAVE_ADD_ONS_LABEL}
          </Button>
        </div>
      )}
    </section>
  );
}

function ExceptionsSection({
  modules,
  canEdit,
  onGrant,
  onRevoke,
}: {
  modules: Modules;
  canEdit: boolean;
  onGrant: (from: Element) => void;
  onRevoke: (key: string, from: Element) => void;
}) {
  return (
    <section className="flex flex-col gap-2" aria-labelledby="modules-exceptions-heading">
      <h3 id="modules-exceptions-heading" className="m-0 text-base font-semibold text-foreground">
        {MODULES_EXCEPTIONS_HEADING}
      </h3>
      {modules.exceptions.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{MODULES_NO_EXCEPTIONS}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {modules.exceptions.map((exception) => (
            <li
              key={exception.key}
              className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
            >
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">
                  {moduleName(exception.key)}
                </div>
                <div className="font-mono text-xs text-muted-foreground">{exception.key}</div>
                <div className="text-sm text-muted-foreground">
                  {modulesExceptionUntil(lastDay(exception.expiresAt))}
                </div>
              </div>
              {canEdit && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`${MODULES_REVOKE_LABEL} ${moduleName(exception.key)}`}
                  onClick={(event) => onRevoke(exception.key, event.currentTarget)}
                >
                  {MODULES_REVOKE_LABEL}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && (
        <div>
          <Button type="button" variant="outline" onClick={(event) => onGrant(event.currentTarget)}>
            {MODULES_GRANT_LABEL}
          </Button>
        </div>
      )}
    </section>
  );
}

type Row = Modules["communities"][number];

function cellState(row: Row, key: string): "on" | "off" | "none" {
  if (!row.allocated.includes(key)) {
    return "none";
  }
  return row.switchedOff.includes(key) ? "off" : "on";
}

function AllocationSection({
  modules,
  canEdit,
  onChange,
}: {
  modules: Modules;
  canEdit: boolean;
  onChange: (action: Action, from: Element) => void;
}) {
  const keys = modules.entitledKeys;
  const empty = modules.communities.filter((c) => c.allocated.length === 0);
  const nameOf = (row: Row) => row.name ?? row.slug;
  return (
    <section className="flex flex-col gap-3" aria-labelledby="modules-allocation-heading">
      <h3 id="modules-allocation-heading" className="m-0 text-base font-semibold text-foreground">
        {MODULES_ALLOCATION_HEADING}
      </h3>
      {modules.communities.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{MODULES_NO_COMMUNITIES}</p>
      ) : keys.length === 0 ? (
        <p className="m-0 text-sm text-muted-foreground">{MODULES_NOTHING_TO_ALLOCATE}</p>
      ) : (
        <>
          {empty.length > 0 && (
            <Alert variant="warning">
              <p className="m-0">{MODULES_EMPTY_COMMUNITY_WARNING}</p>
              <ul className="m-0 mt-1 list-disc pl-5">
                {empty.map((row) => (
                  <li key={row.id}>{nameOf(row)}</li>
                ))}
              </ul>
            </Alert>
          )}
          <div
            tabIndex={keys.length > WIDE_TABLE_KEYS ? 0 : undefined}
            role={keys.length > WIDE_TABLE_KEYS ? "region" : undefined}
            aria-label={keys.length > WIDE_TABLE_KEYS ? MODULES_SCROLL_LABEL : undefined}
            className={keys.length > WIDE_TABLE_KEYS ? "overflow-x-auto" : undefined}
          >
            <DataTable
              aria-label={MODULES_TABLE_LABEL}
              {...(keys.length > WIDE_TABLE_KEYS ? { className: "min-w-max" } : {})}
              rows={modules.communities}
              rowKey={(row) => row.id}
              columns={[
                {
                  key: "community",
                  header: MODULES_COMMUNITY_COLUMN,
                  primary: true,
                  render: (row) => nameOf(row),
                },
                ...keys.map((key) => ({
                  key,
                  header: moduleName(key),
                  stacked: true,
                  render: (row: Row) => {
                    const state = cellState(row, key);
                    const label = moduleName(key);
                    return (
                      <div className="flex flex-wrap items-center justify-between gap-2 sm:justify-start">
                        <span className="text-sm">
                          {state === "on"
                            ? MODULES_STATE_ON
                            : state === "off"
                              ? MODULES_STATE_SWITCHED_OFF
                              : MODULES_STATE_NOT_ALLOCATED}
                        </span>
                        {canEdit && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            aria-label={modulesCellLabel(
                              state === "none" ? MODULES_ALLOCATE_BUTTON : MODULES_REMOVE_BUTTON,
                              label,
                              nameOf(row),
                            )}
                            onClick={(event) =>
                              onChange(
                                {
                                  kind: "allocation",
                                  communityId: row.id,
                                  communityName: nameOf(row),
                                  key,
                                  allocated: state === "none",
                                },
                                event.currentTarget,
                              )
                            }
                          >
                            {state === "none" ? MODULES_ALLOCATE_BUTTON : MODULES_REMOVE_BUTTON}
                          </Button>
                        )}
                      </div>
                    );
                  },
                })),
              ]}
            />
          </div>
        </>
      )}
    </section>
  );
}
