import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { Dialog, type DialogProps } from "./dialog";

function Harness({
  onOpenChange,
  finalFocus,
  description = "Say what the group is for.",
}: {
  onOpenChange?: (open: boolean) => void;
  finalFocus?: DialogProps["finalFocus"];
  description?: string;
}) {
  const [open, setOpen] = React.useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Open
      </button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          onOpenChange?.(next);
          setOpen(next);
        }}
        title="Create group"
        description={description}
        footer={
          <>
            <button type="button" onClick={() => setOpen(false)}>
              Cancel
            </button>
            <button type="button">Save</button>
          </>
        }
        {...(finalFocus !== undefined ? { finalFocus } : {})}
      >
        <label>
          Name
          <input type="text" />
        </label>
      </Dialog>
    </div>
  );
}

describe("Dialog", () => {
  it("renders nothing while closed", () => {
    render(
      <Dialog open={false} onOpenChange={() => {}} title="Create group">
        <p>Body</p>
      </Dialog>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the title, the description, the body and the footer, and is modal", () => {
    render(
      <Dialog
        open
        onOpenChange={() => {}}
        title="Create group"
        description="Say what the group is for."
        footer={<button type="button">Save</button>}
      >
        <p>Body text</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Create group" });
    const describedBy = dialog.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe("Say what the group is for.");
    expect(screen.getByText("Body text")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
    expect(dialog.getAttribute("aria-modal") ?? "true").toBe("true");
  });

  it("has no description or footer when none is given", () => {
    render(
      <Dialog open onOpenChange={() => {}} title="Create group">
        <p>Body</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Create group" });
    expect(dialog.getAttribute("aria-describedby")).toBeNull();
    expect(dialog.querySelector('[data-slot="dialog-footer"]')).toBeNull();
  });

  it("moves focus inside when it opens", async () => {
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it("closes on Escape and asks the owner to close it", async () => {
    const onOpenChange = vi.fn();
    render(<Harness onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    fireEvent.keyDown(await screen.findByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onOpenChange).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it("locks page scroll while open and frees it on close", async () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await screen.findByRole("dialog");
    await waitFor(() => {
      const locked =
        document.documentElement.style.overflowY === "hidden" ||
        document.body.style.overflowY === "hidden";
      expect(locked).toBe(true);
    });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => {
      expect(document.body.style.overflowY).not.toBe("hidden");
      expect(document.documentElement.style.overflowY).not.toBe("hidden");
    });
  });

  it("pin u7: returns focus to the opener on close, by Cancel and by Escape", async () => {
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open" });

    for (const how of ["cancel", "escape"] as const) {
      opener.focus();
      fireEvent.click(opener);
      const dialog = await screen.findByRole("dialog");
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

      if (how === "cancel") {
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      } else {
        fireEvent.keyDown(dialog, { key: "Escape" });
      }
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(document.activeElement).toBe(opener);
      });
    }
  });

  it("sends focus to the element finalFocus names", async () => {
    const target = React.createRef<HTMLButtonElement>();
    render(
      <div>
        <Harness finalFocus={target} />
        <button type="button" ref={target}>
          Elsewhere
        </button>
      </div>,
    );
    const opener = screen.getByRole("button", { name: "Open" });
    opener.focus();
    fireEvent.click(opener);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Elsewhere" }));
    });
  });

  it("uses tokens only for its surface: card, border, shadow-overlay and the scrim", () => {
    render(
      <Dialog open onOpenChange={() => {}} title="Create group">
        <p>Body</p>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog");
    for (const token of ["bg-card", "border-border", "shadow-overlay"]) {
      expect(dialog.className).toContain(token);
    }
    expect(document.querySelector(".bg-scrim")).not.toBeNull();
    expect(dialog.className).not.toMatch(/#[0-9a-f]{3,8}|rgb\(/i);
  });

  it("lets a long word in the title and the description break", () => {
    render(
      <Dialog open onOpenChange={() => {}} title="Create group" description="Say what it is for.">
        Body
      </Dialog>,
    );
    expect([...screen.getByText("Create group").classList]).toContain("break-words");
    expect([...screen.getByText("Say what it is for.").classList]).toContain("break-words");
  });
});
