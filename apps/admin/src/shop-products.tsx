import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  EmptyState,
  Field,
  FilterBar,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
} from "@community-hub/ui";
import { type RefObject, useEffect, useRef, useState } from "react";

import { formatMoney } from "./membership-api";
import { type PrivateLinks, usePrivateLinks } from "./private-uploads";
import { focusSoon, wrap } from "./record-documents";
import {
  type Category,
  deleteProduct,
  listCategories,
  listProducts,
  MAX_SEARCH,
  MESSAGES,
  type Product,
  PRODUCT_LIMIT,
  type ProductList,
  STATUS_LABELS,
  STATUS_TONES,
} from "./shop-api";
import { ProductFormDialog } from "./shop-product-form";
import { useShopWrites } from "./shop-writes";

// The Products tab: the cards, the list, and adding, editing and deleting a product.

const TEXT = {
  listFailed: "Couldn't load products. Try again.",
  empty: "No products yet",
  noMatch: "No products match",
  deleteFailed: "The product could not be deleted. Try again.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: ProductList };

/** A product's name, with its SKU where it has one, so that two buttons are not said alike. */
const rowName = (row: Product) => (row.sku === null ? row.name : `${row.name}, ${row.sku}`);

function Thumbnail({ row, links }: { row: Product; links: PrivateLinks }) {
  const box = "size-12 shrink-0 rounded-md border border-border bg-muted object-cover";
  return row.pictureUrl === null || links.broken(row.id) ? (
    <span aria-hidden="true" className={box} />
  ) : (
    // The name beside it says what it is.
    <img
      key={links.turn}
      src={row.pictureUrl}
      alt=""
      loading="lazy"
      className={box}
      onError={() => {
        links.failed(row.id);
      }}
    />
  );
}

export function ProductsTab({
  slug,
  title,
}: {
  readonly slug: string;
  readonly title: RefObject<HTMLHeadingElement | null>;
}) {
  const writes = useShopWrites();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [categories, setCategories] = useState<readonly Category[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [categoryId, setCategoryId] = useState("");
  /** The cursor of each page passed: the last one is the page shown. */
  const [cursors, setCursors] = useState<readonly string[]>([]);
  /** The product in the form: null for a new one. */
  const [form, setForm] = useState<{ id: string | null } | null>(null);
  const [doomed, setDoomed] = useState<Product | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);
  /** What opened the form or the question, which takes focus again when it closes. */
  const opener = useRef<HTMLElement | null>(null);
  const cursor = cursors.at(-1);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const quiet = () => {
    setMessage("");
    setProblem(null);
  };
  const remember = () => {
    opener.current = document.activeElement as HTMLElement | null;
  };
  const giveBack = () => {
    setTimeout(() => {
      const from = opener.current;
      (from?.isConnected === true ? from : title.current)?.focus();
    }, 0);
  };
  /** Reads the page again, so that each picture has a new link. */
  const reads = useRef<() => void>(() => undefined);
  const links = usePrivateLinks(
    () =>
      new Promise<void>((done) => {
        reads.current = done;
        reload();
      }),
  );

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    void (async () => {
      const outcome = await listCategories(slug, () => alive.current);
      if (outcome.kind === "ok") {
        setCategories(outcome.data.categories);
      }
    })();
  }, [slug]);

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listProducts(
        {
          communitySlug: slug,
          ...(search === "" ? {} : { search }),
          ...(categoryId === "" ? {} : { categoryId }),
          ...(cursor === undefined ? {} : { cursor }),
        },
        () => generation.current === mine,
      );
      if (outcome.kind === "stale") {
        return;
      }
      // Nothing is left on a later page, as after deleting its last product: the page before it.
      // Each step shortens the list of cursors, so this ends at the first page.
      if (outcome.kind === "ok" && outcome.data.products.length === 0 && cursor !== undefined) {
        setLoad({ kind: "loading" });
        setCursors((passed) => passed.slice(0, -1));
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
      reads.current();
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, search, categoryId, cursor, reloadKey]);

  /** Another search, filter or page starts from loading. */
  function refilter() {
    quiet();
    setLoad({ kind: "loading" });
  }

  async function confirmDelete(product: Product) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeleting(true);
    setDeleteError(undefined);
    const outcome = await deleteProduct(slug, product.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setDeleting(false);
    const gone = outcome.kind === "failed" && outcome.status === 404;
    if (outcome.kind !== "ok" && !gone) {
      setDeleteError(writes.explain(outcome, TEXT.deleteFailed));
      return;
    }
    setDoomed(null);
    setMessage(gone ? "" : "Product deleted.");
    setProblem(gone ? MESSAGES.productGone : null);
    reload();
    focusSoon(title);
  }

  const data = load.kind === "ready" ? load.data : null;
  const filtered = search !== "" || categoryId !== "";

  const columns: DataTableColumn<Product>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (row) => (
        <span className="flex min-w-0 items-center gap-3">
          <Thumbnail row={row} links={links} />
          <span className={`min-w-24 ${wrap}`}>{row.name}</span>
        </span>
      ),
    },
    {
      key: "sku",
      header: "SKU",
      render: (row) => (row.sku === null ? null : <span className={wrap}>{row.sku}</span>),
    },
    {
      key: "category",
      header: "Category",
      render: (row) =>
        row.categoryName === null ? null : <span className={wrap}>{row.categoryName}</span>,
    },
    {
      key: "price",
      header: "Price",
      render: (row) => <span className="whitespace-nowrap">{formatMoney(row.priceCents)}</span>,
    },
    { key: "sold", header: "Sold", render: (row) => <span>{row.sold}</span> },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={STATUS_TONES[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <span className="flex flex-wrap justify-end gap-2 xl:flex-nowrap">
          <Button
            type="button"
            variant="outline"
            aria-label={`Edit ${rowName(row)}`}
            disabled={writes.writesOff}
            focusableWhenDisabled
            onClick={() => {
              quiet();
              remember();
              setForm({ id: row.id });
            }}
          >
            Edit
          </Button>
          <Button
            type="button"
            variant="outline"
            aria-label={`Delete ${rowName(row)}`}
            disabled={writes.writesOff}
            focusableWhenDisabled
            onClick={() => {
              quiet();
              setDeleteError(undefined);
              setDoomed(row);
            }}
          >
            Delete
          </Button>
        </span>
      ),
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard label="Total products" value={data?.cards.total ?? 0} loading={data === null} />
        <StatCard label="Active products" value={data?.cards.active ?? 0} loading={data === null} />
      </div>
      <div>
        <Button
          type="button"
          disabled={writes.writesOff || data === null}
          focusableWhenDisabled
          onClick={() => {
            quiet();
            if ((data?.cards.total ?? 0) >= PRODUCT_LIMIT) {
              setProblem(MESSAGES.productLimit);
              return;
            }
            remember();
            setForm({ id: null });
          }}
        >
          Add product
        </Button>
      </div>
      <Panel>
        <FilterBar
          label="Search by name or SKU"
          value={draft}
          onValueChange={(value) => {
            setDraft(value.slice(0, MAX_SEARCH));
          }}
          onSubmit={(event) => {
            event.preventDefault();
            refilter();
            setSearch(draft.trim());
            setCursors([]);
            reload();
          }}
        />
        <div className="flex flex-wrap gap-4">
          <Field label="Category">
            <Select
              value={categoryId}
              onChange={(event) => {
                refilter();
                setCategoryId(event.target.value);
                setCursors([]);
              }}
            >
              <option value="">All categories</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading products</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{load.message}</Alert>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setLoad({ kind: "loading" });
                reload();
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {data !== null && data.products.length === 0 ? (
          <EmptyState message={filtered ? TEXT.noMatch : TEXT.empty} />
        ) : null}
        {data !== null && data.products.length > 0 ? (
          <DataTable
            aria-label="Products"
            // Closer cells on a tablet, so that the row's buttons stay in sight.
            className="sm:max-xl:[&_td]:px-1 sm:max-xl:[&_th]:px-1"
            columns={columns}
            rows={[...data.products]}
            rowKey={(row) => row.id}
          />
        ) : null}
        {data !== null && (cursors.length > 0 || data.nextCursor !== null) ? (
          <div className="flex flex-wrap justify-end gap-2">
            {cursors.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  refilter();
                  setCursors(cursors.slice(0, -1));
                  focusSoon(title);
                }}
              >
                Previous page
              </Button>
            ) : null}
            {data.nextCursor !== null ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  refilter();
                  setCursors([...cursors, data.nextCursor as string]);
                  focusSoon(title);
                }}
              >
                Next page
              </Button>
            ) : null}
          </div>
        ) : null}
      </Panel>
      {form !== null ? (
        <ProductFormDialog
          slug={slug}
          id={form.id}
          onClose={() => {
            setForm(null);
            giveBack();
          }}
          onSaved={() => {
            setMessage(form.id === null ? "Product added." : "Product saved.");
            if (form.id === null) {
              setCursors([]);
            }
            setForm(null);
            reload();
            giveBack();
          }}
          onStale={reload}
        />
      ) : null}
      <ConfirmDialog
        open={doomed !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDoomed(null);
          }
        }}
        title="Delete product?"
        description={
          doomed === null
            ? ""
            : `Delete ${doomed.name}? Orders keep the name and price they were made with. This cannot be undone.`
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={deleting}
        {...(deleteError !== undefined ? { error: deleteError } : {})}
        onConfirm={() => {
          if (doomed !== null) {
            void confirmDelete(doomed);
          }
        }}
      />
    </div>
  );
}
