import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";

import { StatCard } from "./stat-card";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

describe("StatCard a11y", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode in the normal, zero and loading states`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <StatCard label="Active groups" value={12} hint="Across all categories" tone="teal" />
          <StatCard label="Archived groups" value={0} />
          <StatCard label="Members" value={5} loading />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });
  }
});
