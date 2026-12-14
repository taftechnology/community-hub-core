import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { DonutChart, type DonutChartItem } from "./donut-chart.js";

const ITEMS: DonutChartItem[] = [
  { label: "Attending", value: 4, tone: "green" },
  { label: "Pending", value: 2, tone: "amber" },
  { label: "Maybe", value: 1, tone: "blue" },
  { label: "Declined", value: 0, tone: "rose" },
];

describe("DonutChart", () => {
  afterEach(() => {
    cleanup();
  });

  it("pin 111: renders a legend with each item label and count as text and an img accessible name so colour is never the only signal", () => {
    const { container } = render(
      <DonutChart items={ITEMS} title="RSVP status distribution" emptyLabel="No RSVP data" />,
    );

    expect(screen.getByText("RSVP status distribution")).toBeDefined();
    const chart = screen.getByRole("img", {
      name: "Attending 4, Pending 2, Maybe 1, Declined 0",
    });
    expect(chart.tagName.toLowerCase()).toBe("svg");

    const legend = container.querySelector("[data-slot='donut-chart-legend']");
    expect(legend).not.toBeNull();
    expect(legend?.textContent).toContain("Attending");
    expect(legend?.textContent).toContain("4");
    expect(legend?.textContent).toContain("Pending");
    expect(legend?.textContent).toContain("2");
    expect(legend?.textContent).toContain("Maybe");
    expect(legend?.textContent).toContain("1");
    expect(legend?.textContent).toContain("Declined");
    expect(legend?.textContent).toContain("0");
  });

  it("uses existing tone tokens for segments and legend swatches with no raw colours", () => {
    const { container } = render(
      <DonutChart items={ITEMS} title="RSVP status distribution" emptyLabel="No RSVP data" />,
    );
    const segments = container.querySelectorAll("[data-slot='donut-chart-segment']");
    expect(segments).toHaveLength(3);
    expect(segments[0]?.getAttribute("class")).toContain("stroke-tone-green-ink");
    expect(segments[1]?.getAttribute("class")).toContain("stroke-tone-amber-ink");
    expect(segments[2]?.getAttribute("class")).toContain("stroke-tone-blue-ink");

    const swatches = container.querySelectorAll("[data-slot='donut-chart-swatch']");
    expect(swatches).toHaveLength(4);
    expect(swatches[0]?.className).toContain("bg-tone-green-ink");
    expect(swatches[3]?.className).toContain("bg-tone-rose-ink");
  });

  it("shows emptyLabel when total is 0 or items are empty", () => {
    const { container, rerender } = render(
      <DonutChart
        items={ITEMS.map((item) => ({ ...item, value: 0 }))}
        title="RSVP status distribution"
        emptyLabel="No RSVP data"
      />,
    );
    expect(screen.getByText("RSVP status distribution")).toBeDefined();
    expect(screen.getByText("No RSVP data")).toBeDefined();
    expect(screen.getByRole("img", { name: "No RSVP data" })).toBeDefined();
    expect(container.querySelectorAll("[data-slot='donut-chart-segment']")).toHaveLength(0);
    expect(container.querySelector("[data-slot='donut-chart-legend']")).toBeNull();

    rerender(<DonutChart items={[]} title="RSVP status distribution" emptyLabel="No RSVP data" />);
    expect(screen.getByText("No RSVP data")).toBeDefined();
  });

  it("applies the optional size prop to the SVG dimensions", () => {
    render(
      <DonutChart
        items={ITEMS}
        title="RSVP status distribution"
        emptyLabel="No RSVP data"
        size={200}
      />,
    );
    const chart = screen.getByRole("img");
    expect(chart.getAttribute("width")).toBe("200");
    expect(chart.getAttribute("height")).toBe("200");
    expect(chart.getAttribute("viewBox")).toBe("0 0 200 200");
  });
});
