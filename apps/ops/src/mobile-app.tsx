import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router";
import {
  AU_STATES,
  type AppListingStatus,
  type OpsAppDetail,
  type OpsAppListing,
} from "@community-hub/contracts/app-registry";
import {
  Alert,
  Button,
  Checkbox,
  DataTable,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  StatusBadge,
  type DataTableColumn,
} from "@community-hub/ui";

import { AppForm } from "./app-form.js";
import { readApp, readEligible, readListings, type EligibleCommunity } from "./apps-data.js";
import { useAuthState } from "./auth-state.js";
import { useFocusHeading } from "./focus.js";
import {
  APP_BACK_LABEL,
  APP_LOAD_ERROR_MESSAGE,
  APP_NOT_FOUND_MESSAGE,
  BAD_REQUEST_MESSAGE,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  LISTING_ADD_DESCRIPTION,
  LISTING_ADD_HEADING,
  LISTING_CANCEL_LABEL,
  LISTING_CHOOSE_LABEL,
  LISTING_CONFLICT_MESSAGE,
  LISTING_COORDINATE_HINT,
  LISTING_COORDINATE_INVALID_MESSAGE,
  LISTING_COORDINATE_PAIR_MESSAGE,
  LISTING_EDIT_LABEL,
  LISTING_ENTITLEMENT_MESSAGE,
  LISTING_FEATURED_FLAG,
  LISTING_FEATURED_LABEL,
  LISTING_FORM_COMMUNITY_LABEL,
  LISTING_FORM_HEADING,
  LISTING_LATITUDE_LABEL,
  LISTING_LOCATION_MESSAGE,
  LISTING_LONGITUDE_LABEL,
  LISTING_NOT_ELIGIBLE_MESSAGE,
  LISTING_POSTCODE_INVALID_MESSAGE,
  LISTING_POSTCODE_LABEL,
  LISTING_SAVE_LABEL,
  LISTING_SAVED_MESSAGE,
  LISTING_SEARCH_ERROR_MESSAGE,
  LISTING_SEARCH_HINT,
  LISTING_SEARCH_LABEL,
  LISTING_SEARCH_LABEL_BUTTON,
  LISTING_SEARCH_NONE_MESSAGE,
  LISTING_SORT_HINT,
  LISTING_SORT_INVALID_MESSAGE,
  LISTING_SORT_LABEL,
  LISTING_STATE_LABEL,
  LISTING_STATE_NONE,
  LISTING_STATUS_LABEL,
  LISTING_STATUS_LABELS,
  LISTING_STREET_HINT,
  LISTING_STREET_LABEL,
  LISTING_SUBURB_LABEL,
  LISTING_SUSPENDED_MESSAGE,
  LISTING_VERIFIED_FLAG,
  LISTING_VERIFIED_LABEL,
  LISTINGS_COLUMN_ACTION,
  LISTINGS_COLUMN_COMMUNITY,
  LISTINGS_COLUMN_FLAGS,
  LISTINGS_COLUMN_PLACE,
  LISTINGS_COLUMN_STATUS,
  LISTINGS_COLUMN_TYPE,
  LISTINGS_FILTER_ALL,
  LISTINGS_FILTER_LABEL,
  LISTINGS_HEADING,
  LISTINGS_LOAD_ERROR_MESSAGE,
  LISTINGS_TABLE_CAPTION,
  LOADING_MESSAGE,
  LOST_ANSWER_MESSAGE,
  NO_LISTINGS_MESSAGE,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { errorProp, NoticeAlert, useNotice } from "./notice.js";
import { errorCode, TICKET_PATTERN } from "./operator-form.js";
import { usePageTitle } from "./page-title.js";

const GET_PATH = "/v1/ops/apps/get";
const LISTINGS_PATH = "/v1/ops/apps/listings/list";
const ELIGIBLE_PATH = "/v1/ops/apps/listings/eligible";
const SET_PATH = "/v1/ops/apps/listings/set";

const STATUS_TONE = { draft: "neutral", live: "success", hidden: "warning" } as const;

type AppState =
  | { status: "loading" }
  | { status: "loaded"; app: OpsAppDetail }
  | { status: "missing" }
  | { status: "failed" };

type ListingsState =
  { status: "loading" } | { status: "loaded"; listings: OpsAppListing[] } | { status: "failed" };

// What the listing form edits: an existing listing, or a new one for a chosen community.
type Editing = {
  communityId: string;
  communityName: string;
  version: number | null;
  listing: OpsAppListing | undefined;
};

export function MobileApp() {
  const { appId = "" } = useParams();
  const { sessionClient, ended, canManageApps } = useAuthState();
  const navigate = useNavigate();
  usePageTitle("Mobile app");
  useFocusHeading();
  const manage = canManageApps === true;
  const { notice, say, noticeId, noticeRef } = useNotice();

  const [appState, setAppState] = useState<AppState>({ status: "loading" });
  const [listingsState, setListingsState] = useState<ListingsState>({ status: "loading" });
  const [filter, setFilter] = useState<"" | AppListingStatus>("");
  const [editing, setEditing] = useState<Editing | undefined>(undefined);

  const loadApp = useCallback(async () => {
    if (!sessionClient) {
      setAppState({ status: "failed" });
      return;
    }
    const res = await sessionClient.authedPost(GET_PATH, { appId });
    if (res.kind === "ended") {
      ended();
      void navigate("/sign-in");
      return;
    }
    if (res.kind === "response" && res.status === 404) {
      setAppState({ status: "missing" });
      return;
    }
    const app = res.kind === "response" && res.status === 200 ? readApp(res.body) : undefined;
    setAppState(app === undefined ? { status: "failed" } : { status: "loaded", app });
  }, [sessionClient, ended, navigate, appId]);

  const loadListings = useCallback(async () => {
    if (!sessionClient) {
      setListingsState({ status: "failed" });
      return;
    }
    const res = await sessionClient.authedPost(LISTINGS_PATH, {
      appId,
      ...(filter === "" ? {} : { status: filter }),
    });
    if (res.kind === "ended") {
      ended();
      void navigate("/sign-in");
      return;
    }
    const listings =
      res.kind === "response" && res.status === 200 ? readListings(res.body) : undefined;
    setListingsState(
      listings === undefined ? { status: "failed" } : { status: "loaded", listings },
    );
  }, [sessionClient, ended, navigate, appId, filter]);

  useEffect(() => {
    void loadApp();
  }, [loadApp]);
  useEffect(() => {
    void loadListings();
  }, [loadListings]);

  if (appState.status === "loading") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {LOADING_MESSAGE}
      </p>
    );
  }
  if (appState.status === "missing" || appState.status === "failed") {
    return (
      <div className="flex flex-col gap-4">
        <Alert role="alert" variant="destructive">
          {appState.status === "missing" ? APP_NOT_FOUND_MESSAGE : APP_LOAD_ERROR_MESSAGE}
        </Alert>
        <p className="m-0 text-sm">
          <Link to="/apps" className="underline underline-offset-4">
            {APP_BACK_LABEL}
          </Link>
        </p>
      </div>
    );
  }

  const app = appState.app;
  const columns: DataTableColumn<OpsAppListing>[] = [
    {
      key: "community",
      header: LISTINGS_COLUMN_COMMUNITY,
      primary: true,
      render: (l) => l.communityName,
    },
    { key: "type", header: LISTINGS_COLUMN_TYPE, render: (l) => l.typeLabel },
    {
      key: "status",
      header: LISTINGS_COLUMN_STATUS,
      render: (l) => (
        <StatusBadge tone={STATUS_TONE[l.status]}>
          {LISTING_STATUS_LABELS[l.status] ?? l.status}
        </StatusBadge>
      ),
    },
    {
      key: "place",
      header: LISTINGS_COLUMN_PLACE,
      render: (l) =>
        l.suburb === null ? "" : `${l.suburb}${l.state === null ? "" : `, ${l.state}`}`,
    },
    {
      key: "flags",
      header: LISTINGS_COLUMN_FLAGS,
      render: (l) =>
        [l.featured ? LISTING_FEATURED_FLAG : "", l.verified ? LISTING_VERIFIED_FLAG : ""]
          .filter((flag) => flag !== "")
          .join(", "),
    },
    ...(manage
      ? [
          {
            key: "action",
            header: LISTINGS_COLUMN_ACTION,
            srHeader: true,
            render: (l: OpsAppListing) => (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setEditing({
                    communityId: l.communityId,
                    communityName: l.communityName,
                    version: l.version,
                    listing: l,
                  })
                }
              >
                {LISTING_EDIT_LABEL}
                <span className="sr-only"> {l.communityName}</span>
              </Button>
            ),
          },
        ]
      : []),
  ];

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-sm">
        <Link to="/apps" className="underline underline-offset-4">
          {APP_BACK_LABEL}
        </Link>
      </p>
      <p className="m-0 text-lg font-semibold">{app.name}</p>
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      <AppForm
        key={app.version}
        app={app}
        readOnly={!manage}
        onSaved={() => {
          void loadApp();
        }}
      />
      <Panel
        flush
        title={LISTINGS_HEADING}
        actions={
          <label className="flex items-center gap-2 text-sm">
            <span>{LISTINGS_FILTER_LABEL}</span>
            <Select
              value={filter}
              onChange={(e) => setFilter(e.target.value as "" | AppListingStatus)}
            >
              <option value="">{LISTINGS_FILTER_ALL}</option>
              {Object.entries(LISTING_STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </label>
        }
      >
        {listingsState.status === "loading" && (
          <p role="status" className="m-4 text-sm text-muted-foreground">
            {LOADING_MESSAGE}
          </p>
        )}
        {listingsState.status === "failed" && (
          <div className="flex flex-col gap-3 p-4">
            <Alert role="alert" variant="destructive">
              {LISTINGS_LOAD_ERROR_MESSAGE}
            </Alert>
            <div>
              <Button type="button" onClick={() => void loadListings()}>
                {TRY_AGAIN_BUTTON_LABEL}
              </Button>
            </div>
          </div>
        )}
        {listingsState.status === "loaded" &&
          (listingsState.listings.length === 0 ? (
            <EmptyState message={NO_LISTINGS_MESSAGE} />
          ) : (
            <DataTable
              aria-label={LISTINGS_TABLE_CAPTION}
              columns={columns}
              rows={listingsState.listings}
              rowKey={(l) => l.id}
            />
          ))}
      </Panel>
      {manage && editing === undefined && (
        <AddCommunity appId={app.id} onChoose={(c) => setEditing(c)} />
      )}
      {manage && editing !== undefined && (
        <ListingForm
          key={`${editing.communityId}:${editing.version ?? 0}`}
          appId={app.id}
          editing={editing}
          onDone={() => {
            setEditing(undefined);
            say(LISTING_SAVED_MESSAGE, "success");
            void loadListings();
          }}
          onCancel={() => setEditing(undefined)}
        />
      )}
    </div>
  );
}

function AddCommunity({
  appId,
  onChoose,
}: {
  appId: string;
  onChoose: (editing: Editing) => void;
}) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<EligibleCommunity[] | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  const [isPending, setIsPending] = useState(false);

  const run = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !sessionClient || search.trim() === "") return;
    setIsPending(true);
    setFailed(false);
    try {
      const res = await sessionClient.authedPost(ELIGIBLE_PATH, { appId, search: search.trim() });
      if (res.kind === "ended") {
        ended();
        void navigate("/sign-in");
        return;
      }
      const found =
        res.kind === "response" && res.status === 200 ? readEligible(res.body) : undefined;
      if (found === undefined) {
        setFailed(true);
        setResults(undefined);
      } else {
        setResults(found);
      }
    } finally {
      setIsPending(false);
    }
  };

  return (
    <Panel title={LISTING_ADD_HEADING} description={LISTING_ADD_DESCRIPTION}>
      <form noValidate onSubmit={(e) => void run(e)} className="flex flex-col gap-3">
        <Field label={LISTING_SEARCH_LABEL} help={LISTING_SEARCH_HINT}>
          <Input
            type="search"
            autoComplete="off"
            value={search}
            disabled={isPending}
            onChange={(e) => setSearch(e.target.value)}
          />
        </Field>
        <div>
          <Button type="submit" disabled={isPending}>
            {LISTING_SEARCH_LABEL_BUTTON}
          </Button>
        </div>
      </form>
      {failed && (
        <Alert role="alert" variant="destructive" className="mt-3">
          {LISTING_SEARCH_ERROR_MESSAGE}
        </Alert>
      )}
      {results !== undefined && results.length === 0 && (
        <p role="status" className="mt-3 mb-0 text-sm text-muted-foreground">
          {LISTING_SEARCH_NONE_MESSAGE}
        </p>
      )}
      {results !== undefined && results.length > 0 && (
        <ul className="m-0 mt-3 flex list-none flex-col gap-2 p-0">
          {results.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>
                {c.name} <span className="text-muted-foreground">({c.typeLabel})</span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  onChoose({
                    communityId: c.id,
                    communityName: c.name,
                    version: null,
                    listing: undefined,
                  })
                }
              >
                {LISTING_CHOOSE_LABEL}
                <span className="sr-only"> {c.name}</span>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

type ListingErrors = Partial<
  Record<
    "status" | "sort" | "suburb" | "state" | "postcode" | "latitude" | "longitude" | "ticket",
    string
  >
>;

function numberOrNull(text: string): number | null | "bad" {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : "bad";
}

function ListingForm({
  appId,
  editing,
  onDone,
  onCancel,
}: {
  appId: string;
  editing: Editing;
  onDone: () => void;
  onCancel: () => void;
}) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  const { notice, say, noticeId, noticeRef } = useNotice();
  const l = editing.listing;
  const headingRef = useRef<HTMLHeadingElement>(null);
  // The form opens below the table: move to it.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const [status, setStatus] = useState<AppListingStatus>(l?.status ?? "draft");
  const [featured, setFeatured] = useState(l?.featured ?? false);
  const [verified, setVerified] = useState(l?.verified ?? false);
  const [sort, setSort] = useState(String(l?.sortOrder ?? 0));
  const [suburb, setSuburb] = useState(l?.suburb ?? "");
  const [state, setState] = useState(l?.state ?? "");
  const [postcode, setPostcode] = useState(l?.postcode ?? "");
  const [street, setStreet] = useState(l?.streetAddress ?? "");
  const [latitude, setLatitude] = useState(
    l?.latitude === null || l === undefined ? "" : String(l.latitude),
  );
  const [longitude, setLongitude] = useState(
    l?.longitude === null || l === undefined ? "" : String(l.longitude),
  );
  const [ticket, setTicket] = useState("");
  const [errors, setErrors] = useState<ListingErrors>({});
  const [isPending, setIsPending] = useState(false);
  const refs = useRef<Partial<Record<keyof ListingErrors, HTMLElement | null>>>({});
  const track = (field: keyof ListingErrors) => (element: HTMLElement | null) => {
    refs.current[field] = element;
  };

  useEffect(() => {
    const order: Array<keyof ListingErrors> = [
      "sort",
      "suburb",
      "state",
      "postcode",
      "latitude",
      "longitude",
      "ticket",
    ];
    const first = order.find((field) => errors[field] !== undefined);
    if (first) refs.current[first]?.focus();
  }, [errors]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !sessionClient) return;
    const found: ListingErrors = {};
    const sortOrder = Number(sort);
    if (!/^[0-9]{1,4}$/.test(sort.trim()) || !Number.isInteger(sortOrder)) {
      found.sort = LISTING_SORT_INVALID_MESSAGE;
    }
    if (postcode.trim() !== "" && !/^[0-9]{4}$/.test(postcode.trim())) {
      found.postcode = LISTING_POSTCODE_INVALID_MESSAGE;
    }
    const lat = numberOrNull(latitude);
    const lng = numberOrNull(longitude);
    if (lat === "bad" || (lat !== null && (lat < -90 || lat > 90))) {
      found.latitude = LISTING_COORDINATE_INVALID_MESSAGE;
    }
    if (lng === "bad" || (lng !== null && (lng < -180 || lng > 180))) {
      found.longitude = LISTING_COORDINATE_INVALID_MESSAGE;
    }
    if (!found.latitude && !found.longitude && (lat === null) !== (lng === null)) {
      found.longitude = LISTING_COORDINATE_PAIR_MESSAGE;
    }
    if (!TICKET_PATTERN.test(ticket.trim())) found.ticket = TICKET_INVALID_MESSAGE;
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setIsPending(true);
    try {
      const res = await sessionClient.authedPost(SET_PATH, {
        ticketReference: ticket.trim(),
        appId,
        communityId: editing.communityId,
        version: editing.version,
        status,
        featured,
        sortOrder,
        suburb: suburb.trim() === "" ? null : suburb.trim(),
        state: state === "" ? null : state,
        postcode: postcode.trim() === "" ? null : postcode.trim(),
        streetAddress: street.trim() === "" ? null : street.trim(),
        latitude: lat === "bad" ? null : lat,
        longitude: lng === "bad" ? null : lng,
        verified,
      });
      if (res.kind === "ended") {
        ended();
        void navigate("/sign-in");
        return;
      }
      if (res.kind !== "response") {
        say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 200) {
        onDone();
        return;
      }
      const code = errorCode(res.body);
      if (code === "entitlement_missing") say(LISTING_ENTITLEMENT_MESSAGE, "error");
      else if (code === "community_suspended") say(LISTING_SUSPENDED_MESSAGE, "error");
      else if (code === "location_required") say(LISTING_LOCATION_MESSAGE, "error");
      else if (code === "community_not_eligible") say(LISTING_NOT_ELIGIBLE_MESSAGE, "error");
      else if (code === "version_conflict") say(LISTING_CONFLICT_MESSAGE, "error");
      else if (res.status === 400) say(BAD_REQUEST_MESSAGE, "error");
      else if (res.status === 403) say(FORBIDDEN_MESSAGE, "error");
      else if (res.status === 503) say(UNAVAILABLE_MESSAGE, "error");
      else say(GENERIC_ERROR_MESSAGE, "error");
    } finally {
      setIsPending(false);
    }
  };

  return (
    <Panel
      title={`${LISTING_FORM_HEADING}: ${editing.communityName}`}
      headingRef={headingRef}
      headingTabIndex={-1}
    >
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
        <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 text-sm">
          <dt className="text-muted-foreground">{LISTING_FORM_COMMUNITY_LABEL}</dt>
          <dd className="m-0">{editing.communityName}</dd>
        </dl>
        <Field label={LISTING_STATUS_LABEL}>
          <Select
            value={status}
            disabled={isPending}
            onChange={(e) => setStatus(e.target.value as AppListingStatus)}
          >
            {Object.entries(LISTING_STATUS_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Checkbox
          label={LISTING_FEATURED_LABEL}
          checked={featured}
          disabled={isPending}
          onChange={(e) => setFeatured(e.target.checked)}
        />
        <Checkbox
          label={LISTING_VERIFIED_LABEL}
          checked={verified}
          disabled={isPending}
          onChange={(e) => setVerified(e.target.checked)}
        />
        <Field label={LISTING_SORT_LABEL} help={LISTING_SORT_HINT} {...errorProp(errors.sort)}>
          <Input
            ref={track("sort")}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={sort}
            disabled={isPending}
            onChange={(e) => setSort(e.target.value)}
          />
        </Field>
        <Field label={LISTING_SUBURB_LABEL}>
          <Input
            ref={track("suburb")}
            type="text"
            autoComplete="off"
            value={suburb}
            disabled={isPending}
            onChange={(e) => setSuburb(e.target.value)}
          />
        </Field>
        <Field label={LISTING_STATE_LABEL}>
          <Select
            ref={track("state")}
            value={state}
            disabled={isPending}
            onChange={(e) => setState(e.target.value)}
          >
            <option value="">{LISTING_STATE_NONE}</option>
            {AU_STATES.map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={LISTING_POSTCODE_LABEL} {...errorProp(errors.postcode)}>
          <Input
            ref={track("postcode")}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={postcode}
            disabled={isPending}
            onChange={(e) => setPostcode(e.target.value)}
          />
        </Field>
        <Field label={LISTING_STREET_LABEL} help={LISTING_STREET_HINT}>
          <Input
            type="text"
            autoComplete="off"
            value={street}
            disabled={isPending}
            onChange={(e) => setStreet(e.target.value)}
          />
        </Field>
        <Field
          label={LISTING_LATITUDE_LABEL}
          help={LISTING_COORDINATE_HINT}
          {...errorProp(errors.latitude)}
        >
          <Input
            ref={track("latitude")}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={latitude}
            disabled={isPending}
            onChange={(e) => setLatitude(e.target.value)}
          />
        </Field>
        <Field label={LISTING_LONGITUDE_LABEL} {...errorProp(errors.longitude)}>
          <Input
            ref={track("longitude")}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={longitude}
            disabled={isPending}
            onChange={(e) => setLongitude(e.target.value)}
          />
        </Field>
        <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(errors.ticket)}>
          <Input
            ref={track("ticket")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={ticket}
            disabled={isPending}
            onChange={(e) => setTicket(e.target.value)}
          />
        </Field>
        <div className="flex gap-2">
          <Button type="submit" disabled={isPending}>
            {LISTING_SAVE_LABEL}
          </Button>
          <Button type="button" variant="outline" disabled={isPending} onClick={onCancel}>
            {LISTING_CANCEL_LABEL}
          </Button>
        </div>
      </form>
    </Panel>
  );
}
