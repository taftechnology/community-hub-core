import { LocalStackError } from "@community-hub/local-stack/errors";

import type { BrowserHandle } from "./cli.js";
import { evidenceDirFor, runAtSignal, type ExitSource } from "./evidence.js";
import { registerSecretValue, setKnownValues } from "./filter.js";
import { generateRunIdentity, GoFailure, type RunIdentity } from "./go.js";
import type { Out } from "./out.js";
import type { ProofInputs } from "./preflight.js";
import { runIdFromOwner } from "./live.js";
import { secondParishSlug } from "./owner-pause.js";
import type { GivingStandIn } from "../journeys/lib/giving.js";
import type { ResumePlan, RunState } from "./state.js";
import type { ProofTarget } from "./target.js";

// `pnpm proof rehearse`: every journey, against the stack this Mac runs for the purpose. It
// starts the stack, seeds billing, provisions the owner in-process through provision-owner's
// own core, runs the journeys on the local target, sets self-serve billing at the runner's pause
// and then resumes from `engagement-public` against the state it just wrote. It prints lengths,
// booleans and result words only, as `go` does. It is not a proof: staging is still the proof.

/**
 * The journey the self-check of resume starts from. Its staff user was made earlier in the full
 * run, so it has to sign in again. An earlier start puts a fifth email code on a shared address
 * within the hour, and the run then waits most of an hour for a free one.
 */
export const RESUME_SELF_CHECK = "engagement-public";

/** The most email a full run may send. The resume check is counted apart. */
export const EMAIL_LIMIT = 140;

/**
 * The most a run may have sent by the end of `payments`, or of `giving` while there is no such
 * journey: core's daily hold is 100, and the emails of those journeys must go before it.
 */
export const EARLY_EMAIL_LIMIT = 80;
/**
 * The most invitations a full run and its resume check may send together: the product allows 20
 * for one community in an hour. Journeys share staff users to stay within it.
 */
export const INVITATION_LIMIT = 20;
/** The later of these to end is where the early figure is taken. */
const EARLY_JOURNEYS: readonly string[] = ["giving", "payments"];

/**
 * Things to stop, last added first, once. A step that fails does not stop the others. A step added
 * after `run` has begun (something still starting when the stop was asked for) is run as soon as it
 * is added, once, and a later `run()` waits for it.
 */
export interface Cleanup {
  add(step: () => void | Promise<void>): void;
  run(): Promise<void>;
}

export function createCleanup(): Cleanup {
  const steps: (() => void | Promise<void>)[] = [];
  const late: Promise<void>[] = [];
  let running: Promise<void> | undefined;
  const attempt = async (step: () => void | Promise<void>): Promise<void> => {
    try {
      await step();
    } catch {
      // Keep going: the rest of the stack must still come down.
    }
  };
  return {
    add(step) {
      if (running === undefined) {
        steps.push(step);
      } else {
        late.push(attempt(step));
      }
    },
    async run() {
      running ??= (async () => {
        for (const step of steps.splice(0).reverse()) {
          await attempt(step);
        }
      })();
      await running;
      // Steps added while the stop was under way, or after it.
      while (late.length > 0) {
        await Promise.all(late.splice(0));
      }
    },
  };
}

/** What a started stack gives the command. */
export interface RehearsalStack {
  target: ProofTarget;
  inputs: ProofInputs;
  /** provision-owner's core, in this process. Returns its result word, such as `created`. */
  provision(identity: RunIdentity): Promise<string>;
  /** Billing's `setMode` to `self_serve`, in this process. Returns the billing state word. */
  setSelfServe(organisationSlug: string): Promise<string>;
  /** Adds the second parish that `app-member` needs, under the given slug. */
  addSecondParish(organisationSlug: string, communitySlug: string): Promise<void>;
  /** The owner's and Stripe's part of giving, done by the stand-ins. */
  giving: GivingStandIn;
  /** Every email the mail sink has had, by kind. */
  emailCounts(): EmailCounts;
}

export interface ResumeData {
  state: RunState;
  plan: ResumePlan;
  from: string;
  dir: string;
}

/** What one pass of the journeys needs, whether it is the first run or the resume. */
export interface RehearseRun {
  inputs: ProofInputs;
  target: ProofTarget;
  browser: BrowserHandle;
  ownerEmail: string;
  communitySlug: string;
  organisationSlug: string;
  secondParish: { slug: string; add(): Promise<void> };
  giving: GivingStandIn;
  /** Absent on the resume: the code was spent in the first pass. */
  setupCode: string | undefined;
  resume: ResumeData | undefined;
  only: string | undefined;
  keep: boolean;
  out: Out;
  /** Told as each journey ends or is skipped. Absent on the resume, which has no early limit. */
  journeyEnded?(name: string): void;
  /** The runner's self-serve step. It throws when the step did not happen. */
  pause(message: string): Promise<void>;
  /** The mail sink's count, printed before `payments`. */
  emailsSentInLastDay(): Promise<number>;
  /**
   * The rehearsal owns the process's signals, because the stack must come down first. The
   * evidence cleanup gets only the `exit` event.
   */
  exitSource: ExitSource;
}

export interface RehearseDeps {
  /** Starts everything, adding each stop step to `cleanup` as soon as that part is up. */
  startStack(cleanup: Cleanup, out: Out): Promise<RehearsalStack>;
  launchBrowser(target: ProofTarget): Promise<BrowserHandle>;
  /** One pass of the journeys. Returns the process exit code. */
  runJourneys(run: RehearseRun): Promise<number>;
  /** The state the first pass wrote, ready to resume from `from`. Undefined if it wrote none. */
  loadResume(dir: string, from: string): ResumeData | undefined;
  env: NodeJS.ProcessEnv;
  proc: ExitSource;
}

type EmailCounts = Readonly<Record<string, number | undefined>>;

/** Prints the total by kind, which names no address, leaving out what `before` already had. */
function printEmails(
  label: string,
  counts: EmailCounts,
  out: Out,
  before: EmailCounts = {},
): number {
  const kinds = Object.entries(counts)
    .map(([kind, count]) => [kind, (count ?? 0) - (before[kind] ?? 0)] as const)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  const total = kinds.reduce((sum, [, count]) => sum + count, 0);
  const detail = kinds.map(([kind, count]) => `${kind} ${String(count)}`).join(", ");
  out.log(`${label}: ${String(total)} (${detail})`);
  return total;
}

/** The one word a missing tool or a busy port is reported as. */
function wordFor(error: LocalStackError): string {
  return error.code === "port-busy" && error.port !== undefined
    ? `port-busy ${error.port}`
    : error.code;
}

/** Returns the process exit code. */
export async function rehearseCommand(
  options: { only?: string | undefined; keep: boolean },
  deps: RehearseDeps,
  out: Out,
): Promise<number> {
  const cleanup = createCleanup();
  const stopListening = runAtSignal(deps.proc, () => cleanup.run());
  // The evidence folder is still deleted at exit after a clean run, but only after the stack is down.
  const exitSource: ExitSource = {
    once: (event, listener) => {
      if (event === "exit") {
        deps.proc.once("exit", listener);
      }
    },
    exit: (code) => deps.proc.exit(code),
  };
  try {
    let stack: RehearsalStack;
    try {
      stack = await deps.startStack(cleanup, out);
    } catch (error) {
      if (error instanceof LocalStackError) {
        out.log(wordFor(error));
        return 1;
      }
      throw error;
    }
    out.log("stack: ready");

    const identity = generateRunIdentity(stack.inputs.zone);
    registerSecretValue(identity.setupCode);
    registerSecretValue(identity.ownerEmail);
    registerSecretValue(identity.organisationSlug);
    setKnownValues({ communitySlug: identity.communitySlug });
    const word = await stack.provision(identity);
    if (word !== "created") {
      out.log(`provision-failed ${word}`);
      return 1;
    }
    out.log("provision: created");
    // Added once, at the point of the first run where `go`'s owner adds it, and kept by the resume.
    const slug = secondParishSlug(identity.communitySlug);
    let added: Promise<void> | undefined;
    const secondParish = {
      slug,
      add: () =>
        (added ??= stack
          .addSecondParish(identity.organisationSlug, slug)
          .then(() => out.log("second parish: added"))),
    };

    // As `go` does on staging: the mode step must find the state `none`, or the run says why.
    const pause = async (): Promise<void> => {
      const state = await stack.setSelfServe(identity.organisationSlug);
      if (state !== "none") {
        out.log(`mode-failed ${state}`);
        throw new GoFailure(`mode-failed ${state}`);
      }
      out.log("mode: none");
    };

    const common = {
      inputs: stack.inputs,
      target: stack.target,
      ownerEmail: identity.ownerEmail,
      communitySlug: identity.communitySlug,
      organisationSlug: identity.organisationSlug,
      secondParish,
      giving: stack.giving,
      only: options.only,
      keep: options.keep,
      out,
      pause,
      exitSource,
      // The stack is as old as the run, so everything it sent was sent today.
      async emailsSentInLastDay() {
        return Object.values(stack.emailCounts()).reduce<number>(
          (sum, count) => sum + (count ?? 0),
          0,
        );
      },
    };
    const browser = await deps.launchBrowser(stack.target);
    // Closed once, whichever comes first: the end of the run or a signal.
    let closing: Promise<void> | undefined;
    const closeBrowser = (): Promise<void> => (closing ??= browser.close());
    cleanup.add(closeBrowser);
    try {
      let early: { after: string; counts: EmailCounts } | undefined;
      let code = await deps.runJourneys({
        ...common,
        browser,
        setupCode: identity.setupCode,
        resume: undefined,
        journeyEnded(name) {
          if (EARLY_JOURNEYS.includes(name)) {
            early = { after: name, counts: { ...stack.emailCounts() } };
          }
        },
      });

      const fullRun = { ...stack.emailCounts() };

      // The self-check of resume: from RESUME_SELF_CHECK, against the state the first pass just wrote.
      const dir = evidenceDirFor(runIdFromOwner(identity.ownerEmail, stack.inputs.zone), deps.env);
      const resume = deps.loadResume(dir, RESUME_SELF_CHECK);
      if (resume === undefined) {
        // A full run always leaves state to resume: without it, the check did not happen.
        const skipped = options.only !== undefined;
        out.log(`resume check: ${skipped ? "skipped" : "missing"}`);
        code = skipped ? code : 1;
      } else {
        out.log(`resume check: from ${RESUME_SELF_CHECK}`);
        const again = await deps.runJourneys({
          ...common,
          browser,
          setupCode: undefined,
          resume,
        });
        code = code === 0 && again === 0 ? 0 : 1;
      }
      const within = (label: string, counts: EmailCounts, limit: number): boolean => {
        if (printEmails(label, counts, out) <= limit) {
          return true;
        }
        out.log(`${label}: over the limit of ${String(limit)}`);
        return false;
      };
      const earlyWithin =
        early === undefined ||
        within(`emails by the end of ${early.after}`, early.counts, EARLY_EMAIL_LIMIT);
      const allWithin = within("emails", fullRun, EMAIL_LIMIT);
      if (resume !== undefined) {
        printEmails("emails in the resume check", stack.emailCounts(), out, fullRun);
      }
      const invitations = stack.emailCounts().invitation ?? 0;
      out.log(`invitations: ${String(invitations)}`);
      const invitedWithin = invitations <= INVITATION_LIMIT;
      if (!invitedWithin) {
        out.log(`invitations: over the limit of ${String(INVITATION_LIMIT)}`);
      }
      return earlyWithin && allWithin && invitedWithin ? code : 1;
    } finally {
      await closeBrowser();
    }
  } finally {
    stopListening();
    await cleanup.run();
  }
}
