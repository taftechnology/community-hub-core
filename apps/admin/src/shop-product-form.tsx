import { Alert, Button, Checkbox, Dialog, Field, Input, Select, Textarea } from "@community-hub/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";

import { centsToInput, parseMoney } from "./membership-api";
import { usePrivateLinks } from "./private-uploads";
import {
  type Category,
  createProduct,
  listCategories,
  MAX_DESCRIPTION,
  MAX_NAME,
  MAX_PRICE_CENTS,
  MAX_SKU,
  MESSAGES,
  MIN_PRICE_CENTS,
  type ProductDetail,
  type ProductStatus,
  readProduct,
  STATUS_LABELS,
  updateProduct,
} from "./shop-api";
import { NoChildrenBox, ProductPictureFields, useProductPictures } from "./shop-pictures";
import { useShopWrites } from "./shop-writes";

// Add and Edit a product. What is typed stays when a save is refused.

const TEXT = {
  failed: "The product could not be saved. Try again.",
  loadFailed: "Couldn't load the product. Try again.",
  loaded: "The newer version is loaded. What you changed is still here. Check it, then save.",
  name: "Enter a name.",
  price: "Enter a price from A$1.00 to A$10,000.00, with no more than two decimals.",
  cost: "Enter a cost up to A$10,000.00 with no more than two decimals, or leave it empty.",
  skuTaken: "Another product already has this SKU.",
  categoryGone: "This category no longer exists. Choose another one.",
  notUploaded: "A picture did not upload. Remove it, then add another.",
  pictureMain: "The main picture can't be used. Remove it and add another.",
  pictureMore: "One of the pictures can't be used. Remove it and add another.",
  statusHelp:
    "Your website shows Active and Sold out. Only an Active product can be bought. Stock isn't counted, so two people can buy the last one: mark it Sold out, and refund the second.",
  costHelp: "Only staff see this.",
  uploading: "Pictures are uploading.",
} as const;

interface Draft {
  readonly name: string;
  readonly sku: string;
  readonly categoryId: string;
  readonly description: string;
  readonly price: string;
  readonly cost: string;
  readonly status: ProductStatus;
  readonly featured: boolean;
  readonly gstFree: boolean;
}

type FieldKey = "name" | "sku" | "categoryId" | "price" | "cost";
type Errors = Partial<Record<FieldKey, string>>;
const FIELD_ORDER: readonly FieldKey[] = ["name", "sku", "categoryId", "price", "cost"];

const draftOf = (product: ProductDetail | null): Draft => ({
  name: product?.name ?? "",
  sku: product?.sku ?? "",
  categoryId: product?.categoryId ?? "",
  description: product?.description ?? "",
  price: product === null ? "" : centsToInput(product.priceCents),
  cost: product === null || product.costCents === null ? "" : centsToInput(product.costCents),
  status: product?.status ?? "draft",
  featured: product?.featured ?? false,
  gstFree: product?.gstFree ?? false,
});

/** The newer values, but for each field the person changed, what they typed. */
function merge(typed: Draft, old: Draft, newer: Draft): Draft {
  const merged: Record<string, unknown> = { ...newer };
  for (const key of Object.keys(typed) as (keyof Draft)[]) {
    if (typed[key] !== old[key]) {
      merged[key] = typed[key];
    }
  }
  return merged as unknown as Draft;
}

function errorsOf(draft: Draft): Errors {
  const errors: Errors = {};
  if (draft.name.trim() === "") {
    errors.name = TEXT.name;
  }
  const price = parseMoney(draft.price);
  if (price === null || price < MIN_PRICE_CENTS || price > MAX_PRICE_CENTS) {
    errors.price = TEXT.price;
  }
  if (draft.cost.trim() !== "") {
    const cost = parseMoney(draft.cost);
    if (cost === null || cost > MAX_PRICE_CENTS) {
      errors.cost = TEXT.cost;
    }
  }
  return errors;
}

const orNull = (value: string) => (value.trim() === "" ? null : value.trim());

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready" };

export function ProductFormDialog({
  slug,
  id,
  onClose,
  onSaved,
  onStale,
}: {
  readonly slug: string;
  /** Null to add a product. */
  readonly id: string | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onStale: () => void;
}) {
  const writes = useShopWrites();
  const formId = useId();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [categories, setCategories] = useState<readonly Category[]>([]);
  const [base, setBase] = useState<ProductDetail | null>(null);
  const [draft, setDraft] = useState(() => draftOf(null));
  const [errors, setErrors] = useState<Errors>({});
  // A new object for each message, so that the same words said twice are moved to twice.
  const [problem, setMessage] = useState<{ readonly words: string } | null>(null);
  const setProblem = (words: string | null) => {
    setMessage(words === null ? null : { words });
  };
  const problemBox = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  /** The control to focus once it is drawn: a field's name, or `box`. */
  const [focusOn, setFocusOn] = useState<{ on: FieldKey | "box" } | null>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const pictures = useProductPictures(slug);
  const links = usePrivateLinks(async () => {
    if (id !== null) {
      const outcome = await readProduct(slug, id, () => alive.current);
      if (outcome.kind === "ok") {
        pictures.relink(outcome.data.product);
      }
    }
  });

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    const isCurrent = () => current;
    void (async () => {
      const [found, listed] = await Promise.all([
        id === null ? null : readProduct(slug, id, isCurrent),
        listCategories(slug, isCurrent),
      ]);
      if (!current || found?.kind === "stale" || listed.kind === "stale") {
        return;
      }
      const bad =
        found !== null && found.kind !== "ok" ? found : listed.kind !== "ok" ? listed : null;
      if (bad !== null) {
        setLoad({ kind: "error", message: writes.explain(bad, TEXT.loadFailed) });
        return;
      }
      if (listed.kind === "ok") {
        setCategories(listed.data.categories);
      }
      if (found?.kind === "ok") {
        setBase(found.data.product);
        setDraft(draftOf(found.data.product));
        pictures.load(found.data.product);
      }
      setLoad({ kind: "ready" });
    })();
    return () => {
      current = false;
    };
  }, [slug, id, attempt]);

  useEffect(() => {
    if (focusOn !== null) {
      document.getElementById(`${formId}-${focusOn.on}`)?.focus();
    }
  }, [focusOn, formId]);

  // The message is at the top of a long form: focus brings it into view and reads it.
  useEffect(() => {
    problemBox.current?.focus();
  }, [problem]);

  const change = (part: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...part }));
    // What was said about a field no longer applies once it is changed.
    setErrors((current) => {
      const next = { ...current };
      for (const key of Object.keys(part)) {
        delete next[key as FieldKey];
      }
      return next;
    });
  };

  const shown = draft.status === "active" || draft.status === "sold_out";
  const needsBox = shown && pictures.unconfirmed;

  function refuseField(key: FieldKey, words: string) {
    setErrors({ [key]: words });
    setFocusOn({ on: key });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff || load.kind !== "ready" || pictures.uploading) {
      return;
    }
    const found = errorsOf(draft);
    setErrors(found);
    const first = FIELD_ORDER.find((key) => found[key] !== undefined);
    if (first !== undefined) {
      setFocusOn({ on: first });
      return;
    }
    if (pictures.failed) {
      setProblem(TEXT.notUploaded);
      return;
    }
    if (needsBox && !pictures.ticked) {
      pictures.refuseBox();
      setFocusOn({ on: "box" });
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    setNotice("");
    const fields = {
      communitySlug: slug,
      name: draft.name.trim(),
      sku: orNull(draft.sku),
      categoryId: draft.categoryId === "" ? null : draft.categoryId,
      description: orNull(draft.description),
      priceCents: parseMoney(draft.price) as number,
      costCents: draft.cost.trim() === "" ? null : (parseMoney(draft.cost) as number),
      featured: draft.featured,
      gstFree: draft.gstFree,
      status: draft.status,
      ...pictures.changes(base),
      ...(needsBox ? { noChildrenConfirmed: true as const } : {}),
    };
    const { outcome, field } =
      base === null
        ? await createProduct(fields, () => alive.current)
        : await updateProduct(
            { ...fields, id: base.id, version: base.version },
            () => alive.current,
          );
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    const code = outcome.kind === "failed" ? outcome.error : null;
    if (code === "sku_taken") {
      refuseField("sku", TEXT.skuTaken);
      return;
    }
    if (code === "category_gone") {
      const listed = await listCategories(slug, () => alive.current);
      if (listed.kind === "stale") {
        return;
      }
      if (listed.kind === "ok") {
        setCategories(listed.data.categories);
      }
      setDraft((current) => ({ ...current, categoryId: "" }));
      refuseField("categoryId", TEXT.categoryGone);
      return;
    }
    if (code === "confirm_no_children") {
      pictures.tick(false);
      pictures.refuseBox();
      setFocusOn({ on: "box" });
      return;
    }
    if (code === "picture_invalid") {
      setProblem(field === "main" ? TEXT.pictureMain : TEXT.pictureMore);
      return;
    }
    setProblem(
      code === "conflict" ? MESSAGES.productConflict : writes.explain(outcome, TEXT.failed),
    );
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      onStale();
    }
  }

  async function loadNewer() {
    if (inFlight.current || base === null) {
      return;
    }
    inFlight.current = true;
    const outcome = await readProduct(slug, base.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.loadFailed));
      return;
    }
    const newer = outcome.data.product;
    const old = draftOf(base);
    pictures.rebase(base, newer);
    setBase(newer);
    setDraft((typed) => merge(typed, old, draftOf(newer)));
    setProblem(null);
    setNotice(TEXT.loaded);
    setFocusOn({ on: "name" });
  }

  const error = (key: FieldKey) =>
    errors[key] === undefined ? {} : { error: errors[key] as string };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title={id === null ? "Add product" : "Edit product"}
      footer={
        <>
          <span role="status" aria-live="polite" className="mr-auto text-sm text-muted-foreground">
            {pictures.uploading ? TEXT.uploading : ""}
          </span>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || writes.writesOff || pictures.uploading || load.kind !== "ready"}
            focusableWhenDisabled
          >
            Save
          </Button>
        </>
      }
    >
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {notice}
      </div>
      {problem !== null ? (
        // A group, not an alert: it has the focus, and an alert would be said a second time.
        <Alert
          ref={problemBox}
          variant="destructive"
          role="group"
          tabIndex={-1}
          aria-labelledby={`${formId}-problem`}
        >
          <div className="grid justify-items-start gap-2">
            <span id={`${formId}-problem`}>{problem.words}</span>
            {problem.words === MESSAGES.productConflict ? (
              <Button type="button" variant="outline" onClick={() => void loadNewer()}>
                Load the newer version
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}
      {load.kind === "loading" ? (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          Loading
        </p>
      ) : null}
      {load.kind === "error" ? (
        <div className="grid justify-items-start gap-3">
          <Alert variant="warning">{load.message}</Alert>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setLoad({ kind: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {load.kind === "ready" ? (
        <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
          <Field label="Name" {...error("name")}>
            <Input
              id={`${formId}-name`}
              value={draft.name}
              maxLength={MAX_NAME}
              autoComplete="off"
              onChange={(event) => {
                change({ name: event.target.value });
              }}
            />
          </Field>
          <Field label="SKU (optional)" {...error("sku")}>
            <Input
              id={`${formId}-sku`}
              value={draft.sku}
              maxLength={MAX_SKU}
              autoComplete="off"
              onChange={(event) => {
                change({ sku: event.target.value });
              }}
            />
          </Field>
          <Field label="Category (optional)" {...error("categoryId")}>
            <Select
              id={`${formId}-categoryId`}
              value={draft.categoryId}
              onChange={(event) => {
                change({ categoryId: event.target.value });
              }}
            >
              <option value="">No category</option>
              {categories.map((category) => (
                <option key={category.id} value={category.id}>
                  {category.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Description (optional)">
            <Textarea
              value={draft.description}
              maxLength={MAX_DESCRIPTION}
              onChange={(event) => {
                change({ description: event.target.value });
              }}
            />
          </Field>
          <Field label="Price in A$" help="From A$1.00 to A$10,000.00." {...error("price")}>
            <Input
              id={`${formId}-price`}
              value={draft.price}
              inputMode="decimal"
              autoComplete="off"
              onChange={(event) => {
                change({ price: event.target.value });
              }}
            />
          </Field>
          <Field label="Cost in A$ (optional)" help={TEXT.costHelp} {...error("cost")}>
            <Input
              id={`${formId}-cost`}
              value={draft.cost}
              inputMode="decimal"
              autoComplete="off"
              onChange={(event) => {
                change({ cost: event.target.value });
              }}
            />
          </Field>
          <Field label="Status" help={TEXT.statusHelp}>
            <Select
              value={draft.status}
              onChange={(event) => {
                change({ status: event.target.value as ProductStatus });
              }}
            >
              {Object.entries(STATUS_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
          <div className="grid justify-items-start gap-2">
            <Checkbox
              label="Featured"
              checked={draft.featured}
              onChange={(event) => {
                change({ featured: event.target.checked });
              }}
            />
            <Checkbox
              label="No GST on this product"
              checked={draft.gstFree}
              onChange={(event) => {
                change({ gstFree: event.target.checked });
              }}
            />
          </div>
          <ProductPictureFields pictures={pictures} links={links} />
          {needsBox ? <NoChildrenBox pictures={pictures} id={`${formId}-box`} /> : null}
        </form>
      ) : null}
    </Dialog>
  );
}
