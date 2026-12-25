import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describeDiagnostics, hasDiagnostics, type Diagnostics } from "./diagnostics.js";
import { assertSafe } from "./filter.js";
import type { Out } from "./out.js";

export interface JourneyResult {
  name: string;
  /** `needs set-up`: the owner's part was not there. `left out`: asked for with `--without`. */
  status: "passed" | "failed" | "skipped" | "needs set-up" | "left out";
  durationMs: number;
  checks: Record<string, number>;
  note?: string;
  /** Why a check failed: rule ids, methods, id-free paths, statuses, screen paths and selectors. */
  diagnostics?: Diagnostics;
}

export interface Report {
  run: string;
  /** Set for a run that names its target (a local rehearsal). */
  target?: "staging" | "local";
  journeys: JourneyResult[];
}

export interface Evidence {
  dir: string;
  writeReport(report: Report): void;
  /** Says that every journey finished, so the folder may be deleted at exit unless --keep. */
  markClean(): void;
  isClean(): boolean;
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
    ...(report.target === undefined ? [] : [`target: ${report.target}`, ""]),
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
export function isInsideRepository(path: string): boolean {
  const fold = (value: string): string =>
    process.platform === "darwin" || process.platform === "win32" ? value.toLowerCase() : value;
  const from = relative(fold(realPathOfNearest(REPO_ROOT)), fold(realPathOfNearest(path)));
  return from === "" || (!from.startsWith("..") && !isAbsolute(from));
}

/**
 * The folder for one run: mode 0700, inside PROOF_OUT or the temp folder, named for the run. Only
 * that folder is ever deleted. Reports are written through the output filter and the run's `Out`.
 */
/** Where a run's evidence folder is: PROOF_OUT or the temp folder, then `ch-proof-<run>`. */
export function evidenceDirFor(runId: string, env: NodeJS.ProcessEnv): string {
  const configured = env.PROOF_OUT;
  const base = configured !== undefined && configured !== "" ? configured : tmpdir();
  return join(base, `ch-proof-${runId}`);
}

export function createEvidence(options: {
  runId: string;
  keep: boolean;
  env: NodeJS.ProcessEnv;
  out: Out;
  /** A folder an earlier run kept, reused by a resume. It must be a `ch-proof-` folder. */
  existingDir?: string;
}): Evidence {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(options.runId)) {
    throw new Error("run id must be a plain name");
  }
  let dir: string;
  if (options.existingDir !== undefined) {
    dir = resolve(options.existingDir);
    if (!basename(dir).startsWith("ch-proof-")) {
      throw new Error("the folder is not a proof folder");
    }
    if (isInsideRepository(dir)) {
      throw new Error("the proof folder must be outside the repository");
    }
  } else {
    const configured = options.env.PROOF_OUT;
    const base = configured !== undefined && configured !== "" ? configured : tmpdir();
    if (isInsideRepository(base)) {
      throw new Error("PROOF_OUT must be outside the repository");
    }
    dir = join(base, `ch-proof-${options.runId}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  let clean = false;
  return {
    dir,
    markClean() {
      clean = true;
    },
    isClean() {
      return clean;
    },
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

/** The longest an async cleanup may take once a signal arrives. Then the process exits anyway. */
export const CLEANUP_CAP_MS = 15_000;

/** The part of `process` the cleanup uses, so a test can give it a fake. */
export interface ExitSource {
  once(event: "exit" | "SIGINT" | "SIGTERM" | "SIGHUP", listener: () => void): unknown;
  exit(code: number): unknown;
  off?(event: "SIGINT" | "SIGTERM" | "SIGHUP", listener: () => void): unknown;
}

/**
 * On Ctrl-C, a terminate signal or a hang-up (a closed terminal), runs the cleanup and then exits 130,
 * 143 or 129, the shell's codes.
 * A cleanup that returns a promise is awaited first, for at most `capMs`, and a cleanup that
 * fails does not stop the exit. When the cap wins, `onCapped` is called once before the exit, so
 * the caller can say the cleanup was not confirmed. A synchronous cleanup exits at once. Returns a function that takes
 * the listeners off again.
 */
export function runAtSignal(
  proc: ExitSource,
  cleanup: () => void | Promise<void>,
  capMs: number = CLEANUP_CAP_MS,
  onCapped?: () => void,
): () => void {
  const added: { signal: "SIGINT" | "SIGTERM" | "SIGHUP"; listener: () => void }[] = [];
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    const listener = (): void => {
      let pending: void | Promise<void>;
      try {
        pending = cleanup();
      } catch {
        pending = undefined;
      }
      if (!(pending instanceof Promise)) {
        proc.exit(code);
        return;
      }
      let timer: NodeJS.Timeout | undefined;
      const cap = new Promise<"capped">((resolve) => {
        timer = setTimeout(() => {
          resolve("capped");
        }, capMs);
      });
      void Promise.race([pending.then(() => "done" as const).catch(() => "done" as const), cap])
        .then((winner) => {
          if (winner === "capped") {
            try {
              onCapped?.();
            } catch {
              // A failed notice does not stop the exit.
            }
          }
        })
        .finally(() => {
          clearTimeout(timer);
          proc.exit(code);
        });
    };
    proc.once(signal, listener);
    added.push({ signal, listener });
  }
  return () => {
    for (const { signal, listener } of added) {
      proc.off?.(signal, listener);
    }
  };
}

/**
 * The folder is deleted at exit only after a run in which every journey finished (`markClean`),
 * and not with --keep. A failed run keeps it, and so does a run stopped with Ctrl-C or a
 * terminate signal, because a resume needs the saved state in it. A signal exits 130 or 143, the
 * shell's codes.
 */
export function cleanupAtExit(evidence: Evidence, proc: ExitSource = process): void {
  proc.once("exit", () => {
    if (evidence.isClean()) {
      evidence.cleanup();
    }
  });
  runAtSignal(proc, () => undefined);
}
