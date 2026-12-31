import { terminology } from "@community-hub/faith-church";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";

import { AdminNav, findActiveId } from "./nav";
import { PeopleAccessContext, type PeopleAccess } from "./people-access";

function renderNav(
  access: {
    permissions?: Partial<PeopleAccess["permissions"]>;
    entitlements?: Partial<PeopleAccess["entitlements"]>;
    hasPlan?: boolean;
  } = {},
) {
  const fullAccess: PeopleAccess = {
    permissions: {
      "people.view": false,
      "people.manage": false,
      "people.restricted.read": false,
      "people.delete": false,
      "service_times.manage": false,
      "bulletins.manage": false,
      ...access.permissions,
    },
    entitlements: {
      "people.directory": false,
      "people.households": false,
      "module.engagement": false,
      ...access.entitlements,
    },
    ...(access.hasPlan === undefined ? {} : { hasPlan: access.hasPlan }),
    userId: null,
    roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
  };

  return render(
    <MemoryRouter>
      <PeopleAccessContext.Provider value={{ access: fullAccess }}>
        <AdminNav />
      </PeopleAccessContext.Provider>
    </MemoryRouter>,
  );
}

describe("AdminNav", () => {
  const LISTED = {
    permissions: {
      "bulletins.manage": true,
      "records.manage": true,
      "people.view": true,
    },
    entitlements: { "people.directory": true },
  };

  it.each([
    ["has a plan", true],
    ["was not told about plans", undefined],
  ])("lists its modules when the organisation %s", (_name, hasPlan) => {
    renderNav({ ...LISTED, ...(hasPlan === undefined ? {} : { hasPlan }) });
    expect(screen.getByRole("link", { name: "Records" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "All Contacts" })).toBeTruthy();
  });

  it.each([
    ["no plan", false, 0],
    ["a plan", true, 1],
    ["no word about plans", undefined, 1],
  ])("lists Module Toggles and Mobile app for %s: %s", (_name, hasPlan, times) => {
    renderNav({
      permissions: { "settings.manage": true },
      ...(hasPlan === undefined ? {} : { hasPlan }),
    });
    for (const name of ["Module Toggles", "Mobile app"]) {
      expect(screen.queryAllByRole("link", { name }), name).toHaveLength(times);
    }
  });

  it("lists no module for an organisation with no plan, and keeps Dashboard and Settings", () => {
    renderNav({ ...LISTED, hasPlan: false });
    for (const name of ["Records", "All Contacts", "Bulletins"]) {
      expect(screen.queryByRole("link", { name })).toBeNull();
    }
    for (const name of ["Dashboard", "General Settings", "Users & Roles", "Security"]) {
      expect(screen.getByRole("link", { name })).toBeTruthy();
    }
  });

  it("renders Contacts & Members link when caller has people.directory and people.view", () => {
    renderNav({
      permissions: {
        "people.view": true,
        "people.manage": false,
        "people.restricted.read": false,
      },
      entitlements: {
        "people.directory": true,
        "people.households": false,
      },
    });

    expect(screen.getByText("Contacts & Members")).toBeTruthy();
    expect(screen.getByRole("link", { name: "All Contacts" })).toBeTruthy();
  });

  it("hides Contacts & Members when caller lacks people.directory", () => {
    renderNav({
      permissions: {
        "people.view": true,
        "people.manage": false,
        "people.restricted.read": false,
      },
      entitlements: {
        "people.directory": false,
        "people.households": true,
      },
    });

    expect(screen.queryByText("Contacts & Members")).toBeNull();
    expect(screen.queryByRole("link", { name: "All Contacts" })).toBeNull();
  });

  it("hides Contacts & Members when caller lacks people.view", () => {
    renderNav({
      permissions: {
        "people.view": false,
        "people.manage": true,
        "people.restricted.read": false,
      },
      entitlements: {
        "people.directory": true,
        "people.households": true,
      },
    });

    expect(screen.queryByText("Contacts & Members")).toBeNull();
    expect(screen.queryByRole("link", { name: "All Contacts" })).toBeNull();
  });

  it("renders Family Records as a link when caller has people.households and people.view (Pin 21)", () => {
    renderNav({
      permissions: {
        "people.view": true,
        "people.manage": false,
        "people.restricted.read": false,
      },
      entitlements: {
        "people.directory": false,
        "people.households": true,
      },
    });

    const el = screen.getByRole("link", { name: "Family Records" });
    expect(el).toBeTruthy();
    expect(el.getAttribute("href")).toBe("/family-records");
  });

  it("shows Products under E-commerce only with commerce.manage and module.commerce", () => {
    const both = renderNav({
      permissions: { "commerce.manage": true },
      entitlements: { "module.commerce": true },
    });
    expect(screen.getByRole("link", { name: "Products" }).getAttribute("href")).toBe(
      "/shop/products",
    );
    const orders = screen.getByRole("link", { name: "Orders" });
    expect(orders.getAttribute("href")).toBe("/shop/orders");
    // Orders is above Products.
    expect(
      orders.compareDocumentPosition(screen.getByRole("link", { name: "Products" })) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.getByText("E-commerce")).toBeTruthy();
    both.unmount();
    const noPlan = renderNav({ permissions: { "commerce.manage": true } });
    expect(screen.queryByText("E-commerce")).toBeNull();
    noPlan.unmount();
    renderNav({ entitlements: { "module.commerce": true } });
    expect(screen.queryByText("E-commerce")).toBeNull();
  });

  it.each(["website.manage", "website.edit"])(
    "shows Website & CMS with %s, also without the plan, and not without a permission",
    (permission) => {
      const shown = renderNav({ permissions: { [permission]: true } });
      expect(screen.getByRole("link", { name: "Website & CMS" }).getAttribute("href")).toBe(
        "/website",
      );
      shown.unmount();
      renderNav({ entitlements: { "website.jellycube": true } });
      expect(screen.queryByRole("link", { name: "Website & CMS" })).toBeNull();
    },
  );

  it("shows Membership only with membership.manage and module.membership", () => {
    const both = renderNav({
      permissions: { "membership.manage": true },
      entitlements: { "module.membership": true },
    });
    expect(screen.getByRole("link", { name: "Membership" }).getAttribute("href")).toBe(
      "/membership",
    );
    both.unmount();
    const noPlan = renderNav({ permissions: { "membership.manage": true } });
    expect(screen.queryByRole("link", { name: "Membership" })).toBeNull();
    noPlan.unmount();
    renderNav({ entitlements: { "module.membership": true } });
    expect(screen.queryByRole("link", { name: "Membership" })).toBeNull();
  });

  it("renders Certifications after Family Records with people.households and certifications.manage", () => {
    renderNav({
      permissions: { "people.view": true, "certifications.manage": true },
      entitlements: { "people.households": true },
    });
    const family = screen.getByRole("link", { name: "Family Records" });
    const certs = screen.getByRole("link", { name: "Certifications" });
    expect(certs.getAttribute("href")).toBe("/certifications");
    expect(family.compareDocumentPosition(certs) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows Certifications to a custom role holding certifications.manage alone", () => {
    renderNav({
      permissions: { "certifications.manage": true },
      entitlements: { "people.households": true },
    });
    expect(screen.getByRole("link", { name: "Certifications" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Family Records" })).toBeNull();
  });

  it("hides Certifications without the permission or without people.households", () => {
    const first = renderNav({
      permissions: { "people.view": true },
      entitlements: { "people.households": true },
    });
    expect(screen.queryByRole("link", { name: "Certifications" })).toBeNull();
    first.unmount();
    renderNav({
      permissions: { "certifications.manage": true },
      entitlements: { "people.households": false },
    });
    expect(screen.queryByRole("link", { name: "Certifications" })).toBeNull();
  });

  it("hides Family Records when caller has people.restricted.read but lacks people.view (Pin 21)", () => {
    renderNav({
      permissions: {
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": true,
      },
      entitlements: {
        "people.directory": false,
        "people.households": true,
      },
    });

    expect(screen.queryByText("Family Records")).toBeNull();
  });

  it("hides Family Records when caller lacks people.households (Pin 21)", () => {
    renderNav({
      permissions: {
        "people.view": true,
        "people.manage": false,
        "people.restricted.read": false,
      },
      entitlements: {
        "people.directory": false,
        "people.households": false,
      },
    });

    expect(screen.queryByText("Family Records")).toBeNull();
  });

  it("hides Family Records when caller lacks people.view (Pin 21)", () => {
    renderNav({
      permissions: {
        "people.view": false,
        "people.manage": false,
        "people.restricted.read": false,
      },
      entitlements: {
        "people.directory": false,
        "people.households": true,
      },
    });

    expect(screen.queryByText("Family Records")).toBeNull();
  });

  it("renders Engagement and service-times child with pack plural when caller has module.engagement and service_times.manage", () => {
    const plural = terminology("engagement.service_times").plural;
    renderNav({
      permissions: {
        "service_times.manage": true,
      },
      entitlements: {
        "module.engagement": true,
      },
    });

    expect(screen.getByText("Engagement")).toBeTruthy();
    const link = screen.getByRole("link", { name: plural });
    expect(link).toBeTruthy();
    expect(link.getAttribute("href")).toBe("/engagement/service-times");
  });

  it("hides Engagement parent and child when caller has module.engagement but lacks service_times.manage (Pin 26)", () => {
    const plural = terminology("engagement.service_times").plural;
    renderNav({
      permissions: {
        "service_times.manage": false,
      },
      entitlements: {
        "module.engagement": true,
      },
    });

    expect(screen.queryByText("Engagement")).toBeNull();
    expect(screen.queryByRole("link", { name: plural })).toBeNull();
  });

  it("hides Engagement parent and child when caller has service_times.manage but lacks module.engagement", () => {
    const plural = terminology("engagement.service_times").plural;
    renderNav({
      permissions: {
        "service_times.manage": true,
      },
      entitlements: {
        "module.engagement": false,
      },
    });

    expect(screen.queryByText("Engagement")).toBeNull();
    expect(screen.queryByRole("link", { name: plural })).toBeNull();
  });

  it("renders Bulletins under Engagement when caller has bulletins.manage and module.engagement", () => {
    renderNav({
      permissions: { "bulletins.manage": true },
      entitlements: { "module.engagement": true },
    });
    expect(screen.getByText("Engagement")).toBeTruthy();
    const link = screen.getByRole("link", { name: "Bulletins" });
    expect(link.getAttribute("href")).toBe("/engagement/bulletins");
    expect(
      screen.queryByRole("link", { name: terminology("engagement.service_times").plural }),
    ).toBeNull();
  });

  it("keeps Mass Times and Bulletins separate: each needs its own permission", () => {
    renderNav({
      permissions: { "service_times.manage": true, "bulletins.manage": false },
      entitlements: { "module.engagement": true },
    });
    expect(screen.queryByRole("link", { name: "Bulletins" })).toBeNull();
    expect(
      screen.getByRole("link", { name: terminology("engagement.service_times").plural }),
    ).toBeTruthy();
  });

  it("hides Bulletins when caller lacks bulletins.manage, even with the entitlement", () => {
    renderNav({
      permissions: { "service_times.manage": true, "bulletins.manage": false },
      entitlements: { "module.engagement": true },
    });
    expect(screen.queryByRole("link", { name: "Bulletins" })).toBeNull();
    cleanup();
    renderNav({
      permissions: { "bulletins.manage": false },
      entitlements: { "module.engagement": true },
    });
    expect(screen.queryByText("Engagement")).toBeNull();
  });

  it("still shows Bulletins, which then shows the upgrade prompt, when the community lacks module.engagement", () => {
    renderNav({
      permissions: { "bulletins.manage": true },
      entitlements: { "module.engagement": false },
    });
    expect(screen.getByRole("link", { name: "Bulletins" }).getAttribute("href")).toBe(
      "/engagement/bulletins",
    );
    expect(
      screen.queryByRole("link", { name: terminology("engagement.service_times").plural }),
    ).toBeNull();
  });

  it("pin 76: shows Notice Board for either permission, and hides it for neither", () => {
    for (const permissions of [
      { "notices.manage": true },
      { "notices.approve": true },
      { "notices.manage": true, "notices.approve": true },
    ]) {
      const { unmount } = renderNav({ permissions, entitlements: { "module.engagement": true } });
      expect(screen.getByText("Engagement")).toBeTruthy();
      expect(screen.getByRole("link", { name: "Notice Board" }).getAttribute("href")).toBe(
        "/engagement/notices",
      );
      unmount();
    }
    renderNav({
      permissions: { "notices.manage": false, "notices.approve": false },
      entitlements: { "module.engagement": true },
    });
    expect(screen.queryByRole("link", { name: "Notice Board" })).toBeNull();
    expect(screen.queryByText("Engagement")).toBeNull();
  });

  it("pin 76: still shows Notice Board, which then shows the upgrade prompt, without module.engagement", () => {
    renderNav({
      permissions: { "notices.approve": true },
      entitlements: { "module.engagement": false },
    });
    expect(screen.getByRole("link", { name: "Notice Board" }).getAttribute("href")).toBe(
      "/engagement/notices",
    );
  });

  it("pin 76: the Engagement items are in the frozen order: Bulletins, Notice Board, Mass Times", () => {
    renderNav({
      permissions: {
        "bulletins.manage": true,
        "notices.manage": true,
        "service_times.manage": true,
      },
      entitlements: { "module.engagement": true },
    });
    const links = screen.getAllByRole("link").map((link) => link.textContent);
    expect(links.slice(0, 4)).toEqual([
      "Dashboard",
      "Bulletins",
      "Notice Board",
      terminology("engagement.service_times").plural,
    ]);
  });

  it("keeps Notice Board apart from Bulletins and Mass Times: each needs its own permission", () => {
    renderNav({
      permissions: { "notices.manage": true, "bulletins.manage": false },
      entitlements: { "module.engagement": true },
    });
    expect(screen.getByRole("link", { name: "Notice Board" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Bulletins" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: terminology("engagement.service_times").plural }),
    ).toBeNull();
  });

  it("pin 112: shows Events for events.manage, hides it otherwise, and places Engagement items in frozen order Bulletins, Events, Notice Board, Mass Times", () => {
    renderNav({
      permissions: { "events.manage": true },
      entitlements: { "module.engagement": true },
    });
    expect(screen.getByText("Engagement")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Events" }).getAttribute("href")).toBe(
      "/engagement/events",
    );
    expect(screen.queryByRole("link", { name: "Bulletins" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Notice Board" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: terminology("engagement.service_times").plural }),
    ).toBeNull();
    cleanup();

    renderNav({
      permissions: { "events.manage": false, "notices.manage": true },
      entitlements: { "module.engagement": true },
    });
    expect(screen.queryByRole("link", { name: "Events" })).toBeNull();
    cleanup();

    renderNav({
      permissions: { "events.manage": true },
      entitlements: { "module.engagement": false },
    });
    expect(screen.getByRole("link", { name: "Events" }).getAttribute("href")).toBe(
      "/engagement/events",
    );
    cleanup();

    renderNav({
      permissions: {
        "bulletins.manage": true,
        "events.manage": true,
        "notices.manage": true,
        "service_times.manage": true,
      },
      entitlements: { "module.engagement": true },
    });
    const links = screen.getAllByRole("link").map((link) => link.textContent);
    expect(links.slice(0, 5)).toEqual([
      "Dashboard",
      "Bulletins",
      "Events",
      "Notice Board",
      terminology("engagement.service_times").plural,
    ]);
  });

  it("findActiveId selects events on /engagement/events", () => {
    const items = [
      {
        id: "engagement",
        label: "Engagement",
        children: [
          { id: "bulletins", label: "Bulletins", href: "/engagement/bulletins" },
          { id: "events", label: "Events", href: "/engagement/events" },
          { id: "notices", label: "Notice Board", href: "/engagement/notices" },
          { id: "service-times", label: "Mass Times", href: "/engagement/service-times" },
        ],
      },
    ];
    expect(findActiveId(items, [], "/engagement/events")).toBe("events");
  });

  it("findActiveId selects notices on /engagement/notices", () => {
    const items = [
      {
        id: "engagement",
        label: "Engagement",
        children: [
          { id: "bulletins", label: "Bulletins", href: "/engagement/bulletins" },
          { id: "notices", label: "Notice Board", href: "/engagement/notices" },
          { id: "service-times", label: "Mass Times", href: "/engagement/service-times" },
        ],
      },
    ];
    expect(findActiveId(items, [], "/engagement/notices")).toBe("notices");
  });

  it("findActiveId selects bulletins on /engagement/bulletins", () => {
    const items = [
      {
        id: "engagement",
        label: "Engagement",
        children: [
          { id: "service-times", label: "Mass Times", href: "/engagement/service-times" },
          { id: "bulletins", label: "Bulletins", href: "/engagement/bulletins" },
        ],
      },
    ];
    expect(findActiveId(items, [], "/engagement/bulletins")).toBe("bulletins");
  });

  it("shows Security after Users & Roles to every signed-in user, whatever their permissions", () => {
    const callers = [
      {},
      {
        permissions: {
          "people.view": true,
          "people.manage": true,
          "people.restricted.read": true,
          "people.delete": true,
          "service_times.manage": true,
        },
        entitlements: {
          "people.directory": true,
          "people.households": true,
          "module.engagement": true,
        },
      },
    ];
    for (const access of callers) {
      const { unmount } = renderNav(access);
      const links = screen.getAllByRole("link").map((link) => link.textContent);
      // Security is one more child of Settings, right after Users & Roles. Nothing else moves.
      expect(links.slice(links.indexOf("General Settings"))).toEqual([
        "General Settings",
        "Users & Roles",
        "Security",
        "Module Toggles",
      ]);
      expect(screen.getByRole("link", { name: "Security" }).getAttribute("href")).toBe(
        "/settings/security",
      );
      unmount();
    }
  });

  it("lists Mobile app under Settings only for a caller holding settings.manage", () => {
    const without = renderNav();
    expect(screen.queryByRole("link", { name: "Mobile app" })).toBeNull();
    without.unmount();
    renderNav({ permissions: { "settings.manage": true } });
    expect(screen.getByRole("link", { name: "Mobile app" }).getAttribute("href")).toBe(
      "/settings/mobile-app",
    );
  });

  it("findActiveId selects security on /settings/security", () => {
    const footer = [
      {
        id: "settings",
        label: "Settings",
        children: [
          { id: "users-roles", label: "Users & Roles", href: "/settings/users" },
          { id: "security", label: "Security", href: "/settings/security" },
        ],
      },
    ];
    expect(findActiveId([], footer, "/settings/security")).toBe("security");
  });

  it("findActiveId selects service-times on /engagement/service-times", () => {
    const plural = terminology("engagement.service_times").plural;
    const items = [
      {
        id: "engagement",
        label: "Engagement",
        children: [
          {
            id: "service-times",
            label: plural,
            href: "/engagement/service-times",
          },
        ],
      },
    ];
    expect(findActiveId(items, [], "/engagement/service-times")).toBe("service-times");
  });
});

describe("AdminNav Groups item", () => {
  const entitled = {
    permissions: { "people.view": true },
    entitlements: { "people.directory": true, "groups.basic": true },
  };

  it("shows Groups under Contacts & Members for a caller with groups.basic and people.view", () => {
    renderNav(entitled);

    const links = screen.getAllByRole("link").map((link) => link.textContent);
    expect(links.slice(links.indexOf("All Contacts"), links.indexOf("All Contacts") + 2)).toEqual([
      "All Contacts",
      "Groups",
    ]);
    expect(screen.getByRole("link", { name: "Groups" }).getAttribute("href")).toBe("/groups");
  });

  it("pin u4: hides Groups when the community lacks groups.basic", () => {
    renderNav({
      permissions: { "people.view": true },
      entitlements: { "people.directory": true, "groups.basic": false },
    });

    expect(screen.getByRole("link", { name: "All Contacts" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Groups" })).toBeNull();
  });

  it("hides Groups when the caller lacks people.view", () => {
    renderNav({
      permissions: { "people.view": false, "people.manage": true, "groups.manage": true },
      entitlements: { "people.directory": true, "groups.basic": true },
    });

    expect(screen.queryByRole("link", { name: "Groups" })).toBeNull();
  });

  it("shows Groups, and not All Contacts, when only groups.basic is on", () => {
    renderNav({
      permissions: { "people.view": true },
      entitlements: { "people.directory": false, "groups.basic": true },
    });

    expect(screen.getByRole("link", { name: "Groups" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "All Contacts" })).toBeNull();
  });
});

describe("AdminNav: Enquiries and Forms (pin 86)", () => {
  function links(): string[] {
    return screen.queryAllByRole("link").map((link) => link.textContent ?? "");
  }

  it("shows Enquiries under Dashboard and Forms in its frozen place for a person who holds both", () => {
    renderNav({
      permissions: { "forms.manage": true, "enquiries.view": true },
      entitlements: { "module.forms": true },
    });
    const shown = links();
    expect(shown).toContain("Enquiries");
    expect(shown).toContain("Forms");
    expect(shown.indexOf("Dashboard")).toBeLessThan(shown.indexOf("Enquiries"));
    expect(screen.getByRole("link", { name: "Enquiries" }).getAttribute("href")).toBe("/enquiries");
    expect(screen.getByRole("link", { name: "Forms" }).getAttribute("href")).toBe("/forms");
  });

  it("hides Forms without forms.manage and Enquiries without enquiries.view", () => {
    renderNav({
      permissions: { "enquiries.view": true },
      entitlements: { "module.forms": true },
    });
    expect(links()).toContain("Enquiries");
    expect(links()).not.toContain("Forms");
    cleanup();
    renderNav({
      permissions: { "forms.manage": true },
      entitlements: { "module.forms": true },
    });
    expect(links()).toContain("Forms");
    expect(links()).not.toContain("Enquiries");
  });

  it("shows neither without a forms permission, even when the community has module.forms", () => {
    renderNav({ entitlements: { "module.forms": true } });
    expect(links()).not.toContain("Forms");
    expect(links()).not.toContain("Enquiries");
  });

  it("still lists them for a permission holder in an unentitled community: the page shows the upgrade prompt", () => {
    renderNav({
      permissions: { "forms.manage": true, "enquiries.view": true },
      entitlements: { "module.forms": false },
    });
    expect(links()).toContain("Forms");
    expect(links()).toContain("Enquiries");
  });

  it("marks Forms active on /forms and Enquiries on /enquiries", () => {
    const items = [
      { id: "enquiries", label: "Enquiries", href: "/enquiries" },
      { id: "forms", label: "Forms", href: "/forms" },
    ];
    expect(findActiveId(items, [], "/forms")).toBe("forms");
    expect(findActiveId(items, [], "/enquiries")).toBe("enquiries");
  });
});

describe("AdminNav: Communication", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows Broadcast Messages to a person with broadcasts.send, after Forms and before Giving", () => {
    renderNav({
      permissions: { "broadcasts.send": true, "forms.manage": true, "giving.view": true },
    });
    const link = screen.getByRole("link", { name: "Broadcast Messages" });
    expect(link.getAttribute("href")).toBe("/communication/broadcasts");
    const following = Node.DOCUMENT_POSITION_FOLLOWING;
    const forms = screen.getByRole("link", { name: "Forms" });
    expect(
      forms.compareDocumentPosition(screen.getByText("Communication")) & following,
    ).toBeTruthy();
    expect(link.compareDocumentPosition(screen.getByText("Giving")) & following).toBeTruthy();
  });

  it("hides Communication without broadcasts.send", () => {
    renderNav({ entitlements: { "communications.email": true } });
    expect(screen.queryByText("Communication")).toBeNull();
    expect(screen.queryByRole("link", { name: "Broadcast Messages" })).toBeNull();
  });
});

describe("AdminNav: Volunteers", () => {
  afterEach(() => {
    cleanup();
  });

  it("lists Volunteers on volunteers.manage alone, with or without the plan key", () => {
    renderNav({ permissions: { "volunteers.manage": true } });
    expect(screen.getByRole("link", { name: "Volunteers" }).getAttribute("href")).toBe(
      "/volunteers",
    );
  });

  it("hides Volunteers without volunteers.manage", () => {
    renderNav({ entitlements: { "module.volunteers": true } });
    expect(screen.queryByRole("link", { name: "Volunteers" })).toBeNull();
  });
});

describe("AdminNav: Records", () => {
  afterEach(() => {
    cleanup();
  });

  it("lists Records on records.manage alone, with or without the plan key", () => {
    renderNav({ permissions: { "records.manage": true } });
    expect(screen.getByRole("link", { name: "Records" }).getAttribute("href")).toBe("/records");
  });

  it("hides Records without records.manage", () => {
    renderNav({ entitlements: { "module.records": true } });
    expect(screen.queryByRole("link", { name: "Records" })).toBeNull();
  });
});
