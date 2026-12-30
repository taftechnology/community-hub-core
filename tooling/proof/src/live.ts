import { join } from "node:path";

import type { Browser, BrowserContext, Page } from "@playwright/test";

import { cleanupAtExit, createEvidence, reportMarkdown, type ExitSource } from "./evidence.js";
import { printReportTable } from "./report.js";
import {
  addressFor,
  createJourneyContext,
  type Invitee,
  type Journey,
  type JourneyContext,
} from "./journey.js";
import { createLimiter, waitForEmailStarts, MAX_STARTS_PER_HOUR } from "./limits.js";
import type { Out } from "./out.js";
import type { ProofInputs } from "./preflight.js";
import { createWatch, failureScreenshot } from "./screens.js";
import { SecretStore } from "./secrets.js";
import { newTargetContext, stagingTarget, type ProofTarget } from "./target.js";
import {
  secondParishSlug,
  waitForOwner,
  type MissingPart,
  type OwnerGiving,
} from "./owner-pause.js";
import { ownerGiving, secondParishAnswers, type OpenOwnerWindow } from "./owner-steps.js";
import type { GivingRun, GivingStandIn } from "../journeys/lib/giving.js";
import { createTotpSource } from "./totp.js";
import { GIVING_JOURNEYS, runJourneys, selectJourneys } from "./runner.js";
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
  without?: "giving";
  keep: boolean;
  resume: string | undefined;
  out: string | undefined;
}

/** `go`'s options: the run options, and `--resume <journey> --out <folder>` which come together. */
export function parseGoArgs(args: readonly string[]): GoArgs {
  const rest: string[] = [];
  let resume: string | undefined;
  let out: string | undefined;
  let without: "giving" | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--without") {
      if (args[i + 1] !== "giving") {
        throw new Error("--without takes giving only");
      }
      without = "giving";
      i += 1;
    } else if (arg === "--resume" || arg === "--out") {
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
  const run = parseRunArgs(rest);
  if (without !== undefined && run.only !== undefined && GIVING_JOURNEYS.includes(run.only)) {
    throw new Error("--only and --without name the same journey");
  }
  return { ...run, resume, out, ...(without === undefined ? {} : { without }) };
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
  const invited = new Set<string>();
  return selected.flatMap((journey) => {
    // Journeys that share an identity are one staff user, invited once, for the first of them.
    if (journey.role === "owner" || invited.has(journey.identity)) {
      return [];
    }
    invited.add(journey.identity);
    return [
      {
        journey: journey.name,
        identity: journey.identity,
        email: addressFor(journey, runId, inboxDomain),
        role: journey.role,
      },
    ];
  });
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
  /** `go` only: the owner's pause, with what it needs from outside the run. */
  owner?:
    | undefined
    | {
        openWindow: OpenOwnerWindow;
        /** A line to the terminal only, past the output filter (see `OwnerPauseDeps.tell`). */
        tell(line: string): void;
      };
  /** `go --without giving`. */
  without?: "giving" | undefined;
  /**
   * A rehearsal's second parish. It is added where `go`'s owner adds theirs: once
   * `billing-checkout` has passed, or else just before `app-member`. `add` may be asked twice.
   */
  secondParish?: { slug: string; add(): Promise<void> } | undefined;
  /** A rehearsal's count of its emails: told as each journey ends or is skipped. */
  journeyEnded?: ((name: string) => void) | undefined;
  /** A rehearsal's stand-in for the owner's and Stripe's part of giving. */
  giving?: GivingStandIn | undefined;
  /** How many emails went out in the last 24 hours, printed just before `payments`. */
  emailsSentInLastDay?: (() => Promise<number>) | undefined;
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

  const sleep = run.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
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
      sleep,
      log: (line) => run.out.log(line),
    });
  }

  let secondParish: string | undefined;
  const rehearsed = run.secondParish;
  const addSecondParish = async (): Promise<void> => {
    await rehearsed?.add();
    secondParish = rehearsed?.slug;
  };
  // The page `go` signed the giving staff user in on. The journey carries on from it.
  let held: { name: string; context: BrowserContext; page: Page; ctx: JourneyContext } | undefined;
  const owner = run.owner;

  const ownerPause = async (
    wanted: { secondParish: boolean; giving: boolean },
    tools: NonNullable<LiveRun["owner"]>,
  ): Promise<MissingPart[]> => {
    const slug = secondParishSlug(run.communitySlug);
    let giving: OwnerGiving | undefined;
    // `payments` needs the same set-up, so it starts it when it is run without `giving`.
    const journey =
      selected.find((item) => item.name === "giving") ??
      selected.find((item) => item.name === "payments");
    if (wanted.giving && journey !== undefined) {
      let context: BrowserContext | undefined;
      try {
        context = (await newTargetContext(target, browser, "light")) as BrowserContext;
        const page = await context.newPage();
        const ctx = createJourneyContext(base, journey, emailOf(journey));
        giving = await ownerGiving(page, ctx, tools.openWindow);
        held = { name: journey.name, context, page, ctx };
      } catch (error) {
        run.out.error(error, "owner-pause");
        await context?.close().catch(() => undefined);
      }
    }
    const missing = await waitForOwner({
      now: () => Date.now(),
      sleep,
      log: (line) => run.out.log(line),
      tell: (line) => tools.tell(line),
      communitySlug: run.communitySlug,
      ...(wanted.secondParish
        ? { secondParish: { answers: () => secondParishAnswers(target, zone, slug) } }
        : {}),
      ...(giving === undefined ? {} : { giving }),
    });
    if (wanted.secondParish && !missing.includes("second parish")) {
      secondParish = slug;
    }
    return missing;
  };

  const { results, exitCode } = await runJourneys(
    selected,
    {
      out: run.out,
      now: () => Date.now(),
      async openPage(journey) {
        const reused = held?.name === journey.name ? held : undefined;
        const context =
          reused?.context ?? ((await newTargetContext(target, browser, "light")) as BrowserContext);
        const page = reused?.page ?? (await context.newPage());
        // Attached now, so that only the journey's own requests are watched.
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
      makeContext(journey) {
        const reused = held?.name === journey.name ? held : undefined;
        const ctx = reused?.ctx ?? createJourneyContext(base, journey, emailOf(journey));
        const extras: GivingRun & { secondParish?: string } = {
          ...(secondParish === undefined ? {} : { secondParish }),
          ...(run.giving === undefined ? {} : { giving: run.giving }),
          ...(reused === undefined ? {} : { signedIn: true }),
        };
        return Object.assign(ctx, extras);
      },
      pause: run.pause,
      async beforeJourney(name: string) {
        // Only a rehearsal adds it: `go`'s own came from the owner's pause.
        if (name === "app-member" && rehearsed !== undefined) {
          await addSecondParish();
        }
        // Core holds some emails after 100 in 24 hours, and AWS stops at 200.
        if (name === "payments" && run.emailsSentInLastDay !== undefined) {
          const sent = await run.emailsSentInLastDay();
          run.out.log(`emails sent in the last 24 hours: ${String(sent)}`);
        }
      },
      ...(rehearsed === undefined
        ? {}
        : {
            async afterJourney(name: string, status: string) {
              if (name === "billing-checkout" && status === "passed") {
                await addSecondParish();
              }
            },
          }),
      ...(owner === undefined ? {} : { ownerPause: (wanted) => ownerPause(wanted, owner) }),
    },
    {
      priorFinished: run.resume?.plan.priorFinished ?? [],
      skipSelfServe: run.resume?.plan.skipSelfServe ?? false,
      without: run.without,
      onJourney(result, finished) {
        run.journeyEnded?.(result.name);
        // The saved state knows three words; neither of the other two is a pass.
        const status =
          result.status === "needs set-up"
            ? "failed"
            : result.status === "left out"
              ? "skipped"
              : result.status;
        records.push({ name: result.name, status, finished });
        persist();
      },
    },
  );
  // Not closed yet if the journey never ran.
  await held?.context.close().catch(() => undefined);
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
