import {
  Alert,
  Button,
  buttonVariants,
  cn,
  DataTable,
  type DataTableColumn,
  DropdownMenu,
  EmptyState,
  Field,
  FilterBar,
  Panel,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
} from "@community-hub/ui";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { AddMemberDialog } from "./membership-add";
import { AttentionSection } from "./membership-attention";
import {
  formatMoney,
  listMembers,
  MAX_SEARCH,
  type MembershipList,
  type MemberRow,
  type MemberState,
  MESSAGES,
  STATE_LABELS,
  STATE_TONES,
} from "./membership-api";
import { useMemberActions } from "./membership-dialogs";
import { MemberPage } from "./membership-page";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";
import { focusSoon, wrap } from "./record-documents";
import { dayIn, formatDueDate } from "./records-api";
import { ZoneNote } from "./zone-note";

// The Members tab: the cards, the list and what is done to a member. One member opens without
// changing the address, so no name or id is in the URL.

const TEXT = {
  listFailed: "Couldn't load members. Try again.",
  empty: "No members yet",
  noMatch: "No members match",
  fees: "What the plans add up to, not money received.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly data: MembershipList };

interface MembersTabProps {
  /** The community's time zone, once the list has said it. */
  readonly onZone: (timeZone: string) => void;
  /** Says whether one member is open, so the tabs step aside. */
  readonly onOpenChange: (open: boolean) => void;
  readonly title: RefObject<HTMLHeadingElement | null>;
  readonly slug: string;
}

export function MembersTab({ slug, title, onZone, onOpenChange }: MembersTabProps) {
  const writes = useMembershipWrites();
  const { access } = usePeopleAccess();
  // Adding a member also chooses a contact.
  const canAdd = access.permissions["people.view"] === true;
  const canEmail =
    access.permissions["broadcasts.send"] === true &&
    access.entitlements["communications.email"] === true;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<MemberState | "">("");
  /** The cursor of each page passed: the last one is the page shown. */
  const [cursors, setCursors] = useState<readonly string[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const cursor = cursors.at(-1);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const quiet = () => {
    setMessage("");
    setProblem(null);
  };
  const actions = useMemberActions(slug, {
    onDone: (action, done) => {
      setMessage(done);
      reload();
      // The row, or the menu item that was used, is gone or different.
      if (action === "delete" || action === "deactivate") {
        focusSoon(title);
      }
    },
    onStale: reload,
  });

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listMembers(
        {
          communitySlug: slug,
          ...(search === "" ? {} : { search }),
          ...(status === "" ? {} : { status }),
          ...(cursor === undefined ? {} : { cursor }),
        },
        () => generation.current === mine,
      );
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind === "ok") {
        onZone(outcome.data.timeZone);
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", data: outcome.data }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, search, status, cursor, reloadKey, onZone]);

  function show(id: string | null) {
    quiet();
    setOpen(id);
    onOpenChange(id !== null);
  }

  /** Another search, filter or page starts from loading. */
  function refilter() {
    quiet();
    setLoad({ kind: "loading" });
  }

  const data = load.kind === "ready" ? load.data : null;
  const zone = data?.timeZone ?? null;
  const cards = data?.cards;
  const share =
    cards === undefined || cards.total === 0 ? 0 : Math.round((cards.active * 100) / cards.total);
  const filtered = search !== "" || status !== "";

  if (open !== null) {
    return (
      <MemberPage
        key={open}
        slug={slug}
        id={open}
        onBack={() => {
          show(null);
          reload();
          focusSoon(title);
        }}
        onDeleted={() => {
          show(null);
          setMessage("Membership deleted.");
          reload();
          focusSoon(title);
        }}
      />
    );
  }

  const nowrap = (value: string) => <span className="whitespace-nowrap">{value}</span>;
  const columns: DataTableColumn<MemberRow>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (row) => (
        // The least width keeps ordinary words whole; a longer word or address still breaks.
        <span className="grid min-w-28 justify-items-start [overflow-wrap:anywhere]">
          <button
            type="button"
            aria-label={`${row.name}, ${row.number}`}
            className={`cursor-pointer border-0 bg-transparent p-0 text-left font-semibold text-primary-ink underline touch:min-h-(--ch-size-touch) ${wrap}`}
            onClick={() => {
              show(row.id);
            }}
          >
            {row.name}
          </button>
          {row.email === null ? null : (
            <span className="text-sm font-normal text-muted-foreground">{row.email}</span>
          )}
        </span>
      ),
    },
    { key: "number", header: "Membership number", render: (row) => nowrap(row.number) },
    {
      key: "plan",
      header: "Plan",
      render: (row) => (
        <span className="sm:inline-block sm:min-w-22 [overflow-wrap:anywhere]">{row.planName}</span>
      ),
    },
    {
      key: "duration",
      header: "Duration",
      // One element, so a phone keeps the two dates together and wraps only between them.
      render: (row) => (
        <span>
          {nowrap(formatDueDate(row.startsOn))} to {nowrap(formatDueDate(row.endsOn))}
        </span>
      ),
    },
    {
      key: "renewal",
      header: "Renewal date",
      render: (row) => nowrap(formatDueDate(row.renewalDate)),
    },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={STATE_TONES[row.status]}>{STATE_LABELS[row.status]}</StatusBadge>
      ),
    },
    { key: "invoice", header: "Invoice", render: (row) => nowrap(row.invoiceNumber) },
    {
      key: "actions",
      header: "Actions",
      srHeader: true,
      render: (row) => {
        const off = writes.writesOff || actions.busy;
        const target = { id: row.id, name: row.name };
        const item = (label: string, action: Parameters<typeof actions.start>[0]) => ({
          label,
          disabled: off,
          onSelect: () => {
            quiet();
            actions.start(action, target);
          },
        });
        const canActivate =
          (row.status === "pending" || row.status === "inactive") &&
          row.endsOn >= dayIn(new Date(), data?.timeZone ?? "Australia/Sydney");
        return (
          <DropdownMenu
            triggerLabel={`Actions for ${row.name}, ${row.number}`}
            trigger={<span aria-hidden="true">&#8943;</span>}
            items={[
              {
                label: "View",
                onSelect: () => {
                  show(row.id);
                },
              },
              item("Edit", "edit"),
              item("Renew", "renew"),
              ...(canActivate ? [item("Activate", "activate")] : []),
              ...(row.status === "inactive" ? [] : [item("Make inactive", "deactivate")]),
              { ...item("Delete", "delete"), destructive: true },
            ]}
          />
        );
      },
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <ZoneNote zone={zone} />
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard
          label="Total members"
          value={cards?.total ?? 0}
          hint={`${String(cards?.joinedThisMonth ?? 0)} joined this month`}
          loading={cards === undefined}
        />
        <StatCard
          label="Active members"
          value={cards?.active ?? 0}
          hint={`${String(share)}% of members`}
          loading={cards === undefined}
        />
        <StatCard
          label="Published plans"
          value={cards?.publishedPlans ?? 0}
          loading={cards === undefined}
        />
        <StatCard
          label="Monthly plan fees"
          value={formatMoney(cards?.monthlyFeesCents ?? 0)}
          hint={TEXT.fees}
          loading={cards === undefined}
        />
      </div>
      {canAdd || canEmail ? (
        <div className="flex flex-wrap gap-2">
          {canAdd ? (
            <Button
              type="button"
              disabled={writes.writesOff || data === null}
              focusableWhenDisabled
              onClick={() => {
                quiet();
                setAdding(true);
              }}
            >
              Add member
            </Button>
          ) : null}
          {canEmail ? (
            // Who it is for goes in the navigation state, never in the address.
            <Link
              to="/communication/broadcasts"
              state={{ audience: "members" }}
              // Merged as Button does it, or the base transparent border wins.
              className={cn(buttonVariants({ variant: "outline" }))}
            >
              Email members
            </Link>
          ) : null}
        </div>
      ) : null}
      <AttentionSection
        slug={slug}
        timeZone={zone ?? "Australia/Sydney"}
        title={title}
        onMessage={setMessage}
        onProblem={setProblem}
        onChanged={reload}
      />
      <Panel>
        <FilterBar
          label="Search by name, membership number or email"
          value={draft}
          onValueChange={(value) => {
            setDraft(value.slice(0, MAX_SEARCH));
          }}
          onSubmit={(event) => {
            event.preventDefault();
            refilter();
            setSearch(draft.trim());
            setCursors([]);
            reload();
          }}
        />
        <div className="flex flex-wrap gap-4">
          <Field label="Status">
            <Select
              value={status}
              onChange={(event) => {
                refilter();
                setStatus(event.target.value as MemberState | "");
                setCursors([]);
              }}
            >
              <option value="">All statuses</option>
              {Object.entries(STATE_LABELS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {load.kind === "loading" ? (
          <div role="status" aria-live="polite">
            <span className="sr-only">Loading members</span>
            <Skeleton />
          </div>
        ) : null}
        {load.kind === "error" ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">{load.message}</Alert>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setLoad({ kind: "loading" });
                reload();
              }}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {data !== null && data.memberships.length === 0 ? (
          <EmptyState message={filtered ? TEXT.noMatch : TEXT.empty} />
        ) : null}
        {data !== null && data.memberships.length > 0 ? (
          <DataTable
            aria-label="Members"
            // Closer cells on a tablet, so that the row's menu stays in sight.
            className="sm:max-xl:[&_td]:px-1 sm:max-xl:[&_th]:px-1"
            columns={columns}
            rows={[...data.memberships]}
            rowKey={(row) => row.id}
          />
        ) : null}
        {data !== null && (cursors.length > 0 || data.nextCursor !== null) ? (
          <div className="flex flex-wrap justify-end gap-2">
            {cursors.length > 0 ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  refilter();
                  setCursors(cursors.slice(0, -1));
                  focusSoon(title);
                }}
              >
                Previous page
              </Button>
            ) : null}
            {data.nextCursor !== null ? (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  refilter();
                  setCursors([...cursors, data.nextCursor as string]);
                  focusSoon(title);
                }}
              >
                Next page
              </Button>
            ) : null}
          </div>
        ) : null}
      </Panel>
      {adding ? (
        <AddMemberDialog
          slug={slug}
          timeZone={zone ?? "Australia/Sydney"}
          onClose={() => {
            setAdding(false);
          }}
          onSaved={() => {
            setAdding(false);
            setMessage("Member added.");
            setCursors([]);
            reload();
          }}
        />
      ) : null}
      {actions.dialog}
    </div>
  );
}
