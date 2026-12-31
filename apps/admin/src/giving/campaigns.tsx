import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  EmptyState,
  Field,
  Input,
  Panel,
  Select,
  StatusBadge,
  type StatusBadgeTone,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useRef, useState } from "react";

import { ScreenTitle } from "../screen-title";
import { usePeopleAccess } from "../people-access";
import { useWritesOff } from "../writes-off";
import {
  call,
  type CampaignDetail,
  type CampaignRow,
  type CampaignStatus,
  centsToInput,
  failureText,
  formatMoney,
  formatPlainDay,
  isCampaignDetail,
  isCampaignList,
  isDeletedCampaign,
  parseMoney,
} from "./api";
import { GivingGate, holds } from "./gate";
import { LoadingBlock, LoadProblem } from "./states";
import { useCall } from "./use-call";

const BASE = "/v1/giving/campaigns";
const TITLE = "Campaigns";

const STATUS_LABELS: Readonly<Record<CampaignStatus, string>> = {
  active: "Active",
  completed: "Completed",
  ended: "Ended",
  inactive: "Inactive",
};
const STATUS_TONES: Readonly<Record<CampaignStatus, StatusBadgeTone>> = {
  active: "success",
  completed: "success",
  ended: "neutral",
  inactive: "neutral",
};

const CODE_TEXT: Readonly<Record<string, string>> = {
  payments_not_set_up: "Set up payments in Giving settings before you create a campaign.",
  payments_not_ready: "Payments are not ready yet. Finish set-up in Giving settings first.",
  campaign_has_recurring_gifts:
    "This campaign has recurring gifts. Cancel them before you delete it.",
};

type Mode =
  | { readonly kind: "list" }
  | { readonly kind: "view"; readonly id: string }
  | { readonly kind: "form"; readonly editing: CampaignDetail | null };

export function CampaignsPage() {
  return (
    <GivingGate title={TITLE} permission="giving.view">
      {(slug) => <Campaigns slug={slug} />}
    </GivingGate>
  );
}

function Campaigns({ slug }: { slug: string }) {
  const [mode, setMode] = useState<Mode>({ kind: "list" });
  if (mode.kind === "form") {
    return (
      <CampaignForm
        slug={slug}
        editing={mode.editing}
        onDone={(id) => {
          setMode(id === null ? { kind: "list" } : { kind: "view", id });
        }}
      />
    );
  }
  if (mode.kind === "view") {
    return (
      <CampaignView
        slug={slug}
        id={mode.id}
        onBack={() => {
          setMode({ kind: "list" });
        }}
        onEdit={(detail) => {
          setMode({ kind: "form", editing: detail });
        }}
      />
    );
  }
  return (
    <CampaignList
      slug={slug}
      onCreate={() => {
        setMode({ kind: "form", editing: null });
      }}
      onOpen={(id) => {
        setMode({ kind: "view", id });
      }}
    />
  );
}

function CampaignList({
  slug,
  onCreate,
  onOpen,
}: {
  slug: string;
  onCreate: () => void;
  onOpen: (id: string) => void;
}) {
  const { access } = usePeopleAccess();
  const { writesOff } = useWritesOff();
  const canManage = holds(access, "giving.manage") && !writesOff;
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState("");
  const [page, setPage] = useState(1);
  const { state, reload } = useCall(
    `${BASE}/list`,
    {
      communitySlug: slug,
      ...(search !== "" ? { search } : {}),
      ...(status !== "" ? { status } : {}),
      page,
    },
    isCampaignList,
  );
  const data = state.kind === "ok" ? state.data : null;
  const hasFilters = search !== "" || status !== "";

  const columns: DataTableColumn<CampaignRow>[] = [
    {
      key: "title",
      header: "Campaign",
      primary: true,
      render: (row) => (
        <Button
          type="button"
          variant="link"
          onClick={() => {
            onOpen(row.id);
          }}
        >
          {row.title}
        </Button>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (row) => (
        <StatusBadge tone={STATUS_TONES[row.status]}>{STATUS_LABELS[row.status]}</StatusBadge>
      ),
    },
    {
      key: "raised",
      header: "Raised",
      render: (row) =>
        row.goalCents === null
          ? formatMoney(row.raisedCents)
          : `${formatMoney(row.raisedCents)} of ${formatMoney(row.goalCents)}`,
    },
    { key: "donors", header: "Donors", render: (row) => String(row.donors) },
    { key: "donations", header: "Gifts", render: (row) => String(row.donations) },
    {
      key: "dates",
      header: "Dates",
      render: (row) =>
        row.startDate === null && row.endDate === null
          ? "No dates"
          : `${row.startDate === null ? "Any time" : formatPlainDay(row.startDate)} to ${
              row.endDate === null ? "no end" : formatPlainDay(row.endDate)
            }`,
    },
  ];

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TITLE}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">
        Appeals and funds your community takes gifts for
      </p>
      {canManage ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={onCreate}>
            Create campaign
          </Button>
        </div>
      ) : null}
      <Panel>
        <div className="flex flex-wrap items-end gap-4">
          <form
            role="search"
            className="flex min-w-[200px] flex-1 flex-wrap items-end gap-2"
            onSubmit={(event: FormEvent) => {
              event.preventDefault();
              setSearch(draft.trim());
              setPage(1);
            }}
          >
            <Field label="Search campaigns" className="min-w-0 flex-1">
              <Input
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                }}
              />
            </Field>
            <Button type="submit">Search</Button>
          </form>
          <Field label="Status">
            <Select
              value={status}
              onChange={(event) => {
                setStatus(event.target.value);
                setPage(1);
              }}
            >
              <option value="">All</option>
              {(Object.keys(STATUS_LABELS) as CampaignStatus[]).map((key) => (
                <option key={key} value={key}>
                  {STATUS_LABELS[key]}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {state.kind === "loading" ? <LoadingBlock label="Loading campaigns" /> : null}
        <LoadProblem state={state} failedText="Campaigns could not be loaded" onRetry={reload} />
        {data !== null && data.campaigns.length === 0 ? (
          <div className="grid justify-items-center gap-2 py-4">
            <EmptyState
              message={hasFilters ? "No campaigns match these filters" : "No campaigns yet"}
            />
            {!hasFilters && canManage ? (
              <Button type="button" onClick={onCreate}>
                Create campaign
              </Button>
            ) : null}
          </div>
        ) : null}
        {data !== null && data.campaigns.length > 0 ? (
          <>
            <DataTable
              aria-label="Campaigns"
              rows={data.campaigns}
              rowKey={(row) => row.id}
              columns={columns}
            />
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="m-0 text-sm text-muted-foreground">{`${String(data.total)} campaigns`}</p>
              <div className="flex gap-2">
                {data.page > 1 ? (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setPage(data.page - 1);
                    }}
                  >
                    Previous page
                  </Button>
                ) : null}
                {data.page * data.pageSize < data.total ? (
                  <Button
                    type="button"
                    onClick={() => {
                      setPage(data.page + 1);
                    }}
                  >
                    Next page
                  </Button>
                ) : null}
              </div>
            </div>
          </>
        ) : null}
      </Panel>
    </div>
  );
}

function CampaignView({
  slug,
  id,
  onBack,
  onEdit,
}: {
  slug: string;
  id: string;
  onBack: () => void;
  onEdit: (detail: CampaignDetail) => void;
}) {
  const { access } = usePeopleAccess();
  const { writesOff, refused } = useWritesOff();
  const canManage = holds(access, "giving.manage") && !writesOff;
  const { state, reload } = useCall(`${BASE}/get`, { communitySlug: slug, id }, isCampaignDetail);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [refusal, setRefusal] = useState<string | null>(null);

  async function remove(): Promise<void> {
    if (writesOff) {
      return;
    }
    setBusy(true);
    const outcome = await call(`${BASE}/delete`, { communitySlug: slug, id }, isDeletedCampaign);
    setBusy(false);
    if (outcome.kind === "ok") {
      onBack();
      return;
    }
    const words = outcome.kind === "failed" ? refused(outcome) : null;
    if (words !== null) {
      // The dialog only asks to confirm, so it closes and the page says why.
      setConfirming(false);
      setRefusal(words);
      return;
    }
    const code = outcome.kind === "failed" ? outcome.error : null;
    setProblem(
      (code !== null ? CODE_TEXT[code] : undefined) ??
        failureText(outcome, "The campaign could not be deleted."),
    );
  }

  const detail = state.kind === "ok" ? state.data : null;
  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TITLE}</ScreenTitle>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" onClick={onBack}>
          Back to campaigns
        </Button>
        {detail !== null && canManage ? (
          <>
            <Button
              type="button"
              onClick={() => {
                onEdit(detail);
              }}
            >
              Edit campaign
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                setProblem(undefined);
                setRefusal(null);
                setConfirming(true);
              }}
            >
              Delete campaign
            </Button>
          </>
        ) : null}
      </div>
      {refusal === null ? null : <Alert variant="destructive">{refusal}</Alert>}
      {state.kind === "loading" ? <LoadingBlock label="Loading campaign" /> : null}
      <LoadProblem state={state} failedText="The campaign could not be loaded" onRetry={reload} />
      {detail !== null ? (
        <Panel title={detail.title}>
          <p className="m-0 text-sm text-foreground">{detail.description}</p>
          <dl className="m-0 grid gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">Status</dt>
              <dd className="m-0">{STATUS_LABELS[detail.status]}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Raised</dt>
              <dd className="m-0">
                {detail.goalCents === null
                  ? formatMoney(detail.raisedCents)
                  : `${formatMoney(detail.raisedCents)} of ${formatMoney(detail.goalCents)}`}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Donors</dt>
              <dd className="m-0">{String(detail.donors)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Gifts</dt>
              <dd className="m-0">{String(detail.donations)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Suggested amounts</dt>
              <dd className="m-0">
                {detail.presetAmountsCents.length === 0
                  ? "None"
                  : detail.presetAmountsCents.map(formatMoney).join(", ")}
              </dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Recurring gifts</dt>
              <dd className="m-0">{detail.allowRecurring ? "Allowed" : "Not allowed"}</dd>
            </div>
          </dl>
          {detail.splitTotals.length > 0 ? (
            <dl className="m-0 text-sm">
              <dt className="text-muted-foreground">Funds</dt>
              <dd className="m-0">
                <ul className="m-0 grid gap-1 pl-4">
                  {detail.splitTotals.map((split) => (
                    <li key={split.name}>{`${split.name}: ${formatMoney(split.cents)}`}</li>
                  ))}
                </ul>
              </dd>
            </dl>
          ) : null}
        </Panel>
      ) : null}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Delete campaign?"
        description="Gifts already made stay on record. The campaign stops taking gifts and leaves your website."
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={busy}
        {...(problem !== undefined ? { error: problem } : {})}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

interface SplitDraft {
  name: string;
  description: string;
}

function CampaignForm({
  slug,
  editing,
  onDone,
}: {
  slug: string;
  editing: CampaignDetail | null;
  onDone: (id: string | null) => void;
}) {
  const [title, setTitle] = useState(editing?.title ?? "");
  const [description, setDescription] = useState(editing?.description ?? "");
  const [isActive, setIsActive] = useState(editing?.isActive ?? true);
  const [goal, setGoal] = useState(
    editing?.goalCents == null ? "" : centsToInput(editing.goalCents),
  );
  const [startDate, setStartDate] = useState(editing?.startDate ?? "");
  const [endDate, setEndDate] = useState(editing?.endDate ?? "");
  const [presets, setPresets] = useState(
    (editing?.presetAmountsCents ?? [2500, 5000, 10000]).map((c) => String(c / 100)).join(", "),
  );
  const [allowRecurring, setAllowRecurring] = useState(editing?.allowRecurring ?? true);
  const [showGoal, setShowGoal] = useState(editing?.showGoal ?? false);
  const [showRaised, setShowRaised] = useState(editing?.showRaised ?? false);
  const [splits, setSplits] = useState<SplitDraft[]>(
    (editing?.splits ?? []).map((s) => ({ name: s.name, description: s.description ?? "" })),
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { writesOff, refused } = useWritesOff();

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (writesOff) {
      return;
    }
    const found: Record<string, string> = {};
    if (title.trim() === "") {
      found.title = "Enter a title.";
    }
    if (description.trim() === "") {
      found.description = "Enter a description.";
    }
    let goalCents: number | null = null;
    if (goal.trim() !== "") {
      goalCents = parseMoney(goal);
      if (goalCents === null || goalCents < 100) {
        found.goal = "Enter a goal of $1 or more, like 5000 or 5000.00.";
      }
    }
    const presetCents: number[] = [];
    for (const part of presets
      .split(",")
      .map((p) => p.trim())
      .filter((p) => p !== "")) {
      const cents = parseMoney(part);
      if (cents === null || cents < 100) {
        found.presets = "List amounts of $1 or more, separated by commas.";
        break;
      }
      presetCents.push(cents);
    }
    if (startDate !== "" && endDate !== "" && endDate < startDate) {
      found.endDate = "The end date cannot be before the start date.";
    }
    setErrors(found);
    if (Object.keys(found).length > 0) {
      return;
    }
    setBusy(true);
    setProblem(undefined);
    const fields = {
      title: title.trim(),
      description: description.trim(),
      status: isActive ? "active" : "inactive",
      goalCents,
      startDate: startDate === "" ? null : startDate,
      endDate: endDate === "" ? null : endDate,
      presetAmountsCents: presetCents,
      allowRecurring,
      showGoal,
      showRaised,
      splits: splits
        .filter((s) => s.name.trim() !== "")
        .map((s) => ({
          name: s.name.trim(),
          description: s.description.trim() === "" ? null : s.description.trim(),
        })),
    };
    const outcome =
      editing === null
        ? await call(`${BASE}/create`, { communitySlug: slug, ...fields }, isCampaignDetail)
        : await call(
            `${BASE}/update`,
            {
              communitySlug: slug,
              id: editing.id,
              expectedUpdatedAt: editing.updatedAt,
              ...fields,
            },
            isCampaignDetail,
          );
    setBusy(false);
    if (outcome.kind === "ok") {
      onDone(outcome.data.id);
      return;
    }
    const code = outcome.kind === "failed" ? outcome.error : null;
    setProblem(
      (outcome.kind === "failed" ? refused(outcome) : null) ??
        (code !== null ? CODE_TEXT[code] : undefined) ??
        failureText(outcome, "The campaign could not be saved. Check the details and try again."),
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle ref={headingRef}>{TITLE}</ScreenTitle>
      <Panel title={editing === null ? "Create campaign" : "Edit campaign"} level={2}>
        {problem !== undefined ? <Alert variant="destructive">{problem}</Alert> : null}
        <form className="grid max-w-2xl gap-4" onSubmit={(event) => void submit(event)} noValidate>
          <Field label="Title" {...(errors.title !== undefined ? { error: errors.title } : {})}>
            <Input
              value={title}
              maxLength={120}
              onChange={(event) => {
                setTitle(event.target.value);
              }}
            />
          </Field>
          <Field
            label="Description"
            {...(errors.description !== undefined ? { error: errors.description } : {})}
          >
            <Textarea
              value={description}
              onChange={(event) => {
                setDescription(event.target.value);
              }}
            />
          </Field>
          <Checkbox
            label="Active"
            checked={isActive}
            onChange={(event) => {
              setIsActive(event.target.checked);
            }}
          />
          <Field
            label="Goal (optional)"
            help="In dollars, like 5000."
            {...(errors.goal !== undefined ? { error: errors.goal } : {})}
          >
            <Input
              inputMode="decimal"
              value={goal}
              onChange={(event) => {
                setGoal(event.target.value);
              }}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Start date (optional)">
              <Input
                type="date"
                value={startDate}
                onChange={(event) => {
                  setStartDate(event.target.value);
                }}
              />
            </Field>
            <Field
              label="End date (optional)"
              {...(errors.endDate !== undefined ? { error: errors.endDate } : {})}
            >
              <Input
                type="date"
                value={endDate}
                onChange={(event) => {
                  setEndDate(event.target.value);
                }}
              />
            </Field>
          </div>
          <Field
            label="Suggested amounts"
            help="In dollars, separated by commas, like 25, 50, 100."
            {...(errors.presets !== undefined ? { error: errors.presets } : {})}
          >
            <Input
              value={presets}
              onChange={(event) => {
                setPresets(event.target.value);
              }}
            />
          </Field>
          <Checkbox
            label="Allow recurring gifts"
            checked={allowRecurring}
            onChange={(event) => {
              setAllowRecurring(event.target.checked);
            }}
          />
          <Checkbox
            label="Show the goal on your website"
            checked={showGoal}
            onChange={(event) => {
              setShowGoal(event.target.checked);
            }}
          />
          <Checkbox
            label="Show the amount raised on your website"
            checked={showRaised}
            onChange={(event) => {
              setShowRaised(event.target.checked);
            }}
          />
          <fieldset className="m-0 grid gap-3 border-0 p-0">
            <legend className="text-[15px] leading-[22px] font-semibold text-foreground">
              Funds (optional)
            </legend>
            {splits.map((split, index) => (
              <div key={index} className="grid gap-2 sm:grid-cols-2">
                <Field label={`Fund ${String(index + 1)} name`}>
                  <Input
                    value={split.name}
                    onChange={(event) => {
                      setSplits(
                        splits.map((s, i) =>
                          i === index ? { ...s, name: event.target.value } : s,
                        ),
                      );
                    }}
                  />
                </Field>
                <Field label={`Fund ${String(index + 1)} description`}>
                  <Input
                    value={split.description}
                    onChange={(event) => {
                      setSplits(
                        splits.map((s, i) =>
                          i === index ? { ...s, description: event.target.value } : s,
                        ),
                      );
                    }}
                  />
                </Field>
                <div>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setSplits(splits.filter((_, i) => i !== index));
                    }}
                  >
                    {`Remove fund ${String(index + 1)}`}
                  </Button>
                </div>
              </div>
            ))}
            {splits.length < 8 ? (
              <div>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    setSplits([...splits, { name: "", description: "" }]);
                  }}
                >
                  Add fund
                </Button>
              </div>
            ) : null}
          </fieldset>
          <div className="flex flex-wrap gap-2">
            {writesOff ? null : (
              <Button type="submit" disabled={busy}>
                {editing === null ? "Create campaign" : "Save campaign"}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                onDone(editing?.id ?? null);
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      </Panel>
    </div>
  );
}
