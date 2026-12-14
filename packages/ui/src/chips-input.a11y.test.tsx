import { cleanup, render } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";

import { ChipsInput } from "./chips-input.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

describe("ChipsInput a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  it("pin 110: passes axe in light and dark mode with chips, invalid and disabled states", async () => {
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.dataset.theme = theme;
      const { container, unmount } = render(
        <div>
          <ChipsInput
            label="Categories"
            value={["Music", "Social"]}
            placeholder="Add a category"
            onChange={() => {}}
          />
          <p id="tags-err">Add at least one tag</p>
          <ChipsInput
            label="Tags"
            value={["Youth"]}
            invalid
            aria-describedby="tags-err"
            onChange={() => {}}
          />
          <ChipsInput label="Locked" value={["Readonly"]} disabled onChange={() => {}} />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
      expect(results.passes.map((entry) => entry.id)).toContain("button-name");
      expect(results.passes.map((entry) => entry.id)).toContain("label");
      unmount();
    }
  });
});
