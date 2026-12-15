import * as React from "react";
import { ArrowDown, ArrowUp } from "lucide-react";

import { cn } from "./lib/utils.js";

export interface SortableListItem {
  id: string;
  label: string;
  /** Shown beside the item's name. */
  content?: React.ReactNode;
}

export interface SortableListProps {
  /** The accessible name of the list. */
  label: string;
  items: SortableListItem[];
  /** Called with the ids in their new order. The caller owns the order. */
  onReorder: (ids: string[]) => void;
  className?: string;
}

const MOVE_BUTTON_CLASSES =
  "inline-flex size-(--ch-size-control-sm) touch:size-(--ch-size-touch) shrink-0 items-center justify-center rounded-md border border-control-border bg-card text-foreground hover:bg-muted outline-hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:border-border [&_svg]:size-4";

type Direction = "up" | "down";

/**
 * A reorderable list with a keyboard and screen-reader alternative to drag: every item has
 * Move up and Move down buttons. There is no drag.
 */
export function SortableList({ label, items, onReorder, className }: SortableListProps) {
  const [announcement, setAnnouncement] = React.useState("");
  const buttons = React.useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = React.useRef<{ id: string; direction: Direction } | null>(null);

  // After the caller applies the new order, put focus back on the moved item's button. When that
  // button is now disabled (the item reached an end), focus its other button instead.
  React.useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (pending === null) {
      return;
    }
    pendingFocus.current = null;
    const same = buttons.current.get(`${pending.id}:${pending.direction}`);
    const other = buttons.current.get(
      `${pending.id}:${pending.direction === "up" ? "down" : "up"}`,
    );
    (same && !same.disabled ? same : other)?.focus();
  }, [items]);

  const move = (index: number, direction: Direction) => {
    const target = direction === "up" ? index - 1 : index + 1;
    const item = items[index];
    if (item === undefined || target < 0 || target >= items.length) {
      return;
    }
    const ids = items.map((entry) => entry.id);
    ids.splice(index, 1);
    ids.splice(target, 0, item.id);
    pendingFocus.current = { id: item.id, direction };
    setAnnouncement(`${item.label} moved to position ${target + 1} of ${items.length}`);
    onReorder(ids);
  };

  return (
    <div data-slot="sortable-list" className={cn("grid gap-2", className)}>
      <ul aria-label={label} className="m-0 grid list-none gap-2 p-0">
        {items.map((item, index) => (
          <li
            key={item.id}
            className="flex items-center gap-2 rounded-lg border border-border bg-card p-2 text-foreground"
          >
            <span className="min-w-0 flex-1 text-sm font-medium">
              {item.label}
              {item.content ? (
                <span className="ml-2 font-normal text-muted-foreground">{item.content}</span>
              ) : null}
            </span>
            <button
              type="button"
              ref={(node) => {
                if (node) {
                  buttons.current.set(`${item.id}:up`, node);
                } else {
                  buttons.current.delete(`${item.id}:up`);
                }
              }}
              aria-label={`Move up, ${item.label}`}
              disabled={index === 0}
              onClick={() => move(index, "up")}
              className={MOVE_BUTTON_CLASSES}
            >
              <ArrowUp aria-hidden="true" />
            </button>
            <button
              type="button"
              ref={(node) => {
                if (node) {
                  buttons.current.set(`${item.id}:down`, node);
                } else {
                  buttons.current.delete(`${item.id}:down`);
                }
              }}
              aria-label={`Move down, ${item.label}`}
              disabled={index === items.length - 1}
              onClick={() => move(index, "down")}
              className={MOVE_BUTTON_CLASSES}
            >
              <ArrowDown aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
