import { existsSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CLEANUP_CAP_MS,
  cleanupAtExit,
  createEvidence,
  runAtSignal,
  type Report,
} from "./evidence.js";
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
const extraFolders: string[] = [];

/** A temp folder the test removes afterwards, even when it fails. */
function tempFolder(prefix: string): string {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  extraFolders.push(folder);
  return folder;
}

beforeEach(() => {
  base = tempFolder("proof-evidence-test-");
  setKnownValues({ zone: ZONE });
});
afterEach(() => {
  clearKnownValues();
  for (const folder of extraFolders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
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

describe("PROOF_OUT", () => {
  const REPO = fileURLToPath(new URL("../../../", import.meta.url));

  it("is refused inside the repository, absolute or relative", () => {
    for (const inside of [join(REPO, "tooling"), resolve("."), REPO, join(REPO, "docs", "x")]) {
      expect(() =>
        createEvidence({
          runId: "run-in",
          keep: false,
          env: { PROOF_OUT: inside },
          out: quietOut(),
        }),
      ).toThrow(/repository/);
    }
  });

  it("is refused through a symlink that points into the repository", () => {
    const link = join(tempFolder("proof-link-"), "out");
    symlinkSync(join(REPO, "docs"), link);
    expect(() =>
      createEvidence({
        runId: "run-link",
        keep: false,
        env: { PROOF_OUT: join(link, "sub") },
        out: quietOut(),
      }),
    ).toThrow(/repository/);
    expect(existsSync(join(REPO, "docs", "sub"))).toBe(false);
  });

  // On a case-insensitive filesystem (macOS, Windows) an upper-cased path is the same folder.
  it.skipIf(!existsSync(REPO.toUpperCase()))("is refused with its case changed", () => {
    expect(() =>
      createEvidence({
        runId: "run-case",
        keep: false,
        env: { PROOF_OUT: join(REPO.toUpperCase(), "docs") },
        out: quietOut(),
      }),
    ).toThrow(/repository/);
  });

  it("is allowed outside the repository", () => {
    const evidence = createEvidence({
      runId: "run-out",
      keep: false,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    evidence.cleanup();
  });
});

describe("what is kept at exit and on a signal", () => {
  function fakeProcess() {
    const listeners = new Map<string, () => void>();
    const exits: number[] = [];
    return {
      listeners,
      exits,
      proc: {
        once: (event: string, listener: () => void) => void listeners.set(event, listener),
        exit: (code: number) => void exits.push(code),
      },
    };
  }

  function made(keep: boolean) {
    return createEvidence({ runId: "run-sig", keep, env: { PROOF_OUT: base }, out: quietOut() });
  }

  it("deletes the folder on exit after a clean run", () => {
    const evidence = made(false);
    const { listeners, proc } = fakeProcess();
    cleanupAtExit(evidence, proc);
    evidence.markClean();
    listeners.get("exit")?.();
    expect(existsSync(evidence.dir)).toBe(false);
  });

  it("keeps the folder on exit after a failed run, without --keep", () => {
    const evidence = made(false);
    const { listeners, proc } = fakeProcess();
    cleanupAtExit(evidence, proc);
    listeners.get("exit")?.();
    expect(existsSync(evidence.dir)).toBe(true);
    evidence.cleanup();
  });

  it("keeps the folder after a clean run with --keep", () => {
    const evidence = made(true);
    const { listeners, proc } = fakeProcess();
    cleanupAtExit(evidence, proc);
    evidence.markClean();
    listeners.get("exit")?.();
    expect(existsSync(evidence.dir)).toBe(true);
    evidence.cleanup();
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])("keeps the folder on %s, without --keep, and exits %i", (signal, code) => {
    const evidence = made(false);
    const { listeners, exits, proc } = fakeProcess();
    cleanupAtExit(evidence, proc);
    listeners.get(signal)?.();
    expect(existsSync(evidence.dir)).toBe(true);
    expect(exits).toEqual([code]);
    evidence.cleanup();
  });

  it("keeps the folder on a signal even after the run had been marked clean", () => {
    const evidence = made(false);
    const { listeners, exits, proc } = fakeProcess();
    cleanupAtExit(evidence, proc);
    evidence.markClean();
    listeners.get("SIGINT")?.();
    expect(existsSync(evidence.dir)).toBe(true);
    expect(exits).toEqual([130]);
    evidence.cleanup();
  });
});

describe("an existing evidence folder", () => {
  it("is reused for a resume, and refused when it is not a proof folder", () => {
    const first = createEvidence({
      runId: "run-again",
      keep: true,
      env: { PROOF_OUT: base },
      out: quietOut(),
    });
    const again = createEvidence({
      runId: "run-again",
      keep: true,
      env: {},
      out: quietOut(),
      existingDir: first.dir,
    });
    expect(again.dir).toBe(first.dir);
    expect(() =>
      createEvidence({
        runId: "run-again",
        keep: true,
        env: {},
        out: quietOut(),
        existingDir: join(base, "somewhere-else"),
      }),
    ).toThrow(/proof folder/);
    first.cleanup();
  });
});

describe("runAtSignal", () => {
  function fake() {
    const listeners = new Map<string, () => void>();
    const removed: string[] = [];
    const exits: number[] = [];
    return {
      listeners,
      removed,
      exits,
      proc: {
        once: (event: string, listener: () => void) => void listeners.set(event, listener),
        off: (event: string) => void removed.push(event),
        exit: (code: number) => void exits.push(code),
      },
    };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("exits at once when the cleanup is synchronous", () => {
    const { listeners, exits, proc } = fake();
    let ran = false;
    runAtSignal(proc, () => {
      ran = true;
    });
    listeners.get("SIGTERM")?.();
    expect(ran).toBe(true);
    expect(exits).toEqual([143]);
  });

  it("awaits an async cleanup before it exits", async () => {
    const { listeners, exits, proc } = fake();
    let finish: () => void = () => undefined;
    runAtSignal(
      proc,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    listeners.get("SIGINT")?.();
    await Promise.resolve();
    expect(exits).toEqual([]);
    finish();
    await vi.waitFor(() => {
      expect(exits).toEqual([130]);
    });
  });

  it("exits after the cap when the cleanup never finishes", async () => {
    vi.useFakeTimers();
    const { listeners, exits, proc } = fake();
    runAtSignal(proc, () => new Promise<void>(() => undefined));
    listeners.get("SIGINT")?.();
    await vi.advanceTimersByTimeAsync(CLEANUP_CAP_MS - 1);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([130]);
    expect(CLEANUP_CAP_MS).toBe(15_000);
  });

  it("calls onCapped when the cap wins, and not when the cleanup finishes in time", async () => {
    vi.useFakeTimers();
    const slow = fake();
    let capped = 0;
    runAtSignal(
      slow.proc,
      () => new Promise<void>(() => undefined),
      CLEANUP_CAP_MS,
      () => {
        capped += 1;
      },
    );
    slow.listeners.get("SIGINT")?.();
    await vi.advanceTimersByTimeAsync(CLEANUP_CAP_MS);
    expect(slow.exits).toEqual([130]);
    expect(capped).toBe(1);

    const quick = fake();
    runAtSignal(
      quick.proc,
      async () => undefined,
      CLEANUP_CAP_MS,
      () => {
        capped += 1;
      },
    );
    quick.listeners.get("SIGINT")?.();
    await vi.advanceTimersByTimeAsync(CLEANUP_CAP_MS);
    expect(quick.exits).toEqual([130]);
    expect(capped).toBe(1);
  });

  it("exits even when the cleanup rejects", async () => {
    const { listeners, exits, proc } = fake();
    runAtSignal(proc, async () => {
      throw new Error("boom");
    });
    listeners.get("SIGINT")?.();
    await vi.waitFor(() => {
      expect(exits).toEqual([130]);
    });
  });

  it("returns a function that takes the listeners off again", () => {
    const { removed, proc } = fake();
    const stop = runAtSignal(proc, () => undefined);
    stop();
    expect(removed.sort()).toEqual(["SIGHUP", "SIGINT", "SIGTERM"]);
  });

  it("runs the same cleanup on a hang-up (a closed terminal) and exits 129", async () => {
    const { listeners, exits, proc } = fake();
    let ran = false;
    runAtSignal(proc, async () => {
      await Promise.resolve();
      ran = true;
    });
    listeners.get("SIGHUP")?.();
    await vi.waitFor(() => {
      expect(exits).toEqual([129]);
    });
    expect(ran).toBe(true);
  });
});
