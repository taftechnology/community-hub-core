import { cleanup, render } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { RadioCards, type RadioCardOption } from "./radio-cards.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const OPTIONS: RadioCardOption[] = [
  { value: "physical", label: "Physical location", description: "Hold the event at a venue." },
  { value: "online", label: "Online event", description: "Share a video meeting link." },
  { value: "hybrid", label: "Hybrid", disabled: true },
];

describe("RadioCards a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode in normal, disabled and invalid states`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <RadioCards
            legend="Location type"
            name="loc-a"
            value="physical"
            onChange={() => {}}
            options={OPTIONS}
          />
          <RadioCards
            legend="Disabled location"
            name="loc-b"
            value="online"
            onChange={() => {}}
            options={OPTIONS}
            disabled
            invalid
          />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
    });
  }
});
