import { cleanup, render } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { PrintSheet } from "./print-sheet.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

describe("PrintSheet a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <PrintSheet>
          <h1>Enquiry</h1>
          <p>Body</p>
        </PrintSheet>,
      );
      expect((await axe.run(container, AXE_OPTIONS)).violations).toEqual([]);
    });
  }
});
