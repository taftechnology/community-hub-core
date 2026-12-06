import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createEvidence, type Report } from "./evidence.js";
import { clearKnownValues, FilterRefusal, setKnownValues } from "./filter.js";
import { createOut } from "./out.js";

const ZONE = "staging.example.invalid";

function quietOut() {
  return createOut({ stdout: { write: () => undefined }, stderr: { write: () => undefined } });
}

const REPORT: Report = {
  run: "run-test",
  journeys: [
    { name: "owner-sign-in", status: "passed", durationMs: 123456, checks: { axe: 0, console: 0 } },
    { name: "billing-readonly", status: "skipped", durationMs: 0, checks: {} },
  ],
};

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "proof-evidence-test-"));
  setKnownValues({ zone: ZONE });
});
afterEach(() => {
  clearKnownValues();
});

describe("evidence folder", () => {
  it("is created 0700 under PROOF_OUT", () => {
    const evidence = createEvidence({
      runId: "run-test",
      keep: false,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    expect(evidence.dir.startsWith(base)).toBe(true);
    expect(statSync(evidence.dir).mode & 0o777).toBe(0o700);
    evidence.cleanup();
  });

  it("falls back to the temp folder when PROOF_OUT is unset", () => {
    const evidence = createEvidence({ runId: "run-test", keep: false, env: {}, out: quietOut() });
    expect(evidence.dir.startsWith(tmpdir())).toBe(true);
    expect(evidence.dir).toContain("ch-proof-run-test");
    evidence.cleanup();
  });

  it("is deleted at cleanup without --keep, and kept with it", () => {
    const gone = createEvidence({
      runId: "run-a",
      keep: false,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    gone.cleanup();
    expect(existsSync(gone.dir)).toBe(false);
    const kept = createEvidence({
      runId: "run-b",
      keep: true,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    kept.cleanup();
    expect(existsSync(kept.dir)).toBe(true);
    expect(existsSync(base)).toBe(true);
  });

  it("never deletes a folder it did not create", () => {
    const evidence = createEvidence({
      runId: "run-c",
      keep: false,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    evidence.cleanup();
    expect(existsSync(base)).toBe(true);
  });

  it("refuses a run id that is not a plain name", () => {
    expect(() =>
      createEvidence({
        runId: "../escape",
        keep: false,
        env: { PROOF_OUT: base },
        out: quietOut(),
      }),
    ).toThrow();
  });

  it("writes the JSON and Markdown report through the filter", () => {
    const evidence = createEvidence({
      runId: "run-d",
      keep: true,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    evidence.writeReport(REPORT);
    const json = readFileSync(join(evidence.dir, "proof-report.json"), "utf8");
    const md = readFileSync(join(evidence.dir, "proof-report.md"), "utf8");
    expect(JSON.parse(json)).toEqual(REPORT);
    expect(md).toContain("owner-sign-in");
    expect(md).toContain("skipped");
    expect(statSync(join(evidence.dir, "proof-report.json")).mode & 0o777).toBe(0o600);
  });

  it.each([
    ["an email code", "code 12345678"],
    ["an address", "someone@inbox.example.invalid"],
    ["the zone", `reached ${ZONE}`],
    ["a link", "https://host.example.invalid/x"],
  ])("refuses a report field holding %s and writes nothing", (_name, leaked) => {
    const evidence = createEvidence({
      runId: "run-e",
      keep: true,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    const bad: Report = {
      run: "run-e",
      journeys: [
        { name: "owner-sign-in", status: "failed", durationMs: 1, checks: {}, note: leaked },
      ],
    };
    expect(() => {
      evidence.writeReport(bad);
    }).toThrow(FilterRefusal);
    expect(existsSync(join(evidence.dir, "proof-report.json"))).toBe(false);
    expect(existsSync(join(evidence.dir, "proof-report.md"))).toBe(false);
  });

  it("checks the Markdown on its own: seconds that read as a 6-digit code are refused", () => {
    const evidence = createEvidence({
      runId: "run-g",
      keep: true,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    expect(() => {
      evidence.writeReport({
        run: "run-g",
        journeys: [{ name: "slow", status: "passed", durationMs: 123_456_000, checks: {} }],
      });
    }).toThrow(FilterRefusal);
    expect(existsSync(join(evidence.dir, "proof-report.json"))).toBe(false);
  });

  it("refuses a name that holds a code in the Markdown too", () => {
    const evidence = createEvidence({
      runId: "run-f",
      keep: true,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    expect(() => {
      evidence.writeReport({
        run: "run-f",
        journeys: [{ name: "x-123456", status: "passed", durationMs: 1, checks: {} }],
      });
    }).toThrow(FilterRefusal);
  });
});
