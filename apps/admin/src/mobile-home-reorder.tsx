import { ArrowDown, ArrowUp } from "lucide-react";
import { useLayoutEffect, useRef, type ReactNode } from "react";

const MOVE_BUTTON =
  "inline-flex size-(--ch-size-control-sm) touch:size-(--ch-size-touch) shrink-0 items-center justify-center rounded-md border border-control-border bg-card text-foreground hover:bg-muted outline-hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:border-border [&_svg]:size-4";

type Direction = "up" | "down";

/**
 * Up and Down buttons for a list the person reorders without dragging. After a move, focus goes
 * back to the moved entry's same button, or to its other one when it has reached an end.
 */
export function useMoveButtons<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  labelOf: (item: T) => string,
  onMove: (index: number, by: -1 | 1) => void,
): (index: number) => ReactNode {
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const pending = useRef<{ id: string; direction: Direction } | null>(null);

  useLayoutEffect(() => {
    const target = pending.current;
    if (target === null) {
      return;
    }
    pending.current = null;
    const same = buttons.current.get(`${target.id}:${target.direction}`);
    const other = buttons.current.get(`${target.id}:${target.direction === "up" ? "down" : "up"}`);
    (same && !same.disabled ? same : other)?.focus();
  }, [items]);

  return (index) => {
    const item = items[index];
    if (item === undefined) {
      return null;
    }
    const id = idOf(item);
    const label = labelOf(item);
    const button = (direction: Direction) => {
      const up = direction === "up";
      return (
        <button
          type="button"
          ref={(node) => {
            if (node) {
              buttons.current.set(`${id}:${direction}`, node);
            } else {
              buttons.current.delete(`${id}:${direction}`);
            }
          }}
          aria-label={`Move ${label} ${direction}`}
          disabled={up ? index === 0 : index === items.length - 1}
          onClick={() => {
            pending.current = { id, direction };
            onMove(index, up ? -1 : 1);
          }}
          className={MOVE_BUTTON}
        >
          {up ? <ArrowUp aria-hidden="true" /> : <ArrowDown aria-hidden="true" />}
        </button>
      );
    };
    return (
      <span className="inline-flex gap-1">
        {button("up")}
        {button("down")}
      </span>
    );
  };
}
