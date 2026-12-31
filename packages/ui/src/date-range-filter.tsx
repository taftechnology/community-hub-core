import { Popover } from "@base-ui/react/popover";
import { CalendarDays } from "lucide-react";
import * as React from "react";

import { Button } from "./button.js";
import { Field } from "./field.js";
import { Input } from "./input.js";
import { cn } from "./lib/utils.js";

/** Dates as `YYYY-MM-DD`, or an empty string for no limit. Both ends are inclusive. */
export interface DateRange {
  from: string;
  to: string;
}

export interface DateRangeFilterProps {
  /** The accessible name of the filter. */
  label: string;
  /** The applied range. */
  value: DateRange;
  onApply: (range: DateRange) => void;
  className?: string;
}

const TRIGGER_CLASSES =
  "inline-flex shrink-0 items-center gap-2 rounded-md border border-control-border bg-card px-3 text-sm font-medium text-foreground hover:border-control-border-hover hover:bg-muted outline-hidden select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring h-(--ch-size-control) touch:h-(--ch-size-touch)";

function summary(value: DateRange): string {
  if (value.from && value.to) {
    return `${value.from} to ${value.to}`;
  }
  if (value.from) {
    return `From ${value.from}`;
  }
  if (value.to) {
    return `Until ${value.to}`;
  }
  return "Any date";
}

export function DateRangeFilter({ label, value, onApply, className }: DateRangeFilterProps) {
  const [open, setOpen] = React.useState(false);
  const [draft, setDraft] = React.useState<DateRange>(value);
  const [error, setError] = React.useState<string | undefined>();

  // A new applied range from the parent replaces what was typed.
  React.useEffect(() => {
    setDraft({ from: value.from, to: value.to });
    setError(undefined);
  }, [value.from, value.to]);

  const apply = () => {
    if (draft.from && draft.to && draft.to < draft.from) {
      setError("To date must be on or after the From date");
      return;
    }
    setError(undefined);
    onApply(draft);
    setOpen(false);
  };

  const clear = () => {
    const empty = { from: "", to: "" };
    setDraft(empty);
    setError(undefined);
    onApply(empty);
    setOpen(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        data-slot="date-range-filter-trigger"
        className={cn(TRIGGER_CLASSES, className)}
      >
        <CalendarDays aria-hidden="true" className="size-4" />
        <span>{label}</span>
        <span className="text-muted-foreground">{summary(value)}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="start" sideOffset={6} className="z-50">
          <Popover.Popup
            data-slot="date-range-filter"
            aria-label={label}
            className="grid w-72 gap-3 rounded-lg border border-border bg-card p-3 text-foreground shadow-overlay focus:outline-none"
          >
            <Field label="From">
              <Input
                type="date"
                value={draft.from}
                onChange={(event) => setDraft({ ...draft, from: event.target.value })}
              />
            </Field>
            <Field label="To" announceError={false} {...(error ? { error } : {})}>
              <Input
                type="date"
                value={draft.to}
                onChange={(event) => setDraft({ ...draft, to: event.target.value })}
              />
            </Field>
            {error ? (
              <span role="alert" className="sr-only">
                {error}
              </span>
            ) : null}
            <div className="flex justify-between gap-2">
              <Button type="button" variant="ghost" onClick={clear}>
                Clear
              </Button>
              <div className="flex gap-2">
                <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                  Cancel
                </Button>
                <Button type="button" onClick={apply}>
                  Apply
                </Button>
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
