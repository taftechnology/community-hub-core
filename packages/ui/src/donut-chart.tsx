import { cn } from "./lib/utils.js";
import type { ToneKey } from "./tone.js";

export interface DonutChartItem {
  label: string;
  value: number;
  tone: ToneKey;
}

export interface DonutChartProps {
  items: DonutChartItem[];
  title: string;
  emptyLabel: string;
  size?: number;
  className?: string;
}

const TONE_STROKE_CLASSES: Record<ToneKey, string> = {
  blue: "stroke-tone-blue-ink",
  green: "stroke-tone-green-ink",
  orange: "stroke-tone-orange-ink",
  violet: "stroke-tone-violet-ink",
  pink: "stroke-tone-pink-ink",
  fuchsia: "stroke-tone-fuchsia-ink",
  teal: "stroke-tone-teal-ink",
  amber: "stroke-tone-amber-ink",
  rose: "stroke-tone-rose-ink",
  cyan: "stroke-tone-cyan-ink",
};

const TONE_SWATCH_CLASSES: Record<ToneKey, string> = {
  blue: "bg-tone-blue-ink",
  green: "bg-tone-green-ink",
  orange: "bg-tone-orange-ink",
  violet: "bg-tone-violet-ink",
  pink: "bg-tone-pink-ink",
  fuchsia: "bg-tone-fuchsia-ink",
  teal: "bg-tone-teal-ink",
  amber: "bg-tone-amber-ink",
  rose: "bg-tone-rose-ink",
  cyan: "bg-tone-cyan-ink",
};

function safeCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * SVG ring breakdown with a visible text legend and accessible text alternative.
 */
export function DonutChart({ items, title, emptyLabel, size = 160, className }: DonutChartProps) {
  const total = items.reduce((sum, item) => sum + safeCount(item.value), 0);
  const strokeWidth = Math.max(12, Math.round(size * 0.14));
  const center = size / 2;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;

  const summary =
    total > 0
      ? items
          .map((item) => `${item.label} ${safeCount(item.value).toLocaleString("en-AU")}`)
          .join(", ")
      : emptyLabel;

  let offset = 0;

  return (
    <figure data-slot="donut-chart" className={cn("m-0 grid gap-3", className)}>
      <figcaption
        data-slot="donut-chart-title"
        className="text-base font-semibold leading-[22px] text-foreground"
      >
        {title}
      </figcaption>
      <div className="flex flex-wrap items-center gap-6">
        <svg
          role="img"
          aria-label={summary}
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="shrink-0"
        >
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            className="stroke-muted"
          />
          {total > 0
            ? items.map((item, index) => {
                const count = safeCount(item.value);
                if (count <= 0) {
                  return null;
                }
                const length = (count / total) * circumference;
                const dashArray = `${length} ${Math.max(0, circumference - length)}`;
                const dashOffset = -offset;
                offset += length;
                return (
                  <circle
                    key={`${item.label}-${index}`}
                    data-slot="donut-chart-segment"
                    data-tone={item.tone}
                    cx={center}
                    cy={center}
                    r={radius}
                    fill="none"
                    strokeWidth={strokeWidth}
                    strokeDasharray={dashArray}
                    strokeDashoffset={dashOffset}
                    transform={`rotate(-90 ${center} ${center})`}
                    className={TONE_STROKE_CLASSES[item.tone]}
                  />
                );
              })
            : null}
        </svg>
        {total > 0 ? (
          <ul
            data-slot="donut-chart-legend"
            className="m-0 grid min-w-44 flex-1 gap-2 list-none p-0"
          >
            {items.map((item, index) => (
              <li
                key={`${item.label}-${index}`}
                className="flex items-center justify-between gap-3 text-sm"
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <span
                    data-slot="donut-chart-swatch"
                    data-tone={item.tone}
                    aria-hidden="true"
                    className={cn("size-3 shrink-0 rounded-full", TONE_SWATCH_CLASSES[item.tone])}
                  />
                  <span className="text-foreground">{item.label}</span>
                </span>
                <span className="font-semibold tabular-nums text-foreground">
                  {safeCount(item.value).toLocaleString("en-AU")}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p data-slot="donut-chart-empty" className="m-0 text-sm text-muted-foreground">
            {emptyLabel}
          </p>
        )}
      </div>
    </figure>
  );
}
