import { Check, ChevronRight } from "lucide-react";

import { cn } from "./lib/utils.js";

export interface StepperStep {
  id: string;
  label: string;
  reachable?: boolean;
}

export interface StepperProps {
  steps: StepperStep[];
  current: string;
  onStepClick?: (id: string) => void;
  "aria-label": string;
  className?: string;
}

/**
 * Multi-step progress list. Reachable steps render as buttons; others render as plain text.
 */
export function Stepper({
  steps,
  current,
  onStepClick,
  "aria-label": ariaLabel,
  className,
}: StepperProps) {
  const currentIndex = steps.findIndex((step) => step.id === current);

  return (
    <ol
      data-slot="stepper"
      aria-label={ariaLabel}
      className={cn("m-0 flex flex-wrap items-center gap-2 list-none p-0", className)}
    >
      {steps.map((step, index) => {
        const stepNumber = index + 1;
        const isCurrent = step.id === current;
        const isCompleted = currentIndex !== -1 && index < currentIndex;
        const state = isCurrent ? "current" : isCompleted ? "completed" : "upcoming";
        const srLabel = isCompleted
          ? `Step ${stepNumber} of ${steps.length}: ${step.label}, completed`
          : `Step ${stepNumber} of ${steps.length}: ${step.label}`;

        const content = (
          <>
            <span aria-hidden="true" className="inline-flex items-center gap-2">
              <span
                className={cn(
                  "inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold",
                  isCurrent && "border-primary bg-primary text-primary-foreground",
                  isCompleted && "border-tint-border bg-tint text-primary-ink",
                  !isCurrent && !isCompleted && "border-border bg-muted text-muted-foreground",
                )}
              >
                {stepNumber}
              </span>
              <span
                className={cn(
                  "text-sm font-medium",
                  isCurrent && "font-semibold text-foreground",
                  isCompleted && "text-primary-ink",
                  !isCurrent && !isCompleted && "text-muted-foreground",
                )}
              >
                {step.label}
              </span>
              {isCompleted ? (
                <Check className="size-3.5 shrink-0 text-primary-ink" aria-hidden="true" />
              ) : null}
            </span>
            <span className="sr-only">{srLabel}</span>
          </>
        );

        const baseClasses = cn(
          "inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 min-h-(--ch-size-touch)",
          isCurrent ? "border-primary bg-card" : "border-transparent",
        );

        return (
          <li
            key={step.id}
            data-slot="stepper-item"
            data-state={state}
            aria-current={isCurrent ? "step" : undefined}
            className="inline-flex items-center gap-2"
          >
            {step.reachable === true ? (
              <button
                type="button"
                onClick={() => onStepClick?.(step.id)}
                className={cn(
                  baseClasses,
                  "cursor-pointer bg-transparent transition-colors outline-hidden hover:bg-secondary-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring",
                )}
              >
                {content}
              </button>
            ) : (
              <span className={baseClasses}>{content}</span>
            )}
            {index < steps.length - 1 ? (
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
