import type { ReactNode } from "react";

import { EmptyState } from "./empty-state.js";
import { Skeleton } from "./skeleton.js";
import { cn } from "./lib/utils.js";

export interface ActivityEntry {
  id: string;
  type: string;
  action: string;
  title: ReactNode;
  occurredAt: Date | string;
  who: string;
}

export interface ActivityFeedProps {
  title?: string;
  entries: ActivityEntry[];
  loading?: boolean;
  emptyText?: string;
  className?: string;
}

const DATE_FORMAT = new Intl.DateTimeFormat("en-AU", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

const TIME_FORMAT = new Intl.DateTimeFormat("en-AU", {
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** "5 Jan 2026, 9:15 am" */
export function formatActivityTime(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const time = TIME_FORMAT.format(date).replace(/\s/g, " ").toLowerCase();
  return `${DATE_FORMAT.format(date)}, ${time}`;
}

export function ActivityFeed({
  title = "Activity Logs",
  entries,
  loading,
  emptyText = "No activity yet",
  className,
}: ActivityFeedProps) {
  const count = `${entries.length} ${entries.length === 1 ? "entry" : "entries"}`;

  return (
    <section
      data-slot="activity-feed"
      aria-label={title}
      aria-busy={loading ? true : undefined}
      className={cn("bg-card border border-border rounded-lg min-w-0", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-border">
        <h3 className="font-semibold text-foreground text-base leading-[22px]">{title}</h3>
        {loading ? null : (
          <span data-slot="activity-feed-count" className="text-sm text-muted-foreground">
            {count}
          </span>
        )}
      </div>
      <div className="p-4">
        {loading ? (
          <Skeleton lines={4} />
        ) : entries.length === 0 ? (
          <EmptyState message={emptyText} />
        ) : (
          <ol className="m-0 grid list-none gap-3 p-0">
            {entries.map((entry) => (
              <li
                key={entry.id}
                data-slot="activity-feed-entry"
                className="grid gap-1 border-b border-border pb-3 last:border-b-0 last:pb-0"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-slot="activity-feed-type"
                    className="inline-flex items-center rounded-full border border-border bg-muted px-2 text-[13px] leading-[20px] font-semibold text-muted-foreground"
                  >
                    {entry.type}
                  </span>
                  <span className="text-sm font-medium text-foreground">{entry.action}</span>
                </div>
                <p className="m-0 text-sm text-foreground">{entry.title}</p>
                <p className="m-0 text-sm text-muted-foreground">
                  {formatActivityTime(entry.occurredAt)}. By: {entry.who}
                </p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </section>
  );
}
