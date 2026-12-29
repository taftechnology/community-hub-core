import {
  Alert,
  Button,
  ConfirmDialog,
  EmptyState,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { type RefObject, useEffect, useRef, useState } from "react";

import {
  deletePlan,
  listPlans,
  type MembershipSettings,
  MESSAGES,
  type Plan,
  PLAN_LIMIT,
  PLAN_STATUS_LABELS,
  priceText,
  TYPE_LABELS,
} from "./membership-api";
import { GstSwitch } from "./membership-gst";
import { PlanFormDialog } from "./membership-plan-form";
import { useMembershipWrites } from "./membership-writes";
import { focusSoon, wrap } from "./record-documents";

// The Plans tab: a card for each plan.

const TEXT = {
  listFailed: "Couldn't load plans. Try again.",
  empty: "No plans yet",
  deleteFailed: "The plan could not be deleted. Try again.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | {
      readonly kind: "ready";
      readonly plans: readonly Plan[];
      readonly settings: MembershipSettings;
    };

const members = (count: number) =>
  count === 1 ? "1 active member" : `${String(count)} active members`;

export function PlansTab({
  slug,
  title,
}: {
  readonly slug: string;
  readonly title: RefObject<HTMLHeadingElement | null>;
}) {
  const writes = useMembershipWrites();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [form, setForm] = useState<{ plan: Plan | null } | null>(null);
  const [doomed, setDoomed] = useState<Plan | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const generation = useRef(0);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const reload = () => {
    setReloadKey((key) => key + 1);
  };
  const quiet = () => {
    setMessage("");
    setProblem(null);
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    const mine = ++generation.current;
    void (async () => {
      const outcome = await listPlans(slug, () => generation.current === mine);
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", plans: outcome.data.plans, settings: outcome.data.settings }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.listFailed,
            },
      );
    })();
    return () => {
      generation.current += 1;
    };
  }, [slug, reloadKey]);

  async function confirmDelete(plan: Plan) {
    if (inFlight.current) {
      return;
    }
    inFlight.current = true;
    setDeleting(true);
    setDeleteError(undefined);
    const outcome = await deletePlan(slug, plan.id, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setDeleting(false);
    const gone = outcome.kind === "failed" && outcome.status === 404;
    if (outcome.kind !== "ok" && !gone) {
      setDeleteError(writes.explain(outcome, TEXT.deleteFailed, { gone: MESSAGES.planGone }));
      return;
    }
    setDoomed(null);
    setMessage(gone ? "" : "Plan deleted.");
    setProblem(gone ? MESSAGES.planGone : null);
    reload();
    focusSoon(title);
  }

  const plans = load.kind === "ready" ? load.plans : [];

  return (
    <div className="flex flex-col gap-4">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <div>
        <Button
          type="button"
          disabled={writes.writesOff || load.kind !== "ready"}
          focusableWhenDisabled
          onClick={() => {
            quiet();
            if (plans.length >= PLAN_LIMIT) {
              setProblem(MESSAGES.planLimit);
              return;
            }
            setForm({ plan: null });
          }}
        >
          Add plan
        </Button>
      </div>
      {load.kind === "loading" ? (
        <div role="status" aria-live="polite">
          <span className="sr-only">Loading plans</span>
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
      {load.kind === "ready" ? (
        <GstSwitch slug={slug} settings={load.settings} onSaved={reload} />
      ) : null}
      {load.kind === "ready" && plans.length === 0 ? <EmptyState message={TEXT.empty} /> : null}
      {plans.length > 0 ? (
        <ul
          aria-label="Plans"
          className="m-0 grid list-none gap-4 p-0 md:grid-cols-2 xl:grid-cols-3"
        >
          {plans.map((plan) => (
            <li key={plan.id} className="min-w-0">
              <Panel title={plan.name} className="h-full">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="whitespace-nowrap text-2xl font-semibold text-foreground">
                    {priceText(plan.priceCents, plan.type)}
                  </span>
                  <StatusBadge tone={plan.status === "published" ? "success" : "neutral"}>
                    {PLAN_STATUS_LABELS[plan.status]}
                  </StatusBadge>
                </div>
                <p className="m-0 text-sm text-muted-foreground">
                  {`${TYPE_LABELS[plan.type]}${plan.partYearPrice ? ", part-year price" : ""}. ${members(plan.activeMembers)}`}
                </p>
                {plan.description === null ? null : (
                  <p className={`m-0 whitespace-pre-line text-sm text-foreground ${wrap}`}>
                    {plan.description}
                  </p>
                )}
                {plan.features.length === 0 ? null : (
                  <ul
                    aria-label={`Features of ${plan.name}`}
                    className={`m-0 list-disc space-y-1 pl-5 text-sm text-foreground ${wrap}`}
                  >
                    {plan.features.map((feature, index) => (
                      <li key={`${String(index)}-${feature}`}>{feature}</li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    aria-label={`Edit ${plan.name}`}
                    disabled={writes.writesOff}
                    focusableWhenDisabled
                    onClick={() => {
                      quiet();
                      setForm({ plan });
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    aria-label={`Delete ${plan.name}`}
                    disabled={writes.writesOff}
                    focusableWhenDisabled
                    onClick={() => {
                      quiet();
                      setDeleteError(undefined);
                      setDoomed(plan);
                    }}
                  >
                    Delete
                  </Button>
                </div>
              </Panel>
            </li>
          ))}
        </ul>
      ) : null}
      {form !== null ? (
        <PlanFormDialog
          slug={slug}
          plan={form.plan}
          gstIncluded={load.kind === "ready" && load.settings.pricesIncludeGst}
          onClose={() => {
            setForm(null);
          }}
          onSaved={() => {
            setMessage(form.plan === null ? "Plan added." : "Plan saved.");
            setForm(null);
            reload();
          }}
          onStale={reload}
        />
      ) : null}
      <ConfirmDialog
        open={doomed !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) {
            setDoomed(null);
          }
        }}
        title="Delete plan?"
        description={
          doomed === null
            ? ""
            : `Delete ${doomed.name}? Members who have it keep their terms and their price. Nobody can choose this plan again. This cannot be undone.`
        }
        confirmLabel="Delete"
        cancelLabel="Cancel"
        tone="danger"
        pending={deleting}
        {...(deleteError !== undefined ? { error: deleteError } : {})}
        onConfirm={() => {
          if (doomed !== null) {
            void confirmDelete(doomed);
          }
        }}
      />
    </div>
  );
}
