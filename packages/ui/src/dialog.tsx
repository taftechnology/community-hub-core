import type { ComponentProps, ReactNode } from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";

import { cn } from "./lib/utils.js";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog's name. Required: it is what a screen reader announces. */
  title: string;
  description?: string;
  /** The body: a form, a list, a message. It scrolls when it is taller than the screen. */
  children: ReactNode;
  /** The actions, right-aligned under the body. */
  footer?: ReactNode;
  /** Where focus goes on close. By default it returns to the element that opened the dialog. */
  finalFocus?: ComponentProps<typeof BaseDialog.Popup>["finalFocus"];
  className?: string;
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  finalFocus,
  className,
}: DialogProps) {
  return (
    <BaseDialog.Root open={open} onOpenChange={(next) => onOpenChange(next)} modal>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className="fixed inset-0 z-50 bg-scrim" />
        <BaseDialog.Popup
          data-slot="dialog"
          finalFocus={finalFocus ?? true}
          className={cn(
            "fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[92vw] max-w-xl -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-lg border border-border bg-card p-4 text-card-foreground shadow-overlay focus:outline-none",
            className,
          )}
        >
          <BaseDialog.Title className="m-0 text-base font-semibold leading-[22px] text-foreground break-words">
            {title}
          </BaseDialog.Title>
          {description ? (
            <BaseDialog.Description className="m-0 text-sm text-muted-foreground break-words">
              {description}
            </BaseDialog.Description>
          ) : null}
          <div
            data-slot="dialog-body"
            className="grid min-h-0 flex-1 content-start gap-4 overflow-y-auto p-1"
          >
            {children}
          </div>
          {footer ? (
            <div data-slot="dialog-footer" className="flex flex-wrap justify-end gap-2">
              {footer}
            </div>
          ) : null}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
