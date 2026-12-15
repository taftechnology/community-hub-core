import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import axe from "axe-core";
import * as React from "react";
import { afterEach, describe, expect, it } from "vitest";

import { SortableList, type SortableListItem } from "./sortable-list.js";

const AXE_OPTIONS = {
  rules: {
    // Opaque token pairs are validated by @community-hub/check-tokens contrast rules.
    "color-contrast": { enabled: false },
  },
};

const START: SortableListItem[] = [
  { id: "a", label: "Full name" },
  { id: "b", label: "Email" },
  { id: "c", label: "Message" },
];

function Harness() {
  const [items, setItems] = React.useState(START);
  return (
    <SortableList
      label="Fields"
      items={items}
      onReorder={(ids) => setItems(ids.map((id) => items.find((item) => item.id === id)!))}
    />
  );
}

describe("SortableList a11y", () => {
  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  for (const theme of ["light", "dark"] as const) {
    it(`passes axe in ${theme} mode, in the start, moved and empty states`, async () => {
      document.documentElement.dataset.theme = theme;
      const { container } = render(
        <div>
          <Harness />
          <SortableList label="Nothing" items={[]} onReorder={() => {}} />
        </div>,
      );
      expect((await axe.run(container, AXE_OPTIONS)).violations).toEqual([]);
      fireEvent.click(screen.getByRole("button", { name: /Move down.*Full name/ }));
      expect((await axe.run(container, AXE_OPTIONS)).violations).toEqual([]);
    });
  }

  it("pin 87: Move up and Move down are real buttons in the tab order", () => {
    render(<Harness />);
    for (const name of [/Move up.*Email/, /Move down.*Email/]) {
      const button = screen.getByRole("button", { name }) as HTMLButtonElement;
      expect(button.tagName).toBe("BUTTON");
      expect(button.type).toBe("button");
      expect(button.tabIndex).toBe(0);
      button.focus();
      expect(document.activeElement).toBe(button);
    }
  });

  it("pin 87: a move is announced in a polite live region with the new position", () => {
    render(<Harness />);
    const live = document.querySelector("[aria-live]") as HTMLElement;
    expect(live).not.toBeNull();
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: /Move down.*Full name/ }));
    expect(live.textContent).toBe("Full name moved to position 2 of 3");
    fireEvent.click(screen.getByRole("button", { name: /Move up.*Message/ }));
    expect(live.textContent).toBe("Message moved to position 2 of 3");
  });
});
