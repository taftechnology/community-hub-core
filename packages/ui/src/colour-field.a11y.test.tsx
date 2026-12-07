import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";

import { NamelessColourSwatches } from "./a11y-fixtures/nameless-colour-swatches";
import { ColourField } from "./colour-field";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

describe("ColourField a11y", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode with and without a selection`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <ColourField label="Group colour" value="teal" onChange={() => {}} />
          <ColourField label="Other colour" value={null} onChange={() => {}} disabled />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });
  }

  it("flags colour swatches that have no text name (must-fail fixture)", async () => {
    const { container } = render(<NamelessColourSwatches />);
    const results = await axe.run(container, AXE_OPTIONS);
    expect(results.violations.map((v) => v.id)).toContain("aria-toggle-field-name");
  });
});
