import { join } from "node:path";

import type { Browser, Page } from "@playwright/test";

import { realInboxDeps } from "./aws.js";
import { cleanupAtExit, createEvidence, reportMarkdown } from "./evidence.js";
import { printReportTable } from "./report.js";
import { addressFor, createJourneyContext, type Invitee, type Journey } from "./journey.js";
import { createLimiter } from "./limits.js";
import type { Out } from "./out.js";
import type { ProofInputs } from "./preflight.js";
import { createWatch, contextOptions, failureScreenshot } from "./screens.js";
import { SecretStore } from "./secrets.js";
import { createTotpSource } from "./totp.js";
import { runJourneys, selectJourneys } from "./runner.js";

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
  inputs: ProofInputs;
  browser: unknown;
  journeys: readonly Journey[];
  ownerEmail: string;
  /** The community provision-owner made, which every journey picks in the sidebar. */
  communitySlug: string;
  setupCode: string;
  only: string | undefined;
  keep: boolean;
  out: Out;
  /** Prints a step for the owner and waits for them to confirm it is done. */
  pause(message: string): Promise<void>;
}

/** Runs the selected journeys, writes the report, and returns the process exit code. */
export async function runLive(run: LiveRun): Promise<number> {
  const browser = run.browser as Browser;
  const zone = run.inputs.zone;
  const inboxDomain = `inbox.${zone}`;
  const runId = runIdFromOwner(run.ownerEmail, zone);
  const selected = selectJourneys(run.journeys, run.only);
  const evidence = createEvidence({ runId, keep: run.keep, env: process.env, out: run.out });
  cleanupAtExit(evidence);

  const store = new SecretStore();
  store.setSecret(run.ownerEmail, "setupCode", run.setupCode);
  const base = {
    runId,
    zone,
    adminUrl: run.inputs.adminUrl,
    ownerEmail: run.ownerEmail,
    communitySlug: run.communitySlug,
    invitees: planInvitees(selected, runId, inboxDomain),
    store,
    inbox: realInboxDeps(zone, run.inputs.inboxBucket, run.inputs.accountId),
    totp: createTotpSource({
      now: () => Date.now(),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    }),
    limiter: createLimiter(),
    out: run.out,
  };
  const emailOf = (journey: Journey): string =>
    journey.role === "owner" ? run.ownerEmail : addressFor(journey, runId, inboxDomain);

  const { results, exitCode } = await runJourneys(selected, {
    out: run.out,
    now: () => Date.now(),
    async openPage(journey) {
      const context = await browser.newContext(contextOptions("light"));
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
  });

  const report = {
    run: runId,
    journeys: results,
  };
  evidence.writeReport(report);
  printReportTable(reportMarkdown(report), run.out);
  for (const result of results) {
    run.out.log(`result ${result.name}: ${result.status}`);
  }
  return exitCode;
}
