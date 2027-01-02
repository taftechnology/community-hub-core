import type * as React from "react";
import { createPortal } from "react-dom";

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

/**
 * A printable document of many records, one to a page, each child starting a new one. It is put
 * straight under the body and not shown on screen. Printing while it is there gives it and nothing
 * else of the app, and long records run on to further pages. Needs the same stylesheet.
 */
export function PrintPages({ children }: { children: React.ReactNode }) {
  return createPortal(<div data-slot="print-pages">{children}</div>, document.body);
}
