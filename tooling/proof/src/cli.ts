import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";

import { realGoAws, realPreflightDeps } from "./aws.js";
import { registerSecretValue, setKnownValues } from "./filter.js";
import { createOut, type Out } from "./out.js";
import { goCommand, type GoDeps } from "./go.js";
import { CLEANUP_CAP_MS } from "./evidence.js";
import type { Cleanup, RehearsalStack, RehearseDeps } from "./rehearse.js";
import type { DevBrowser, DevDeps, DevLauncher, DevStack, RawWriter } from "./dev-local.js";
import { JOURNEYS } from "../journeys/index.js";
import { parseCommunitySlug, parseGoArgs, parseRunArgs, runLive } from "./live.js";
import { reportFromKeptRun } from "./report.js";
import { PreflightFailure, preflight, type PreflightDeps, type ProofInputs } from "./preflight.js";
import { LOCAL_ZONE } from "./local-names.js";
import { openOwnerWindow } from "./owner-steps.js";
import { launchBrowser, stagingTarget, type ProofTarget } from "./target.js";
import { loadState, planResume } from "./state.js";
import { readZones } from "./zones.js";

export interface BrowserHandle {
  close(): Promise<void>;
}

export interface CliDeps {
  preflight: PreflightDeps;
  launchBrowser(): Promise<BrowserHandle>;
  runJourneys(browser: BrowserHandle, out: Out): Promise<void>;
}

/** Runs the safety checks, and only then starts a browser. `run` cannot skip them. */
export async function runCommand(inputs: ProofInputs, deps: CliDeps, out: Out): Promise<void> {
  await preflight(inputs, deps.preflight, out);
  const browser = await deps.launchBrowser();
  try {
    await deps.runJourneys(browser, out);
  } finally {
    await browser.close();
  }
}

const ENV_NAMES = {
  accountId: "PROOF_ACCOUNT_ID",
  zone: "PROOF_ZONE",
  apiUrl: "PROOF_API_URL",
  adminUrl: "PROOF_ADMIN_URL",
  inboxBucket: "PROOF_INBOX_BUCKET",
} as const;

export interface PromptIo {
  input: NodeJS.ReadableStream;
  /** Called on Ctrl-C at the prompt. The default raises a process SIGINT. */
  raiseSigint(): void;
  write(text: string): void;
}

const REAL_IO: PromptIo = {
  input: process.stdin,
  raiseSigint: () => {
    process.kill(process.pid, "SIGINT");
  },
  write: (text) => process.stdout.write(text),
};

/**
 * A prompt whose typed characters are not echoed. Ctrl-C is turned back into a process SIGINT:
 * readline would otherwise swallow it, and the evidence cleanup runs on that signal.
 */
export function askHidden(question: string, io: PromptIo = REAL_IO): Promise<string> {
  const muted = new Writable({ write: (_chunk, _encoding, done) => done() });
  const rl = createInterface({ input: io.input, output: muted, terminal: true });
  io.write(question);
  return new Promise((resolve) => {
    rl.on("SIGINT", () => {
      rl.close();
      io.raiseSigint();
    });
    rl.question("", (answer) => {
      rl.close();
      io.write("\n");
      resolve(answer.trim());
    });
  });
}

/** Each input comes from the shell variable, else a hidden prompt. Nothing is read from a file. */
export async function loadInputs(
  env: NodeJS.ProcessEnv = process.env,
  ask: (question: string) => Promise<string> = askHidden,
): Promise<ProofInputs> {
  const read = async (name: string, label: string): Promise<string> => {
    const value = env[name];
    return value !== undefined && value !== "" ? value : ask(`${label}: `);
  };
  const inputs: ProofInputs = {
    accountId: await read(ENV_NAMES.accountId, "Staging account ID"),
    zone: await read(ENV_NAMES.zone, "Staging zone"),
    apiUrl: await read(ENV_NAMES.apiUrl, "API base URL"),
    adminUrl: await read(ENV_NAMES.adminUrl, "Admin base URL"),
    inboxBucket: await read(
      ENV_NAMES.inboxBucket,
      "Inbox bucket (terraform output proof_inbox_bucket)",
    ),
  };
  setKnownValues({ zone: inputs.zone, accountId: inputs.accountId });
  return inputs;
}

/**
 * The community provision-owner made for this run: from `PROOF_COMMUNITY_SLUG`, else a hidden
 * prompt. It must be a `proof-<8 hex digits>` slug, and it is made known to the output filter
 * before anything else can print it.
 */
export async function readCommunitySlug(
  env: NodeJS.ProcessEnv = process.env,
  ask: (question: string) => Promise<string> = askHidden,
): Promise<string> {
  const given = env.PROOF_COMMUNITY_SLUG;
  const typed =
    given !== undefined && given !== ""
      ? given
      : await ask("Community slug (from provision-owner): ");
  const slug = parseCommunitySlug(typed);
  setKnownValues({ communitySlug: slug });
  return slug;
}

/** The set-up code, typed at a hidden prompt and made known to the output filter at once. */
export async function readSetupCode(
  ask: (question: string) => Promise<string> = askHidden,
): Promise<string> {
  const code = await ask("Set-up code: ");
  registerSecretValue(code);
  return code;
}

/** Staging unless a target is given: no extra arguments, as before. */
export async function launchChromium(target: ProofTarget = stagingTarget): Promise<BrowserHandle> {
  const { chromium } = await import("@playwright/test");
  return launchBrowser(target, chromium);
}

/**
 * The rehearsal's browser. Playwright's own signal handlers would exit the process before the
 * stack is down, so they are off: the rehearsal closes the browser itself, then the stack.
 */
async function launchRehearsalChromium(target: ProofTarget): Promise<BrowserHandle> {
  const { chromium } = await import("@playwright/test");
  return launchBrowser(target, {
    launch: (options) =>
      chromium.launch({
        ...options,
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      }),
  });
}

/**
 * The API logs one JSON line per request with `console.log`. Those lines hold request ids, and the
 * harness prints only through its own writers, so they are dropped for as long as the stack runs.
 * The harness itself never prints through `console.log`.
 */
function muteRequestLog(cleanup: Cleanup): void {
  const originalLog = console.log;
  console.log = () => undefined;
  cleanup.add(() => {
    console.log = originalLog;
  });
}

/** The real answers for `go`: AWS in ap-southeast-2, a real browser, the real journeys. */
function realGoDeps(): GoDeps {
  return {
    aws: realGoAws(),
    zones: readZones(),
    preflightDeps: (inboxBucket, account, confirmClear) =>
      realPreflightDeps(inboxBucket, account, confirmClear),
    clock: {
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    },
    proc: process,
    launchBrowser: launchChromium,
    runJourneys: (run) =>
      runLive({
        inputs: run.inputs,
        browser: run.browser,
        journeys: JOURNEYS,
        ownerEmail: run.ownerEmail,
        communitySlug: run.communitySlug,
        setupCode: run.setupCode,
        organisationSlug: run.organisationSlug,
        saveState: true,
        ...(run.resume === undefined ? {} : { resume: run.resume }),
        only: run.only,
        without: run.without,
        keep: run.keep,
        out: run.out,
        pause: run.pause,
        emailsSentInLastDay: run.emailsSentInLastDay,
        owner: {
          openWindow: (url, adminOrigin) =>
            openOwnerWindow(url, adminOrigin, async () => {
              const { chromium } = await import("@playwright/test");
              return chromium.launch({ headless: false });
            }),
          // Past the filter on purpose: the owner has to read the run's own community slugs.
          tell: (line) => {
            process.stdout.write(`${line}\n`);
          },
        },
      }),
  };
}

/** The real answers for `rehearse`: the local stack, a real browser, the real journeys. */
export function realRehearseDeps(
  startRealStack: (cleanup: Cleanup, out: Out) => Promise<RehearsalStack>,
): RehearseDeps {
  return {
    startStack: (cleanup, out) => {
      muteRequestLog(cleanup);
      return startRealStack(cleanup, out);
    },
    launchBrowser: launchRehearsalChromium,
    runJourneys: (run) =>
      runLive({
        target: run.target,
        inputs: run.inputs,
        browser: run.browser,
        journeys: JOURNEYS,
        ownerEmail: run.ownerEmail,
        communitySlug: run.communitySlug,
        setupCode: run.setupCode,
        organisationSlug: run.organisationSlug,
        saveState: true,
        emailsSentInLastDay: run.emailsSentInLastDay,
        ...(run.resume === undefined ? {} : { resume: run.resume }),
        only: run.only,
        keep: run.keep,
        out: run.out,
        pause: run.pause,
        secondParish: run.secondParish,
        giving: run.giving,
        journeyEnded: run.journeyEnded,
        exitSource: run.exitSource,
      }),
    loadResume: (dir, from) => {
      let state;
      try {
        state = loadState(dir, { zone: LOCAL_ZONE, target: "local" });
      } catch {
        return undefined;
      }
      // Only a run that reached the journey has anything to resume from.
      if (!state.journeys.some((record) => record.name === from)) {
        return undefined;
      }
      return { state, plan: planResume(state, JOURNEYS, from), from, dir };
    },
    env: process.env,
    proc: process,
  };
}

/**
 * `dev`'s browser: the real Chrome, headed. As for the rehearsal, Playwright's own signal handlers
 * are off, because the stack must come down before the process ends.
 */
const devLauncher: DevLauncher = {
  launch: async (options) => {
    const { chromium } = await import("@playwright/test");
    const browser = await chromium.launch({
      ...options,
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    return browser as unknown as DevBrowser;
  },
};

/** The real answers for `dev`: the local stack with the ops console, a headed Chrome, real signals. */
export function realDevDeps(
  startDevStack: (
    cleanup: Cleanup,
    out: Out,
    hostnames: Parameters<DevDeps["startStack"]>[2],
  ) => Promise<DevStack>,
  launcher: DevLauncher = devLauncher,
): DevDeps {
  return {
    startStack: (cleanup, out, hostnames) => {
      muteRequestLog(cleanup);
      return startDevStack(cleanup, out, hostnames);
    },
    launcher,
    proc: process,
    clock: { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
  };
}

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** The workspace build `rehearse` runs first: the packages it imports, through turbo (cached). */
export const REHEARSE_BUILD_ARGS = [
  "exec",
  "turbo",
  "run",
  "build",
  "--filter=@community-hub/proof...",
];

/** What `rehearse` needs from outside: the build, and the modules that need the build. */
export interface RehearseEntry {
  /** True when the workspace built. Prints nothing. */
  build(): Promise<boolean>;
  /** Loads the rehearsal's modules, which import built packages, and returns the command. */
  load(): Promise<
    (options: { only?: string | undefined; keep: boolean }, out: Out) => Promise<number>
  >;
}

const realRehearseEntry: RehearseEntry = {
  build: () =>
    new Promise<boolean>((resolve) => {
      const child = spawn("pnpm", REHEARSE_BUILD_ARGS, { cwd: REPO_ROOT, stdio: "ignore" });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    }),
  load: async () => {
    // Dynamic, so that no other command needs a built workspace.
    const [{ rehearseCommand }, { startRealStack }] = await Promise.all([
      import("./rehearse.js"),
      import("./rehearse-stack.js"),
    ]);
    return (options, out) => rehearseCommand(options, realRehearseDeps(startRealStack), out);
  },
};

/** Builds what the rehearsal runs, then runs it. Either step failing is the one word `build`. */
export async function runRehearse(
  options: { only?: string | undefined; keep: boolean },
  out: Out,
  entry: RehearseEntry = realRehearseEntry,
): Promise<number> {
  if (!(await entry.build())) {
    out.log("build");
    return 1;
  }
  let run;
  try {
    run = await entry.load();
  } catch {
    out.log("build");
    return 1;
  }
  return run(options, out);
}

/** What `dev` needs from outside: the same build as `rehearse`, and the modules that need it. */
export interface DevEntry {
  /** True when the workspace built. Prints nothing. */
  build(): Promise<boolean>;
  /** Loads the command's modules, which import built packages, and returns the command. */
  load(): Promise<(out: Out, raw: RawWriter) => Promise<number>>;
}

const realDevEntry: DevEntry = {
  build: realRehearseEntry.build,
  load: async () => {
    // Dynamic, so that no other command needs a built workspace.
    const [{ devCommand }, { startRealDevStack }] = await Promise.all([
      import("./dev-local.js"),
      import("./dev-stack.js"),
    ]);
    return (out, raw) => devCommand({}, realDevDeps(startRealDevStack), out, raw);
  },
};

/** Builds what `dev` runs, then runs it. Either step failing is the one word `build`. */
export async function runDev(
  out: Out,
  raw: RawWriter,
  entry: DevEntry = realDevEntry,
): Promise<number> {
  out.log("building");
  if (!(await entry.build())) {
    out.log("build");
    return 1;
  }
  let run;
  try {
    run = await entry.load();
  } catch {
    out.log("build");
    return 1;
  }
  return run(out, raw);
}

/** Stand-ins for the parts of `main` that need a built workspace or a real terminal. */
export interface MainHooks {
  rehearse?: RehearseEntry;
  dev?: DevEntry;
  /** Builds the raw writer. Called by the `dev` command only. */
  makeRaw?: () => RawWriter;
}

export async function main(argv: readonly string[], hooks: MainHooks = {}): Promise<number> {
  const out = createOut();
  const [command, ...rest] = argv;
  if (
    command !== "preflight" &&
    command !== "run" &&
    command !== "go" &&
    command !== "rehearse" &&
    command !== "dev" &&
    command !== "report" &&
    command !== "selftest"
  ) {
    out.log(
      "usage: pnpm proof preflight | selftest | run [--only name] [--keep] | go [--only name] [--without giving] [--keep] | go --resume name --out folder [--without giving] [--keep] | rehearse [--only name] [--keep] | dev | report",
    );
    return 2;
  }
  try {
    if (command === "selftest") {
      const { selftest } = await import("./selftest.js");
      return (await selftest(out)) ? 0 : 1;
    }
    if (command === "report") {
      reportFromKeptRun(process.env, out);
      return 0;
    }
    if (command === "rehearse") {
      return await runRehearse(parseRunArgs(rest), out, hooks.rehearse);
    }
    if (command === "dev") {
      if (rest.length > 0) {
        out.log("usage: pnpm dev:local (no options)");
        return 2;
      }
      // The one place the unfiltered writer is built. It prints addresses and codes of a stack
      // made up for this run, to the person who started it.
      const raw: RawWriter = hooks.makeRaw?.() ?? { write: (text) => process.stdout.write(text) };
      return await runDev(out, raw, hooks.dev);
    }
    if (command === "go") {
      return await goCommand(parseGoArgs(rest), realGoDeps(), out);
    }
    const inputs = await loadInputs();
    const confirmClear = async (count: number): Promise<boolean> =>
      /^y(es)?$/i.test(
        await askHidden(`Inbox holds ${count} older message(s). Delete them? [y/N] `),
      );
    const preflightDeps = realPreflightDeps(inputs.inboxBucket, inputs.accountId, confirmClear);
    if (command === "preflight") {
      await preflight(inputs, preflightDeps, out);
      return 0;
    }
    const { only, keep } = parseRunArgs(rest);
    let exitCode = 0;
    await runCommand(
      inputs,
      {
        preflight: preflightDeps,
        launchBrowser: launchChromium,
        runJourneys: async (browser, log) => {
          // These values are typed at hidden prompts after the safety checks have passed.
          const owner = process.env.PROOF_OWNER_EMAIL;
          const ownerEmail =
            owner !== undefined && owner !== ""
              ? owner
              : await askHidden("Owner address (from provision-owner): ");
          const communitySlug = await readCommunitySlug();
          const setupCode = await readSetupCode();
          exitCode = await runLive({
            inputs,
            browser,
            journeys: JOURNEYS,
            ownerEmail,
            communitySlug,
            setupCode,
            only,
            keep,
            out: log,
            pause: async (message) => {
              log.log(message);
              await askHidden("Press Enter when it is done: ");
            },
          });
        },
      },
      out,
    );
    return exitCode;
  } catch (error) {
    if (error instanceof PreflightFailure) {
      out.log(`preflight failed: ${error.reason}`);
    } else {
      out.error(error, command);
    }
    return 1;
  }
}

/** The part of `process` the crash guard uses, so a test can give it a fake. */
export interface CrashSource {
  on(
    event: "unhandledRejection" | "uncaughtException",
    listener: (reason: unknown) => void,
  ): unknown;
  emit(event: "SIGTERM", signal: "SIGTERM"): boolean;
  exit(code: number): unknown;
  exitCode?: number | string | null | undefined;
}

/**
 * Without this, Node prints an error nothing caught, message and stack, past the output filter,
 * and ends with the stack still up. It prints through the filter instead and then does what a
 * terminate signal does, so that every clean-up listening for one runs.
 */
export function guardCrashes(proc: CrashSource, out: Out): void {
  let stopping = false;
  const stop = (reason: unknown): void => {
    try {
      out.error(reason, "unexpected");
    } catch {
      // Nothing safe to say about it.
    }
    if (stopping) {
      return;
    }
    stopping = true;
    proc.exitCode = 1;
    if (!proc.emit("SIGTERM", "SIGTERM")) {
      proc.exit(1);
      return;
    }
    // For a listener that cleans up and leaves the process running.
    setTimeout(() => proc.exit(1), CLEANUP_CAP_MS + 1_000).unref();
  };
  proc.on("unhandledRejection", stop);
  proc.on("uncaughtException", stop);
}

/** A crash has already set a failing code, which a later success must not replace. */
export function settleExitCode(proc: Pick<CrashSource, "exitCode">, code: number): void {
  proc.exitCode ||= code;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  guardCrashes(process as unknown as CrashSource, createOut());
  const code = await main(process.argv.slice(2));
  settleExitCode(process, code);
}
