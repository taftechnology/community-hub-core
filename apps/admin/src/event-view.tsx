import {
  Alert,
  Button,
  ConfirmDialog,
  DescriptionList,
  type DescriptionListItem,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";

import {
  browserTimeZone,
  deleteEvent,
  duplicateEvent,
  eventBadge,
  type EventDetail,
  type Failure,
  failureText,
  formatEventDays,
  formatEventTimes,
  formatInstant,
  getEvent,
  type IsCurrent,
  LOCATION_LABELS,
  unpublishEvent,
} from "./events-api";
import { keptUntil } from "./deleted-items-api";
import { PrivatePicture, usePrivateLinks } from "./event-pictures";
import { useWritesOff } from "./writes-off";

// The page of one event. Opening it from the list hands it the event the `view` route returned;
// reading it again (after a save or a refused write) uses `get`, which counts no view.
//
// Every request takes a generation number, and an answer that was overtaken, or that arrives after
// the page is gone (another screen or another community), is dropped whole.

const TEXT = {
  loading: "Loading event",
  loadFailed: "The event could not be loaded.",
  duplicateFailed: "The event could not be duplicated. Try again.",
  deleteFailed: "The event could not be deleted. Try again.",
  draftFailed: "The event could not be moved to drafts. Try again.",
} as const;

export function deleteWording(total: number, timeZone: string): string {
  const question = `Delete this event? ${keptUntil(timeZone)}`;
  if (total === 0) {
    return question;
  }
  return total === 1
    ? `${question} Its 1 RSVP goes with it.`
    : `${question} Its ${total.toLocaleString("en-AU")} RSVPs go with it.`;
}

/** The event changed, or went, or is no longer the caller's: what is on the screen is out of date. */
function outOfDate(outcome: Failure): boolean {
  return (
    outcome.kind === "failed" &&
    (outcome.status === 409 || outcome.status === 403 || outcome.status === 404)
  );
}

function text(value: string | null | undefined) {
  return value === null || value === undefined || value === "" ? "None" : value;
}

/** A link the service sent. Anything that is not https is shown as text and cannot be followed. */
function link(value: string | null) {
  if (value === null || !/^https:\/\//i.test(value)) {
    return text(value);
  }
  return (
    <a
      href={value}
      target="_blank"
      rel="noopener noreferrer"
      className="break-all text-primary-ink underline underline-offset-4"
    >
      {value}
    </a>
  );
}

function itemsOf(event: EventDetail): DescriptionListItem[] {
  const inPerson = event.locationType !== "online";
  const online = event.locationType !== "physical";
  return [
    {
      term: "Description",
      value: <span className="whitespace-pre-wrap">{text(event.description)}</span>,
    },
    { term: "Categories", value: text(event.categories.join(", ")) },
    { term: "Tags", value: text(event.tags.join(", ")) },
    { term: "Date", value: formatEventDays(event) ?? "None" },
    { term: "Time", value: formatEventTimes(event) ?? "None" },
    { term: "Location type", value: LOCATION_LABELS[event.locationType] },
    ...(inPerson
      ? [
          { term: "Address", value: text(event.address) },
          { term: "City", value: text(event.city) },
          { term: "State", value: text(event.state) },
          { term: "Postcode", value: text(event.postcode) },
        ]
      : []),
    ...(online
      ? [
          { term: "Online platform", value: text(event.onlinePlatform) },
          { term: "Meeting link", value: link(event.meetingLink) },
        ]
      : []),
    {
      term: "Capacity",
      value: event.capacity === null ? "Unlimited" : event.capacity.toLocaleString("en-AU"),
    },
    { term: "Seats taken", value: event.seatsTaken.toLocaleString("en-AU") },
    { term: "Total RSVPs", value: event.rsvpTotal.toLocaleString("en-AU") },
    { term: "Require RSVP", value: event.requireRsvp ? "Yes" : "No" },
    { term: "External ticketing link", value: link(event.externalTicketingUrl) },
    { term: "Video link", value: link(event.videoUrl) },
    {
      term: "Publish time",
      value: event.publishAt === null ? "None" : formatInstant(event.publishAt),
    },
    { term: "Views", value: event.views.toLocaleString("en-AU") },
    { term: "Organiser", value: text(event.organiser) },
    { term: "Created", value: formatInstant(event.createdAt) },
    { term: "Updated", value: formatInstant(event.updatedAt) },
  ];
}

type PageLoad =
  | { readonly kind: "loading" }
  | { readonly kind: "failed"; readonly message: string; readonly canRetry: boolean }
  | { readonly kind: "ready"; readonly event: EventDetail };

export interface EventPageProps {
  readonly communitySlug: string;
  readonly eventId: string;
  /** The event already in hand, or null to read it with `get`. */
  readonly initial: EventDetail | null;
  /** What was just done, said when the page opens. */
  readonly message: string | undefined;
  /** Whether this person may open the RSVP report (and so see its button at all). */
  readonly canSeeRsvps: boolean;
  /** The community's zone, for the date in the delete question. The browser's when not known. */
  readonly timeZone?: string | null;
  readonly onBack: () => void;
  readonly onEdit: () => void;
  readonly onReport: (event: EventDetail) => void;
  readonly onDuplicated: (copy: EventDetail) => void;
  readonly onDeleted: () => void;
}

export function EventPage({
  communitySlug,
  eventId,
  initial,
  message,
  canSeeRsvps,
  timeZone,
  onBack,
  onEdit,
  onReport,
  onDuplicated,
  onDeleted,
}: EventPageProps) {
  const { writesOff, refused } = useWritesOff();
  const [load, setLoad] = useState<PageLoad>(
    initial === null ? { kind: "loading" } : { kind: "ready", event: initial },
  );
  const [attempt, setAttempt] = useState(0);
  const [said, setSaid] = useState<string | null>(message ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asked, setAsked] = useState<"duplicate" | "delete" | null>(null);
  // The dialog keeps its words while it closes.
  const lastAsked = useRef<"duplicate" | "delete">("duplicate");
  const [cancelled, setCancelled] = useState<"duplicate" | "delete" | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const duplicateRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  // Focus is owed to the page: when it opens, and after it was read again.
  const focusOwed = useRef(true);
  const gens = useRef({ load: 0, write: 0 });
  const mounted = useRef(false);
  const startedAttempt = useRef<number | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function guard(kind: "load" | "write"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  useEffect(() => {
    if (attempt === 0 && initial !== null) {
      return;
    }
    // One request for one attempt, also when React runs this effect twice in development.
    if (startedAttempt.current === attempt) {
      return;
    }
    startedAttempt.current = attempt;
    setLoad({ kind: "loading" });
    const isCurrent = guard("load");
    void (async () => {
      const outcome = await getEvent(communitySlug, eventId, browserTimeZone(), isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({
          kind: "failed",
          message: failureText(outcome, TEXT.loadFailed),
          canRetry:
            outcome.kind === "unavailable" || (outcome.status !== 403 && outcome.status !== 404),
        });
        return;
      }
      setLoad({ kind: "ready", event: outcome.data });
    })();
    // The community and the event do not change while the page is mounted.
  }, [attempt]);

  useEffect(() => {
    if (load.kind === "loading" || !focusOwed.current) {
      return;
    }
    if (load.kind === "ready") {
      focusOwed.current = false;
      headingRef.current?.focus();
    } else {
      // Nothing to show yet: the debt stays until the event is read.
      (retryRef.current ?? backRef.current)?.focus();
    }
  }, [load]);

  useEffect(() => {
    if (cancelled === null || asked !== null) {
      return;
    }
    (cancelled === "delete" ? deleteRef : duplicateRef).current?.focus();
    setCancelled(null);
  }, [cancelled, asked]);

  // New links only, with `get`: reading the pictures again is not another view.
  const links = usePrivateLinks(async () => {
    const outcome = await getEvent(
      communitySlug,
      eventId,
      browserTimeZone(),
      () => mounted.current,
    );
    if (outcome.kind === "ok") {
      const { banner, gallery } = outcome.data;
      setLoad((current) =>
        current.kind === "ready"
          ? { kind: "ready", event: { ...current.event, banner, gallery } }
          : current,
      );
    }
  });

  function readAgain() {
    focusOwed.current = true;
    setAttempt((value) => value + 1);
  }

  async function moveToDrafts(event: EventDetail) {
    const isCurrent = guard("write");
    setBusy(true);
    setProblem(null);
    setSaid(null);
    const outcome = await unpublishEvent(communitySlug, event.id, event.updatedAt, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      setSaid("Event moved to drafts.");
      setLoad({ kind: "ready", event: outcome.data });
      // The button that was used is gone from a draft.
      headingRef.current?.focus();
      return;
    }
    setProblem(refused(outcome) ?? failureText(outcome, TEXT.draftFailed));
    if (outOfDate(outcome)) {
      readAgain();
    }
  }

  async function confirm(kind: "duplicate" | "delete") {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome =
      kind === "delete"
        ? await deleteEvent(communitySlug, eventId, isCurrent)
        : await duplicateEvent(communitySlug, eventId, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      const refusal = refused(outcome);
      if (refusal !== null) {
        setAsked(null);
        setProblem(refusal);
        return;
      }
      setDialogError(
        failureText(outcome, kind === "delete" ? TEXT.deleteFailed : TEXT.duplicateFailed),
      );
      return;
    }
    setAsked(null);
    if ("id" in outcome.data) {
      onDuplicated(outcome.data);
    } else {
      onDeleted();
    }
  }

  function ask(kind: "duplicate" | "delete") {
    lastAsked.current = kind;
    setDialogError(undefined);
    setAsked(kind);
  }

  const event = load.kind === "ready" ? load.event : null;
  const badge = event === null ? null : eventBadge(event);
  const shownAsk = asked ?? lastAsked.current;

  return (
    <>
      <div>
        <Button ref={backRef} type="button" variant="outline" onClick={onBack}>
          Back to Events
        </Button>
      </div>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {said}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">{TEXT.loading}</span>
          <Skeleton />
        </div>
      ) : null}
      {load.kind === "failed" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">{load.message}</Alert>
          {load.canRetry ? (
            <Button ref={retryRef} type="button" variant="outline" onClick={readAgain}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}

      {event !== null && badge !== null ? (
        <>
          {writesOff ? null : (
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={onEdit}>
                Edit
              </Button>
              <Button
                ref={duplicateRef}
                type="button"
                variant="outline"
                disabled={busy}
                focusableWhenDisabled
                onClick={() => {
                  ask("duplicate");
                }}
              >
                Duplicate
              </Button>
              {event.status !== "draft" ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  focusableWhenDisabled
                  onClick={() => void moveToDrafts(event)}
                >
                  Move to drafts
                </Button>
              ) : null}
              <Button
                ref={deleteRef}
                type="button"
                variant="destructive"
                disabled={busy}
                focusableWhenDisabled
                onClick={() => {
                  ask("delete");
                }}
              >
                Delete
              </Button>
            </div>
          )}
          {event.banner !== null ? (
            <PrivatePicture
              id={event.banner.fileId}
              url={event.banner.url}
              confirmed={event.banner.confirmed}
              alt={event.banner.alt ?? "Event banner"}
              links={links}
              className="max-h-80 w-full rounded-lg object-cover"
            />
          ) : null}
          <Panel title={event.title} headingRef={headingRef} headingTabIndex={-1}>
            <div>
              <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
            </div>
            <DescriptionList items={itemsOf(event)} />
            {event.gallery.length > 0 ? (
              <ul
                aria-label="Gallery"
                className="m-0 grid list-none grid-cols-2 gap-2 p-0 sm:grid-cols-4"
              >
                {event.gallery.map((picture, index) => (
                  <li key={picture.fileId}>
                    <PrivatePicture
                      id={picture.fileId}
                      url={picture.url}
                      confirmed={picture.confirmed}
                      alt={picture.alt ?? `Gallery picture ${String(index + 1)}`}
                      links={links}
                      className="aspect-square w-full rounded-md object-cover"
                    />
                  </li>
                ))}
              </ul>
            ) : null}
          </Panel>
          {canSeeRsvps ? (
            <Panel title="RSVPs">
              <div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    onReport(event);
                  }}
                >
                  RSVP report
                </Button>
              </div>
            </Panel>
          ) : null}
        </>
      ) : null}

      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => {
          if (!open) {
            setCancelled(asked);
            setAsked(null);
          }
        }}
        title={shownAsk === "delete" ? "Delete event?" : "Duplicate event?"}
        description={
          shownAsk === "delete"
            ? deleteWording(event?.rsvpTotal ?? 0, timeZone ?? browserTimeZone())
            : "Are you sure you want to duplicate this event?"
        }
        confirmLabel={shownAsk === "delete" ? "Delete" : "Duplicate"}
        cancelLabel="Cancel"
        tone={shownAsk === "delete" ? "danger" : "default"}
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => {
          if (asked !== null) {
            void confirm(asked);
          }
        }}
      />
    </>
  );
}
