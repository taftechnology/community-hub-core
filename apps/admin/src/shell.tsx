import { Logo, Skeleton } from "@community-hub/ui";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { createBrowserRouter, Navigate, RouterProvider } from "react-router";

import { AcceptInvitation } from "./accept-invitation";
import { BroadcastsPage } from "./broadcasts";
import { BulletinsPage } from "./bulletins";
import { BillingStatusProvider } from "./billing-status";
import { CommunityProvider } from "./community";
import { DashboardPage } from "./dashboard";
import { readAccessToken } from "./directory";
import { EnquiriesPage } from "./enquiries";
import { EventsPage } from "./events";
import { FormsScreen } from "./forms-screen";
import { getInviteToken } from "./invite-token";
import { HelpSupportPage } from "./help-support";
import { PeopleAccessProvider, usePeopleAccess } from "./people-access";
import { ProfileSettingsPage } from "./profile-settings";
import { type ShellPath, SHELL_PATHS } from "./routes";
import { SecurityPage } from "./security";
import { ShellLayout } from "./shell-layout";
import { AllContactsPage } from "./all-contacts";
import { CertificationsPage } from "./certifications";
import { FamilyRecordsPage } from "./family-records";
import { MembershipPage } from "./membership";
import { ShopOrderPage, ShopOrdersPage } from "./shop-orders-page";
import { ShopProductsPage } from "./shop-page";
import { WebsitePage } from "./website";
import { RecordsPage } from "./records";
import { VolunteersPage } from "./volunteers";
import { GroupPage, GroupsPage } from "./groups";
import { CampaignsPage } from "./giving/campaigns";
import { DonationsPage } from "./giving/donations";
import { FinancePage } from "./giving/finance";
import { GivingSettingsPage } from "./giving/giving-settings";
import { SignInPage } from "./sign-in";
import { SupportRequestPage } from "./support-request";
import { SupportNoticeScreen } from "./support-notice";
import { clearSupportNotice, getSupportNotice, subscribeSupportNotice } from "./support-session";
import { GeneralSettingsPage } from "./general-settings";
import { MobileHomePage } from "./mobile-home";
import { ModuleTogglesPage } from "./module-toggles";
import { NoticesPage } from "./notices";
import { ServiceTimesPage } from "./service-times";
import { UsersRolesPage } from "./users-roles";

function IndexPage() {
  // Decided once, when the screen mounts: the token is cleared after the final answer, and the
  // accept screen must keep showing that answer.
  const [accepting] = useState(() => getInviteToken() !== undefined);
  if (!accepting) {
    return <DashboardPage />;
  }
  if (readAccessToken() === null) {
    return <Navigate to="/sign-in" replace />;
  }
  return <AcceptInvitation />;
}

// Help & Support is built and switched off until the service says otherwise. While the capabilities
// answer has not come, nothing shows and nothing is asked of the service; once it says the feature
// is off (or the answer failed) the person goes to the Dashboard. A control that only fails does not
// ship, and neither does a screen.
function SupportGate({ children }: { children: ReactNode }) {
  const { access, loaded } = usePeopleAccess();
  if (loaded === false) {
    return (
      <div className="max-w-2xl">
        <Skeleton />
        <span className="sr-only">Loading…</span>
      </div>
    );
  }
  if (access.supportRequests !== true) {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}

export function SignInLayout() {
  const [invited] = useState(() => getInviteToken() !== undefined);

  useEffect(() => {
    document.title = "Sign in · Community Hub";
    // Staff signing in on a tab that held an admin session no longer see that session's notice.
    clearSupportNotice();
  }, []);

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-card border border-border rounded-lg p-6 flex flex-col gap-4 shadow-sm">
        <div className="flex justify-center">
          <Logo variant="outline-teal" />
        </div>
        <h1 className="text-[22px] leading-[28px] font-bold text-foreground text-center">
          {invited ? "Sign in with the address this invitation was sent to" : "Sign in"}
        </h1>
        <SignInPage />
      </div>
    </div>
  );
}

// The element for each shell path. Keyed by the one list in routes.ts, so a path cannot be served
// without being known to the return-path check, nor listed without a screen.
const SHELL_ELEMENTS: Record<ShellPath, ReactNode> = {
  "/": <IndexPage />,
  "/profile": <ProfileSettingsPage />,
  "/help": (
    <SupportGate>
      <HelpSupportPage />
    </SupportGate>
  ),
  "/help/:id": (
    <SupportGate>
      <SupportRequestPage />
    </SupportGate>
  ),
  "/settings/general": <GeneralSettingsPage />,
  "/settings/users": <UsersRolesPage />,
  "/settings/security": <SecurityPage />,
  "/settings/modules": <ModuleTogglesPage />,
  "/settings/mobile-app": <MobileHomePage />,
  "/contacts": <AllContactsPage />,
  "/groups": <GroupsPage />,
  "/groups/:id": <GroupPage />,
  "/family-records": <FamilyRecordsPage />,
  "/membership": <MembershipPage />,
  "/records": <RecordsPage />,
  "/volunteers": <VolunteersPage />,
  "/certifications": <CertificationsPage />,
  "/enquiries": <EnquiriesPage />,
  "/forms": <FormsScreen />,
  "/communication/broadcasts": <BroadcastsPage />,
  "/engagement/service-times": <ServiceTimesPage />,
  "/engagement/bulletins": <BulletinsPage />,
  "/engagement/events": <EventsPage />,
  "/engagement/notices": <NoticesPage />,
  "/giving/campaigns": <CampaignsPage />,
  "/giving/donations": <DonationsPage />,
  "/giving/finance": <FinancePage />,
  "/giving/settings": <GivingSettingsPage />,
  "/shop/orders": <ShopOrdersPage />,
  "/shop/orders/:id": <ShopOrderPage />,
  "/shop/products": <ShopProductsPage />,
  "/website": <WebsitePage />,
};

export const router = createBrowserRouter([
  {
    path: "/sign-in",
    element: <SignInLayout />,
  },
  {
    path: "/",
    element: <ShellLayout />,
    children: SHELL_PATHS.map((path) =>
      path === "/"
        ? { index: true, element: SHELL_ELEMENTS[path] }
        : { path: path.slice(1), element: SHELL_ELEMENTS[path] },
    ),
  },
]);

// The providers every screen reads. Split from `Shell` so a test can place a control beside the router.
export function ShellProviders({ children }: { children: ReactNode }) {
  return (
    <CommunityProvider>
      <BillingStatusProvider>
        <PeopleAccessProvider>{children}</PeopleAccessProvider>
      </BillingStatusProvider>
    </CommunityProvider>
  );
}

export function Shell() {
  // An admin session that is over, or never opened, shows its message in place of the whole shell.
  // The staff sign-in page stays reachable by its address.
  const notice = useSyncExternalStore(subscribeSupportNotice, getSupportNotice, getSupportNotice);
  if (notice !== undefined && window.location.pathname !== "/sign-in") {
    return <SupportNoticeScreen notice={notice} />;
  }
  return (
    <ShellProviders>
      <RouterProvider router={router} />
    </ShellProviders>
  );
}
