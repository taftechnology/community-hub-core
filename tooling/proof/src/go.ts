import { randomBytes, randomInt } from "node:crypto";

import type { BrowserHandle } from "./cli.js";
import { CLEANUP_CAP_MS, runAtSignal, type ExitSource } from "./evidence.js";
import { refusedKinds, registerSecretValue, setKnownValues } from "./filter.js";
import type { Out } from "./out.js";
import { preflight, type PreflightDeps, type ProofInputs } from "./preflight.js";
import {
  assertResumable,
  loadState,
  planResume,
  StateRefusal,
  type ResumePlan,
  type RunState,
} from "./state.js";
import { JOURNEYS } from "../journeys/index.js";
import type { Zones } from "./zones.js";

// `pnpm proof go`: one command for a staging run. It takes no typed values. It derives its inputs,
// runs A1's preflight, gives a synthetic owner a set-up code through provision-owner, and runs the
// journeys. It prints lengths, booleans and result words only.

/** The one fixed provision secret name (the name the task role is granted on). */
export const PROVISION_SECRET_NAME = "ch-staging-provision-owner";
const WAIT_STEP_MS = 2_000;
const WAIT_LIMIT_MS = 60_000;
/** One-off result words are plain lower-case words like `created`, with no digits. */
const RESULT_WORD = /^[a-z_]{1,24}$/;

/** A refusal or failure that has one word to print. */
export class GoFailure extends Error {
  readonly word: string;
  constructor(word: string) {
    super(word);
    this.name = "GoFailure";
    this.word = word;
  }
}

/** A command for the staging service's task definition, run as a one-off. */
export interface OneOff {
  command: string[];
  env?: Record<string, string>;
}

/** Everything `go` asks of AWS beyond preflight. Tests give fakes; `aws.ts` answers it for real. */
export interface GoAws {
  callerAccount(): Promise<string | undefined>;
  /** AWS's own count of the emails sent in the last 24 hours. */
  emailsSentInLastDay(): Promise<number>;
  /** Names of the buckets that start with the proof inbox's prefix. */
  listInboxBuckets(): Promise<string[]>;
  /** True when the staging service's current task definition sets PROOF_INBOX_DOMAIN. */
  serviceHasInboxDomain(): Promise<boolean>;
  secretExists(name: string): Promise<boolean>;
  /** Creates the secret under the staging secrets key. Returns its ARN. */
  createProvisionSecret(name: string, value: string): Promise<string>;
  /** Deletes without a recovery window. A secret that is already gone is not an error. */
  deleteSecret(name: string): Promise<void>;
  /** Starts the one-off and returns the task id. */
  runOneOff(oneOff: OneOff): Promise<string>;
  waitStopped(taskId: string): Promise<void>;
  /** Only the first word of the task's log, or undefined when it wrote nothing. */
  firstLogWord(taskId: string): Promise<string | undefined>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface GoRun {
  inputs: ProofInputs;
  browser: BrowserHandle;
  ownerEmail: string;
  communitySlug: string;
  organisationSlug: string;
  /** Absent on a resume: the code was spent in the run being resumed. */
  setupCode: string | undefined;
  /** Set on a resume: the saved state, what to run again, and the folder to keep using. */
  resume: { state: RunState; plan: ResumePlan; from: string; dir: string } | undefined;
  only: string | undefined;
  /** `--without giving`. */
  without?: "giving" | undefined;
  keep: boolean;
  out: Out;
  /** The runner's self-serve step. It throws when the step did not happen. */
  pause(message: string): Promise<void>;
  /** Printed before `payments`, also on a resume. */
  emailsSentInLastDay(): Promise<number>;
}

export interface GoDeps {
  aws: GoAws;
  zones: Zones;
  preflightDeps(
    inboxBucket: string,
    account: string,
    confirmClear: (count: number) => Promise<boolean>,
  ): PreflightDeps;
  clock: Clock;
  proc: ExitSource;
  launchBrowser(): Promise<BrowserHandle>;
  runJourneys(run: GoRun): Promise<number>;
}

export interface RunIdentity {
  ownerEmail: string;
  organisationSlug: string;
  communitySlug: string;
  setupCode: string;
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * A fresh owner address, two slugs and a set-up code. The code is made the way the product makes
 * one: 16 characters of RFC 4648 base32 from random bytes. This file does not import the identity
 * module, which would put the product's database code into the harness. A test pins that the
 * product's own normaliser accepts what is made here.
 */
export function generateRunIdentity(zone: string): RunIdentity {
  let letters = "";
  for (let i = 0; i < 8; i += 1) {
    letters += String.fromCharCode(97 + randomInt(26));
  }
  let setupCode = "";
  for (const byte of randomBytes(16)) {
    setupCode += BASE32.charAt(byte & 0x1f);
  }
  return {
    ownerEmail: `proof-owner-${letters}@inbox.${zone}`,
    organisationSlug: `proof-${randomBytes(4).toString("hex")}`,
    communitySlug: `proof-${randomBytes(4).toString("hex")}`,
    setupCode,
  };
}

/** A one-off's first log word, made safe to print. */
function safeWord(word: string | undefined): string {
  if (word === undefined || word === "") {
    return "silent";
  }
  return RESULT_WORD.test(word) && refusedKinds(word).length === 0 ? word : "unreadable";
}

async function pollUntil(
  clock: Clock,
  done: () => Promise<boolean>,
  failure: string,
): Promise<void> {
  const deadline = clock.now() + WAIT_LIMIT_MS;
  for (;;) {
    if (await done()) {
      return;
    }
    if (clock.now() >= deadline) {
      throw new GoFailure(failure);
    }
    await clock.sleep(WAIT_STEP_MS);
  }
}

/**
 * Creates the provision secret, runs provision-owner, reads its result word, and deletes the
 * secret in every case: on success, on a failure word, when a step throws, and on Ctrl-C or a
 * terminate signal, which wait for the delete before the process exits.
 */
async function provisionOwner(deps: GoDeps, identity: RunIdentity, out: Out): Promise<void> {
  const { aws, clock } = deps;
  // Ownership starts only when the create has landed. A create that is refused (the name was
  // taken meanwhile) or interrupted never makes the name ours, so it is never deleted.
  let owned = false;
  let creation: Promise<string> | undefined;
  let deletion: Promise<void> | undefined;
  const ensureDeleted = (): Promise<void> => {
    deletion ??= (async () => {
      try {
        await aws.deleteSecret(PROVISION_SECRET_NAME);
      } catch {
        // The poll below decides: a delete that did not take is found still there.
      }
      await pollUntil(
        clock,
        async () => !(await aws.secretExists(PROVISION_SECRET_NAME)),
        "secret-not-deleted",
      );
      out.log("secret deleted=true");
    })();
    return deletion;
  };
  const stopListening = runAtSignal(
    deps.proc,
    async () => {
      // A create that is still in flight is waited for first, so the delete cannot run before it.
      await creation?.catch(() => undefined);
      if (owned) {
        await ensureDeleted();
      }
    },
    CLEANUP_CAP_MS,
    () => {
      // The cap won: the delete was not confirmed in time, and the process is about to exit.
      out.log("secret-not-deleted");
    },
  );
  try {
    // Only a name this run found free is ever created, and so only ours is ever deleted.
    await pollUntil(
      clock,
      async () => !(await aws.secretExists(PROVISION_SECRET_NAME)),
      "secret-name-busy",
    );
    try {
      creation = aws
        .createProvisionSecret(
          PROVISION_SECRET_NAME,
          JSON.stringify({
            organisationSlug: identity.organisationSlug,
            communitySlug: identity.communitySlug,
            email: identity.ownerEmail,
            proof: { setupCode: identity.setupCode },
          }),
        )
        .then((created) => {
          owned = true;
          return created;
        });
      const arn = await creation;
      const taskId = await aws.runOneOff({
        command: ["node", "/app/provision-owner.js"],
        env: { PROVISION_SECRET_ARN: arn },
      });
      await aws.waitStopped(taskId);
      const word = safeWord(await aws.firstLogWord(taskId));
      if (word === "created") {
        out.log("provision: created");
      } else if (word === "proof" || word === "proof_code") {
        throw new GoFailure(word);
      } else {
        throw new GoFailure(`provision-failed ${word}`);
      }
    } finally {
      // A delete that is not confirmed replaces any error in flight, on purpose.
      if (owned) {
        await ensureDeleted();
      }
    }
  } finally {
    stopListening();
  }
}

/** The self-serve step: `billing-admin mode <organisation> self_serve`, which must print `none`. */
async function setSelfServe(deps: GoDeps, organisationSlug: string, out: Out): Promise<void> {
  const taskId = await deps.aws.runOneOff({
    command: ["node", "/app/billing-admin.js", "mode", organisationSlug, "self_serve"],
  });
  await deps.aws.waitStopped(taskId);
  const word = safeWord(await deps.aws.firstLogWord(taskId));
  if (word !== "none") {
    out.log(`mode-failed ${word}`);
    throw new GoFailure(`mode-failed ${word}`);
  }
  out.log("mode: none");
}

/** Returns the process exit code. Anything that is not a named refusal is thrown to the caller. */
export async function goCommand(
  options: {
    only?: string | undefined;
    without?: "giving" | undefined;
    keep: boolean;
    resume?: string | undefined;
    out?: string | undefined;
  },
  deps: GoDeps,
  out: Out,
): Promise<number> {
  try {
    if (options.resume !== undefined) {
      // These are refused before anything is read or any AWS call is made.
      if (options.only !== undefined) {
        throw new GoFailure("resume-only");
      }
      assertResumable(JOURNEYS, options.resume);
    }
    const zone = deps.zones.staging;
    // A resume loads the saved state first, so a state that is refused stops the run before any
    // AWS call. Loading registers every saved secret with the output filter.
    let resume: GoRun["resume"];
    let saved: RunState | undefined;
    if (options.resume !== undefined && options.out !== undefined) {
      saved = loadState(options.out, { zone, target: "staging" });
      const plan = planResume(saved, JOURNEYS, options.resume);
      resume = { state: saved, plan, from: options.resume, dir: options.out };
      registerSecretValue(saved.ownerEmail);
      registerSecretValue(saved.organisationSlug);
      setKnownValues({ communitySlug: saved.communitySlug });
    }
    const account = await deps.aws.callerAccount();
    if (account === undefined) {
      // Preflight turns an unknown account into its own refusal word.
      setKnownValues({ zone });
    } else {
      setKnownValues({ zone, accountId: account });
    }
    const buckets = await deps.aws.listInboxBuckets();
    const [inboxBucket] = buckets;
    if (buckets.length !== 1 || inboxBucket === undefined) {
      throw new GoFailure("bucket-not-unique");
    }
    const inputs: ProofInputs = {
      accountId: account ?? "",
      zone,
      apiUrl: `https://au.api.${zone}`,
      adminUrl: `https://admin.${zone}`,
      inboxBucket,
    };
    // Older inbox mail is synthetic staging mail: it is deleted with no prompt, and counted.
    const confirmClear = async (count: number): Promise<boolean> => {
      out.log(`inbox: deleting ${count} older message(s)`);
      return true;
    };
    await preflight(inputs, deps.preflightDeps(inboxBucket, inputs.accountId, confirmClear), out);
    if (!(await deps.aws.serviceHasInboxDomain())) {
      throw new GoFailure("inbox-domain-not-configured");
    }

    // A resume does not make a new owner: it signs in again with the saved identities.
    let identity: {
      ownerEmail: string;
      organisationSlug: string;
      communitySlug: string;
      setupCode: string | undefined;
    };
    if (saved === undefined) {
      const fresh = generateRunIdentity(zone);
      registerSecretValue(fresh.setupCode);
      registerSecretValue(fresh.ownerEmail);
      registerSecretValue(fresh.organisationSlug);
      setKnownValues({ communitySlug: fresh.communitySlug });
      await provisionOwner(deps, fresh, out);
      identity = fresh;
    } else {
      identity = {
        ownerEmail: saved.ownerEmail,
        organisationSlug: saved.organisationSlug,
        communitySlug: saved.communitySlug,
        setupCode: undefined,
      };
    }

    const browser = await deps.launchBrowser();
    try {
      return await deps.runJourneys({
        inputs,
        browser,
        ownerEmail: identity.ownerEmail,
        communitySlug: identity.communitySlug,
        organisationSlug: identity.organisationSlug,
        setupCode: identity.setupCode,
        resume,
        only: options.only,
        without: options.without,
        keep: options.keep,
        out,
        emailsSentInLastDay: () => deps.aws.emailsSentInLastDay(),
        pause: () => setSelfServe(deps, identity.organisationSlug, out),
      });
    } finally {
      await browser.close();
    }
  } catch (error) {
    if (error instanceof StateRefusal) {
      out.log(error.word);
      return 1;
    }
    if (error instanceof GoFailure) {
      // A refusal word that is already printed (the mode step) is not printed twice.
      if (!error.word.startsWith("mode-failed")) {
        out.log(error.word);
      }
      return 1;
    }
    throw error;
  }
}
