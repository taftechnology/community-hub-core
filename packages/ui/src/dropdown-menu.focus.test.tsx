import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { DropdownMenu } from "./dropdown-menu";

// Alone in its file: Base UI keeps a document-wide record of earlier focus, so a menu opened
// in another test in the same file can hide a regression in where focus lands after Escape.
describe("DropdownMenu focus", () => {
  it("closes on Escape and returns focus to the trigger", async () => {
    render(
      <DropdownMenu
        triggerLabel="Row actions"
        items={[
          { label: "Edit", onSelect: () => {} },
          { label: "Archive", onSelect: () => {}, destructive: true },
        ]}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Row actions" });
    trigger.focus();
    fireEvent.click(trigger);
    const edit = await screen.findByRole("menuitem", { name: "Edit" });
    // Base UI moves focus into the menu after it opens, not in the same tick, so wait for it.
    await waitFor(() => expect(document.activeElement).toBe(edit));
    fireEvent.keyDown(edit, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // Focus returns to the trigger once the menu has finished unmounting; wait for that rather
    // than sleeping a fixed time, which a loaded machine can outrun.
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});
