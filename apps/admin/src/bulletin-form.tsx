import "@community-hub/ui/rich-text-editor.css";

import { Alert, Button, Field, Input, Panel, Select } from "@community-hub/ui";
import { type RichTextEditorHandle, RichTextEditor } from "@community-hub/ui/rich-text-editor";
import { useEffect, useRef, useState } from "react";

import { useAnnouncement } from "./announcement";
import { announcementRefusal, useSendConfirm } from "./announcement-confirm";
import {
  BULLETIN_HTML_MAX,
  BULLETIN_TITLE_MAX,
  type BulletinDetail,
  type BulletinKind,
  getBulletin,
  saveBulletin,
  type SaveInput,
} from "./bulletins-api";
import {
  completeUpload,
  requestUpload,
  type Sending,
  sendToStore,
  UPLOAD_FAILED,
  validatePdf,
} from "./file-upload";
import { useWritesOff } from "./writes-off";

type FormStatus = "draft" | "publish" | "archived";

type PdfState =
  | { readonly phase: "none" }
  | { readonly phase: "uploading"; readonly percent: number }
  | { readonly phase: "ready"; readonly fileId: string; readonly name: string | null };

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function localDate(date: Date): string {
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

function localTime(date: Date): string {
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

function formStatusOf(detail: BulletinDetail): FormStatus {
  if (detail.status === "archived") {
    return "archived";
  }
  return detail.status === "draft" ? "draft" : "publish";
}

function isEmptyText(html: string): boolean {
  return html.replace(/<[^>]*>/g, "").trim() === "";
}

function saveErrorMessage(status: number, error: string | null): string {
  if (status === 403) {
    return "You do not have permission to change bulletins.";
  }
  const refusal = announcementRefusal(error);
  if (refusal !== null) {
    return refusal;
  }
  if (error === "conflict") {
    return "The bulletin changed while you were saving. Reload the page and try again.";
  }
  if (error === "file_in_use") {
    return "That PDF is already used by another bulletin. Upload it again.";
  }
  if (error === "file_invalid") {
    return "The PDF could not be used. Upload it again.";
  }
  return "The bulletin could not be saved. Try again.";
}

export function BulletinForm({
  communitySlug,
  editingId,
  onSaved,
  onCancel,
}: {
  communitySlug: string;
  editingId: string | null;
  onSaved: () => void;
  onCancel: () => void;
}) {
  const { writesOff, refused } = useWritesOff();
  const editorRef = useRef<RichTextEditorHandle>(null);
  const htmlRef = useRef<string>("");
  const sendingRef = useRef<Sending | null>(null);
  const uploadGeneration = useRef(0);

  const [loading, setLoading] = useState<boolean>(editingId !== null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<BulletinKind>("pdf");
  const [status, setStatus] = useState<FormStatus>("draft");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [pdf, setPdf] = useState<PdfState>({ phase: "none" });
  const [fileError, setFileError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  // What was read, so a save knows whether it moves the publish time.
  const [original, setOriginal] = useState<{
    detail: BulletinDetail;
    date: string;
    time: string;
  } | null>(null);
  const announcement = useAnnouncement({
    communitySlug,
    itemType: "bulletin",
    itemId: editingId,
    stored: original?.detail.announcement,
  });
  const { sendAsking, dialog } = useSendConfirm();

  useEffect(() => {
    if (editingId === null) {
      return;
    }
    let live = true;
    void getBulletin(communitySlug, editingId).then((outcome) => {
      if (!live) {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoadFailed(true);
        setLoading(false);
        return;
      }
      const detail = outcome.data;
      setTitle(detail.title);
      setKind(detail.kind);
      setStatus(formStatusOf(detail));
      let readDate = detail.status === "published" ? detail.publishDate : "";
      let readTime = "";
      if (detail.publishAt !== null) {
        const at = new Date(detail.publishAt);
        readDate = localDate(at);
        readTime = localTime(at);
      }
      setDate(readDate);
      setTime(readTime);
      setOriginal({ detail, date: readDate, time: readTime });
      htmlRef.current = detail.html ?? "";
      if (detail.fileId !== null) {
        setPdf({ phase: "ready", fileId: detail.fileId, name: null });
      }
      setLoading(false);
    });
    return () => {
      live = false;
    };
  }, [communitySlug, editingId]);

  useEffect(
    () => () => {
      uploadGeneration.current++;
      sendingRef.current?.cancel();
    },
    [],
  );

  async function handleFile(file: File | undefined) {
    if (file === undefined) {
      return;
    }
    const refusal = validatePdf(file);
    if (refusal !== null) {
      setFileError(refusal);
      return;
    }
    setFileError(null);
    const before = pdf;
    const mine = ++uploadGeneration.current;
    const keepOld = () => {
      if (uploadGeneration.current === mine) {
        setPdf(before.phase === "uploading" ? { phase: "none" } : before);
      }
    };
    setPdf({ phase: "uploading", percent: 0 });

    const presigned = await requestUpload(communitySlug, file);
    if (uploadGeneration.current !== mine) {
      return;
    }
    if (presigned.kind !== "ok") {
      if (presigned.kind === "rejected") {
        refused(presigned);
      }
      setFileError(presigned.kind === "rejected" ? presigned.message : UPLOAD_FAILED);
      keepOld();
      return;
    }
    const sending = sendToStore(presigned.data, file, (percent) => {
      if (uploadGeneration.current === mine) {
        setPdf({ phase: "uploading", percent });
      }
    });
    sendingRef.current = sending;
    const sent = await sending.result;
    sendingRef.current = null;
    if (uploadGeneration.current !== mine) {
      return;
    }
    if (sent === "cancelled") {
      keepOld();
      return;
    }
    if (sent === "failed") {
      setFileError(UPLOAD_FAILED);
      keepOld();
      return;
    }
    const completed = await completeUpload(communitySlug, presigned.data.uploadId);
    if (uploadGeneration.current !== mine) {
      return;
    }
    if (completed.kind !== "ok") {
      if (completed.kind === "rejected") {
        refused(completed);
      }
      setFileError(completed.kind === "rejected" ? completed.message : UPLOAD_FAILED);
      keepOld();
      return;
    }
    setPdf({ phase: "ready", fileId: completed.data.fileId, name: file.name });
  }

  function cancelUpload() {
    sendingRef.current?.cancel();
  }

  const titleError = !submitted
    ? undefined
    : title.trim() === ""
      ? "Enter a title"
      : title.length > BULLETIN_TITLE_MAX
        ? `The title must be ${String(BULLETIN_TITLE_MAX)} characters or fewer`
        : undefined;

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writesOff) {
      return;
    }
    setSubmitted(true);
    setSaveError(null);
    if (title.trim() === "" || title.length > BULLETIN_TITLE_MAX) {
      return;
    }
    const input: {
      -readonly [K in keyof SaveInput]: SaveInput[K];
    } = {
      title,
      kind,
      status,
    };
    if (editingId !== null) {
      input.id = editingId;
    }
    if (kind === "pdf") {
      if (pdf.phase !== "ready") {
        return;
      }
      input.fileId = pdf.fileId;
    } else {
      const html = editorRef.current?.getHTML() ?? htmlRef.current;
      if (isEmptyText(html)) {
        return;
      }
      input.html = html;
    }
    if (status === "publish" && date !== "") {
      input.publishAt = new Date(`${date}T${time === "" ? "00:00" : time}`).toISOString();
      input.publishDate = date;
    }
    if (announcement.check() !== null) {
      return;
    }
    Object.assign(input, announcement.fields());
    setSaving(true);
    const sent = await sendAsking({
      title,
      ...announcement.asks({
        goesLive: status === "publish" && original?.detail.status !== "published",
        wasDue: original?.detail.status === "scheduled",
        moved: original === null || date !== original.date || time !== original.time,
      }),
      send: (confirmed) => saveBulletin(communitySlug, { ...input, ...confirmed }),
    });
    setSaving(false);
    if (sent.kind !== "sent") {
      if (sent.kind === "uncounted") {
        setSaveError(sent.message);
      }
      return;
    }
    const { outcome } = sent;
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    setSaveError(
      outcome.kind === "failed"
        ? (refused(outcome) ?? saveErrorMessage(outcome.status, outcome.error))
        : "The bulletin could not be saved. Try again.",
    );
  }

  if (loading) {
    return (
      <div role="status" aria-live="polite" className="text-sm text-muted-foreground">
        Loading...
      </div>
    );
  }
  if (loadFailed) {
    return (
      <div className="flex flex-col gap-3">
        <Alert variant="warning">The bulletin could not be loaded.</Alert>
        <div>
          <Button type="button" variant="outline" onClick={onCancel}>
            Back to bulletins
          </Button>
        </div>
      </div>
    );
  }

  const uploading = pdf.phase === "uploading";
  const pdfError = fileError ?? (submitted && pdf.phase === "none" ? "Upload a PDF" : undefined);

  return (
    <form onSubmit={(event) => void handleSubmit(event)} noValidate className="flex flex-col gap-4">
      {saveError ? <Alert variant="destructive">{saveError}</Alert> : null}
      <Panel>
        <Field label="Title" {...(titleError !== undefined ? { error: titleError } : {})}>
          <Input
            value={title}
            onChange={(event) => {
              setTitle(event.target.value);
            }}
          />
        </Field>

        <fieldset className="grid gap-2 border-0 p-0 m-0">
          <legend className="text-[15px] leading-[22px] font-semibold text-foreground">
            Content
          </legend>
          <label className="inline-flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="bulletin-content"
              checked={kind === "pdf"}
              onChange={() => {
                setKind("pdf");
              }}
            />
            Upload PDF
          </label>
          <label className="inline-flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="bulletin-content"
              checked={kind === "text"}
              onChange={() => {
                htmlRef.current = editorRef.current?.getHTML() ?? htmlRef.current;
                setKind("text");
              }}
            />
            Write in the app
          </label>
        </fieldset>

        {kind === "pdf" ? (
          <div className="grid gap-2">
            {uploading ? (
              <div className="flex flex-wrap items-center gap-3">
                <progress
                  aria-label="Upload progress"
                  value={pdf.percent}
                  max={100}
                  className="w-48"
                />
                <span className="text-sm text-muted-foreground">{String(pdf.percent)}%</span>
                <Button type="button" variant="outline" onClick={cancelUpload}>
                  Cancel upload
                </Button>
              </div>
            ) : writesOff ? null : (
              <Field
                label="PDF file"
                help="One PDF, up to 50 MB."
                {...(pdfError !== undefined ? { error: pdfError } : {})}
              >
                <Input
                  type="file"
                  accept="application/pdf"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = "";
                    void handleFile(file);
                  }}
                />
              </Field>
            )}
            {pdf.phase === "ready" ? (
              <p className="m-0 text-sm text-foreground">
                {pdf.name === null ? "A PDF is attached." : `PDF ready: ${pdf.name}`}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="grid gap-1">
            <RichTextEditor
              ref={editorRef}
              label="Bulletin text"
              toolbarLabel="Formatting tools"
              toolbar={{
                heading2: "Heading 2",
                heading3: "Heading 3",
                bold: "Bold",
                italic: "Italic",
                bulletList: "Bullet list",
                orderedList: "Numbered list",
              }}
              initialValue={htmlRef.current}
              maxLength={BULLETIN_HTML_MAX}
              counterLabel={(used, max) => `${String(used)} / ${String(max)}`}
              invalid={submitted && isEmptyText(editorRef.current?.getHTML() ?? htmlRef.current)}
              onChange={(html) => {
                htmlRef.current = html;
              }}
            />
            {submitted && isEmptyText(editorRef.current?.getHTML() ?? htmlRef.current) ? (
              <p className="m-0 text-sm text-destructive-ink">Enter the bulletin text</p>
            ) : null}
          </div>
        )}

        <Field label="Status">
          <Select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as FormStatus);
            }}
          >
            <option value="draft">Draft</option>
            <option value="publish">Publish</option>
            <option value="archived">Archive</option>
          </Select>
        </Field>

        {status === "publish" ? (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Publish date" help="Leave empty to publish now.">
              <Input
                type="date"
                value={date}
                onChange={(event) => {
                  setDate(event.target.value);
                }}
              />
            </Field>
            <Field label="Publish time" help="Optional. In your own time zone.">
              <Input
                type="time"
                value={time}
                onChange={(event) => {
                  setTime(event.target.value);
                }}
              />
            </Field>
          </div>
        ) : null}

        {announcement.section}

        <div className="flex flex-wrap gap-2">
          {writesOff ? null : (
            <Button type="submit" disabled={saving || uploading}>
              {saving ? "Saving..." : "Save"}
            </Button>
          )}
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </Panel>
      {dialog}
    </form>
  );
}
