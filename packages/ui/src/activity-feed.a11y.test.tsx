import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";

import { ActivityFeed } from "./activity-feed";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const ENTRIES = [
  {
    id: "a1",
    type: "Contact",
    action: "Updated",
    title: "Contact details updated",
    occurredAt: new Date(2026, 0, 5, 9, 15),
    who: "A staff member",
  },
];

describe("ActivityFeed a11y", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode with entries, empty and loading`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <ActivityFeed entries={ENTRIES} />
          <ActivityFeed title="Empty" entries={[]} />
          <ActivityFeed title="Loading" entries={[]} loading />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });
  }
});
