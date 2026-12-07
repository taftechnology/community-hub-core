import * as React from "react";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Check } from "lucide-react";

import { cn } from "./lib/utils.js";
import { TONE_CLASSES, TONE_KEYS, TONE_NAMES, type ToneKey } from "./tone.js";

export interface ColourFieldProps {
  label: string;
  value: ToneKey | null;
  onChange: (value: ToneKey) => void;
  disabled?: boolean;
  className?: string;
}

/** The keys this field offers, in token order. */
const OFFERED_KEYS: readonly ToneKey[] = TONE_KEYS;

export function ColourField({ label, value, onChange, disabled, className }: ColourFieldProps) {
  const labelId = React.useId();

  return (
    <div data-slot="colour-field" className={cn("grid gap-2", className)}>
      <span id={labelId} className="text-sm font-medium text-foreground">
        {label}
      </span>
      <RadioGroup
        aria-labelledby={labelId}
        value={value ?? ""}
        disabled={disabled}
        onValueChange={(next) => onChange(next as ToneKey)}
        className="flex flex-wrap gap-2"
      >
        {OFFERED_KEYS.map((key) => (
          <label
            key={key}
            data-tone={key}
            className={cn(
              "inline-flex items-center gap-2 rounded-md border px-2 text-sm font-medium cursor-pointer select-none h-(--ch-size-control) touch:h-(--ch-size-touch) has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:border-dashed has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
              TONE_CLASSES[key],
            )}
          >
            <Radio.Root
              value={key}
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm border border-current bg-transparent p-0 outline-hidden"
            >
              <Radio.Indicator className="inline-flex items-center justify-center data-[unchecked]:hidden">
                <Check className="size-3.5" aria-hidden="true" />
              </Radio.Indicator>
            </Radio.Root>
            <span>{TONE_NAMES[key]}</span>
          </label>
        ))}
      </RadioGroup>
    </div>
  );
}
