import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it, vi } from "vitest";

import { AppSidebar, type SidebarItem } from "./app-sidebar";
import { Drawer } from "./drawer";

const FROZEN_ITEMS: SidebarItem[] = [
  { id: "dashboard", label: "Dashboard", href: "/dashboard" },
  { id: "enquiries", label: "Enquiries", href: "/enquiries" },
  { id: "engagement", label: "Engagement", href: "/engagement" },
  {
    id: "contacts-members",
    label: "Contacts & Members",
    children: [{ id: "all-contacts", label: "All Contacts", href: "/contacts" }],
  },
  { id: "family-records", label: "Family Records", href: "/families" },
  { id: "membership", label: "Membership", href: "/membership" },
  { id: "records", label: "Records", href: "/records" },
  { id: "certifications", label: "Certifications", href: "/certifications" },
  { id: "volunteers", label: "Volunteers", href: "/volunteers" },
  { id: "forms", label: "Forms", href: "/forms" },
  { id: "communication", label: "Communication", href: "/communication" },
  { id: "mobile-app", label: "Mobile App", href: "/mobile-app" },
  { id: "website-cms", label: "Website & CMS", href: "/website" },
  { id: "donations", label: "Donations", href: "/donations" },
  { id: "ecommerce", label: "E-commerce", href: "/ecommerce" },
];

const FOOTER_ITEMS: SidebarItem[] = [
  {
    id: "settings",
    label: "Settings",
    children: [
      { id: "general-settings", label: "General Settings", href: "/settings/general" },
      { id: "users-roles", label: "Users & Roles", href: "/settings/roles" },
      { id: "module-toggles", label: "Module Toggles", href: "/settings/modules" },
    ],
  },
];

describe("AppSidebar", () => {
  it("renders 16 fixture items in exact input order for links and spans", () => {
    const sixteenItems: SidebarItem[] = [
      { id: "1", label: "Item 1", href: "/1" },
      { id: "2", label: "Item 2", href: "/2" },
      { id: "3", label: "Item 3", href: "/3" },
      { id: "4", label: "Item 4", href: "/4" },
      { id: "5", label: "Item 5", href: "/5" },
      { id: "6", label: "Item 6", href: "/6" },
      { id: "7", label: "Item 7", href: "/7" },
      { id: "8", label: "Item 8", href: "/8" },
      { id: "9", label: "Item 9", href: "/9" },
      { id: "10", label: "Item 10", href: "/10" },
      { id: "11", label: "Item 11", href: "/11" },
      { id: "12", label: "Item 12", href: "/12" },
      { id: "13", label: "Item 13", href: "/13" },
      { id: "14", label: "Item 14", href: "/14" },
      { id: "15", label: "Item 15", href: "/15" },
      { id: "16", label: "Item 16", href: "/16" },
    ];

    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={sixteenItems}
        footer={[]}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const renderedTexts = Array.from(
      container.querySelectorAll("nav a, nav span[data-slot='nav-label']"),
    ).map((el) => el.textContent?.trim());

    const expectedLabels = sixteenItems.map((item) => item.label);
    expect(renderedTexts).toEqual(expectedLabels);
  });

  it("applies aria-current='page' only on activeId", () => {
    render(
      <AppSidebar
        siteTitle="Community Hub"
        items={FROZEN_ITEMS}
        footer={FOOTER_ITEMS}
        activeId="family-records"
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const currentLinks = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");
    expect(currentLinks).toHaveLength(1);
    expect(currentLinks[0]?.textContent).toContain("Family Records");
  });

  it("includes touch:min-h-(--ch-size-touch) on parent and child rows for touch screens", () => {
    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={FROZEN_ITEMS}
        footer={FOOTER_ITEMS}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const rows = container.querySelectorAll("nav a, nav span[data-slot='nav-label']");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.className).toContain("touch:min-h-(--ch-size-touch)");
    }
  });

  it("shows no headings on a 7-row fixture", () => {
    const sevenRows: SidebarItem[] = [
      { id: "1", label: "Row 1", href: "/1", heading: "People" },
      { id: "2", label: "Row 2", href: "/2", heading: "People" },
      { id: "3", label: "Row 3", href: "/3", heading: "People" },
      { id: "4", label: "Row 4", href: "/4", heading: "Outreach" },
      { id: "5", label: "Row 5", href: "/5", heading: "Outreach" },
      { id: "6", label: "Row 6", href: "/6", heading: "Money" },
      { id: "7", label: "Row 7", href: "/7", heading: "Money" },
    ];

    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={sevenRows}
        footer={[]}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const headings = container.querySelectorAll("[data-slot='nav-heading']");
    expect(headings.length).toBe(0);
    expect(screen.queryByText("People")).toBeNull();
    expect(screen.queryByText("Outreach")).toBeNull();
    expect(screen.queryByText("Money")).toBeNull();
  });

  it("shows headings on an 8-row fixture with items 4-9 (People), 10-13 (Outreach), 14-15 (Money)", () => {
    const sixteenItems: SidebarItem[] = [
      { id: "0", label: "Item 0", href: "/0" },
      { id: "1", label: "Item 1", href: "/1" },
      { id: "2", label: "Item 2", href: "/2" },
      { id: "3", label: "Item 3", href: "/3" },
      { id: "4", label: "Item 4", href: "/4", heading: "People" },
      { id: "5", label: "Item 5", href: "/5", heading: "People" },
      { id: "6", label: "Item 6", href: "/6", heading: "People" },
      { id: "7", label: "Item 7", href: "/7", heading: "People" },
      { id: "8", label: "Item 8", href: "/8", heading: "People" },
      { id: "9", label: "Item 9", href: "/9", heading: "People" },
      { id: "10", label: "Item 10", href: "/10", heading: "Outreach" },
      { id: "11", label: "Item 11", href: "/11", heading: "Outreach" },
      { id: "12", label: "Item 12", href: "/12", heading: "Outreach" },
      { id: "13", label: "Item 13", href: "/13", heading: "Outreach" },
      { id: "14", label: "Item 14", href: "/14", heading: "Money" },
      { id: "15", label: "Item 15", href: "/15", heading: "Money" },
    ];

    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={sixteenItems}
        footer={[]}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const headings = Array.from(container.querySelectorAll("[data-slot='nav-heading']")).map((el) =>
      el.textContent?.trim(),
    );

    expect(headings).toEqual(["People", "Outreach", "Money"]);

    // Items order remains unchanged
    const links = Array.from(container.querySelectorAll("nav a")).map((el) =>
      el.textContent?.trim(),
    );
    expect(links).toEqual(sixteenItems.map((item) => item.label));
  });

  it("does not count footer items toward the 8 rows needed for headings", () => {
    const sevenRows: SidebarItem[] = [
      { id: "1", label: "Row 1", href: "/1", heading: "People" },
      { id: "2", label: "Row 2", href: "/2", heading: "People" },
      { id: "3", label: "Row 3", href: "/3", heading: "People" },
      { id: "4", label: "Row 4", href: "/4", heading: "Outreach" },
      { id: "5", label: "Row 5", href: "/5", heading: "Outreach" },
      { id: "6", label: "Row 6", href: "/6", heading: "Money" },
      { id: "7", label: "Row 7", href: "/7", heading: "Money" },
    ];

    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={sevenRows}
        footer={FOOTER_ITEMS}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const headings = container.querySelectorAll("[data-slot='nav-heading']");
    expect(headings.length).toBe(0);
  });

  it("calls renderLink for every item and child with an href", () => {
    const renderLink = vi.fn((item, props) => (
      <a href={item.href} {...props}>
        {item.label}
      </a>
    ));

    render(
      <AppSidebar
        siteTitle="Community Hub"
        items={FROZEN_ITEMS}
        footer={FOOTER_ITEMS}
        renderLink={renderLink}
      />,
    );

    // Items without href (like Contacts & Members and Settings group labels) are spans
    expect(screen.getByText("Contacts & Members").tagName).toBe("SPAN");
    expect(screen.getByText("Settings").tagName).toBe("SPAN");

    // Children with href (All Contacts, General Settings, etc.) call renderLink
    expect(renderLink).toHaveBeenCalledWith(
      expect.objectContaining({ id: "all-contacts", href: "/contacts" }),
      expect.anything(),
    );
    expect(renderLink).toHaveBeenCalledWith(
      expect.objectContaining({ id: "general-settings", href: "/settings/general" }),
      expect.anything(),
    );
  });

  it("renders nothing with disabled or aria-disabled", () => {
    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={FROZEN_ITEMS}
        footer={FOOTER_ITEMS}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    expect(container.querySelectorAll("[disabled]")).toHaveLength(0);
    expect(container.querySelectorAll("[aria-disabled='true']")).toHaveLength(0);
  });

  it("renders the root nav with aria-label='Admin' and sidebar colors", () => {
    const { container } = render(
      <AppSidebar
        siteTitle="Community Hub"
        items={[]}
        footer={[]}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />,
    );

    const nav = container.querySelector("nav");
    expect(nav?.getAttribute("aria-label")).toBe("Admin");
    expect(nav?.className).toContain("bg-sidebar");
    expect(nav?.className).toContain("text-sidebar-foreground");
    expect(nav?.className).not.toContain("dark:");
  });

  describe("groups", () => {
    const sidebar = (activeId?: string) => (
      <AppSidebar
        siteTitle="Community Hub"
        items={FROZEN_ITEMS}
        footer={FOOTER_ITEMS}
        {...(activeId !== undefined ? { activeId } : {})}
        renderLink={(item, props) => (
          <a href={item.href} {...props}>
            {item.label}
          </a>
        )}
      />
    );
    const group = (name: string) => screen.getByRole("button", { name });
    const isShut = (label: string) => screen.getByText(label).closest("[inert]") !== null;

    it("starts open, and closes and opens on click without touching the other groups", () => {
      render(sidebar());
      expect(group("Contacts & Members").getAttribute("aria-expanded")).toBe("true");
      expect(group("Settings").getAttribute("aria-expanded")).toBe("true");
      expect(isShut("All Contacts")).toBe(false);

      fireEvent.click(group("Contacts & Members"));
      expect(group("Contacts & Members").getAttribute("aria-expanded")).toBe("false");
      expect(isShut("All Contacts")).toBe(true);
      expect(isShut("General Settings")).toBe(false);

      fireEvent.click(group("Contacts & Members"));
      expect(group("Contacts & Members").getAttribute("aria-expanded")).toBe("true");
      expect(isShut("All Contacts")).toBe(false);
    });

    it("opens a closed group on arrival at a page inside it, and lets it be closed again", () => {
      const { rerender } = render(sidebar("membership"));
      fireEvent.click(group("Settings"));
      rerender(sidebar("records"));
      expect(isShut("General Settings")).toBe(true);

      rerender(sidebar("users-roles"));
      expect(isShut("General Settings")).toBe(false);

      fireEvent.click(group("Settings"));
      rerender(sidebar("users-roles"));
      expect(isShut("General Settings")).toBe(true);
    });

    it("shows a pointer, keeps the touch height, and drops the movement when asked to", () => {
      render(sidebar());
      const button = group("Settings");
      expect(button.className).toContain("cursor-pointer");
      expect(button.className).toContain("touch:min-h-(--ch-size-touch)");
      for (const el of [button.querySelector("svg"), button.nextElementSibling]) {
        expect(el?.getAttribute("class")).toContain("duration-200");
        expect(el?.getAttribute("class")).toContain("motion-reduce:transition-none");
      }
    });

    it("gives a row without children no button", () => {
      render(sidebar());
      expect(screen.getAllByRole("button")).toHaveLength(2);
    });
  });

  describe("community name", () => {
    const renderLink = (item: SidebarItem, props: { className: string }) => (
      <a href={item.href} {...props}>
        {item.label}
      </a>
    );
    const FOCUSABLE =
      "a[href], button, input, select, textarea, [tabindex], [contenteditable='true']";

    it("renders the name after the nav rows and the footer, with hidden 'Current community:' text", () => {
      const { container } = render(
        <AppSidebar
          siteTitle="Community Hub"
          items={FROZEN_ITEMS}
          footer={FOOTER_ITEMS}
          communityName="St Mary's Parish"
          renderLink={renderLink}
        />,
      );

      const slot = container.querySelector("[data-slot='community-name']");
      expect(slot).not.toBeNull();
      expect(slot?.textContent).toBe("Current community: St Mary's Parish");
      expect(slot?.querySelector(".sr-only")?.textContent).toBe("Current community:");
      expect(slot?.className).toContain("text-sidebar-muted");

      const nav = container.querySelector("nav");
      expect(nav?.lastElementChild).toBe(slot);
      const lastRow = Array.from(
        container.querySelectorAll("nav a, nav span[data-slot='nav-label']"),
      ).at(-1);
      expect(
        lastRow !== undefined &&
          (lastRow.compareDocumentPosition(slot as Element) & Node.DOCUMENT_POSITION_FOLLOWING) !==
            0,
      ).toBe(true);
      expect(screen.getByText("St Mary's Parish", { exact: false })).toBeTruthy();
    });

    it("renders nothing when the name is absent or empty", () => {
      const absent = render(
        <AppSidebar
          siteTitle="Community Hub"
          items={FROZEN_ITEMS}
          footer={FOOTER_ITEMS}
          renderLink={renderLink}
        />,
      );
      expect(absent.container.querySelector("[data-slot='community-name']")).toBeNull();
      expect(screen.queryByText("Current community:")).toBeNull();
      absent.unmount();

      const empty = render(
        <AppSidebar
          siteTitle="Community Hub"
          items={FROZEN_ITEMS}
          footer={FOOTER_ITEMS}
          communityName=""
          renderLink={renderLink}
        />,
      );
      expect(empty.container.querySelector("[data-slot='community-name']")).toBeNull();
      expect(screen.queryByText("Current community:")).toBeNull();
    });

    it("is plain text: not focusable, no aria-label, no role, tab order unchanged", () => {
      const without = render(
        <AppSidebar
          siteTitle="Community Hub"
          items={FROZEN_ITEMS}
          footer={FOOTER_ITEMS}
          renderLink={renderLink}
        />,
      );
      const before = Array.from(without.container.querySelectorAll(FOCUSABLE)).map(
        (el) => el.outerHTML,
      );
      without.unmount();

      const { container } = render(
        <AppSidebar
          siteTitle="Community Hub"
          items={FROZEN_ITEMS}
          footer={FOOTER_ITEMS}
          communityName="St Mary's Parish"
          renderLink={renderLink}
        />,
      );
      const after = Array.from(container.querySelectorAll(FOCUSABLE)).map((el) => el.outerHTML);
      expect(after).toEqual(before);

      const slot = container.querySelector("[data-slot='community-name']");
      expect(slot).not.toBeNull();
      expect(slot?.querySelectorAll(FOCUSABLE)).toHaveLength(0);
      for (const el of [slot, ...(slot?.querySelectorAll("*") ?? [])]) {
        expect(el?.hasAttribute("tabindex")).toBe(false);
        expect(el?.hasAttribute("aria-label")).toBe(false);
        expect(el?.hasAttribute("aria-labelledby")).toBe(false);
        expect(el?.hasAttribute("role")).toBe(false);
      }
    });

    it("shows the name at the bottom of the phone drawer variant too", () => {
      render(
        <Drawer open onOpenChange={() => undefined} label="Menu">
          <AppSidebar
            siteTitle="Community Hub"
            items={FROZEN_ITEMS}
            footer={FOOTER_ITEMS}
            communityName="St Mary's Parish"
            renderLink={renderLink}
          />
        </Drawer>,
      );

      const dialog = screen.getByRole("dialog", { name: "Menu" });
      const slot = dialog.querySelector("[data-slot='community-name']");
      expect(slot?.textContent).toBe("Current community: St Mary's Parish");
      expect(dialog.querySelector("nav")?.lastElementChild).toBe(slot);
    });
  });

  describe("ops options", () => {
    const SIX_ROWS: SidebarItem[] = [
      { id: "directory", label: "Directory", href: "/directory", heading: "Communities" },
      {
        id: "organisations",
        label: "Organisations",
        href: "/organisations",
        heading: "Communities",
      },
      { id: "support", label: "Support requests", href: "/support", heading: "Support" },
      { id: "plans", label: "Plans and prices", href: "/plans", heading: "Support" },
      { id: "operators", label: "Operators", href: "/operators", heading: "Access" },
      { id: "audit", label: "Audit", href: "/audit", heading: "Access" },
    ];
    const renderOps = (extra: Partial<Parameters<typeof AppSidebar>[0]> = {}, items = SIX_ROWS) =>
      render(
        <AppSidebar
          siteTitle="Community Hub operations"
          items={items}
          footer={[]}
          renderLink={(item, props) => (
            <a href={item.href} {...props}>
              {item.label}
            </a>
          )}
          {...extra}
        />,
      );

    it("shows the three headings in order on a 6-row fixture with showGroupHeadings", () => {
      const { container } = renderOps({ showGroupHeadings: true });
      const headings = [...container.querySelectorAll("[data-slot='nav-heading']")].map(
        (el) => el.textContent,
      );
      expect(headings).toEqual(["Communities", "Support", "Access"]);
    });

    it("shows no headings on the same fixture without showGroupHeadings", () => {
      const { container } = renderOps();
      expect(container.querySelectorAll("[data-slot='nav-heading']")).toHaveLength(0);
    });

    it("does not render a heading that has no row under it", () => {
      const { container } = renderOps(
        { showGroupHeadings: true },
        SIX_ROWS.filter((row) => row.heading !== "Support"),
      );
      const headings = [...container.querySelectorAll("[data-slot='nav-heading']")].map(
        (el) => el.textContent,
      );
      expect(headings).toEqual(["Communities", "Access"]);
    });

    it("uses label as the accessible name of the navigation", () => {
      renderOps({ label: "Operations" });
      expect(screen.getByRole("navigation", { name: "Operations" })).toBeTruthy();
      expect(screen.queryByRole("navigation", { name: "Admin" })).toBeNull();
    });

    it("keeps small-capitals headings unless sentenceCaseHeadings is set", () => {
      const { container } = renderOps({ showGroupHeadings: true });
      const before = container.querySelector("[data-slot='nav-heading']");
      expect(before?.className).toContain("uppercase");
      cleanup();
      const next = renderOps({ showGroupHeadings: true, sentenceCaseHeadings: true });
      const after = next.container.querySelector("[data-slot='nav-heading']");
      expect(after?.textContent).toBe("Communities");
      expect(after?.className).not.toContain("uppercase");
    });

    it("cuts the site title off unless wrapSiteTitle is set, which allows two lines", () => {
      const { container } = renderOps();
      const plain = container.querySelector("nav > div > span");
      expect(plain?.className).toContain("truncate");
      cleanup();
      const wrapped = renderOps({ wrapSiteTitle: true });
      const title = wrapped.container.querySelector("nav > div > span");
      expect(title?.textContent).toBe("Community Hub operations");
      expect(title?.className).toContain("line-clamp-2");
      expect(title?.className).not.toContain("truncate");
    });

    it("shows a row's icon before its label when the row has no link", () => {
      const { container } = renderOps({}, [
        {
          id: "group",
          label: "Group",
          icon: <svg data-testid="group-icon" aria-hidden="true" />,
          children: [{ id: "child", label: "Child", href: "/child" }],
        },
      ]);
      const row = container.querySelector("[data-slot='nav-label']");
      expect(row?.firstElementChild?.getAttribute("data-testid")).toBe("group-icon");
      expect(row?.textContent).toBe("Group");
    });

    it("leaves a link row's icon to renderLink and passes it in the item", () => {
      const seen: SidebarItem[] = [];
      renderOps(
        {
          renderLink: (item, props) => {
            seen.push(item);
            return (
              <a href={item.href} {...props}>
                {item.icon}
                {item.label}
              </a>
            );
          },
        },
        [
          {
            id: "directory",
            label: "Directory",
            href: "/directory",
            icon: <svg data-testid="dir-icon" aria-hidden="true" />,
          },
        ],
      );
      const link = screen.getByRole("link", { name: "Directory" });
      expect(link.firstElementChild?.getAttribute("data-testid")).toBe("dir-icon");
      expect(seen[0]?.icon).toBeTruthy();
    });

    it("passes axe with headings and a custom label", async () => {
      const { container } = renderOps({ showGroupHeadings: true, label: "Operations" });
      const results = await axe.run(container, {
        rules: { "color-contrast": { enabled: false } },
      });
      expect(results.violations).toEqual([]);
    });
  });
});
