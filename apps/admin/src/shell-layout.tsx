import {
  AppShell,
  AppSidebar,
  Drawer,
  ThemeToggle,
  TopBar,
  UserMenu,
  UserMenuCheckboxItem,
  applyTheme,
  initialTheme,
  type Theme,
} from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";
import { Link, Outlet, useLocation } from "react-router";

import { BillingBanner } from "./billing-banner";
import { CommunityMenu, CommunityStateScreen, useCommunity } from "./community";
import { readSignOutHandle } from "./directory";
import { getInviteToken } from "./invite-token";
import { findActiveId, useSidebarItems } from "./nav";
import { ScreenTitleProvider, useScreenTitleContext } from "./screen-title";
import { signOut } from "./sign-out";
import { SuspendedBanner } from "./suspended-banner";
import { useNarrowViewport } from "./use-narrow-viewport";

function ShellLayoutInner() {
  const context = useScreenTitleContext();
  if (!context) {
    throw new Error("missing ScreenTitleContext");
  }
  const { title, titleRef } = context;
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const location = useLocation();
  const { items: allItems, footer: allFooter } = useSidebarItems();
  const { status, label, communities } = useCommunity();
  // Until there is a community to work in, the sidebar has no items and the content area says why.
  const waiting = status === "loading" || status === "empty" || status === "error";
  // A person with no community who arrived holding an invitation still reaches the screen that
  // accepts it, and only that screen, on the first path. Decided once, at load: the token is
  // cleared after the final answer, and the accept screen must keep showing that answer.
  const [arrivedWithInvitation] = useState(() => getInviteToken() !== undefined);
  const showAccept = status === "empty" && arrivedWithInvitation && location.pathname === "/";
  const items = waiting ? [] : allItems;
  const footer = waiting ? [] : allFooter;
  const activeId = findActiveId(items, footer, location.pathname);
  const signedIn = readSignOutHandle() !== null;
  const isNarrow = useNarrowViewport();
  const signingOutRef = useRef(false);

  useEffect(() => {
    if (title) {
      document.title = `${title} · Community Hub`;
    }
  }, [title]);

  function toggle() {
    const next: Theme = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  }

  async function handleSignOut() {
    if (signingOutRef.current) {
      return;
    }
    signingOutRef.current = true;
    try {
      await signOut();
    } finally {
      signingOutRef.current = false;
    }
  }

  const sidebar = (
    <AppSidebar
      items={items}
      footer={footer}
      {...(activeId !== undefined ? { activeId } : {})}
      siteTitle="Community Hub"
      {...(communities.length > 1 ? { switcher: <CommunityMenu /> } : {})}
      {...(!waiting && label !== "" ? { communityName: label } : {})}
      renderLink={(item, props) => (
        <Link to={item.href!} {...props}>
          {item.label}
        </Link>
      )}
    />
  );

  const topBar = (
    <TopBar
      title={title}
      titleRef={titleRef}
      onMenu={() => setDrawerOpen(true)}
      menuOpen={drawerOpen}
      actions={
        <>
          <ThemeToggle theme={theme} onToggle={toggle} className="max-sm:hidden" />
          <UserMenu
            signedIn={signedIn}
            signInHref="/sign-in"
            onSignOut={handleSignOut}
            renderLink={(item, props) => (
              <Link to={item.href} {...props} aria-label="Sign in to your account">
                {item.label}
              </Link>
            )}
            extraItems={
              isNarrow ? (
                <UserMenuCheckboxItem checked={theme === "dark"} onCheckedChange={toggle}>
                  Dark mode
                </UserMenuCheckboxItem>
              ) : undefined
            }
          />
        </>
      }
    />
  );

  const drawer = (
    <Drawer open={drawerOpen} onOpenChange={setDrawerOpen} label="Menu" finalFocus={titleRef}>
      <AppSidebar
        items={items}
        footer={footer}
        {...(activeId !== undefined ? { activeId } : {})}
        siteTitle="Community Hub"
        {...(communities.length > 1
          ? { switcher: <CommunityMenu onSwitched={() => setDrawerOpen(false)} /> }
          : {})}
        {...(!waiting && label !== "" ? { communityName: label } : {})}
        renderLink={(item, props) => (
          <Link
            to={item.href!}
            {...props}
            onClick={() => {
              setDrawerOpen(false);
            }}
          >
            {item.label}
          </Link>
        )}
      />
    </Drawer>
  );

  return (
    <AppShell sidebar={sidebar} topBar={topBar} drawer={drawer}>
      {waiting && !showAccept ? (
        <CommunityStateScreen />
      ) : (
        <>
          {/* The accept screen stays mounted when its own answer fills the list. */}
          {showAccept ? null : <BillingBanner />}
          {showAccept ? null : <SuspendedBanner />}
          <Outlet />
        </>
      )}
    </AppShell>
  );
}

export function ShellLayout() {
  return (
    <ScreenTitleProvider>
      <ShellLayoutInner />
    </ScreenTitleProvider>
  );
}
