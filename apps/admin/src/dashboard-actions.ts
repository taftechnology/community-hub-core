import { terminology } from "@community-hub/faith-church";
import {
  Bell,
  Calendar,
  Clock,
  FileText,
  MessageSquare,
  UserPlus,
  type LucideIcon,
} from "lucide-react";

import type { BillingState } from "./api";
import type { BillingStatusReadiness } from "./billing-status";
import type { PeopleAccess } from "./people-access";

export type QuickActionBilling = {
  readiness: BillingStatusReadiness;
  state: BillingState | undefined;
};

export interface QuickAction {
  readonly id: "enquiries" | "event" | "notice" | "bulletin" | "contact" | "service-times";
  readonly label: string;
  readonly description: string;
  readonly to: string;
  // The navigation state that asks the screen for a new record, or null for a plain link.
  readonly state: { readonly create: true } | null;
  readonly icon: LucideIcon;
  readonly tone: keyof typeof QUICK_ACTION_TONE_CLASSES;
}

// The icon tiles' colours: the same tone tokens as TONE_CLASSES in packages/ui, which that package
// does not export. Written out in full so the styles are generated.
export const QUICK_ACTION_TONE_CLASSES = {
  blue: "bg-tone-blue-tint text-tone-blue-ink border-tone-blue-ink",
  green: "bg-tone-green-tint text-tone-green-ink border-tone-green-ink",
  orange: "bg-tone-orange-tint text-tone-orange-ink border-tone-orange-ink",
  violet: "bg-tone-violet-tint text-tone-violet-ink border-tone-violet-ink",
  teal: "bg-tone-teal-tint text-tone-teal-ink border-tone-teal-ink",
  amber: "bg-tone-amber-tint text-tone-amber-ink border-tone-amber-ink",
} as const;

/**
 * The Dashboard's Quick Actions, in canvas order, for what the person may do here. The four create
 * actions are hidden while billing is loading, when it is none or read_only, and while the community
 * is suspended. An admin session never gets enquiries or Add contact: the rest of the engagement
 * actions stay.
 */
export function quickActions(
  access: PeopleAccess,
  billing: QuickActionBilling,
  inSupportSession: boolean,
): QuickAction[] {
  const can = (key: keyof PeopleAccess["permissions"]): boolean => access.permissions[key] === true;
  const engagement = access.entitlements["module.engagement"];
  const writesHidden =
    billing.readiness === "loading" ||
    billing.state === "none" ||
    billing.state === "read_only" ||
    access.suspended === true;
  const actions: QuickAction[] = [];

  if (access.entitlements["module.forms"] === true && can("enquiries.view") && !inSupportSession) {
    actions.push({
      id: "enquiries",
      label: "View all enquiries",
      description: "Manage all enquiries",
      to: "/enquiries",
      state: null,
      icon: MessageSquare,
      tone: "blue",
    });
  }
  if (engagement && can("events.manage") && !writesHidden) {
    actions.push({
      id: "event",
      label: "Create event",
      description: "Schedule new event",
      to: "/engagement/events",
      state: { create: true },
      icon: Calendar,
      tone: "green",
    });
  }
  if (engagement && can("notices.manage") && !writesHidden) {
    actions.push({
      id: "notice",
      label: "Post notice",
      description: "Update notice board",
      to: "/engagement/notices",
      state: { create: true },
      icon: Bell,
      tone: "orange",
    });
  }
  if (engagement && can("bulletins.manage") && !writesHidden) {
    actions.push({
      id: "bulletin",
      label: "Add bulletin",
      description: "Create new bulletin",
      to: "/engagement/bulletins",
      state: { create: true },
      icon: FileText,
      tone: "violet",
    });
  }
  if (
    access.entitlements["people.directory"] &&
    can("people.view") &&
    can("people.manage") &&
    !inSupportSession &&
    !writesHidden
  ) {
    actions.push({
      id: "contact",
      label: "Add contact",
      description: "Register new contact",
      to: "/contacts",
      state: { create: true },
      icon: UserPlus,
      tone: "teal",
    });
  }
  if (engagement && can("service_times.manage")) {
    const plural = terminology("engagement.service_times").plural;
    actions.push({
      id: "service-times",
      label: `Update ${plural}`,
      description: "Set service times",
      to: "/engagement/service-times",
      state: null,
      icon: Clock,
      tone: "amber",
    });
  }
  return actions;
}
