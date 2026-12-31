import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

import { cn } from "./lib/utils";
import { Logo } from "./logo";

export interface SidebarItem {
  id: string;
  label: string;
  href?: string;
  children?: SidebarItem[];
  heading?: "People" | "Outreach" | "Money" | "Communities" | "Support" | "Access";
  /**
   * An optional icon, shown before the label. A row without `href` renders it here; for a row with
   * `href`, `renderLink` renders `item.icon` before `item.label`, since it owns the link's content.
   */
  icon?: ReactNode;
}

export interface AppSidebarProps {
  items: SidebarItem[];
  footer: SidebarItem[];
  activeId?: string;
  siteTitle: string;
  switcher?: ReactNode;
  communityName?: string;
  renderLink: (
    item: SidebarItem,
    props: { className: string; "aria-current"?: "page" | undefined },
  ) => ReactNode;
  className?: string;
  /** Accessible name of the navigation. Defaults to "Admin". */
  label?: string;
  /** Show group headings whatever the row count. Defaults to the 8-row rule. */
  showGroupHeadings?: boolean;
  /** Show group headings in sentence case instead of small capitals. Defaults to false. */
  sentenceCaseHeadings?: boolean;
  /** Let the site title wrap to two lines instead of being cut off. Defaults to false. */
  wrapSiteTitle?: boolean;
}

function countRows(items: SidebarItem[]): number {
  let count = 0;
  for (const item of items) {
    count += 1;
    if (item.children) {
      count += countRows(item.children);
    }
  }
  return count;
}

export function AppSidebar({
  items,
  footer,
  activeId,
  siteTitle,
  switcher,
  communityName,
  renderLink,
  className,
  label = "Admin",
  showGroupHeadings = false,
  sentenceCaseHeadings = false,
  wrapSiteTitle = false,
}: AppSidebarProps) {
  const middleRowCount = countRows(items);
  const showHeadings = showGroupHeadings || middleRowCount >= 8;

  // Every group starts open. Only the closed ones are kept, so a group that appears later is open.
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [lastActiveId, setLastActiveId] = useState(activeId);
  // Going to a page inside a closed group opens it, so the current page is always shown on arrival.
  if (activeId !== lastActiveId) {
    setLastActiveId(activeId);
    const parent = [...items, ...footer].find((item) =>
      item.children?.some((child) => child.id === activeId),
    );
    if (parent !== undefined && closed.has(parent.id)) {
      setOpen(parent.id, true);
    }
  }

  function setOpen(id: string, open: boolean) {
    setClosed((before) => {
      const next = new Set(before);
      if (open) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function renderRow(item: SidebarItem, isChild = false) {
    const isActive = activeId === item.id;
    const rowClass = cn(
      "min-h-(--ch-size-nav-item) touch:min-h-(--ch-size-touch) rounded-md flex items-center gap-2.5 px-2.5 text-sm font-medium w-full text-left transition-colors outline-hidden focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-sidebar-ring select-none",
      // The outline sits inside a child row: its group clips what falls outside while it moves.
      isChild && "pl-9 font-normal text-sidebar-muted focus-visible:-outline-offset-2",
      isActive
        ? "bg-sidebar-selected text-sidebar-selected-foreground font-semibold"
        : "text-sidebar-foreground hover:bg-sidebar-hover",
    );

    if (item.href) {
      return renderLink(item, {
        className: rowClass,
        ...(isActive ? { "aria-current": "page" as const } : {}),
      });
    }

    if (item.children && item.children.length > 0) {
      const open = !closed.has(item.id);
      return (
        <button
          type="button"
          data-slot="nav-label"
          className={cn(rowClass, "cursor-pointer")}
          aria-expanded={open}
          onClick={() => setOpen(item.id, !open)}
        >
          {item.icon}
          <span>{item.label}</span>
          <ChevronDown
            className={cn(
              "ml-auto size-4 shrink-0 text-sidebar-muted transition-transform duration-200 ease-out motion-reduce:transition-none",
              !open && "-rotate-90",
            )}
            aria-hidden="true"
          />
        </button>
      );
    }

    return (
      <span
        data-slot="nav-label"
        className={rowClass}
        {...(isActive ? { "aria-current": "page" as const } : {})}
      >
        {item.icon}
        <span>{item.label}</span>
      </span>
    );
  }

  function renderChildren(item: SidebarItem) {
    if (!item.children || item.children.length === 0) {
      return null;
    }
    // A row with its own link has no button to open it, so its children always show.
    const open = item.href !== undefined || !closed.has(item.id);
    return (
      <div
        // Closed rows cannot be reached with the keyboard or a screen reader.
        inert={!open}
        className={cn(
          "grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
          open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
        )}
      >
        <div className="min-h-0 overflow-hidden flex flex-col gap-px">
          {item.children.map((child) => (
            <div key={child.id} className="flex flex-col gap-px">
              {renderRow(child, true)}
            </div>
          ))}
        </div>
      </div>
    );
  }

  let previousHeading: string | undefined = undefined;

  return (
    <nav
      aria-label={label}
      className={cn(
        "bg-sidebar text-sidebar-foreground w-(--ch-size-sidebar) h-full flex flex-col min-h-0 border-r border-sidebar-border",
        className,
      )}
    >
      <div
        className={cn(
          "flex items-center gap-2 px-3 border-b border-sidebar-border shrink-0 font-bold text-base",
          wrapSiteTitle ? "min-h-(--ch-size-top-bar) py-2" : "h-(--ch-size-top-bar)",
        )}
      >
        <Logo variant="outline-white" />
        <span className={wrapSiteTitle ? "line-clamp-2 leading-5" : "truncate"}>{siteTitle}</span>
      </div>

      {switcher && (
        <div data-slot="switcher" className="p-2 border-b border-sidebar-border shrink-0">
          {switcher}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-px">
        {items.map((item) => {
          let headingElement: ReactNode = null;
          if (showHeadings && item.heading && item.heading !== previousHeading) {
            headingElement = (
              <div
                key={`heading-${item.heading}`}
                role="presentation"
                data-slot="nav-heading"
                className={cn(
                  "text-sidebar-heading px-2.5 pt-3 pb-1 text-xs font-semibold select-none",
                  !sentenceCaseHeadings && "uppercase tracking-wider",
                )}
              >
                {item.heading}
              </div>
            );
            previousHeading = item.heading;
          }

          return (
            <div key={item.id} className="flex flex-col gap-px">
              {headingElement}
              {renderRow(item, false)}
              {renderChildren(item)}
            </div>
          );
        })}
      </div>

      {footer.length > 0 && (
        <div className="p-2 border-t border-sidebar-border shrink-0 flex flex-col gap-px">
          {footer.map((item) => (
            <div key={item.id} className="flex flex-col gap-px">
              {renderRow(item, false)}
              {renderChildren(item)}
            </div>
          ))}
        </div>
      )}

      {communityName && (
        <p
          data-slot="community-name"
          className="px-4 py-3 border-t border-sidebar-border shrink-0 text-sm text-sidebar-muted break-words"
        >
          <span className="sr-only">Current community:</span> {communityName}
        </p>
      )}
    </nav>
  );
}
