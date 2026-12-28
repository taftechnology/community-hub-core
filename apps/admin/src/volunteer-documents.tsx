import { Alert, Button, EmptyState, FilterBar, Panel, Skeleton } from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import {
  DocumentsTable,
  DocumentUploader,
  type DocumentSource,
  focusSoon,
  type ShownDocument,
  type UploadKind,
  useDocumentActions,
} from "./record-documents";
import {
  addDocuments,
  failureText,
  FILE_REASONS,
  type ListedVolunteerDocument,
  listDocuments,
  MESSAGES,
  openDocument,
  refusalOf,
  removeDocument,
  VOLUNTEER_PURPOSE,
} from "./volunteers-api";
import { useVolunteerWrites } from "./volunteers-writes";
import { ZoneNote } from "./zone-note";

// A volunteer's documents, and the Documents tab. The upload and the table are Records'.

const TEXT = {
  passports: "Don't keep copies of passports or driver licences. Tick Identity checked instead.",
  listFailed: "Couldn't load the documents. Try again.",
  empty: "No documents yet",
  noMatch: "No documents found",
} as const;

const SOURCE: DocumentSource = {
  open: openDocument,
  remove: removeDocument,
  describe: failureText,
};

const KIND: UploadKind = {
  purpose: VOLUNTEER_PURPOSE,
  accept: ".pdf,.jpg,.jpeg,.png",
  help: "PDF, JPEG or PNG, up to 10 MB each, 10 at a time.",
  reasons: FILE_REASONS,
  refusalOf,
  noun: "volunteer",
  describe: failureText,
  limitWords: MESSAGES.documentLimit,
};

/** Open and Remove for a volunteer's documents. */
export function useVolunteerDocumentActions(
  slug: string,
  options: { onRemoved: () => void; onGone: () => void },
) {
  return useDocumentActions(slug, { ...options, source: SOURCE });
}

export function VolunteerDocuments(props: {
  slug: string;
  volunteerId: string;
  documents: readonly ShownDocument[];
  timeZone: string;
  /** True when nothing may be added or removed. */
  writesOff: boolean;
  /** False when the contact is gone: only Delete works. */
  canAdd: boolean;
  onOpen: (row: ShownDocument) => void;
  onRemove: (row: ShownDocument) => void;
  onAdded: (added: number) => void;
  onStale: () => void;
}) {
  const { slug, volunteerId, documents, canAdd } = props;
  return (
    <>
      <p className="m-0 text-sm text-muted-foreground">{TEXT.passports}</p>
      {documents.length === 0 ? (
        <EmptyState message={TEXT.empty} />
      ) : (
        <DocumentsTable
          rows={documents}
          timeZone={props.timeZone}
          writesOff={props.writesOff || !canAdd}
          onOpen={props.onOpen}
          onRemove={props.onRemove}
        />
      )}
      {canAdd ? (
        <DocumentUploader
          slug={slug}
          kind={KIND}
          count={documents.length}
          save={(files, isCurrent) =>
            addDocuments(
              { communitySlug: slug, volunteerId, files, noChildDetails: true },
              isCurrent,
            )
          }
          onAdded={props.onAdded}
          onStale={props.onStale}
        />
      ) : null}
    </>
  );
}

const PAUSE_MS = 400;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly documents: readonly ListedVolunteerDocument[];
      readonly next: { createdAt: string; id: string } | null;
      readonly timeZone: string;
    };

export function VolunteerDocumentsTab({ slug }: { slug: string }) {
  const writes = useVolunteerWrites();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [more, setMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const generation = useRef(0);
  const status = useRef<HTMLDivElement>(null);
  const actions = useVolunteerDocumentActions(slug, {
    onRemoved: () => {
      setMessage("Document removed.");
      setReloadKey((key) => key + 1);
      focusSoon(status);
    },
    onGone: () => {
      setReloadKey((key) => key + 1);
    },
  });

  // The server is asked once the typing pauses.
  useEffect(() => {
    const timer = setTimeout(() => {
      setSearch(typed.trim().slice(0, 255));
    }, PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [typed]);

  const filters = search === "" ? {} : { search };

  useEffect(() => {
    const mine = ++generation.current;
    setMore(false);
    setMoreError(null);
    void (async () => {
      const outcome = await listDocuments(
        slug,
        search === "" ? {} : { search },
        () => generation.current === mine,
      );
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", ...outcome.data }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
  }, [slug, search, reloadKey]);

  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  async function loadMore() {
    if (load.kind !== "ready" || !load.next || more) {
      return;
    }
    const mine = generation.current;
    setMore(true);
    setMoreError(null);
    const outcome = await listDocuments(
      slug,
      { ...filters, cursor: load.next },
      () => generation.current === mine,
    );
    if (outcome.kind === "stale") {
      return;
    }
    setMore(false);
    if (outcome.kind !== "ok") {
      setMoreError(writes.explain(outcome, TEXT.listFailed));
      return;
    }
    const { documents, next } = outcome.data;
    setLoad({ ...load, documents: [...load.documents, ...documents], next });
    setMessage(
      `${String(documents.length)} more ${documents.length === 1 ? "document" : "documents"} shown.`,
    );
    // The button goes with the last page.
    if (next === null) {
      focusSoon(status);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <ZoneNote zone={load.kind === "ready" ? load.timeZone : null} />
      <div
        ref={status}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        className="text-sm font-medium text-primary-ink"
      >
        {message}
      </div>
      {actions.problem !== null ? <Alert variant="destructive">{actions.problem}</Alert> : null}
      <Panel>
        <FilterBar
          label="Search by volunteer name"
          value={typed}
          onValueChange={setTyped}
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(typed.trim().slice(0, 255));
          }}
        />
        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading documents</span>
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
                setReloadKey((value) => value + 1);
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {load.kind === "ready" && load.documents.length === 0 ? (
          <EmptyState message={search === "" ? TEXT.empty : TEXT.noMatch} />
        ) : null}
        {load.kind === "ready" && load.documents.length > 0 ? (
          <DocumentsTable
            rows={load.documents}
            timeZone={load.timeZone}
            writesOff={writes.writesOff}
            ownerHeader="Volunteer"
            recordColumn={(row) => row.volunteerName}
            onOpen={actions.open}
            onRemove={actions.askRemove}
          />
        ) : null}
        {moreError !== null ? <Alert variant="destructive">{moreError}</Alert> : null}
        {load.kind === "ready" && load.next ? (
          <div>
            <Button
              type="button"
              variant="outline"
              disabled={more}
              focusableWhenDisabled
              onClick={() => void loadMore()}
            >
              Load more
            </Button>
          </div>
        ) : null}
      </Panel>
      {actions.dialog}
    </div>
  );
}
