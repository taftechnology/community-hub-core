import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { reportMarkdown, type Report } from "./evidence.js";
import { clearKnownValues, setKnownValues } from "./filter.js";
import { createOut } from "./out.js";
import { printReportTable, reportFromKeptRun } from "./report.js";

const ZONE = "staging.example.invalid";

const REPORT: Report = {
  run: "run-test",
  journeys: [
    { name: "owner-sign-in", status: "passed", durationMs: 12000, checks: { axe: 0 } },
    { name: "billing-readonly", status: "skipped", durationMs: 0, checks: {} },
  ],
};

function capture() {
  const lines: string[] = [];
  const out = createOut({
    stdout: { write: (text) => lines.push(text) },
    stderr: { write: (text) => lines.push(text) },
  });
  return { out, text: () => lines.join("") };
}

function keptRun(base: string, id: string, markdown: string, mtimeSeconds: number): void {
  const dir = join(base, `ch-proof-${id}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "proof-report.md"), markdown);
  utimesSync(dir, mtimeSeconds, mtimeSeconds);
}

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "proof-report-test-"));
  setKnownValues({ zone: ZONE });
});
afterEach(() => {
  clearKnownValues();
  rmSync(base, { recursive: true, force: true });
});

describe("printReportTable", () => {
  it("prints the report table, including the skipped journey", () => {
    const { out, text } = capture();
    printReportTable(reportMarkdown(REPORT), out);
    expect(text()).toContain("| owner-sign-in | passed |");
    expect(text()).toContain("| billing-readonly | skipped |");
  });

  it("passes every line through the output filter", () => {
    const { out, text } = capture();
    printReportTable(
      "| a | passed | 1 s | code 12345678 |\n| b | ok | 1 s | x@y.example.invalid |",
      out,
    );
    expect(text()).not.toContain("12345678");
    expect(text()).not.toContain("x@y.example.invalid");
    expect(text()).toContain("withheld");
  });
});

describe("reportFromKeptRun", () => {
  it("prints the newest kept run's table", () => {
    keptRun(base, "older", "| older-journey | passed | 1 s | |", 1000);
    keptRun(base, "newer", "| newer-journey | passed | 1 s | |", 2000);
    const { out, text } = capture();
    reportFromKeptRun({ PROOF_OUT: base }, out);
    expect(text()).toContain("newer-journey");
    expect(text()).not.toContain("older-journey");
  });

  it("says no kept run exists and to run with --keep", () => {
    const { out, text } = capture();
    reportFromKeptRun({ PROOF_OUT: base }, out);
    expect(text()).toContain("no kept run");
    expect(text()).toContain("--keep");
  });

  it("filters a kept report's lines too", () => {
    keptRun(base, "bad", "| j | passed | 1 s | https://host.example.invalid/x |", 1000);
    const { out, text } = capture();
    reportFromKeptRun({ PROOF_OUT: base }, out);
    expect(text()).not.toContain("https://");
  });
});
