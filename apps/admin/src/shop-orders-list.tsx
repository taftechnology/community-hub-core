import {
  Alert,
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  StatusBadge,
  Switch,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router";

import { browserTimeZone } from "./bulletins-api";
import { useCommunity } from "./community";
import { readAccessToken } from "./directory";
import { formatMoney } from "./membership-api";
import { focusSoon, wrap } from "./record-documents";
import { formatAdded } from "./records-api";
import { ScreenTitle } from "./screen-title";
import { MESSAGES } from "./shop-api";
import {
  CHECK_LABEL,
  ERASED,
  listOrders,
  MAX_ORDER_SEARCH,
  ORDER_STATUS_LABELS,
  ORDER_STATUS_TONES,
  ORDER_STATUSES,
  type OrderFilter,
  type OrderList,
  type OrderRow,
  readAlert,
  saveAlert,
} from "./shop-orders-api";
import { useShopWrites } from "./shop-writes";

// The orders list: the cards, the search, the filter, and each person's own alert.

const TEXT = {
  search: "Search by order number or whole email",
  hint: "Part of an email, or a name, finds nothing.",
  listFailed: "Couldn't load orders. Try again.",
  empty: "No orders yet",
  noMatch: "No orders match",
  alert: "Tell me about new orders",
  alertHolds:
    "You get an email for each paid order. It has the parish's name, the order number and a link, and nothing about the buyer or what they bought.",
  alertUnread: "Your setting couldn't be loaded.",
  alertFailed: "Your setting could not be saved. Try again.",
} as const;

interface View {
  readonly search: string;
  readonly filter: OrderFilter | "";
  /** The cursor of each page passed: the last one is the page shown. */
  readonly cursors: readonly string[];
}

const FIRST: View = { search: "", filter: "", cursors: [] };

// Where someone was when they opened an order, to come back to. It is held in memory only: a search
// can be an email address, so it goes neither in the address nor in the browser's storage.
let left: { readonly key: string; readonly view: View } | null = null;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: OrderList };

export function ShopOrders({ slug }: { slug: string }) {
  const writes = useShopWrites();
  const { version } = useCommunity();
  const key = `${readAccessToken() ?? ""}|${slug}|${String(version)}`;
  const state = useLocation().state as { deleted?: unknown } | null;
  const deleted = typeof state?.deleted === "number" ? state.deleted : null;
  const [view, setView] = useState<View>(() => (left?.key === key ? left.view : FIRST));
  const [draft, setDraft] = useState(view.search);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const generation = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);
  const cursor = view.cursors.at(-1);

  useEffect(() => {
    left = null;
    if (deleted !== null) {
      focusSoon(title);
    }
  }, [deleted]);

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listOrders(
        {
          communitySlug: slug,
          ...(view.search === "" ? {} : { search: view.search }),
          ...(view.filter === "" ? {} : { status: view.filter }),
          ...(cursor === undefined ? {} : { cursor }),
        },
        () => generation.current === mine,
      );
      if (outcome.kind === "stale") {
        return;
      }
      // Nothing is left on a later page, as after deleting its last order: the page before it.
      if (outcome.kind === "ok" && outcome.data.orders.length === 0 && cursor !== undefined) {
        setLoad({ kind: "loading" });
        setView((now) => ({ ...now, cursors: now.cursors.slice(0, -1) }));
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", data: outcome.data }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, view.search, view.filter, cursor, reloadKey]);

  /** Another search, filter or page starts from loading. */
  function show(next: View) {
    setLoad({ kind: "loading" });
    setView(next);
    setReloadKey((now) => now + 1);
  }
  const filterBy = (filter: OrderFilter | "") => {
    show({ ...view, filter, cursors: [] });
  };

  const data = load.kind === "ready" ? load.data : null;
  // The counts stay while another page or filter is read.
  const [cards, setCards] = useState<OrderList["cards"] | null>(null);
  if (data !== null && data.cards !== cards) {
    setCards(data.cards);
  }
  const zone = browserTimeZone();

  const columns: DataTableColumn<OrderRow>[] = [
    {
      key: "number",
      header: "Order",
      primary: true,
      render: (row) => (
        <Link
          className="whitespace-nowrap text-primary-ink underline"
          to={`/shop/orders/${row.id}`}
          onClick={() => {
            left = { key, view };
          }}
        >
          Order {row.number}
        </Link>
      ),
    },
    {
      key: "buyer",
      header: "Buyer",
      render: (row) => <span className={wrap}>{row.name ?? ERASED}</span>,
    },
    {
      key: "date",
      header: "Date",
      render: (row) => <span className="whitespace-nowrap">{formatAdded(row.paidAt, zone)}</span>,
    },
    { key: "items", header: "Items", render: (row) => <span>{row.itemCount}</span> },
    {
      key: "total",
      header: "Total",
      render: (row) => <span className="whitespace-nowrap">{formatMoney(row.totalCents)}</span>,
    },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <span className="flex flex-wrap gap-1 max-sm:justify-end">
          {row.needsCheck ? (
            // Held, it has no status yet that staff can act on.
            <StatusBadge tone="danger">{CHECK_LABEL}</StatusBadge>
          ) : (
            <StatusBadge tone={ORDER_STATUS_TONES[row.status]}>
              {ORDER_STATUS_LABELS[row.status]}
            </StatusBadge>
          )}
          {row.refunded ? <StatusBadge tone="neutral">Refund made</StatusBadge> : null}
          {row.disputed ? <StatusBadge tone="danger">Disputed</StatusBadge> : null}
        </span>
      ),
    },
  ];

  const toCheck = cards?.needsCheck ?? 0;
  const filtered = view.search !== "" || view.filter !== "";

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={title}>Orders</ScreenTitle>
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      <p role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {deleted === null ? "" : `Order ${String(deleted)} was deleted.`}
      </p>
      <AlertSetting slug={slug} />
      {toCheck > 0 ? (
        <Alert variant="warning" live="polite" className="flex flex-wrap items-center gap-2">
          <span className="mr-2">
            {toCheck === 1
              ? "1 order needs its payment checked."
              : `${String(toCheck)} orders need their payment checked.`}
          </span>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              filterBy("check");
            }}
          >
            Show these orders
          </Button>
        </Alert>
      ) : null}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {ORDER_STATUSES.map((status) => {
          const chosen = view.filter === status;
          return (
            <Button
              key={status}
              type="button"
              variant="outline"
              aria-pressed={chosen}
              aria-label={`${ORDER_STATUS_LABELS[status]}: ${String(cards?.[status] ?? "…")}`}
              className={`h-auto touch:h-auto min-w-0 flex-col items-start gap-1 whitespace-normal p-4 text-left ${
                chosen ? "border-2 border-primary" : ""
              }`}
              onClick={() => {
                filterBy(chosen ? "" : status);
              }}
            >
              <span className="text-muted-foreground">{ORDER_STATUS_LABELS[status]}</span>
              <span className="text-2xl font-semibold">{cards?.[status] ?? "…"}</span>
              <span className="text-xs">{chosen ? "Showing these" : "Show these"}</span>
            </Button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-start gap-4">
        <form
          className="flex min-w-0 flex-1 basis-64 flex-wrap items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            show({ ...view, search: draft.trim().slice(0, MAX_ORDER_SEARCH), cursors: [] });
          }}
        >
          <Field label={TEXT.search} help={TEXT.hint} className="min-w-0 flex-1 basis-48">
            <Input
              value={draft}
              maxLength={MAX_ORDER_SEARCH}
              autoComplete="off"
              onChange={(event) => {
                setDraft(event.target.value);
              }}
            />
          </Field>
          <Button type="submit" className="mt-[26px]">
            Search
          </Button>
        </form>
        <Field label="Status" className="w-full sm:w-56">
          <Select
            value={view.filter}
            onChange={(event) => {
              filterBy(event.target.value as OrderFilter | "");
            }}
          >
            <option value="">All statuses</option>
            {ORDER_STATUSES.map((status) => (
              <option key={status} value={status}>
                {ORDER_STATUS_LABELS[status]}
              </option>
            ))}
            <option value="check">{CHECK_LABEL}</option>
          </Select>
        </Field>
      </div>
      <Panel flush>
        {load.kind === "loading" ? (
          <div className="p-4">
            <span className="sr-only">Loading orders</span>
            <Skeleton lines={4} />
          </div>
        ) : load.kind === "error" ? (
          <div className="p-4">
            <Alert variant="destructive" className="flex flex-wrap items-center gap-2">
              <span className="mr-2">{load.message}</span>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  show(view);
                }}
              >
                Retry
              </Button>
            </Alert>
          </div>
        ) : load.data.orders.length === 0 ? (
          <EmptyState message={filtered ? TEXT.noMatch : TEXT.empty} />
        ) : (
          <DataTable
            aria-label="Orders"
            columns={columns}
            rows={load.data.orders}
            rowKey={(row) => row.id}
            className="sm:max-xl:[&_td]:px-1 sm:max-xl:[&_th]:px-1"
          />
        )}
      </Panel>
      {view.cursors.length > 0 || (data?.nextCursor ?? null) !== null ? (
        <div className="flex flex-wrap justify-end gap-2">
          {view.cursors.length > 0 ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                show({ ...view, cursors: view.cursors.slice(0, -1) });
              }}
            >
              Previous page
            </Button>
          ) : null}
          {data !== null && data.nextCursor !== null ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                show({ ...view, cursors: [...view.cursors, data.nextCursor!] });
              }}
            >
              Next page
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** "Tell me about new orders": each person's own switch, off at first. */
function AlertSetting({ slug }: { slug: string }) {
  const writes = useShopWrites();
  const [on, setOn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      const outcome = await readAlert(slug, () => alive.current);
      if (outcome.kind === "ok") {
        setOn(outcome.data.on);
      } else if (outcome.kind !== "stale") {
        setProblem(TEXT.alertUnread);
      }
    })();
    return () => {
      alive.current = false;
    };
  }, [slug]);

  async function save(next: boolean) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    const outcome = await saveAlert(slug, next, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      setOn(next);
    } else {
      setProblem(writes.explain(outcome, TEXT.alertFailed));
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Switch
        label={TEXT.alert}
        checked={on === true}
        disabled={on === null || writes.writesOff}
        aria-busy={saving || undefined}
        aria-describedby="order-alert-holds"
        onChange={(event) => {
          void save(event.target.checked);
        }}
      />
      <p id="order-alert-holds" className="text-sm text-muted-foreground">
        {TEXT.alertHolds}
      </p>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
    </div>
  );
}
