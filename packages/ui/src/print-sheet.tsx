import type * as React from "react";

import { cn } from "./lib/utils.js";

export interface PrintSheetProps {
  children: React.ReactNode;
  className?: string;
}

// Print shows only the sheet: everything else, the shell included, is hidden, and the page is A4.
const PRINT_CSS = `@page { size: A4; margin: 15mm; }
@media print {
  body * { visibility: hidden; }
  [data-slot="print-sheet"], [data-slot="print-sheet"] * { visibility: visible; }
  [data-slot="print-sheet"] { position: absolute; inset: 0 auto auto 0; width: 100%; margin: 0; padding: 0; border: 0; box-shadow: none; }
}`;

/** An A4-width container for a printable record. */
export function PrintSheet({ children, className }: PrintSheetProps) {
  return (
    <>
      <style data-print-sheet="">{PRINT_CSS}</style>
      <div
        data-slot="print-sheet"
        className={cn(
          "mx-auto w-[210mm] max-w-full rounded-lg border border-border bg-card p-8 text-foreground shadow-xs",
          className,
        )}
      >
        {children}
      </div>
    </>
  );
}
