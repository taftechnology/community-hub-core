import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describeDiagnostics, hasDiagnostics, type Diagnostics } from "./diagnostics.js";
import { assertSafe } from "./filter.js";
import type { Out } from "./out.js";

export interface JourneyResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  checks: Record<string, number>;
  note?: string;
  /** Why a check failed: rule ids, methods, id-free paths, statuses, screen paths and selectors. */
  diagnostics?: Diagnostics;
}

export interface Report {
  run: string;
  journeys: JourneyResult[];
}

export interface Evidence {
  dir: string;
  writeReport(report: Report): void;
  cleanup(): void;
}

export function reportMarkdown(report: Report): string {
  const rows = report.journeys.map(
    (journey) =>
      `| ${journey.name} | ${journey.status} | ${Math.round(journey.durationMs / 1000)} s |` +
      ` ${Object.entries(journey.checks)
        .map(([name, value]) => `${name} ${value}`)
        .join(", ")} |`,
  );
  const problems = report.journeys
    .filter((journey) => journey.diagnostics !== undefined && hasDiagnostics(journey.diagnostics))
    .map(
      (journey) => `- ${journey.name}: ${describeDiagnostics(journey.diagnostics as Diagnostics)}`,
    );
  return [
    `# Proof report: ${report.run}`,
    "",
    "| Journey | Result | Time | Checks |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    ...(problems.length === 0 ? [] : ["## Problems", "", ...problems, ""]),
  ].join("\n");
}

/**
 * The folder for one run: mode 0700, inside PROOF_OUT or the temp folder, named for the run. Only
 * that folder is ever deleted. Reports are written through the output filter and the run's `Out`.
 */
export function createEvidence(options: {
  runId: string;
  keep: boolean;
  env: NodeJS.ProcessEnv;
  out: Out;
}): Evidence {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(options.runId)) {
    throw new Error("run id must be a plain name");
  }
  const configured = options.env.PROOF_OUT;
  const base = configured !== undefined && configured !== "" ? configured : tmpdir();
  const dir = join(base, `ch-proof-${options.runId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return {
    dir,
    writeReport(report) {
      // Both texts are checked before either file is written.
      const json = options.out.json(report);
      const md = assertSafe(reportMarkdown(report));
      writeFileSync(join(dir, "proof-report.json"), json, { mode: 0o600 });
      writeFileSync(join(dir, "proof-report.md"), md, { mode: 0o600 });
    },
    cleanup() {
      if (!options.keep) {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** Deletes the run's folder when the process exits, unless the run was started with --keep. */
export function cleanupAtExit(evidence: Evidence): void {
  process.once("exit", () => {
    evidence.cleanup();
  });
}
