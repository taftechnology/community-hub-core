import { RECORD_DOCUMENT_PERIODS } from "@community-hub/contracts/records";
import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DropdownMenu,
  EmptyState,
  Field,
  FilterBar,
  Input,
  Panel,
  Select,
  Skeleton,
} from "@community-hub/ui";
import { type FormEvent, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";

import { completeUpload, NOT_A_PDF, requestUpload, sendToStore, TOO_LARGE } from "./file-upload";
import {
  addDocuments,
  DOCUMENT_PURPOSE,
  type DocumentFilters,
  failureText,
  FILE_REASONS,
  formatAdded,
  type ListedDocument,
  listDocuments,
  MAX_DOCUMENTS,
  MAX_RECORD_DOCUMENTS_AT_ONCE,
  MESSAGES,
  openDocument,
  refusalOf,
  removeDocument,
  type Outcome,
  type RecordDocument,
  sizeText,
  typeText,
} from "./records-api";
import { useRecordWrites } from "./records-writes";
import { ZoneNote } from "./zone-note";

// A record's documents: the upload, the table both places use, open and remove, and the Documents
// tab. A file name is shown and sent in a body, never put in an address or a title.

const TEXT = {
  box: "These documents hold no child's details",
  boxError: "Tick the box to confirm before adding documents.",
  help: "PDF, Word, Excel, plain text, JPEG or PNG, up to 10 MB each, 10 at a time.",
  none: "Choose a file first.",
  tooMany: "Choose up to 10 documents at once.",
  uploadFailed: "The file could not be uploaded. Try again.",
  addFailed: "The documents could not be added. Try again.",
  openFailed: "The document could not be opened. Try again.",
  removeFailed: "The document could not be removed. Try again.",
  listFailed: "Couldn't load the documents. Try again.",
  empty: "No documents yet",
  noMatch: "No documents found",
} as const;

const ACCEPT = ".pdf,.doc,.docx,.xls,.xlsx,.txt,.jpg,.jpeg,.png";

/** Focus once a closing dialog has given up its own. */
export function focusSoon(target: RefObject<HTMLElement | null>): void {
  setTimeout(() => target.current?.focus(), 0);
}

export const wrap = "min-w-0 [overflow-wrap:anywhere]";

/** What a document is to the table and its actions, whichever screen it is on. */
export type ShownDocument = Omit<RecordDocument, "recordId">;

/** Another screen's calls and words; Records' own when not given. */
export interface DocumentSource {
  readonly open: typeof openDocument;
  readonly remove: (
    slug: string,
    id: string,
    isCurrent: () => boolean,
  ) => ReturnType<typeof removeDocument> | Promise<Outcome<unknown>>;
  readonly describe: typeof failureText;
}

const RECORD_SOURCE: DocumentSource = {
  open: openDocument,
  remove: removeDocument,
  describe: failureText,
};

/** Open and Remove, with what they ask and say. */
export function useDocumentActions(
  slug: string,
  options: { onRemoved: () => void; onGone: () => void; source?: DocumentSource },
) {
  const source = options.source ?? RECORD_SOURCE;
  const writes = useRecordWrites(source.describe);
  const [asked, setAsked] = useState<ShownDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const isCurrent = () => alive.current;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function open(row: ShownDocument) {
    setProblem(null);
    const outcome = await source.open(slug, row.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.openFailed, { gone: MESSAGES.documentGone }));
      if (outcome.kind === "failed" && outcome.status === 404) {
        options.onGone();
      }
      return;
    }
    window.open(outcome.data.url, "_blank", "noopener,noreferrer");
  }

  async function remove(row: ShownDocument) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setDialogError(undefined);
    const outcome = await source.remove(slug, row.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setBusy(false);
    if (outcome.kind !== "ok") {
      setDialogError(writes.explain(outcome, TEXT.removeFailed, { gone: MESSAGES.documentGone }));
      if (outcome.kind === "failed" && outcome.status === 404) {
        options.onGone();
      }
      return;
    }
    setAsked(null);
    setProblem(null);
    options.onRemoved();
  }

  return {
    problem,
    open: (row: ShownDocument) => void open(row),
    askRemove: (row: ShownDocument) => {
      setDialogError(undefined);
      setAsked(row);
    },
    dialog: (
      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(next) => {
          if (!next && !busy) {
            setAsked(null);
          }
        }}
        title="Remove document?"
        description={asked === null ? "" : `Remove "${asked.name}"? This action cannot be undone.`}
        confirmLabel="Remove"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => {
          if (asked !== null) {
            void remove(asked);
          }
        }}
      />
    ),
  };
}

export function DocumentsTable<T extends ShownDocument>(props: {
  rows: readonly T[];
  timeZone: string;
  writesOff: boolean;
  /** The Documents tab says which record each file is on. */
  recordColumn?: (row: T) => ReactNode;
  /** That column's heading when it is not a record. */
  ownerHeader?: string;
  onOpen: (row: T) => void;
  onRemove: (row: T) => void;
}) {
  const {
    rows,
    timeZone,
    writesOff,
    recordColumn,
    ownerHeader = "Record",
    onOpen,
    onRemove,
  } = props;
  const columns: DataTableColumn<T>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (row) => (
        <button
          type="button"
          className={`cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-primary-ink underline ${wrap}`}
          onClick={() => {
            onOpen(row);
          }}
        >
          {row.name}
        </button>
      ),
    },
    ...(recordColumn === undefined
      ? []
      : [
          {
            key: "record",
            header: ownerHeader,
            render: (row: T) => <span className={wrap}>{recordColumn(row)}</span>,
          },
        ]),
    {
      key: "type",
      header: "Type",
      render: (row) => <span className="whitespace-nowrap">{typeText(row.contentType)}</span>,
    },
    {
      key: "size",
      header: "Size",
      render: (row) => <span className="whitespace-nowrap">{sizeText(row.sizeBytes)}</span>,
    },
    {
      key: "added",
      header: "Date added",
      render: (row) => (
        <span className="whitespace-nowrap">{formatAdded(row.createdAt, timeZone)}</span>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <DropdownMenu
          triggerLabel={`Actions for ${row.name}`}
          trigger={<span aria-hidden="true">&#8943;</span>}
          items={[
            {
              label: "Open",
              onSelect: () => {
                onOpen(row);
              },
            },
            {
              label: "Remove",
              destructive: true,
              disabled: writesOff,
              onSelect: () => {
                onRemove(row);
              },
            },
          ]}
        />
      ),
    },
  ];
  return (
    <DataTable aria-label="Documents" rows={[...rows]} rowKey={(row) => row.id} columns={columns} />
  );
}

interface Refused {
  readonly name: string;
  readonly reason: string;
}

/** Upload errors speak of PDFs; a record takes more kinds and less size. */
function reasonOf(message: string, reasons: UploadKind["reasons"]): string {
  return message === NOT_A_PDF ? reasons.type : message === TOO_LARGE ? reasons.size : message;
}

/** The fileId of one uploaded file, or why it was refused. */
async function upload(
  slug: string,
  file: File,
  kind: UploadKind,
): Promise<{ fileId: string } | { reason: string }> {
  const why = (message: string) => reasonOf(message, kind.reasons);
  const asked = await requestUpload(slug, file, kind.purpose);
  if (asked.kind !== "ok") {
    return { reason: asked.kind === "rejected" ? why(asked.message) : TEXT.uploadFailed };
  }
  if ((await sendToStore(asked.data, file, () => undefined).result) !== "sent") {
    return { reason: TEXT.uploadFailed };
  }
  const done = await completeUpload(slug, asked.data.uploadId);
  if (done.kind !== "ok") {
    return { reason: done.kind === "rejected" ? why(done.message) : TEXT.uploadFailed };
  }
  return done.data;
}

/** What differs between the screens that add documents. */
export interface UploadKind {
  readonly purpose: string;
  readonly accept: string;
  readonly help: string;
  readonly reasons: { readonly type: string; readonly size: string };
  readonly refusalOf: (file: File) => string | null;
  /** "record" or "volunteer", as in "This record has 20 documents". */
  readonly noun: string;
  readonly describe: typeof failureText;
  readonly limitWords: string;
}

const RECORD_KIND: UploadKind = {
  purpose: DOCUMENT_PURPOSE,
  accept: ACCEPT,
  help: TEXT.help,
  reasons: FILE_REASONS,
  refusalOf,
  noun: "record",
  describe: failureText,
  limitWords: MESSAGES.documentLimit,
};

export function AddDocuments(props: {
  slug: string;
  recordId: string;
  /** How many the record has now. */
  count: number;
  onAdded: (added: number) => void;
  /** The record changed or went: read it again. */
  onStale: () => void;
}) {
  const { slug, recordId, ...rest } = props;
  return (
    <DocumentUploader
      slug={slug}
      kind={RECORD_KIND}
      save={(files, isCurrent) =>
        addDocuments({ communitySlug: slug, recordId, files, noChildDetails: true }, isCurrent)
      }
      {...rest}
    />
  );
}

export function DocumentUploader(props: {
  slug: string;
  kind: UploadKind;
  save: (
    files: { fileId: string; name: string }[],
    isCurrent: () => boolean,
  ) => Promise<Outcome<{ ids: string[] }>>;
  count: number;
  onAdded: (added: number) => void;
  onStale: () => void;
}) {
  const { slug, kind, save, count, onAdded, onStale } = props;
  const writes = useRecordWrites(kind.describe);
  const [files, setFiles] = useState<readonly File[]>([]);
  const [chooser, setChooser] = useState(0);
  const [ticked, setTicked] = useState(false);
  const [boxError, setBoxError] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [refused, setRefused] = useState<readonly Refused[]>([]);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  if (count >= MAX_DOCUMENTS) {
    return (
      <>
        <RefusedList refused={refused} />
        <p className="m-0 text-sm text-muted-foreground">
          {`This ${kind.noun} has 20 documents, which is the most it can hold.`}
        </p>
      </>
    );
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    setRefused([]);
    setProblem(null);
    setBoxError(false);
    if (files.length === 0) {
      setProblem(TEXT.none);
      return;
    }
    // Nothing leaves the browser until the person has said so.
    if (!ticked) {
      setBoxError(true);
      return;
    }
    const room = MAX_DOCUMENTS - count;
    if (files.length > MAX_RECORD_DOCUMENTS_AT_ONCE) {
      setProblem(TEXT.tooMany);
      return;
    }
    if (files.length > room) {
      setProblem(`A ${kind.noun} holds up to 20 documents. You can add ${String(room)} more.`);
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const good: { fileId: string; name: string }[] = [];
    const bad: Refused[] = [];
    for (const file of files) {
      const early = kind.refusalOf(file);
      const result = early === null ? await upload(slug, file, kind) : { reason: early };
      if (!alive.current) {
        return;
      }
      if ("fileId" in result) {
        good.push({ fileId: result.fileId, name: file.name });
      } else {
        bad.push({ name: file.name, reason: result.reason });
      }
    }
    let added = 0;
    if (good.length > 0) {
      const outcome = await save(good, () => alive.current);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        added = outcome.data.ids.length;
      } else {
        setProblem(writes.explain(outcome, TEXT.addFailed, { limit: kind.limitWords }));
        if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
          onStale();
        }
      }
    }
    inFlight.current = false;
    setBusy(false);
    setRefused(bad);
    setFiles([]);
    setChooser((value) => value + 1);
    setTicked(false);
    if (added > 0) {
      onAdded(added);
    }
  }

  return (
    <form noValidate onSubmit={(event) => void add(event)} className="grid gap-3">
      <RefusedList refused={refused} />
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <Field label="Choose documents" help={kind.help}>
        <Input
          key={chooser}
          type="file"
          multiple
          accept={kind.accept}
          disabled={writes.writesOff || busy}
          onChange={(event) => {
            setFiles(Array.from(event.target.files ?? []));
            // A new choice has not been looked at when the box was ticked.
            setTicked(false);
            setRefused([]);
            setProblem(null);
          }}
        />
      </Field>
      <div className="grid justify-items-start gap-1">
        <Checkbox
          label={TEXT.box}
          checked={ticked}
          disabled={writes.writesOff || busy}
          aria-invalid={boxError}
          onChange={(event) => {
            setTicked(event.target.checked);
            setBoxError(false);
          }}
        />
        {boxError ? (
          <p role="alert" className="m-0 text-sm leading-5 text-destructive-ink">
            {TEXT.boxError}
          </p>
        ) : null}
      </div>
      <div>
        <Button type="submit" disabled={writes.writesOff || busy} focusableWhenDisabled>
          Add documents
        </Button>
      </div>
      <p role="status" aria-live="polite" className="m-0 text-sm text-muted-foreground">
        {busy ? "Adding documents" : ""}
      </p>
    </form>
  );
}

function RefusedList({ refused }: { refused: readonly Refused[] }) {
  if (refused.length === 0) {
    return null;
  }
  return (
    <Alert variant="destructive" role="alert">
      <span>
        {refused.length === 1 ? "This file was not added:" : "These files were not added:"}
      </span>
      <ul className="m-0 pl-4">
        {refused.map((file, index) => (
          <li key={`${String(index)}-${file.name}`} className={wrap}>
            {file.name}: {file.reason}
          </li>
        ))}
      </ul>
    </Alert>
  );
}

const PERIOD_LABELS: Readonly<Record<(typeof RECORD_DOCUMENT_PERIODS)[number], string>> = {
  today: "Today",
  week: "This Week",
  month: "This Month",
  year: "This Year",
};

const PAUSE_MS = 400;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly documents: readonly ListedDocument[];
      readonly next: DocumentFilters["cursor"] | null;
      readonly timeZone: string;
    };

export function DocumentsTab({ slug }: { slug: string }) {
  const writes = useRecordWrites();
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [period, setPeriod] = useState<DocumentFilters["period"] | "">("");
  const [day, setDay] = useState("");
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [more, setMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const generation = useRef(0);
  const status = useRef<HTMLDivElement>(null);
  const actions = useDocumentActions(slug, {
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
      setSearch(typed.trim());
    }, PAUSE_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [typed]);

  const filters: DocumentFilters = {
    ...(search === "" ? {} : { search: search.slice(0, 255) }),
    ...(period === "" || period === undefined ? {} : { period }),
    ...(day === "" ? {} : { day }),
  };
  const key = JSON.stringify(filters);

  useEffect(() => {
    const mine = ++generation.current;
    setMore(false);
    setMoreError(null);
    void (async () => {
      const outcome = await listDocuments(
        slug,
        JSON.parse(key) as DocumentFilters,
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
  }, [slug, key, reloadKey]);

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

  const filtered = key !== "{}";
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
        <div className="flex flex-wrap items-end gap-4">
          <FilterBar
            label="Search by record title"
            className="min-w-[200px] flex-1"
            value={typed}
            onValueChange={setTyped}
            onSubmit={(event) => {
              event.preventDefault();
              setSearch(typed.trim());
            }}
          />
          <Field label="Date added">
            <Select
              value={period}
              onChange={(event) => {
                setPeriod(event.target.value as DocumentFilters["period"] | "");
                setDay("");
              }}
            >
              <option value="">All dates</option>
              {RECORD_DOCUMENT_PERIODS.map((value) => (
                <option key={value} value={value}>
                  {PERIOD_LABELS[value]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Or one day">
            <Input
              type="date"
              value={day}
              onChange={(event) => {
                setDay(event.target.value);
                setPeriod("");
              }}
            />
          </Field>
        </div>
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
          <EmptyState message={filtered ? TEXT.noMatch : TEXT.empty} />
        ) : null}
        {load.kind === "ready" && load.documents.length > 0 ? (
          <DocumentsTable
            rows={load.documents}
            timeZone={load.timeZone}
            writesOff={writes.writesOff}
            recordColumn={(row) => row.recordTitle}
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
