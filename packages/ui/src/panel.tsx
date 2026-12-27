import type * as React from "react";

import { cn } from "./lib/utils.js";

export interface PanelProps {
  title?: string;
  /** A short line under the title, in the panel head. */
  description?: string;
  /** No padding or gap in the body, for a table or list that runs edge to edge. */
  flush?: boolean;
  level?: 2 | 3 | 4 | 5;
  headingRef?: React.Ref<HTMLHeadingElement>;
  headingTabIndex?: number;
  actions?: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  children?: React.ReactNode;
}

function Panel({
  title,
  description,
  flush,
  level = 2,
  headingRef,
  headingTabIndex,
  actions,
  footer,
  className,
  children,
}: PanelProps) {
  const hasHead = Boolean(title || description || actions);
  const hasFoot = Boolean(footer);
  const HeadingTag = `h${level}` as "h2" | "h3" | "h4" | "h5";

  return (
    <section
      data-slot="panel"
      className={cn("bg-card border border-border rounded-lg min-w-0", className)}
    >
      {hasHead && (
        <div
          data-slot="panel-head"
          className="flex flex-wrap gap-2 justify-between items-center px-4 py-3 border-b border-border"
        >
          {(title || description) && (
            <div className="min-w-0">
              {title && (
                <HeadingTag
                  ref={headingRef}
                  tabIndex={headingTabIndex}
                  className="break-words font-semibold text-foreground text-base leading-[22px]"
                >
                  {title}
                </HeadingTag>
              )}
              {description && (
                <p
                  data-slot="panel-description"
                  className="m-0 break-words text-[13px] leading-[18px] text-muted-foreground"
                >
                  {description}
                </p>
              )}
            </div>
          )}
          {actions && (
            <div
              data-slot="panel-actions"
              className="flex min-w-0 w-full flex-wrap items-center gap-2 sm:ml-auto sm:w-auto"
            >
              {actions}
            </div>
          )}
        </div>
      )}
      <div data-slot="panel-body" className={cn("grid", flush ? "gap-0 p-0" : "gap-4 p-4")}>
        {children}
      </div>
      {hasFoot && (
        <div
          data-slot="panel-foot"
          className="px-4 py-3 border-t border-border flex flex-wrap gap-2 justify-end"
        >
          {footer}
        </div>
      )}
    </section>
  );
}

export { Panel };
