import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearKnownValues, registerSecretValue, setKnownValues } from "./filter.js";
import { createOut, describeError } from "./out.js";

const ZONE = "staging.example.invalid";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const out = createOut({
    stdout: { write: (text) => stdout.push(text) },
    stderr: { write: (text) => stderr.push(text) },
  });
  return { out, stdout, stderr };
}

beforeEach(() => {
  setKnownValues({ zone: ZONE });
});
afterEach(() => {
  clearKnownValues();
});

describe("out", () => {
  it("prints a clean line", () => {
    const { out, stdout } = capture();
    out.log("preflight: zone ok");
    expect(stdout.join("")).toBe("preflight: zone ok\n");
  });

  it("withholds a refused line instead of printing it", () => {
    const { out, stdout } = capture();
    out.log("the code is 12345678");
    const text = stdout.join("");
    expect(text).not.toContain("12345678");
    expect(text).toContain("withheld");
  });

  it("prints an error with a URL as its class name and step only", () => {
    const { out, stderr } = capture();
    class NavigationFailure extends Error {}
    out.error(new NavigationFailure(`page.goto failed at https://admin.${ZONE}/x`), "auth-owner");
    const text = stderr.join("");
    expect(text).toBe("NavigationFailure at auth-owner\n");
    expect(text).not.toContain(ZONE);
  });

  it("prints a clean error message with its class name and step", () => {
    const { out, stderr } = capture();
    out.error(new TypeError("element not found"), "journey-two");
    expect(stderr.join("")).toBe("TypeError at journey-two: element not found\n");
  });

  it("handles a thrown non-error and a refused step name", () => {
    const { out, stderr } = capture();
    out.error("raw 12345678", "x@y");
    const text = stderr.join("");
    expect(text).not.toContain("12345678");
    expect(text).not.toContain("x@y");
  });

  it("json refuses a field that would leak", () => {
    const { out } = capture();
    expect(out.json({ name: "a", durationMs: 123456 })).toContain('"durationMs": 123456');
    expect(() => out.json({ name: "someone@example.invalid" })).toThrow();
  });
});

describe("describeError", () => {
  it("keeps only the first line of a multi-line Playwright error", () => {
    const error = new Error(
      "locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - getByRole('button', { name: 'View Proofadult Proofabc' })",
    );
    const text = describeError(error, "journey");
    expect(text).toContain("Timeout 30000ms exceeded.");
    expect(text).not.toContain("Call log");
    expect(text).not.toContain("Proofadult");
  });

  it("cuts the first line before locator text, so no synthetic name is kept", () => {
    const text = describeError(
      new Error(
        "locator.click: Error: strict mode violation: getByRole('button', { name: 'View Proofadult Proofabc' }) resolved to 2 elements:\n  1) ...",
      ),
      "people-contacts",
    );
    expect(text).toBe("Error at people-contacts: locator.click: Error: strict mode violation:");
    expect(describeError(new Error("page.locator('#x Proofadult') failed"), "s")).not.toContain(
      "Proofadult",
    );
    expect(describeError(new Error('waiting for locator("li") Proofadult'), "s")).not.toContain(
      "Proofadult",
    );
  });

  it("never prints or records a registered set-up code from a fill timeout", () => {
    registerSecretValue("setup-code-xyz");
    const { out, stdout, stderr } = capture();
    const error = new Error(
      'locator.fill: Timeout 30000ms exceeded.\nCall log:\n  - fill("setup-code-xyz")',
    );
    out.error(error, "auth-owner");
    const note = describeError(error, "auth-owner");
    expect(`${stdout.join("")}${stderr.join("")}${note}`).not.toContain("setup-code-xyz");
  });

  it("drops a first line that holds a registered value", () => {
    registerSecretValue("setup-code-xyz");
    const text = describeError(new Error("fill setup-code-xyz timed out"), "auth-owner");
    expect(text).not.toContain("setup-code-xyz");
    expect(text).toBe("Error at auth-owner");
  });
});
