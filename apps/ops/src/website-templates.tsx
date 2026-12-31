import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { useNavigate } from "react-router";
import {
  FileArchive,
  ImagePlus,
  LayoutTemplate,
  LoaderCircle,
  Pencil,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  Alert,
  Button,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Field,
  Input,
  Panel,
  StatusBadge,
  type StatusBadgeTone,
} from "@community-hub/ui";
import {
  TEMPLATE_FILE_MAX_BYTES,
  TEMPLATE_NAME_MAX,
} from "@community-hub/contracts/website-template-limits";
import type {
  OpsWebsiteTemplate,
  OpsWebsiteTemplatesListResponse,
  WebsiteTemplateProblem,
  WebsiteTemplateState,
} from "@community-hub/contracts/website-templates";

import { useAuthState } from "./auth-state.js";
import { useFocusHeading } from "./focus.js";
import {
  DIALOG_CANCEL_LABEL,
  FORBIDDEN_MESSAGE,
  LOADING_MESSAGE,
  NO_TEMPLATES_MESSAGE,
  TEMPLATE_BUSY_MESSAGE,
  TEMPLATE_CHANGE_FAILED_MESSAGE,
  TEMPLATE_CHECK_FAILED_MESSAGE,
  TEMPLATE_CHECKING_HINT,
  TEMPLATE_CHECKING_MESSAGE,
  TEMPLATE_COVER_HINT,
  TEMPLATE_COVER_INVALID_MESSAGE,
  TEMPLATE_COVER_LABEL,
  TEMPLATE_COVER_REMOVE_LABEL,
  TEMPLATE_CURRENT_COVER_MESSAGE,
  TEMPLATE_DELETE_CONFIRM_LABEL,
  TEMPLATE_DELETE_DESCRIPTION,
  TEMPLATE_DELETE_LABEL,
  TEMPLATE_DELETED_MESSAGE,
  TEMPLATE_DROP_COVER_MESSAGE,
  TEMPLATE_DROP_FILE_MESSAGE,
  TEMPLATE_DROP_REPLACE_MESSAGE,
  TEMPLATE_EDIT_LABEL,
  TEMPLATE_EDIT_TITLE,
  TEMPLATE_FILE_BROKEN_MESSAGE,
  TEMPLATE_FILE_HINT,
  TEMPLATE_FILE_LABEL,
  TEMPLATE_FILE_MISSING_MESSAGE,
  TEMPLATE_FILE_TOO_LARGE_MESSAGE,
  TEMPLATE_FILE_TYPE_MESSAGE,
  TEMPLATE_GONE_MESSAGE,
  TEMPLATE_GUIDE_INTRO,
  TEMPLATE_GUIDE_LINK_LABEL,
  TEMPLATE_INTERRUPTED_MESSAGE,
  TEMPLATE_NAME_INVALID_MESSAGE,
  TEMPLATE_NAME_LABEL,
  TEMPLATE_PROGRESS_LABEL,
  TEMPLATE_REFUSED_MESSAGE,
  TEMPLATE_SAVE_LABEL,
  TEMPLATE_SAVED_MESSAGE,
  TEMPLATE_STATE_FAILED,
  TEMPLATE_STATE_READY,
  TEMPLATE_STILL_CHECKED_MESSAGE,
  TEMPLATE_UNREACHABLE_MESSAGE,
  TEMPLATE_UPLOAD_LABEL,
  TEMPLATE_UPLOAD_STOPPED_MESSAGE,
  TEMPLATE_UPLOAD_SUBMIT_LABEL,
  TEMPLATE_UPLOADED_MESSAGE,
  TEMPLATES_HEADING,
  TEMPLATES_INTRO_MESSAGE,
  TEMPLATES_LOAD_ERROR_MESSAGE,
  TEMPLATES_NOT_SET_UP_MESSAGE,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  templateDeleteTitle,
} from "./messages.js";
import { errorProp, NoticeAlert, useNotice } from "./notice.js";
import { TICKET_PATTERN } from "./operator-form.js";
import { usePageTitle } from "./page-title.js";
import {
  deleteTemplate,
  readCover,
  readTemplates,
  shrinkCover,
  updateTemplate,
  uploadTemplate,
  type ChangeOutcome,
  type UploadOutcome,
} from "./website-templates-data.js";

const TEMPLATE_GUIDE_URL = "https://dash.jellycube.app/docs/templates";

const LIST_PATH = "/v1/ops/website-templates/list";
const COVER_PATH = "/v1/ops/website-templates/cover";
const CHECK_AGAIN_MS = 5_000;

// The same rule as the admin's pictures.
const COVER_TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_COVER_BYTES = 2 * 1024 * 1024;

type Errors = {
  file?: string | undefined;
  name?: string | undefined;
  cover?: string | undefined;
  ticket?: string | undefined;
};

function fileProblem(file: File | undefined): string | undefined {
  if (file === undefined) return TEMPLATE_FILE_MISSING_MESSAGE;
  if (!file.name.toLowerCase().endsWith(".zip")) return TEMPLATE_FILE_TYPE_MESSAGE;
  return file.size > TEMPLATE_FILE_MAX_BYTES ? TEMPLATE_FILE_TOO_LARGE_MESSAGE : undefined;
}

function nameProblem(name: string): string | undefined {
  return name === "" || name.length > TEMPLATE_NAME_MAX ? TEMPLATE_NAME_INVALID_MESSAGE : undefined;
}

function coverProblem(cover: File | undefined): string | undefined {
  if (cover === undefined) return undefined;
  return COVER_TYPES.includes(cover.type) && cover.size <= MAX_COVER_BYTES
    ? undefined
    : TEMPLATE_COVER_INVALID_MESSAGE;
}

const isChecking = ({ state }: OpsWebsiteTemplate) => state === "sending" || state === "checking";

// One that is being checked says so across its card instead.
const BADGES: Partial<Record<WebsiteTemplateState, { tone: StatusBadgeTone; label: string }>> = {
  ready: { tone: "success", label: TEMPLATE_STATE_READY },
  failed: { tone: "danger", label: TEMPLATE_STATE_FAILED },
};

const PROBLEMS: Record<WebsiteTemplateProblem, string> = {
  refused: TEMPLATE_REFUSED_MESSAGE,
  check_failed: TEMPLATE_CHECK_FAILED_MESSAGE,
  unreachable: TEMPLATE_UNREACHABLE_MESSAGE,
  interrupted: TEMPLATE_INTERRUPTED_MESSAGE,
};

type State =
  | { status: "loading" }
  | { status: "loaded"; library: OpsWebsiteTemplatesListResponse }
  | { status: "failed" };

export function WebsiteTemplates() {
  const { sessionClient, ended, canManageApps } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(TEMPLATES_HEADING);
  useFocusHeading();
  const [state, setState] = useState<State>({ status: "loading" });
  const [uploading, setUploading] = useState(false);
  const [editing, setEditing] = useState<OpsWebsiteTemplate | undefined>(undefined);
  const [deleting, setDeleting] = useState<OpsWebsiteTemplate | undefined>(undefined);
  const { notice, say, clear, noticeId, noticeRef } = useNotice();

  const leave = useCallback(() => {
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

  const load = useCallback(async () => {
    const res = await sessionClient?.authedPost(LIST_PATH, {});
    if (res?.kind === "ended") {
      leave();
      return;
    }
    const library =
      res?.kind === "response" && res.status === 200 ? readTemplates(res.body) : undefined;
    // A list that is already on the screen stays when one later read fails.
    setState((now) =>
      library
        ? { status: "loaded", library }
        : now.status === "loaded"
          ? { ...now }
          : { status: "failed" },
    );
  }, [sessionClient, leave]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const busy = state.status === "loaded" && state.library.templates.some(isChecking);
    if (!busy) return;
    const timer = setTimeout(() => void load(), CHECK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [state, load]);

  const canChange = state.status === "loaded" && state.library.setUp && canManageApps === true;
  function done(text: string) {
    setUploading(false);
    setEditing(undefined);
    setDeleting(undefined);
    say(text, "success");
    void load();
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-3xl text-sm text-muted-foreground">{TEMPLATES_INTRO_MESSAGE}</p>
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      {state.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {LOADING_MESSAGE}
        </p>
      )}
      {state.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {TEMPLATES_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button
              type="button"
              onClick={() => {
                setState({ status: "loading" });
                void load();
              }}
            >
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {state.status === "loaded" && !state.library.setUp && (
        <Alert>{TEMPLATES_NOT_SET_UP_MESSAGE}</Alert>
      )}
      {state.status === "loaded" && (
        <Panel
          title={TEMPLATES_HEADING}
          actions={
            canChange ? (
              <Button
                type="button"
                onClick={() => {
                  clear();
                  setUploading(true);
                }}
              >
                <Upload aria-hidden="true" />
                {TEMPLATE_UPLOAD_LABEL}
              </Button>
            ) : undefined
          }
        >
          {state.library.templates.length === 0 ? (
            <EmptyState message={NO_TEMPLATES_MESSAGE} />
          ) : (
            <ul className="m-0 grid list-none gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
              {state.library.templates.map((template) => (
                <TemplateCard
                  key={template.id}
                  template={template}
                  {...(canChange && {
                    onEdit: () => {
                      clear();
                      setEditing(template);
                    },
                    onDelete: () => {
                      clear();
                      setDeleting(template);
                    },
                  })}
                />
              ))}
            </ul>
          )}
        </Panel>
      )}
      <UploadDialog
        open={uploading}
        onClose={() => setUploading(false)}
        onEnded={leave}
        onUploaded={() => done(TEMPLATE_UPLOADED_MESSAGE)}
      />
      <EditDialog
        template={editing}
        onClose={() => setEditing(undefined)}
        onEnded={leave}
        onSaved={() => done(TEMPLATE_SAVED_MESSAGE)}
      />
      <DeleteDialog
        template={deleting}
        onClose={() => setDeleting(undefined)}
        onEnded={leave}
        onDeleted={() => done(TEMPLATE_DELETED_MESSAGE)}
      />
    </div>
  );
}

function TemplateCard({
  template,
  onEdit,
  onDelete,
}: {
  template: OpsWebsiteTemplate;
  onEdit?: () => void;
  onDelete?: () => void;
}) {
  const badge = BADGES[template.state];
  const checking = isChecking(template);
  return (
    <li className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-card">
      <div className="relative grid aspect-video place-items-center overflow-hidden border-b border-border bg-muted">
        {template.hasCover ? (
          <SavedCover template={template} />
        ) : (
          !checking && (
            <LayoutTemplate className="size-8 text-muted-foreground" aria-hidden="true" />
          )
        )}
        {checking && (
          <div
            role="status"
            className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-card p-4 text-center"
          >
            <LoaderCircle
              className="mb-1 size-8 animate-spin text-primary-ink motion-reduce:animate-none"
              aria-hidden="true"
            />
            <p className="m-0 text-sm font-semibold text-foreground">{TEMPLATE_CHECKING_MESSAGE}</p>
            <p className="m-0 text-[13px] leading-[18px] text-muted-foreground">
              {TEMPLATE_CHECKING_HINT}
            </p>
          </div>
        )}
      </div>
      <div className="flex min-w-0 grow flex-col gap-1 p-4">
        <div className="flex items-start justify-between gap-2">
          <h3 className="m-0 min-w-0 break-words text-base font-semibold leading-[22px] text-foreground">
            {template.name}
          </h3>
          {badge && <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>}
        </div>
        <p className="m-0 break-all text-[13px] leading-[18px] text-muted-foreground">
          {template.fileName}
        </p>
        {template.problem !== null && (
          <p className="m-0 break-words text-[13px] leading-[18px] text-destructive-ink">
            {PROBLEMS[template.problem]} {template.detail}
          </p>
        )}
        {onEdit && !checking && (
          <div className="mt-auto flex flex-wrap gap-2 pt-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`${TEMPLATE_EDIT_LABEL} ${template.name}`}
              onClick={onEdit}
            >
              <Pencil aria-hidden="true" />
              {TEMPLATE_EDIT_LABEL}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={`${TEMPLATE_DELETE_LABEL} ${template.name}`}
              onClick={onDelete}
            >
              <Trash2 aria-hidden="true" />
              {TEMPLATE_DELETE_LABEL}
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

/** The picture kept with a template. The space stays plain when it can't be read. */
function SavedCover({ template: { id, updatedAt } }: { template: OpsWebsiteTemplate }) {
  const { sessionClient } = useAuthState();
  const [cover, setCover] = useState<Blob | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void (async () => {
      const res = await sessionClient?.authedPost(COVER_PATH, { id });
      if (current && res?.kind === "response" && res.status === 200) {
        setCover(readCover(res.body));
      }
    })();
    return () => {
      current = false;
    };
    // A change to the template may be a new cover. The old one stays until that is read.
  }, [sessionClient, id, updatedAt]);
  return cover && <Picture file={cover} />;
}

/**
 * Draws a picture on a canvas: the console's content policy allows
 * no `blob:` or `data:` image, and this needs no exception to it.
 */
function Picture({ file }: { file: Blob }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        const bitmap = await createImageBitmap(file);
        const canvas = ref.current;
        if (current && canvas) {
          const scale = Math.min(1, 960 / bitmap.width);
          canvas.width = Math.max(1, Math.round(bitmap.width * scale));
          canvas.height = Math.max(1, Math.round(bitmap.height * scale));
          canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        }
        bitmap.close();
      } catch {
        // Not a readable picture: the space stays plain.
      }
    })();
    return () => {
      current = false;
    };
  }, [file]);
  return <canvas ref={ref} aria-hidden="true" className="size-full min-h-0 object-cover" />;
}

/**
 * A box to click or drop one file on. The file input itself covers the box, unseen, so a click, a
 * drop and the keyboard all work as the browser does them. `Field` gives the id and descriptions.
 */
function FileDrop({
  file,
  onFile,
  icon,
  message,
  replaces = file !== undefined,
  preview,
  action,
  accept,
  inputRef,
  className,
  disabled = false,
  ...control
}: {
  file: File | undefined;
  onFile: (file: File | undefined) => void;
  icon: ReactNode;
  message: string;
  /** True when choosing a file replaces one that is there. */
  replaces?: boolean;
  preview?: ReactNode;
  action?: ReactNode;
  accept: string;
  inputRef: Ref<HTMLInputElement>;
  className: string;
  disabled?: boolean;
  id?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}) {
  const [over, setOver] = useState(false);
  return (
    <div
      className={`relative flex items-center justify-center gap-3 rounded-md border border-dashed p-4 transition-colors focus-within:outline-2 focus-within:outline-solid focus-within:outline-offset-2 focus-within:outline-ring motion-reduce:transition-none ${
        control["aria-invalid"]
          ? "border-destructive"
          : over
            ? "border-primary"
            : "border-field-border hover:border-field-border-hover"
      } ${over ? "bg-muted" : "bg-card hover:bg-muted"} ${className}`}
    >
      {preview ?? icon}
      <div className="min-w-0">
        <p className="m-0 break-all text-sm font-medium text-foreground">{file?.name ?? message}</p>
        {(file || replaces) && (
          <p className="m-0 text-[13px] leading-[18px] text-muted-foreground">
            {TEMPLATE_DROP_REPLACE_MESSAGE}
          </p>
        )}
      </div>
      <input
        {...control}
        ref={inputRef}
        disabled={disabled}
        type="file"
        accept={accept}
        className="absolute inset-0 size-full cursor-pointer opacity-0 disabled:cursor-default"
        onChange={(event) => onFile(event.target.files?.[0])}
        onDragEnter={() => setOver(true)}
        onDragLeave={() => setOver(false)}
        onDrop={() => setOver(false)}
      />
      {action}
    </div>
  );
}

/** A file dropped beside a box would open in the browser and lose the form. */
function ignoreStrayDrop(event: DragEvent<HTMLElement>) {
  if (!(event.target instanceof HTMLInputElement && event.target.type === "file")) {
    event.preventDefault();
  }
}

/** The optional cover. `saved` is the template whose picture shows until another is chosen. */
function CoverField({
  cover,
  onCover,
  saved,
  onRemoveSaved,
  error,
  disabled,
  inputRef,
}: {
  cover: File | undefined;
  onCover: (cover: File | undefined) => void;
  saved?: OpsWebsiteTemplate | undefined;
  onRemoveSaved?: () => void;
  error: string | undefined;
  disabled: boolean;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const picture =
    cover === undefined
      ? saved && <SavedCover template={saved} />
      : coverProblem(cover) === undefined && <Picture file={cover} />;
  return (
    <Field label={TEMPLATE_COVER_LABEL} help={TEMPLATE_COVER_HINT} {...errorProp(error)}>
      <FileDrop
        inputRef={inputRef}
        disabled={disabled}
        accept={COVER_TYPES.join(",")}
        file={cover}
        onFile={onCover}
        icon={<ImagePlus className="size-6 shrink-0 text-muted-foreground" aria-hidden="true" />}
        message={saved ? TEMPLATE_CURRENT_COVER_MESSAGE : TEMPLATE_DROP_COVER_MESSAGE}
        replaces={saved !== undefined}
        preview={
          picture ? (
            <div className="aspect-video w-24 shrink-0 overflow-hidden rounded-md bg-muted">
              {picture}
            </div>
          ) : undefined
        }
        action={
          (cover ?? saved) &&
          !disabled && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="relative shrink-0"
              aria-label={TEMPLATE_COVER_REMOVE_LABEL}
              onClick={() => {
                if (cover) onCover(undefined);
                else onRemoveSaved?.();
                if (inputRef.current) {
                  inputRef.current.value = "";
                  inputRef.current.focus();
                }
              }}
            >
              <X aria-hidden="true" />
            </Button>
          )
        }
        className="min-h-20"
      />
    </Field>
  );
}

const REFUSALS: Partial<Record<UploadOutcome | ChangeOutcome, string>> = {
  busy: TEMPLATE_BUSY_MESSAGE,
  not_set_up: TEMPLATES_NOT_SET_UP_MESSAGE,
  forbidden: FORBIDDEN_MESSAGE,
};

function UploadDialog({
  open,
  onClose,
  onEnded,
  onUploaded,
}: {
  open: boolean;
  onClose: () => void;
  onEnded: () => void;
  onUploaded: () => void;
}) {
  const formId = useId();
  const [sending, setSending] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A click beside the dialog must not throw away a running upload. Cancel still stops it.
        if (!next && !sending) onClose();
      }}
      title={TEMPLATE_UPLOAD_LABEL}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            {DIALOG_CANCEL_LABEL}
          </Button>
          <Button type="submit" form={formId} disabled={sending}>
            {TEMPLATE_UPLOAD_SUBMIT_LABEL}
          </Button>
        </>
      }
    >
      {/* Mounted only while the dialog is open, so it is empty every time. */}
      <UploadForm id={formId} onSending={setSending} onEnded={onEnded} onUploaded={onUploaded} />
    </Dialog>
  );
}

function UploadForm({
  id,
  onSending,
  onEnded,
  onUploaded,
}: {
  id: string;
  onSending: (sending: boolean) => void;
  onEnded: () => void;
  onUploaded: () => void;
}) {
  const { sessionClient } = useAuthState();
  const [file, setFile] = useState<File | undefined>(undefined);
  const [name, setName] = useState("");
  const [cover, setCover] = useState<File | undefined>(undefined);
  const [errors, setErrors] = useState<Errors>({});
  /** How much has been sent, from 0 to 1. Undefined while nothing is being sent. */
  const [sent, setSent] = useState<number | undefined>(undefined);
  const { notice, say, clear, noticeId, noticeRef } = useNotice();
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  // Aborted when the dialog closes, so no more is sent.
  const upload = useRef<AbortController | undefined>(undefined);
  const locked = sent !== undefined;

  useEffect(
    () => () => {
      upload.current?.abort();
      onSending(false);
    },
    [onSending],
  );

  async function send(archive: File, chosenName: string) {
    if (!sessionClient) return;
    const controller = new AbortController();
    upload.current = controller;
    clear();
    setSent(0);
    onSending(true);
    const picture = cover === undefined ? null : await shrinkCover(cover);
    const outcome =
      picture === undefined
        ? "cover_invalid"
        : await uploadTemplate(
            sessionClient,
            { file: archive, name: chosenName, cover: picture },
            { signal: controller.signal, onProgress: setSent },
          );
    if (controller.signal.aborted) return;
    if (outcome === "ended") {
      onEnded();
      return;
    }
    if (outcome === "uploaded") {
      onUploaded();
      return;
    }
    setSent(undefined);
    onSending(false);
    if (outcome === "cover_invalid") setErrors({ cover: TEMPLATE_COVER_INVALID_MESSAGE });
    else if (outcome === "file_invalid") setErrors({ file: TEMPLATE_FILE_BROKEN_MESSAGE });
    else say(REFUSALS[outcome] ?? TEMPLATE_UPLOAD_STOPPED_MESSAGE, "error");
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (locked) return;
    const nextName = name.trim();
    const found: Errors = {
      file: fileProblem(file),
      name: nameProblem(nextName),
      cover: coverProblem(cover),
    };
    setErrors(found);
    if (found.file) fileRef.current?.focus();
    else if (found.name) nameRef.current?.focus();
    else if (found.cover) coverRef.current?.focus();
    else if (file) void send(file, nextName);
  }

  return (
    <form
      id={id}
      noValidate
      onSubmit={handleSubmit}
      onDragOver={ignoreStrayDrop}
      onDrop={ignoreStrayDrop}
      className="grid gap-4"
    >
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      <p className="m-0 text-sm text-muted-foreground">
        {TEMPLATE_GUIDE_INTRO}{" "}
        <a
          href={TEMPLATE_GUIDE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-foreground underline underline-offset-4"
        >
          {TEMPLATE_GUIDE_LINK_LABEL}
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </p>
      <Field label={TEMPLATE_FILE_LABEL} help={TEMPLATE_FILE_HINT} {...errorProp(errors.file)}>
        <FileDrop
          inputRef={fileRef}
          disabled={locked}
          accept=".zip,application/zip"
          file={file}
          onFile={(next) => {
            setFile(next);
            setErrors((now) => ({ ...now, file: next && fileProblem(next) }));
          }}
          icon={<FileArchive className="size-8 text-muted-foreground" aria-hidden="true" />}
          message={TEMPLATE_DROP_FILE_MESSAGE}
          className="min-h-32 flex-col text-center"
        />
      </Field>
      <Field label={TEMPLATE_NAME_LABEL} {...errorProp(errors.name)}>
        <Input
          ref={nameRef}
          type="text"
          autoComplete="off"
          value={name}
          disabled={locked}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <CoverField
        inputRef={coverRef}
        disabled={locked}
        error={errors.cover}
        cover={cover}
        onCover={(next) => {
          setCover(next);
          setErrors((now) => ({ ...now, cover: coverProblem(next) }));
        }}
      />
      {sent !== undefined && (
        <progress
          aria-label={TEMPLATE_PROGRESS_LABEL}
          max={100}
          value={Math.round(sent * 100)}
          className="h-2 w-full accent-primary"
        />
      )}
    </form>
  );
}

const CHANGE_REFUSALS: Partial<Record<ChangeOutcome, string>> = {
  ...REFUSALS,
  busy: TEMPLATE_STILL_CHECKED_MESSAGE,
  not_found: TEMPLATE_GONE_MESSAGE,
};

function EditDialog({
  template,
  onClose,
  onEnded,
  onSaved,
}: {
  template: OpsWebsiteTemplate | undefined;
  onClose: () => void;
  onEnded: () => void;
  onSaved: () => void;
}) {
  const formId = useId();
  const [saving, setSaving] = useState(false);
  return (
    <Dialog
      open={template !== undefined}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={TEMPLATE_EDIT_TITLE}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            {DIALOG_CANCEL_LABEL}
          </Button>
          <Button type="submit" form={formId} disabled={saving}>
            {TEMPLATE_SAVE_LABEL}
          </Button>
        </>
      }
    >
      {template && (
        <EditForm
          id={formId}
          template={template}
          saving={saving}
          onSaving={setSaving}
          onEnded={onEnded}
          onSaved={onSaved}
        />
      )}
    </Dialog>
  );
}

function EditForm({
  id,
  template,
  saving,
  onSaving,
  onEnded,
  onSaved,
}: {
  id: string;
  template: OpsWebsiteTemplate;
  saving: boolean;
  onSaving: (saving: boolean) => void;
  onEnded: () => void;
  onSaved: () => void;
}) {
  const { sessionClient } = useAuthState();
  const [name, setName] = useState(template.name);
  const [cover, setCover] = useState<File | undefined>(undefined);
  const [keepsCover, setKeepsCover] = useState(template.hasCover);
  const [ticket, setTicket] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const { notice, say, clear, noticeId, noticeRef } = useNotice();
  const nameRef = useRef<HTMLInputElement>(null);
  const coverRef = useRef<HTMLInputElement>(null);
  const ticketRef = useRef<HTMLInputElement>(null);

  async function save() {
    if (!sessionClient) return;
    clear();
    onSaving(true);
    const picture = cover && (await shrinkCover(cover));
    const outcome =
      cover && !picture
        ? "cover_invalid"
        : await updateTemplate(sessionClient, {
            id: template.id,
            ticketReference: ticket.trim(),
            name: name.trim(),
            cover: picture ?? (template.hasCover && !keepsCover ? null : undefined),
          });
    onSaving(false);
    if (outcome === "done") onSaved();
    else if (outcome === "ended") onEnded();
    else if (outcome === "cover_invalid") setErrors({ cover: TEMPLATE_COVER_INVALID_MESSAGE });
    else say(CHANGE_REFUSALS[outcome] ?? TEMPLATE_CHANGE_FAILED_MESSAGE, "error");
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    const found: Errors = {
      name: nameProblem(name.trim()),
      cover: coverProblem(cover),
      ticket: TICKET_PATTERN.test(ticket.trim()) ? undefined : TICKET_INVALID_MESSAGE,
    };
    setErrors(found);
    if (found.name) nameRef.current?.focus();
    else if (found.cover) coverRef.current?.focus();
    else if (found.ticket) ticketRef.current?.focus();
    else void save();
  }

  return (
    <form
      id={id}
      noValidate
      onSubmit={handleSubmit}
      onDragOver={ignoreStrayDrop}
      onDrop={ignoreStrayDrop}
      className="grid gap-4"
    >
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      <Field label={TEMPLATE_NAME_LABEL} {...errorProp(errors.name)}>
        <Input
          ref={nameRef}
          type="text"
          autoComplete="off"
          value={name}
          disabled={saving}
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <CoverField
        inputRef={coverRef}
        disabled={saving}
        error={errors.cover}
        cover={cover}
        onCover={(next) => {
          setCover(next);
          setErrors((now) => ({ ...now, cover: coverProblem(next) }));
        }}
        saved={keepsCover ? template : undefined}
        onRemoveSaved={() => setKeepsCover(false)}
      />
      <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(errors.ticket)}>
        <Input
          ref={ticketRef}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={ticket}
          disabled={saving}
          onChange={(event) => setTicket(event.target.value)}
        />
      </Field>
    </form>
  );
}

function DeleteDialog({
  template,
  onClose,
  onEnded,
  onDeleted,
}: {
  template: OpsWebsiteTemplate | undefined;
  onClose: () => void;
  onEnded: () => void;
  onDeleted: () => void;
}) {
  const { sessionClient } = useAuthState();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  async function run() {
    if (!sessionClient || !template) return;
    setError(undefined);
    setPending(true);
    const outcome = await deleteTemplate(sessionClient, template.id);
    setPending(false);
    if (outcome === "done") onDeleted();
    else if (outcome === "ended") onEnded();
    else setError(CHANGE_REFUSALS[outcome] ?? TEMPLATE_CHANGE_FAILED_MESSAGE);
  }

  return (
    <ConfirmDialog
      open={template !== undefined}
      onOpenChange={(next) => {
        if (next || pending) return;
        setError(undefined);
        onClose();
      }}
      title={template ? templateDeleteTitle(template.name) : ""}
      description={TEMPLATE_DELETE_DESCRIPTION}
      confirmLabel={TEMPLATE_DELETE_CONFIRM_LABEL}
      cancelLabel={DIALOG_CANCEL_LABEL}
      tone="danger"
      pending={pending}
      {...errorProp(error)}
      onConfirm={() => void run()}
    />
  );
}
