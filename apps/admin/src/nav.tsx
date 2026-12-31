import { terminology } from "@community-hub/faith-church";
import { AppSidebar, type SidebarItem } from "@community-hub/ui";
import { Link, useLocation } from "react-router";

import { CommunityMenu, useCommunity } from "./community";
import { labels } from "./labels";
import { usePeopleAccess } from "./people-access";
import { visibleLabels } from "./visible-labels";

const entitlementMap: Readonly<Record<string, string>> = {
  Engagement: "module.engagement",
  "Contacts & Members": "people.directory",
  "Family Records": "people.households",
  Membership: "module.membership",
  Records: "module.records",
  Certifications: "people.households",
  Volunteers: "module.volunteers",
  Donations: "module.giving",
  "E-commerce": "module.commerce",
  Enquiries: "module.forms",
  Forms: "module.forms",
  Communication: "communications.email",
  "Website & CMS": "website.jellycube",
};

export function findActiveId(
  items: readonly SidebarItem[],
  footer: readonly SidebarItem[],
  pathname: string,
): string | undefined {
  let matchedId: string | undefined;
  let matchedLength = -1;

  function traverse(list: readonly SidebarItem[]) {
    for (const item of list) {
      if (item.children) {
        traverse(item.children);
      }
      if (item.href) {
        const isMatch =
          item.href === "/"
            ? pathname === "/"
            : pathname === item.href || pathname.startsWith(`${item.href}/`);
        if (isMatch && item.href.length > matchedLength) {
          matchedLength = item.href.length;
          matchedId = item.id;
        }
      }
    }
  }

  traverse(items);
  traverse(footer);
  return matchedId;
}

export function useSidebarItems(): {
  items: SidebarItem[];
  footer: SidebarItem[];
} {
  const { access } = usePeopleAccess();
  const entitledKeys: string[] = [];
  // Mass Times needs the entitlement and its permission. Bulletins, Events and the Notice Board
  // need only their permission: the page itself shows the upgrade prompt when the community lacks the
  // entitlement. The Notice Board is shown to a person who holds either of its two permissions.
  const showMassTimes =
    access.entitlements["module.engagement"] && access.permissions["service_times.manage"];
  const showBulletins = access.permissions["bulletins.manage"];
  const showEvents = access.permissions["events.manage"] === true;
  const showNotices =
    access.permissions["notices.manage"] === true || access.permissions["notices.approve"] === true;
  if (showMassTimes || showBulletins || showEvents || showNotices) {
    entitledKeys.push("module.engagement");
  }
  const contactsEntitled =
    access.entitlements["people.directory"] && access.permissions["people.view"];
  // Groups need the groups.basic entitlement and people.view: a control that only 403s is not shown.
  const groupsEntitled =
    access.entitlements["groups.basic"] === true && access.permissions["people.view"];
  if (contactsEntitled || groupsEntitled) {
    entitledKeys.push("people.directory");
  }
  if (access.entitlements["people.households"] && access.permissions["people.view"]) {
    entitledKeys.push("people.households");
  }
  // Certifications need people.households and their own permission, not people.view: a custom role
  // can hold certifications.manage alone.
  const showCertifications =
    access.entitlements["people.households"] &&
    access.permissions["certifications.manage"] === true;
  if (showCertifications && !entitledKeys.includes("people.households")) {
    entitledKeys.push("people.households");
  }

  // Giving, like Bulletins, needs only a permission to be listed: the page itself shows the upgrade
  // prompt when the plan lacks the entitlement. Each entry needs the permission its page needs.
  const supportSession = access.supportSession !== undefined;
  // An admin session sees the campaigns only: giving.manage, no per-donor screen.
  const showGivingCampaignsOnly = supportSession && access.permissions["giving.manage"] === true;
  const showGivingViews = !supportSession && access.permissions["giving.view"] === true;
  const showGivingSettings = !supportSession && access.permissions["giving.settings"] === true;
  if (showGivingViews || showGivingSettings || showGivingCampaignsOnly) {
    entitledKeys.push("module.giving");
  }

  // Enquiries and Forms, like Giving, need only a permission to be listed: the page shows the upgrade
  // prompt when the plan lacks module.forms. Each entry needs the permission its page needs.
  const showEnquiries = access.permissions["enquiries.view"] === true;
  const showForms = access.permissions["forms.manage"] === true;
  if (showEnquiries || showForms) {
    entitledKeys.push("module.forms");
  }

  // Broadcast Messages, like Forms, needs only its permission to be listed: the page shows the
  // upgrade prompt when the plan lacks email.
  const showBroadcasts = access.permissions["broadcasts.send"] === true;
  if (showBroadcasts) {
    entitledKeys.push("communications.email");
  }

  // Records, like Broadcast Messages, needs only its permission to be listed: the page shows the
  // upgrade prompt when the plan lacks module.records.
  const showRecords = access.permissions["records.manage"] === true;
  if (showRecords) {
    entitledKeys.push("module.records");
  }

  // Volunteers, like Records, needs only its permission to be listed.
  const showVolunteers = access.permissions["volunteers.manage"] === true;
  if (showVolunteers) {
    entitledKeys.push("module.volunteers");
  }

  // Membership needs the plan key and its permission.
  const showMembership =
    access.entitlements["module.membership"] === true &&
    access.permissions["membership.manage"] === true;
  if (showMembership) {
    entitledKeys.push("module.membership");
  }

  // The shop needs the plan key and its permission.
  const showShop =
    access.entitlements["module.commerce"] === true &&
    access.permissions["commerce.manage"] === true;
  if (showShop) {
    entitledKeys.push("module.commerce");
  }

  // The website, like Records, needs only a permission to be listed. An admin session has none of it.
  const showWebsite =
    !supportSession &&
    (access.permissions["website.manage"] === true || access.permissions["website.edit"] === true);
  if (showWebsite) {
    entitledKeys.push("website.jellycube");
  }

  // An organisation with no plan is listed no module, whatever its permissions would show.
  const shown =
    access.hasPlan === false ? ["Dashboard"] : visibleLabels(labels, entitledKeys, entitlementMap);

  const items: SidebarItem[] = [];

  for (const label of labels) {
    if (!shown.includes(label)) {
      continue;
    }
    if (label === "Dashboard") {
      items.push({
        id: "dashboard",
        label: "Dashboard",
        href: "/",
      });
    } else if (label === "Enquiries") {
      if (showEnquiries) {
        items.push({ id: "enquiries", label: "Enquiries", href: "/enquiries" });
      }
    } else if (label === "Forms") {
      if (showForms) {
        items.push({ id: "forms", label: "Forms", href: "/forms" });
      }
    } else if (label === "Communication") {
      items.push({
        id: "communication",
        label: "Communication",
        children: [
          { id: "broadcasts", label: "Broadcast Messages", href: "/communication/broadcasts" },
        ],
      });
    } else if (label === "Engagement") {
      items.push({
        id: "engagement",
        label: "Engagement",
        // The frozen order is Bulletins, Events, Notice Board, Mass Times.
        children: [
          ...(showBulletins
            ? [{ id: "bulletins", label: "Bulletins", href: "/engagement/bulletins" }]
            : []),
          ...(showEvents ? [{ id: "events", label: "Events", href: "/engagement/events" }] : []),
          ...(showNotices
            ? [{ id: "notices", label: "Notice Board", href: "/engagement/notices" }]
            : []),
          ...(showMassTimes
            ? [
                {
                  id: "service-times",
                  label: terminology("engagement.service_times").plural,
                  href: "/engagement/service-times",
                },
              ]
            : []),
        ],
      });
    } else if (label === "Contacts & Members") {
      items.push({
        id: "contacts-members",
        label: "Contacts & Members",
        heading: "People",
        children: [
          ...(contactsEntitled
            ? [
                {
                  id: "contacts",
                  label: "All Contacts",
                  href: "/contacts",
                },
              ]
            : []),
          ...(groupsEntitled
            ? [
                {
                  id: "groups",
                  label: "Groups",
                  href: "/groups",
                },
              ]
            : []),
        ],
      });
    } else if (label === "Donations") {
      items.push({
        id: "giving",
        label: "Giving",
        children: [
          ...(showGivingCampaignsOnly
            ? [{ id: "giving-campaigns", label: "Campaigns", href: "/giving/campaigns" }]
            : []),
          ...(showGivingViews
            ? [
                { id: "giving-campaigns", label: "Campaigns", href: "/giving/campaigns" },
                { id: "giving-donations", label: "Donations", href: "/giving/donations" },
                { id: "giving-finance", label: "Finance", href: "/giving/finance" },
              ]
            : []),
          ...(showGivingSettings
            ? [{ id: "giving-settings", label: "Settings", href: "/giving/settings" }]
            : []),
        ],
      });
    } else if (label === "E-commerce") {
      if (showShop) {
        items.push({
          id: "e-commerce",
          label: "E-commerce",
          children: [
            { id: "shop-orders", label: "Orders", href: "/shop/orders" },
            { id: "shop-products", label: "Products", href: "/shop/products" },
          ],
        });
      }
    } else if (label === "Website & CMS") {
      if (showWebsite) {
        items.push({ id: "website", label: "Website & CMS", href: "/website" });
      }
    } else if (label === "Family Records") {
      if (access.entitlements["people.households"] && access.permissions["people.view"]) {
        items.push({
          id: "family-records",
          label: "Family Records",
          heading: "People",
          href: "/family-records",
        });
      }
    } else if (label === "Membership") {
      if (showMembership) {
        items.push({ id: "membership", label: "Membership", href: "/membership" });
      }
    } else if (label === "Records") {
      if (showRecords) {
        items.push({ id: "records", label: "Records", href: "/records" });
      }
    } else if (label === "Volunteers") {
      if (showVolunteers) {
        items.push({ id: "volunteers", label: "Volunteers", href: "/volunteers" });
      }
    } else if (label === "Certifications") {
      if (showCertifications) {
        items.push({ id: "certifications", label: "Certifications", href: "/certifications" });
      }
    }
  }

  // With no plan there is no module to switch and no app to arrange.
  const hasPlan = access.hasPlan !== false;

  // An admin session has Module Toggles and none of the staff's own settings.
  const footer: SidebarItem[] = supportSession
    ? hasPlan
      ? [
          {
            id: "settings",
            label: "Settings",
            children: [
              { id: "module-toggles", label: "Module Toggles", href: "/settings/modules" },
            ],
          },
        ]
      : []
    : [
        {
          id: "settings",
          label: "Settings",
          children: [
            {
              id: "general-settings",
              label: "General Settings",
              href: "/settings/general",
            },
            {
              id: "users-roles",
              label: "Users & Roles",
              href: "/settings/users",
            },
            {
              id: "security",
              label: "Security",
              href: "/settings/security",
            },
            ...(hasPlan
              ? [{ id: "module-toggles", label: "Module Toggles", href: "/settings/modules" }]
              : []),
            // The page edits the Parish Hub app's home; it needs settings.manage, like Community Info.
            ...(hasPlan && access.permissions["settings.manage"] === true
              ? [{ id: "mobile-app", label: "Mobile app", href: "/settings/mobile-app" }]
              : []),
          ],
        },
      ];

  return { items, footer };
}

export function AdminNav({
  className,
  onNavigate,
}: {
  className?: string;
  onNavigate?: () => void;
} = {}) {
  const { items, footer } = useSidebarItems();
  const { label, communities } = useCommunity();
  const location = useLocation();
  const activeId = findActiveId(items, footer, location.pathname);

  return (
    <AppSidebar
      items={items}
      footer={footer}
      {...(activeId !== undefined ? { activeId } : {})}
      siteTitle="Community Hub"
      {...(communities.length > 1 ? { switcher: <CommunityMenu /> } : {})}
      {...(label !== "" ? { communityName: label } : {})}
      renderLink={(item, props) => (
        <Link
          to={item.href!}
          {...props}
          onClick={() => {
            onNavigate?.();
          }}
        >
          {item.label}
        </Link>
      )}
      {...(className !== undefined ? { className } : {})}
    />
  );
}
