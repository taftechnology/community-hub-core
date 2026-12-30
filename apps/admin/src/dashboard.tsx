import { Button, buttonVariants, Skeleton, StatCard, TONE_CLASSES } from "@community-hub/ui";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { useBillingStatus } from "./billing-status";
import { useCommunity } from "./community";
import {
  fetchBulletinsRecent,
  fetchEnquiriesRecent,
  fetchEventsRecent,
  fetchMonthCount,
  fetchNoticesRecent,
  fetchWeekTotals,
  formatDollars,
  weekComparison,
} from "./dashboard-api";
import { quickActions, type QuickAction } from "./dashboard-actions";
import {
  FOCUS_RING,
  NewEnquiriesPanel,
  RecentBulletinsPanel,
  RecentEventsPanel,
  RecentNoticesPanel,
} from "./dashboard-panels";
import type { IsCurrent, Outcome } from "./events-api";
import { labels } from "./labels";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { isSupportSession } from "./support-session";
import { useWritesOff } from "./writes-off";

// The community's name as the switcher shows it, once there is one.
function welcome(name: string): string {
  return name === "" ? "Welcome back." : `Welcome back. Here's what's happening at ${name}.`;
}

export const CHOOSE_A_PLAN = "Choose a plan to start using Community Hub";
export const PLAN_NOT_SET_UP = "Your plan isn't set up yet. Contact Community Hub support.";
export const ASK_AN_OWNER = "Your organisation has no plan yet. Ask an organisation owner.";
export const BILLING_NOT_CHECKED = "We couldn't check your billing. Refresh to try again.";
export const NOTHING_TO_SHOW =
  "There is nothing to show here yet. Ask your administrator if you need access to more.";

// One read for the Dashboard. The answer is kept with the request that asked for it, so an answer
// for another community, or for an earlier Refresh or Try again, is never shown. A late answer that
// is not the current request's is dropped whole by its generation: only the newest request may
// store one.
function useRoute<T>(
  slug: string,
  version: number,
  wanted: boolean,
  refreshes: number,
  fetcher: (communitySlug: string, isCurrent: IsCurrent) => Promise<Outcome<T>>,
): { outcome: Outcome<T> | undefined; retry: () => void } {
  const [retries, setRetries] = useState(0);
  const [answer, setAnswer] = useState<{ key: string; outcome: Outcome<T> } | null>(null);
  const generation = useRef(0);
  const key = `${slug}|${version}|${refreshes}|${retries}`;

  useEffect(() => {
    const mine = ++generation.current;
    if (!wanted) {
      return;
    }
    const isCurrent: IsCurrent = () => generation.current === mine;
    void fetcher(slug, isCurrent).then((outcome) => {
      if (!isCurrent() || outcome.kind === "stale") {
        return;
      }
      setAnswer({ key, outcome });
    });
  }, [key, slug, wanted, fetcher]);

  // Unmounting ends every request still open.
  useEffect(() => {
    return () => {
      generation.current += 1;
    };
  }, []);

  const outcome = answer !== null && answer.key === key ? answer.outcome : undefined;
  return { outcome, retry: () => setRetries((count) => count + 1) };
}

// A card whose read failed: the same group as a stat card, with its label, the words and Try again.
function FailedCard({ label, onRetry }: { label: string; onRetry: () => void }) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex flex-col gap-2 bg-card border border-border rounded-lg p-4"
    >
      <span className="text-sm font-medium text-muted-foreground">{label}</span>
      <p role="alert" className="text-sm text-foreground">
        Could not load
      </p>
      <div>
        <Button type="button" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}

// One stat card, in the same place whether it is loading or ready, so the card keeps its node
// across a Refresh. Loading is announced in words, as the events screen does it.
function StatSlot({
  label,
  value,
  hint,
  loading,
}: {
  label: string;
  value: number | string;
  hint?: ReactNode;
  loading: boolean;
}) {
  return (
    <>
      <StatCard
        label={label}
        value={value}
        loading={loading}
        {...(hint === undefined ? {} : { hint })}
      />
      {loading ? <span className="sr-only">Loading {label.toLowerCase()}</span> : null}
    </>
  );
}

// "1 starts this month", and "N start this month" for every other number, zero included.
function startsThisMonth(count: number): string {
  return `${count} ${count === 1 ? "starts" : "start"} this month`;
}

function ActiveEventsCard({
  outcome,
  retry,
}: {
  outcome: Outcome<{ activeCount: number; startingThisMonth: number }> | undefined;
  retry: () => void;
}) {
  const label = "Active events";
  if (outcome === undefined) {
    return <StatSlot label={label} value={0} loading />;
  }
  if (outcome.kind !== "ok") {
    return <FailedCard label={label} onRetry={retry} />;
  }
  return (
    <StatSlot
      label={label}
      value={outcome.data.activeCount}
      hint={startsThisMonth(outcome.data.startingThisMonth)}
      loading={false}
    />
  );
}

function DonationsCard({
  outcome,
  retry,
}: {
  outcome: Outcome<{ thisWeekCents: number; lastWeekCents: number }> | undefined;
  retry: () => void;
}) {
  const label = "Donations this week";
  if (outcome === undefined) {
    return <StatSlot label={label} value={0} loading />;
  }
  if (outcome.kind !== "ok") {
    return <FailedCard label={label} onRetry={retry} />;
  }
  const { thisWeekCents, lastWeekCents } = outcome.data;
  const hint = weekComparison(thisWeekCents, lastWeekCents);
  return (
    <StatSlot
      label={label}
      value={formatDollars(thisWeekCents)}
      {...(hint === undefined ? {} : { hint })}
      loading={false}
    />
  );
}

function MessagesCard({
  outcome,
  retry,
}: {
  outcome: Outcome<{ count: number }> | undefined;
  retry: () => void;
}) {
  const label = "Messages this month";
  if (outcome !== undefined && outcome.kind !== "ok") {
    return <FailedCard label={label} onRetry={retry} />;
  }
  return (
    <StatSlot
      label={label}
      value={outcome?.data.count ?? 0}
      loading={outcome === undefined}
      hint={
        <Link
          to="/communication/broadcasts"
          className={`font-medium text-primary-ink underline-offset-4 hover:underline ${FOCUS_RING}`}
        >
          Open Broadcast Messages
        </Link>
      }
    />
  );
}

function QuickActionsList({ actions }: { actions: readonly QuickAction[] }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="mb-8">
      <h2 id={headingId} className="mb-3 text-lg font-semibold text-foreground">
        Quick Actions
      </h2>
      <ul aria-labelledby={headingId} className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {actions.map((action) => {
          const Icon = action.icon;
          const descriptionId = `${headingId}-${action.id}`;
          return (
            <li
              key={action.id}
              className="flex items-start gap-3 bg-card border border-border rounded-lg p-4"
            >
              <span
                aria-hidden="true"
                className={`inline-flex size-10 shrink-0 items-center justify-center rounded-md border ${TONE_CLASSES[action.tone]}`}
              >
                <Icon aria-hidden="true" className="size-5" />
              </span>
              <div className="grid min-w-0 gap-1">
                <Link
                  to={action.to}
                  state={action.state}
                  aria-describedby={descriptionId}
                  className={`font-medium text-primary-ink underline-offset-4 hover:underline ${FOCUS_RING}`}
                >
                  {action.label}
                </Link>
                <span id={descriptionId} className="text-sm text-muted-foreground">
                  {action.description}
                </span>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function LoadingDashboard() {
  return (
    <div className="max-w-2xl">
      <Skeleton />
      <span className="sr-only">Loading the dashboard</span>
    </div>
  );
}

// What an organisation with no plan sees in place of the cards. Billing says who is looking and how
// the client pays; while it is being read nothing is claimed, and if it cannot be read the panel
// says that. An admin session can never read it, and is not an owner.
function NoPlanPanel() {
  const { status, readiness } = useBillingStatus();
  const textId = useId();
  if (readiness === "loading") {
    return <LoadingDashboard />;
  }
  if (readiness === "unavailable" && !isSupportSession()) {
    return (
      <div className="max-w-2xl rounded-lg border border-border bg-card p-4">
        <p className="text-foreground">{BILLING_NOT_CHECKED}</p>
      </div>
    );
  }
  const manages = status?.canManage === true;
  const byCard = manages && status.state !== "invoiced";
  return (
    <div className="flex max-w-2xl flex-col items-start gap-3 rounded-lg border border-border bg-card p-4">
      <p id={textId} className="text-foreground">
        {byCard ? CHOOSE_A_PLAN : manages ? PLAN_NOT_SET_UP : ASK_AN_OWNER}
      </p>
      {byCard ? (
        <Link to="/settings/general" aria-describedby={textId} className={buttonVariants()}>
          Choose a plan
        </Link>
      ) : null}
    </div>
  );
}

export function DashboardPage(): ReactNode {
  const dashboard = labels[0];
  if (dashboard === undefined) {
    throw new Error("missing dashboard label");
  }
  const { slug, version, label } = useCommunity();
  const { access, loaded } = usePeopleAccess();
  const billing = useBillingStatus();
  // Also true once a write here was refused as suspended, before the permissions say so.
  const { writesOff } = useWritesOff();
  const [refreshes, setRefreshes] = useState(0);
  const inSupportSession = isSupportSession();
  // Nothing is asked until a community is chosen and its permissions have arrived for it.
  const ready = slug !== "" && loaded !== false;
  const noPlan = ready && access.hasPlan === false;

  const eventsWanted =
    ready &&
    access.entitlements["module.engagement"] &&
    access.permissions["events.manage"] === true;
  const donationsWanted =
    ready &&
    !inSupportSession &&
    access.entitlements["module.giving"] === true &&
    access.permissions["giving.view"] === true;
  const enquiriesWanted =
    ready &&
    !inSupportSession &&
    access.entitlements["module.forms"] === true &&
    access.permissions["enquiries.view"] === true;
  const messagesWanted =
    ready &&
    !inSupportSession &&
    access.entitlements["communications.email"] === true &&
    access.permissions["broadcasts.send"] === true;
  const bulletinsWanted =
    ready &&
    access.entitlements["module.engagement"] &&
    access.permissions["bulletins.manage"] === true;
  const noticesWanted =
    ready &&
    access.entitlements["module.engagement"] &&
    (access.permissions["notices.manage"] === true ||
      access.permissions["notices.approve"] === true);

  // Recent Events and Active events are one read, so one request and one Try again serve both.
  const events = useRoute(slug, version, eventsWanted, refreshes, fetchEventsRecent);
  const week = useRoute(slug, version, donationsWanted, refreshes, fetchWeekTotals);
  const enquiries = useRoute(slug, version, enquiriesWanted, refreshes, fetchEnquiriesRecent);
  const messages = useRoute(slug, version, messagesWanted, refreshes, fetchMonthCount);
  const bulletins = useRoute(slug, version, bulletinsWanted, refreshes, fetchBulletinsRecent);
  const notices = useRoute(slug, version, noticesWanted, refreshes, fetchNoticesRecent);
  // Read once per render: the panels show relative times from this instant.
  const now = new Date();

  const actions =
    ready && !noPlan
      ? quickActions(
          writesOff ? { ...access, suspended: true } : access,
          { readiness: billing.readiness, state: billing.status?.state },
          inSupportSession,
        )
      : [];
  const hasPanel = eventsWanted || enquiriesWanted || bulletinsWanted || noticesWanted;
  const hasCard = eventsWanted || donationsWanted || messagesWanted || hasPanel;

  return (
    <>
      <ScreenTitle>{dashboard}</ScreenTitle>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <p className="text-foreground">{welcome(label)}</p>
        <Button
          type="button"
          onClick={() => {
            setRefreshes((count) => count + 1);
            // The panel for no plan is all billing: there is nothing else to read again.
            if (noPlan) {
              void billing.refresh();
            }
          }}
        >
          Refresh
        </Button>
      </div>
      {ready ? null : <LoadingDashboard />}
      {noPlan ? <NoPlanPanel /> : null}
      {hasCard ? (
        <div className="mb-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {eventsWanted ? <ActiveEventsCard outcome={events.outcome} retry={events.retry} /> : null}
          {donationsWanted ? <DonationsCard outcome={week.outcome} retry={week.retry} /> : null}
          {messagesWanted ? (
            <MessagesCard outcome={messages.outcome} retry={messages.retry} />
          ) : null}
        </div>
      ) : null}
      {actions.length > 0 ? <QuickActionsList actions={actions} /> : null}
      {hasPanel ? (
        <div className="grid gap-4 xl:grid-cols-2">
          {eventsWanted ? <RecentEventsPanel answer={events.outcome} retry={events.retry} /> : null}
          {enquiriesWanted ? (
            <NewEnquiriesPanel answer={enquiries.outcome} retry={enquiries.retry} now={now} />
          ) : null}
          {bulletinsWanted ? (
            <RecentBulletinsPanel answer={bulletins.outcome} retry={bulletins.retry} />
          ) : null}
          {noticesWanted ? (
            <RecentNoticesPanel answer={notices.outcome} retry={notices.retry} now={now} />
          ) : null}
        </div>
      ) : null}
      {ready && !noPlan && !hasCard && actions.length === 0 ? <p>{NOTHING_TO_SHOW}</p> : null}
    </>
  );
}
