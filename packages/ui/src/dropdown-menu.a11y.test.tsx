import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { UnnamedMenuTrigger } from "./a11y-fixtures/unnamed-menu-trigger";
import { DropdownMenu } from "./dropdown-menu";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const ITEMS = [
  { label: "Edit", onSelect: () => {} },
  { separator: true as const },
  { label: "Archive", onSelect: () => {}, destructive: true },
];

afterEach(cleanup);

describe("DropdownMenu a11y", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode closed and open`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(<DropdownMenu triggerLabel="Row actions" items={ITEMS} />);
      const closed = await axe.run(container, AXE_OPTIONS);
      expect(closed.violations).toEqual([]);

      fireEvent.click(screen.getByRole("button", { name: "Row actions" }));
      const popup = await screen.findByRole("menu");
      const open = await axe.run([container, popup], AXE_OPTIONS);
      expect(open.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });
  }

  it("flags a menu trigger without an accessible name (must-fail fixture)", async () => {
    const { container } = render(<UnnamedMenuTrigger />);
    const results = await axe.run(container, AXE_OPTIONS);
    expect(results.violations.map((v) => v.id)).toContain("button-name");
  });
});

describe("DropdownMenu popup and page landmarks", () => {
  it("keeps the open menu inside the landmark its trigger is in", async () => {
    const view = render(
      <main>
        <h1>People</h1>
        <DropdownMenu triggerLabel="Row actions" items={ITEMS} />
      </main>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Row actions" }));
    const popup = await screen.findByRole("menu");
    const results = await axe.run(document.body, {
      runOnly: { type: "rule", values: ["region"] },
    });
    expect(results.violations).toEqual([]);
    expect(popup.closest("main")).not.toBeNull();
    view.unmount();
  });
});
