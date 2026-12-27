import {
  Alert,
  Button,
  DescriptionList,
  EmptyState,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import { AddDocuments, DocumentsTable, focusSoon, useDocumentActions } from "./record-documents";
import {
  daysText,
  formatDueDate,
  MESSAGES,
  type ParishRecord,
  readRecord,
  type RecordDocument,
  STATUS_LABELS,
  STATUS_TONES,
} from "./records-api";
import { useRecordWrites } from "./records-writes";

// One record: its details and its documents. Which record it is lives in state only.

const TEXT = {
  failed: "Couldn't load the record. Try again.",
  noDocuments: "No documents yet",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string; readonly gone: boolean }
  | {
      readonly kind: "ready";
      readonly record: ParishRecord;
      readonly documents: readonly RecordDocument[];
    };

interface RecordPageProps {
  readonly slug: string;
  readonly id: string;
  readonly timeZone: string;
  /** Changes when the record was saved from the form. */
  readonly revision: number;
  readonly onBack: () => void;
  readonly onEdit: (record: ParishRecord) => void;
  readonly onDelete: (record: ParishRecord) => void;
}

export function RecordPage(props: RecordPageProps) {
  const { slug, id, timeZone, revision, onBack, onEdit, onDelete } = props;
  const writes = useRecordWrites();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [message, setMessage] = useState("");
  const generation = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const documentsHeading = useRef<HTMLHeadingElement>(null);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const actions = useDocumentActions(slug, {
    onRemoved: () => {
      setMessage("Document removed.");
      reload();
      focusSoon(documentsHeading);
    },
    onGone: reload,
  });

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await readRecord(slug, id, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setLoad({ kind: "ready", ...outcome.data });
        return;
      }
      const gone = outcome.kind === "failed" && outcome.status === 404;
      setLoad({
        kind: "error",
        gone,
        message: gone
          ? MESSAGES.gone
          : outcome.kind === "unavailable"
            ? MESSAGES.offline
            : TEXT.failed,
      });
    })();
  }, [slug, id, reloadKey, revision]);

  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  // The list's button that opened the record has gone: focus goes to the record's title, once.
  const focused = useRef(false);
  useEffect(() => {
    if (load.kind === "ready" && !focused.current) {
      focused.current = true;
      heading.current?.focus();
    }
  }, [load.kind]);

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button type="button" variant="outline" onClick={onBack}>
          Back to records
        </Button>
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {actions.problem !== null ? <Alert variant="destructive">{actions.problem}</Alert> : null}
      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading the record</span>
          <Skeleton />
        </div>
      ) : null}
      {load.kind === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">{load.message}</Alert>
          {load.gone ? null : (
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
          )}
        </div>
      ) : null}
      {load.kind === "ready" ? (
        <>
          <Panel
            title={load.record.title}
            headingRef={heading}
            headingTabIndex={-1}
            actions={
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={writes.writesOff}
                  onClick={() => {
                    setMessage("");
                    onEdit(load.record);
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  disabled={writes.writesOff}
                  onClick={() => {
                    onDelete(load.record);
                  }}
                >
                  Delete
                </Button>
              </>
            }
          >
            <DescriptionList
              items={[
                { term: "Due date", value: formatDueDate(load.record.dueDate) },
                {
                  term: "Status",
                  value: (
                    <StatusBadge tone={STATUS_TONES[load.record.status]}>
                      {STATUS_LABELS[load.record.status]}
                    </StatusBadge>
                  ),
                },
                { term: "Notify before", value: daysText(load.record.notifyBeforeDays) },
                { term: "Auto renewal", value: load.record.autoRenewal ? "Yes" : "No" },
              ]}
            />
          </Panel>
          <Panel title="Documents" headingRef={documentsHeading} headingTabIndex={-1}>
            {load.documents.length === 0 ? (
              <EmptyState message={TEXT.noDocuments} />
            ) : (
              <DocumentsTable
                rows={load.documents}
                timeZone={timeZone}
                writesOff={writes.writesOff}
                onOpen={actions.open}
                onRemove={actions.askRemove}
              />
            )}
            <AddDocuments
              slug={slug}
              recordId={id}
              count={load.documents.length}
              onAdded={(added) => {
                setMessage(`${String(added)} ${added === 1 ? "document" : "documents"} added.`);
                reload();
              }}
              onStale={reload}
            />
          </Panel>
        </>
      ) : null}
      {actions.dialog}
    </div>
  );
}
