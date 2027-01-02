import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  EmptyState,
  Pagination,
  Skeleton,
} from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  actOnDeletedItem,
  deletedDay,
  deletedMoment,
  listDeletedItems,
  type DeletedFailure,
  type DeletedItem,
  type DeletedKind,
} from "./deleted-items-api";
import { refusalText, useWritesOff } from "./writes-off";

// The Deleted list of a screen, chosen in its status filter (ADR 0056). Nothing here can be opened
// or changed: an item is restored, or deleted for good.

const OFFLINE = "You seem to be offline. Check your connection and try again.";
const FORBIDDEN = "You do not have permission to do that.";

const full = (count: string, what: string) =>
  `Your community has ${count} ${what}, which is the most it can hold. Delete one you no longer need.`;

const WORDS: Record<
  DeletedKind,
  { restored: string; goesWith: string; limit: string; name: string }
> = {
  notices: {
    restored: "was restored. It is switched off.",
    goesWith: "",
    limit: "",
    name: "Title",
  },
  bulletins: {
    restored: "was restored as a draft, or archived if it was archived before.",
    goesWith: "A PDF bulletin's file goes with it.",
    limit: "",
    name: "Title",
  },
  events: {
    restored: "was restored as a draft, with its pictures and RSVPs.",
    goesWith: "Its pictures and RSVPs go with it.",
    limit: "",
    name: "Title",
  },
  records: {
    restored: "was restored. Its status follows its due date.",
    goesWith: "Its documents go with it.",
    limit: full("500", "records"),
    name: "Title",
  },
  volunteers: {
    restored: "was restored, with their checks and documents.",
    goesWith: "Their checks and documents go with them. The contact stays in All Contacts.",
    limit: full("1,000", "volunteers"),
    name: "Name",
  },
  forms: {
    restored: "was restored. It is inactive, or a draft if it was never published.",
    goesWith: "Its submissions and their attachments go with it.",
    limit: full("200", "forms"),
    name: "Title",
  },
};

const REFUSALS: Record<string, string> = {
  slug_taken: "Another form uses this address. Change that one first.",
  already_volunteer: "This contact is a volunteer already.",
  contact_deleted: "Their contact is deleted. Restore the contact first.",
};

const GONE = "Its time is up, or somebody else has restored or deleted it.";

type Load =
  | { kind: "loading" }
  | { kind: "error"; text: string }
  | { kind: "ready"; items: readonly DeletedItem[]; nextCursor: string | null };

/** The page shown: the cursors that led to it, the first page's being none. */
interface Place {
  slug: string;
  cursors: readonly (string | null)[];
  read: number;
}

const startOf = (slug: string, read = 0): Place => ({ slug, cursors: [null], read });

const focusTitle = () => {
  document.querySelector<HTMLElement>("h1")?.focus();
};

/** The accessible names of the buttons, told apart where two rows have the same title. */
function rowNames(items: readonly DeletedItem[], timeZone: string): Map<string, string> {
  const dated = (item: DeletedItem) =>
    `${item.title}, deleted ${deletedMoment(timeZone, item.deletedAt)}`;
  const count = (of: (item: DeletedItem) => string, item: DeletedItem) =>
    items.filter((other) => of(other) === of(item)).length;
  const seen = new Map<string, number>();
  return new Map(
    items.map((item) => {
      if (count((other) => other.title, item) === 1) {
        return [item.id, item.title];
      }
      const total = count(dated, item);
      if (total === 1) {
        return [item.id, dated(item)];
      }
      const at = (seen.get(dated(item)) ?? 0) + 1;
      seen.set(dated(item), at);
      return [item.id, `${dated(item)}, ${String(at)} of ${String(total)}`];
    }),
  );
}

export function DeletedList({
  kind,
  slug,
  timeZone,
}: {
  kind: DeletedKind;
  slug: string;
  timeZone: string;
}) {
  const words = WORDS[kind];
  const { writesOff, refused } = useWritesOff();
  const [place, setPlace] = useState<Place>(() => startOf(slug));
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState<DeletedItem | null>(null);
  const [shownAsk, setShownAsk] = useState<DeletedItem | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [toTitle, setToTitle] = useState(0);
  // One action at a time: a second press can arrive before the buttons are drawn disabled.
  const running = useRef(false);
  // The community on screen. An answer for the one that was left changes nothing.
  const here = useRef(slug);
  const reads = useRef(0);

  // A new community starts at the first page, with nothing said about the old one.
  if (place.slug !== slug) {
    setPlace(startOf(slug));
    setLoad({ kind: "loading" });
    setMessage("");
    setProblem(null);
    setBusy(false);
    setAsked(null);
    setShownAsk(null);
    setDialogError(null);
  }

  useEffect(() => {
    here.current = slug;
    running.current = false;
    return () => {
      here.current = "";
    };
  }, [slug]);

  const cursor = place.cursors[place.cursors.length - 1] ?? null;
  const { read } = place;

  useEffect(() => {
    reads.current += 1;
    const mine = reads.current;
    setLoad({ kind: "loading" });
    void (async () => {
      const outcome = await listDeletedItems(kind, slug, cursor);
      if (reads.current !== mine) {
        return;
      }
      if (outcome.kind === "ok") {
        setLoad({ kind: "ready", ...outcome.data });
        return;
      }
      setLoad({
        kind: "error",
        text:
          outcome.status === 0
            ? OFFLINE
            : outcome.status === 403
              ? FORBIDDEN
              : `Deleted ${kind} could not be loaded.`,
      });
    })();
  }, [kind, slug, cursor, read]);

  // After a dialog has closed, so that it does not take the focus back.
  useEffect(() => {
    if (toTitle === 0) {
      return;
    }
    const timer = setTimeout(focusTitle, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [toTitle]);

  const reread = useCallback(() => {
    setPlace((current) => startOf(current.slug, current.read + 1));
  }, []);

  const moveToTitle = () => {
    setToTitle((current) => current + 1);
  };

  const remove = (id: string) => {
    if (load.kind !== "ready") {
      return;
    }
    const items = load.items.filter((item) => item.id !== id);
    if (items.length === 0 && (place.cursors.length > 1 || load.nextCursor !== null)) {
      reread();
      return;
    }
    setLoad({ ...load, items });
  };

  const whyNot = (failure: DeletedFailure, fallback: string): string => {
    const billing = refused(failure);
    if (billing !== null) {
      return billing;
    }
    if (failure.status === 403) {
      return FORBIDDEN;
    }
    if (failure.status === 409 && failure.error === "limit_reached") {
      return words.limit;
    }
    return (failure.status === 409 ? REFUSALS[failure.error ?? ""] : undefined) ?? fallback;
  };

  const act = async (action: "restore" | "delete-now", item: DeletedItem) => {
    if (running.current) {
      return;
    }
    running.current = true;
    setBusy(true);
    setMessage("");
    setProblem(null);
    setDialogError(null);
    const outcome = await actOnDeletedItem(kind, action, slug, item.id);
    if (here.current !== slug) {
      return;
    }
    running.current = false;
    setBusy(false);
    if (outcome.kind === "ok") {
      setAsked(null);
      remove(item.id);
      setMessage(
        action === "restore"
          ? `"${item.title}" ${words.restored}`
          : `"${item.title}" was deleted for good.`,
      );
      moveToTitle();
      return;
    }
    if (outcome.error === "not_restorable") {
      setAsked(null);
      setProblem(`This can't be ${action === "restore" ? "restored" : "deleted now"}. ${GONE}`);
      reread();
      moveToTitle();
      return;
    }
    const text = whyNot(
      outcome,
      `"${item.title}" could not be ${action === "restore" ? "restored" : "deleted"}. Try again.`,
    );
    // A refusal for billing or suspension takes the buttons away, and the dialog with them.
    if (action === "restore" || refusalText(outcome.status) !== null) {
      setAsked(null);
      setProblem(text);
    } else {
      setDialogError(text);
    }
  };

  const items = load.kind === "ready" ? load.items : [];
  const names = rowNames(items, timeZone);

  return (
    <div className="flex flex-col gap-3">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">{`Loading deleted ${kind}`}</span>
          <Skeleton />
        </div>
      ) : null}
      {load.kind === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">{load.text}</Alert>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              reread();
              moveToTitle();
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {load.kind === "ready" && items.length === 0 ? (
        <EmptyState message={`No deleted ${kind}.`} />
      ) : null}
      {items.length > 0 ? (
        <DataTable
          aria-label={`Deleted ${kind}`}
          rows={[...items]}
          rowKey={(item) => item.id}
          columns={[
            {
              key: "title",
              header: words.name,
              primary: true,
              // The title takes the squeeze on a narrow window, not the two buttons.
              render: (item) => (
                <span className="block min-w-28 [overflow-wrap:anywhere]">{item.title}</span>
              ),
            },
            {
              key: "by",
              header: "Deleted by",
              render: (item) => (
                <span className="block min-w-24 [overflow-wrap:anywhere]">{item.deletedBy}</span>
              ),
            },
            {
              key: "at",
              header: "Deleted",
              render: (item) => deletedMoment(timeZone, item.deletedAt),
            },
            {
              key: "goes",
              header: "Deleted for good on",
              render: (item) => deletedDay(timeZone, item.purgeAfter),
            },
            ...(writesOff
              ? []
              : [
                  {
                    key: "actions",
                    header: "Actions",
                    render: (item: DeletedItem) => (
                      <div className="flex justify-end gap-2 max-sm:flex-wrap">
                        <Button
                          type="button"
                          variant="outline"
                          aria-label={`Restore ${names.get(item.id) ?? item.title}`}
                          disabled={busy}
                          focusableWhenDisabled
                          onClick={() => void act("restore", item)}
                        >
                          Restore
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          aria-label={`Delete now: ${names.get(item.id) ?? item.title}`}
                          disabled={busy}
                          focusableWhenDisabled
                          onClick={() => {
                            if (running.current) {
                              return;
                            }
                            setDialogError(null);
                            setShownAsk(item);
                            setAsked(item);
                          }}
                        >
                          Delete now
                        </Button>
                      </div>
                    ),
                  },
                ]),
          ]}
        />
      ) : null}
      {load.kind === "ready" && (place.cursors.length > 1 || load.nextCursor !== null) ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {place.cursors.length > 1 ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setPlace({ ...place, cursors: place.cursors.slice(0, -1) });
                moveToTitle();
              }}
            >
              Previous page
            </Button>
          ) : null}
          <Pagination
            cursor={load.nextCursor}
            onNext={(next) => {
              setPlace({ ...place, cursors: [...place.cursors, next] });
              moveToTitle();
            }}
          />
        </div>
      ) : null}
      <ConfirmDialog
        open={asked !== null && !writesOff}
        onOpenChange={(open) => {
          if (!open && !running.current) {
            setAsked(null);
          }
        }}
        title="Delete for good?"
        description={[
          `"${shownAsk?.title ?? ""}" is deleted for good now. This can't be undone.`,
          words.goesWith,
        ]
          .filter((part) => part !== "")
          .join(" ")}
        confirmLabel="Delete now"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== null ? { error: dialogError } : {})}
        onConfirm={() => {
          if (asked !== null) {
            void act("delete-now", asked);
          }
        }}
      />
    </div>
  );
}
