import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { CircleAlert, CircleCheck, Folder, Plus, Search, UsersRound } from "lucide-react";
import {
  Alert,
  Button,
  EmptyState,
  Input,
  Panel,
  Select,
  StatCard,
  StatusBadge,
} from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import { kindLabel } from "./community-data.js";
import { formatDate } from "./dates.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import {
  DIRECTORY_ACTIVE_LABEL,
  DIRECTORY_BILLING_FILTER_ALL,
  DIRECTORY_BILLING_FILTER_LABEL,
  DIRECTORY_BILLING_FILTER_STATES,
  DIRECTORY_BILLING_LABELS,
  DIRECTORY_BILLING_NOT_SET_UP,
  DIRECTORY_COLUMN_BILLING,
  DIRECTORY_COLUMN_COMMUNITIES,
  DIRECTORY_COLUMN_CREATED,
  DIRECTORY_COLUMN_PLAN,
  DIRECTORY_COLUMN_KIND,
  DIRECTORY_COLUMN_ORGANISATION,
  DIRECTORY_COLUMN_REGION,
  DIRECTORY_COLUMN_STATUS,
  DIRECTORY_COLUMN_TYPE,
  DIRECTORY_EMPTY_MESSAGE,
  DIRECTORY_FORBIDDEN_MESSAGE,
  DIRECTORY_INTRO_MESSAGE,
  directoryListHeading,
  directoryPlanText,
  directoryReadOnlyCount,
  DIRECTORY_HEADING,
  DIRECTORY_LOAD_ERROR_MESSAGE,
  DIRECTORY_LOADING_MESSAGE,
  DIRECTORY_NEW_COMMUNITY_LABEL,
  DIRECTORY_NO_MATCH_MESSAGE,
  DIRECTORY_NO_NAME_MESSAGE,
  DIRECTORY_NOT_RECORDED,
  DIRECTORY_SEARCH_LABEL,
  DIRECTORY_SEARCH_PLACEHOLDER,
  DIRECTORY_STAT_COMMUNITIES_LABEL,
  DIRECTORY_STAT_ORGANISATIONS_LABEL,
  DIRECTORY_STAT_SUSPENDED_LABEL,
  DIRECTORY_STAT_TRUNCATED_HINT,
  DIRECTORY_STATUS_FILTER_ALL,
  DIRECTORY_STATUS_FILTER_LABEL,
  DIRECTORY_STATUS_FILTER_SUSPENDED,
  DIRECTORY_SUSPENDED_LABEL,
  DIRECTORY_TABLE_CAPTION,
  DIRECTORY_TYPE_FILTER_ALL,
  DIRECTORY_TYPE_FILTER_LABEL,
  DIRECTORY_TRUNCATED_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
} from "./messages.js";
import type { SessionClient } from "./session.js";

export type DirectoryCommunity = {
  id: string;
  slug: string;
  name: string | null;
  typeKey: string;
  typeLabel: string;
  suspended: boolean;
};

export type DirectoryBilling = {
  state: string;
  planLookupKey: string | null;
  quantity: number | null;
};

export type DirectoryOrganisation = {
  id: string;
  slug: string;
  name: string | null;
  kind: string;
  region: string;
  // Null (or missing from an older answer) for an organisation with no recorded creation date.
  createdAt?: string | null;
  // Only in the answer for an operator who holds `ops.billing.view`. Null: no billing account.
  billing?: DirectoryBilling | null;
  communities: DirectoryCommunity[];
};

export type DirectoryData = {
  organisations: DirectoryOrganisation[];
  truncated: boolean;
};

function isObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null;
}

export function isDirectoryResponse(value: unknown): value is DirectoryData {
  if (!isObject(value)) return false;
  if (typeof value.truncated !== "boolean") return false;
  if (!Array.isArray(value.organisations)) return false;
  for (const org of value.organisations) {
    if (!isObject(org)) return false;
    if (typeof org.id !== "string") return false;
    if (typeof org.slug !== "string") return false;
    if (org.name !== null && typeof org.name !== "string") return false;
    if (typeof org.kind !== "string") return false;
    if (typeof org.region !== "string") return false;
    if (
      org.createdAt !== undefined &&
      org.createdAt !== null &&
      typeof org.createdAt !== "string"
    ) {
      return false;
    }
    if (org.billing !== undefined && org.billing !== null) {
      const billing = org.billing;
      if (!isObject(billing)) return false;
      if (typeof billing.state !== "string") return false;
      if (billing.planLookupKey !== null && typeof billing.planLookupKey !== "string") return false;
      if (billing.quantity !== null && typeof billing.quantity !== "number") return false;
    }
    if (!Array.isArray(org.communities)) return false;
    for (const comm of org.communities) {
      if (!isObject(comm)) return false;
      if (typeof comm.id !== "string") return false;
      if (typeof comm.slug !== "string") return false;
      if (comm.name !== null && typeof comm.name !== "string") return false;
      if (typeof comm.typeKey !== "string") return false;
      if (typeof comm.typeLabel !== "string") return false;
      if (typeof comm.suspended !== "boolean") return false;
    }
  }
  return true;
}

export type DirectoryProps = {
  sessionClient?: SessionClient;
};

type DirectoryState =
  | { status: "loading" }
  | { status: "loaded"; data: DirectoryData }
  | { status: "forbidden" }
  | { status: "failed" };

export function Directory({ sessionClient: propSessionClient }: DirectoryProps = {}) {
  const auth = useAuthState();
  const sessionClient = propSessionClient ?? auth.sessionClient;
  const { ended, communityCaps, canViewBilling } = auth;
  const navigate = useNavigate();
  usePageTitle(DIRECTORY_HEADING);
  useFocusHeading();

  const [state, setState] = useState<DirectoryState>({ status: "loading" });
  const [typeFilter, setTypeFilter] = useState("");
  const [suspendedOnly, setSuspendedOnly] = useState(false);
  const [search, setSearch] = useState("");
  const [billingFilter, setBillingFilter] = useState("");

  const loadDirectory = useCallback(async () => {
    if (!sessionClient) {
      setState({ status: "failed" });
      return;
    }
    setState({ status: "loading" });
    const res = await sessionClient.authedGet("/v1/ops/directory");
    if (res.kind === "ended") {
      ended();
      void navigate("/sign-in");
      return;
    }
    if (res.kind === "response") {
      if (res.status === 200 && isDirectoryResponse(res.body)) {
        setState({ status: "loaded", data: res.body });
        return;
      }
      if (res.status === 403) {
        setState({ status: "forbidden" });
        return;
      }
    }
    setState({ status: "failed" });
  }, [sessionClient, ended, navigate]);

  useEffect(() => {
    void loadDirectory();
  }, [loadDirectory]);

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{DIRECTORY_INTRO_MESSAGE}</p>
      {state.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {DIRECTORY_LOADING_MESSAGE}
        </p>
      )}
      {state.status === "forbidden" && (
        <Alert role="alert" variant="destructive">
          {DIRECTORY_FORBIDDEN_MESSAGE}
        </Alert>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {DIRECTORY_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void loadDirectory()}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {state.status === "loaded" && (
        <LoadedDirectory
          data={state.data}
          typeFilter={typeFilter}
          onTypeFilter={setTypeFilter}
          suspendedOnly={suspendedOnly}
          onSuspendedOnly={setSuspendedOnly}
          search={search}
          onSearch={setSearch}
          showBilling={canViewBilling === true}
          billingFilter={billingFilter}
          onBillingFilter={setBillingFilter}
          canCreate={communityCaps?.create === true}
          onCreate={() => void navigate("/communities/new")}
        />
      )}
    </div>
  );
}

type LoadedProps = {
  data: DirectoryData;
  typeFilter: string;
  onTypeFilter: (value: string) => void;
  suspendedOnly: boolean;
  onSuspendedOnly: (value: boolean) => void;
  search: string;
  onSearch: (value: string) => void;
  // Whether the operator holds `ops.billing.view`: the Billing and Plan columns, the Billing filter
  // and the read-only count are shown only then.
  showBilling: boolean;
  billingFilter: string;
  onBillingFilter: (value: string) => void;
  canCreate: boolean;
  onCreate: () => void;
};

function LoadedDirectory({
  data,
  typeFilter,
  onTypeFilter,
  suspendedOnly,
  onSuspendedOnly,
  search,
  onSearch,
  showBilling,
  billingFilter,
  onBillingFilter,
  canCreate,
  onCreate,
}: LoadedProps) {
  // The search and the filters work over the loaded list, in the browser.
  const types = new Map<string, string>();
  let communityCount = 0;
  let suspendedCount = 0;
  for (const org of data.organisations) {
    for (const community of org.communities) {
      types.set(community.typeKey, community.typeLabel);
      communityCount += 1;
      if (community.suspended) suspendedCount += 1;
    }
  }
  const needle = search.trim().toLowerCase();
  // An organisation with no billing account is "Not set up", the same as one with no subscription.
  const billingStateOf = (org: DirectoryOrganisation): string => org.billing?.state ?? "none";
  const readOnlyCount = showBilling
    ? data.organisations.filter((org) => billingStateOf(org) === "read_only").length
    : 0;
  const rows = data.organisations
    .filter(
      (org) =>
        needle === "" ||
        (org.name ?? "").toLowerCase().includes(needle) ||
        org.slug.toLowerCase().includes(needle),
    )
    .filter((org) => !showBilling || billingFilter === "" || billingStateOf(org) === billingFilter)
    .map((org) => ({
      org,
      communities: org.communities.filter(
        (c) => (typeFilter === "" || c.typeKey === typeFilter) && (!suspendedOnly || c.suspended),
      ),
    }))
    .filter(
      (row) =>
        row.communities.length > 0 ||
        (typeFilter === "" && !suspendedOnly && row.org.communities.length === 0),
    );
  const hintProps = data.truncated ? { hint: DIRECTORY_STAT_TRUNCATED_HINT } : {};

  return (
    <>
      <div className="grid gap-4 sm:grid-cols-3">
        <StatCard
          label={DIRECTORY_STAT_ORGANISATIONS_LABEL}
          value={data.organisations.length}
          tone="teal"
          icon={<Folder className="size-5" />}
          {...hintProps}
        />
        <StatCard
          label={DIRECTORY_STAT_COMMUNITIES_LABEL}
          value={communityCount}
          tone="blue"
          icon={<UsersRound className="size-5" />}
          {...hintProps}
        />
        <StatCard
          label={DIRECTORY_STAT_SUSPENDED_LABEL}
          value={suspendedCount}
          tone="rose"
          icon={<CircleAlert className="size-5" />}
          {...hintProps}
        />
      </div>
      {data.truncated && (
        <p className="text-sm text-muted-foreground">{DIRECTORY_TRUNCATED_MESSAGE}</p>
      )}
      {readOnlyCount > 0 && (
        <p className="m-0 text-sm">
          <button
            type="button"
            className="font-medium text-destructive underline"
            onClick={() => onBillingFilter("read_only")}
          >
            {directoryReadOnlyCount(readOnlyCount)}
          </button>
        </p>
      )}
      {data.organisations.length === 0 ? (
        <div className="rounded-lg border border-border bg-card">
          <EmptyState message={DIRECTORY_EMPTY_MESSAGE} />
        </div>
      ) : (
        <Panel
          flush
          title={directoryListHeading(data.organisations.length)}
          actions={
            canCreate ? (
              <Button type="button" onClick={onCreate}>
                <Plus aria-hidden="true" />
                {DIRECTORY_NEW_COMMUNITY_LABEL}
              </Button>
            ) : undefined
          }
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
            <div className="relative min-w-56 flex-1">
              <Search
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                type="search"
                autoComplete="off"
                aria-label={DIRECTORY_SEARCH_LABEL}
                placeholder={DIRECTORY_SEARCH_PLACEHOLDER}
                className="pl-9"
                value={search}
                onChange={(e) => onSearch(e.target.value)}
              />
            </div>
            <div className="w-full sm:w-44">
              <Select
                aria-label={DIRECTORY_TYPE_FILTER_LABEL}
                value={typeFilter}
                onChange={(e) => onTypeFilter(e.target.value)}
              >
                <option value="">{DIRECTORY_TYPE_FILTER_ALL}</option>
                {[...types].map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </Select>
            </div>
            {showBilling && (
              <div className="w-full sm:w-44">
                <Select
                  aria-label={DIRECTORY_BILLING_FILTER_LABEL}
                  value={billingFilter}
                  onChange={(e) => onBillingFilter(e.target.value)}
                >
                  <option value="">{DIRECTORY_BILLING_FILTER_ALL}</option>
                  {DIRECTORY_BILLING_FILTER_STATES.map((state) => (
                    <option key={state} value={state}>
                      {DIRECTORY_BILLING_LABELS[state]}
                    </option>
                  ))}
                </Select>
              </div>
            )}
            <div className="w-full sm:w-44">
              <Select
                aria-label={DIRECTORY_STATUS_FILTER_LABEL}
                value={suspendedOnly ? "suspended" : ""}
                onChange={(e) => onSuspendedOnly(e.target.value === "suspended")}
              >
                <option value="">{DIRECTORY_STATUS_FILTER_ALL}</option>
                <option value="suspended">{DIRECTORY_STATUS_FILTER_SUSPENDED}</option>
              </Select>
            </div>
          </div>
          {rows.length === 0 ? (
            <p role="status" className="m-0 px-4 py-6 text-sm text-muted-foreground">
              {DIRECTORY_NO_MATCH_MESSAGE}
            </p>
          ) : (
            <div className="relative overflow-x-auto" data-testid="directory-scroll">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">{DIRECTORY_TABLE_CAPTION}</caption>
                <thead className="border-b border-border text-[13px] font-semibold text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_ORGANISATION}
                    </th>
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_KIND}
                    </th>
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_REGION}
                    </th>
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_COMMUNITIES}
                    </th>
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_TYPE}
                    </th>
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_STATUS}
                    </th>
                    {showBilling && (
                      <>
                        <th scope="col" className="px-4 py-2 font-semibold">
                          {DIRECTORY_COLUMN_BILLING}
                        </th>
                        <th scope="col" className="px-4 py-2 font-semibold">
                          {DIRECTORY_COLUMN_PLAN}
                        </th>
                      </>
                    )}
                    <th scope="col" className="px-4 py-2 font-semibold">
                      {DIRECTORY_COLUMN_CREATED}
                    </th>
                  </tr>
                </thead>
                {rows.map(({ org, communities }) => {
                  // One row per community. Later rows of an organisation repeat its cells for
                  // screen readers only, so every cell still has its row's context.
                  const lines = communities.length > 0 ? communities : [null];
                  return (
                    <tbody
                      key={org.id}
                      className="border-b border-border align-top last:border-b-0"
                    >
                      {lines.map((c, index) => {
                        const first = index === 0;
                        const hide = first ? "" : "sr-only";
                        return (
                          <tr key={c?.id ?? "none"}>
                            <td className="px-4 py-2 font-medium text-foreground">
                              {first ? (
                                <>
                                  <a href={`#/organisations/${org.id}`} className="underline">
                                    {org.name ?? org.slug}
                                  </a>
                                  <span
                                    className={`block text-xs font-normal text-muted-foreground ${org.name !== null ? "font-mono" : ""}`}
                                  >
                                    {org.name !== null ? org.slug : DIRECTORY_NO_NAME_MESSAGE}
                                  </span>
                                </>
                              ) : (
                                <span className="sr-only">{org.name ?? org.slug}</span>
                              )}
                            </td>
                            <td className="px-4 py-2 text-foreground">
                              <span className={hide}>{kindLabel(org.kind)}</span>
                            </td>
                            <td className="px-4 py-2 text-foreground">
                              <span className={hide}>{org.region}</span>
                            </td>
                            <td className="px-4 py-2 text-foreground">
                              {c !== null && (
                                <>
                                  <span className="font-medium">{c.name ?? c.slug}</span>
                                  <span
                                    className={`block text-xs text-muted-foreground ${c.name !== null ? "font-mono" : ""}`}
                                  >
                                    {c.name !== null ? c.slug : DIRECTORY_NO_NAME_MESSAGE}
                                  </span>
                                </>
                              )}
                            </td>
                            <td className="px-4 py-2 text-foreground">{c?.typeLabel}</td>
                            <td className="px-4 py-2 text-foreground">
                              {c?.suspended === true && (
                                <StatusBadge tone="danger">
                                  <CircleAlert aria-hidden="true" className="size-3.5" />
                                  {DIRECTORY_SUSPENDED_LABEL}
                                </StatusBadge>
                              )}
                              {c?.suspended === false && (
                                <StatusBadge tone="success">
                                  <CircleCheck aria-hidden="true" className="size-3.5" />
                                  {DIRECTORY_ACTIVE_LABEL}
                                </StatusBadge>
                              )}
                            </td>
                            {showBilling && (
                              <>
                                <td className="px-4 py-2 text-foreground">
                                  <span className={hide}>
                                    {org.billing === undefined || org.billing === null
                                      ? DIRECTORY_BILLING_NOT_SET_UP
                                      : (DIRECTORY_BILLING_LABELS[org.billing.state] ??
                                        org.billing.state)}
                                  </span>
                                </td>
                                <td className="px-4 py-2 text-foreground">
                                  <span className={hide}>
                                    {org.billing === undefined || org.billing === null
                                      ? ""
                                      : directoryPlanText(
                                          org.billing.planLookupKey,
                                          org.billing.quantity,
                                        )}
                                  </span>
                                </td>
                              </>
                            )}
                            <td className="px-4 py-2 text-foreground">
                              <span className={hide}>
                                {org.createdAt === undefined || org.createdAt === null
                                  ? DIRECTORY_NOT_RECORDED
                                  : formatDate(org.createdAt, DIRECTORY_NOT_RECORDED)}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  );
                })}
              </table>
            </div>
          )}
        </Panel>
      )}
    </>
  );
}
