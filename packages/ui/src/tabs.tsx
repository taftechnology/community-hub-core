import { Tabs as BaseTabs } from "@base-ui/react/tabs";

import { cn } from "./lib/utils.js";

export interface TabsProps {
  /** The accessible name of the tab list. Required. */
  label: string;
  items: { value: string; label: string }[];
  value: string;
  onValueChange: (value: string) => void;
  className?: string;
}

const TAB_CLASSES =
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap border-b-2 border-transparent px-3 text-sm font-medium text-muted-foreground cursor-pointer outline-hidden select-none transition-colors h-(--ch-size-control) touch:h-(--ch-size-touch) hover:text-foreground data-[active]:border-primary data-[active]:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring";

/**
 * A row of tabs. The caller renders the content for the chosen value, so the
 * tabs carry no panels.
 */
export function Tabs({ label, items, value, onValueChange, className }: TabsProps) {
  return (
    <BaseTabs.Root
      data-slot="tabs"
      value={value}
      onValueChange={(next) => onValueChange(String(next))}
    >
      <BaseTabs.List
        aria-label={label}
        className={cn("flex gap-1 overflow-x-auto border-b border-border", className)}
      >
        {items.map((item) => (
          <BaseTabs.Tab key={item.value} value={item.value} className={TAB_CLASSES}>
            {item.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
    </BaseTabs.Root>
  );
}
