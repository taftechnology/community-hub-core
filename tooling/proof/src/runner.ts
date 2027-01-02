import type { Page } from "@playwright/test";

import {
  describeDiagnostics,
  EMPTY_DIAGNOSTICS,
  hasDiagnostics,
  mergeDiagnostics,
  type Diagnostics,
} from "./diagnostics.js";
import type { JourneyResult } from "./evidence.js";
import type { Journey, JourneyContext } from "./journey.js";
import type { MissingPart } from "./owner-pause.js";
import { refusedKinds } from "./filter.js";
import { describeError, type Out } from "./out.js";

export const OWNER_JOURNEY = "auth-owner";

/** The journeys that need the owner: the pause comes before the first of them that runs. */
const APP_MEMBER_JOURNEY = "app-member";
const GIVING_JOURNEY = "giving";
const GIVING_PARTS: readonly MissingPart[] = ["giving set-up", "Stripe emails off"];
/** These need the owner's part of giving, and `--without giving` leaves them all out. */
export const GIVING_JOURNEYS: readonly string[] = [GIVING_JOURNEY, "payments"];

/** Shown once, before the first journey that needs the organisation to be self-serve. */
export const SELF_SERVE_STEP =
  "The next journeys need this run's organisation in self_serve billing mode. Set it now " +
  "(billing-admin: mode <organisation slug> self_serve), then continue.";

/** Everything the runner needs from outside. Tests give it fakes. */
export interface RunnerDeps {
  out: Out;
  now(): number;
  /** A fresh browser context and page for one journey, with its console/request watch attached. */
  openPage(journey: Journey): Promise<{
    page: Page;
    counts(): { console: number; requests: number };
    /** What the console and request problems were. Absent in a test that has none. */
    details?(): Diagnostics;
    close(): Promise<void>;
  }>;
  /** A masked screenshot into the run's evidence folder. */
  screenshot(page: Page, journey: Journey): Promise<void>;
  makeContext(journey: Journey, page: Page): JourneyContext;
  /** Prints the message and waits for the owner to confirm the step is done. */
  pause(message: string): Promise<void>;
  /** `go` only. Waits for the owner's parts and returns what is still missing. */
  ownerPause?(wanted: { secondParish: boolean; giving: boolean }): Promise<MissingPart[]>;
  /** A rehearsal's own work just before a journey, and just after it, given how it ended. */
  beforeJourney?(name: string): Promise<void>;
  afterJourney?(name: string, status: JourneyResult["status"]): Promise<void>;
}

/**
 * With `only`, the owner journey (it sets up the owner and the invites) plus the named one, plus
 * the journey the named one needs (for a People or Mass Times journey, `billing-checkout`, which
 * is what assigns the plan those screens need).
 */
export function selectJourneys(all: readonly Journey[], only?: string): Journey[] {
  const ordered = [...all].sort((a, b) => a.order - b.order);
  if (only === undefined) {
    return ordered;
  }
  const wanted = ordered.find((journey) => journey.name === only);
  if (wanted === undefined) {
    throw new Error("no journey has that name");
  }
  return ordered.filter(
    (journey) =>
      journey.name === OWNER_JOURNEY || journey === wanted || journey.name === wanted.needs,
  );
}

/** The named journey and every later one, in order. For a resume. */
export function selectFrom(all: readonly Journey[], from: string): Journey[] {
  const ordered = [...all].sort((a, b) => a.order - b.order);
  const start = ordered.findIndex((journey) => journey.name === from);
  if (start < 0) {
    throw new Error("no journey has that name");
  }
  return ordered.slice(start);
}

/** What a resume gives the runner, and the hook that lets a run save its state as it goes. */
export interface RunnerOptions {
  /** Journeys that finished in the saved run. They count for `needs`. */
  priorFinished?: readonly string[];
  /** True when the saved run shows the self-serve step is already done. */
  skipSelfServe?: boolean;
  /** `--without giving`: giving's journeys are reported as `left out` and nothing waits for them. */
  without?: "giving" | undefined;
  /** Called as each journey ends (or is skipped), with whether its flow ran to its end. */
  onJourney?(result: JourneyResult, finished: boolean): void;
}

class TimeLimit extends Error {
  constructor() {
    super("the journey reached its time limit");
    this.name = "TimeLimit";
  }
}

function withLimit(work: Promise<void>, limitMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new TimeLimit());
    }, limitMs);
  });
  return Promise.race([work, limit]).finally(() => {
    clearTimeout(timer);
  });
}

function collect(ctx: JourneyContext, opened: { details?(): Diagnostics }): Diagnostics {
  return mergeDiagnostics(ctx.diagnostics.snapshot(), opened.details?.() ?? EMPTY_DIAGNOSTICS);
}

/** `problems: axe, requests` plus what they were. Falls back to the names if the detail is refused. */
function problemNote(names: readonly string[], diagnostics: Diagnostics): string {
  const head = `problems: ${names.join(", ")}`;
  const detail = describeDiagnostics(diagnostics);
  if (detail === "" || refusedKinds(detail).length > 0) {
    return head;
  }
  return `${head} (${detail})`;
}

function problemNames(ctx: JourneyContext): string[] {
  return Object.entries(ctx.checks)
    .filter(([name, value]) => name !== "screens" && value > 0)
    .map(([name]) => name);
}

/** A journey that was not run, printed and recorded with why. */
function notRun(
  deps: RunnerDeps,
  name: string,
  status: JourneyResult["status"],
  note: string,
): JourneyResult {
  deps.out.log(
    note === status ? `journey ${name}: ${status}` : `journey ${name}: ${status} (${note})`,
  );
  return { name, status, durationMs: 0, checks: {}, note };
}

/** `finished` is true when the flow ran to its end, whatever the problems it recorded. */
async function runOne(
  journey: Journey,
  deps: RunnerDeps,
): Promise<{ result: JourneyResult; finished: boolean }> {
  const started = deps.now();
  let opened: Awaited<ReturnType<RunnerDeps["openPage"]>>;
  try {
    opened = await deps.openPage(journey);
  } catch (error) {
    deps.out.error(error, journey.name);
    deps.out.log(`journey ${journey.name}: failed`);
    return {
      finished: false,
      result: {
        name: journey.name,
        status: "failed",
        durationMs: deps.now() - started,
        checks: {},
        note: describeError(error, journey.name),
      },
    };
  }
  const ctx = deps.makeContext(journey, opened.page);
  let status: JourneyResult["status"] = "passed";
  let note: string | undefined;
  let diagnostics: Diagnostics = EMPTY_DIAGNOSTICS;
  let finished = false;
  try {
    const work = journey.run(opened.page, ctx);
    work.catch(() => undefined);
    await withLimit(work, journey.timeLimitMs);
    finished = true;
    const watched = opened.counts();
    ctx.checks.console = watched.console;
    ctx.checks.requests = watched.requests;
    const problems = problemNames(ctx);
    if (problems.length > 0) {
      status = "failed";
      note = problemNote(problems, collect(ctx, opened));
    }
  } catch (error) {
    status = "failed";
    note = describeError(error, journey.name);
    // The journey did all it could without the owner's part. Problems it recorded still count.
    if (error instanceof Error && error.name === "NeedsSetUp") {
      const watched = opened.counts();
      ctx.checks.console = watched.console;
      ctx.checks.requests = watched.requests;
      const problems = problemNames(ctx);
      if (problems.length === 0) {
        status = "needs set-up";
        note = error.message;
      } else {
        note = `${error.message}; ${problemNote(problems, collect(ctx, opened))}`;
      }
    }
    deps.out.error(error, journey.name);
    if (status === "failed") {
      try {
        await deps.screenshot(opened.page, journey);
      } catch (shotError) {
        deps.out.error(shotError, `${journey.name}-screenshot`);
      }
    }
  } finally {
    diagnostics = collect(ctx, opened);
    await opened.close().catch(() => undefined);
  }
  const result: JourneyResult = {
    name: journey.name,
    status,
    durationMs: deps.now() - started,
    checks: { ...ctx.checks },
  };
  if (note !== undefined) {
    result.note = note;
  }
  if (status === "failed" && hasDiagnostics(diagnostics)) {
    result.diagnostics = diagnostics;
  }
  deps.out.log(
    note === undefined
      ? `journey ${journey.name}: ${status}`
      : `journey ${journey.name}: ${status} (${note})`,
  );
  return { result, finished };
}

/** Runs the journeys one after another. A failure never stops the next one. */
export async function runJourneys(
  journeys: readonly Journey[],
  deps: RunnerDeps,
  options: RunnerOptions = {},
): Promise<{ results: JourneyResult[]; exitCode: 0 | 1 }> {
  const results: JourneyResult[] = [];
  // Journeys whose flow ran to its end. One that finished but recorded problems is in here too.
  const finished = new Set<string>(options.priorFinished ?? []);
  let selfServe: "unconfirmed" | "confirmed" | "failed" =
    options.skipSelfServe === true ? "confirmed" : "unconfirmed";
  // Undefined until the owner's pause has happened.
  let missing: readonly MissingPart[] | undefined;
  const leftOutNames = options.without === undefined ? [] : GIVING_JOURNEYS;
  const wanted = (name: string): boolean =>
    !leftOutNames.includes(name) && journeys.some((journey) => journey.name === name);
  for (const journey of journeys) {
    if (leftOutNames.includes(journey.name)) {
      const leftOut = notRun(deps, journey.name, "left out", "left out");
      results.push(leftOut);
      options.onJourney?.(leftOut, false);
      continue;
    }
    if (journey.needs !== undefined && !finished.has(journey.needs)) {
      const skipped = notRun(deps, journey.name, "skipped", `needs ${journey.needs}`);
      results.push(skipped);
      options.onJourney?.(skipped, false);
      continue;
    }
    if (journey.needsSelfServe === true && selfServe === "unconfirmed") {
      // A step that throws did not happen. Its journeys are skipped, and so are their dependants.
      try {
        await deps.pause(SELF_SERVE_STEP);
        selfServe = "confirmed";
      } catch {
        selfServe = "failed";
      }
    }
    if (journey.needsSelfServe === true && selfServe === "failed") {
      const skipped = notRun(deps, journey.name, "skipped", "self-serve step failed");
      results.push(skipped);
      options.onJourney?.(skipped, false);
      continue;
    }
    const needsGiving = GIVING_JOURNEYS.includes(journey.name);
    const ownerNeeded = journey.name === APP_MEMBER_JOURNEY || needsGiving;
    if (ownerNeeded && missing === undefined && deps.ownerPause !== undefined) {
      try {
        missing = await deps.ownerPause({
          secondParish: wanted(APP_MEMBER_JOURNEY),
          giving: GIVING_JOURNEYS.some(wanted),
        });
      } catch (error) {
        // The journeys then find out for themselves, and report what they could not do.
        deps.out.error(error, "owner-pause");
        missing = [];
      }
    }
    if (needsGiving) {
      const parts = (missing ?? []).filter((part) => GIVING_PARTS.includes(part));
      if (parts.length > 0) {
        const note = `needs set-up: ${parts.join(", ")}`;
        const waiting = notRun(deps, journey.name, "needs set-up", note);
        results.push(waiting);
        options.onJourney?.(waiting, false);
        continue;
      }
    }
    // A hook that fails is printed; the journey then reports what it could not do.
    const hook = (run: Promise<void> | undefined) =>
      Promise.resolve(run).catch((error: unknown) => deps.out.error(error, `${journey.name}-hook`));
    await hook(deps.beforeJourney?.(journey.name));
    const ran = await runOne(journey, deps);
    await hook(deps.afterJourney?.(journey.name, ran.result.status));
    if (ran.finished) {
      finished.add(journey.name);
    }
    results.push(ran.result);
    options.onJourney?.(ran.result, ran.finished);
  }
  // A part the owner did not add is never a pass. A journey left out on purpose is not a failure.
  const failed =
    selfServe === "failed" ||
    results.some((result) => result.status === "failed" || result.status === "needs set-up");
  return { results, exitCode: failed ? 1 : 0 };
}
