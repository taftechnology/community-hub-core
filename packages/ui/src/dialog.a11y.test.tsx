import { render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { Dialog } from "./dialog";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

describe("Dialog a11y", () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode and is named by its title`, async () => {
      document.documentElement.dataset.theme = theme;
      const { unmount } = render(
        <Dialog
          open
          onOpenChange={() => {}}
          title="Add members"
          description="Pick the contacts to add."
          footer={<button type="button">Add selected</button>}
        >
          <label>
            Search contacts
            <input type="search" />
          </label>
        </Dialog>,
      );
      expect(screen.getByRole("dialog", { name: "Add members" })).toBeTruthy();
      const results = await axe.run(document.body, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
      unmount();
    });
  }

  it("flags a dialog body with an unlabelled field (must-fail fixture)", async () => {
    render(
      <Dialog open onOpenChange={() => {}} title="Add members">
        <input type="text" />
      </Dialog>,
    );
    const results = await axe.run(document.body, AXE_OPTIONS);
    expect(results.violations.map((v) => v.id)).toContain("label");
  });
});
