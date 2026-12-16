import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router";
import { ChevronDown, CircleCheck, Clock, Info } from "lucide-react";
import {
  normaliseSupportReference,
  opsSupportCountsResponse,
  opsSupportFindResponse,
  opsSupportListResponse,
  type OpsSupportCountsResponse,
  type OpsSupportRequestRow,
} from "@community-hub/contracts/ops-support";
import {
  Alert,
  Button,
  DataTable,
  Field,
  Panel,
  Skeleton,
  StatusBadge,
  Tabs,
  type DataTableColumn,
  type StatusBadgeTone,
} from "@community-hub/ui";

import { useAuthState } from "./auth-state.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import { SearchInput } from "./search-input.js";
import {
  GENERIC_ERROR_MESSAGE,
  SUPPORT_CATEGORY_LABELS,
  SUPPORT_COLUMN_CATEGORY,
  SUPPORT_COLUMN_COMMUNITY,
  SUPPORT_COLUMN_ORGANISATION,
  SUPPORT_COLUMN_REFERENCE,
  SUPPORT_COLUMN_SENT,
  SUPPORT_COLUMN_STATUS,
  SUPPORT_COLUMN_UPDATE,
  SUPPORT_EMPTY_MESSAGE,
  SUPPORT_FILTER_ALL_LABEL,
  SUPPORT_FILTER_ANSWERED_LABEL,
  SUPPORT_FILTER_CLOSED_LABEL,
  SUPPORT_FILTER_OPEN_LABEL,
  SUPPORT_FIND_BUTTON_LABEL,
  SUPPORT_FIND_CLEAR_LABEL,
  SUPPORT_FIND_FORM_LABEL,
  SUPPORT_FIND_HINT,
  SUPPORT_FIND_LABEL,
  SUPPORT_FIND_NONE_MESSAGE,
  SUPPORT_HEADING,
  SUPPORT_INBOX_NOTICE,
  SUPPORT_LOAD_MORE_LABEL,
  SUPPORT_LOADING_MESSAGE,
  SUPPORT_RETRY_LABEL,
  SUPPORT_STATUS_FILTER_LABEL,
  SUPPORT_STATUS_LABELS,
  SUPPORT_TABLE_LABEL,
  supportListHeading,
  supportSearchHeading,
  supportTabLabel,
} from "./messages.js";
import { formatDate } from "./dates.js";
import { nameOrSlug, SUPPORT_PATHS, supportRequestPath } from "./support-api.js";

type StatusFilter = "open" | "answered" | "closed" | "all";

const STATUS_TONES: Record<OpsSupportRequestRow["status"], StatusBadgeTone> = {
  open: "warning",
  answered: "success",
  closed: "neutral",
};

const STATUS_ICONS: Record<OpsSupportRequestRow["status"], typeof Clock | undefined> = {
  open: Clock,
  answered: CircleCheck,
  closed: undefined,
};

function StatusCell({ status }: { status: OpsSupportRequestRow["status"] }) {
  const Icon = STATUS_ICONS[status];
  return (
    <StatusBadge tone={STATUS_TONES[status]}>
      {Icon && <Icon aria-hidden="true" className="size-3.5" />}
      {SUPPORT_STATUS_LABELS[status]}
    </StatusBadge>
  );
}

const columns: DataTableColumn<OpsSupportRequestRow>[] = [
  {
    key: "reference",
    header: SUPPORT_COLUMN_REFERENCE,
    primary: true,
    render: (row) => (
      // The row's metadata goes with the link as router state, so the next page can show it before
      // anything is opened. It holds no text.
      <Link
        to={supportRequestPath(row)}
        state={{ row }}
        className="whitespace-nowrap font-mono text-[13px] font-semibold text-primary-ink underline underline-offset-4"
      >
        {row.reference}
      </Link>
    ),
  },
  {
    key: "organisation",
    header: SUPPORT_COLUMN_ORGANISATION,
    render: (row) => nameOrSlug(row.organisationName, row.organisationSlug),
  },
  {
    key: "community",
    header: SUPPORT_COLUMN_COMMUNITY,
    render: (row) => nameOrSlug(row.communityName, row.communitySlug),
  },
  {
    key: "category",
    header: SUPPORT_COLUMN_CATEGORY,
    render: (row) => SUPPORT_CATEGORY_LABELS[row.category],
  },
  {
    key: "status",
    header: SUPPORT_COLUMN_STATUS,
    render: (row) => <StatusCell status={row.status} />,
  },
  {
    key: "sent",
    header: SUPPORT_COLUMN_SENT,
    render: (row) => <time dateTime={row.createdAt}>{formatDate(row.createdAt)}</time>,
  },
  {
    key: "update",
    header: SUPPORT_COLUMN_UPDATE,
    render: (row) => <time dateTime={row.updatedAt}>{formatDate(row.updatedAt)}</time>,
  },
];

export function SupportInbox() {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(SUPPORT_HEADING);
  useFocusHeading();

  const [filter, setFilter] = useState<StatusFilter>("open");
  const [rows, setRows] = useState<OpsSupportRequestRow[] | undefined>(undefined);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  // The tab counts. Not known (undefined) until read, and again if they cannot be: the tabs and the
  // list work the same without them.
  const [counts, setCounts] = useState<OpsSupportCountsResponse["counts"] | undefined>(undefined);

  const [referenceDraft, setReferenceDraft] = useState("");
  const [found, setFound] = useState<OpsSupportRequestRow[] | undefined>(undefined);
  const [findFailed, setFindFailed] = useState(false);

  // An answer to an older request is dropped: only the latest read may change the table.
  const token = useRef(0);

  const endSession = useCallback(() => {
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

  const read = useCallback(
    async (status: StatusFilter, cursor: string | undefined) => {
      if (!sessionClient) {
        return;
      }
      token.current += 1;
      const mine = token.current;
      const body: Record<string, unknown> = {};
      if (status !== "all") {
        body.status = status;
      }
      if (cursor !== undefined) {
        body.cursor = cursor;
      }
      const res = await sessionClient.authedPost(SUPPORT_PATHS.list, body);
      if (mine !== token.current) {
        return;
      }
      if (res.kind === "ended") {
        endSession();
        return;
      }
      const parsed =
        res.kind === "response" && res.status === 200
          ? opsSupportListResponse.safeParse(res.body)
          : undefined;
      if (!parsed?.success) {
        setFailed(true);
        setLoadingMore(false);
        return;
      }
      setFailed(false);
      setNextCursor(parsed.data.nextCursor);
      setRows((current) =>
        cursor === undefined ? parsed.data.requests : [...(current ?? []), ...parsed.data.requests],
      );
      setLoadingMore(false);
    },
    [sessionClient, endSession],
  );

  const readCounts = useCallback(async () => {
    if (!sessionClient) {
      return;
    }
    const res = await sessionClient.authedPost(SUPPORT_PATHS.counts, {});
    if (res.kind === "ended") {
      endSession();
      return;
    }
    const parsed =
      res.kind === "response" && res.status === 200
        ? opsSupportCountsResponse.safeParse(res.body)
        : undefined;
    setCounts(parsed?.success ? parsed.data.counts : undefined);
  }, [sessionClient, endSession]);

  useEffect(() => {
    void read("open", undefined);
    void readCounts();
  }, [read, readCounts]);

  const changeFilter = (next: StatusFilter) => {
    setFilter(next);
    setRows(undefined);
    setNextCursor(null);
    setFailed(false);
    setFound(undefined);
    setFindFailed(false);
    void read(next, undefined);
    void readCounts();
  };

  const retry = () => {
    setRows(undefined);
    setFailed(false);
    void read(filter, undefined);
    void readCounts();
  };

  const loadMore = () => {
    if (nextCursor === null || loadingMore) {
      return;
    }
    setLoadingMore(true);
    void read(filter, nextCursor);
  };

  const clearFind = () => {
    setFound(undefined);
    setFindFailed(false);
    setReferenceDraft("");
  };

  const find = async (event: FormEvent) => {
    event.preventDefault();
    if (!sessionClient) {
      return;
    }
    setFindFailed(false);
    const typed = referenceDraft.trim();
    if (typed === "") {
      setFound(undefined);
      return;
    }
    // Spaces, dashes and case do not matter. Something that cannot be a reference matches nothing,
    // and is not sent.
    const reference = normaliseSupportReference(typed);
    if (reference === null) {
      setFound([]);
      return;
    }
    const res = await sessionClient.authedPost(SUPPORT_PATHS.find, { reference });
    if (res.kind === "ended") {
      endSession();
      return;
    }
    const parsed =
      res.kind === "response" && res.status === 200
        ? opsSupportFindResponse.safeParse(res.body)
        : undefined;
    if (!parsed?.success) {
      setFindFailed(true);
      return;
    }
    setFound(parsed.data.requests);
  };

  const shown = found ?? rows;
  const heading =
    found !== undefined
      ? supportSearchHeading(found.length)
      : supportListHeading(filter, rows?.length);

  return (
    <div className="flex flex-col gap-4">
      <Alert
        role="note"
        className="flex items-center gap-2 border-(--ch-info-border) bg-(--ch-info-tint) text-(--ch-info-ink)"
      >
        <Info aria-hidden="true" className="size-4 shrink-0" />
        <span>{SUPPORT_INBOX_NOTICE}</span>
      </Alert>

      <Panel
        flush
        title={heading}
        actions={
          <Tabs
            variant="segmented"
            label={SUPPORT_STATUS_FILTER_LABEL}
            items={[
              { value: "open", label: supportTabLabel(SUPPORT_FILTER_OPEN_LABEL, counts?.open) },
              {
                value: "answered",
                label: supportTabLabel(SUPPORT_FILTER_ANSWERED_LABEL, counts?.answered),
              },
              {
                value: "closed",
                label: supportTabLabel(SUPPORT_FILTER_CLOSED_LABEL, counts?.closed),
              },
              {
                value: "all",
                label: supportTabLabel(
                  SUPPORT_FILTER_ALL_LABEL,
                  counts === undefined ? undefined : counts.open + counts.answered + counts.closed,
                ),
              },
            ]}
            value={filter}
            onValueChange={(next) => changeFilter(next as StatusFilter)}
          />
        }
      >
        <form
          noValidate
          aria-label={SUPPORT_FIND_FORM_LABEL}
          onSubmit={(e) => void find(e)}
          className="flex flex-wrap items-end gap-2 border-b border-border px-4 py-3"
        >
          <div className="min-w-64 max-w-md flex-1">
            <Field label={SUPPORT_FIND_LABEL} help={SUPPORT_FIND_HINT}>
              <SearchInput
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={referenceDraft}
                onChange={(e) => setReferenceDraft(e.target.value)}
              />
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="outline">
              {SUPPORT_FIND_BUTTON_LABEL}
            </Button>
            {found !== undefined && (
              <Button type="button" variant="outline" onClick={clearFind}>
                {SUPPORT_FIND_CLEAR_LABEL}
              </Button>
            )}
          </div>
        </form>

        {(findFailed ||
          (shown === undefined && !failed) ||
          (found === undefined && failed) ||
          (shown !== undefined && shown.length === 0)) && (
          <div className="flex flex-col gap-3 p-4">
            {findFailed && (
              <Alert role="alert" variant="destructive">
                {GENERIC_ERROR_MESSAGE}
              </Alert>
            )}
            {shown === undefined && !failed && (
              <>
                <p role="status" className="sr-only">
                  {SUPPORT_LOADING_MESSAGE}
                </p>
                <Skeleton lines={5} />
              </>
            )}
            {found === undefined && failed && (
              <div className="flex flex-col gap-3">
                <Alert role="alert" variant="destructive">
                  {GENERIC_ERROR_MESSAGE}
                </Alert>
                <div>
                  <Button type="button" onClick={retry}>
                    {SUPPORT_RETRY_LABEL}
                  </Button>
                </div>
              </div>
            )}
            {shown !== undefined && shown.length === 0 && (
              <p role="status" className="m-0 text-sm text-foreground">
                {found !== undefined ? SUPPORT_FIND_NONE_MESSAGE : SUPPORT_EMPTY_MESSAGE}
              </p>
            )}
          </div>
        )}
        {shown !== undefined && shown.length > 0 && (
          <DataTable
            aria-label={SUPPORT_TABLE_LABEL}
            columns={columns}
            rows={shown}
            rowKey={(row) => `${row.orgId}/${row.id}`}
          />
        )}
        {found === undefined && nextCursor !== null && rows !== undefined && (
          <div className="flex justify-center border-t border-border p-3">
            <Button type="button" variant="outline" disabled={loadingMore} onClick={loadMore}>
              <ChevronDown aria-hidden="true" />
              {SUPPORT_LOAD_MORE_LABEL}
            </Button>
          </div>
        )}
      </Panel>
    </div>
  );
}
