// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "index.css"),
  "utf8",
);

describe("ops base styles", () => {
  it("gives the page its text colour from the theme token, so tables and lists read in dark mode", () => {
    const body = /(^|\n)body\s*\{([^}]*)\}/.exec(css);
    expect(body).not.toBeNull();
    expect(body?.[2]).toMatch(/color:\s*var\(--ch-foreground\)/);
    expect(body?.[2]).toMatch(/background-color:\s*var\(--ch-background\)/);
  });

  it("follows the theme and the system dark setting for the colour scheme", () => {
    expect(css).toMatch(/\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark/);
    expect(css).toMatch(/prefers-color-scheme:\s*dark/);
  });
});
