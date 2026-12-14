import { Tabs as BaseTabs } from "@base-ui/react/tabs";

import { cn } from "./lib/utils.js";

export interface TabsProps {
  /** The accessible name of the tab list. Required. */
  label: string;
  items: { value: string; label: string }[];
  value: string;
  onValueChange: (value: string) => void;
  /** `segmented` is a pill group on a muted track, for tabs in a card header. */
  variant?: "underline" | "segmented";
  className?: string;
}

const TAB_CLASSES =
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap border-b-2 border-transparent px-3 text-sm font-medium text-muted-foreground cursor-pointer outline-hidden select-none transition-colors h-(--ch-size-control) touch:h-(--ch-size-touch) hover:text-foreground data-[active]:border-primary data-[active]:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring";

const SEGMENTED_TAB_CLASSES =
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-md border border-transparent px-3 text-sm font-medium text-muted-foreground cursor-pointer outline-hidden select-none transition-colors h-8 touch:h-(--ch-size-touch) hover:text-foreground data-[active]:border-border data-[active]:bg-card data-[active]:text-foreground data-[active]:shadow-xs focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * A row of tabs. The caller renders the content for the chosen value, so the
 * tabs carry no panels.
 */
export function Tabs({
  label,
  items,
  value,
  onValueChange,
  variant = "underline",
  className,
}: TabsProps) {
  const segmented = variant === "segmented";
  return (
    <BaseTabs.Root
      data-slot="tabs"
      className="min-w-0 max-w-full"
      value={value}
      onValueChange={(next) => onValueChange(String(next))}
    >
      <BaseTabs.List
        aria-label={label}
        className={cn(
          "flex gap-1 overflow-x-auto",
          segmented ? "rounded-lg bg-muted p-1" : "border-b border-border",
          className,
        )}
      >
        {items.map((item) => (
          <BaseTabs.Tab
            key={item.value}
            value={item.value}
            className={segmented ? SEGMENTED_TAB_CLASSES : TAB_CLASSES}
          >
            {item.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
    </BaseTabs.Root>
  );
}
