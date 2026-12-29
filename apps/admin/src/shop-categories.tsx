import {
  Alert,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  Textarea,
  TONE_CLASSES,
  TONE_KEYS,
  TONE_NAMES,
} from "@community-hub/ui";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";

import { focusSoon, wrap } from "./record-documents";
import {
  type Category,
  CATEGORY_LIMIT,
  createCategory,
  deleteCategory,
  listCategories,
  MAX_CATEGORY_DESCRIPTION,
  MAX_CATEGORY_NAME,
  MESSAGES,
  updateCategory,
} from "./shop-api";
import { useShopWrites } from "./shop-writes";

// The Categories tab: a card for each category.

const TEXT = {
  listFailed: "Couldn't load categories. Try again.",
  empty: "No categories yet",
  saveFailed: "The category could not be saved. Try again.",
  loadFailed: "Couldn't load the category. Try again.",
  loaded: "The newer version is loaded. What you changed is still here. Check it, then save.",
  deleteFailed: "The category could not be deleted. Try again.",
  name: "Enter a name.",
  nameTaken: "Another category already has this name.",
  inUse: "It has products, so it can't be deleted. Move them to another category first.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly categories: readonly Category[] };

const products = (count: number) => (count === 1 ? "1 product" : `${String(count)} products`);

export function CategoriesTab({
  slug,
  title,
}: {
  readonly slug: string;
  readonly title: RefObject<HTMLHeadingElement | null>;
}) {
  const writes = useShopWrites();
  const prefix = useId();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [form, setForm] = useState<{ category: Category | null } | null>(null);
  const [doomed, setDoomed] = useState<Category | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const quiet = () => {
    setMessage("");
    setProblem(null);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    void (async () => {
      const outcome = await listCategories(slug, () => current);
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", categories: outcome.data.categories }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
    return () => {
      current = false;
    };
  }, [slug, reloadKey]);

  async function confirmDelete(category: Category) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeleting(true);
    setDeleteError(undefined);
    const outcome = await deleteCategory(slug, category.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setDeleting(false);
    const gone = outcome.kind === "failed" && outcome.status === 404;
    if (outcome.kind !== "ok" && !gone) {
      setDeleteError(writes.explain(outcome, TEXT.deleteFailed));
      if (outcome.kind === "failed" && outcome.status === 409) {
        reload();
      }
      return;
    }
    setDoomed(null);
    setMessage(gone ? "" : "Category deleted.");
    setProblem(gone ? MESSAGES.categoryGone : null);
    reload();
    focusSoon(title);
  }

  const categories = load.kind === "ready" ? load.categories : [];

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <div>
        <Button
          type="button"
          disabled={writes.writesOff || load.kind !== "ready"}
          focusableWhenDisabled
          onClick={() => {
            quiet();
            if (categories.length >= CATEGORY_LIMIT) {
              setProblem(MESSAGES.categoryLimit);
              return;
            }
            setForm({ category: null });
          }}
        >
          Add category
        </Button>
      </div>
      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading categories</span>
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
      {load.kind === "ready" && categories.length === 0 ? (
        <EmptyState message={TEXT.empty} />
      ) : null}
      {categories.length > 0 ? (
        <ul
          aria-label="Categories"
          className="m-0 grid list-none gap-4 p-0 md:grid-cols-2 xl:grid-cols-3"
        >
          {categories.map((category) => {
            const used = category.products > 0;
            const note = `${prefix}-${category.id}`;
            return (
              <li key={category.id} className="min-w-0">
                <Panel title={category.name} className="h-full">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span
                      className={`inline-flex rounded-full border px-2 text-[13px] leading-[20px] font-semibold ${TONE_CLASSES[category.colour]}`}
                    >
                      {TONE_NAMES[category.colour]}
                    </span>
                    <span className="text-muted-foreground">{products(category.products)}</span>
                  </div>
                  {category.description === null ? null : (
                    <p className={`m-0 text-sm text-foreground ${wrap}`}>{category.description}</p>
                  )}
                  {used ? (
                    <p id={note} className="m-0 text-sm text-muted-foreground">
                      {TEXT.inUse}
                    </p>
                  ) : null}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={`Edit ${category.name}`}
                      disabled={writes.writesOff}
                      focusableWhenDisabled
                      onClick={() => {
                        quiet();
                        setForm({ category });
                      }}
                    >
                      Edit
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={`Delete ${category.name}`}
                      {...(used ? { "aria-describedby": note } : {})}
                      disabled={writes.writesOff || used}
                      focusableWhenDisabled
                      onClick={() => {
                        quiet();
                        setDeleteError(undefined);
                        setDoomed(category);
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </Panel>
              </li>
            );
          })}
        </ul>
      ) : null}
      {form !== null ? (
        <CategoryFormDialog
          slug={slug}
          category={form.category}
          onClose={() => {
            setForm(null);
          }}
          onSaved={() => {
            setMessage(form.category === null ? "Category added." : "Category saved.");
            setForm(null);
            reload();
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
        title="Delete category?"
        description={doomed === null ? "" : `Delete ${doomed.name}? This cannot be undone.`}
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

interface Draft {
  readonly name: string;
  readonly description: string;
  readonly colour: Category["colour"];
}

const draftOf = (category: Category | null): Draft => ({
  name: category?.name ?? "",
  description: category?.description ?? "",
  colour: category?.colour ?? "blue",
});

function CategoryFormDialog({
  slug,
  category,
  onClose,
  onSaved,
  onStale,
}: {
  readonly slug: string;
  /** Null to add a category. */
  readonly category: Category | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onStale: () => void;
}) {
  const writes = useShopWrites();
  const formId = useId();
  const [base, setBase] = useState(category);
  const [draft, setDraft] = useState(() => draftOf(category));
  const [nameError, setNameError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const nameInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function refuseName(words: string) {
    setNameError(words);
    nameInput.current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    if (draft.name.trim() === "") {
      refuseName(TEXT.name);
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    setNotice("");
    const fields = {
      communitySlug: slug,
      name: draft.name.trim(),
      description: draft.description.trim() === "" ? null : draft.description.trim(),
      colour: draft.colour,
    };
    const outcome =
      base === null
        ? await createCategory(fields, () => alive.current)
        : await updateCategory(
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
    if (code === "name_taken") {
      refuseName(TEXT.nameTaken);
      return;
    }
    setProblem(
      code === "conflict"
        ? MESSAGES.categoryConflict
        : writes.explain(outcome, TEXT.saveFailed, {
            gone: MESSAGES.categoryGone,
            limit: MESSAGES.categoryLimit,
          }),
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
    const outcome = await listCategories(slug, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.loadFailed));
      return;
    }
    const newer = outcome.data.categories.find((each) => each.id === base.id);
    if (newer === undefined) {
      setProblem(MESSAGES.categoryGone);
      return;
    }
    const old = draftOf(base);
    const theirs = draftOf(newer);
    setBase(newer);
    setDraft((typed) => ({
      name: typed.name === old.name ? theirs.name : typed.name,
      description: typed.description === old.description ? theirs.description : typed.description,
      colour: typed.colour === old.colour ? theirs.colour : typed.colour,
    }));
    setProblem(null);
    setNotice(TEXT.loaded);
    nameInput.current?.focus();
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title={category === null ? "Add category" : "Edit category"}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || writes.writesOff}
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
        <Alert variant="destructive" role="alert">
          <div className="grid justify-items-start gap-2">
            <span>{problem}</span>
            {problem === MESSAGES.categoryConflict && base !== null ? (
              <Button type="button" variant="outline" onClick={() => void loadNewer()}>
                Load the newer version
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}
      <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
        <Field label="Name" {...(nameError === null ? {} : { error: nameError })}>
          <Input
            ref={nameInput}
            value={draft.name}
            maxLength={MAX_CATEGORY_NAME}
            autoComplete="off"
            onChange={(event) => {
              setNameError(null);
              setDraft({ ...draft, name: event.target.value });
            }}
          />
        </Field>
        <Field label="Description (optional)">
          <Textarea
            value={draft.description}
            maxLength={MAX_CATEGORY_DESCRIPTION}
            onChange={(event) => {
              setDraft({ ...draft, description: event.target.value });
            }}
          />
        </Field>
        <Field label="Colour">
          <Select
            value={draft.colour}
            onChange={(event) => {
              setDraft({ ...draft, colour: event.target.value as Category["colour"] });
            }}
          >
            {TONE_KEYS.map((key) => (
              <option key={key} value={key}>
                {TONE_NAMES[key]}
              </option>
            ))}
          </Select>
        </Field>
      </form>
    </Dialog>
  );
}
