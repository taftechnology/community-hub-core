import {
  AppShell,
  AppSidebar,
  Drawer,
  Skeleton,
  ThemeToggle,
  TopBar,
  UserMenu,
  UserMenuCheckboxItem,
  applyTheme,
  initialTheme,
  type Theme,
} from "@community-hub/ui";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Link, Navigate, Outlet, useLocation } from "react-router";

import { endSupportSession, postNoStore } from "./api";
import { BillingBanner } from "./billing-banner";
import { CommunityMenu, CommunityStateScreen, useCommunity } from "./community";
import { readAccessToken, readSignOutHandle } from "./directory";
import { getInviteToken } from "./invite-token";
import { rememberReturnPath } from "./return-path";
import { SupportBanner, SupportClosedPage } from "./support-banner";
import { isSupportTab, readSupportSession, SUPPORT_SCREEN_PATHS } from "./support-session";
import { findActiveId, useSidebarItems } from "./nav";
import { usePeopleAccess } from "./people-access";
import { ScreenTitleProvider, useScreenTitleContext } from "./screen-title";
import { signOut } from "./sign-out";
import { SuspendedBanner } from "./suspended-banner";
import { useNarrowViewport } from "./use-narrow-viewport";

type ProfileHeaderState =
  { kind: "loading" } | { kind: "ready"; name: string | null; email: string } | { kind: "error" };

export type AccountProfileContextValue = {
  refresh: () => void;
};

export const AccountProfileContext = createContext<AccountProfileContextValue>({
  refresh: () => {},
});

export function useAccountProfile(): AccountProfileContextValue {
  return useContext(AccountProfileContext);
}

function readProfileHeader(body: unknown): { name: string | null; email: string } | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const candidate = body as { name?: unknown; email?: unknown };
  if (typeof candidate.email !== "string") {
    return undefined;
  }
  if (candidate.name !== null && typeof candidate.name !== "string") {
    return undefined;
  }
  return { name: candidate.name, email: candidate.email };
}

const ACCOUNT_MENU_ITEMS = [{ href: "/profile", label: "Profile Settings" }] as const;

// Help & Support follows Profile Settings and comes before Sign out. It is added only while there
// is a community to work in and the service says the feature is switched on.
const HELP_MENU_ITEM = { href: "/help", label: "Help & Support" } as const;

// Remembers the page that was asked for (its path only) and goes to sign-in, replacing the history
// entry so Back does not return to a page that cannot be shown.
function SignedOutRedirect({ pathname, ended }: { pathname: string; ended: boolean }) {
  useEffect(() => {
    rememberReturnPath(pathname);
  }, [pathname]);
  // An admin session never goes to the staff sign-in page: its own notice is shown instead.
  if (isSupportTab()) {
    return null;
  }
  return <Navigate to={ended ? "/sign-in?signout=ended" : "/sign-in"} replace />;
}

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
  const { status, reason, label, communities } = useCommunity();
  const { access, loaded: accessLoaded } = usePeopleAccess();
  // Until there is a community to work in, the sidebar has no items and the content area says why.
  const waiting = status === "loading" || status === "empty" || status === "error";
  // A person with no community who arrived holding an invitation still reaches the screen that
  // accepts it, and only that screen, on the first path. Decided once, at load: the token is
  // cleared after the final answer, and the accept screen must keep showing that answer.
  const [arrivedWithInvitation] = useState(() => getInviteToken() !== undefined);
  const showAccept = status === "empty" && arrivedWithInvitation && location.pathname === "/";
  const items = waiting ? [] : allItems;
  const footer = waiting ? [] : allFooter;
  const showHelp = !waiting && accessLoaded !== false && access.supportRequests === true;
  const accountItems = showHelp ? [...ACCOUNT_MENU_ITEMS, HELP_MENU_ITEM] : ACCOUNT_MENU_ITEMS;
  const activeId = findActiveId(items, footer, location.pathname);
  // An admin session (ADR 0034): the operator works in one community, as Community Hub support.
  const support = readSupportSession() !== null;
  const signedIn = support || readSignOutHandle() !== null;
  const isNarrow = useNarrowViewport();
  const signingOutRef = useRef(false);
  const profileGeneration = useRef(0);
  const [profileState, setProfileState] = useState<ProfileHeaderState>(() =>
    !support && signedIn && readAccessToken() !== null ? { kind: "loading" } : { kind: "error" },
  );

  const loadProfile = useCallback(async (keepLoaded: boolean): Promise<void> => {
    const mine = ++profileGeneration.current;
    if (!readSignOutHandle() || readAccessToken() === null) {
      setProfileState({ kind: "error" });
      return;
    }
    if (!keepLoaded) {
      setProfileState({ kind: "loading" });
    }
    const response = await postNoStore("/v1/account/profile/read", {});
    if (profileGeneration.current !== mine) {
      return;
    }
    if (response === "unavailable" || response.status !== 200) {
      setProfileState({ kind: "error" });
      return;
    }
    try {
      const parsed = readProfileHeader(await response.json());
      if (profileGeneration.current !== mine) {
        return;
      }
      if (parsed === undefined) {
        setProfileState({ kind: "error" });
        return;
      }
      setProfileState({ kind: "ready", name: parsed.name, email: parsed.email });
    } catch {
      if (profileGeneration.current === mine) {
        setProfileState({ kind: "error" });
      }
    }
  }, []);

  useEffect(() => {
    // An operator has no profile in a community, so an admin session makes no profile read.
    if (support || !signedIn || readAccessToken() === null) {
      setProfileState({ kind: "error" });
      return;
    }
    void loadProfile(false);
    return () => {
      profileGeneration.current += 1;
    };
  }, [support, signedIn, loadProfile]);

  const refreshProfile = useCallback(() => {
    void loadProfile(true);
  }, [loadProfile]);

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
      await (support ? endSupportSession() : signOut());
    } finally {
      signingOutRef.current = false;
    }
  }

  // A signed-out visitor goes to sign in, and comes back to this page afterwards. Every hook above
  // has run, so the hook order is the same on every render. Nothing below renders, so no screen
  // asks the service for anything.
  if (status === "signed-out") {
    return <SignedOutRedirect pathname={location.pathname} ended={reason === "ended"} />;
  }

  const sidebar = (
    <AppSidebar
      items={items}
      footer={footer}
      {...(activeId !== undefined ? { activeId } : {})}
      siteTitle="Community Hub"
      {...(communities.length > 1 && !support ? { switcher: <CommunityMenu /> } : {})}
      {...(!waiting && label !== "" ? { communityName: label } : {})}
      renderLink={(item, props) => (
        <Link to={item.href!} {...props}>
          {item.label}
        </Link>
      )}
    />
  );

  const menuHeader = support ? (
    <span className="text-sm font-semibold text-foreground">Community Hub support</span>
  ) : profileState.kind === "loading" ? (
    <Skeleton lines={1} className="w-36" />
  ) : profileState.kind === "ready" ? (
    <div className="grid gap-0.5">
      <span className="text-sm font-semibold text-foreground truncate">
        {profileState.name !== null && profileState.name.trim() !== ""
          ? profileState.name
          : "No name set"}
      </span>
      <span className="text-xs text-muted-foreground truncate">{profileState.email}</span>
    </div>
  ) : undefined;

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
            {...(menuHeader !== undefined ? { header: menuHeader } : {})}
            items={support ? [] : accountItems}
            {...(support ? { signOutLabel: "End session" } : {})}
            renderLink={(item, props) => (
              <Link
                to={item.href}
                {...props}
                {...(item.href === "/sign-in" ? { "aria-label": "Sign in to your account" } : {})}
              >
                {item.label}
              </Link>
            )}
            {...(isNarrow
              ? {
                  extraItems: (
                    <UserMenuCheckboxItem checked={theme === "dark"} onCheckedChange={toggle}>
                      Dark mode
                    </UserMenuCheckboxItem>
                  ),
                }
              : {})}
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
        {...(communities.length > 1 && !support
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
    <AccountProfileContext.Provider value={{ refresh: refreshProfile }}>
      <AppShell sidebar={sidebar} topBar={topBar} drawer={drawer}>
        {/* On every page of an admin session, whatever the screen is doing. */}
        {support ? <SupportBanner /> : null}
        {waiting && !showAccept ? (
          <CommunityStateScreen />
        ) : (
          <>
            {/* The accept screen stays mounted when its own answer fills the list. */}
            {showAccept || support ? null : (
              <BillingBanner
                planSaidBelow={location.pathname === "/" && access.hasPlan === false}
              />
            )}
            {showAccept ? null : <SuspendedBanner />}
            {support && !SUPPORT_SCREEN_PATHS.has(location.pathname) ? (
              <SupportClosedPage />
            ) : (
              <Outlet />
            )}
          </>
        )}
      </AppShell>
    </AccountProfileContext.Provider>
  );
}

export function ShellLayout() {
  return (
    <ScreenTitleProvider>
      <ShellLayoutInner />
    </ScreenTitleProvider>
  );
}
