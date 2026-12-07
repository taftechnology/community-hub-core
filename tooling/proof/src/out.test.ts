import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clearKnownValues, setKnownValues } from "./filter.js";
import { createOut } from "./out.js";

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
