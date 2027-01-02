import {
  Alert,
  Button,
  ConfirmDialog,
  DescriptionList,
  Dialog,
  Field,
  Panel,
  StatusBadge,
  Textarea,
} from "@community-hub/ui";
import { createElement, type ReactNode, useEffect, useRef, useState } from "react";

import {
  approveNotice,
  CATEGORY_LABELS,
  codePoints,
  deleteNotices,
  duplicateNotice,
  failureText,
  formatNoticeDate,
  formatNoticeInstant,
  formatNoticeMoment,
  getNotice,
  type IsCurrent,
  NOTICE_MESSAGES,
  NOTICE_REASON_MAX,
  type NoticeDetail,
  type Outcome,
  pinNotice,
  PRIORITY_LABELS,
  rejectNotice,
  STATUS_LABELS,
  STATUS_TONES,
  unpinNotice,
  browserTimeZone,
} from "./notices-api";
import { announcementRefusal, type Held, held, useSendConfirm } from "./announcement-confirm";
import { keptUntil } from "./deleted-items-api";
import { usePeopleAccess } from "./people-access";
import { isSupportSession } from "./support-session";
import { useWritesOff } from "./writes-off";

// Engagement -> Notice Board: one notice, with its approval panel. The notice it shows came from
// the `view` route (the list's View, which counts one view) or from a write's answer. Every reload
// after a save, an approval or a pin goes through `get`, which counts nothing.
//
// Every request this page starts takes a generation number (one counter for the reload, one for
// the writes). The API calls ask whether their generation is still the current one after the
// request and again after the body is read, and a response from an older one is dropped whole.
// Leaving the page (or changing community, which leaves it) drops every request still open.

const TEXT = {
  reloadFailed: "The notice could not be reloaded. Try again.",
  rejectFailed: "The notice could not be rejected. Try again.",
  deleteFailed: "The notice could not be deleted. Try again.",
  duplicateFailed: "The notice could not be duplicated. Try again.",
} as const;

// The description comes from the editor and is cleaned again by the service before it is saved and
// before it is sent. It is still never given to the browser as markup: it is read into a document
// that runs nothing, and only the formatting the editor offers is drawn, as elements with no
// attributes. Anything else (an image, a script, a link, a frame, an event handler) is left out.
const DROPPED = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "iframe",
  "object",
  "embed",
  "svg",
  "math",
  "textarea",
  "select",
  "option",
]);
const KEPT = new Set(["p", "strong", "em", "ul", "ol", "li"]);
const ALIASES: Readonly<Record<string, string>> = { b: "strong", i: "em" };
const HEADINGS = new Set(["h1", "h2", "h3", "h4"]);

function drawNodes(nodes: readonly ChildNode[], prefix: string): ReactNode[] {
  const drawn: ReactNode[] = [];
  nodes.forEach((node, index) => {
    const key = `${prefix}.${String(index)}`;
    if (node.nodeType === 3) {
      drawn.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const element = node as Element;
    const tag = element.tagName.toLowerCase();
    if (DROPPED.has(tag)) {
      return;
    }
    if (tag === "br") {
      drawn.push(<br key={key} />);
      return;
    }
    const inside = drawNodes(Array.from(element.childNodes), key);
    const name = ALIASES[tag] ?? tag;
    if (HEADINGS.has(tag)) {
      // The page's own headings are above these, so every heading in a description is one level
      // under the "Description" heading.
      drawn.push(
        <h4 key={key} className="m-0 text-base font-semibold text-foreground">
          {inside}
        </h4>,
      );
      return;
    }
    if (KEPT.has(name)) {
      drawn.push(createElement(name, { key }, inside));
      return;
    }
    // Anything else keeps its words and loses the element.
    drawn.push(...inside);
  });
  return drawn;
}

function DescriptionText({ html }: { html: string }) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  return (
    <div
      data-slot="notice-description"
      className="grid gap-2 text-base text-foreground [&_ol]:m-0 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:m-0 [&_ul]:m-0 [&_ul]:list-disc [&_ul]:pl-6"
    >
      {drawNodes(Array.from(parsed.body.childNodes), "d")}
    </div>
  );
}

export interface NoticeViewProps {
  readonly communitySlug: string;
  /** The notice as the page was opened (the answer of `view`, or of a duplicate). */
  readonly notice: NoticeDetail;
  /** A message to show when the page opens, for example "Notice duplicated". */
  readonly message?: string;
  readonly canManage: boolean;
  readonly canApprove: boolean;
  /** The community's zone, for the date in the delete question. The browser's when not known. */
  readonly timeZone?: string | null;
  readonly onBack: () => void;
  readonly onEdit: (id: string) => void;
  /** Duplicate answered: open the copy. */
  readonly onOpen: (notice: NoticeDetail) => void;
  /** Delete answered: leave the page. */
  readonly onDeleted: () => void;
}

function yesNo(value: boolean): string {
  return value ? "Yes" : "No";
}

export function NoticeView({
  communitySlug,
  notice: first,
  message: openedWith,
  canManage,
  canApprove,
  timeZone,
  onBack,
  onEdit,
  onOpen,
  onDeleted,
}: NoticeViewProps) {
  const [notice, setNotice] = useState<NoticeDetail>(first);
  const [message, setMessage] = useState<string | null>(openedWith ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [deleting, setDeleting] = useState(false);
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const offerManage = canManage && !writesOff;
  const offerApprove = canApprove && !writesOff;
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const { sendAsking, dialog: emailDialog } = useSendConfirm();

  const gens = useRef({ load: 0, write: 0 });
  const mounted = useRef(false);
  const rejectOpener = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const refocus = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Opening the page moves focus to its heading.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // After a write the button that was pressed may be gone (an approved notice has no Approve
  // button): focus then goes to the heading instead of being lost.
  useEffect(() => {
    if (!refocus.current) {
      return;
    }
    refocus.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body || !document.contains(active)) {
      headingRef.current?.focus();
    }
  }, [notice]);

  function guard(kind: "load" | "write"): IsCurrent {
    const mine = ++gens.current[kind];
    return () => mounted.current && gens.current[kind] === mine;
  }

  // Reads the notice again, with `get`: it counts nothing.
  async function reload(): Promise<void> {
    const isCurrent = guard("load");
    const outcome = await getNotice(communitySlug, first.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind === "ok") {
      setNotice(outcome.data);
      return;
    }
    setProblem(failureText(outcome, TEXT.reloadFailed));
  }

  // A write: one request, then the notice again. Anything that comes back after a newer write or
  // after leaving the page is dropped by the generation inside the API call.
  async function mutate(
    action: (isCurrent: IsCurrent) => Promise<Held | Outcome<NoticeDetail>>,
    success: string,
    fallback: string,
  ): Promise<void> {
    const isCurrent = guard("write");
    setBusy(true);
    setProblem(null);
    setMessage(null);
    const outcome = await action(isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "held") {
      setProblem(outcome.message);
      return;
    }
    if (outcome.kind === "ok") {
      setMessage(success);
      refocus.current = true;
      void reload();
      return;
    }
    const refusal =
      refused(outcome) ?? (outcome.kind === "failed" ? announcementRefusal(outcome.error) : null);
    setProblem(refusal ?? failureText(outcome, fallback));
    if (refusal === null && outcome.kind === "failed" && outcome.status === 409) {
      void reload();
    }
  }

  function approve() {
    void mutate(
      async (isCurrent) => {
        const state = notice.announcement;
        const staff = notice.isActive && !isSupportSession();
        const emails = staff && state?.email === true && state.canChange;
        const pushes =
          staff && state?.push.on === true && state.push.canChange && state.push.sendingEnabled;
        const item = { communitySlug, itemType: "notice", itemId: notice.id } as const;
        const sent = await sendAsking({
          title: notice.title,
          email: { ask: emails, possible: emails, count: item },
          push: {
            ask: pushes,
            possible: pushes,
            count:
              access.entitlements["communications.push"] === true
                ? { ...item, channel: "push" }
                : null,
          },
          send: (confirmed) =>
            approveNotice(communitySlug, notice.id, notice.updatedAt, isCurrent, confirmed),
        });
        return held(sent);
      },
      "Notice approved",
      "The notice could not be approved. Try again.",
    );
  }

  function pin() {
    void mutate(
      (isCurrent) =>
        notice.pinned
          ? unpinNotice(communitySlug, notice.id, isCurrent)
          : pinNotice(communitySlug, notice.id, isCurrent),
      notice.pinned ? "Notice unpinned" : "Notice pinned",
      notice.pinned
        ? "The notice could not be unpinned. Try again."
        : "The notice could not be pinned. Try again.",
    );
  }

  async function duplicate() {
    const isCurrent = guard("write");
    setBusy(true);
    setProblem(null);
    setMessage(null);
    const outcome = await duplicateNotice(communitySlug, notice.id, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      onOpen(outcome.data);
      return;
    }
    setProblem(refused(outcome) ?? failureText(outcome, TEXT.duplicateFailed));
  }

  async function confirmReject() {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await rejectNotice(
      communitySlug,
      notice.id,
      notice.updatedAt,
      reason,
      isCurrent,
    );
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      setRejecting(false);
      setProblem(null);
      setMessage("Notice rejected");
      refocus.current = true;
      void reload();
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 409) {
      setRejecting(false);
      setMessage(null);
      setProblem(failureText(outcome, NOTICE_MESSAGES.stale));
      void reload();
      return;
    }
    setDialogError(refused(outcome) ?? failureText(outcome, TEXT.rejectFailed));
  }

  async function confirmDelete() {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteNotices(communitySlug, [notice.id], isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      const refusal = refused(outcome);
      if (refusal !== null) {
        setDeleting(false);
        setProblem(refusal);
        return;
      }
      setDialogError(failureText(outcome, TEXT.deleteFailed));
      return;
    }
    setDeleting(false);
    onDeleted();
  }

  function openReject(opener: HTMLElement) {
    rejectOpener.current = opener;
    setReason("");
    setDialogError(undefined);
    setRejecting(true);
  }

  // Focus goes back to the button that opened the dialog; when that button is gone (the notice
  // changed state) it goes to the page heading.
  function afterRejectDialog(): HTMLElement | null {
    const opener = rejectOpener.current;
    return opener !== null && opener.isConnected ? opener : headingRef.current;
  }

  const approval = notice.approvalStatus;
  const link = notice.link !== null && /^https:\/\//i.test(notice.link) ? notice.link : null;

  const approvalTone =
    approval === "pending"
      ? "border-warning-border bg-warning-tint text-warning-ink"
      : approval === "rejected"
        ? "border-destructive-border bg-destructive-tint text-destructive-ink"
        : "border-tint-border bg-tint text-primary-ink";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          Back to notices
        </Button>
        {offerManage ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              onEdit(notice.id);
            }}
          >
            Edit
          </Button>
        ) : null}
        {offerManage ? (
          <Button type="button" variant="outline" disabled={busy} onClick={() => void duplicate()}>
            Duplicate
          </Button>
        ) : null}
        {offerApprove ? (
          <Button type="button" variant="outline" disabled={busy} onClick={pin}>
            {notice.pinned ? "Unpin" : "Pin"}
          </Button>
        ) : null}
        {offerManage ? (
          <Button
            type="button"
            variant="destructive"
            onClick={() => {
              setDialogError(undefined);
              setDeleting(true);
            }}
          >
            Delete
          </Button>
        ) : null}
      </div>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      <Panel title={notice.title} headingRef={headingRef} headingTabIndex={-1}>
        <section
          aria-labelledby="notice-approval-heading"
          data-slot="notice-approval"
          className={`grid gap-2 rounded-lg border p-3 ${approvalTone}`}
        >
          <h3 id="notice-approval-heading" className="m-0 text-sm font-semibold">
            Approval
          </h3>
          {approval === "pending" ? (
            <p className="m-0 text-base">
              {canApprove
                ? "This notice is waiting for approval."
                : "This notice is waiting for approval. It does not show publicly yet."}
            </p>
          ) : null}
          {approval === "approved" ? (
            <p className="m-0 text-base">
              {notice.approvedAt === null
                ? "Approved"
                : `Approved on ${formatNoticeInstant(notice.approvedAt)}`}
            </p>
          ) : null}
          {approval === "rejected" ? (
            <>
              <p className="m-0 text-base font-semibold">This notice was rejected</p>
              <p className="m-0 text-base">
                {notice.rejectReason !== null && notice.rejectReason !== ""
                  ? notice.rejectReason
                  : "No reason was given"}
              </p>
            </>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {offerApprove && approval !== "approved" ? (
              <Button type="button" disabled={busy} onClick={approve}>
                Approve notice
              </Button>
            ) : null}
            {offerApprove && approval !== "rejected" ? (
              <Button
                type="button"
                variant="outline"
                onClick={(event) => {
                  openReject(event.currentTarget);
                }}
              >
                Reject notice
              </Button>
            ) : null}
            {offerManage && approval === "rejected" ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  onEdit(notice.id);
                }}
              >
                Edit and resubmit
              </Button>
            ) : null}
          </div>
        </section>

        <DescriptionList
          items={[
            {
              term: "Status",
              value: (
                <StatusBadge tone={STATUS_TONES[notice.status]}>
                  {STATUS_LABELS[notice.status]}
                </StatusBadge>
              ),
            },
            { term: "Category", value: CATEGORY_LABELS[notice.category] },
            { term: "Priority", value: PRIORITY_LABELS[notice.priority] },
            { term: "Publish date", value: formatNoticeDate(notice.publishDate) },
            {
              term: "Expiry date",
              value: notice.expiryDate === null ? "No expiry" : formatNoticeDate(notice.expiryDate),
            },
            { term: "Pinned", value: yesNo(notice.pinned) },
            { term: "Active", value: yesNo(notice.isActive) },
            { term: "Views", value: String(notice.views) },
            { term: "Author", value: notice.author },
            { term: "Created", value: formatNoticeMoment(notice.createdAt) },
            {
              term: "Approved",
              value:
                notice.approvedAt === null ? "Not approved" : formatNoticeMoment(notice.approvedAt),
            },
            ...(link === null
              ? []
              : [
                  {
                    term: "Link",
                    value: (
                      <a
                        href={link}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-primary-ink underline"
                      >
                        Related link
                      </a>
                    ),
                  },
                ]),
          ]}
        />

        <section aria-labelledby="notice-description-heading" className="grid gap-2">
          <h3 id="notice-description-heading" className="m-0 text-sm font-semibold">
            Description
          </h3>
          <DescriptionText html={notice.html} />
        </section>
      </Panel>

      {emailDialog}
      <ConfirmDialog
        open={deleting}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(false);
          }
        }}
        title="Delete notice?"
        description={`Are you sure you want to delete this notice? ${keptUntil(timeZone ?? browserTimeZone())}`}
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => void confirmDelete()}
      />

      <Dialog
        open={rejecting}
        onOpenChange={(open) => {
          if (!open) {
            setRejecting(false);
          }
        }}
        title="Reject notice"
        description={`Rejecting "${notice.title}" keeps it off your website and app.`}
        finalFocus={afterRejectDialog}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setRejecting(false);
              }}
            >
              Cancel
            </Button>
            {writesOff ? null : (
              <Button
                type="button"
                variant="destructive"
                disabled={busy}
                onClick={() => void confirmReject()}
              >
                Reject notice
              </Button>
            )}
          </>
        }
      >
        {dialogError !== undefined && rejecting ? (
          <Alert variant="destructive">{dialogError}</Alert>
        ) : null}
        <Field label="Reason (shown to staff)">
          <Textarea
            maxLength={NOTICE_REASON_MAX}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </Field>
        <p className="m-0 text-sm text-muted-foreground">
          {`${String(codePoints(reason))} of ${String(NOTICE_REASON_MAX)}`}
        </p>
      </Dialog>
    </div>
  );
}
