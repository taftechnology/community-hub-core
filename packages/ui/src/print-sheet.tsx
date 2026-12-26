import type * as React from "react";

import { cn } from "./lib/utils.js";

export interface PrintSheetProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * An A4-width container for a printable record. Print shows only the sheet when the app also imports
 * `@community-hub/ui/print-sheet.css`.
 */
export function PrintSheet({ children, className }: PrintSheetProps) {
  return (
    <div
      data-slot="print-sheet"
      className={cn(
        "mx-auto w-[210mm] max-w-full rounded-lg border border-border bg-card p-8 text-foreground shadow-xs",
        className,
      )}
    >
      {children}
    </div>
  );
}
