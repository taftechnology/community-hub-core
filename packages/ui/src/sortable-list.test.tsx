import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as React from "react";
import { afterEach, describe, expect, it } from "vitest";

import { SortableList, type SortableListItem } from "./sortable-list.js";

const START: SortableListItem[] = [
  { id: "a", label: "Full name" },
  { id: "b", label: "Email" },
  { id: "c", label: "Message" },
];

function Harness({ initial = START }: { initial?: SortableListItem[] }) {
  const [items, setItems] = React.useState(initial);
  return (
    <SortableList
      label="Fields"
      items={items}
      onReorder={(ids) => setItems(ids.map((id) => items.find((item) => item.id === id)!))}
    />
  );
}

const order = () =>
  screen.getAllByRole("listitem").map((li) => li.textContent?.replace(/Move.*$/, "") ?? "");

describe("SortableList", () => {
  afterEach(() => cleanup());

  it("renders a labelled list with Move up and Move down on every item, named for the item", () => {
    render(<Harness />);
    expect(screen.getByRole("list", { name: "Fields" })).toBeDefined();
    for (const item of START) {
      expect(
        screen.getByRole("button", { name: new RegExp(`Move up.*${item.label}`) }),
      ).toBeDefined();
      expect(
        screen.getByRole("button", { name: new RegExp(`Move down.*${item.label}`) }),
      ).toBeDefined();
    }
  });

  it("disables the first item's Move up and the last item's Move down only", () => {
    render(<Harness />);
    expect(
      (screen.getByRole("button", { name: /Move up.*Full name/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /Move down.*Message/ }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: /Move down.*Full name/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
    expect(
      (screen.getByRole("button", { name: /Move up.*Message/ }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("moves an item down and up, reporting the new order of ids", () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: /Move down.*Full name/ }));
    expect(order()).toEqual(["Email", "Full name", "Message"]);
    fireEvent.click(screen.getByRole("button", { name: /Move up.*Message/ }));
    expect(order()).toEqual(["Email", "Message", "Full name"]);
  });

  it("keeps focus on the moved item's button, and on its other button when this one becomes disabled", () => {
    render(<Harness />);
    const down = screen.getByRole("button", { name: /Move down.*Full name/ });
    down.focus();
    fireEvent.click(down);
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: /Move down.*Full name/ }),
    );

    // Full name is now last: its Move down is disabled, so focus moves to its Move up.
    const down2 = screen.getByRole("button", { name: /Move down.*Full name/ });
    fireEvent.click(down2);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /Move up.*Full name/ }));
  });

  it("renders item content beside the buttons and an empty list without buttons", () => {
    const { rerender } = render(
      <SortableList
        label="Fields"
        items={[{ id: "a", label: "Full name", content: <span>Text, required</span> }]}
        onReorder={() => {}}
      />,
    );
    expect(screen.getByText("Text, required")).toBeDefined();
    rerender(<SortableList label="Fields" items={[]} onReorder={() => {}} />);
    expect(screen.queryAllByRole("button")).toEqual([]);
  });
});
