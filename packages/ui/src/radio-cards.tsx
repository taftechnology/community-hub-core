import * as React from "react";

import { cn } from "./lib/utils.js";

export interface RadioCardOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface RadioCardsProps {
  legend: string;
  name: string;
  value: string;
  onChange: (value: string) => void;
  options: RadioCardOption[];
  disabled?: boolean;
  invalid?: boolean;
  className?: string;
}

/**
 * A fieldset of selectable cards backed by native radio inputs.
 */
export function RadioCards({
  legend,
  name,
  value,
  onChange,
  options,
  disabled,
  invalid,
  className,
}: RadioCardsProps) {
  const baseId = React.useId();
  const inputRefs = React.useRef<Array<HTMLInputElement | null>>([]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>, currentIndex: number) {
    const enabledIndices: number[] = [];
    for (let i = 0; i < options.length; i += 1) {
      const option = options[i];
      if (option && !disabled && !option.disabled) {
        enabledIndices.push(i);
      }
    }
    if (enabledIndices.length === 0) {
      return;
    }

    const pos = enabledIndices.indexOf(currentIndex);
    if (pos === -1) {
      return;
    }

    let nextIndex: number | undefined;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        nextIndex = enabledIndices[(pos + 1) % enabledIndices.length];
        break;
      case "ArrowLeft":
      case "ArrowUp":
        nextIndex = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length];
        break;
      case "Home":
        nextIndex = enabledIndices[0];
        break;
      case "End":
        nextIndex = enabledIndices[enabledIndices.length - 1];
        break;
      default:
        return;
    }

    if (nextIndex === undefined) {
      return;
    }
    const nextOption = options[nextIndex];
    if (!nextOption) {
      return;
    }
    event.preventDefault();
    inputRefs.current[nextIndex]?.focus();
    onChange(nextOption.value);
  }

  return (
    <fieldset
      data-slot="radio-cards"
      disabled={disabled}
      aria-invalid={invalid || undefined}
      className={cn("m-0 min-w-0 border-0 p-0 grid gap-2", className)}
    >
      <legend className="mb-1 text-[15px] font-semibold leading-[22px] text-foreground">
        {legend}
      </legend>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fit,minmax(12rem,1fr))]">
        {options.map((option, index) => {
          const inputId = `${baseId}-${index}`;
          const labelId = `${inputId}-label`;
          const descId = option.description ? `${inputId}-desc` : undefined;
          const isChecked = option.value === value;
          const isDisabled = Boolean(disabled || option.disabled);

          return (
            <label
              key={option.value}
              htmlFor={inputId}
              data-slot="radio-card"
              data-state={isChecked ? "checked" : "unchecked"}
              className={cn(
                "flex items-start gap-2.5 rounded-lg border p-3 min-h-(--ch-size-touch) transition-colors select-none cursor-pointer has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-solid has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
                isChecked
                  ? "border-primary bg-tint"
                  : "border-control-border bg-card hover:border-control-border-hover hover:bg-muted",
                invalid && !isChecked && "border-destructive",
                isDisabled &&
                  "cursor-not-allowed border-border bg-muted text-muted-foreground hover:border-border hover:bg-muted",
              )}
            >
              <input
                ref={(node) => {
                  inputRefs.current[index] = node;
                }}
                id={inputId}
                type="radio"
                name={name}
                value={option.value}
                checked={isChecked}
                disabled={isDisabled}
                aria-labelledby={labelId}
                aria-describedby={descId}
                onChange={() => {
                  if (!isDisabled) {
                    onChange(option.value);
                  }
                }}
                onKeyDown={(event) => handleKeyDown(event, index)}
                className="mt-0.5 size-[18px] shrink-0 accent-primary cursor-pointer outline-hidden disabled:cursor-not-allowed"
              />
              <span className="grid min-w-0 gap-0.5">
                <span id={labelId} className="text-sm font-semibold leading-5 text-foreground">
                  {option.label}
                </span>
                {option.description ? (
                  <span id={descId} className="text-sm leading-5 text-muted-foreground">
                    {option.description}
                  </span>
                ) : null}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
