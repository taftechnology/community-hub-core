import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { DateRangeFilter } from "./date-range-filter.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

describe("DateRangeFilter a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode, closed, open and in error`, async () => {
      document.documentElement.dataset.theme = theme;
      render(
        <DateRangeFilter label="Date range" value={{ from: "", to: "" }} onApply={() => {}} />,
      );
      expect((await axe.run(document.body, AXE_OPTIONS)).violations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: /Date range/ }));
      expect((await axe.run(document.body, AXE_OPTIONS)).violations).toEqual([]);
      fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-10" } });
      fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-01" } });
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      expect(screen.getByRole("alert")).toBeDefined();
      expect((await axe.run(document.body, AXE_OPTIONS)).violations).toEqual([]);
    });
  }
});
