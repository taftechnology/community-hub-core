import { join } from "node:path";

import type { Browser, Page } from "@playwright/test";

import { cleanupAtExit, createEvidence, reportMarkdown, type ExitSource } from "./evidence.js";
import { printReportTable } from "./report.js";
import { addressFor, createJourneyContext, type Invitee, type Journey } from "./journey.js";
import { createLimiter, waitForEmailStarts, MAX_STARTS_PER_HOUR } from "./limits.js";
import type { Out } from "./out.js";
import type { ProofInputs } from "./preflight.js";
import { createWatch, failureScreenshot } from "./screens.js";
import { SecretStore } from "./secrets.js";
import { newTargetContext, stagingTarget, type ProofTarget } from "./target.js";
import { createTotpSource } from "./totp.js";
import { runJourneys, selectJourneys } from "./runner.js";
import {
  buildState,
  restoreState,
  writeState,
  type JourneyRecord,
  type ResumePlan,
  type RunState,
} from "./state.js";

// The real run: wires the journeys to a real browser, the real inbox and a local evidence folder.
// Nothing here is reached by `pnpm gate`.

export function parseRunArgs(args: readonly string[]): { only: string | undefined; keep: boolean } {
  let only: string | undefined;
  let keep = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--keep") {
      keep = true;
    } else if (arg === "--only") {
      only = args[i + 1];
      if (only === undefined || only.startsWith("--")) {
        throw new Error("--only needs a journey name");
      }
      i += 1;
    } else {
      throw new Error("unknown option");
    }
  }
  return { only, keep };
}

export interface GoArgs {
  only: string | undefined;
  keep: boolean;
  resume: string | undefined;
  out: string | undefined;
}

/** `go`'s options: the run options, and `--resume <journey> --out <folder>` which come together. */
export function parseGoArgs(args: readonly string[]): GoArgs {
  const rest: string[] = [];
  let resume: string | undefined;
  let out: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--resume" || arg === "--out") {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${arg} needs a value`);
      }
      if (arg === "--resume") {
        resume = value;
      } else {
        out = value;
      }
      i += 1;
    } else if (arg !== undefined) {
      rest.push(arg);
    }
  }
  if (resume !== undefined && out === undefined) {
    throw new Error("--resume needs --out <folder>");
  }
  if (out !== undefined && resume === undefined) {
    throw new Error("--out needs --resume <journey>");
  }
  return { ...parseRunArgs(rest), resume, out };
}

/** The owner's address is `proof-owner-<run>@inbox.<zone>`, made by provision-owner. */
export function runIdFromOwner(ownerEmail: string, zone: string): string {
  const escaped = zone.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^proof-owner-([a-z]{4,20})@inbox\\.${escaped}$`).exec(ownerEmail);
  if (match?.[1] === undefined) {
    throw new Error("the owner address is not a proof-owner address on the inbox subdomain");
  }
  return match[1];
}

/** provision-owner's slugs are made as `proof-` and 8 hex digits. Anything else is refused. */
const COMMUNITY_SLUG = /^proof-[0-9a-f]{8}$/;

export class InvalidCommunitySlug extends Error {
  constructor() {
    super("the community slug is not a proof-<8 hex digits> slug");
    this.name = "InvalidCommunitySlug";
  }
}

/** Returns the slug, or throws without quoting what was given. */
export function parseCommunitySlug(value: string): string {
  const slug = value.trim();
  if (!COMMUNITY_SLUG.test(slug)) {
    throw new InvalidCommunitySlug();
  }
  return slug;
}

export function planInvitees(
  selected: readonly Journey[],
  runId: string,
  inboxDomain: string,
): Invitee[] {
  return selected.flatMap((journey) =>
    journey.role === "owner"
      ? []
      : [
          {
            journey: journey.name,
            identity: journey.identity,
            email: addressFor(journey, runId, inboxDomain),
            role: journey.role,
          },
        ],
  );
}

export interface LiveRun {
  /** Where the run is pointed. Absent means staging, as before. */
  target?: ProofTarget;
  inputs: ProofInputs;
  browser: unknown;
  journeys: readonly Journey[];
  ownerEmail: string;
  /** The community provision-owner made, which every journey picks in the sidebar. */
  communitySlug: string;
  /** Absent on a resume: the code was spent in the run being resumed. */
  setupCode?: string | undefined;
  /** The run's organisation. A run that saves its state needs it. */
  organisationSlug?: string | undefined;
  /** True for `go`, which saves `state.json`. `run` never does. */
  saveState?: boolean;
  /** Set on a resume: the saved state, what to run again, and the folder to keep using. */
  resume?: { state: RunState; plan: ResumePlan; dir: string };
  sleep?: (ms: number) => Promise<void>;
  /** The process, for the evidence cleanup. A caller that handles signals itself gives its own. */
  exitSource?: ExitSource;
  only: string | undefined;
  keep: boolean;
  out: Out;
  /** Prints a step for the owner and waits for them to confirm it is done. */
  pause(message: string): Promise<void>;
}

/** The email codes the journeys of a resume will send, added up by address. */
export function resumeStartNeeds(
  selected: readonly Journey[],
  run: { emailOf(journey: Journey): string; ownerEmail: string; store: SecretStore },
): { address: string; starts: number }[] {
  const total = new Map<string, number>();
  for (const journey of selected) {
    const email = run.emailOf(journey);
    const needs = journey.resumeStarts?.({
      email,
      ownerEmail: run.ownerEmail,
      store: run.store,
    }) ?? [{ address: email, starts: journey.emailCodeBudget }];
    for (const { address, starts } of needs) {
      // More than the hour holds cannot be waited for. The limiter still stops the fifth start.
      total.set(address, Math.min(MAX_STARTS_PER_HOUR, (total.get(address) ?? 0) + starts));
    }
  }
  return [...total].map(([address, starts]) => ({ address, starts }));
}

/** Runs the selected journeys, writes the report, and returns the process exit code. */
export async function runLive(run: LiveRun): Promise<number> {
  const browser = run.browser as Browser;
  const target = run.target ?? stagingTarget;
  const zone = run.inputs.zone;
  const inboxDomain = `inbox.${zone}`;
  const runId = runIdFromOwner(run.ownerEmail, zone);
  const selected = run.resume?.plan.journeys ?? selectJourneys(run.journeys, run.only);
  const evidence = createEvidence({
    runId,
    keep: run.keep,
    env: process.env,
    out: run.out,
    ...(run.resume === undefined ? {} : { existingDir: run.resume.dir }),
  });
  cleanupAtExit(evidence, run.exitSource);

  const store = new SecretStore();
  const limiter = createLimiter();
  if (run.setupCode !== undefined) {
    store.setSecret(run.ownerEmail, "setupCode", run.setupCode);
  }
  if (run.resume !== undefined) {
    restoreState(run.resume.state, store, limiter);
  }
  const base = {
    runId,
    zone,
    adminUrl: run.inputs.adminUrl,
    ownerEmail: run.ownerEmail,
    communitySlug: run.communitySlug,
    invitees: planInvitees(selected, runId, inboxDomain),
    store,
    target,
    inbox: target.inbox({
      zone,
      inboxBucket: run.inputs.inboxBucket,
      accountId: run.inputs.accountId,
    }),
    totp: createTotpSource(
      {
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      // A resume may start within the step in which the saved run used its last code.
      run.resume === undefined ? {} : { assumeUsedAt: Date.now() },
    ),
    limiter,
    out: run.out,
  };
  const emailOf = (journey: Journey): string =>
    journey.role === "owner" ? run.ownerEmail : addressFor(journey, runId, inboxDomain);

  // What is saved after each journey: the earlier journeys' saved records, then this run's own.
  const records: JourneyRecord[] = [...(run.resume?.plan.prior ?? [])];
  const persist = (): void => {
    if (run.saveState !== true || run.organisationSlug === undefined) {
      return;
    }
    writeState(
      evidence.dir,
      buildState({
        target: target.name,
        zone,
        runId,
        ownerEmail: run.ownerEmail,
        organisationSlug: run.organisationSlug,
        communitySlug: run.communitySlug,
        store,
        limiter,
        journeys: records,
      }),
    );
  };

  if (run.resume !== undefined) {
    run.out.log(`resume: from ${run.resume.plan.journeys[0]?.name ?? "?"}`);
    await waitForEmailStarts({
      limiter,
      needs: resumeStartNeeds(selected, { emailOf, ownerEmail: run.ownerEmail, store }),
      sleep: run.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
      log: (line) => run.out.log(line),
    });
  }

  const { results, exitCode } = await runJourneys(
    selected,
    {
      out: run.out,
      now: () => Date.now(),
      async openPage(journey) {
        const context = await newTargetContext(target, browser, "light");
        const page = await context.newPage();
        const watch = createWatch(journey.allow);
        watch.attach(page);
        return {
          page,
          counts: () => watch.counts(),
          details: () => watch.details(),
          close: () => context.close(),
        };
      },
      async screenshot(page: Page, journey) {
        await failureScreenshot(page, join(evidence.dir, `${journey.name}.png`), {
          zone,
          accountId: run.inputs.accountId,
          communitySlug: run.communitySlug,
        });
      },
      makeContext: (journey) => createJourneyContext(base, journey, emailOf(journey)),
      pause: run.pause,
    },
    {
      priorFinished: run.resume?.plan.priorFinished ?? [],
      skipSelfServe: run.resume?.plan.skipSelfServe ?? false,
      onJourney(result, finished) {
        records.push({ name: result.name, status: result.status, finished });
        persist();
      },
    },
  );
  // The folder is deleted at exit only after a run in which every journey finished.
  if (exitCode === 0 && records.every((record) => record.status === "passed")) {
    evidence.markClean();
  }

  const report = {
    run: runId,
    ...(run.target === undefined ? {} : { target: run.target.name }),
    journeys: results,
  };
  evidence.writeReport(report);
  printReportTable(reportMarkdown(report), run.out);
  for (const result of results) {
    run.out.log(`result ${result.name}: ${result.status}`);
  }
  return exitCode;
}
