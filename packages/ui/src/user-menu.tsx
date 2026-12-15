import { isValidElement, useRef, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import { Check, User } from "lucide-react";

import { cn } from "./lib/utils";

export interface UserMenuLinkItem {
  href: string;
  label: string;
}

export interface UserMenuProps {
  signedIn: boolean;
  onSignOut: () => void;
  signInHref: string;
  renderLink?: (item: UserMenuLinkItem, props: { className: string }) => ReactNode;
  header?: ReactNode;
  items?: readonly UserMenuLinkItem[];
  extraItems?: ReactNode;
  // The text of the last item. Sign out unless the screen says otherwise (an admin session offers
  // End session).
  signOutLabel?: string;
  className?: string;
}

export interface UserMenuCheckboxItemProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  children: ReactNode;
  className?: string;
}

const SECONDARY_BUTTON_CLASSES =
  "inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent text-sm font-medium transition-colors outline-hidden select-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring bg-secondary text-secondary-foreground hover:bg-secondary-hover h-(--ch-size-control) touch:h-(--ch-size-touch) px-3";

const MENU_LINK_ITEM_CLASSES =
  "h-(--ch-size-control) touch:min-h-(--ch-size-touch) px-3 flex items-center text-foreground text-sm font-medium rounded-md cursor-pointer hover:bg-secondary-hover data-[highlighted]:bg-secondary-hover focus:outline-none transition-colors select-none no-underline";

export function UserMenuCheckboxItem({
  checked,
  onCheckedChange,
  children,
  className,
}: UserMenuCheckboxItemProps) {
  return (
    <Menu.CheckboxItem
      checked={checked}
      onCheckedChange={(nextChecked) => onCheckedChange(nextChecked)}
      className={cn(
        "h-(--ch-size-control) touch:min-h-(--ch-size-touch) px-3 flex items-center justify-between text-foreground text-sm font-medium rounded-md cursor-pointer hover:bg-secondary-hover data-[highlighted]:bg-secondary-hover focus:outline-none transition-colors select-none",
        className,
      )}
    >
      <span>{children}</span>
      <Menu.CheckboxItemIndicator className="inline-flex items-center justify-center">
        <Check className="size-4 shrink-0" aria-hidden="true" />
      </Menu.CheckboxItemIndicator>
    </Menu.CheckboxItem>
  );
}

export function UserMenu({
  signedIn,
  onSignOut,
  signInHref,
  renderLink,
  header,
  items,
  extraItems,
  signOutLabel = "Sign out",
  className,
}: UserMenuProps) {
  const skipReturnFocusRef = useRef(false);

  if (!signedIn) {
    const linkProps = {
      className: cn(SECONDARY_BUTTON_CLASSES, className),
    };
    if (renderLink) {
      return renderLink({ href: signInHref, label: "Sign in" }, linkProps);
    }
    return (
      <a href={signInHref} {...linkProps}>
        Sign in
      </a>
    );
  }

  const hasHeader = header !== undefined && header !== null;
  const hasLinks = items !== undefined && items.length > 0;
  const hasItemsAboveSignOut = hasLinks || Boolean(extraItems);

  return (
    <Menu.Root
      onOpenChange={(open) => {
        if (open) {
          skipReturnFocusRef.current = false;
        }
      }}
    >
      <Menu.Trigger
        aria-label="Account"
        className={cn(
          "size-(--ch-size-control) touch:size-(--ch-size-touch) inline-flex items-center justify-center rounded-md text-foreground hover:bg-secondary-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-2 focus-visible:outline-ring outline-hidden transition-colors",
          className,
        )}
      >
        <User className="size-4 shrink-0" aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={6} className="z-50">
          <Menu.Popup
            finalFocus={() => {
              if (skipReturnFocusRef.current) {
                skipReturnFocusRef.current = false;
                return false;
              }
              return true;
            }}
            className="min-w-48 max-w-64 bg-card border border-border shadow-overlay rounded-lg p-1 text-foreground focus:outline-none"
          >
            {hasHeader && (
              <>
                <div role="none" className="px-3 py-2">
                  {header}
                </div>
                <Menu.Separator className="h-px bg-border my-1" />
              </>
            )}
            {items?.map((item) => {
              const handleLinkClick = () => {
                skipReturnFocusRef.current = true;
              };
              if (renderLink) {
                const rendered = renderLink(item, { className: MENU_LINK_ITEM_CLASSES });
                if (isValidElement(rendered)) {
                  return (
                    <Menu.LinkItem
                      key={`${item.href}:${item.label}`}
                      closeOnClick
                      onClick={handleLinkClick}
                      render={rendered}
                    />
                  );
                }
                return rendered;
              }
              return (
                <Menu.LinkItem
                  key={`${item.href}:${item.label}`}
                  href={item.href}
                  closeOnClick
                  onClick={handleLinkClick}
                  className={MENU_LINK_ITEM_CLASSES}
                >
                  {item.label}
                </Menu.LinkItem>
              );
            })}
            {extraItems}
            {hasItemsAboveSignOut && <Menu.Separator className="h-px bg-border my-1" />}
            <Menu.Item
              onClick={onSignOut}
              className="h-(--ch-size-control) touch:min-h-(--ch-size-touch) px-3 flex items-center text-destructive-ink text-sm font-medium rounded-md cursor-pointer hover:bg-secondary-hover data-[highlighted]:bg-secondary-hover focus:outline-none transition-colors select-none"
            >
              {signOutLabel}
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
