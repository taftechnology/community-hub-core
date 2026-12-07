import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The real path of the nearest folder that exists, with the missing tail put back on. */
function realPathOfNearest(path: string): string {
  const missing: string[] = [];
  let current = resolve(path);
  for (;;) {
    try {
      return join(realpathSync.native(current), ...missing.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolve(path);
      }
      missing.push(basename(current));
      current = parent;
    }
  }
}

/**
 * True when the path is the repository or anywhere under it, after symlinks are resolved and, on
 * macOS and Windows, with case ignored. Evidence must never land in git.
 */
function isInsideRepository(path: string): boolean {
  const fold = (value: string): string =>
    process.platform === "darwin" || process.platform === "win32" ? value.toLowerCase() : value;
  const from = relative(fold(realPathOfNearest(REPO_ROOT)), fold(realPathOfNearest(path)));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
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
  if (isInsideRepository(base)) {
    throw new Error("PROOF_OUT must be outside the repository");
  }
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

/** The part of `process` the cleanup uses, so a test can give it a fake. */
export interface ExitSource {
  once(event: "exit" | "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): unknown;
}

/**
 * Deletes the run's folder when the process exits or is stopped with Ctrl-C or a terminate
 * signal, unless the run was started with --keep. A signal exits 130 or 143, the shell's codes.
 */
export function cleanupAtExit(evidence: Evidence, proc: ExitSource = process): void {
  proc.once("exit", () => {
    evidence.cleanup();
  });
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    proc.once(signal, () => {
      evidence.cleanup();
      proc.exit(code);
    });
  }
}
