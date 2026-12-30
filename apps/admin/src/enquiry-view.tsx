import { Alert, Button, ConfirmDialog, Panel, PrintSheet, Skeleton } from "@community-hub/ui";
import "@community-hub/ui/print-sheet.css";
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import {
  deleteEnquiry,
  type EnquiryDetail,
  type EnquiryViewItem,
  ENQUIRY_MESSAGES,
  failureText,
  getEnquiry,
  isAttachmentLink,
  openAttachment,
  type IsCurrent,
} from "./enquiries-api";
import { fileLine, openLabelFor, TAB_BLOCKED } from "./enquiry-file";
import { EnquiryChildFields, valueText } from "./enquiry-child-field";
import { formatInstant } from "./events-api";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { useWritesOff } from "./writes-off";

// One enquiry. Which one is open lives in the Enquiries screen's state, never in the address bar,
// and nothing read here is written to the address, the page title or a message.
//
// An adult's answers are shown as the service shaped them for this viewer: a restricted answer
// arrives as "restricted" with no value for anyone who may not read it, so there is nothing to
// hide here. A child's submission arrives with no values at all: a Community Admin is offered the
// questions, one View each, and everyone else is told the details are held securely.

const TEXT = {
  loadFailed: "The enquiry could not be loaded",
  deleteFailed: "The enquiry could not be deleted. Try again.",
  child:
    "Child's submission. The details are held securely and can be opened only by a Community Admin.",
  childAdmin:
    "Child's submission. Each answer opens on its own, and each one asks you to confirm it's you first.",
} as const;

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "gone" }
  | { readonly kind: "ready"; readonly data: EnquiryDetail };

const FILE_FAILED = "The file could not be opened. Try again.";

/**
 * An adult's file: its name, type and size, and one button. The button says Open for a type a browser
 * shows inline and Download for any other. The new tab is opened in the click, its opener is cleared,
 * and the link is sent there and not kept; a refusal closes the tab. In print the file is the
 * placeholder only (the name and the button are hidden).
 */
function AdultFile({
  submissionId,
  item,
}: {
  submissionId: string;
  item: Extract<EnquiryViewItem, { kind: "answer" }>;
}) {
  const { slug } = useCommunity();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // False once the enquiry has gone, so a link that comes back late never reaches a tab.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const file = item.file;
  if (file === undefined) {
    return <span className="whitespace-pre-wrap">{item.text ?? ""}</span>;
  }
  const label = openLabelFor(file.type);
  async function open(): Promise<void> {
    // The tab opens inside the click, before anything waits, so a pop-up blocker allows it. It is
    // closed again on any answer that is not a link.
    const tab = window.open("", "_blank");
    setFailure(null);
    if (tab === null) {
      setFailure(TAB_BLOCKED);
      return;
    }
    // The new page must not be able to reach this one.
    tab.opener = null;
    setBusy(true);
    const response = await openAttachment(slug, submissionId, item.key);
    if (!alive.current) {
      tab.close();
      return;
    }
    if (response === "unavailable") {
      tab.close();
      setBusy(false);
      setFailure(ENQUIRY_MESSAGES.offline);
      return;
    }
    if (response.status !== 200) {
      tab.close();
      setBusy(false);
      setFailure(
        response.status === 403
          ? ENQUIRY_MESSAGES.forbidden
          : response.status === 404
            ? ENQUIRY_MESSAGES.gone
            : FILE_FAILED,
      );
      return;
    }
    const body: unknown = await response.json().catch(() => null);
    if (!alive.current) {
      tab.close();
      return;
    }
    setBusy(false);
    if (!isAttachmentLink(body)) {
      tab.close();
      setFailure(FILE_FAILED);
      return;
    }
    // The link is opened and not kept: never rendered, logged or stored.
    tab.location.href = body.url;
  }
  return (
    <div className="grid gap-2">
      <div className="grid gap-2 print:hidden">
        <span>{fileLine(file)}</span>
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`${label} ${item.label}`}
            disabled={busy}
            focusableWhenDisabled
            onClick={() => {
              void open();
            }}
          >
            {label}
          </Button>
        </div>
        {failure !== null ? (
          <p role="alert" className="m-0 text-sm">
            {failure}
          </p>
        ) : null}
      </div>
      <span className="hidden whitespace-pre-wrap print:block">{item.text ?? ""}</span>
    </div>
  );
}

function Answer({
  submissionId,
  item,
}: {
  submissionId: string;
  item: Extract<EnquiryViewItem, { kind: "answer" }>;
}) {
  let value: ReactNode;
  if (item.state === "not_asked") {
    value = <span className="text-muted-foreground">Not asked</span>;
  } else if (item.state === "restricted") {
    value = <span className="text-muted-foreground">Restricted</span>;
  } else if (item.state === "empty") {
    value = <span className="text-muted-foreground">No answer provided</span>;
  } else if (item.type === "file") {
    value = <AdultFile submissionId={submissionId} item={item} />;
  } else if (item.type === "checkbox" && Array.isArray(item.value)) {
    value = (
      <ul className="m-0 list-disc pl-5">
        {(item.text ?? "")
          .split("; ")
          .filter((part) => part !== "")
          .map((part, index) => (
            <li key={`${part}-${String(index)}`}>{part}</li>
          ))}
      </ul>
    );
  } else if (item.type === "repeater" && Array.isArray(item.value)) {
    value = (
      <ol className="m-0 list-decimal pl-5">
        {item.value.map((row: unknown, index) => (
          <li key={index}>{valueText([row]) ?? ""}</li>
        ))}
      </ol>
    );
  } else {
    value = <span className="whitespace-pre-wrap">{item.text ?? ""}</span>;
  }
  return (
    <div className="grid gap-1">
      <span className="text-sm font-medium">{item.label}</span>
      <div>{value}</div>
    </div>
  );
}

function Items({
  items,
  submissionId,
}: {
  items: readonly EnquiryViewItem[];
  submissionId: string;
}) {
  return (
    <div className="grid gap-4">
      {items.map((item) => {
        if (item.kind === "heading") {
          return (
            <h3 key={item.key} className="m-0 text-base font-semibold">
              {item.text}
            </h3>
          );
        }
        if (item.kind === "group") {
          return (
            <div
              key={item.key}
              role="group"
              aria-label={item.label}
              className="grid gap-3 rounded-md border border-border p-3"
            >
              <span className="text-sm font-semibold">{item.label}</span>
              <Items items={item.items} submissionId={submissionId} />
            </div>
          );
        }
        return <Answer key={item.key} submissionId={submissionId} item={item} />;
      })}
    </div>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Fragment>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="m-0">{children}</dd>
    </Fragment>
  );
}

export interface EnquiryViewProps {
  readonly submissionId: string;
  /** Print the enquiry as soon as it has loaded (the Print entry of a row's menu). */
  readonly printOnOpen?: boolean;
  readonly onBack: () => void;
  readonly onDeleted: () => void;
}

export function EnquiryView({
  submissionId,
  printOnOpen = false,
  onBack,
  onDeleted,
}: EnquiryViewProps) {
  const { access } = usePeopleAccess();
  const { slug, label, version } = useCommunity();
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const { writesOff, refused } = useWritesOff();
  const [refusal, setRefusal] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [printedAt, setPrintedAt] = useState<string | null>(null);
  const [printRequest, setPrintRequest] = useState(false);
  const gens = useRef({ load: 0, write: 0 });
  const mounted = useRef(false);
  const printedOnOpen = useRef(false);
  const titleRef = useRef<HTMLHeadingElement>(null);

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

  const communityKey = `${slug}|${String(version)}`;

  useEffect(() => {
    if (slug === "") {
      return;
    }
    setLoad({ kind: "loading" });
    const isCurrent = guard("load");
    void (async () => {
      const outcome = await getEnquiry(slug, submissionId, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        setLoad({ kind: "ready", data: outcome.data });
        return;
      }
      if (outcome.kind === "failed" && outcome.status === 404) {
        setLoad({ kind: "gone" });
        return;
      }
      setLoad({ kind: "error", message: failureText(outcome, TEXT.loadFailed) });
    })();
    // The community and the enquiry are everything the request is made of.
  }, [communityKey, submissionId, reloadKey]);

  const requestPrint = useCallback(() => {
    setPrintedAt(formatInstant(new Date().toISOString()));
    setPrintRequest(true);
  }, []);

  // The Printed line is in the page before the browser's print window opens.
  useEffect(() => {
    if (!printRequest) {
      return;
    }
    setPrintRequest(false);
    window.print();
  }, [printRequest]);

  useEffect(() => {
    if (
      printOnOpen &&
      !printedOnOpen.current &&
      load.kind === "ready" &&
      load.data.view.kind === "adult"
    ) {
      printedOnOpen.current = true;
      requestPrint();
    }
  }, [printOnOpen, load, requestPrint]);

  async function confirmDelete(): Promise<void> {
    const isCurrent = guard("write");
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteEnquiry(slug, submissionId, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      const words = refused(outcome);
      if (words !== null) {
        setAsking(false);
        setRefusal(words);
        return;
      }
      setDialogError(failureText(outcome, TEXT.deleteFailed));
      return;
    }
    setAsking(false);
    onDeleted();
  }

  const data = load.kind === "ready" ? load.data : null;
  const isChild = data?.view.kind === "child";

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={titleRef}>Enquiry</ScreenTitle>

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          Back to enquiries
        </Button>
        {data !== null && !isChild ? (
          <Button type="button" variant="outline" onClick={requestPrint}>
            Print
          </Button>
        ) : null}
        {data !== null && !writesOff ? (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setDialogError(undefined);
              setAsking(true);
            }}
          >
            Delete
          </Button>
        ) : null}
      </div>
      {refusal !== null ? <Alert variant="destructive">{refusal}</Alert> : null}

      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading enquiry</span>
          <Skeleton />
        </div>
      ) : null}
      {load.kind === "gone" ? <Alert variant="warning">{ENQUIRY_MESSAGES.gone}</Alert> : null}
      {load.kind === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="warning">{load.message}</Alert>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setReloadKey((key) => key + 1);
            }}
          >
            Retry
          </Button>
        </div>
      ) : null}

      {data !== null && data.view.kind === "adult" ? (
        <PrintSheet className="grid gap-4">
          <div className="grid gap-1">
            <p className="m-0 text-sm text-muted-foreground">{label}</p>
            <p className="m-0 text-lg font-semibold">{`Enquiry ${data.reference}`}</p>
            {printedAt !== null ? (
              <p className="m-0 hidden text-sm print:block">{`Printed ${printedAt}`}</p>
            ) : null}
          </div>
          <Panel title="Details">
            <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2">
              <Detail label="Reference">{data.reference}</Detail>
              <Detail label="Submitted">{formatInstant(data.submittedAt)}</Detail>
              <Detail label="Form">{data.formTitle}</Detail>
              <Detail label="Version">{`Version ${String(data.versionNumber)}`}</Detail>
              {data.personId !== null ? <Detail label="Contact">Linked contact</Detail> : null}
            </dl>
          </Panel>
          <Panel title="Answers">
            <Items items={data.view.items} submissionId={data.id} />
          </Panel>
        </PrintSheet>
      ) : null}

      {data !== null && data.view.kind === "child" ? (
        <div className="grid gap-4">
          <Panel title="Details">
            <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2">
              <Detail label="Reference">{data.reference}</Detail>
              <Detail label="Submitted">{formatInstant(data.submittedAt)}</Detail>
              <Detail label="Form">{data.formTitle}</Detail>
              <Detail label="Version">{`Version ${String(data.versionNumber)}`}</Detail>
            </dl>
          </Panel>
          <Panel title="Answers">
            <p className="m-0">{access.roles.communityAdmin ? TEXT.childAdmin : TEXT.child}</p>
            <EnquiryChildFields submissionId={data.id} fields={data.view.fields} />
          </Panel>
        </div>
      ) : null}

      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => {
          if (!open) {
            setAsking(false);
          }
        }}
        title="Delete enquiry?"
        description="Delete this enquiry? This cannot be undone."
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
