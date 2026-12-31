import {
  pastoralNotesCreateResponse,
  pastoralNotesDeleteResponse,
  pastoralNotesListResponse,
  pastoralNotesUpdateResponse,
  type PastoralNoteView,
} from "@community-hub/contracts/pastoral-notes";
import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Panel,
  Skeleton,
  Textarea,
} from "@community-hub/ui";
import {
  createContext,
  type FormEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useBlocker } from "react-router";

import { postNoStore } from "./api";
import { formatAdded } from "./records-api";
import { refusalText } from "./writes-off";
import { ZoneNote } from "./zone-note";

// Pastoral notes on a family's page and a contact's page (spec 2026-12-30-pastoral-notes). The
// text is held in this component's state and nowhere else: not the address, the title, storage or
// the console. Nothing is asked of the server until "Show notes" is pressed.

// A copy of PASTORAL_NOTE_MAX in modules/core/people.
const MAX_LENGTH = 5_000;
const BASE = "/v1/pastoral-notes";

export const CONFIRM_LABEL = "This note holds no child's details.";
export const HELP = "Write only what this person could read one day. They can ask to see it.";
export const MESSAGE_DENIED = "You do not have access to these notes.";
export const MESSAGE_RECOVERY =
  "Sign in with your authenticator app or passkey to open pastoral notes.";
export const MESSAGE_CONFLICT = "Someone else changed this note";
export const MESSAGE_LOAD_FAILED = "Unable to load pastoral notes. Try again.";
export const MESSAGE_SAVE_FAILED = "Unable to save. Try again.";
export const MESSAGE_DELETE_FAILED = "Unable to delete. Try again.";
export const MESSAGE_FULL = "No more notes can be added. 500 is the most.";
export const MESSAGE_GONE = "This note is no longer there.";
export const MESSAGE_NOT_WRITER = "Only the writer can change this note.";
export const MESSAGE_EMPTY = "Enter a note.";
export const MESSAGE_TOO_LONG = "A note can be up to 5,000 characters.";
export const MESSAGE_UNCONFIRMED = "Tick the box to say the note holds no child's details.";

// Leaving with unsaved words asks first. The pages that show the panel are wrapped in this, so the
// question can be asked whichever of their views is on screen.
type Leave = {
  report: (dirty: boolean) => void;
  ask: (action: () => void) => void;
};

const LeaveContext = createContext<Leave>({ report: () => {}, ask: (action) => action() });

function LeaveDialog({
  open,
  onStay,
  onLeave,
}: {
  open: boolean;
  onStay: () => void;
  onLeave: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          onStay();
        }
      }}
      title="Leave without saving?"
      description="The note you have not saved will be lost."
      confirmLabel="Leave"
      cancelLabel="Stay"
      tone="danger"
      onConfirm={onLeave}
    />
  );
}

// Mounted only while there are unsaved words, as useBlocker needs the app's router.
function RouteBlocker({ dirty }: { dirty: { readonly current: boolean } }) {
  const blocker = useBlocker(useCallback(() => dirty.current, [dirty]));
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, []);
  return (
    <LeaveDialog
      open={blocker.state === "blocked"}
      onStay={() => blocker.reset?.()}
      onLeave={() => blocker.proceed?.()}
    />
  );
}

export function PastoralNotesLeave({ children }: { children: ReactNode }) {
  const [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState<{ run: () => void } | null>(null);
  const dirtyRef = useRef(false);
  const leave = useMemo<Leave>(
    () => ({
      report: (next) => {
        dirtyRef.current = next;
        setDirty(next);
      },
      ask: (action) => {
        if (dirtyRef.current) {
          setPending({ run: action });
        } else {
          action();
        }
      },
    }),
    [],
  );
  return (
    <LeaveContext value={leave}>
      {children}
      {dirty ? <RouteBlocker dirty={dirtyRef} /> : null}
      <LeaveDialog
        open={pending !== null}
        onStay={() => setPending(null)}
        onLeave={() => {
          // The words are given up, so the action may change the address.
          dirtyRef.current = false;
          setPending(null);
          pending?.run();
        }}
      />
    </LeaveContext>
  );
}

export type PastoralNotesOwner = { householdId: string } | { personId: string };

// `cursor` is the page the note came on, to read it again after someone else changed it.
type Note = PastoralNoteView & { cursor: string | undefined };

type Editing = {
  noteId: string;
  version: number;
  original: string;
  text: string;
  confirmed: boolean;
  error: string | null;
  confirmError: boolean;
  notice: string | null;
  // What is stored now, after "Someone else changed this note".
  savedNow: string | null;
};

type State = {
  key: string;
  run: number;
  phase: "hidden" | "loading" | "loaded" | "failed" | "denied" | "recovery";
  notes: Note[];
  nextCursor: string | null;
  timeZone: string | null;
  loadingMore: boolean;
  draft: string;
  confirmed: boolean;
  draftError: string | null;
  confirmError: boolean;
  notice: string | null;
  saving: boolean;
  editing: Editing | null;
  deleting: { noteId: string; pending: boolean; error: string | null } | null;
};

function closed(key: string, run: number): State {
  return {
    key,
    run,
    phase: "hidden",
    notes: [],
    nextCursor: null,
    timeZone: null,
    loadingMore: false,
    draft: "",
    confirmed: false,
    draftError: null,
    confirmError: false,
    notice: null,
    saving: false,
    editing: null,
    deleting: null,
  };
}

function textError(text: string): string | null {
  const length = Array.from(text.trim()).length;
  if (length === 0) {
    return MESSAGE_EMPTY;
  }
  return length > MAX_LENGTH ? MESSAGE_TOO_LONG : null;
}

function writerName(writer: PastoralNoteView["writer"]): string | null {
  if (writer.kind === "former") {
    return "Former staff member";
  }
  // A note brought over from the old site has no writer to name.
  if (writer.kind === "imported") {
    return null;
  }
  return writer.name ?? "A staff member";
}

function timeText(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(new Date(instant));
}

async function bodyOf(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

function codeOf(value: unknown): string | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { code, error } = value as { code?: unknown; error?: unknown };
  return typeof code === "string" ? code : typeof error === "string" ? error : null;
}

function ConfirmBox({
  checked,
  error,
  onChange,
  boxRef,
}: {
  boxRef: Ref<HTMLInputElement>;
  checked: boolean;
  error: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="grid gap-1">
      <div>
        <Checkbox
          ref={boxRef}
          label={CONFIRM_LABEL}
          checked={checked}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? `${id}-error` : undefined}
          onChange={(event) => onChange(event.target.checked)}
        />
      </div>
      {error ? (
        <p id={`${id}-error`} className="m-0 text-[13px] leading-[18px] text-destructive">
          {MESSAGE_UNCONFIRMED}
        </p>
      ) : null}
    </div>
  );
}

export type PastoralNotesParams = {
  slug: string;
  // Null while no family or contact is open. Another one starts again from closed.
  owner: PastoralNotesOwner | null;
  canRead: boolean;
  // Nothing can be changed now: the buttons go, and words already typed stay.
  writesOff: boolean;
  onPaymentRequired: () => void;
};

export function usePastoralNotes(params: PastoralNotesParams): {
  panel: ReactNode;
  // Runs the action, after asking when there are unsaved words.
  leave: (action: () => void) => void;
} {
  const { slug, owner, canRead, writesOff } = params;
  const ownerKey =
    owner === null || !canRead
      ? ""
      : `${slug}|${"householdId" in owner ? owner.householdId : owner.personId}`;
  const { report, ask } = useContext(LeaveContext);
  const runs = useRef(0);
  const [stored, setState] = useState<State>(() => closed(ownerKey, 0));
  // Another family, contact or community: the notes and typed words go in the same render.
  if (stored.key !== ownerKey) {
    setState(closed(ownerKey, ++runs.current));
  }
  const state = stored.key === ownerKey ? stored : closed(ownerKey, -1);

  const latest = useRef(params);
  useEffect(() => {
    latest.current = params;
  });

  // Another note's Edit, waiting for an answer while the one in hand has unsaved words.
  const [replacing, setReplacing] = useState<{ run: () => void } | null>(null);
  const editing = state.editing;
  const editDirty = editing !== null && editing.text !== editing.original;
  const dirty = state.draft.trim() !== "" || editDirty;
  useEffect(() => {
    report(dirty);
  }, [dirty, report]);
  useEffect(() => () => report(false), [report]);

  const heading = useRef<HTMLElement | null>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const addText = useRef<HTMLTextAreaElement>(null);
  const addBox = useRef<HTMLInputElement>(null);
  const addAlert = useRef<HTMLDivElement>(null);
  const editText = useRef<HTMLTextAreaElement>(null);
  const editBox = useRef<HTMLInputElement>(null);
  const editAlert = useRef<HTMLDivElement>(null);
  // Where focus goes once that is on the page.
  const focusPlan = useRef<(() => HTMLElement | null | undefined) | null>(null);
  useEffect(() => {
    const element = focusPlan.current?.();
    if (element?.isConnected) {
      focusPlan.current = null;
      element.focus();
    }
  });
  const focusHeading = () => {
    focusPlan.current = () => heading.current;
  };
  const focusEditButton = (noteId: string) => {
    focusPlan.current = () => editButtons.current.get(noteId);
  };

  // A change that belongs to a closed panel or another family or contact does nothing.
  function patch(run: number, change: (previous: State) => Partial<State>) {
    setState((previous) =>
      previous.run === run ? { ...previous, ...change(previous) } : previous,
    );
  }
  const patchEditing = (run: number, change: Partial<Editing>) =>
    patch(run, (previous) =>
      previous.editing === null ? {} : { editing: { ...previous.editing, ...change } },
    );

  const current = useRef(state.run);
  useEffect(() => {
    current.current = state.run;
  }, [state.run]);

  function send(path: string, more: Record<string, unknown>) {
    return postNoStore(`${BASE}/${path}`, { communitySlug: slug, ...owner, ...more });
  }

  // A refusal that closes the panel. True when it was one.
  async function refused(run: number, response: Response): Promise<boolean> {
    if (response.status !== 403) {
      return false;
    }
    const code = codeOf(await bodyOf(response.clone()));
    if (code === "not_note_writer") {
      return false;
    }
    if (current.current === run) {
      // Set now, so nothing still on its way for the closed panel acts.
      current.current = ++runs.current;
      setState({
        ...closed(ownerKey, current.current),
        phase: code === "recovery_session" ? "recovery" : "denied",
      });
      focusHeading();
    }
    return true;
  }

  async function readPage(run: number, cursor: string | undefined) {
    const response = await send("list", cursor === undefined ? {} : { cursor });
    if (current.current !== run || response === "unavailable") {
      return null;
    }
    if (await refused(run, response)) {
      return null;
    }
    if (response.status !== 200) {
      return null;
    }
    const parsed = pastoralNotesListResponse.safeParse(await bodyOf(response));
    if (!parsed.success || current.current !== run) {
      return null;
    }
    return {
      notes: parsed.data.notes.map((note) => ({ ...note, cursor })),
      nextCursor: parsed.data.nextCursor,
      timeZone: parsed.data.timeZone,
    };
  }

  async function load(run: number) {
    patch(run, () => ({ phase: "loading" }));
    const page = await readPage(run, undefined);
    patch(run, () =>
      page === null ? { phase: "failed", notes: [] } : { phase: "loaded", ...page },
    );
  }

  async function loadMore() {
    const run = state.run;
    if (state.nextCursor === null || state.loadingMore) {
      return;
    }
    patch(run, () => ({ loadingMore: true, notice: null }));
    const page = await readPage(run, state.nextCursor);
    patch(run, (previous) =>
      page === null
        ? { loadingMore: false, notice: MESSAGE_LOAD_FAILED }
        : {
            loadingMore: false,
            nextCursor: page.nextCursor,
            notes: [...previous.notes, ...page.notes],
          },
    );
  }

  function hide() {
    setState(closed(ownerKey, ++runs.current));
    focusPlan.current = () => toggle.current;
  }

  function show() {
    const run = ++runs.current;
    current.current = run;
    setState(closed(ownerKey, run));
    void load(run);
  }

  // The words for a refused write that the panel stays open for.
  function writeRefusal(status: number): string | null {
    const words = refusalText(status);
    if (status === 402) {
      latest.current.onPaymentRequired();
    }
    return words;
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const run = state.run;
    if (writesOff || state.saving) {
      return;
    }
    const draftError = textError(state.draft);
    if (draftError !== null || !state.confirmed) {
      patch(run, () => ({ draftError, confirmError: !state.confirmed, notice: null }));
      focusPlan.current = () => (draftError !== null ? addText : addBox).current;
      return;
    }
    patch(run, () => ({ saving: true, draftError: null, confirmError: false, notice: null }));
    const response = await send("create", { body: state.draft, noChildDetails: true });
    if (current.current !== run) {
      return;
    }
    const fail = (notice: string) => {
      patch(run, () => ({ saving: false, notice }));
      focusPlan.current = () => addAlert.current;
    };
    if (response === "unavailable") {
      fail(MESSAGE_SAVE_FAILED);
      return;
    }
    if (await refused(run, response)) {
      return;
    }
    if (response.status === 409) {
      fail(MESSAGE_FULL);
      return;
    }
    const answer =
      response.status === 200
        ? pastoralNotesCreateResponse.safeParse(await bodyOf(response))
        : null;
    if (answer === null || !answer.success) {
      fail(writeRefusal(response.status) ?? MESSAGE_SAVE_FAILED);
      return;
    }
    // The list is read again for the writer's name and the time.
    const page = await readPage(run, undefined);
    patch(run, () => ({
      saving: false,
      draft: "",
      confirmed: false,
      ...(page === null ? { phase: "failed" as const, notes: [] } : page),
    }));
    focusHeading();
  }

  function startEdit(note: Note) {
    const open = () =>
      patch(state.run, () => ({
        editing: {
          noteId: note.noteId,
          version: note.version,
          original: note.body,
          text: note.body,
          confirmed: false,
          error: null,
          confirmError: false,
          notice: null,
          savedNow: null,
        },
      }));
    if (editDirty) {
      // Only the other note's words are lost; a new note being typed stays.
      setReplacing({ run: open });
    } else {
      open();
    }
  }
  function cancelEdit(noteId: string) {
    patch(state.run, () => ({ editing: null }));
    focusEditButton(noteId);
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const run = state.run;
    if (writesOff || state.saving || editing === null) {
      return;
    }
    const error = textError(editing.text);
    if (error !== null || !editing.confirmed) {
      patchEditing(run, { error, confirmError: !editing.confirmed, notice: null });
      focusPlan.current = () => (error !== null ? editText : editBox).current;
      return;
    }
    patch(run, () => ({ saving: true }));
    patchEditing(run, { error: null, confirmError: false, notice: null });
    const { noteId } = editing;
    const response = await send("update", {
      noteId,
      version: editing.version,
      body: editing.text,
      noChildDetails: true,
    });
    if (current.current !== run) {
      return;
    }
    const fail = (notice: string) => {
      patch(run, () => ({ saving: false }));
      patchEditing(run, { notice });
      focusPlan.current = () => editAlert.current;
    };
    if (response === "unavailable") {
      fail(MESSAGE_SAVE_FAILED);
      return;
    }
    if (await refused(run, response)) {
      return;
    }
    if (response.status === 403) {
      fail(MESSAGE_NOT_WRITER);
      return;
    }
    if (response.status === 404) {
      fail(MESSAGE_GONE);
      return;
    }
    if (response.status === 409) {
      // Notes added since can have pushed this one onto a later page. It is gone only when the
      // list ends without it.
      let cursor = state.notes.find((note) => note.noteId === noteId)?.cursor;
      let page = await readPage(run, cursor);
      let now = page?.notes.find((note) => note.noteId === noteId);
      while (now === undefined && page !== null && page.nextCursor !== null) {
        cursor = page.nextCursor;
        page = await readPage(run, cursor);
        now = page?.notes.find((note) => note.noteId === noteId);
      }
      if (current.current !== run) {
        return;
      }
      if (now === undefined) {
        fail(page === null ? MESSAGE_CONFLICT : MESSAGE_GONE);
        return;
      }
      patch(run, (previous) => ({
        saving: false,
        notes: previous.notes.map((note) => (note.noteId === noteId ? now : note)),
      }));
      // The typed words stay, and the next Save is made against what is stored now.
      patchEditing(run, {
        notice: MESSAGE_CONFLICT,
        version: now.version,
        original: now.body,
        savedNow: now.body,
      });
      focusPlan.current = () => editAlert.current;
      return;
    }
    const answer =
      response.status === 200
        ? pastoralNotesUpdateResponse.safeParse(await bodyOf(response))
        : null;
    if (answer === null || !answer.success) {
      fail(writeRefusal(response.status) ?? MESSAGE_SAVE_FAILED);
      return;
    }
    const body = editing.text.trim();
    patch(run, (previous) => ({
      saving: false,
      editing: null,
      notes: previous.notes.map((note) =>
        note.noteId === noteId
          ? { ...note, body, version: answer.data.version, editedAt: answer.data.editedAt }
          : note,
      ),
    }));
    focusEditButton(noteId);
  }

  async function remove() {
    const run = state.run;
    const target = state.deleting;
    if (writesOff || target === null || target.pending) {
      return;
    }
    patch(run, () => ({ deleting: { ...target, pending: true, error: null } }));
    const response = await send("delete", { noteId: target.noteId });
    if (current.current !== run) {
      return;
    }
    if (response !== "unavailable" && (await refused(run, response))) {
      return;
    }
    const answer =
      response !== "unavailable" && response.status === 200
        ? pastoralNotesDeleteResponse.safeParse(await bodyOf(response))
        : null;
    // A note someone else deleted is gone all the same.
    if (answer?.success === true || (response !== "unavailable" && response.status === 404)) {
      patch(run, (previous) => ({
        deleting: null,
        editing: previous.editing?.noteId === target.noteId ? null : previous.editing,
        notes: previous.notes.filter((note) => note.noteId !== target.noteId),
      }));
      focusHeading();
      return;
    }
    const words = response === "unavailable" ? null : writeRefusal(response.status);
    patch(run, () => ({
      deleting: { ...target, pending: false, error: words ?? MESSAGE_DELETE_FAILED },
    }));
  }

  function editForm(open: Editing) {
    return (
      <form className="grid gap-3" noValidate onSubmit={(event) => void save(event)}>
        {open.notice !== null ? (
          <Alert ref={editAlert} tabIndex={-1} variant="destructive" live="assertive">
            <span>{open.notice}</span>
          </Alert>
        ) : null}
        {open.savedNow !== null ? (
          <div className="grid gap-1">
            <p className="m-0 font-semibold text-foreground">Saved now</p>
            <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{open.savedNow}</p>
          </div>
        ) : null}
        <Field label="Edit note" help={HELP} error={open.error ?? ""}>
          <Textarea
            ref={editText}
            autoFocus
            rows={5}
            autoComplete="off"
            disabled={state.saving}
            value={open.text}
            onChange={(event) => patchEditing(state.run, { text: event.target.value, error: null })}
          />
        </Field>
        <ConfirmBox
          boxRef={editBox}
          checked={open.confirmed}
          error={open.confirmError}
          onChange={(confirmed) => patchEditing(state.run, { confirmed, confirmError: false })}
        />
        <div className="flex flex-wrap gap-2">
          {writesOff ? null : (
            <Button type="submit" disabled={state.saving}>
              Save note
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={state.saving}
            onClick={() => cancelEdit(open.noteId)}
          >
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  function noteItem(note: Note, timeZone: string) {
    const name = writerName(note.writer);
    const when = timeText(note.createdAt, timeZone);
    return (
      <li key={note.noteId} className="grid gap-2 rounded-lg border border-border p-3">
        <p className="m-0 flex flex-wrap gap-x-3 gap-y-1 text-[13px] leading-[18px] text-muted-foreground">
          {name !== null ? (
            <span className="font-semibold text-foreground [overflow-wrap:anywhere]">{name}</span>
          ) : null}
          <span>{when}</span>
          {note.editedAt !== null ? (
            <span>Edited {formatAdded(note.editedAt, timeZone)}</span>
          ) : null}
        </p>
        {editing?.noteId === note.noteId ? (
          editForm(editing)
        ) : (
          <>
            <p className="m-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{note.body}</p>
            {writesOff ? null : (
              <div className="flex flex-wrap gap-2">
                {note.mine ? (
                  <Button
                    type="button"
                    variant="outline"
                    ref={(element: HTMLButtonElement | null) => {
                      if (element === null) {
                        editButtons.current.delete(note.noteId);
                      } else {
                        editButtons.current.set(note.noteId, element);
                      }
                    }}
                    aria-label={`Edit note of ${when}`}
                    onClick={() => startEdit(note)}
                  >
                    Edit
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Delete note of ${when}`}
                  onClick={() =>
                    patch(state.run, () => ({
                      deleting: { noteId: note.noteId, pending: false, error: null },
                    }))
                  }
                >
                  Delete
                </Button>
              </div>
            )}
          </>
        )}
      </li>
    );
  }

  const opened = state.phase !== "hidden";
  const panel: ReactNode =
    ownerKey !== "" ? (
      <Panel
        title="Pastoral notes"
        level={3}
        headingRef={(element: HTMLElement | null) => {
          heading.current = element;
        }}
        headingTabIndex={-1}
        actions={
          <Button
            type="button"
            variant="outline"
            ref={toggle}
            onClick={opened ? () => ask(hide) : show}
          >
            {opened ? "Hide notes" : "Show notes"}
          </Button>
        }
      >
        {state.phase === "loading" ? (
          <>
            <Skeleton />
            <span className="sr-only">Loading pastoral notes...</span>
          </>
        ) : null}

        {state.phase === "failed" ? (
          <Alert variant="destructive">
            <span>{MESSAGE_LOAD_FAILED}</span>{" "}
            <Button type="button" onClick={() => void load(state.run)}>
              Retry
            </Button>
          </Alert>
        ) : null}

        {state.phase === "denied" || state.phase === "recovery" ? (
          <Alert variant="destructive" live="assertive">
            <span>{state.phase === "denied" ? MESSAGE_DENIED : MESSAGE_RECOVERY}</span>
          </Alert>
        ) : null}

        {state.phase === "loaded" && state.timeZone !== null ? (
          <div className="grid gap-4">
            {!writesOff || state.draft !== "" ? (
              <form className="grid gap-3" noValidate onSubmit={(event) => void add(event)}>
                <Field label="Note" help={HELP} error={state.draftError ?? ""}>
                  <Textarea
                    ref={addText}
                    rows={4}
                    autoComplete="off"
                    disabled={state.saving}
                    value={state.draft}
                    onChange={(event) => {
                      const draft = event.target.value;
                      patch(state.run, () => ({ draft, draftError: null }));
                    }}
                  />
                </Field>
                <ConfirmBox
                  boxRef={addBox}
                  checked={state.confirmed}
                  error={state.confirmError}
                  onChange={(confirmed) =>
                    patch(state.run, () => ({ confirmed, confirmError: false }))
                  }
                />
                {writesOff ? null : (
                  <div>
                    <Button type="submit" disabled={state.saving}>
                      Add note
                    </Button>
                  </div>
                )}
              </form>
            ) : null}

            {state.notice !== null ? (
              <Alert ref={addAlert} tabIndex={-1} variant="destructive" live="assertive">
                <span>{state.notice}</span>
              </Alert>
            ) : null}

            <ZoneNote zone={state.timeZone} />
            {state.notes.length === 0 ? (
              <p className="m-0">No notes yet</p>
            ) : (
              <ul className="m-0 grid list-none gap-3 p-0" aria-label="Pastoral notes">
                {state.notes.map((note) => noteItem(note, state.timeZone!))}
              </ul>
            )}
            {state.nextCursor !== null ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  disabled={state.loadingMore}
                  onClick={() => void loadMore()}
                >
                  Show more notes
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        <ConfirmDialog
          open={state.deleting !== null && !writesOff}
          onOpenChange={(open) => {
            if (!open) {
              patch(state.run, (previous) =>
                previous.deleting?.pending === true ? {} : { deleting: null },
              );
            }
          }}
          title="Delete this note?"
          description="The note is gone for good."
          confirmLabel="Delete"
          cancelLabel="Keep"
          tone="danger"
          pending={state.deleting?.pending === true}
          {...(state.deleting?.error ? { error: state.deleting.error } : {})}
          onConfirm={() => void remove()}
        />
        <LeaveDialog
          open={replacing !== null}
          onStay={() => setReplacing(null)}
          onLeave={() => {
            setReplacing(null);
            replacing?.run();
          }}
        />
      </Panel>
    ) : null;

  return { panel, leave: ask };
}
