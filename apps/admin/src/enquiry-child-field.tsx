import { Button } from "@community-hub/ui";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { readErrorCode } from "./duplicate-deleted";
import { isChildAttachmentLink, openChildAttachment, viewEnquiryChildField } from "./enquiries-api";
import { fileLine, TAB_BLOCKED, type FileDetails } from "./enquiry-file";
import { FreshCheck, useFreshCheckCalls } from "./fresh-check";
import { usePeopleAccess } from "./people-access";
import { MESSAGES, NoticeAlert, readJson, useAttempt } from "./second-factor";

// A child's form submission, one question at a time (ADR 0017, spec "Per-field View"). Only a
// Community Admin is offered a View, and each View asks for a fresh second-factor check
// ("Confirm it's you") and uses it up, so the next View asks again.
//
// What a View answers lives in one place only: the state of this section, for that one field. It
// is never written to the address, to storage, to a log, to the console or to an error message,
// and no request is cached: a View is a POST that is told not to use a cache. Asking for another
// field hides the first. Leaving the enquiry unmounts the section and drops the value with it.
//
// A child's file is two steps. The View shows its name, type and size (one fresh check). Download
// asks for a second fresh check and opens a link of 60 seconds in a new tab, whose opener is cleared;
// the tab is opened in the click and closed on any refusal. The link is never rendered, logged or kept.

const TEXT = {
  recovery: "Sign in again with your authenticator app or passkey to view children's details",
  notAllowed: "Not allowed",
  signedOut: "Your sign-in has ended. Sign in again.",
  reason: "Do this before you view a child's details.",
  openReason: "Do this before you download a child's file.",
  gone: "This file is no longer available.",
} as const;

export interface ChildQuestion {
  readonly key: string;
  readonly label: string;
  readonly type?: string;
}

/** A child's file as the View answers it: the name and the type and size of the verified file. */
export type ChildFile = FileDetails;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isChildFile(value: unknown): value is ChildFile {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.type === "string" &&
    typeof value.size === "number"
  );
}

function scalarText(value: unknown): string {
  if (typeof value === "boolean") {
    return value ? "Yes" : "No";
  }
  if (isRecord(value) && ("first" in value || "last" in value)) {
    return [value.first, value.last]
      .filter((part) => typeof part === "string" && part !== "")
      .join(" ");
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

/** What the service answered for one question, as text, or null when nothing is recorded. */
export function valueText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) =>
      isRecord(item) && !("first" in item) && !("last" in item)
        ? Object.values(item)
            .map(scalarText)
            .filter((part) => part !== "")
            .join(", ")
        : scalarText(item),
    );
    const text = parts.filter((part) => part !== "").join("; ");
    return text === "" ? null : text;
  }
  const text = scalarText(value);
  return text === "" ? null : text;
}

type Slot =
  | { key: string; phase: "loading" }
  | { key: string; phase: "shown"; text: string | null; file?: ChildFile }
  | { key: string; phase: "not_found" }
  | undefined;

type Panel = { key: string; action: "view" | "open" };

function ViewFreshCheck({
  reason,
  onPassed,
  onCancel,
}: {
  reason: string;
  onPassed: () => void;
  onCancel: () => void;
}) {
  const calls = useFreshCheckCalls();
  return (
    <FreshCheck
      level={3}
      reason={reason}
      loading={calls.loading}
      hasApp={calls.hasApp}
      passkeyUsable={calls.passkeyUsable}
      onCode={async (code) => {
        const outcome = await calls.onCode(code);
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onPasskey={async () => {
        const outcome = await calls.onPasskey();
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onCancel={onCancel}
    />
  );
}

function ChildFieldRow({
  question,
  slot,
  busy,
  onView,
  onDownload,
  onHide,
}: {
  question: ChildQuestion;
  slot: Slot;
  busy: boolean;
  onView: (key: string, trigger: HTMLElement) => void;
  onDownload: (key: string, trigger: HTMLElement) => void;
  onHide: () => void;
}) {
  const mine = slot?.key === question.key ? slot : undefined;
  const shown = mine?.phase === "shown" || mine?.phase === "not_found";
  let content: ReactNode;
  if (mine?.phase === "shown") {
    if (mine.file !== undefined) {
      content = <span>{fileLine(mine.file)}</span>;
    } else if (mine.text === null) {
      content = <span className="text-muted-foreground">Not recorded</span>;
    } else {
      content = <span>{mine.text}</span>;
    }
  } else if (mine?.phase === "not_found") {
    content = <span className="text-muted-foreground">Not found</span>;
  } else {
    content = <span className="text-muted-foreground">Hidden</span>;
  }
  return (
    <li className="grid gap-1">
      <span className="text-sm font-medium">{question.label}</span>
      <span className="flex flex-wrap items-center gap-2">
        <span aria-live="polite">{content}</span>
        {mine?.phase === "shown" && mine.file !== undefined ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Download ${question.label}`}
            disabled={busy}
            focusableWhenDisabled
            onClick={(event) => {
              onDownload(question.key, event.currentTarget);
            }}
          >
            Download
          </Button>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`${shown ? "Hide" : "View"} ${question.label}`}
          disabled={busy}
          focusableWhenDisabled
          onClick={(event) => {
            if (shown) {
              onHide();
            } else {
              onView(question.key, event.currentTarget);
            }
          }}
        >
          {shown ? "Hide" : "View"}
        </Button>
      </span>
    </li>
  );
}

/**
 * The questions of one child's submission, each with a View control. Renders nothing for a person
 * who is not a Community Admin: the screen says the details are held securely instead.
 */
export function EnquiryChildFields({
  submissionId,
  fields,
}: {
  submissionId: string;
  fields: readonly ChildQuestion[];
}) {
  const { access } = usePeopleAccess();
  const { slug } = useCommunity();
  const attempt = useAttempt();
  const [slot, setSlot] = useState<Slot>(undefined);
  const [panel, setPanel] = useState<Panel | null>(null);

  // False once the section has gone, so a late answer changes nothing.
  const alive = useRef(true);
  // Counts the Views asked for; only the newest answer is used.
  const asked = useRef(0);
  const returnTo = useRef<HTMLElement | null>(null);
  const focusBack = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // When the panel closes, the focus goes back to the button that asked for the View.
  useLayoutEffect(() => {
    if (panel !== null || !focusBack.current) {
      return;
    }
    focusBack.current = false;
    const element = returnTo.current;
    if (element?.isConnected) {
      element.focus();
    }
  }, [panel]);

  if (!access.roles.communityAdmin) {
    return null;
  }

  function isFileField(fieldKey: string): boolean {
    return fields.some((field) => field.key === fieldKey && field.type === "file");
  }

  async function perform(fieldKey: string, retried: boolean): Promise<void> {
    const mine = ++asked.current;
    const current = () => alive.current && asked.current === mine;
    setSlot({ key: fieldKey, phase: "loading" });

    const response = await viewEnquiryChildField(slug, submissionId, fieldKey);
    if (!current()) {
      return;
    }
    if (response === "unavailable") {
      setSlot(undefined);
      attempt.showNotice(MESSAGES.generic);
      return;
    }
    if (response.status === 200) {
      const body = await readJson(response);
      if (!current()) {
        return;
      }
      if (!isRecord(body) || !("value" in body)) {
        setSlot(undefined);
        attempt.showNotice(MESSAGES.generic);
        return;
      }
      if (isFileField(fieldKey) && isChildFile(body.value)) {
        setSlot({ key: fieldKey, phase: "shown", text: null, file: body.value });
        return;
      }
      setSlot({ key: fieldKey, phase: "shown", text: valueText(body.value) });
      return;
    }
    if (response.status === 404) {
      setSlot({ key: fieldKey, phase: "not_found" });
      return;
    }

    setSlot(undefined);
    if (response.status === 403) {
      const code = await readErrorCode(response);
      if (!current()) {
        return;
      }
      if (code === "fresh_required" && !retried) {
        // Asked for once. A second answer like this, straight after a check that passed, is an
        // error and not a reason to ask again.
        setPanel({ key: fieldKey, action: "view" });
        return;
      }
      if (code === "recovery_session") {
        attempt.showNotice(TEXT.recovery);
        return;
      }
      attempt.showNotice(code === null ? TEXT.notAllowed : MESSAGES.generic);
      return;
    }
    attempt.showNotice(response.status === 401 ? TEXT.signedOut : MESSAGES.generic);
  }

  /**
   * The second factor of a download: its own fresh check, then one link in a new tab. The tab opens
   * inside the click, before anything waits, so a pop-up blocker allows it; every answer that is not
   * a link closes it again, and so does leaving the enquiry.
   */
  async function open(fieldKey: string, retried: boolean): Promise<void> {
    const tab = window.open("", "_blank");
    if (tab === null) {
      attempt.showNotice(TAB_BLOCKED);
      return;
    }
    // The new page must not be able to reach this one.
    tab.opener = null;
    const response = await openChildAttachment(slug, submissionId, fieldKey);
    if (!alive.current) {
      tab.close();
      return;
    }
    if (response === "unavailable") {
      tab.close();
      attempt.showNotice(MESSAGES.generic);
      return;
    }
    if (response.status === 200) {
      const body = await readJson(response);
      if (!alive.current) {
        tab.close();
        return;
      }
      if (!isChildAttachmentLink(body)) {
        tab.close();
        attempt.showNotice(MESSAGES.generic);
        return;
      }
      // The link is opened and not kept: never rendered, logged or stored.
      tab.location.href = body.url;
      return;
    }
    tab.close();
    if (response.status === 404) {
      attempt.showNotice(TEXT.gone);
      return;
    }
    if (response.status === 403) {
      const code = await readErrorCode(response);
      if (!alive.current) {
        return;
      }
      if (code === "fresh_required" && !retried) {
        setPanel({ key: fieldKey, action: "open" });
        return;
      }
      if (code === "recovery_session") {
        attempt.showNotice(TEXT.recovery);
        return;
      }
      attempt.showNotice(code === null ? TEXT.notAllowed : MESSAGES.generic);
      return;
    }
    attempt.showNotice(response.status === 401 ? TEXT.signedOut : MESSAGES.generic);
  }

  function begin(fieldKey: string, element: HTMLElement): void {
    if (attempt.busy || panel !== null) {
      return;
    }
    returnTo.current = element;
    void attempt.run(() => perform(fieldKey, false));
  }

  function beginDownload(fieldKey: string, element: HTMLElement): void {
    if (attempt.busy || panel !== null) {
      return;
    }
    returnTo.current = element;
    void attempt.run(() => open(fieldKey, false));
  }

  function hide(): void {
    asked.current += 1;
    setSlot(undefined);
  }

  function passed(next: Panel): void {
    focusBack.current = true;
    setPanel(null);
    void attempt.run(() =>
      next.action === "view" ? perform(next.key, true) : open(next.key, true),
    );
  }

  function cancel(): void {
    focusBack.current = true;
    setSlot(undefined);
    setPanel(null);
  }

  return (
    <div className="grid gap-3">
      <NoticeAlert notice={attempt.notice} />
      {panel === null ? null : (
        <ViewFreshCheck
          reason={panel.action === "view" ? TEXT.reason : TEXT.openReason}
          onPassed={() => {
            passed(panel);
          }}
          onCancel={cancel}
        />
      )}
      <ul className="m-0 grid list-none gap-3 p-0">
        {fields.map((question) => (
          <ChildFieldRow
            key={question.key}
            question={question}
            slot={slot}
            busy={attempt.busy || panel !== null}
            onView={begin}
            onDownload={beginDownload}
            onHide={hide}
          />
        ))}
      </ul>
    </div>
  );
}
