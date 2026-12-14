import { cleanup, render } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { Stepper, type StepperStep } from "./stepper.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const STEPS: StepperStep[] = [
  { id: "info", label: "Event info", reachable: true },
  { id: "datetime", label: "Date & time", reachable: true },
  { id: "location", label: "Location & links" },
  { id: "capacity", label: "Capacity & RSVP" },
  { id: "publish", label: "Publish settings" },
];

describe("Stepper a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode with completed, current and unreachable steps`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <Stepper
          steps={STEPS}
          current="datetime"
          onStepClick={() => {}}
          aria-label="Create event steps"
        />,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
    });
  }
});
