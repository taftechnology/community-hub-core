import { Alert, Skeleton } from "@community-hub/ui";
import type { ReactNode } from "react";

import { useCommunity } from "../community";
import { type PeopleAccess, usePeopleAccess } from "../people-access";
import { ScreenTitle } from "../screen-title";

export type GivingPermission =
  "giving.view" | "giving.manage" | "giving.refund" | "giving.export" | "giving.settings";

export const GIVING_PERMISSIONS: readonly GivingPermission[] = [
  "giving.view",
  "giving.manage",
  "giving.refund",
  "giving.export",
  "giving.settings",
];

export function holds(access: PeopleAccess, permission: GivingPermission): boolean {
  // An admin session holds giving.manage and not giving.view, and its campaign list and detail ask
  // for giving.manage: it sees the campaigns, and nothing per donor.
  if (permission === "giving.view" && access.supportSession !== undefined) {
    return access.permissions["giving.manage"] === true;
  }
  return access.permissions[permission] === true;
}

export function holdsAny(access: PeopleAccess): boolean {
  return GIVING_PERMISSIONS.some((permission) => holds(access, permission));
}

export const UPGRADE_TEXT = "Giving is not included in your plan. Upgrade your plan to take gifts.";
export const NO_ACCESS_TEXT = "You do not have access to this page.";

/**
 * Every Giving screen sits inside this. It says so when the person may not see the screen, shows
 * the upgrade prompt when the plan lacks Giving, and mounts the screen only when both are fine and
 * a community is chosen, so a screen never asks for something it would be refused.
 */
export function GivingGate({
  title,
  permission,
  children,
}: {
  title: string;
  permission: GivingPermission;
  children: (slug: string) => ReactNode;
}) {
  const { access, loaded } = usePeopleAccess();
  const { slug } = useCommunity();
  if (loaded === false) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{title}</ScreenTitle>
        <div role="status">
          <span className="sr-only">Loading</span>
          <Skeleton />
        </div>
      </div>
    );
  }
  if (!holds(access, permission)) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{title}</ScreenTitle>
        <p className="m-0 text-sm text-foreground">{NO_ACCESS_TEXT}</p>
      </div>
    );
  }
  if (access.entitlements["module.giving"] !== true) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{title}</ScreenTitle>
        <Alert variant="warning">{UPGRADE_TEXT}</Alert>
      </div>
    );
  }
  if (slug === "") {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{title}</ScreenTitle>
        <p className="m-0 text-sm text-foreground">Choose a community to see its giving.</p>
      </div>
    );
  }
  return <>{children(slug)}</>;
}
