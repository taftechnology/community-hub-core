import * as React from "react";

import { Input } from "./input.js";
import { Skeleton } from "./skeleton.js";
import { cn } from "./lib/utils.js";

export interface SearchableListItem {
  id: string;
  label: string;
  hint?: string;
}

export interface SearchableListProps {
  label: string;
  items: SearchableListItem[];
  selected: string[];
  onChange: (selected: string[]) => void;
  /** Called 250 ms after typing stops. When given, the caller filters (server search). */
  onSearch?: (query: string) => void;
  max?: number;
  loading?: boolean;
  emptyText?: string;
  className?: string;
}

export const SEARCH_DEBOUNCE_MS = 250;

export function SearchableList({
  label,
  items,
  selected,
  onChange,
  onSearch,
  max,
  loading,
  emptyText = "No matches",
  className,
}: SearchableListProps) {
  const labelId = React.useId();
  const [query, setQuery] = React.useState("");
  const [activeId, setActiveId] = React.useState<string | null>(null);
  const inputRefs = React.useRef(new Map<string, HTMLInputElement>());

  const onSearchRef = React.useRef(onSearch);
  onSearchRef.current = onSearch;
  const firstRun = React.useRef(true);
  React.useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    const timer = setTimeout(() => onSearchRef.current?.(query), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query]);

  const visible = React.useMemo(() => {
    if (onSearch) {
      return items;
    }
    const needle = query.trim().toLowerCase();
    if (needle === "") {
      return items;
    }
    return items.filter(
      (item) =>
        item.label.toLowerCase().includes(needle) ||
        (item.hint?.toLowerCase().includes(needle) ?? false),
    );
  }, [items, onSearch, query]);

  const atMax = max !== undefined && selected.length >= max;
  const isDisabled = (id: string) => atMax && !selected.includes(id);
  const enabled = visible.filter((item) => !isDisabled(item.id));
  const tabStopId =
    enabled.find((item) => item.id === activeId)?.id ??
    enabled.find((item) => selected.includes(item.id))?.id ??
    enabled[0]?.id ??
    null;

  const toggle = (id: string) => {
    if (selected.includes(id)) {
      onChange(selected.filter((value) => value !== id));
    } else if (!isDisabled(id)) {
      onChange([...selected, id]);
    }
  };

  const focusItem = (id: string | undefined) => {
    if (id === undefined) {
      return;
    }
    setActiveId(id);
    inputRefs.current.get(id)?.focus();
  };

  const onItemKeyDown = (event: React.KeyboardEvent<HTMLInputElement>, id: string) => {
    const index = enabled.findIndex((item) => item.id === id);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusItem(enabled[Math.min(index + 1, enabled.length - 1)]?.id);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusItem(enabled[Math.max(index - 1, 0)]?.id);
        break;
      case "Home":
        event.preventDefault();
        focusItem(enabled[0]?.id);
        break;
      case "End":
        event.preventDefault();
        focusItem(enabled[enabled.length - 1]?.id);
        break;
      case " ":
        // Toggle here and swallow the key-up so the browser's own click does not toggle twice.
        event.preventDefault();
        toggle(id);
        break;
      default:
        break;
    }
  };

  const count = `${selected.length} selected`;

  return (
    <div
      data-slot="searchable-list"
      role="group"
      aria-labelledby={labelId}
      aria-busy={loading ? true : undefined}
      className={cn("grid min-w-0 gap-2", className)}
    >
      <span id={labelId} className="text-sm font-medium text-foreground">
        {label}
      </span>
      <Input
        type="search"
        aria-label={`Search ${label}`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      <p role="status" aria-live="polite" className="m-0 text-sm text-muted-foreground">
        {count}
      </p>
      {atMax ? <p className="m-0 text-sm text-muted-foreground">You can pick up to {max}</p> : null}
      {loading ? (
        <Skeleton lines={4} />
      ) : visible.length === 0 ? (
        <p className="m-0 px-1 py-2 text-sm text-muted-foreground">{emptyText}</p>
      ) : (
        <ul className="m-0 grid max-h-64 min-w-0 list-none gap-1 overflow-y-auto p-0">
          {visible.map((item) => {
            const checked = selected.includes(item.id);
            const disabled = isDisabled(item.id);
            return (
              <li key={item.id} className="min-w-0">
                <label
                  className={cn(
                    "flex min-w-0 items-center gap-2 rounded-md px-2 text-sm text-foreground cursor-pointer min-h-(--ch-size-control) touch:min-h-(--ch-size-touch) hover:bg-secondary-hover",
                    disabled && "cursor-not-allowed text-muted-foreground hover:bg-transparent",
                  )}
                >
                  <input
                    type="checkbox"
                    ref={(node) => {
                      if (node) {
                        inputRefs.current.set(item.id, node);
                      } else {
                        inputRefs.current.delete(item.id);
                      }
                    }}
                    checked={checked}
                    disabled={disabled}
                    tabIndex={item.id === tabStopId ? 0 : -1}
                    onChange={() => toggle(item.id)}
                    onFocus={() => setActiveId(item.id)}
                    onKeyDown={(event) => onItemKeyDown(event, item.id)}
                    onKeyUp={(event) => {
                      if (event.key === " ") {
                        event.preventDefault();
                      }
                    }}
                    className="size-[18px] shrink-0 accent-primary cursor-pointer rounded-xs outline-hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed"
                  />
                  <span className="grid min-w-0">
                    <span className="min-w-0 break-words font-medium">{item.label}</span>
                    {item.hint ? (
                      <span className="min-w-0 break-words text-muted-foreground">{item.hint}</span>
                    ) : null}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
