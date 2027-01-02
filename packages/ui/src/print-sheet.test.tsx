import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

  // The admin's policy is style-src 'self', so an inline <style> element is refused in a browser.
  it("renders no style element", () => {
    render(<PrintSheet>x</PrintSheet>);
    expect(document.querySelector("style")).toBeNull();
  });

  it("has a stylesheet that hides everything but the sheet, only while a sheet is on the page", () => {
    const css = readFileSync(resolve(import.meta.dirname, "print-sheet.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    const sheet = '[data-slot="print-sheet"]';
    expect(css).toContain("@media print");
    expect(css).toContain(`body:has(${sheet}) * {\n    visibility: hidden;`);
    // Every rule in the print block starts from a page that holds a sheet, or from the sheet.
    expect(css).not.toMatch(/^\s*(body|html|\*)(\s+\*)?\s*\{/m);
    expect(css).toContain(`body:has(${sheet}) ${sheet} * {\n    visibility: visible;`);
  });

  // Buttons carry transition-all, which keeps them visible for the length of the transition.
  it("hides without a transition, so a print cannot catch a control still showing", () => {
    const css = readFileSync(resolve(import.meta.dirname, "print-sheet.css"), "utf8");
    expect(css).toContain("visibility: hidden;\n    transition: none;");
  });

  it("sets A4 on a named page only, so other pages print as before", () => {
    const css = readFileSync(resolve(import.meta.dirname, "print-sheet.css"), "utf8");
    expect(css).toMatch(/@page print-sheet \{\s*size: A4;\s*margin: 15mm;/);
    expect(css).not.toMatch(/@page\s*\{/);
    expect(css).toMatch(/body:has\(\[data-slot="print-sheet"\]\) \{\s*page: print-sheet;/);
  });

  // Printers leave backgrounds off, so the dark theme's pale words would print on white paper.
  it("prints dark words on white in either theme", () => {
    const css = readFileSync(resolve(import.meta.dirname, "print-sheet.css"), "utf8");
    const sheet = 'body [data-slot="print-sheet"]';
    expect(css).toContain(`${sheet},\n  ${sheet} * {\n    color: #000;\n    background: #fff;`);
  });

  it("accepts a className", () => {
    render(<PrintSheet className="extra">x</PrintSheet>);
    expect(document.querySelector('[data-slot="print-sheet"]')?.className).toContain("extra");
  });
});
