import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { PrintSheet } from "./print-sheet.js";

describe("PrintSheet", () => {
  afterEach(() => cleanup());

  it("renders its children inside an A4-width container", () => {
    render(
      <PrintSheet>
        <h1>Enquiry</h1>
      </PrintSheet>,
    );
    const sheet = document.querySelector('[data-slot="print-sheet"]') as HTMLElement;
    expect(sheet).not.toBeNull();
    expect(sheet.className).toContain("210mm");
    expect(screen.getByRole("heading", { name: "Enquiry" })).toBeDefined();
  });

  it("carries a print stylesheet that sets A4 and hides everything but the sheet", () => {
    render(<PrintSheet>x</PrintSheet>);
    const css = document.querySelector("style[data-print-sheet]")?.textContent ?? "";
    expect(css).toContain("@media print");
    expect(css).toContain("@page");
    expect(css).toContain("A4");
    expect(css).toContain("visibility: hidden");
    expect(css).toContain('[data-slot="print-sheet"]');
  });

  it("accepts a className", () => {
    render(<PrintSheet className="extra">x</PrintSheet>);
    expect(document.querySelector('[data-slot="print-sheet"]')?.className).toContain("extra");
  });
});
