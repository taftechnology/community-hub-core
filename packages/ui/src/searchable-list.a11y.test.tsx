import { render } from "@testing-library/react";
import axe from "axe-core";
import { describe, expect, it } from "vitest";

import { UnnamedCheckboxList } from "./a11y-fixtures/unnamed-checkbox-list";
import { SearchableList } from "./searchable-list";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const ITEMS = [
  { id: "p1", label: "Ada Example", hint: "ada@example.invalid" },
  { id: "p2", label: "Ben Sample" },
];

describe("SearchableList a11y", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode in the normal, at-max, empty and loading states`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <SearchableList label="People" items={ITEMS} selected={["p1"]} onChange={() => {}} />
          <SearchableList
            label="At limit"
            items={ITEMS}
            selected={["p1"]}
            max={1}
            onChange={() => {}}
          />
          <SearchableList label="Empty" items={[]} selected={[]} onChange={() => {}} />
          <SearchableList label="Loading" items={[]} selected={[]} loading onChange={() => {}} />
        </div>,
      );
      const results = await axe.run(container, AXE_OPTIONS);
      expect(results.violations).toEqual([]);
      delete document.documentElement.dataset.theme;
    });
  }

  it("flags checkboxes without an accessible name (must-fail fixture)", async () => {
    const { container } = render(<UnnamedCheckboxList />);
    const results = await axe.run(container, AXE_OPTIONS);
    expect(results.violations.map((v) => v.id)).toContain("label");
  });
});
