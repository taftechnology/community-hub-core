import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  createLifeEvent,
  deleteLifeEvent,
  type LifeEvent,
  type LifeEventSubject,
  type LifeEventType,
  listLifeEvents,
  restoreLifeEvent,
  updateLifeEvent,
} from "./api";
import { ChildValue } from "./child-view";
import { useCommunity } from "./community";
import { readErrorCode } from "./duplicate-deleted";
import {
  LifeEventCardPhoto,
  LifeEventPhotoDialog,
  LifeEventPhotosField,
  photoCountText,
  PrivateLinksScope,
  useLifeEventPhotos,
  useLifeEventViewer,
} from "./life-event-photos";
import type { PrivateLinks } from "./private-uploads";
import { useWritesOff } from "./writes-off";

export type LifeEventsPanelProps = {
  // Person mode: one person's events, under their name.
  personId?: string;
  personName?: string;
  // Family mode: the family's events and its adults'. `adults` are the people a new event can be
  // about, besides the family. A child is never one of them.
  householdId?: string;
  adults?: { personId: string; name: string }[];
  isReadOnly?: boolean;
  canManage?: boolean;
  // Delete, restore and the Deleted filter: the routes' own permissions, which the caller knows.
  canDelete?: boolean;
  // A child's life events. The list carries ids and versions only, each field is read with its own
  // View (ADR 0017), and a child's event is added or deleted here but not changed.
  child?: boolean;
};

type ChildRow = { eventId: string; version?: number; deletedAt?: string };

// The rows on screen, which of the two lists they came from, and which read of it.
type Loaded = {
  turn: number;
  deleted: boolean;
  events: LifeEvent[];
  childRows: ChildRow[];
  childNumbers: Map<string, number>;
  truncated: boolean;
};

type DeleteTarget = { eventId: string; version: number; heading: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

const LIFE_EVENT_TYPES: { key: LifeEventType; label: string }[] = [
  { key: "baptism", label: "Baptism" },
  { key: "first_communion", label: "First Communion" },
  { key: "marriage", label: "Marriage" },
  { key: "funeral", label: "Funeral" },
  { key: "birth", label: "Birth" },
  { key: "death", label: "Death" },
  { key: "graduation", label: "Graduation" },
  { key: "anniversary", label: "Anniversary" },
  { key: "other", label: "Other" },
];

const FAMILY = "family";
const CHILD_WARNING = "Don't record a child's details here. Add them to the child's own record.";
const DELETE_BODY = "It is hidden now and can be restored for 30 days. After that it is erased.";
const TITLE_ERROR = "Enter a title of 1 to 200 characters.";
const DATE_ERROR = "Check the date: it cannot be in the future or before 1900.";
const SAVE_FAILED = "Failed to save life event";
const PHOTOS_UPLOADING = "Photos are uploading.";
const PHOTO_NOT_UPLOADED = "A photo did not upload. Remove it, then add another.";
const PHOTO_UNUSABLE = "One of the photos can't be used. Remove it and add it again.";

// The photo refusals say what they are in `error`.
async function photoRefusal(response: Response): Promise<string | null> {
  try {
    const data: unknown = await response.json();
    return isRecord(data) && typeof data.error === "string" ? data.error : null;
  } catch {
    return null;
  }
}

function formatType(type: string): string {
  const match = LIFE_EVENT_TYPES.find((t) => t.key === type);
  return match ? match.label : type;
}

// An event saved before events had titles is named by its type.
function eventName(event: LifeEvent): string {
  return event.title ? event.title : formatType(event.type);
}

function todayInSydney(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Sydney",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function hiddenOn(deletedAt: string | undefined): string {
  const date = new Date(deletedAt ?? "");
  return Number.isNaN(date.getTime())
    ? ""
    : new Intl.DateTimeFormat("en-AU", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "Australia/Sydney",
      }).format(date);
}

// Only the id, the version and the hidden date are taken from a child's item, whatever it carries.
export function childRow(item: unknown): ChildRow[] {
  if (!isRecord(item) || typeof item.eventId !== "string") {
    return [];
  }
  return [
    {
      eventId: item.eventId,
      ...(typeof item.version === "number" ? { version: item.version } : {}),
      ...(typeof item.deletedAt === "string" ? { deletedAt: item.deletedAt } : {}),
    },
  ];
}

// A child's event is named "Life event N". N is its place among all of the child's events, hidden
// ones too, so it is the same in both lists. Ids are UUIDv7: their order is the order of creation.
function numberChildEvents(rows: ChildRow[]): Map<string, number> {
  const ids = [...new Set(rows.map((row) => row.eventId))].sort();
  return new Map(ids.map((id, index) => [id, index + 1]));
}

async function listItems(response: Response): Promise<{ items: unknown[]; truncated: boolean }> {
  const data = (await response.json()) as { items?: unknown; truncated?: unknown };
  return {
    items: Array.isArray(data.items) ? data.items : [],
    truncated: data.truncated === true,
  };
}

function none() {
  return <span className="text-muted-foreground">None</span>;
}

export function LifeEventsPanel({
  personId = "",
  personName = "",
  householdId,
  adults = [],
  isReadOnly = false,
  canManage = false,
  canDelete = false,
  child = false,
}: LifeEventsPanelProps) {
  const { slug } = useCommunity();
  const { writesOff, refused } = useWritesOff();
  const family = householdId !== undefined;
  const subjectId = householdId ?? personId;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [showDeleted, setShowDeleted] = useState(false);

  const [formMode, setFormMode] = useState<"none" | "add" | "edit">("none");
  const [editingEvent, setEditingEvent] = useState<LifeEvent | null>(null);

  const [formAbout, setFormAbout] = useState(FAMILY);
  const [formTitle, setFormTitle] = useState("");
  const [titleError, setTitleError] = useState(false);
  const [dateError, setDateError] = useState(false);
  // The field to move to once its error is on screen.
  const [invalidField, setInvalidField] = useState<"title" | "date" | null>(null);
  const [formType, setFormType] = useState<LifeEventType>("baptism");
  const [formDate, setFormDate] = useState("");
  const [formPlace, setFormPlace] = useState("");
  const [formNotes, setFormNotes] = useState("");
  const photos = useLifeEventPhotos(slug);
  const viewer = useLifeEventViewer(slug);
  const formRef = useRef<HTMLFormElement>(null);
  const photosBoxId = `life-event-photos-box-${subjectId}`;
  // Where a refused save puts focus among the photos, once its message is on screen.
  const [photoFocus, setPhotoFocus] = useState<{ box: true } | { failed: string } | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isConflict, setIsConflict] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteError, setDeleteError] = useState(false);
  // True while a delete or a restore is on its way.
  const [changing, setChanging] = useState(false);
  const changingRef = useRef(false);
  const [status, setStatus] = useState("");
  const [focusPending, setFocusPending] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const loadErrorRef = useRef<HTMLDivElement>(null);
  const actionErrorRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  // The button that opened the form. The Add button leaves the page while the form is open.
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | "add">("add");
  const [returnFocus, setReturnFocus] = useState(false);

  const generation = useRef(0);
  // Changes with the community and the subject: an answer to an earlier write is then ignored.
  const scope = useRef(0);

  const deletedView = showDeleted && canDelete;

  const loadEvents = useCallback(async () => {
    // No community yet (the list of communities is still loading): wait, and show the loading state.
    if (!slug) {
      return;
    }
    if (!subjectId) {
      setLoaded({
        turn: 0,
        deleted: deletedView,
        events: [],
        childRows: [],
        childNumbers: new Map(),
        truncated: false,
      });
      setLoading(false);
      return;
    }

    const currentGen = ++generation.current;
    setLoading(true);
    setError(false);

    const subject: LifeEventSubject =
      householdId !== undefined ? { householdId } : { personId: subjectId };
    // A child's numbering needs both lists. The hidden one is read only by those who may see it.
    const [response, other] = await Promise.all([
      listLifeEvents(slug, subject, deletedView),
      child && canDelete ? listLifeEvents(slug, subject, !deletedView) : null,
    ]);

    if (generation.current !== currentGen) {
      return;
    }

    if (
      response === "unavailable" ||
      !response.ok ||
      (other !== null && (other === "unavailable" || !other.ok))
    ) {
      setError(true);
      setLoading(false);
      return;
    }

    try {
      const { items, truncated } = await listItems(response);
      const otherItems = other === null ? [] : (await listItems(other)).items;
      if (generation.current !== currentGen) {
        return;
      }
      const childRows = child ? items.flatMap(childRow) : [];
      setLoaded({
        turn: currentGen,
        deleted: deletedView,
        events: child ? [] : (items as LifeEvent[]),
        childRows,
        childNumbers: numberChildEvents([...childRows, ...otherItems.flatMap(childRow)]),
        truncated,
      });
    } catch {
      if (generation.current !== currentGen) {
        return;
      }
      setError(true);
    } finally {
      if (generation.current === currentGen) {
        setLoading(false);
      }
    }
  }, [slug, subjectId, householdId, child, canDelete, deletedView]);

  useEffect(() => {
    void loadEvents();
    return () => {
      generation.current += 1;
    };
  }, [loadEvents]);

  // A community or subject that changes drops everything begun for the one before. The first
  // answer of the community list (from none to one) changes nothing.
  const scopeKey = useRef({ slug, subjectId });
  useEffect(() => {
    const previous = scopeKey.current;
    scopeKey.current = { slug, subjectId };
    if (!previous.slug || (previous.slug === slug && previous.subjectId === subjectId)) {
      return;
    }
    scope.current += 1;
    changingRef.current = false;
    setChanging(false);
    setShowDeleted(false);
    setStatus("");
    setFocusPending(false);
    closeForm();
    viewer.close();
    setDeleteTarget(null);
  }, [slug, subjectId]);

  // New links for the photos on screen, read quietly: the table, an open form and focus stay.
  async function renewPhotoLinks() {
    const mine = generation.current;
    const subject: LifeEventSubject =
      householdId !== undefined ? { householdId } : { personId: subjectId };
    const response = await listLifeEvents(slug, subject, false);
    if (generation.current !== mine || response === "unavailable" || !response.ok) {
      return;
    }
    let items: LifeEvent[];
    try {
      items = (await listItems(response)).items as LifeEvent[];
    } catch {
      return;
    }
    if (generation.current !== mine) {
      return;
    }
    const urls = new Map(items.map((item) => [item.eventId, item.firstPhotoUrl]));
    setLoaded((current) =>
      current === null
        ? null
        : {
            ...current,
            events: current.events.map((event) => ({
              ...event,
              firstPhotoUrl: urls.get(event.eventId) ?? event.firstPhotoUrl,
            })),
          },
    );
  }

  // After a change the control that was used is often gone. Once the list is back, focus goes to
  // the message that says what happened or, where there is none, to the heading.
  useEffect(() => {
    if (focusPending && !loading) {
      (loadErrorRef.current ?? actionErrorRef.current ?? headingRef.current)?.focus();
      setFocusPending(false);
    }
  }, [focusPending, loading]);

  useEffect(() => {
    if (invalidField !== null) {
      (invalidField === "title" ? titleRef : dateRef).current?.focus();
      setInvalidField(null);
    }
  }, [invalidField]);

  useEffect(() => {
    if (photoFocus === null) {
      return;
    }
    const find = (selector: string) => formRef.current?.querySelector<HTMLElement>(selector);
    if ("box" in photoFocus) {
      find(`[id="${photosBoxId}"]`)?.focus();
    } else {
      // A photo that can't be opened has no Try again, only its Remove.
      (
        find(`[data-focus="${photoFocus.failed}:again"]`) ??
        find(`[data-focus="${photoFocus.failed}:remove"]`)
      )?.focus();
    }
    setPhotoFocus(null);
  }, [photoFocus, photosBoxId]);

  // After Cancel, focus goes back to the button that opened the form.
  useLayoutEffect(() => {
    if (!returnFocus || formMode !== "none") {
      return;
    }
    const opener = openerRef.current === "add" ? addButtonRef.current : openerRef.current;
    (opener?.isConnected ? opener : headingRef.current)?.focus();
    setReturnFocus(false);
  }, [returnFocus, formMode]);

  function clearMessages() {
    setActionError(null);
    setIsConflict(false);
    setTitleError(false);
    setDateError(false);
  }

  function closeForm() {
    photos.reset();
    setFormMode("none");
    setEditingEvent(null);
    clearMessages();
  }

  function cancelForm() {
    closeForm();
    setReturnFocus(true);
  }

  function startAdd() {
    photos.reset();
    openerRef.current = "add";
    setFormMode("add");
    setEditingEvent(null);
    setFormAbout(FAMILY);
    setFormTitle("");
    setFormType("baptism");
    setFormDate(todayInSydney());
    setFormPlace("");
    setFormNotes("");
    setStatus("");
    clearMessages();
  }

  function startEdit(event: LifeEvent, opener: HTMLElement) {
    photos.reset();
    if (event.photoCount) {
      photos.open(event.eventId);
    }
    openerRef.current = opener;
    setFormMode("edit");
    setEditingEvent(event);
    setFormAbout(event.subject ?? "");
    setFormTitle(event.title ?? "");
    setFormType(event.type);
    setFormDate(event.date);
    setFormPlace(event.place ?? "");
    setFormNotes(event.notes ?? "");
    setStatus("");
    clearMessages();
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (isReadOnly || writesOff || !slug || !subjectId) return;

    clearMessages();
    // Counted in code points, as the service counts them, not in UTF-16 units.
    const title = formTitle.trim();
    const length = [...title].length;
    // The form is noValidate, so that these messages show and not the browser's own.
    const badTitle = length < 1 || length > 200;
    if (badTitle || !formDate) {
      setTitleError(badTitle);
      setDateError(!formDate);
      setInvalidField(badTitle ? "title" : "date");
      return;
    }

    // The Save button is off while photos upload; Enter in a field still sends the form.
    if (photos.uploading) {
      return;
    }
    if (photos.failed !== null) {
      setActionError(PHOTO_NOT_UPLOADED);
      setPhotoFocus({ failed: photos.failed });
      return;
    }
    if (photos.needsConfirm && !photos.ticked) {
      photos.refuseBox();
      setPhotoFocus({ box: true });
      return;
    }

    const fields = {
      title,
      type: formType,
      date: formDate,
      place: formPlace.trim() || null,
      notes: formNotes.trim() || null,
    };
    let response: Response | "unavailable";
    setSubmitting(true);
    if (formMode === "add") {
      const subject: LifeEventSubject =
        householdId === undefined
          ? { personId: subjectId }
          : formAbout === FAMILY
            ? { householdId }
            : { personId: formAbout };
      response = await createLifeEvent({
        communitySlug: slug,
        ...subject,
        ...fields,
        ...photos.changes(),
      });
    } else if (editingEvent) {
      response = await updateLifeEvent({
        communitySlug: slug,
        eventId: editingEvent.eventId,
        version: editingEvent.version,
        ...fields,
        ...photos.changes(),
      });
    } else {
      setSubmitting(false);
      return;
    }
    setSubmitting(false);

    const words = response === "unavailable" ? null : refused(response);
    if (words !== null) {
      setActionError(words);
      return;
    }
    if (response !== "unavailable" && response.status === 409) {
      if (formMode === "add") {
        setActionError("There are already 50 life events. Delete one to add another.");
      } else {
        setIsConflict(true);
      }
      return;
    }
    if (response !== "unavailable" && response.status === 422) {
      const refusal = await photoRefusal(response);
      if (refusal === "no_children_confirmation") {
        photos.tick(false);
        photos.refuseBox();
        setPhotoFocus({ box: true });
        return;
      }
      setActionError(refusal === "photo_unusable" ? PHOTO_UNUSABLE : SAVE_FAILED);
      return;
    }
    if (response !== "unavailable" && response.status === 400) {
      setDateError(true);
      setInvalidField("date");
      return;
    }
    if (response === "unavailable" || !response.ok) {
      setActionError(SAVE_FAILED);
      return;
    }

    closeForm();
    await reload();
  }

  // For a control that is about to leave the page: focus moves to the heading at once, and to the
  // load failure if the list cannot be read.
  async function reload() {
    headingRef.current?.focus();
    setFocusPending(true);
    await loadEvents();
  }

  async function handleRefreshConflict() {
    closeForm();
    await reload();
  }

  function finishChange(message: string) {
    setStatus(message);
    setFocusPending(true);
    void loadEvents();
  }

  // One delete or restore at a time. An answer for an earlier community or subject is dropped.
  async function change(send: () => Promise<void>) {
    if (changingRef.current) {
      return;
    }
    changingRef.current = true;
    setChanging(true);
    setStatus("");
    clearMessages();
    const mine = scope.current;
    try {
      await send();
    } finally {
      if (scope.current === mine) {
        changingRef.current = false;
        setChanging(false);
      }
    }
  }

  async function confirmDelete() {
    const target = deleteTarget;
    if (target === null || !slug) return;
    await change(async () => {
      setDeleteError(false);
      const mine = scope.current;
      const response = await deleteLifeEvent({
        communitySlug: slug,
        eventId: target.eventId,
        version: target.version,
      });
      if (scope.current !== mine) return;
      const words = response === "unavailable" ? null : refused(response);
      if (words !== null) {
        // The dialog only asks: it closes, and the sentence shows on the page.
        setDeleteTarget(null);
        setActionError(words);
        setFocusPending(true);
        void loadEvents();
      } else if (response !== "unavailable" && response.status === 204) {
        setDeleteTarget(null);
        closeForm();
        finishChange("Life event deleted");
      } else if (response !== "unavailable" && response.status === 409) {
        setDeleteTarget(null);
        setIsConflict(true);
      } else if (response !== "unavailable" && response.status === 404) {
        setDeleteTarget(null);
        setActionError("This life event is no longer there.");
        // Not at once: the dialog is still closing.
        setFocusPending(true);
        void loadEvents();
      } else {
        setDeleteError(true);
      }
    });
  }

  async function restore(eventId: string, version: number) {
    if (!slug) return;
    await change(async () => {
      const mine = scope.current;
      const response = await restoreLifeEvent({ communitySlug: slug, eventId, version });
      if (scope.current !== mine) return;
      if (response === "unavailable") {
        setActionError("Failed to restore life event");
        setFocusPending(true);
        return;
      }
      const words = refused(response);
      if (words !== null) {
        setActionError(words);
        setFocusPending(true);
        return;
      }
      if (response.status === 204) {
        finishChange("Life event restored");
        return;
      }
      if (response.status === 409) {
        const code = await readErrorCode(response);
        if (scope.current !== mine) return;
        // The cap and a changed event answer alike, with nothing in them.
        setActionError(
          code === "subject_hidden"
            ? "Restore the person or family first, then restore this life event."
            : "This life event could not be restored. It has changed, or there are already 50 life events.",
        );
        setFocusPending(true);
        // The next Restore needs the version the event has now.
        void loadEvents();
        return;
      }
      if (response.status === 404) {
        setActionError("This life event can no longer be restored.");
        setFocusPending(true);
        void loadEvents();
        return;
      }
      setActionError("Failed to restore life event");
      setFocusPending(true);
    });
  }

  // One level below the panel's own heading.
  const FormHeading = child ? "h6" : family ? "h4" : "h5";
  const canWrite = canManage && !isReadOnly && !writesOff;
  const canRemove = canDelete && !isReadOnly && !writesOff;
  const shown = loaded !== null && loaded.deleted === deletedView ? loaded : null;
  const events = shown?.events ?? [];
  const childRows = shown?.childRows ?? [];
  const rowCount = child ? childRows.length : events.length;
  const ready = !loading && !error && shown !== null;
  const showWarning = family && formMode !== "none" && formAbout === FAMILY;
  const warningId = `life-event-warning-${subjectId}`;

  function whoName(event: LifeEvent): string {
    if (!family) return personName;
    if (event.subject === FAMILY) return "Family";
    return adults.find((adult) => adult.personId === event.subject)?.name ?? "Family member";
  }

  function restoreButton(eventId: string, version: number | undefined, label: string) {
    return version === undefined ? null : (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Restore ${label}`}
        disabled={changing}
        focusableWhenDisabled
        onClick={() => void restore(eventId, version)}
      >
        Restore
      </Button>
    );
  }

  function deleteButton(target: DeleteTarget | null, label: string) {
    return target === null ? null : (
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={`Delete ${label}`}
        onClick={() => {
          setStatus("");
          setDeleteError(false);
          setDeleteTarget(target);
        }}
      >
        Delete
      </Button>
    );
  }

  const childNumber = (row: ChildRow) => shown?.childNumbers.get(row.eventId);

  const childColumns: DataTableColumn<ChildRow>[] = [
    {
      key: "event",
      header: "Life event",
      primary: true,
      render: (row) => `Life event ${childNumber(row)}`,
    },
    ...(deletedView
      ? [
          {
            key: "hidden",
            header: "Hidden on",
            render: (row: ChildRow) => hiddenOn(row.deletedAt),
          },
        ]
      : (
          [
            { key: "title", header: "Title" },
            { key: "type", header: "Type" },
            { key: "date", header: "Date" },
            { key: "place", header: "Place" },
            { key: "notes", header: "Notes" },
          ] as const
        ).map((column) => ({
          key: column.key,
          header: column.header,
          render: (row: ChildRow) => (
            <ChildValue
              target={{ personId, lifeEventId: row.eventId, field: column.key }}
              fieldName={`${column.key} of life event ${childNumber(row)}`}
              subject={personName}
              {...(column.key === "type" ? { format: formatType } : {})}
              {...(column.key === "title" ? { emptyText: "No title saved" } : {})}
            />
          ),
        }))),
    ...(canRemove
      ? [
          {
            key: "actions",
            header: "Actions",
            render: (row: ChildRow) => {
              const label = `life event ${childNumber(row)} for ${personName}`;
              return deletedView
                ? restoreButton(row.eventId, row.version, label)
                : deleteButton(
                    row.version === undefined
                      ? null
                      : {
                          eventId: row.eventId,
                          version: row.version,
                          heading: `Delete life event ${childNumber(row)}`,
                        },
                    label,
                  );
            },
          },
        ]
      : []),
  ];

  const hasActions = deletedView ? canRemove : canWrite || canRemove;
  // The column is there only when an event has photos.
  const withPhotos = events.some((event) => event.photoCount > 0);
  const columns = (links: PrivateLinks): DataTableColumn<LifeEvent>[] => [
    {
      key: "title",
      header: "Title",
      primary: true,
      render: (event) =>
        event.title ? (
          event.title
        ) : (
          <span className="flex flex-wrap gap-x-2">
            <span>{formatType(event.type)}</span>
            <span className="text-muted-foreground">No title saved</span>
          </span>
        ),
    },
    { key: "type", header: "Type", render: (event) => formatType(event.type) },
    {
      key: "date",
      header: "Date",
      render: (event) => <span className="whitespace-nowrap">{event.date}</span>,
    },
    { key: "place", header: "Place", render: (event) => event.place ?? none() },
    { key: "notes", header: "Notes", render: (event) => event.notes ?? none() },
    ...(family ? [{ key: "who", header: "Who", render: whoName }] : []),
    ...(withPhotos
      ? [
          {
            key: "photos",
            header: "Photos",
            render: (event: LifeEvent) => {
              if (!(event.photoCount > 0)) return null;
              // A hidden event's photos are counted and not shown.
              if (deletedView) return photoCountText(event.photoCount);
              return (
                <LifeEventCardPhoto
                  eventId={event.eventId}
                  count={event.photoCount}
                  url={event.firstPhotoUrl}
                  name={eventName(event)}
                  who={whoName(event)}
                  links={links}
                  onOpen={(opener) => viewer.open(event.eventId, eventName(event), opener)}
                />
              );
            },
          },
        ]
      : []),
    ...(deletedView
      ? [
          {
            key: "hidden",
            header: "Hidden on",
            render: (event: LifeEvent) => hiddenOn(event.deletedAt),
          },
        ]
      : []),
    ...(hasActions
      ? [
          {
            key: "actions",
            header: "Actions",
            render: (event: LifeEvent) => {
              const label = `${eventName(event)} for ${whoName(event)}`;
              if (deletedView) {
                return restoreButton(event.eventId, event.version, label);
              }
              return (
                <div className="flex flex-wrap gap-2">
                  {canWrite ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-label={`Edit ${label}`}
                      onClick={(click) => startEdit(event, click.currentTarget)}
                    >
                      Edit
                    </Button>
                  ) : null}
                  {canRemove
                    ? deleteButton(
                        {
                          eventId: event.eventId,
                          version: event.version,
                          heading: `Delete ${eventName(event)}?`,
                        },
                        label,
                      )
                    : null}
                </div>
              );
            },
          },
        ]
      : []),
  ];

  const tableLabel = family ? "Life events" : `Life events for ${personName}`;

  return (
    <div data-testid={`life-events-panel-${subjectId}`}>
      <Panel
        title={family ? "Life events" : `Life events: ${personName}`}
        level={child ? 5 : family ? 3 : 4}
        headingRef={headingRef}
        headingTabIndex={-1}
        actions={
          canWrite && formMode === "none" && !deletedView ? (
            <Button ref={addButtonRef} type="button" variant="outline" onClick={startAdd}>
              Add life event
            </Button>
          ) : null
        }
      >
        <p aria-live="polite" className="m-0 text-sm text-muted-foreground">
          {status}
        </p>

        {canDelete ? (
          <Field label={family ? "Show life events" : `Show life events for ${personName}`}>
            <Select
              id={`life-event-show-${subjectId}`}
              value={deletedView ? "deleted" : "current"}
              onChange={(e) => {
                closeForm();
                setStatus("");
                setShowDeleted(e.target.value === "deleted");
              }}
            >
              <option value="current">Current</option>
              <option value="deleted">Deleted</option>
            </Select>
          </Field>
        ) : null}

        {loading && shown === null ? (
          <>
            <Skeleton />
            <span className="sr-only">Loading life events...</span>
          </>
        ) : null}

        {error ? (
          <Alert ref={loadErrorRef} tabIndex={-1} variant="destructive" role="alert">
            <div className="flex flex-wrap items-center gap-2">
              <span>Failed to load life events</span>
              <Button type="button" onClick={() => void reload()}>
                Retry
              </Button>
            </div>
          </Alert>
        ) : null}

        {isConflict ? (
          <Alert variant="destructive" role="alert">
            <span>
              This record was modified by someone else. Please refresh to see the latest changes.
            </span>
            <Button type="button" onClick={() => void handleRefreshConflict()}>
              Refresh
            </Button>
          </Alert>
        ) : null}

        {actionError && !(actionError === PHOTO_NOT_UPLOADED && photos.failed === null) ? (
          <Alert ref={actionErrorRef} tabIndex={-1} variant="destructive" role="alert">
            <span>{actionError}</span>
          </Alert>
        ) : null}

        {formMode !== "none" ? (
          <form
            ref={formRef}
            noValidate
            onSubmit={handleSubmit}
            className="grid gap-4 rounded-md border border-border p-3"
          >
            <FormHeading className="font-medium text-sm">
              {formMode === "add" ? "Add Life Event" : "Edit Life Event"}
            </FormHeading>
            {family && formMode === "add" ? (
              <Field label="Who is it about">
                <Select
                  id={`life-event-about-${subjectId}`}
                  value={formAbout}
                  onChange={(e) => setFormAbout(e.target.value)}
                >
                  <option value={FAMILY}>Family</option>
                  {adults.map((adult) => (
                    <option key={adult.personId} value={adult.personId}>
                      {adult.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}

            <Field label="Title" {...(titleError ? { error: TITLE_ERROR } : {})}>
              <Input
                ref={titleRef}
                id={`life-event-title-${subjectId}`}
                type="text"
                value={formTitle}
                onChange={(e) => setFormTitle(e.target.value)}
                required
              />
            </Field>

            <Field label="Event type">
              <Select
                id={`life-event-type-${subjectId}`}
                value={formType}
                onChange={(e) => setFormType(e.target.value as LifeEventType)}
                required
              >
                {LIFE_EVENT_TYPES.map((t) => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </Field>

            <Field label="Date" {...(dateError ? { error: DATE_ERROR } : {})}>
              <Input
                ref={dateRef}
                id={`life-event-date-${subjectId}`}
                type="date"
                value={formDate}
                onChange={(e) => setFormDate(e.target.value)}
                required
              />
            </Field>

            <Field label="Place">
              <Input
                id={`life-event-place-${subjectId}`}
                type="text"
                maxLength={200}
                value={formPlace}
                onChange={(e) => setFormPlace(e.target.value)}
              />
            </Field>

            <Field label="Notes">
              <Textarea
                id={`life-event-notes-${subjectId}`}
                {...(showWarning ? { "aria-describedby": warningId } : {})}
                maxLength={2000}
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                rows={3}
              />
            </Field>

            {showWarning ? (
              <p id={warningId} className="m-0 text-sm text-muted-foreground">
                {CHILD_WARNING}
              </p>
            ) : null}

            {child ? null : (
              <LifeEventPhotosField
                key={photos.form}
                photos={photos}
                boxId={photosBoxId}
                locked={isReadOnly || writesOff}
              />
            )}

            <p aria-live="polite" className="m-0 text-sm text-muted-foreground empty:hidden">
              {photos.uploading ? PHOTOS_UPLOADING : ""}
            </p>

            <div className="flex flex-wrap gap-2">
              {isReadOnly || writesOff ? null : (
                <Button
                  type="submit"
                  disabled={submitting || photos.uploading}
                  focusableWhenDisabled
                >
                  {formMode === "add" ? "Save life event" : "Save changes"}
                </Button>
              )}
              <Button type="button" variant="outline" onClick={cancelForm}>
                Cancel
              </Button>
            </div>
          </form>
        ) : null}

        {ready && shown.truncated ? <p className="m-0 text-sm">Showing the newest 200</p> : null}

        {ready && rowCount === 0 && formMode === "none" ? (
          <EmptyState
            message={deletedView ? "No deleted life events" : "No life events recorded"}
          />
        ) : null}

        {ready && child && rowCount > 0 ? (
          <DataTable
            aria-label={tableLabel}
            rowKey={(row) => row.eventId}
            columns={childColumns}
            rows={childRows}
          />
        ) : null}

        {ready && !child && rowCount > 0 ? (
          // Keyed by the read, so each new list starts with fresh links.
          <PrivateLinksScope key={shown.turn} reload={renewPhotoLinks}>
            {(links) => (
              <DataTable
                aria-label={tableLabel}
                rowKey={(event) => event.eventId}
                columns={columns(links)}
                rows={events}
              />
            )}
          </PrivateLinksScope>
        ) : null}
      </Panel>

      <LifeEventPhotoDialog viewer={viewer} fallback={headingRef} />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(next) => {
          if (!next && !changingRef.current) {
            setDeleteTarget(null);
          }
        }}
        title={deleteTarget?.heading ?? ""}
        description={DELETE_BODY}
        confirmLabel="Delete life event"
        cancelLabel="Cancel"
        tone="danger"
        onConfirm={() => void confirmDelete()}
        pending={changing}
        {...(deleteError ? { error: "Failed to delete life event" } : {})}
      />
    </div>
  );
}
