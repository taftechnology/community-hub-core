import { Button, Logo } from "@community-hub/ui";
import { type ReactNode, useEffect, useState } from "react";
import { createBrowserRouter, Navigate, RouterProvider } from "react-router";

import { AcceptInvitation } from "./accept-invitation";
import { BulletinsPage } from "./bulletins";
import { BillingStatusProvider } from "./billing-status";
import { CommunityProvider } from "./community";
import { readAccessToken } from "./directory";
import { getInviteToken } from "./invite-token";
import { labels } from "./labels";
import { PeopleAccessProvider } from "./people-access";
import { ProfileSettingsPage } from "./profile-settings";
import { ScreenTitle } from "./screen-title";
import { SecurityPage } from "./security";
import { ShellLayout } from "./shell-layout";
import { AllContactsPage } from "./all-contacts";
import { FamilyRecordsPage } from "./family-records";
import { GroupPage, GroupsPage } from "./groups";
import { SignInPage } from "./sign-in";
import { GeneralSettingsPage } from "./general-settings";
import { ModuleTogglesPage } from "./module-toggles";
import { ServiceTimesPage } from "./service-times";
import { UsersRolesPage } from "./users-roles";

function DashboardPage() {
  const dashboard = labels[0];
  if (dashboard === undefined) {
    throw new Error("missing dashboard label");
  }
  return (
    <>
      <ScreenTitle>{dashboard}</ScreenTitle>
      <Button
        type="button"
        onClick={() => {
          window.location.reload();
        }}
      >
        Refresh
      </Button>
    </>
  );
}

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

export function SignInLayout() {
  const [invited] = useState(() => getInviteToken() !== undefined);

  useEffect(() => {
    document.title = "Sign in · Community Hub";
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

export const router = createBrowserRouter([
  {
    path: "/sign-in",
    element: <SignInLayout />,
  },
  {
    path: "/",
    element: <ShellLayout />,
    children: [
      { index: true, element: <IndexPage /> },
      { path: "profile", element: <ProfileSettingsPage /> },
      { path: "settings/general", element: <GeneralSettingsPage /> },
      { path: "settings/users", element: <UsersRolesPage /> },
      { path: "settings/security", element: <SecurityPage /> },
      { path: "settings/modules", element: <ModuleTogglesPage /> },
      { path: "contacts", element: <AllContactsPage /> },
      { path: "groups", element: <GroupsPage /> },
      { path: "groups/:id", element: <GroupPage /> },
      { path: "family-records", element: <FamilyRecordsPage /> },
      { path: "engagement/service-times", element: <ServiceTimesPage /> },
      { path: "engagement/bulletins", element: <BulletinsPage /> },
    ],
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
  return (
    <ShellProviders>
      <RouterProvider router={router} />
    </ShellProviders>
  );
}
