import type * as React from "react";

import { Skeleton } from "./skeleton.js";
import { cn } from "./lib/utils.js";
import { TONE_CLASSES, type ToneKey } from "./tone.js";

export interface StatCardProps {
  label: string;
  value: number | string;
  hint?: React.ReactNode;
  /** Colours the small icon tile only, never the card. */
  tone?: ToneKey;
  icon?: React.ReactNode;
  loading?: boolean;
  className?: string;
}

export function StatCard({ label, value, hint, tone, icon, loading, className }: StatCardProps) {
  const shown = typeof value === "number" ? value.toLocaleString("en-AU") : value;

  return (
    <div
      data-slot="stat-card"
      data-state={loading ? "loading" : "ready"}
      role="group"
      aria-label={label}
      aria-busy={loading ? true : undefined}
      className={cn(
        "flex items-start gap-3 bg-card border border-border rounded-lg p-4",
        className,
      )}
    >
      {icon ? (
        <span
          data-slot="stat-card-icon"
          data-tone={tone ?? "neutral"}
          aria-hidden="true"
          className={cn(
            "inline-flex size-10 shrink-0 items-center justify-center rounded-md border",
            tone ? TONE_CLASSES[tone] : "bg-muted text-muted-foreground border-border",
          )}
        >
          {icon}
        </span>
      ) : null}
      <div className="grid min-w-0 flex-1 gap-1">
        <span className="text-sm font-medium text-muted-foreground">{label}</span>
        {loading ? (
          <Skeleton lines={1} />
        ) : (
          <span data-slot="stat-card-value" className="text-2xl font-semibold text-foreground">
            {shown}
          </span>
        )}
        {hint && !loading ? <span className="text-sm text-muted-foreground">{hint}</span> : null}
      </div>
    </div>
  );
}
