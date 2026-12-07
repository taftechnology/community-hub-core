import * as React from "react";
import { Combobox as BaseCombobox } from "@base-ui/react/combobox";
import { Check, ChevronDown } from "lucide-react";

import { cn } from "./lib/utils.js";

export interface ComboboxOption {
  value: string;
  label: string;
  hint?: string;
}

export interface ComboboxProps {
  label: string;
  options: ComboboxOption[];
  /** The chosen option's value. With `allowCustom` it is the typed text. */
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  /** Accept free text that matches no option (for suggestions such as categories). */
  allowCustom?: boolean;
  className?: string;
}

function matches(option: ComboboxOption, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  return (
    option.label.toLowerCase().includes(needle) ||
    (option.hint?.toLowerCase().includes(needle) ?? false)
  );
}

export function Combobox({
  label,
  options,
  value,
  onChange,
  placeholder,
  emptyText = "No matches",
  disabled,
  allowCustom,
  className,
}: ComboboxProps) {
  const id = React.useId();
  const selected = options.find((option) => option.value === value) ?? null;
  const shown = selected?.label ?? (allowCustom ? value : "");

  const [inputValue, setInputValue] = React.useState(shown);
  // Only text the person typed filters the list; opening with a choice made shows every option.
  const [query, setQuery] = React.useState("");

  React.useEffect(() => {
    setInputValue(shown);
    setQuery("");
  }, [shown]);

  const filtered = React.useMemo(
    () => options.filter((option) => matches(option, query)),
    [options, query],
  );

  return (
    <div data-slot="combobox" className={cn("grid gap-1.5", className)}>
      <label htmlFor={id} className="text-sm font-medium text-foreground">
        {label}
      </label>
      <BaseCombobox.Root
        items={options}
        filteredItems={filtered}
        value={selected}
        disabled={disabled}
        inputValue={inputValue}
        onValueChange={(next) => {
          if (next) {
            onChange(next.value);
          }
        }}
        onInputValueChange={(text, details) => {
          if (details.reason === "input-change") {
            setInputValue(text);
            setQuery(text);
            if (allowCustom) {
              onChange(text);
            }
          } else if (details.reason === "item-press" || details.reason === "list-navigation") {
            setInputValue(text);
            setQuery("");
          }
        }}
      >
        <span className="relative block">
          <BaseCombobox.Input
            id={id}
            aria-label={label}
            placeholder={placeholder}
            className="flex h-(--ch-size-control) touch:h-(--ch-size-touch) w-full min-w-0 rounded-md border border-field-border hover:border-field-border-hover bg-card px-3 py-1 pr-8 text-base text-foreground placeholder:text-subtle-foreground shadow-xs transition-[color,box-shadow] outline-hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
          />
          <ChevronDown
            aria-hidden="true"
            className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground"
          />
        </span>
        <BaseCombobox.Portal>
          <BaseCombobox.Positioner sideOffset={6} className="z-50 outline-none">
            <BaseCombobox.Popup className="w-(--anchor-width) max-w-(--available-width) bg-card border border-border shadow-overlay rounded-lg p-1 text-foreground">
              <BaseCombobox.Empty className="px-3 py-2 text-sm text-muted-foreground empty:hidden">
                {emptyText}
              </BaseCombobox.Empty>
              <BaseCombobox.List className="max-h-64 overflow-y-auto outline-none">
                {(option: ComboboxOption) => (
                  <BaseCombobox.Item
                    key={option.value}
                    value={option}
                    className="grid grid-cols-[1rem_1fr] items-center gap-2 min-h-(--ch-size-control) touch:min-h-(--ch-size-touch) px-3 py-1 text-sm rounded-md cursor-pointer select-none data-[highlighted]:bg-secondary-hover outline-none"
                  >
                    <BaseCombobox.ItemIndicator className="col-start-1">
                      <Check className="size-4" aria-hidden="true" />
                    </BaseCombobox.ItemIndicator>
                    <span className="col-start-2 grid">
                      <span className="font-medium">{option.label}</span>
                      {option.hint ? (
                        <span className="text-muted-foreground">{option.hint}</span>
                      ) : null}
                    </span>
                  </BaseCombobox.Item>
                )}
              </BaseCombobox.List>
            </BaseCombobox.Popup>
          </BaseCombobox.Positioner>
        </BaseCombobox.Portal>
      </BaseCombobox.Root>
    </div>
  );
}
