import {
  Alert,
  Button,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  Dialog,
  DropdownMenu,
  type DropdownMenuEntry,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
  type StatusBadgeTone,
} from "@community-hub/ui";
import {
  CERTIFICATION_CHILD_FIELDS,
  CERTIFICATION_STATUSES,
  MAX_ESTIMATED_DAYS,
  MIN_ESTIMATED_DAYS,
  type CertificationChildField,
} from "@community-hub/contracts/certifications";
import { type FormEvent, useEffect, useRef, useState } from "react";

import {
  attachCertificate,
  CERTIFICATE_PDF_MAX_BYTES,
  CERTIFICATE_PDF_PURPOSE,
  CERTIFICATION_MESSAGES,
  type CertificationDetails,
  type CertificationRow,
  type CertificationsList,
  type CertificationStatus,
  deleteCertification,
  failureText,
  formatRequested,
  type IsCurrent,
  LIST_LIMIT,
  listCertifications,
  matchesSearch,
  openCertificate,
  readCertification,
  setCertificationStatus,
  STATUS_LABELS,
  viewCertificationField,
} from "./certifications-api";
import { useGatedCall } from "./certification-gate";
import { useCommunity } from "./community";
import {
  completeUpload,
  requestUpload,
  sendToStore,
  UPLOAD_FAILED,
  validatePdf,
} from "./file-upload";
import { usePeopleAccess } from "./people-access";
import { readJson } from "./second-factor";
import { ScreenTitle } from "./screen-title";
import { ZoneNote } from "./zone-note";
import { useWritesOff } from "./writes-off";

// Certifications: the requests for baptismal and other certificates that members send from the
// app. The search text, the status filter and the open request live in state and nowhere else: no
// request id and nothing typed is written to the address, the page title or a message.
//
// A child's document type, person and purpose never reach this screen. The list answers none of
// them, and only a Community Admin is offered View, one field at a time with a fresh second factor
// (ADR 0017, ADR 0042). Every control shown is one the person may use.

const TEXT = {
  title: "Certifications",
  subtitle: "Manage and issue certificate requests from the mobile app",
  loadFailed: "Couldn't load certification requests. Try again.",
  empty: "No certification requests found",
  deleteFailed: "The request could not be deleted. Try again.",
  newest: `Showing the newest ${String(LIST_LIMIT)} requests.`,
  deletedContact: "Deleted contact",
  hidden: "Hidden",
  deletedAfter: "Requests are deleted 24 months after they are closed.",
} as const;

const TONES: Readonly<Record<CertificationStatus, StatusBadgeTone>> = {
  PENDING: "warning",
  PROCESSING: "info",
  COMPLETED: "success",
  CANCELLED: "neutral",
  REJECTED: "danger",
};

const FIELD_LABELS: Readonly<Record<CertificationChildField, string>> = {
  documentType: "Document Type",
  person: "For",
  purpose: "Purpose",
};

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "error" }
  | { readonly kind: "offline" }
  | { readonly kind: "ready"; readonly data: CertificationsList };

function Status({ status }: { status: CertificationStatus }) {
  return <StatusBadge tone={TONES[status]}>{STATUS_LABELS[status]}</StatusBadge>;
}

function requesterName(row: CertificationRow): string {
  return row.requester.deleted ? TEXT.deletedContact : (row.requester.name ?? "Not given");
}

function openInNewTab(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

/** A child's field: Hidden, or its value after View. Rendered only for a Community Admin. */
function ChildFieldRow({
  slug,
  id,
  field,
}: {
  slug: string;
  id: string;
  field: CertificationChildField;
}) {
  const gate = useGatedCall();
  const [shown, setShown] = useState<{ text: string | null } | null>(null);
  const label = FIELD_LABELS[field];
  return (
    <div className="grid gap-1">
      <span className="text-sm font-medium">{label}</span>
      <span className="flex flex-wrap items-center gap-2">
        <span aria-live="polite">
          {shown === null ? (
            <span className="text-muted-foreground">{TEXT.hidden}</span>
          ) : shown.text === null ? (
            <span className="text-muted-foreground">Not recorded</span>
          ) : (
            <span>{shown.text}</span>
          )}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={`${shown === null ? "View" : "Hide"} ${label}`}
          disabled={gate.busy}
          focusableWhenDisabled
          onClick={() => {
            if (shown !== null) {
              setShown(null);
              return;
            }
            gate.run(
              () => viewCertificationField(slug, id, field),
              async (response) => {
                const body = await readJson(response);
                const value =
                  typeof body === "object" && body !== null && "value" in body
                    ? (body as { value: unknown }).value
                    : undefined;
                setShown({ text: typeof value === "string" ? value : null });
              },
            );
          }}
        >
          {shown === null ? "View" : "Hide"}
        </Button>
      </span>
      {gate.notice}
      {gate.panel}
    </div>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1">
      <span className="text-sm font-medium">{label}</span>
      <span>{children}</span>
    </div>
  );
}

interface SheetProps {
  readonly slug: string;
  readonly row: CertificationRow;
  readonly zone: string | null;
  readonly canViewChildren: boolean;
  readonly onClose: () => void;
  readonly onChanged: () => void;
}

function RequestSheet({ slug, row, zone, canViewChildren, onClose, onChanged }: SheetProps) {
  const [details, setDetails] = useState<CertificationDetails | null>(null);
  const [status, setStatus] = useState<CertificationStatus>(row.status);
  const [days, setDays] = useState(String(row.estimatedDays));
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const alive = useRef(true);
  const gate = useGatedCall();
  const { writesOff, refused } = useWritesOff();
  const isCurrent: IsCurrent = () => alive.current;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // An adult's request reads its person and purpose; a child's never does.
  useEffect(() => {
    if (row.isChild) {
      return;
    }
    void (async () => {
      const outcome = await readCertification(slug, row.id, () => alive.current);
      if (outcome.kind === "ok") {
        setDetails(outcome.data);
      }
    })();
  }, [slug, row.id, row.isChild]);

  async function updateStatus(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writesOff) {
      return;
    }
    const parsed = Number(days);
    if (
      days.trim() === "" ||
      !Number.isInteger(parsed) ||
      parsed < MIN_ESTIMATED_DAYS ||
      parsed > MAX_ESTIMATED_DAYS
    ) {
      setProblem(
        `Est. Days must be a whole number from ${String(MIN_ESTIMATED_DAYS)} to ${String(MAX_ESTIMATED_DAYS)}.`,
      );
      return;
    }
    setProblem(null);
    setMessage(null);
    setWorking(true);
    const outcome = await setCertificationStatus(slug, row.id, status, parsed, isCurrent);
    if (outcome.kind === "stale") {
      return;
    }
    setWorking(false);
    if (outcome.kind !== "ok") {
      setProblem(
        (outcome.kind === "failed" ? refused(outcome) : null) ??
          failureText(outcome, "The status could not be updated. Try again."),
      );
      return;
    }
    setMessage("Status updated.");
    onChanged();
  }

  async function upload() {
    if (writesOff || file === null) {
      return;
    }
    const refusal = validatePdf(file, CERTIFICATE_PDF_MAX_BYTES);
    if (refusal !== null) {
      setProblem(refusal);
      return;
    }
    setProblem(null);
    setMessage(null);
    setWorking(true);
    const asked = await requestUpload(slug, file, CERTIFICATE_PDF_PURPOSE);
    if (!alive.current) {
      return;
    }
    if (asked.kind !== "ok") {
      setWorking(false);
      if (asked.kind === "rejected") {
        refused(asked);
      }
      setProblem(asked.kind === "rejected" ? asked.message : UPLOAD_FAILED);
      return;
    }
    const sent = await sendToStore(asked.data, file, () => undefined).result;
    if (!alive.current) {
      return;
    }
    if (sent !== "sent") {
      setWorking(false);
      setProblem(UPLOAD_FAILED);
      return;
    }
    const done = await completeUpload(slug, asked.data.uploadId);
    if (!alive.current) {
      return;
    }
    if (done.kind !== "ok") {
      setWorking(false);
      if (done.kind === "rejected") {
        refused(done);
      }
      setProblem(done.kind === "rejected" ? done.message : UPLOAD_FAILED);
      return;
    }
    const attached = await attachCertificate(slug, row.id, done.data.fileId, isCurrent);
    if (attached.kind === "stale") {
      return;
    }
    setWorking(false);
    if (attached.kind !== "ok") {
      setProblem(
        (attached.kind === "failed" ? refused(attached) : null) ??
          failureText(attached, UPLOAD_FAILED),
      );
      return;
    }
    setFile(null);
    setStatus("COMPLETED");
    setMessage("Certificate uploaded and the request marked Completed.");
    onChanged();
  }

  // Only a person who may open this certificate is offered the control: a child's needs a
  // Community Admin and a fresh second factor.
  const mayOpen = !row.isChild || canViewChildren;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={`Request #${row.referenceNo}`}
      description="Manage this certificate request"
      footer={
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      }
    >
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}

      <section aria-labelledby="cert-requester" className="grid gap-2">
        <h3 id="cert-requester" className="m-0 text-sm font-semibold">
          Requester Details
        </h3>
        <Line label="Name">{requesterName(row)}</Line>
        <Line label="Email">
          {row.requester.deleted ? "Not available" : (row.requester.email ?? "Not given")}
        </Line>
      </section>

      <section aria-labelledby="cert-info" className="grid gap-2">
        <h3 id="cert-info" className="m-0 text-sm font-semibold">
          Request Info
        </h3>
        {row.isChild ? (
          canViewChildren ? (
            CERTIFICATION_CHILD_FIELDS.map((field) => (
              <ChildFieldRow key={field} slug={slug} id={row.id} field={field} />
            ))
          ) : (
            <p className="m-0 text-sm text-muted-foreground">
              A child&apos;s request. Its details are held securely and only a Community Admin can
              view them.
            </p>
          )
        ) : (
          <>
            <Line label="Document Type">{row.documentType ?? "Not given"}</Line>
            <Line label="For">{details === null ? "Loading" : details.person}</Line>
            {details?.purpose ? <Line label="Purpose">{details.purpose}</Line> : null}
          </>
        )}
        <Line label="Requested">{formatRequested(row.createdAt, zone)}</Line>
        <Line label="Method">
          {row.deliveryMethod === "EMAIL" ? "Email delivery" : "Parish office"}
        </Line>
      </section>

      {row.hasPdf ? (
        <section aria-labelledby="cert-file" className="grid gap-2">
          <h3 id="cert-file" className="m-0 text-sm font-semibold">
            Certificate
          </h3>
          <span>Certificate Issued</span>
          {mayOpen ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={gate.busy}
                focusableWhenDisabled
                onClick={() => {
                  gate.run(
                    () => openCertificate(slug, row.id),
                    async (response) => {
                      const body = await readJson(response);
                      const url =
                        typeof body === "object" && body !== null && "url" in body
                          ? (body as { url: unknown }).url
                          : undefined;
                      if (typeof url === "string") {
                        openInNewTab(url);
                      }
                    },
                  );
                }}
              >
                Open certificate
              </Button>
            </div>
          ) : null}
          {gate.notice}
          {gate.panel}
        </section>
      ) : null}

      <form noValidate onSubmit={(event) => void updateStatus(event)} className="grid gap-3">
        <h3 className="m-0 text-sm font-semibold">Update Status</h3>
        <Field label="Status">
          <Select
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as CertificationStatus);
            }}
          >
            {CERTIFICATION_STATUSES.map((value) => (
              <option key={value} value={value} disabled={value === "COMPLETED" && !row.hasPdf}>
                {STATUS_LABELS[value]}
                {value === "COMPLETED" && !row.hasPdf ? " (Upload required first)" : ""}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Est. Days">
          <Input
            type="number"
            inputMode="numeric"
            min={MIN_ESTIMATED_DAYS}
            max={MAX_ESTIMATED_DAYS}
            value={days}
            onChange={(event) => {
              setDays(event.target.value);
            }}
          />
        </Field>
        {writesOff ? null : (
          <div>
            <Button type="submit" disabled={working}>
              Update Status
            </Button>
          </div>
        )}
      </form>

      {writesOff ? null : (
        <div className="grid gap-3">
          <h3 className="m-0 text-sm font-semibold">Upload Certificate</h3>
          <Field label="Certificate PDF" help="A PDF of at most 10 MB.">
            <Input
              type="file"
              accept="application/pdf"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null);
              }}
            />
          </Field>
          <div>
            <Button type="button" disabled={working || file === null} onClick={() => void upload()}>
              Upload &amp; Mark Completed
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}

export function CertificationsPage() {
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const { slug, version } = useCommunity();
  const entitled = access.entitlements["people.households"] === true;
  const permitted = access.permissions["certifications.manage"] === true;
  const canViewChildren = access.roles.communityAdmin;
  const canUse = permitted && entitled && slug !== "";

  const communityKey = `${slug}|${String(version)}`;
  const [status, setStatus] = useState<CertificationStatus | "">("");
  const [search, setSearch] = useState("");
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const [asked, setAsked] = useState<CertificationRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const gate = useGatedCall();

  const gen = useRef(0);
  const mounted = useRef(false);
  const lastCommunity = useRef(communityKey);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Another community starts the screen again, with nothing typed and nothing open.
  useEffect(() => {
    if (lastCommunity.current === communityKey) {
      return;
    }
    lastCommunity.current = communityKey;
    gen.current += 1;
    setStatus("");
    setSearch("");
    setOpenId(null);
    setAsked(null);
    setMessage(null);
    setProblem(null);
    setLoad({ kind: "loading" });
  }, [communityKey]);

  useEffect(() => {
    if (!canUse) {
      return;
    }
    const mine = ++gen.current;
    const isCurrent: IsCurrent = () => mounted.current && gen.current === mine;
    void (async () => {
      const outcome = await listCertifications(slug, status, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "unavailable") {
        setLoad({ kind: "offline" });
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({ kind: "error" });
        return;
      }
      setLoad({ kind: "ready", data: outcome.data });
    })();
  }, [canUse, slug, status, reloadKey, communityKey]);

  if (!permitted) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>You do not have access to this page.</p>
      </div>
    );
  }
  if (!entitled) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <Alert variant="warning">
          Certifications are not included in your plan. Upgrade your plan to manage certificate
          requests.
        </Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        <p>Choose a community to see its certificate requests.</p>
      </div>
    );
  }
  const communitySlug = slug;

  function reload() {
    setReloadKey((key) => key + 1);
  }

  async function confirmDelete(row: CertificationRow) {
    setBusy(true);
    setDialogError(undefined);
    const outcome = await deleteCertification(communitySlug, row.id, () => mounted.current);
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    const words = outcome.kind === "failed" ? refused(outcome) : null;
    if (words !== null) {
      // The dialog only asks: it closes, and the sentence shows on the page.
      setAsked(null);
      setMessage(null);
      setProblem(words);
      return;
    }
    if (outcome.kind !== "ok") {
      setDialogError(failureText(outcome, TEXT.deleteFailed));
      return;
    }
    setAsked(null);
    if (openId === row.id) {
      setOpenId(null);
    }
    setProblem(null);
    setMessage("Request deleted.");
    reload();
  }

  const data = load.kind === "ready" ? load.data : null;
  const all = data === null ? [] : data.rows;
  const rows = all.filter((row) => matchesSearch(row, search));
  const openRow = openId === null ? null : (all.find((row) => row.id === openId) ?? null);
  const zone = data?.timeZone ?? null;

  function menuFor(row: CertificationRow): DropdownMenuEntry[] {
    const entries: DropdownMenuEntry[] = [
      {
        label: "Manage request",
        onSelect: () => {
          setMessage(null);
          setOpenId(row.id);
        },
      },
    ];
    if (row.hasPdf && (!row.isChild || canViewChildren)) {
      entries.push({
        label: "View / Download",
        onSelect: () => {
          setProblem(null);
          gate.run(
            () => openCertificate(communitySlug, row.id),
            async (response) => {
              const body = await readJson(response);
              const url =
                typeof body === "object" && body !== null && "url" in body
                  ? (body as { url: unknown }).url
                  : undefined;
              if (typeof url === "string") {
                openInNewTab(url);
              }
            },
          );
        },
      });
    }
    if (!writesOff) {
      entries.push({
        label: "Delete Request",
        destructive: true,
        disabled: busy,
        onSelect: () => {
          setDialogError(undefined);
          setAsked(row);
        },
      });
    }
    return entries;
  }

  const columns: DataTableColumn<CertificationRow>[] = [
    {
      key: "reference",
      header: "Reference",
      primary: true,
      render: (row) => (
        <span className="inline-flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="cursor-pointer border-0 bg-transparent p-0 font-semibold text-primary-ink underline"
            onClick={() => {
              setMessage(null);
              setOpenId(row.id);
            }}
          >
            {row.referenceNo}
          </button>
          {row.isChild ? <StatusBadge tone="neutral">Child&apos;s request</StatusBadge> : null}
        </span>
      ),
    },
    {
      key: "requester",
      header: "Requester",
      render: (row) => (
        <span className="grid">
          <span>{requesterName(row)}</span>
          {row.requester.deleted || row.requester.email === null ? null : (
            <span className="text-xs text-muted-foreground">{row.requester.email}</span>
          )}
        </span>
      ),
    },
    {
      key: "type",
      header: "Document Type",
      render: (row) => (row.isChild ? TEXT.hidden : (row.documentType ?? "Not given")),
    },
    {
      key: "requested",
      header: "Requested At",
      render: (row) => formatRequested(row.createdAt, zone),
    },
    { key: "status", header: "Status", render: (row) => <Status status={row.status} /> },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => (
        <DropdownMenu
          triggerLabel={`Actions for ${row.referenceNo}`}
          trigger={<span aria-hidden="true">&#8943;</span>}
          items={menuFor(row)}
        />
      ),
    },
  ];

  const statsLoading = data === null;

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TEXT.title}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">{TEXT.subtitle}</p>
      <ZoneNote zone={zone} />
      <p className="m-0 text-sm text-muted-foreground">{TEXT.deletedAfter}</p>

      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem ? <Alert variant="destructive">{problem}</Alert> : null}
      {gate.notice}
      {gate.panel}

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard label="Total Requests" value={data?.stats.total ?? 0} loading={statsLoading} />
        <StatCard label="Pending" value={data?.stats.pending ?? 0} loading={statsLoading} />
        <StatCard label="In Progress" value={data?.stats.processing ?? 0} loading={statsLoading} />
        <StatCard label="Completed" value={data?.stats.completed ?? 0} loading={statsLoading} />
      </div>

      <Panel>
        <div className="flex flex-wrap items-end gap-4">
          <Field label="Search by Ref #, Name, Email..." className="min-w-[200px] flex-1">
            <Input
              type="search"
              value={search}
              onChange={(event) => {
                setSearch(event.target.value);
              }}
            />
          </Field>
          <Field label="Status">
            <Select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value as CertificationStatus | "");
              }}
            >
              <option value="">All Status</option>
              <option value="PENDING">Pending</option>
              <option value="PROCESSING">Processing</option>
              <option value="COMPLETED">Completed</option>
              <option value="REJECTED">Rejected</option>
              <option value="CANCELLED">Cancelled</option>
            </Select>
          </Field>
        </div>

        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading certification requests</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" || load.kind === "offline" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">
              {load.kind === "offline" ? CERTIFICATION_MESSAGES.offline : TEXT.loadFailed}
            </Alert>
            <Button type="button" variant="outline" onClick={reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {data !== null && rows.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState message={TEXT.empty} />
          </div>
        ) : null}
        {rows.length > 0 ? (
          <>
            {data?.truncated ? (
              <p className="m-0 text-sm text-muted-foreground">{TEXT.newest}</p>
            ) : null}
            <DataTable
              aria-label="Certification requests"
              rows={rows}
              rowKey={(row) => row.id}
              columns={columns}
            />
          </>
        ) : null}
      </Panel>

      {openRow !== null ? (
        <RequestSheet
          key={openRow.id}
          slug={communitySlug}
          row={openRow}
          zone={zone}
          canViewChildren={canViewChildren}
          onClose={() => {
            setOpenId(null);
          }}
          onChanged={reload}
        />
      ) : null}

      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(open) => {
          if (!open) {
            setAsked(null);
          }
        }}
        title="Delete request?"
        description={
          asked === null
            ? "Delete this request? This cannot be undone."
            : `Delete request #${asked.referenceNo}? This cannot be undone.`
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(dialogError !== undefined ? { error: dialogError } : {})}
        onConfirm={() => {
          if (asked !== null) {
            void confirmDelete(asked);
          }
        }}
      />
    </div>
  );
}
