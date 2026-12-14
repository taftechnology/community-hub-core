import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Stepper, type StepperStep } from "./stepper.js";

const STEPS: StepperStep[] = [
  { id: "info", label: "Event info", reachable: true },
  { id: "datetime", label: "Date & time", reachable: true },
  { id: "location", label: "Location & links" },
  { id: "capacity", label: "Capacity & RSVP" },
  { id: "publish", label: "Publish settings" },
];

describe("Stepper", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders an ordered list with the given aria-label and every step number and label as text", () => {
    render(<Stepper steps={STEPS} current="datetime" aria-label="Event steps" />);
    const list = screen.getByRole("list", { name: "Event steps" });
    expect(list.tagName).toBe("OL");
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(5);
    for (let i = 0; i < STEPS.length; i += 1) {
      const step = STEPS[i]!;
      expect(screen.getByText(String(i + 1))).toBeDefined();
      expect(screen.getByText(step.label)).toBeDefined();
    }
  });

  it('pin 111: marks the current step with aria-current="step" and exposes completed and current step screen-reader text', () => {
    const { rerender } = render(
      <Stepper steps={STEPS} current="datetime" aria-label="Event steps" />,
    );
    const items = screen.getAllByRole("listitem");
    expect(items[0]?.getAttribute("aria-current")).toBeNull();
    expect(items[1]?.getAttribute("aria-current")).toBe("step");
    expect(items[2]?.getAttribute("aria-current")).toBeNull();
    expect(items[3]?.getAttribute("aria-current")).toBeNull();
    expect(items[4]?.getAttribute("aria-current")).toBeNull();

    expect(screen.getByText("Step 2 of 5: Date & time")).toBeDefined();
    expect(screen.getByText("Step 2 of 5: Date & time").className).toContain("sr-only");

    const completedText = screen.getByText("Step 1 of 5: Event info, completed");
    expect(completedText.className).toContain("sr-only");
    expect(items[0]?.querySelector("svg")).not.toBeNull();
    expect(items[2]?.textContent).not.toContain("completed");

    rerender(<Stepper steps={STEPS} current="location" aria-label="Event steps" />);
    const updated = screen.getAllByRole("listitem");
    expect(updated[1]?.getAttribute("aria-current")).toBeNull();
    expect(updated[2]?.getAttribute("aria-current")).toBe("step");
    expect(screen.getByText("Step 2 of 5: Date & time, completed")).toBeDefined();
    expect(screen.getByText("Step 3 of 5: Location & links")).toBeDefined();
  });

  it("renders reachable steps as buttons and unreachable steps as plain text", () => {
    const onStepClick = vi.fn();
    render(
      <Stepper
        steps={STEPS}
        current="datetime"
        onStepClick={onStepClick}
        aria-label="Event steps"
      />,
    );

    const infoBtn = screen.getByRole("button", { name: /Event info/ });
    const dateBtn = screen.getByRole("button", { name: /Date & time/ });
    expect(infoBtn.getAttribute("type")).toBe("button");
    expect(dateBtn.getAttribute("type")).toBe("button");

    expect(screen.queryByRole("button", { name: /Location & links/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Capacity & RSVP/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Publish settings/ })).toBeNull();

    fireEvent.click(infoBtn);
    expect(onStepClick).toHaveBeenCalledTimes(1);
    expect(onStepClick).toHaveBeenCalledWith("info");

    fireEvent.click(screen.getByText("Location & links"));
    expect(onStepClick).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard activation on reachable step buttons and handles missing onStepClick", () => {
    render(<Stepper steps={STEPS} current="datetime" aria-label="Event steps" />);
    const infoBtn = screen.getByRole("button", { name: /Event info/ });
    infoBtn.focus();
    expect(document.activeElement).toBe(infoBtn);
    expect(() => fireEvent.click(infoBtn)).not.toThrow();
    expect(infoBtn.className).toContain("min-h-(--ch-size-touch)");
    expect(infoBtn.className).toContain("focus-visible:outline-ring");
  });
});
