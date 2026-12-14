import * as React from "react";
import { X } from "lucide-react";

import { cn } from "./lib/utils.js";

export interface ChipsInputProps {
  id?: string;
  value: string[];
  onChange: (next: string[]) => void;
  label: string;
  placeholder?: string;
  maxItems?: number;
  maxLength?: number;
  invalid?: boolean;
  "aria-describedby"?: string;
  disabled?: boolean;
  removeLabel?: (chip: string) => string;
  className?: string;
}

function codePointLength(text: string): number {
  return Array.from(text).length;
}

/**
 * Controlled chip/tag text input. Enter or comma adds trimmed values; duplicates are ignored.
 */
export function ChipsInput({
  id,
  value,
  onChange,
  label,
  placeholder,
  maxItems,
  maxLength,
  invalid,
  "aria-describedby": ariaDescribedBy,
  disabled,
  removeLabel = (chip) => `Remove ${chip}`,
  className,
}: ChipsInputProps) {
  const generatedId = React.useId();
  const inputId = id ?? generatedId;
  const localErrorId = `${inputId}-error`;
  const [draft, setDraft] = React.useState("");
  const [localError, setLocalError] = React.useState<string | null>(null);

  const inputRef = React.useRef<HTMLInputElement>(null);
  const removeRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const pendingFocusIndex = React.useRef<number | null>(null);

  React.useEffect(() => {
    const target = pendingFocusIndex.current;
    if (target === null) {
      return;
    }
    pendingFocusIndex.current = null;
    if (value.length === 0) {
      inputRef.current?.focus();
      return;
    }
    const clamped = Math.min(target, value.length - 1);
    const button = removeRefs.current[clamped];
    if (button) {
      button.focus();
    } else {
      inputRef.current?.focus();
    }
  }, [value]);

  function addCandidates(rawItems: string[]): { remainingDraft: string; added: boolean } {
    if (disabled) {
      return { remainingDraft: draft, added: false };
    }

    const next = [...value];
    const seen = new Set(value.map((item) => item.trim().toLowerCase()));
    let error: string | null = null;
    let remaining = "";
    let changed = false;

    for (const raw of rawItems) {
      const trimmed = raw.trim();
      if (trimmed === "") {
        continue;
      }
      if (maxLength !== undefined && codePointLength(trimmed) > maxLength) {
        error = `Must be ${maxLength} characters or fewer.`;
        remaining = raw;
        break;
      }
      const key = trimmed.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      if (maxItems !== undefined && next.length >= maxItems) {
        error = `You can add up to ${maxItems} items.`;
        remaining = raw;
        break;
      }
      seen.add(key);
      next.push(trimmed);
      changed = true;
    }

    setLocalError(error);
    if (changed) {
      onChange(next);
    }
    return { remainingDraft: remaining, added: changed };
  }

  function handleCommitSingle(raw: string) {
    const { remainingDraft } = addCandidates([raw]);
    setDraft(remainingDraft);
  }

  function handleChange(event: React.ChangeEvent<HTMLInputElement>) {
    const text = event.target.value;
    if (!text.includes(",")) {
      setDraft(text);
      if (localError !== null) {
        setLocalError(null);
      }
      return;
    }
    const parts = text.split(",");
    const completed = parts.slice(0, -1);
    const tail = parts[parts.length - 1] ?? "";
    const { remainingDraft } = addCandidates(completed);
    setDraft(remainingDraft !== "" ? remainingDraft : tail);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      handleCommitSingle(draft);
    }
  }

  function handleRemove(index: number) {
    if (disabled) {
      return;
    }
    pendingFocusIndex.current = index;
    setLocalError(null);
    onChange(value.filter((_, itemIndex) => itemIndex !== index));
  }

  const isInvalid = Boolean(invalid || localError);
  const describedByParts = [
    ariaDescribedBy?.trim(),
    localError !== null ? localErrorId : undefined,
  ].filter(Boolean);
  const describedBy = describedByParts.length > 0 ? describedByParts.join(" ") : undefined;

  return (
    <div data-slot="chips-input" className={cn("grid gap-1.5 min-w-0", className)}>
      <label htmlFor={inputId} className="text-[15px] leading-[22px] font-semibold text-foreground">
        {label}
      </label>
      <div
        className={cn(
          "flex flex-wrap items-center gap-1.5 rounded-md border bg-card px-2.5 py-1.5 min-h-(--ch-size-touch) shadow-xs transition-[color,box-shadow] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-solid has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-ring",
          isInvalid ? "border-destructive" : "border-field-border hover:border-field-border-hover",
          disabled && "cursor-not-allowed bg-muted text-muted-foreground hover:border-field-border",
        )}
      >
        {value.length > 0 ? (
          <ul className="m-0 flex flex-wrap items-center gap-1.5 list-none p-0">
            {value.map((chip, index) => (
              <li key={`${chip}-${index}`}>
                <span className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-2 py-0.5 text-sm text-secondary-foreground">
                  <span>{chip}</span>
                  <button
                    ref={(node) => {
                      removeRefs.current[index] = node;
                    }}
                    type="button"
                    disabled={disabled}
                    aria-label={removeLabel(chip)}
                    onClick={() => handleRemove(index)}
                    className="inline-flex size-6 touch:size-(--ch-size-touch) items-center justify-center rounded-sm text-muted-foreground transition-colors outline-hidden hover:bg-secondary-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          value={draft}
          placeholder={placeholder}
          disabled={disabled}
          aria-invalid={isInvalid || undefined}
          aria-describedby={describedBy}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          className="flex-1 min-w-32 bg-transparent py-1 text-base text-foreground placeholder:text-subtle-foreground outline-hidden disabled:cursor-not-allowed disabled:text-muted-foreground"
        />
      </div>
      {localError !== null ? (
        <p
          id={localErrorId}
          role="status"
          aria-live="polite"
          data-slot="chips-input-error"
          className="m-0 text-sm leading-5 text-destructive-ink"
        >
          {localError}
        </p>
      ) : null}
    </div>
  );
}
