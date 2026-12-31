import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { DropdownMenu } from "./dropdown-menu";

// The menu drawn inside the page's main landmark. Alone in its file, for the reason given in
// dropdown-menu.focus.test.tsx.
describe("DropdownMenu focus inside main", () => {
  it("returns focus to the trigger after an item is chosen", async () => {
    const onSelect = vi.fn();
    render(
      <main>
        <DropdownMenu triggerLabel="Row actions" items={[{ label: "Edit", onSelect }]} />
      </main>,
    );
    const trigger = screen.getByRole("button", { name: "Row actions" });
    trigger.focus();
    fireEvent.click(trigger);
    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    expect(edit.closest("main")).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(edit));
    fireEvent.click(edit);
    expect(onSelect).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
