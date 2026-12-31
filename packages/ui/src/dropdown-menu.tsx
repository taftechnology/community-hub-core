import * as React from "react";
import { Menu } from "@base-ui/react/menu";

import { cn } from "./lib/utils.js";

export type DropdownMenuEntry =
  | {
      label: string;
      onSelect: () => void;
      disabled?: boolean;
      destructive?: boolean;
      separator?: undefined;
    }
  | { separator: true };

export interface DropdownMenuProps {
  /** The accessible name of the trigger button. Required. */
  triggerLabel: string;
  /** Visible trigger content (an icon or text). Defaults to the label. */
  trigger?: React.ReactNode;
  items: DropdownMenuEntry[];
  align?: "start" | "center" | "end";
  className?: string;
}

const TRIGGER_CLASSES =
  "inline-flex shrink-0 items-center justify-center rounded-md border border-transparent text-sm font-medium text-foreground hover:bg-secondary-hover transition-colors outline-hidden select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring h-(--ch-size-control) touch:h-(--ch-size-touch) min-w-(--ch-size-control) px-2";

// The popup is drawn inside the page's main landmark when its trigger is there. Anywhere else,
// a dialog for one, the library's own place is kept.
const POPUP_HOST = "main";

const ITEM_CLASSES =
  "h-(--ch-size-control) touch:min-h-(--ch-size-touch) px-3 flex items-center text-sm font-medium rounded-md cursor-pointer hover:bg-secondary-hover data-[highlighted]:bg-secondary-hover data-[disabled]:cursor-not-allowed data-[disabled]:text-muted-foreground focus:outline-none transition-colors select-none";

export function DropdownMenu({
  triggerLabel,
  trigger,
  items,
  align = "end",
  className,
}: DropdownMenuProps) {
  // Undefined, outside any of these, leaves the library's own place: the end of the body.
  const [host, setHost] = React.useState<HTMLElement>();
  const findHost = React.useCallback((element: HTMLElement | null) => {
    setHost(element?.closest<HTMLElement>(POPUP_HOST) ?? undefined);
  }, []);

  return (
    <Menu.Root>
      <Menu.Trigger
        ref={findHost}
        data-slot="dropdown-menu-trigger"
        aria-label={triggerLabel}
        className={cn(TRIGGER_CLASSES, className)}
      >
        {trigger ?? triggerLabel}
      </Menu.Trigger>
      {/* "contents": the wrapper takes no space, so it adds no gap to a flex or grid host. */}
      <Menu.Portal container={host} className="contents">
        <Menu.Positioner align={align} sideOffset={6} className="z-50">
          <Menu.Popup
            data-slot="dropdown-menu"
            className="min-w-44 bg-card border border-border shadow-overlay rounded-lg p-1 text-foreground focus:outline-none"
          >
            {items.map((entry, index) =>
              entry.separator ? (
                <Menu.Separator key={`separator-${index}`} className="h-px bg-border my-1" />
              ) : (
                <Menu.Item
                  key={`${entry.label}-${index}`}
                  disabled={entry.disabled}
                  onClick={entry.onSelect}
                  data-destructive={entry.destructive ? "true" : undefined}
                  className={cn(
                    ITEM_CLASSES,
                    entry.destructive ? "text-destructive-ink" : "text-foreground",
                  )}
                >
                  {entry.label}
                </Menu.Item>
              ),
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
