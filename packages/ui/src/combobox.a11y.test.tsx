import { fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";

import { UnnamedCombobox } from "./a11y-fixtures/unnamed-combobox";
import { Combobox } from "./combobox";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const OPTIONS = [
  { value: "youth", label: "Youth", hint: "Ages 12 to 18" },
  { value: "choir", label: "Choir" },
];

describe("Combobox a11y", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode closed and open`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <Combobox label="Category" options={OPTIONS} value="" onChange={() => {}} />,
      );
      const closed = await axe.run(container, AXE_OPTIONS);
      expect(closed.violations).toEqual([]);

      const field = screen.getByRole("combobox", { name: "Category" });
      field.focus();
      fireEvent.keyDown(field, { key: "ArrowDown" });
      const popup = await screen.findByRole("listbox");
      const open = await axe.run([container, popup], AXE_OPTIONS);
      expect(open.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });
  }

  it("flags a combobox input without an accessible name (must-fail fixture)", async () => {
    const { container } = render(<UnnamedCombobox />);
    const results = await axe.run(container, AXE_OPTIONS);
    expect(results.violations.map((v) => v.id)).toContain("label");
  });
});
