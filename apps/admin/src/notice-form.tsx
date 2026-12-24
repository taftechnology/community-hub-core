import "@community-hub/ui/rich-text-editor.css";

import { Alert, Button, Field, Input, Panel, Select, Switch } from "@community-hub/ui";
import { type RichTextEditorHandle, RichTextEditor } from "@community-hub/ui/rich-text-editor";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { needsAsking, useAnnouncement } from "./announcement";
import { announcementRefusal, useEmailConfirm } from "./announcement-confirm";
import {
  browserTimeZone,
  CATEGORY_LABELS,
  codePoints,
  createNotice,
  type Failure,
  failureText,
  getNotice,
  type IsCurrent,
  NOTICE_CATEGORIES,
  NOTICE_HTML_MAX,
  NOTICE_LINK_MAX,
  NOTICE_MESSAGES,
  NOTICE_PRIORITIES,
  NOTICE_TITLE_MAX,
  type NoticeCategory,
  type NoticeDetail,
  type NoticeInput,
  type NoticePriority,
  PRIORITY_LABELS,
  updateNotice,
} from "./notices-api";

// Engagement -> Notice Board: the create and edit form. Which screen is showing lives in the
// page's state, never in the address. The edit form reads the notice with `get` (it counts no
// view) and sends the version it read with the save.
//
// Every request this form starts takes a generation number. The API calls ask whether their
// generation is still the current one after the request and again after the body is read, and a
// response from an older one, or one that arrives after the form is gone, is dropped whole.

const TEXT = {
  hint: "Notices are shown on your website and app. Do not include a child's name or other personal details.",
  approvalNote:
    "Saving sends this notice for approval. It will not show publicly until it is approved.",
  expiryHint: "The notice stops showing after this date.",
  linkHint: "Starts with https://",
  loading: "Loading notice",
  loadFailed: "The notice could not be loaded.",
  saveFailed: "The notice could not be saved. Try again.",
  checkFields: "The notice could not be saved. Check the fields and try again.",
  forbiddenSave: "You do not have permission to change notices.",
  readOnly: "Your subscription is read-only, so the notice was not saved.",
  suspended: "This community is suspended, so the notice was not saved.",
} as const;

const ERRORS = {
  title: "Enter a title",
  titleLong: `The title must be ${String(NOTICE_TITLE_MAX)} characters or fewer`,
  publishDate: "Enter a publish date",
  expiryDate: "The expiry date must be on or after the publish date",
  html: "Enter the description",
  htmlLong: "The description is too long. Shorten it and try again.",
  linkHttps: "Enter an address that starts with https://",
  linkLong: "The address must be 2,048 characters or fewer",
  linkSpaces: "The address cannot contain spaces",
  linkCredentials: "Remove the user name and password from the address",
} as const;

type FieldName = "title" | "publishDate" | "expiryDate" | "html" | "link";
type FieldErrors = Partial<Record<FieldName, string>>;

/** The order the fields are on the page: the first one with an error gets focus. */
const FIELD_ORDER: readonly FieldName[] = ["title", "publishDate", "expiryDate", "html", "link"];

interface Values {
  readonly title: string;
  readonly publishDate: string;
  readonly expiryDate: string;
  readonly html: string;
  readonly link: string;
}

function isEmptyText(html: string): boolean {
  return (
    html
      .replace(/<[^>]*>/g, "")
      .replace(/&nbsp;/g, " ")
      .trim() === ""
  );
}

function linkError(value: string): string | undefined {
  const link = value.trim();
  if (link === "") {
    return undefined;
  }
  if (!/^https:\/\//i.test(link)) {
    return ERRORS.linkHttps;
  }
  if (link.length > NOTICE_LINK_MAX) {
    return ERRORS.linkLong;
  }
  if (/\s/.test(link)) {
    return ERRORS.linkSpaces;
  }
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return ERRORS.linkHttps;
  }
  if (url.username !== "" || url.password !== "") {
    return ERRORS.linkCredentials;
  }
  return undefined;
}

function validate(values: Values): FieldErrors {
  const errors: { -readonly [K in FieldName]?: string } = {};
  const title = values.title.trim();
  if (title === "") {
    errors.title = ERRORS.title;
  } else if (codePoints(title) > NOTICE_TITLE_MAX) {
    errors.title = ERRORS.titleLong;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.publishDate)) {
    errors.publishDate = ERRORS.publishDate;
  } else if (values.expiryDate !== "" && values.expiryDate < values.publishDate) {
    errors.expiryDate = ERRORS.expiryDate;
  }
  if (isEmptyText(values.html)) {
    errors.html = ERRORS.html;
  } else if (values.html.length > NOTICE_HTML_MAX) {
    errors.html = ERRORS.htmlLong;
  }
  const link = linkError(values.link);
  if (link !== undefined) {
    errors.link = link;
  }
  return errors;
}

/** The title cut to 30 code points: a 31st is never accepted. */
function limitTitle(value: string): string {
  const points = Array.from(value);
  return points.length > NOTICE_TITLE_MAX ? points.slice(0, NOTICE_TITLE_MAX).join("") : value;
}

/** Today as YYYY-MM-DD in a time zone. */
function todayIn(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function saveFailure(outcome: Failure): string {
  if (outcome.kind === "unavailable") {
    return NOTICE_MESSAGES.offline;
  }
  const refusal = announcementRefusal(outcome.error);
  if (refusal !== null) {
    return refusal;
  }
  switch (outcome.status) {
    case 400:
      return TEXT.checkFields;
    case 402:
      return TEXT.readOnly;
    case 403:
      return TEXT.forbiddenSave;
    case 404:
      return NOTICE_MESSAGES.gone;
    case 409:
      return NOTICE_MESSAGES.stale;
    case 423:
      return TEXT.suspended;
    default:
      return TEXT.saveFailed;
  }
}

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "failed"; readonly message: string; readonly canRetry: boolean };

export interface NoticeFormProps {
  readonly communitySlug: string;
  /** The notice to edit, or null to create one. */
  readonly editingId: string | null;
  /** Whether the person may approve: it decides the button words and the note. */
  readonly canApprove: boolean;
  readonly onSaved: () => void;
  readonly onCancel: () => void;
  /** The clock and the time zone that decide "today" for the Publish date default. */
  readonly now?: () => Date;
  readonly timeZone?: string;
}

export function NoticeForm({
  communitySlug,
  editingId,
  canApprove,
  onSaved,
  onCancel,
  now = () => new Date(),
  timeZone,
}: NoticeFormProps) {
  const editorRef = useRef<RichTextEditorHandle>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const publishRef = useRef<HTMLInputElement>(null);
  const expiryRef = useRef<HTMLInputElement>(null);
  const linkRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  const [load, setLoad] = useState<LoadState>(
    editingId === null ? { kind: "ready" } : { kind: "loading" },
  );
  const [attempt, setAttempt] = useState(0);
  const [original, setOriginal] = useState<NoticeDetail | null>(null);
  const [initialHtml, setInitialHtml] = useState("");
  // What the editor wrote when it was ready: the description counts as changed only when it
  // differs from this, not from what the service stored (the editor may write the same text a
  // little differently).
  const [baselineHtml, setBaselineHtml] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [publishDate, setPublishDate] = useState(() =>
    todayIn(now(), timeZone ?? browserTimeZone()),
  );
  const [expiryDate, setExpiryDate] = useState("");
  const [html, setHtml] = useState("");
  const [link, setLink] = useState("");
  const [category, setCategory] = useState<NoticeCategory>("general");
  const [priority, setPriority] = useState<NoticePriority>("medium");
  const [isActive, setIsActive] = useState(true);

  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const announcement = useAnnouncement({
    communitySlug,
    itemType: "notice",
    itemId: editingId,
    stored: original?.announcement,
  });
  const { sendAsking, dialog } = useEmailConfirm();

  const gens = useRef({ load: 0, write: 0 });
  const mounted = useRef(false);
  const startedKey = useRef<string | null>(null);
  const baselineSet = useRef(false);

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

  // The edit form reads the notice with `get`. One request for one notice, also when React runs
  // this effect twice in development.
  useEffect(() => {
    if (editingId === null) {
      return;
    }
    const key = `${communitySlug}|${editingId}|${String(attempt)}`;
    if (startedKey.current === key) {
      return;
    }
    startedKey.current = key;
    setLoad({ kind: "loading" });
    const isCurrent = guard("load");
    void (async () => {
      const outcome = await getNotice(communitySlug, editingId, isCurrent);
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
      const detail = outcome.data;
      setOriginal(detail);
      setTitle(detail.title);
      setPublishDate(detail.publishDate);
      setExpiryDate(detail.expiryDate ?? "");
      setLink(detail.link ?? "");
      setCategory(detail.category);
      setPriority(detail.priority);
      setIsActive(detail.isActive);
      setHtml(detail.html);
      setInitialHtml(detail.html);
      baselineSet.current = false;
      setBaselineHtml(null);
      setLoad({ kind: "ready" });
    })();
  }, [communitySlug, editingId, attempt]);

  // The form opening moves focus to its heading.
  const ready = load.kind === "ready";
  useEffect(() => {
    if (ready) {
      headingRef.current?.focus();
    }
  }, [ready]);

  const values: Values = { title, publishDate, expiryDate, html, link };
  const errors: FieldErrors = submitted ? validate(values) : {};

  function focusField(name: FieldName) {
    switch (name) {
      case "title":
        titleRef.current?.focus();
        break;
      case "publishDate":
        publishRef.current?.focus();
        break;
      case "expiryDate":
        expiryRef.current?.focus();
        break;
      case "html":
        editorRef.current?.focus();
        break;
      case "link":
        linkRef.current?.focus();
        break;
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitted(true);
    setSaveError(null);
    // The editor is the source of truth for the description at the moment of saving.
    const currentHtml = editorRef.current?.getHTML() ?? html;
    setHtml(currentHtml);
    const found = validate({ ...values, html: currentHtml });
    const first = FIELD_ORDER.find((name) => found[name] !== undefined);
    if (first !== undefined) {
      focusField(first);
      return;
    }
    if (announcement.check() !== null) {
      return;
    }
    const input: NoticeInput = {
      title: title.trim(),
      html: currentHtml,
      link: link.trim() === "" ? null : link.trim(),
      category,
      priority,
      publishDate,
      expiryDate: expiryDate === "" ? null : expiryDate,
      isActive,
      ...announcement.fields(),
    };
    // Whether the notice is approved after this save, as the service decides it.
    const contentChanged =
      original !== null &&
      (input.title !== original.title ||
        input.link !== original.link ||
        category !== original.category ||
        priority !== original.priority ||
        publishDate !== original.publishDate ||
        input.expiryDate !== original.expiryDate ||
        currentHtml !== (baselineHtml ?? original.html));
    const approved =
      original === null
        ? canApprove
        : original.approvalStatus === "approved" && (canApprove || !contentChanged);
    const stored = original?.announcement;
    const ask = needsAsking(announcement, stored, {
      goesLive:
        approved &&
        isActive &&
        (expiryDate === "" || expiryDate >= todayIn(now(), timeZone ?? browserTimeZone())),
      wasDue:
        original?.approvalStatus === "approved" && original.isActive && stored?.email === true,
      moved: original === null || publishDate !== original.publishDate,
    });
    const isCurrent = guard("write");
    setSaving(true);
    const sent = await sendAsking({
      ask,
      count: announcement.countBody(),
      send: (confirmed) => {
        const body = confirmed ? { ...input, emailConfirmed: true } : input;
        return original === null || editingId === null
          ? createNotice(communitySlug, body, isCurrent)
          : updateNotice(communitySlug, editingId, original.updatedAt, body, isCurrent);
      },
    });
    if (sent.kind !== "sent") {
      if (isCurrent()) {
        setSaving(false);
        setSaveError(sent.kind === "uncounted" ? sent.message : null);
      }
      return;
    }
    const { outcome } = sent;
    if (outcome.kind === "stale") {
      return;
    }
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    setSaveError(saveFailure(outcome));
  }

  if (load.kind === "loading") {
    return (
      <div role="status" aria-live="polite" className="text-sm text-muted-foreground">
        {TEXT.loading}
      </div>
    );
  }
  if (load.kind === "failed") {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="warning">{load.message}</Alert>
        <div className="flex flex-wrap gap-2">
          {load.canRetry ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setAttempt((current) => current + 1);
              }}
            >
              Retry
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onCancel}>
            Back to notices
          </Button>
        </div>
      </div>
    );
  }

  // What saving does to the approval, as far as the person can tell before they press the button:
  // an edit of the words or dates of an Approved or Rejected notice sends it back for approval
  // (the service decides, this only chooses the words). A change of only the Active switch does
  // not, and a Pending notice stays Pending.
  const textChanged =
    original !== null &&
    (title.trim() !== original.title ||
      (baselineHtml !== null && html !== baselineHtml) ||
      (link.trim() === "" ? null : link.trim()) !== original.link ||
      category !== original.category ||
      priority !== original.priority ||
      publishDate !== original.publishDate ||
      (expiryDate === "" ? null : expiryDate) !== original.expiryDate);
  const onlyActiveChanged = original !== null && isActive !== original.isActive && !textChanged;
  const sendsForApproval =
    !canApprove &&
    (original === null ||
      ((original.approvalStatus === "approved" || original.approvalStatus === "rejected") &&
        !onlyActiveChanged));
  const submitLabel = canApprove
    ? original === null
      ? "Create notice"
      : "Save changes"
    : original === null
      ? "Submit for approval"
      : sendsForApproval
        ? "Save and send for approval"
        : "Save changes";

  const descriptionHint = "notice-description-hint";
  const descriptionError = "notice-description-error";

  return (
    <form onSubmit={(event) => void handleSubmit(event)} noValidate className="flex flex-col gap-4">
      {saveError ? <Alert variant="destructive">{saveError}</Alert> : null}
      {sendsForApproval ? <p className="m-0 text-sm text-foreground">{TEXT.approvalNote}</p> : null}
      <Panel
        title={editingId === null ? "Create Notice" : "Edit Notice"}
        headingRef={headingRef}
        headingTabIndex={-1}
      >
        <Field
          label="Title"
          help={`${String(codePoints(title))} of ${String(NOTICE_TITLE_MAX)}`}
          {...(errors.title !== undefined ? { error: errors.title } : {})}
        >
          <Input
            ref={titleRef}
            value={title}
            onChange={(event) => {
              setTitle(limitTitle(event.target.value));
            }}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Publish date"
            {...(errors.publishDate !== undefined ? { error: errors.publishDate } : {})}
          >
            <Input
              ref={publishRef}
              type="date"
              value={publishDate}
              onChange={(event) => {
                setPublishDate(event.target.value);
              }}
            />
          </Field>
          <Field
            label="Expiry date"
            help={TEXT.expiryHint}
            {...(errors.expiryDate !== undefined ? { error: errors.expiryDate } : {})}
          >
            <Input
              ref={expiryRef}
              type="date"
              value={expiryDate}
              onChange={(event) => {
                setExpiryDate(event.target.value);
              }}
            />
          </Field>
        </div>

        <div role="group" aria-labelledby="notice-description-label" className="grid gap-1">
          <span
            id="notice-description-label"
            className="text-[15px] leading-[22px] font-semibold text-foreground"
          >
            Description
          </span>
          <RichTextEditor
            ref={editorRef}
            label="Description"
            toolbarLabel="Formatting tools"
            toolbar={{
              heading2: "Heading 2",
              heading3: "Heading 3",
              bold: "Bold",
              italic: "Italic",
              bulletList: "Bullet list",
              orderedList: "Numbered list",
            }}
            initialValue={initialHtml}
            maxLength={NOTICE_HTML_MAX}
            counterLabel={(used, max) => `${String(used)} / ${String(max)}`}
            describedBy={
              errors.html !== undefined ? `${descriptionHint} ${descriptionError}` : descriptionHint
            }
            invalid={errors.html !== undefined}
            onEditorReady={(editor) => {
              if (!baselineSet.current) {
                baselineSet.current = true;
                setBaselineHtml(editor.getHTML());
              }
            }}
            onChange={(next) => {
              setHtml(next);
            }}
          />
          <p id={descriptionHint} className="m-0 text-[13px] leading-[18px] text-muted-foreground">
            {TEXT.hint}
          </p>
          {errors.html !== undefined ? (
            <p id={descriptionError} className="m-0 text-sm leading-5 text-destructive-ink">
              {errors.html}
            </p>
          ) : null}
        </div>

        <Field
          label="Link"
          help={TEXT.linkHint}
          {...(errors.link !== undefined ? { error: errors.link } : {})}
        >
          <Input
            ref={linkRef}
            type="url"
            autoComplete="off"
            value={link}
            onChange={(event) => {
              setLink(event.target.value);
            }}
          />
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Category">
            <Select
              value={category}
              onChange={(event) => {
                setCategory(event.target.value as NoticeCategory);
              }}
            >
              {NOTICE_CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {CATEGORY_LABELS[value]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Priority">
            <Select
              value={priority}
              onChange={(event) => {
                setPriority(event.target.value as NoticePriority);
              }}
            >
              {NOTICE_PRIORITIES.map((value) => (
                <option key={value} value={value}>
                  {PRIORITY_LABELS[value]}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Switch
          label="Active"
          checked={isActive}
          onChange={(event) => {
            setIsActive(event.target.checked);
          }}
        />

        {announcement.section}

        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={saving}>
            {submitLabel}
          </Button>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </Panel>
      {dialog}
    </form>
  );
}
