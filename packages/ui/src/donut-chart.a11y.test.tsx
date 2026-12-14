import { cleanup, render } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { DonutChart, type DonutChartItem } from "./donut-chart.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const ITEMS: DonutChartItem[] = [
  { label: "Attending", value: 4, tone: "green" },
  { label: "Pending", value: 2, tone: "amber" },
  { label: "Maybe", value: 1, tone: "blue" },
  { label: "Declined", value: 0, tone: "rose" },
];

describe("DonutChart a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode in populated and empty states`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <DonutChart items={ITEMS} title="RSVP status distribution" emptyLabel="No RSVP data" />
          <DonutChart
            items={ITEMS.map((item) => ({ ...item, value: 0 }))}
            title="Empty distribution"
            emptyLabel="No RSVP data"
          />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
    });
  }
});
